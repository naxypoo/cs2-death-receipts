# CS2 Death Receipts — Hardened Cloud Run / Antigravity Apps Prototype

Draft web backend + viewer prototype for hosting CS2 Death Receipts on **Google Cloud Run / Antigravity Apps** (with zero extra npm packages beyond the existing repo dependencies).

## Security & ToS Threat Model

| Risk | Mitigation in this prototype |
| --- | --- |
| **FACEIT ToS / paused Downloads API** | No FACEIT scraping, no personal cookies, no automated downloads. Users click **Watch Demo** on FACEIT and drop the `.dem.zst` (or upload `.receipts.json` from local `cli.js`). |
| **SSRF / GCP metadata token theft** | Zero server-side URL fetching endpoints exist. |
| **Zstd zip bomb & `/tmp` (`tmpfs`) leaks** | `decompressZstdSafe()` validates Zstd magic (`28 b5 2f fd`), enforces a hard streaming decompressed byte cap (`1200 MB` default), verifies CS2 `PBDEMS2\0` magic on the first 8 decompressed bytes, and deletes the compressed upload immediately after decompression. All job files live in a parent-owned temp directory (`cdr-job-*`) removed in `server.js`'s `finally` even if the worker is killed with `SIGKILL`. |
| **Native parser crash / deadlock / DoS** | Runs in an isolated `child_process.fork` worker (`parse-worker.js`) with stripped env, drained `stderr`, hard timeout (`45s`), separate upload vs. parse concurrency caps, and `Connection: close` on HTTP/1.x `413` rejections. |
| **Stored XSS & schema tampering** | Strict CSP (`script-src 'self'`, `style-src 'self'`), `textContent`-only DOM rendering in `viewer.js`, recursive prototype-pollution blocking via strict JSON reviver, deduplicated flags, and v3 `movementCheck` verification against the sanitized record (preserving `flashed`, `defusing`, `planting`, `reload_ms`, and `steamid`). |
| **Auth, XFF spoofing & Firestore spam** | `firestore.rules` blocks all direct client writes (`allow read, write: if false`). Backend write routes fail closed in `NODE_ENV=production` unless Firebase RS256 ID token auth is configured (`Object.hasOwn` kid lookup + key-rotation refresh + fetch timeout), rate-limit authenticated writes by `uid` + right-side `X-Forwarded-For` IP (`TRUSTED_PROXY_HOPS`), and require `FIRESTORE_PROJECT_ID` in production (30-day `expiresAt` TTL). |
| **Local store safety & path traversal** | Match IDs are strictly validated UUIDv4 strings (`crypto.randomUUID()`). `LocalMatchStore` only reads/prunes `match-<uuidv4>.json` files, never touching unrelated JSON files in `DATA_DIR`. |

## Run Locally

```bash
# From repo root (after npm ci)
ALLOW_UNAUTHENTICATED_UPLOADS=1 node app/server.js
```

Open `http://127.0.0.1:8080/` and drop either a `.dem.zst` / `.dem` file or a `.receipts.json` exported by `cli.js`.

## Run Security & Functional Tests

```bash
node --test metrics.test.js app/security.test.js
```

## Cloud Run / Antigravity Apps Deployment Paths (When Ready)

1. **Recommended low-cost / Starter Tier path (`.receipts.json` uploads over HTTP/1.1):**
   - Keep `USE_HTTP2=0` (default HTTP/1.1). Users run local `cli.js` and upload the `~125 KB` `.receipts.json` (never hits Cloud Run's 32 MiB HTTP/1.1 ingress limit or `/tmp` RAM limits).
2. **Full `.dem.zst` / `.dem` parsing on Cloud Run (requires HTTP/2 `h2c` + ≥4 GiB RAM):**
   - Cloud Run's HTTP/1.1 ingress rejects requests >32 MiB before reaching Node. Deploy with `--use-http2` **and** set `USE_HTTP2=1` so `app/server.js` runs a cleartext HTTP/2 (`h2c`) server (`node:http2`) and the Dockerfile `HEALTHCHECK` probes over `h2c`.
   - Allocate **≥4 GiB RAM** (decompressed OT `.dem` up to 1.2 GB in `/tmp` `tmpfs` + Node + `demoparser2`), `MAX_CONCURRENT_PARSES=1`, `--timeout=300`, and `--max-instances=2`.
3. **Production environment variables:**
   - `NODE_ENV=production`
   - `FIREBASE_PROJECT_ID=<your-project-id>` (required for write routes; optionally set `ALLOWED_UPLOAD_EMAILS=you@example.com`)
   - `FIRESTORE_PROJECT_ID=<your-project-id>` (required in production unless `ALLOW_EPHEMERAL_STORE=1`; enable Firestore TTL policy on `matches.expiresAt`)
   - Note: `index.html` currently uses a manual Bearer token field until a browser Google Sign-In UI + matching CSP is added.
   - Build Docker image from repo root: `docker build -f app/Dockerfile .` (BuildKit automatically uses `app/Dockerfile.dockerignore`).
