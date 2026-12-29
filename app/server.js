"use strict";

const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { performance } = require("node:perf_hooks");
const {
  DEFAULTS,
  DEFAULT_FIREBASE_JS_SDK_VERSION,
  applySecurityHeaders,
  authorizeWriteRequest,
  buildFirebaseClientConfig,
  createHttpError,
  createRateLimiter,
  getClientIp,
  hasMechanicalFlag,
  isValidMatchId,
  validateReceiptsPayload,
} = require("./security");
const { LocalMatchStore, FirestoreMatchStore } = require("./store");

const PUBLIC_DIR = path.join(__dirname, "public");
const WORKER_PATH = path.join(__dirname, "parse-worker.js");
const DEFAULT_PARSE_TIMEOUT_MS = 120_000;
const SAFE_PROD_5XX_MESSAGES = new Map([
  ["PARSE_TIMEOUT", "Demo parsing timed out."],
  ["INSUFFICIENT_STORAGE", "Server temporary storage exhausted while decompressing demo."],
]);

const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8", noIndex: false }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8", noIndex: false }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8", noIndex: false }],
  ["/viewer.js", { file: "viewer.js", type: "application/javascript; charset=utf-8", noIndex: false }],
]);

function createCancellationTracker(req, res) {
  let cancelled = Boolean(req.aborted || (!req.complete && req.destroyed) || (!res.writableEnded && res.destroyed));
  const listeners = new Set();

  const markCancelled = () => {
    if (cancelled) return;
    cancelled = true;
    for (const fn of Array.from(listeners)) {
      try {
        fn();
      } catch {
        // ignore subscriber errors
      }
    }
    listeners.clear();
  };

  const onAborted = () => markCancelled();
  const onReqClose = () => {
    if (!req.complete) markCancelled();
  };
  const onResClose = () => {
    if (!res.writableEnded) markCancelled();
  };

  req.once("aborted", onAborted);
  req.once("close", onReqClose);
  res.once("close", onResClose);

  return {
    isCancelled() {
      return (
        cancelled ||
        Boolean(req.aborted) ||
        (!req.complete && Boolean(req.destroyed)) ||
        (!res.writableEnded && Boolean(res.destroyed))
      );
    },
    onCancel(fn) {
      if (this.isCancelled()) {
        fn();
        return () => {};
      }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    cleanup() {
      req.off("aborted", onAborted);
      req.off("close", onReqClose);
      res.off("close", onResClose);
      listeners.clear();
    },
  };
}

function sendJson(
  res,
  status,
  body,
  { noIndex = true, cacheControl = "no-store", extraHeaders = {}, closeConnection = false, req = null } = {}
) {
  if (res.writableEnded || res.destroyed) return;
  applySecurityHeaders(res, { noIndex });
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", cacheControl);

  const isH2 = Boolean(req && req.httpVersionMajor >= 2);
  const incompleteBodyRejection = Boolean(closeConnection || status === 413 || status === 408);

  if (!isH2 && incompleteBodyRejection) {
    res.setHeader("Connection", "close");
  }
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);

  res.statusCode = status;
  const payload = JSON.stringify(body);

  // On HTTP/2 (Node 22.19), close only the individual stream once the response flushes via
  // res.stream.once("finish") — never res.once("finish"), which can hang when request body is unread.
  if (isH2 && incompleteBodyRejection && !req.complete && res.stream && !res.stream.closed) {
    const h2Stream = res.stream;
    h2Stream.once("finish", () => {
      if (req.stream && !req.stream.closed && !req.stream.destroyed) {
        try {
          req.stream.close(http2.constants.NGHTTP2_NO_ERROR);
        } catch {
          // ignore already-closed stream
        }
      }
    });
  }

  res.end(payload);
}

async function sendStaticFile(
  res,
  fileName,
  contentType,
  { noIndex = false, noStore = false, firebaseAuthDomain = null } = {}
) {
  const fullPath = path.join(PUBLIC_DIR, fileName);
  const content = await fs.promises.readFile(fullPath);
  if (res.writableEnded || res.destroyed) return;
  applySecurityHeaders(res, { noIndex, firebaseAuthDomain });
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", noIndex || noStore || firebaseAuthDomain ? "no-store" : "public, max-age=300");
  res.statusCode = 200;
  res.end(content);
}

function readUtf8BodyWithLimit(req, maxBytes, { cancel, uploadTimeoutMs = DEFAULTS.uploadTimeoutMs } = {}) {
  if (cancel?.isCancelled()) {
    return Promise.reject(createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client."));
  }

  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    const err = createHttpError(413, "BODY_TOO_LARGE", `Body exceeds ${Math.round(maxBytes / 1024)} KB limit.`);
    err.closeConnection = true;
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;
    let unsubCancel = () => {};

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      unsubCancel();
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.pause();
      reject(err);
    };

    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = createHttpError(413, "BODY_TOO_LARGE", `Body exceeds ${Math.round(maxBytes / 1024)} KB limit.`);
        err.closeConnection = true;
        fail(err);
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    };

    const onError = (err) => fail(err);

    if (Number.isFinite(uploadTimeoutMs) && uploadTimeoutMs > 0) {
      timer = setTimeout(() => {
        const err = createHttpError(408, "UPLOAD_TIMEOUT", "Upload timed out before completing.");
        err.closeConnection = true;
        fail(err);
      }, uploadTimeoutMs);
    }

    if (cancel) {
      unsubCancel = cancel.onCancel(() => fail(createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client.")));
    }

    if (settled) return;
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function closeStream(ws) {
  return new Promise((resolve) => {
    if (ws.closed) return resolve();
    ws.once("close", resolve);
    if (!ws.destroyed) ws.destroy();
  });
}

/**
 * Streams an uploaded demo into a parent-owned per-job temp directory.
 * Checks cancellation and Content-Length before touching disk, re-checks cancellation
 * after mkdtemp and before attaching listeners, enforces an absolute upload deadline,
 * and cleans up the whole job directory on any failure/cancellation/timeout.
 */
async function streamUploadToJobDir(
  req,
  maxBytes,
  { tempRoot = os.tmpdir(), mkdtemp = fs.promises.mkdtemp, cancel, uploadTimeoutMs = DEFAULTS.uploadTimeoutMs } = {}
) {
  if (cancel?.isCancelled()) {
    throw createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client.");
  }

  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    const err = createHttpError(
      413,
      "UPLOAD_TOO_LARGE",
      `Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`
    );
    err.closeConnection = true;
    throw err;
  }

  const jobDir = await mkdtemp(path.join(tempRoot, "cdr-job-"));
  if (cancel?.isCancelled()) {
    await fs.promises.rm(jobDir, { recursive: true, force: true }).catch(() => {});
    throw createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client.");
  }

  const inputPath = path.join(jobDir, "upload.bin");

  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(inputPath, { mode: 0o600 });
    let total = 0;
    let settled = false;
    let timer = null;
    let unsubCancel = () => {};

    const cleanupListeners = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      unsubCancel();
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onReqError);
      ws.off("finish", onWsFinish);
      ws.off("error", onWsError);
    };

    const fail = async (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      // Keep a silent error listener attached while destroying so an in-flight fs.open callback
      // cannot emit an unhandled ERR_STREAM_DESTROYED exception.
      ws.on("error", () => {});
      req.pause();
      await closeStream(ws);
      await fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
      reject(err);
    };

    const onData = (chunk) => {
      if (settled || ws.destroyed) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = createHttpError(
          413,
          "UPLOAD_TOO_LARGE",
          `Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`
        );
        err.closeConnection = true;
        fail(err);
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once("drain", () => {
          if (!settled && !ws.destroyed) req.resume();
        });
      }
    };

    const onEnd = () => {
      if (settled) return;
      if (total === 0) {
        fail(createHttpError(400, "EMPTY_UPLOAD", "Uploaded file is empty."));
        return;
      }
      ws.end();
    };

    const onWsFinish = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve({ jobDir, inputPath, bytes: total });
    };

    const onReqError = (err) => fail(err);
    const onWsError = (err) => fail(err);

    if (Number.isFinite(uploadTimeoutMs) && uploadTimeoutMs > 0) {
      timer = setTimeout(() => {
        const err = createHttpError(408, "UPLOAD_TIMEOUT", "Upload timed out before completing.");
        err.closeConnection = true;
        fail(err);
      }, uploadTimeoutMs);
    }

    if (cancel) {
      unsubCancel = cancel.onCancel(() => fail(createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client.")));
    }

    if (settled) return;
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onReqError);
    ws.on("finish", onWsFinish);
    ws.on("error", onWsError);
  });
}

function parseInIsolatedWorker(
  inputPath,
  jobDir,
  { maxDecompressedBytes, timeoutMs, workerPath = WORKER_PATH, onMetrics = null }
) {
  return new Promise((resolve, reject) => {
    // Strip secrets/tokens from the parser subprocess environment
    const safeEnv = {
      NODE_ENV: process.env.NODE_ENV || "development",
      PATH: process.env.PATH || "",
      TEMP: jobDir,
      TMP: jobDir,
      TMPDIR: jobDir,
      SystemRoot: process.env.SystemRoot || "",
    };

    const child = fork(workerPath, [], {
      env: safeEnv,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    // Always drain stderr (bounded) so warnings never fill the OS pipe and deadlock the worker
    let stderrTail = "";
    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        if (stderrTail.length < 4096) {
          stderrTail += chunk.toString("utf8").slice(0, 4096 - stderrTail.length);
        }
      });
    }

    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      child.kill("SIGKILL");
      // Wait briefly for OS process exit so parent's jobDir cleanup doesn't race open file handles
      setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(createHttpError(504, "PARSE_TIMEOUT", "Demo parsing timed out."));
        }
      }, 500).unref();
    }, timeoutMs);

    child.on("message", (msg) => {
      if (settled || timedOut) return;
      settled = true;
      clearTimeout(timer);
      if (msg && msg.ok) {
        if (typeof onMetrics === "function" && msg.metrics) {
          try {
            onMetrics(msg.metrics);
          } catch {
            // ignore metrics callback errors
          }
        }
        resolve(msg.payload);
      } else {
        reject(
          createHttpError(
            msg?.status || 400,
            msg?.code || "PARSE_FAILED",
            msg?.error || "Failed to parse CS2 demo."
          )
        );
      }
    });

    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (timedOut) {
        reject(createHttpError(504, "PARSE_TIMEOUT", "Demo parsing timed out."));
        return;
      }
      if (stderrTail.trim()) {
        console.error(`[parse-worker stderr]: ${stderrTail.trim()}`);
      }
      reject(
        createHttpError(
          500,
          "WORKER_CRASHED",
          `Parser worker exited unexpectedly (code=${code}, signal=${signal || "none"}).`
        )
      );
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(createHttpError(500, "WORKER_ERROR", err.message || "Worker error."));
    });

    child.send({ inputPath, jobDir, maxDecompressedBytes });
  });
}

/**
 * Counts unique mechanically flagged deaths (matching viewer.js hasMechFlag and mockup.html),
 * guaranteeing summary.flagged <= summary.deaths while preserving per-category flag_counts.
 */
function summarizeMatch(payload) {
  let deathsTotal = 0;
  let flaggedDeaths = 0;
  for (const p of payload.players || []) {
    const deaths = Array.isArray(p.deaths) ? p.deaths : [];
    deathsTotal += deaths.length;
    for (const d of deaths) {
      if (hasMechanicalFlag(d)) flaggedDeaths++;
    }
  }
  return {
    map: payload.map,
    schema_version: payload.schema_version,
    players: (payload.players || []).length,
    deaths: deathsTotal,
    flagged: flaggedDeaths,
  };
}

function createAppServer(options = {}) {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const useHttp2 = options.useHttp2 ?? process.env.USE_HTTP2 === "1";
  const firestoreProjectId = options.firestoreProjectId ?? process.env.FIRESTORE_PROJECT_ID ?? "";
  const allowEphemeralStore = options.allowEphemeralStore ?? process.env.ALLOW_EPHEMERAL_STORE === "1";

  const maxInFlightJobs = Math.max(
    1,
    options.maxInFlightJobs ?? (Number(process.env.MAX_IN_FLIGHT_JOBS) || 1)
  );
  const uploadTimeoutMs =
    options.uploadTimeoutMs ?? (Number(process.env.UPLOAD_TIMEOUT_MS) || DEFAULTS.uploadTimeoutMs);

  const firebaseProjectId = options.firebaseProjectId ?? process.env.FIREBASE_PROJECT_ID ?? "";
  const firebaseWebApiKey = options.firebaseWebApiKey ?? process.env.FIREBASE_WEB_API_KEY ?? "";
  const firebaseAuthDomain = options.firebaseAuthDomain ?? process.env.FIREBASE_AUTH_DOMAIN ?? "";
  const firebaseJsSdkVersion =
    options.firebaseJsSdkVersion ?? process.env.FIREBASE_JS_SDK_VERSION ?? DEFAULT_FIREBASE_JS_SDK_VERSION;
  const allowUnauthenticatedUploads =
    options.allowUnauthenticatedUploads ?? process.env.ALLOW_UNAUTHENTICATED_UPLOADS === "1";
  const localDevAuth = allowUnauthenticatedUploads && nodeEnv !== "production";

  const firebaseClientConfig = localDevAuth
    ? null
    : buildFirebaseClientConfig({
        firebaseProjectId,
        firebaseWebApiKey,
        firebaseAuthDomain,
        firebaseJsSdkVersion,
      });

  const config = {
    nodeEnv,
    useHttp2,
    disableDemoUploads: options.disableDemoUploads ?? process.env.DISABLE_DEMO_UPLOADS === "1",
    firebaseProjectId,
    firebaseClientConfig,
    allowedEmails:
      options.allowedEmails ??
      (process.env.ALLOWED_UPLOAD_EMAILS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    allowUnauthenticatedUploads,
    trustProxy: options.trustProxy ?? (nodeEnv === "production" || process.env.TRUST_PROXY === "1"),
    trustedProxyHops: options.trustedProxyHops ?? (Number(process.env.TRUSTED_PROXY_HOPS) || 1),
    maxUploadBytes: options.maxUploadBytes ?? (Number(process.env.MAX_UPLOAD_BYTES) || DEFAULTS.maxUploadBytes),
    maxDecompressedBytes:
      options.maxDecompressedBytes ?? (Number(process.env.MAX_DECOMPRESSED_BYTES) || DEFAULTS.maxDecompressedBytes),
    maxJsonBytes: options.maxJsonBytes ?? (Number(process.env.MAX_JSON_BYTES) || DEFAULTS.maxJsonBytes),
    uploadTimeoutMs,
    parseTimeoutMs: options.parseTimeoutMs ?? (Number(process.env.PARSE_TIMEOUT_MS) || DEFAULT_PARSE_TIMEOUT_MS),
    maxInFlightJobs,
    maxConcurrentParses:
      maxInFlightJobs > 1
        ? Math.max(1, options.maxConcurrentParses ?? (Number(process.env.MAX_CONCURRENT_PARSES) || 1))
        : 1,
    tempRoot: options.tempRoot ?? process.env.TEMP_ROOT ?? os.tmpdir(),
    mkdtemp: options.mkdtemp ?? fs.promises.mkdtemp,
    workerPath: options.workerPath ?? WORKER_PATH,
    parseDemoWorker: options.parseDemoWorker,
    logDemoUpload: options.logDemoUpload ?? ((entry) => console.log(JSON.stringify(entry))),
    verifyToken: options.verifyToken,
    fetchCerts: options.fetchCerts,
    fetchImpl: options.fetchImpl,
  };

  let store = options.store;
  if (!store) {
    if (firestoreProjectId) {
      store = new FirestoreMatchStore({
        projectId: firestoreProjectId,
        ttlDays: Number(process.env.MATCH_TTL_DAYS) || 30,
      });
    } else if (nodeEnv === "production" && !allowEphemeralStore) {
      throw new Error(
        "FIRESTORE_PROJECT_ID is required in NODE_ENV=production (set ALLOW_EPHEMERAL_STORE=1 only for intentional single-instance local testing)."
      );
    } else {
      store = new LocalMatchStore({
        dir: options.storeDir || process.env.DATA_DIR,
        ttlDays: Number(process.env.MATCH_TTL_DAYS) || 30,
      });
    }
  }

  const writeRateLimit =
    options.rateLimiter ||
    createRateLimiter({
      windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
      maxRequests: Number(process.env.RATE_LIMIT_MAX_UPLOADS) || 10,
    });

  const readRateLimit =
    options.readRateLimiter ||
    createRateLimiter({
      windowMs: Number(process.env.READ_RATE_LIMIT_WINDOW_MS) || 60 * 1000,
      maxRequests: Number(process.env.READ_RATE_LIMIT_MAX) || 120,
    });

  let inFlightJobs = 0;
  let activeUploads = 0;
  let activeParses = 0;

  function checkWriteRateLimits(req, user) {
    const ip = getClientIp(req, {
      trustProxy: config.trustProxy,
      trustedProxyHops: config.trustedProxyHops,
    });
    if (user && user.uid && user.mode === "firebase") {
      const userCheck = writeRateLimit(`uid:${user.uid}`);
      if (!userCheck.allowed) return userCheck;
    }
    return writeRateLimit(`ip:${ip}`);
  }

  const requestHandler = async (req, res) => {
    const cancel = createCancellationTracker(req, res);
    try {
      let url;
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        return sendJson(res, 400, { code: "INVALID_URL", error: "Malformed request URL." }, { req });
      }
      const pathname = url.pathname;

      if (req.method === "GET" && (pathname === "/healthz" || pathname === "/api/health")) {
        return sendJson(
          res,
          200,
          {
            ok: true,
            inFlightJobs,
            maxInFlightJobs: config.maxInFlightJobs,
            activeUploads,
            activeParses,
            demoUploadsEnabled: !config.disableDemoUploads,
            googleSignInEnabled: Boolean(config.firebaseClientConfig),
            protocol: config.useHttp2 ? "h2c" : "http/1.1",
            authMode: config.allowUnauthenticatedUploads && config.nodeEnv !== "production" ? "local-dev" : "firebase",
          },
          { req }
        );
      }

      if (req.method === "GET" && pathname === "/api/auth-config") {
        const authMode =
          config.allowUnauthenticatedUploads && config.nodeEnv !== "production" ? "local-dev" : "firebase";
        return sendJson(
          res,
          200,
          {
            authMode,
            demoUploadsEnabled: !config.disableDemoUploads,
            googleSignInEnabled: Boolean(config.firebaseClientConfig),
            firebase: config.firebaseClientConfig,
          },
          { req }
        );
      }

      if (req.method === "GET" && STATIC_FILES.has(pathname)) {
        const asset = STATIC_FILES.get(pathname);
        const pageAuthDomain = pathname === "/" ? config.firebaseClientConfig?.authDomain || null : null;
        return await sendStaticFile(res, asset.file, asset.type, {
          noIndex: asset.noIndex,
          noStore: pathname === "/",
          firebaseAuthDomain: pageAuthDomain,
        });
      }

      // Shareable match viewer route: /m/<uuid>
      if (req.method === "GET" && pathname.startsWith("/m/")) {
        const id = pathname.slice(3);
        if (!isValidMatchId(id)) {
          return sendJson(res, 404, { error: "Match not found." }, { req });
        }
        return await sendStaticFile(res, "viewer.html", "text/html; charset=utf-8", { noIndex: true });
      }

      // Fetch stored match JSON: GET /api/matches/<uuid>
      if (req.method === "GET" && pathname.startsWith("/api/matches/")) {
        const ip = getClientIp(req, {
          trustProxy: config.trustProxy,
          trustedProxyHops: config.trustedProxyHops,
        });
        const rl = readRateLimit(`read:${ip}`);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { code: "RATE_LIMITED", error: "Too many requests. Please slow down." },
            { extraHeaders: { "Retry-After": String(rl.retryAfterSec) }, req }
          );
        }

        const id = pathname.slice("/api/matches/".length);
        if (!isValidMatchId(id)) {
          return sendJson(res, 404, { error: "Match not found." }, { req });
        }
        const record = await store.get(id);
        if (!record) {
          return sendJson(res, 404, { error: "Match not found or expired." }, { req });
        }
        return sendJson(
          res,
          200,
          {
            id: record.id,
            createdAt: record.createdAt,
            expiresAt: record.expiresAt,
            payload: record.payload,
          },
          { cacheControl: "private, max-age=60", req }
        );
      }

      // Write route 1: Upload pre-parsed receipts.json (<= 512 KB)
      if (req.method === "POST" && pathname === "/api/upload-json") {
        const auth = await authorizeWriteRequest(req, config);
        if (cancel.isCancelled()) return;
        if (!auth.ok) return sendJson(res, auth.status, { code: auth.code, error: auth.error }, { req });

        const rl = checkWriteRateLimits(req, auth.user);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { code: "RATE_LIMITED", error: "Too many uploads. Please wait before retrying." },
            { extraHeaders: { "Retry-After": String(rl.retryAfterSec) }, req }
          );
        }

        const rawText = await readUtf8BodyWithLimit(req, config.maxJsonBytes, {
          cancel,
          uploadTimeoutMs: config.uploadTimeoutMs,
        });
        if (cancel.isCancelled()) return;

        const validation = validateReceiptsPayload(rawText, { maxJsonBytes: config.maxJsonBytes });
        if (!validation.ok) {
          return sendJson(res, validation.status, { code: validation.code, error: validation.error }, { req });
        }

        const saved = await store.save(validation.data, { ownerUid: auth.user.uid, source: "json-upload" });
        return sendJson(
          res,
          201,
          {
            id: saved.id,
            shareUrl: `/m/${saved.id}`,
            createdAt: saved.createdAt,
            expiresAt: saved.expiresAt,
            summary: summarizeMatch(validation.data),
          },
          { req }
        );
      }

      // Write route 2: Upload raw .dem or .dem.zst (parsed in isolated worker)
      if (req.method === "POST" && pathname === "/api/upload-demo") {
        if (config.disableDemoUploads) {
          return sendJson(
            res,
            403,
            {
              code: "DEMO_UPLOADS_DISABLED",
              error: "Raw demo uploads are disabled on this instance. Upload a .receipts.json exported by cli.js instead.",
            },
            { closeConnection: !req.complete, req }
          );
        }

        const auth = await authorizeWriteRequest(req, config);
        if (cancel.isCancelled()) return;
        if (!auth.ok) return sendJson(res, auth.status, { code: auth.code, error: auth.error }, { req });

        const rl = checkWriteRateLimits(req, auth.user);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { code: "RATE_LIMITED", error: "Too many uploads. Please wait before retrying." },
            { extraHeaders: { "Retry-After": String(rl.retryAfterSec) }, req }
          );
        }

        if (cancel.isCancelled()) return;
        if (inFlightJobs >= config.maxInFlightJobs) {
          return sendJson(
            res,
            503,
            { code: "PARSER_BUSY", error: "Demo processor is busy with another match. Retry in a few seconds." },
            { extraHeaders: { "Retry-After": "5" }, closeConnection: !req.complete, req }
          );
        }

        // Single combined admission reservation held from upload through parse, save, and cleanup.
        // Response is sent AFTER cleanup and capacity release so clients never observe stale disk/slot state.
        inFlightJobs++;
        const jobStartMs = performance.now();
        let jobDir = null;
        let responseSpec = null;
        let uploaded = null;
        let uploadMs = null;
        let workerMs = null;
        let workerMetrics = null;
        let outcomeStatus = 500;
        let outcomeCode = "INTERNAL_ERROR";
        try {
          activeUploads++;
          const uploadStartMs = performance.now();
          try {
            uploaded = await streamUploadToJobDir(req, config.maxUploadBytes, {
              tempRoot: config.tempRoot,
              mkdtemp: config.mkdtemp,
              cancel,
              uploadTimeoutMs: config.uploadTimeoutMs,
            });
            jobDir = uploaded.jobDir;
          } finally {
            uploadMs = Math.round(performance.now() - uploadStartMs);
            activeUploads = Math.max(0, activeUploads - 1);
          }

          if (cancel.isCancelled()) {
            outcomeStatus = 499;
            outcomeCode = "CLIENT_ABORTED";
            return;
          }

          if (config.maxInFlightJobs > 1 && activeParses >= config.maxConcurrentParses) {
            outcomeStatus = 503;
            outcomeCode = "PARSER_BUSY";
            responseSpec = {
              status: 503,
              body: { code: "PARSER_BUSY", error: "Parser is busy with another match. Retry in a few seconds." },
              opts: { extraHeaders: { "Retry-After": "5" }, req },
            };
          } else {
            let parsedPayload;
            activeParses++;
            const workerStartMs = performance.now();
            try {
              if (typeof config.parseDemoWorker === "function") {
                parsedPayload = await config.parseDemoWorker(uploaded.inputPath, jobDir, {
                  maxDecompressedBytes: config.maxDecompressedBytes,
                  timeoutMs: config.parseTimeoutMs,
                });
              } else {
                parsedPayload = await parseInIsolatedWorker(uploaded.inputPath, jobDir, {
                  maxDecompressedBytes: config.maxDecompressedBytes,
                  timeoutMs: config.parseTimeoutMs,
                  workerPath: config.workerPath,
                  onMetrics: (m) => {
                    workerMetrics = m;
                  },
                });
              }
            } finally {
              workerMs = Math.round(performance.now() - workerStartMs);
              activeParses = Math.max(0, activeParses - 1);
            }

            if (cancel.isCancelled()) {
              outcomeStatus = 499;
              outcomeCode = "CLIENT_ABORTED";
              return;
            }

            const validation = validateReceiptsPayload(JSON.stringify(parsedPayload), {
              maxJsonBytes: config.maxJsonBytes,
            });
            if (!validation.ok) {
              outcomeStatus = 422;
              outcomeCode = validation.code || "VALIDATION_FAILED";
              responseSpec = {
                status: 422,
                body: { code: validation.code, error: validation.error },
                opts: { req },
              };
            } else {
              const saved = await store.save(validation.data, { ownerUid: auth.user.uid, source: "demo-upload" });
              outcomeStatus = 201;
              outcomeCode = "OK";
              responseSpec = {
                status: 201,
                body: {
                  id: saved.id,
                  shareUrl: `/m/${saved.id}`,
                  createdAt: saved.createdAt,
                  expiresAt: saved.expiresAt,
                  summary: summarizeMatch(validation.data),
                },
                opts: { req },
              };
            }
          }
        } catch (err) {
          outcomeStatus = err && err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
          outcomeCode = err && err.code ? err.code : "INTERNAL_ERROR";
          throw err;
        } finally {
          if (jobDir) {
            await fs.promises.rm(jobDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {});
          }
          inFlightJobs = Math.max(0, inFlightJobs - 1);
          if (typeof config.logDemoUpload === "function") {
            try {
              config.logDemoUpload({
                event: "upload_demo",
                status: outcomeStatus,
                code: outcomeCode,
                uploadBytes: uploaded ? uploaded.bytes : null,
                decompressedBytes: workerMetrics?.decompressedBytes ?? null,
                uploadMs,
                decompressMs: workerMetrics?.decompressMs ?? null,
                parseMs: workerMetrics?.parseMs ?? null,
                workerMs,
                totalMs: Math.round(performance.now() - jobStartMs),
              });
            } catch {
              // ignore logging errors
            }
          }
        }

        if (responseSpec && !cancel.isCancelled()) {
          return sendJson(res, responseSpec.status, responseSpec.body, responseSpec.opts);
        }
        return;
      }

      return sendJson(res, 404, { error: "Not found." }, { req });
    } catch (err) {
      if (cancel.isCancelled() || res.writableEnded || res.destroyed) return;
      const status = err && err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      const code = err && err.code ? err.code : "INTERNAL_ERROR";
      const message =
        status >= 500 && config.nodeEnv === "production"
          ? SAFE_PROD_5XX_MESSAGES.get(code) || "Internal server error."
          : err.message || "Request failed.";
      sendJson(
        res,
        status,
        { code, error: message },
        { closeConnection: Boolean(err?.closeConnection || status === 413 || status === 408), req }
      );
    } finally {
      cancel.cleanup();
    }
  };

  const server = config.useHttp2 ? http2.createServer(requestHandler) : http.createServer(requestHandler);
  const socketTimeoutMs = Math.max(config.uploadTimeoutMs + 60_000, 300_000);

  if (config.useHttp2) {
    server.setTimeout(socketTimeoutMs);
  } else {
    server.requestTimeout = socketTimeoutMs;
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 65_000;
    server.setTimeout(socketTimeoutMs);
  }

  return { server, store, config };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.HOST || "0.0.0.0";
  const { server, config } = createAppServer();
  server.listen(port, host, () => {
    console.log(
      `CS2 Death Receipts prototype listening on http://${host}:${port} (protocol=${
        config.useHttp2 ? "h2c" : "http/1.1"
      }, demoUploads=${!config.disableDemoUploads}, maxInFlightJobs=${config.maxInFlightJobs}, env=${
        config.nodeEnv
      }, localUnauth=${config.allowUnauthenticatedUploads && config.nodeEnv !== "production"})`
    );
  });
}

module.exports = { createAppServer, summarizeMatch };
