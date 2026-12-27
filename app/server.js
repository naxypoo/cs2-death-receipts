"use strict";

const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const {
  DEFAULTS,
  applySecurityHeaders,
  authorizeWriteRequest,
  createHttpError,
  createRateLimiter,
  getClientIp,
  isValidMatchId,
  validateReceiptsPayload,
} = require("./security");
const { LocalMatchStore, FirestoreMatchStore } = require("./store");

const PUBLIC_DIR = path.join(__dirname, "public");
const WORKER_PATH = path.join(__dirname, "parse-worker.js");

const STATIC_FILES = new Map([
  ["/", { file: "index.html", type: "text/html; charset=utf-8", noIndex: false }],
  ["/styles.css", { file: "styles.css", type: "text/css; charset=utf-8", noIndex: false }],
  ["/app.js", { file: "app.js", type: "application/javascript; charset=utf-8", noIndex: false }],
  ["/viewer.js", { file: "viewer.js", type: "application/javascript; charset=utf-8", noIndex: false }],
]);

function sendJson(res, status, body, { noIndex = true, cacheControl = "no-store", extraHeaders = {}, closeConnection = false, req = null } = {}) {
  if (res.writableEnded) return;
  applySecurityHeaders(res, { noIndex });
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", cacheControl);
  if (closeConnection && (!req || req.httpVersionMajor < 2)) {
    res.setHeader("Connection", "close");
  }
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.statusCode = status;
  res.end(JSON.stringify(body));
}

async function sendStaticFile(res, fileName, contentType, { noIndex = false } = {}) {
  const fullPath = path.join(PUBLIC_DIR, fileName);
  const content = await fs.promises.readFile(fullPath);
  applySecurityHeaders(res, { noIndex });
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", noIndex ? "no-store" : "public, max-age=300");
  res.statusCode = 200;
  res.end(content);
}

function readUtf8BodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      req.pause();
      reject(createHttpError(413, "BODY_TOO_LARGE", `Body exceeds ${Math.round(maxBytes / 1024)} KB limit.`));
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.pause();
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(createHttpError(413, "BODY_TOO_LARGE", `Body exceeds ${Math.round(maxBytes / 1024)} KB limit.`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    });
    req.on("aborted", () => fail(createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client.")));
    req.on("close", () => {
      if (!settled && !req.complete) {
        fail(createHttpError(499, "CLIENT_ABORTED", "Upload connection closed early."));
      }
    });
    req.on("error", (err) => fail(err));
  });
}

function closeStream(ws) {
  return new Promise((resolve) => {
    if (ws.closed || ws.destroyed) {
      if (ws.closed) return resolve();
      ws.once("close", resolve);
      return;
    }
    ws.once("close", resolve);
    ws.destroy();
  });
}

/**
 * Streams an uploaded demo into a parent-owned per-job temp directory.
 * Checks Content-Length before touching disk, awaits stream close on failure,
 * and cleans up the whole job directory on any upload error or client abort.
 */
async function streamUploadToJobDir(req, maxBytes, tempRoot = os.tmpdir()) {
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

  const jobDir = await fs.promises.mkdtemp(path.join(tempRoot, "cdr-job-"));
  const inputPath = path.join(jobDir, "upload.bin");

  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(inputPath, { mode: 0o600 });
    let total = 0;
    let settled = false;

    const fail = async (err) => {
      if (settled) return;
      settled = true;
      req.pause();
      await closeStream(ws);
      await fs.promises.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      reject(err);
    };

    req.on("data", (chunk) => {
      if (settled) return;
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
          if (!settled) req.resume();
        });
      }
    });

    req.on("end", () => {
      if (settled) return;
      if (total === 0) {
        fail(createHttpError(400, "EMPTY_UPLOAD", "Uploaded file is empty."));
        return;
      }
      ws.end();
    });

    ws.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve({ jobDir, inputPath, bytes: total });
    });

    req.on("aborted", () => fail(createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client.")));
    req.on("close", () => {
      if (!settled && !req.complete) {
        fail(createHttpError(499, "CLIENT_ABORTED", "Upload connection closed early."));
      }
    });
    req.on("error", (err) => fail(err));
    ws.on("error", (err) => fail(err));
  });
}

function parseInIsolatedWorker(inputPath, jobDir, { maxDecompressedBytes, timeoutMs, workerPath = WORKER_PATH }) {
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

    // Always drain stderr (bounded) so native/CLI warnings can never fill the OS pipe and deadlock the worker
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

function summarizeMatch(payload) {
  const deathsTotal = payload.players.reduce((sum, p) => sum + p.deaths_total, 0);
  const flaggedTotal = payload.players.reduce(
    (sum, p) =>
      sum +
      (p.flag_counts?.FAILED_COUNTER_STRAFE || 0) +
      (p.flag_counts?.CAUGHT_UTIL_OR_KNIFE || 0) +
      (p.flag_counts?.MID_AIR_SHOT || 0),
    0
  );
  return {
    map: payload.map,
    schema_version: payload.schema_version,
    players: payload.players.length,
    deaths: deathsTotal,
    flagged: flaggedTotal,
  };
}

function createAppServer(options = {}) {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const useHttp2 = options.useHttp2 ?? process.env.USE_HTTP2 === "1";
  const firestoreProjectId = options.firestoreProjectId ?? process.env.FIRESTORE_PROJECT_ID ?? "";
  const allowEphemeralStore = options.allowEphemeralStore ?? process.env.ALLOW_EPHEMERAL_STORE === "1";

  const config = {
    nodeEnv,
    useHttp2,
    firebaseProjectId: options.firebaseProjectId ?? process.env.FIREBASE_PROJECT_ID ?? "",
    allowedEmails:
      options.allowedEmails ??
      (process.env.ALLOWED_UPLOAD_EMAILS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    allowUnauthenticatedUploads:
      options.allowUnauthenticatedUploads ?? process.env.ALLOW_UNAUTHENTICATED_UPLOADS === "1",
    trustProxy: options.trustProxy ?? (nodeEnv === "production" || process.env.TRUST_PROXY === "1"),
    trustedProxyHops: options.trustedProxyHops ?? (Number(process.env.TRUSTED_PROXY_HOPS) || 1),
    maxUploadBytes: options.maxUploadBytes ?? (Number(process.env.MAX_UPLOAD_BYTES) || DEFAULTS.maxUploadBytes),
    maxDecompressedBytes:
      options.maxDecompressedBytes ?? (Number(process.env.MAX_DECOMPRESSED_BYTES) || DEFAULTS.maxDecompressedBytes),
    maxJsonBytes: options.maxJsonBytes ?? (Number(process.env.MAX_JSON_BYTES) || DEFAULTS.maxJsonBytes),
    parseTimeoutMs: options.parseTimeoutMs ?? (Number(process.env.PARSE_TIMEOUT_MS) || 45_000),
    maxConcurrentUploads: options.maxConcurrentUploads ?? (Number(process.env.MAX_CONCURRENT_UPLOADS) || 2),
    maxConcurrentParses: options.maxConcurrentParses ?? (Number(process.env.MAX_CONCURRENT_PARSES) || 1),
    tempRoot: options.tempRoot ?? process.env.TEMP_ROOT ?? os.tmpdir(),
    workerPath: options.workerPath ?? WORKER_PATH,
    verifyToken: options.verifyToken,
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

  let activeUploads = 0;
  let activeParses = 0;

  function checkWriteRateLimits(req, user) {
    const ip = getClientIp(req, {
      trustProxy: config.trustProxy,
      trustedProxyHops: config.trustedProxyHops,
    });
    // Key authenticated writes by UID first so spoofed headers cannot bypass quotas, plus IP defense-in-depth
    if (user && user.uid && user.mode === "firebase") {
      const userCheck = writeRateLimit(`uid:${user.uid}`);
      if (!userCheck.allowed) return userCheck;
    }
    return writeRateLimit(`ip:${ip}`);
  }

  const requestHandler = async (req, res) => {
    try {
      let url;
      try {
        // Parse against constant base so malformed Host headers never cause 500s
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        return sendJson(res, 400, { code: "INVALID_URL", error: "Malformed request URL." }, { req });
      }
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/healthz") {
        return sendJson(
          res,
          200,
          {
            ok: true,
            activeUploads,
            activeParses,
            protocol: config.useHttp2 ? "h2c" : "http/1.1",
            authMode: config.allowUnauthenticatedUploads && config.nodeEnv !== "production" ? "local-dev" : "firebase",
          },
          { req }
        );
      }

      if (req.method === "GET" && STATIC_FILES.has(pathname)) {
        const asset = STATIC_FILES.get(pathname);
        return await sendStaticFile(res, asset.file, asset.type, { noIndex: asset.noIndex });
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

        const rawText = await readUtf8BodyWithLimit(req, config.maxJsonBytes);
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
        const auth = await authorizeWriteRequest(req, config);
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

        if (activeUploads >= config.maxConcurrentUploads) {
          return sendJson(
            res,
            503,
            { code: "UPLOADER_BUSY", error: "Too many concurrent demo uploads. Retry in a few seconds." },
            { extraHeaders: { "Retry-After": "5" }, req }
          );
        }

        activeUploads++;
        let jobDir = null;
        let uploaded = null;
        try {
          uploaded = await streamUploadToJobDir(req, config.maxUploadBytes, config.tempRoot);
          jobDir = uploaded.jobDir;
        } finally {
          activeUploads = Math.max(0, activeUploads - 1);
        }

        if (activeParses >= config.maxConcurrentParses) {
          await fs.promises.rm(jobDir, { recursive: true, force: true }).catch(() => {});
          return sendJson(
            res,
            503,
            { code: "PARSER_BUSY", error: "Parser is busy with another match. Retry in a few seconds." },
            { extraHeaders: { "Retry-After": "5" }, req }
          );
        }

        activeParses++;
        try {
          const parsedPayload = await parseInIsolatedWorker(uploaded.inputPath, jobDir, {
            maxDecompressedBytes: config.maxDecompressedBytes,
            timeoutMs: config.parseTimeoutMs,
            workerPath: config.workerPath,
          });

          const validation = validateReceiptsPayload(JSON.stringify(parsedPayload), {
            maxJsonBytes: config.maxJsonBytes,
          });
          if (!validation.ok) {
            return sendJson(res, 422, { code: validation.code, error: validation.error }, { req });
          }

          const saved = await store.save(validation.data, { ownerUid: auth.user.uid, source: "demo-upload" });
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
        } finally {
          activeParses = Math.max(0, activeParses - 1);
          if (jobDir) {
            await fs.promises.rm(jobDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      }

      return sendJson(res, 404, { error: "Not found." }, { req });
    } catch (err) {
      if (res.writableEnded) return;
      const status = err && err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      const code = err && err.code ? err.code : "INTERNAL_ERROR";
      const message =
        status >= 500 && config.nodeEnv === "production" ? "Internal server error." : err.message || "Request failed.";
      sendJson(res, status, { code, error: message }, { closeConnection: Boolean(err?.closeConnection || status === 413), req });
    }
  };

  const server = config.useHttp2 ? http2.createServer(requestHandler) : http.createServer(requestHandler);

  // Allow up to 5 minutes for large demo uploads on slower home uplinks (aligned with Cloud Run request timeout)
  if (!config.useHttp2) {
    server.requestTimeout = 300_000;
    server.headersTimeout = 15_000;
    server.keepAliveTimeout = 65_000;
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
      }, env=${config.nodeEnv}, localUnauth=${config.allowUnauthenticatedUploads && config.nodeEnv !== "production"})`
    );
  });
}

module.exports = { createAppServer };
