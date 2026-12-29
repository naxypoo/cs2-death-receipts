# CS2 Death Receipts — Hardened Cloud Run / Antigravity Apps Prototype

Draft web backend + viewer prototype for hosting CS2 Death Receipts on **Google Cloud Run / Antigravity Apps** (with zero extra npm packages beyond the existing repo dependencies).

## Security & ToS Threat Model

| Risk | Mitigation in this prototype |
| --- | --- |
| **FACEIT ToS / paused Downloads API** | No FACEIT scraping, no personal cookies, no automated downloads. Users click **Watch Demo** on FACEIT and drop the `.dem.zst` (or upload `.receipts.json` from local `cli.js`). |
| **SSRF / GCP metadata token theft** | Zero server-side URL fetching endpoints exist. |
| **Zstd zip bomb & `/tmp` (`tmpfs`) leaks** | `decompressZstdSafe()` validates Zstd magic (`28 b5 2f fd`), enforces a hard streaming decompressed byte cap (`1200 MB` default), verifies CS2 `PBDEMS2\0` magic on the first 8 decompressed bytes, and deletes the compressed upload immediately after decompression. All job files live in a parent-owned temp directory (`cdr-job-*`) removed in `server.js`'s `finally` on cancellation, timeout, crash, or `SIGKILL`. |
| **Native parser crash / deadlock / DoS** | Isolated `child_process.fork` worker (`parse-worker.js`) with stripped env, drained `stderr`, hard parse timeout (`120s`), absolute per-request upload deadline (`UPLOAD_TIMEOUT_MS=240000`), combined `MAX_IN_FLIGHT_JOBS=1` admission cap, early cancellation tracking, HTTP/1.x `Connection: close` on 413/408, and HTTP/2 single-stream closure (`NGHTTP2_NO_ERROR`). |
| **Stored XSS & schema tampering** | Strict CSP (`script-src 'self'`, `style-src 'self'`), `textContent`-only DOM rendering in `viewer.js`, recursive prototype-pollution blocking via strict JSON reviver, deduplicated flags, and v2/v3 mechanical consistency validation (preserving `flashed`, `defusing`, `planting`, `reload_ms`, `steamid`, and legacy v1 flags). |
| **Auth, XFF spoofing & Firestore spam** | `firestore.rules` blocks all direct client writes (`allow read, write: if false`). Backend write routes fail closed in `NODE_ENV=production` unless Firebase RS256 ID token auth is configured (`auth_time` validation, `Object.hasOwn` kid lookup, rate-limited key-rotation refresh, 503 cert-outage mapping, sanitized prod errors), rate-limit writes by `uid` + right-side `X-Forwarded-For` IP, and require `FIRESTORE_PROJECT_ID` in production (30-day `expiresAt` TTL). |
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
RUN_LARGE_H2_TEST=1 node --test app/security.test.js
```

## Cloud Run / Antigravity Apps Deployment Notes (When Ready)

1. **Recommended owner-only / Starter Tier path (`DISABLE_DEMO_UPLOADS=1`, HTTP/1.1):**
   - Set `DISABLE_DEMO_UPLOADS=1` to run in explicit JSON-only mode: `POST /api/upload-demo` returns `403 DEMO_UPLOADS_DISABLED` before touching disk or job capacity, `/healthz` reports `demoUploadsEnabled: false`, and the UI switches to `.json`-only.
   - Users run local `cli.js` and upload the `~125 KB` `.receipts.json` over standard HTTP/1.1 (avoids Cloud Run's 32 MiB HTTP/1.1 ingress cap and `/tmp` RAM pressure).
2. **Full `.dem.zst` / `.dem` parsing on Cloud Run (HTTP/2 `h2c` + ≥4 GiB RAM):**
   - Cloud Run's HTTP/1.1 ingress rejects requests >32 MiB before reaching Node. Deploy with `--use-http2` and set `USE_HTTP2=1` so `app/server.js` runs cleartext HTTP/2 (`h2c`) and the Dockerfile `HEALTHCHECK` probes over `h2c`.
   - Set `UPLOAD_TIMEOUT_MS=240000` (4 min) paired with Cloud Run `--timeout=360` (6 min), leaving headroom for upload, parsing (`120s`), GCP metadata token retrieval, Firestore persistence, and temp cleanup.
   - `MAX_IN_FLIGHT_JOBS=1` protects a single container's `/tmp` (`tmpfs`) RAM by holding one combined slot from upload through cleanup and rejecting excess demo requests with `503`. Because Cloud Run autoscaling does not inherently recognize application-level job saturation, pair `MAX_IN_FLIGHT_JOBS=1` with low Cloud Run `--concurrency` (e.g., `1–4` if mostly demo uploads, or split demo parsing from static/viewer traffic) and a bounded `--max-instances` cap (e.g., `2`) on ≥4 GiB RAM.
3. **Production env vars & Google Sign-In setup:**
   - `NODE_ENV=production`
   - `FIREBASE_PROJECT_ID=<your-project-id>` (required for write routes).
   - `FIREBASE_WEB_API_KEY=<public-firebase-web-api-key>` (enables 1-click **Sign in with Google** in the browser via Firebase Auth modular SDK; optionally set `FIREBASE_AUTH_DOMAIN=<custom-domain>` — defaults to `<project-id>.firebaseapp.com` — and `FIREBASE_JS_SDK_VERSION`, default `13.5.1`).
   - In Firebase Console: enable **Authentication → Sign-in method → Google**, and add your Cloud Run hostname (plus `localhost` for testing) under **Authentication → Settings → Authorized domains**.
   - Optional `ALLOWED_UPLOAD_EMAILS=you@example.com` restricts uploads to specific verified emails; leave it unset to allow any signed-in Google account (each bounded by per-UID rate limiting).
   - **Scoped CSP / COOP / Referrer-Policy:** Only `GET /` enables `Cross-Origin-Opener-Policy: same-origin-allow-popups`, `Referrer-Policy: strict-origin-when-cross-origin` (so HTTP-referrer-restricted Firebase Web API keys work), and Google/Firebase auth CSP origins when `FIREBASE_WEB_API_KEY` is configured (no `'unsafe-inline'`). Shared match pages (`/m/<uuid>`) and `/api/*` always keep strict `script-src 'self'`, `connect-src 'self'`, `Referrer-Policy: no-referrer`, and `Cross-Origin-Opener-Policy: same-origin`. Note: `signInWithPopup` is primary; `signInWithRedirect` fallback on cross-origin `<project>.firebaseapp.com` may be blocked by modern browser third-party storage partitioning unless using a custom same-origin `FIREBASE_AUTH_DOMAIN`.
   - `FIRESTORE_PROJECT_ID=<your-project-id>` (required in production unless `ALLOW_EPHEMERAL_STORE=1`; configure Firestore TTL policy on `matches.expiresAt`).
   - **Rate limiting & proxy hops:** Rate limiting is **per-instance in-memory** (not shared across Cloud Run instances; use Cloud Armor / edge limits if scaling out). `getClientIp()` trusts the rightmost `TRUSTED_PROXY_HOPS` (default `1` for Cloud Run's Google Front End); increase `TRUSTED_PROXY_HOPS` only if you add another trusted reverse proxy in front of Cloud Run.
4. **Build context & Cloud Build / Cloud Run commands:**
   - **Do NOT use `gcloud run deploy --source .` directly:** Cloud Run `--source .` only detects a root `Dockerfile` and would fall back to Cloud Buildpacks (which fails because `package.json` has no `start` script and `app/Dockerfile` lives under `app/`).
   - **`.gcloudignore`** (repo root) excludes `.git`, `node_modules`, `out`, `*.dem`, `*.dem.zst`, `.env*`, tests, and `mockup.html` when running `gcloud builds submit`.
   - **`app/Dockerfile.dockerignore`** excludes the same paths for BuildKit (`docker build -f app/Dockerfile .` locally and via `DOCKER_BUILDKIT=1` in `app/cloudbuild.yaml`).
   - **Build + deploy (2-step, after explicit owner approval):**
     ```bash
     # 1. Build & push container image via Cloud Build using app/Dockerfile + BuildKit
     gcloud builds submit --config app/cloudbuild.yaml \
       --substitutions=_IMAGE=<REGION>-docker.pkg.dev/<PROJECT_ID>/<REPO>/cs2-death-receipts:<TAG> .

     # 2. Deploy to Cloud Run with HTTP/2 h2c + 4 GiB RAM
     gcloud run deploy cs2-death-receipts \
       --image=<REGION>-docker.pkg.dev/<PROJECT_ID>/<REPO>/cs2-death-receipts:<TAG> \
       --region=<REGION> --use-http2 --memory=4Gi --timeout=360 --concurrency=1 --max-instances=2 \
       --set-env-vars="NODE_ENV=production,USE_HTTP2=1,FIREBASE_PROJECT_ID=<PROJECT_ID>,FIREBASE_WEB_API_KEY=<WEB_API_KEY>,FIRESTORE_PROJECT_ID=<PROJECT_ID>"
     ```
