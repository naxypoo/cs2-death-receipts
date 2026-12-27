"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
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

function sendJson(res, status, body, { noIndex = true, extraHeaders = {} } = {}) {
  applySecurityHeaders(res, { noIndex });
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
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
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        reject(createHttpError(413, "BODY_TOO_LARGE", `Body exceeds ${Math.round(maxBytes / 1024)} KB limit.`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    });
    req.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client."));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function streamUploadToTempFile(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const tempPath = path.join(os.tmpdir(), `cdr-upload-${crypto.randomUUID()}.bin`);
    const ws = fs.createWriteStream(tempPath, { mode: 0o600 });
    let total = 0;
    let settled = false;

    const fail = async (err) => {
      if (settled) return;
      settled = true;
      req.pause();
      ws.destroy();
      try {
        await fs.promises.unlink(tempPath);
      } catch {
        // ignore
      }
      reject(err);
    };

    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      fail(
        createHttpError(
          413,
          "UPLOAD_TOO_LARGE",
          `Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`
        )
      );
      return;
    }

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(
          createHttpError(
            413,
            "UPLOAD_TOO_LARGE",
            `Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`
          )
        );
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
      resolve({ tempPath, bytes: total });
    });

    req.on("aborted", () => fail(createHttpError(499, "CLIENT_ABORTED", "Upload aborted by client.")));
    req.on("error", (err) => fail(err));
    ws.on("error", (err) => fail(err));
  });
}

function parseInIsolatedWorker(inputPath, { maxDecompressedBytes, timeoutMs, workerPath = WORKER_PATH }) {
  return new Promise((resolve, reject) => {
    // Strip secrets/tokens from the parser subprocess environment
    const safeEnv = {
      NODE_ENV: process.env.NODE_ENV || "development",
      PATH: process.env.PATH || "",
      TEMP: process.env.TEMP || os.tmpdir(),
      TMP: process.env.TMP || os.tmpdir(),
      TMPDIR: process.env.TMPDIR || os.tmpdir(),
      SystemRoot: process.env.SystemRoot || "",
    };

    const child = fork(workerPath, [], {
      env: safeEnv,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(createHttpError(504, "PARSE_TIMEOUT", "Demo parsing timed out."));
    }, timeoutMs);

    child.on("message", (msg) => {
      if (settled) return;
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
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        createHttpError(
          500,
          "WORKER_CRASHED",
          `Parser worker exited unexpectedly (code=${code}, signal=${signal || "none"}).`
        )
      );
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createHttpError(500, "WORKER_ERROR", err.message || "Worker error."));
    });

    child.send({ inputPath, maxDecompressedBytes });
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
  const config = {
    nodeEnv,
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
    maxUploadBytes: options.maxUploadBytes ?? (Number(process.env.MAX_UPLOAD_BYTES) || DEFAULTS.maxUploadBytes),
    maxDecompressedBytes:
      options.maxDecompressedBytes ?? (Number(process.env.MAX_DECOMPRESSED_BYTES) || DEFAULTS.maxDecompressedBytes),
    maxJsonBytes: options.maxJsonBytes ?? (Number(process.env.MAX_JSON_BYTES) || DEFAULTS.maxJsonBytes),
    parseTimeoutMs: options.parseTimeoutMs ?? (Number(process.env.PARSE_TIMEOUT_MS) || 45_000),
    maxConcurrentParses: options.maxConcurrentParses ?? (Number(process.env.MAX_CONCURRENT_PARSES) || 1),
    workerPath: options.workerPath ?? WORKER_PATH,
    verifyToken: options.verifyToken,
  };

  const store =
    options.store ||
    (process.env.FIRESTORE_PROJECT_ID
      ? new FirestoreMatchStore({
          projectId: process.env.FIRESTORE_PROJECT_ID,
          ttlDays: Number(process.env.MATCH_TTL_DAYS) || 30,
        })
      : new LocalMatchStore({
          dir: options.storeDir || process.env.DATA_DIR,
          ttlDays: Number(process.env.MATCH_TTL_DAYS) || 30,
        }));

  const rateLimit =
    options.rateLimiter ||
    createRateLimiter({
      windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
      maxRequests: Number(process.env.RATE_LIMIT_MAX_UPLOADS) || 10,
    });

  let activeParses = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/healthz") {
        return sendJson(res, 200, {
          ok: true,
          activeParses,
          authMode: config.allowUnauthenticatedUploads && config.nodeEnv !== "production" ? "local-dev" : "firebase",
        });
      }

      if (req.method === "GET" && STATIC_FILES.has(pathname)) {
        const asset = STATIC_FILES.get(pathname);
        return await sendStaticFile(res, asset.file, asset.type, { noIndex: asset.noIndex });
      }

      // Shareable match viewer route: /m/<uuid>
      if (req.method === "GET" && pathname.startsWith("/m/")) {
        const id = pathname.slice(3);
        if (!isValidMatchId(id)) {
          return sendJson(res, 404, { error: "Match not found." });
        }
        return await sendStaticFile(res, "viewer.html", "text/html; charset=utf-8", { noIndex: true });
      }

      // Fetch stored match JSON: GET /api/matches/<uuid>
      if (req.method === "GET" && pathname.startsWith("/api/matches/")) {
        const id = pathname.slice("/api/matches/".length);
        if (!isValidMatchId(id)) {
          return sendJson(res, 404, { error: "Match not found." });
        }
        const record = await store.get(id);
        if (!record) {
          return sendJson(res, 404, { error: "Match not found or expired." });
        }
        return sendJson(res, 200, {
          id: record.id,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
          payload: record.payload,
        });
      }

      // Write route 1: Upload pre-parsed receipts.json (<= 512 KB)
      if (req.method === "POST" && pathname === "/api/upload-json") {
        const auth = await authorizeWriteRequest(req, config);
        if (!auth.ok) return sendJson(res, auth.status, { code: auth.code, error: auth.error });

        const rl = rateLimit(getClientIp(req, config.trustProxy));
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { code: "RATE_LIMITED", error: "Too many uploads. Please wait before retrying." },
            { extraHeaders: { "Retry-After": String(rl.retryAfterSec) } }
          );
        }

        const rawText = await readUtf8BodyWithLimit(req, config.maxJsonBytes);
        const validation = validateReceiptsPayload(rawText, { maxJsonBytes: config.maxJsonBytes });
        if (!validation.ok) {
          return sendJson(res, validation.status, { code: validation.code, error: validation.error });
        }

        const saved = await store.save(validation.data, { ownerUid: auth.user.uid, source: "json-upload" });
        return sendJson(res, 201, {
          id: saved.id,
          shareUrl: `/m/${saved.id}`,
          createdAt: saved.createdAt,
          expiresAt: saved.expiresAt,
          summary: summarizeMatch(validation.data),
        });
      }

      // Write route 2: Upload raw .dem or .dem.zst (parsed in isolated worker)
      if (req.method === "POST" && pathname === "/api/upload-demo") {
        const auth = await authorizeWriteRequest(req, config);
        if (!auth.ok) return sendJson(res, auth.status, { code: auth.code, error: auth.error });

        const rl = rateLimit(getClientIp(req, config.trustProxy));
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            { code: "RATE_LIMITED", error: "Too many uploads. Please wait before retrying." },
            { extraHeaders: { "Retry-After": String(rl.retryAfterSec) } }
          );
        }

        if (activeParses >= config.maxConcurrentParses) {
          return sendJson(
            res,
            503,
            { code: "PARSER_BUSY", error: "Parser is busy with another match. Retry in a few seconds." },
            { extraHeaders: { "Retry-After": "5" } }
          );
        }

        activeParses++;
        let tempPath = null;
        try {
          const uploaded = await streamUploadToTempFile(req, config.maxUploadBytes);
          tempPath = uploaded.tempPath;

          const parsedPayload = await parseInIsolatedWorker(tempPath, {
            maxDecompressedBytes: config.maxDecompressedBytes,
            timeoutMs: config.parseTimeoutMs,
            workerPath: config.workerPath,
          });

          const validation = validateReceiptsPayload(JSON.stringify(parsedPayload), {
            maxJsonBytes: config.maxJsonBytes,
          });
          if (!validation.ok) {
            return sendJson(res, 422, { code: validation.code, error: validation.error });
          }

          const saved = await store.save(validation.data, { ownerUid: auth.user.uid, source: "demo-upload" });
          return sendJson(res, 201, {
            id: saved.id,
            shareUrl: `/m/${saved.id}`,
            createdAt: saved.createdAt,
            expiresAt: saved.expiresAt,
            summary: summarizeMatch(validation.data),
          });
        } finally {
          activeParses = Math.max(0, activeParses - 1);
          if (tempPath) {
            await fs.promises.unlink(tempPath).catch(() => {});
          }
        }
      }

      return sendJson(res, 404, { error: "Not found." });
    } catch (err) {
      if (res.writableEnded) return;
      const status = err && err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      const code = err && err.code ? err.code : "INTERNAL_ERROR";
      const message = status >= 500 && config.nodeEnv === "production" ? "Internal server error." : err.message || "Request failed.";
      sendJson(res, status, { code, error: message });
    }
  });

  // Guard against slowloris / hanging connections
  server.requestTimeout = 120_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 65_000;

  return { server, store, config };
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.HOST || "0.0.0.0";
  const { server, config } = createAppServer();
  server.listen(port, host, () => {
    console.log(
      `CS2 Death Receipts prototype listening on http://${host}:${port} (env=${config.nodeEnv}, localUnauth=${
        config.allowUnauthenticatedUploads && config.nodeEnv !== "production"
      })`
    );
  });
}

module.exports = { createAppServer };
