#!/usr/bin/env node
// Permanent zero-dependency verification script for cs2-death-receipts (CLI + Cloud Run app + mockup).
// Usage:
//   node tests/verify-app.mjs                     # static security checks + local server + headless Chrome
//   node tests/verify-app.mjs --static-only       # static syntax/security checks only (for CI)
//   node tests/verify-app.mjs --screenshots <dir> # also save desktop/mobile PNG screenshots

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

function parseArgs(argv) {
  const opts = { staticOnly: false, screenshotsDir: '' };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--static-only') opts.staticOnly = true;
    else if (argv[i] === '--screenshots') opts.screenshotsDir = argv[++i] || '';
  }
  return opts;
}

const OPTS = parseArgs(process.argv);

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    console.log(`  PASS: ${name}`);
  } else {
    failed++;
    const msg = `${name}${detail ? ' — ' + detail : ''}`;
    failures.push(msg);
    console.error(`  FAIL: ${msg}`);
  }
}

function findBrowserExecutable() {
  const envBin = process.env.CHROME_PATH || process.env.CHROMIUM_PATH;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
    ? [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return candidates.find(p => fs.existsSync(p)) || '';
}

console.log('\n=== 1. STATIC SYNTAX, SECURITY & CONTAINER IGNORE CHECKS ===');
const JS_FILES = [
  'cli.js',
  'metrics.js',
  'app/server.js',
  'app/security.js',
  'app/store.js',
  'app/parse-worker.js',
  'app/public/app.js',
  'app/public/viewer.js',
];

for (const rel of JS_FILES) {
  const full = path.join(ROOT, rel);
  const exists = fs.existsSync(full);
  check(`${rel} exists`, exists);
  if (!exists) continue;
  const src = fs.readFileSync(full, 'utf8').replace(/^#![^\r\n]*/, '');
  let ok = true;
  let err = '';
  try {
    new vm.Script(src, { filename: rel });
  } catch (e) {
    ok = false;
    err = e.message;
  }
  check(`${rel} JS syntax valid`, ok, err);
}

// XSS check on viewer.js
{
  const viewerSrc = fs.readFileSync(path.join(ROOT, 'app/public/viewer.js'), 'utf8');
  check('app/public/viewer.js uses zero innerHTML assignments', !/\.innerHTML\b/.test(viewerSrc));
}

// Deny-all Firestore rules check
{
  const rules = fs.readFileSync(path.join(ROOT, 'app/firestore.rules'), 'utf8');
  check('app/firestore.rules enforces deny-all client access', /allow\s+read,\s*write:\s*if\s+false\s*;/.test(rules));
}

// Cloud Build & Docker ignore safety checks
for (const rel of ['.gcloudignore', 'app/Dockerfile.dockerignore']) {
  const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const lines = txt.split(/\r?\n/).map(l => l.trim());
  const required = ['.git', '.env', '*.dem', '*.dem.zst'];
  const hasNodeModules = lines.some(l => l === 'node_modules' || l === 'node_modules/');
  const hasTests = lines.some(l => l === 'tests' || l === 'tests/');
  check(`${rel} excludes secrets, raw demos, node_modules, and tests`,
    required.every(r => lines.includes(r)) && hasNodeModules && hasTests,
    `missing required ignore pattern in ${rel}`
  );
}

// mockup.html syntax + 0 SteamID64 check
{
  const mockupPath = path.join(ROOT, 'mockup.html');
  const html = fs.readFileSync(mockupPath, 'utf8');
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let count = 0;
  let syntaxOk = true;
  let errMsg = '';
  while ((m = re.exec(html)) !== null) {
    count++;
    try { new vm.Script(m[1], { filename: `mockup.html#script-${count}` }); }
    catch (e) { syntaxOk = false; errMsg = e.message; break; }
  }
  check(`mockup.html inline <script> syntax valid (${count} block(s))`, syntaxOk && count > 0, errMsg);
  check('mockup.html has 0 SteamID64 literals', !/7656119\d{10}/.test(html));
}

if (OPTS.staticOnly) {
  console.log(`\n=== SUMMARY (static-only): ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

console.log('\n=== 2. LIVE LOCAL APP SERVER, SYNTHETIC UPLOAD & HEADLESS CHROME ===');
const { createAppServer } = require(path.join(ROOT, 'app/server.js'));
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdr-verify-store-'));
const { server } = createAppServer({ storeDir, allowUnauthenticatedUploads: true });

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

let chromeProc;
let cdp;
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdr-verify-chrome-'));

try {
  // 2A. Health endpoint
  const healthRes = await fetch(`${baseUrl}/api/health`);
  const healthJson = await healthRes.json();
  check('GET /api/health returns HTTP 200 JSON', healthRes.status === 200 && Boolean(healthJson), `status=${healthRes.status}`);

  // 2B. Upload synthetic v3 JSON match and verify strict headers
  const syntheticMatch = {
    schema_version: 3,
    map: 'de_anubis',
    tickrate: 64,
    parsed_ms: 15,
    players: [
      {
        steamid: 'p01',
        name: 'VerifyPlayer',
        team_num: 2,
        deaths_total: 1,
        movement_borderline: 0,
        movement_eligible: 1,
        flag_counts: { FAILED_COUNTER_STRAFE: 1, CAUGHT_UTIL_OR_KNIFE: 0, MID_AIR_SHOT: 0, CROSSFIRED: 0 },
        deaths: [
          {
            round: 9,
            tick: 67181,
            place: 'Mid',
            killer_name: 'EnemyOne',
            killer_weapon: 'ak47',
            headshot: true,
            holding: 'ak47',
            after_round_end: false,
            non_combat_cause: null,
            engage_dist_u: 640,
            adjacent_speed_u: 145,
            traded: false,
            trade_ms: null,
            movement_check: 'over',
            equipment: { previous_item: null, equipped_ms: null, switch_status: null },
            flashed: false,
            defusing: false,
            planting: false,
            reload_ms: null,
            nearest_mate_dist_u: 420,
            crossfire_enemies: 1,
            prior_gun_damage: 0,
            flags: ['FAILED_COUNTER_STRAFE'],
            shots: [{ tick: 67165, ms_before: -250, weapon: 'ak47', speed_u: 148, threshold_u: 73, posture: 'STAND', hit: null }],
          },
        ],
      },
    ],
  };

  const uploadRes = await fetch(`${baseUrl}/api/upload-json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(syntheticMatch),
  });
  const uploadBody = await uploadRes.json();
  const shareUrl = uploadBody?.shareUrl || '';
  check('POST /api/upload-json stores synthetic v3 match and returns /m/<uuid>',
    uploadRes.status === 201 && /^\/m\/[0-9a-f-]{36}$/i.test(shareUrl),
    `status=${uploadRes.status} body=${JSON.stringify(uploadBody)}`
  );

  // 2C. Security headers on / and /m/<uuid>
  const homeRes = await fetch(`${baseUrl}/`);
  const homeCsp = homeRes.headers.get('content-security-policy') || '';
  check('GET / returns HTTP 200 with strict script-src self CSP', homeRes.status === 200 && homeCsp.includes("script-src 'self'"), homeCsp);

  const matchRes = await fetch(`${baseUrl}${shareUrl}`);
  const matchCsp = matchRes.headers.get('content-security-policy') || '';
  const matchRobots = matchRes.headers.get('x-robots-tag') || '';
  const matchRef = matchRes.headers.get('referrer-policy') || '';
  check('GET /m/<uuid> returns HTTP 200 with strict CSP, no-referrer, and noindex',
    matchRes.status === 200 &&
    matchCsp.includes("script-src 'self'") &&
    matchRef === 'no-referrer' &&
    /noindex/i.test(matchRobots),
    `status=${matchRes.status} ref=${matchRef} robots=${matchRobots}`
  );

  // 2D. Headless Chrome layout & runtime error check
  const browserBin = findBrowserExecutable();
  if (!browserBin) {
    check('Headless Chrome/Edge binary available', false, 'No Chrome/Edge found. Set CHROME_PATH or run with --static-only.');
  } else {
    if (OPTS.screenshotsDir) fs.mkdirSync(OPTS.screenshotsDir, { recursive: true });
    const cdpPort = 9350 + Math.floor(Math.random() * 400);
    chromeProc = spawn(browserBin, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-background-networking',
      '--disable-sync',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ], { stdio: 'ignore' });

    let wsUrl = '';
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
        const list = await r.json();
        const t = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl);
        if (t) { wsUrl = t.webSocketDebuggerUrl; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    if (!wsUrl) throw new Error('Timed out waiting for Chrome CDP');

    class CDP {
      constructor(url) {
        this.ws = new WebSocket(url);
        this.id = 0;
        this.pending = new Map();
        this.listeners = new Map();
        this.ready = new Promise((res, rej) => {
          this.ws.addEventListener('open', res);
          this.ws.addEventListener('error', rej);
        });
        this.ws.addEventListener('message', (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.id) {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) p.reject(new Error(msg.error.message));
              else p.resolve(msg.result);
            }
          } else if (msg.method) {
            for (const cb of (this.listeners.get(msg.method) || [])) cb(msg.params);
          }
        });
      }
      on(m, cb) {
        if (!this.listeners.has(m)) this.listeners.set(m, []);
        this.listeners.get(m).push(cb);
      }
      send(method, params = {}) {
        const id = ++this.id;
        return new Promise((resolve, reject) => {
          this.pending.set(id, { resolve, reject });
          this.ws.send(JSON.stringify({ id, method, params }));
        });
      }
      async eval(expr) {
        const res = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
        if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
        return res.result.value;
      }
      async setViewport(w, h, mob = false) {
        await this.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mob ? 2 : 1, mobile: mob });
        await new Promise(r => setTimeout(r, 100));
      }
      async goto(url) {
        let done = false;
        const p = new Promise(resolve => {
          this.on('Page.loadEventFired', () => { if (!done) { done = true; resolve(); } });
          setTimeout(() => { if (!done) { done = true; resolve(); } }, 4000);
        });
        await this.send('Page.navigate', { url });
        await p;
        await new Promise(r => setTimeout(r, 250));
      }
      async maybeShot(file) {
        if (!OPTS.screenshotsDir) return;
        const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(OPTS.screenshotsDir, file), Buffer.from(data, 'base64'));
      }
      close() { this.ws.close(); }
    }

    cdp = new CDP(wsUrl);
    await cdp.ready;
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');

    const pageErrors = [];
    const externalRequests = [];
    cdp.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception'));
    cdp.on('Network.requestWillBeSent', p => {
      const u = p.request.url;
      if (!u.startsWith(baseUrl) && !u.startsWith('data:') && !u.startsWith('blob:')) externalRequests.push(u);
    });

    for (const [label, route] of [['upload-home', '/'], ['match-viewer', shareUrl]]) {
      await cdp.setViewport(1440, 900, false);
      await cdp.goto(baseUrl + route);
      const deskOk = await cdp.eval('document.title.length > 0 && document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1');
      check(`${label} (${route}) renders cleanly at 1440px`, deskOk);
      await cdp.maybeShot(`${label}-1440.png`);

      if (label === 'match-viewer') {
        await new Promise(r => setTimeout(r, 350));
        const renderedPlayer = await cdp.eval(`document.body.innerText.includes('VerifyPlayer') && /anubis/i.test(document.body.innerText)`);
        check('Match viewer renders uploaded VerifyPlayer & Anubis receipt cleanly', renderedPlayer);
      }

      for (const [w, h] of [[390, 844], [320, 568]]) {
        await cdp.setViewport(w, h, true);
        const mobOk = await cdp.eval('document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1');
        check(`${label} has no horizontal overflow at ${w}px`, mobOk);
      }
      await cdp.maybeShot(`${label}-320.png`);
    }

    check('Zero uncaught JS exceptions on / and /m/<uuid>', pageErrors.length === 0, JSON.stringify(pageErrors));
    check('Zero unexpected external network requests in local app test', externalRequests.length === 0, JSON.stringify(externalRequests));
  }
} finally {
  if (cdp) { try { cdp.close(); } catch {} }
  if (chromeProc) { try { chromeProc.kill(); } catch {} }
  await new Promise(resolve => server.close(resolve));
  setTimeout(() => {
    try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }, 300);
}

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  console.error('Failures:\n - ' + failures.join('\n - '));
  process.exit(1);
}
process.exit(0);
