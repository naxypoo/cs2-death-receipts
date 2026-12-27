# CS2 Death Receipts — Hardened Cloud Run / Antigravity Apps Prototype

Draft web backend + viewer prototype for hosting CS2 Death Receipts on **Google Cloud Run / Antigravity Apps** (with zero extra npm packages beyond the existing repo dependencies).

## Security & ToS Threat Model

| Risk | Mitigation in this prototype |
| --- | --- |
| **FACEIT ToS / paused Downloads API** | No FACEIT scraping, no personal cookies, no automated downloads. Users click **Watch Demo** on FACEIT and drop the `.dem.zst` (or upload `.receipts.json` from local `cli.js`). |
| **SSRF / GCP metadata token theft** | Zero server-side URL fetching endpoints exist. |
| **Zstd zip bomb in Cloud Run `/tmp` (`tmpfs`)** | `decompressZstdSafe()` validates Zstd magic (`28 b5 2f fd`), enforces a hard streaming decompressed byte cap (`1200 MB` default), verifies CS2 `PBDEMS2\0` magic on the first 8 decompressed bytes, and deletes partial temp files on error. |
| **Native parser crash / CPU DoS (`@laihoe/demoparser2`)** | Runs in an isolated `child_process.fork` worker (`parse-worker.js`) with stripped environment variables, a hard timeout (`45s`), and a strict concurrency cap (`MAX_CONCURRENT_PARSES=1`). |
| **Stored XSS (malicious Steam nicknames / JSON)** | Strict CSP (`script-src 'self'`, no inline scripts), `textContent`-only DOM rendering in `viewer.js`, and strict schema + prototype-pollution validation in `validateReceiptsPayload()`. |
| **Firestore spam / unauthorized writes** | `firestore.rules` blocks all direct client writes (`allow read, write: if false`). Backend write routes fail closed in `NODE_ENV=production` unless Firebase Auth (`FIREBASE_PROJECT_ID`) verifies a valid Google Sign-In RS256 ID token, plus per-IP sliding-window rate limiting and 30-day match TTL (`expiresAt`). |
| **Path traversal / link guessing** | Match IDs are strictly validated UUIDv4 strings (`crypto.randomUUID()`). SteamID64s are preserved in receipts as requested; shared pages set `X-Robots-Tag: noindex, nofollow`. |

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

## Cloud Run / Antigravity Apps Notes (When You Are Ready to Deploy)

1. **HTTP/2 for >32 MB `.dem.zst` uploads:** Cloud Run HTTP/1.1 caps request bodies at 32 MB. Enable end-to-end HTTP/2 on the Cloud Run service (or stick to `.receipts.json` uploads if you want <1 MB payloads).
2. **RAM & concurrency:** Allocate at least **2 GiB RAM** (remember `/tmp` shares container RAM on Cloud Run, and long overtime CS2 demos can decompress up to ~800 MB–1.2 GB) with `MAX_CONCURRENT_PARSES=1` and a conservative `--max-instances=2`. Both `MAX_UPLOAD_BYTES` (default `750 MB`) and `MAX_DECOMPRESSED_BYTES` (default `1200 MB`) are configurable via env vars.
3. **Environment variables:**
   - `NODE_ENV=production`
   - `FIREBASE_PROJECT_ID=<your-project-id>` (required for write routes; optionally set `ALLOWED_UPLOAD_EMAILS=you@example.com` to restrict uploads to yourself)
   - `FIRESTORE_PROJECT_ID=<your-project-id>` (enables Firestore persistence; configure a Firestore TTL policy on `matches.expiresAt`)
4. **Never set `ALLOW_UNAUTHENTICATED_UPLOADS=1` in production** (the code also explicitly ignores it whenever `NODE_ENV=production`).
