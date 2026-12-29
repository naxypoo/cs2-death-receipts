# CS2 Death Receipts — What Must Always Work

Plain-English checklist of core parser, viewer, and Cloud Run web app guarantees. Checked automatically by `npm test` (`metrics.test.js` + `app/security.test.js`) and `node tests/verify-app.mjs`. Whenever a new feature is added, add a line here and a matching automated check.

## 1. Demo Parser & Mechanical Metrics (`cli.js`, `metrics.js`)
- Only the opening shot decides movement verdicts (`within`, `borderline`, `over`), requiring both opening and adjacent tick readings to exceed the buffered speed line before flagging `FAILED_COUNTER_STRAFE`.
- Engagement range uses opening 3D distance (`> 350u` eligible; `<= 350u` close-range exempt).
- Sniper knife quick-switches within 1.0s of firing (direct switch only) are exempt from `CAUGHT_UTIL_OR_KNIFE`.
- Post-round deaths and non-combat deaths (bomb, fire, world) remain counted for scoreboard parity without false mechanical flags.
- Temp files created during `.dem.zst` decompression are always cleaned up.
- Demo parsing batches all game events into a single `parseEvents()` pass and all needed snapshots into a single `parseTicks()` pass with exact output parity.

## 2. Cloud Run Upload App Security (`app/` — `receipts.jonnyhwang.com`)
- Zero SSRF/URL fetching endpoints; users drop local `.dem.zst`, `.dem`, or `.receipts.json` files directly.
- Zstd zip-bomb protection enforces streaming byte caps and checks CS2 `PBDEMS2\0` magic before parsing inside an isolated child worker (`parse-worker.js`) with hard timeouts (`120s` default) and temp-dir cleanup.
- Production `504 PARSE_TIMEOUT` surfaces `"Demo parsing timed out."` instead of `"Internal server error."` while keeping unexpected `500` errors sanitized, and `/api/upload-demo` logs non-PII stage timings (`uploadMs`, `decompressMs`, `parseMs`, `workerMs`, `totalMs`).
- Production mode (`NODE_ENV=production`) fails closed unless Firebase ID token verification and Firestore storage (30-day TTL) are configured; `app/firestore.rules` blocks all direct client SDK reads/writes (`allow read, write: if false`).
- Viewer (`app/public/viewer.js`) renders strictly with `textContent` (zero `innerHTML`) under strict `script-src 'self'` CSP, and `/m/<uuid>` share pages carry `no-referrer` and `noindex`.

## 3. Web App UI & Static Mockup (`app/public/`, `mockup.html`)
- Both `/` (upload page) and `/m/<uuid>` (shared match viewer) render cleanly with zero console errors and zero horizontal overflow on desktop (`1440px`) and phones (`390px`, `320px`).
- `mockup.html` has valid inline JavaScript, contains zero SteamID64 identifiers, and stays coordinated with `jonnyhwang.com/receipts.html`.
- `.gcloudignore` and `app/Dockerfile.dockerignore` exclude secrets (`.env*`), raw demos (`*.dem`, `*.dem.zst`), `node_modules`, `out/`, and `tests/` from container builds.
