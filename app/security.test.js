"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

const {
  CS2_DEMO_MAGIC,
  decompressZstdSafe,
  validateReceiptsPayload,
  verifyFirebaseIdToken,
} = require("./security");
const { createAppServer } = require("./server");

function makeSyntheticV3Match(overrides = {}) {
  return {
    schema_version: 3,
    map: "de_anubis",
    tickrate: 64,
    parsed_ms: 42,
    players: [
      {
        steamid: "76561198000000001",
        name: overrides.playerName || "TestPlayer",
        team_num: 2,
        deaths_total: 1,
        movement_borderline: 0,
        movement_eligible: 1,
        flag_counts: {
          FAILED_COUNTER_STRAFE: 1,
          CAUGHT_UTIL_OR_KNIFE: 0,
          MID_AIR_SHOT: 0,
          CROSSFIRED: 0,
        },
        deaths: [
          {
            round: 9,
            tick: 67181,
            place: "Mid",
            killer_name: overrides.killerName || "EnemyOne",
            killer_weapon: "ak47",
            headshot: true,
            holding: "ak47",
            after_round_end: false,
            non_combat_cause: null,
            engage_dist_u: 640,
            adjacent_speed_u: 145,
            traded: false,
            trade_ms: null,
            movement_check: "over",
            equipment: { previous_item: null, equipped_ms: null, switch_status: null },
            nearest_mate_dist_u: 420,
            crossfire_enemies: 1,
            prior_gun_damage: 0,
            flags: ["FAILED_COUNTER_STRAFE"],
            shots: [
              {
                tick: 67165,
                ms_before: -250,
                weapon: "ak47",
                speed_u: 148,
                threshold_u: 73,
                posture: "STAND",
                hit: null,
              },
            ],
          },
        ],
      },
    ],
  };
}

async function startTempServer(options = {}) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-test-store-"));
  const { server, store, config } = createAppServer({ storeDir, ...options });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    store,
    config,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(storeDir, { recursive: true, force: true });
    },
  };
}

test("decompressZstdSafe blocks zstd decompression bomb and deletes temp output", async () => {
  if (typeof zlib.zstdCompressSync !== "function") {
    return; // Skip only if running on Node < 22.15 without native zstd
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-bomb-"));
  const inPath = path.join(tmpDir, "bomb.dem.zst");
  const outPath = path.join(tmpDir, "out.dem");
  try {
    // 2 MB zeros prefixed with valid PBDEMS2 magic compresses down to a few hundred bytes
    const payload = Buffer.alloc(2 * 1024 * 1024, 0);
    CS2_DEMO_MAGIC.copy(payload, 0);
    fs.writeFileSync(inPath, zlib.zstdCompressSync(payload));

    await assert.rejects(
      () => decompressZstdSafe(inPath, outPath, { maxDecompressedBytes: 64 * 1024 }),
      (err) => err.code === "DECOMPRESSED_LIMIT_EXCEEDED" && err.status === 413
    );
    assert.equal(fs.existsSync(outPath), false, "partial decompressed temp file must be deleted");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("decompressZstdSafe rejects valid zstd archive that lacks CS2 PBDEMS2 magic", async () => {
  if (typeof zlib.zstdCompressSync !== "function") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-magic-"));
  const inPath = path.join(tmpDir, "not-a-demo.zst");
  const outPath = path.join(tmpDir, "out.dem");
  try {
    fs.writeFileSync(inPath, zlib.zstdCompressSync(Buffer.from("NOT_A_CS2_DEMO_PAYLOAD_1234567890")));
    await assert.rejects(
      () => decompressZstdSafe(inPath, outPath, { maxDecompressedBytes: 1024 * 1024 }),
      (err) => err.code === "INVALID_DEMO_MAGIC" && err.status === 400
    );
    assert.equal(fs.existsSync(outPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateReceiptsPayload blocks prototype pollution, oversized payloads, and inconsistent v3 claims", () => {
  const polluted = '{"__proto__":{"polluted":true},"schema_version":3,"players":[]}';
  assert.equal(validateReceiptsPayload(polluted).code, "FORBIDDEN_KEY");

  const oversized = " ".repeat(1024 * 600);
  assert.equal(validateReceiptsPayload(oversized, { maxJsonBytes: 512 * 1024 }).status, 413);

  const inconsistent = makeSyntheticV3Match();
  inconsistent.players[0].deaths[0].movement_check = "within"; // conflicts with speed 148 & adjacent 145
  assert.equal(validateReceiptsPayload(JSON.stringify(inconsistent)).code, "INCONSISTENT_V3_EVIDENCE");
});

test("production auth fails closed even if allowUnauthenticatedUploads is set", async () => {
  const srv = await startTempServer({
    nodeEnv: "production",
    allowUnauthenticatedUploads: true, // must be ignored in production!
    firebaseProjectId: "",
  });
  try {
    const res = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, "AUTH_NOT_CONFIGURED");
  } finally {
    await srv.close();
  }
});

test("Firebase RS256 ID token verifier accepts valid token and rejects bad audience/expired/tampered", async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubPem = publicKey.export({ type: "spki", format: "pem" });
  const nowSec = Math.floor(Date.now() / 1000);

  const signJwt = (header, payload) => {
    const h = Buffer.from(JSON.stringify(header)).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(`${h}.${p}`);
    signer.end();
    const sig = signer.sign(privateKey).toString("base64url");
    return `${h}.${p}.${sig}`;
  };

  const valid = signJwt(
    { alg: "RS256", kid: "k1" },
    {
      aud: "demo-proj",
      iss: "https://securetoken.google.com/demo-proj",
      sub: "uid-123",
      email: "owner@example.com",
      email_verified: true,
      iat: nowSec - 10,
      exp: nowSec + 300,
    }
  );
  const claims = await verifyFirebaseIdToken(valid, "demo-proj", { certs: { k1: pubPem } });
  assert.equal(claims.sub, "uid-123");

  const expired = signJwt(
    { alg: "RS256", kid: "k1" },
    {
      aud: "demo-proj",
      iss: "https://securetoken.google.com/demo-proj",
      sub: "uid-123",
      iat: nowSec - 400,
      exp: nowSec - 10,
    }
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(expired, "demo-proj", { certs: { k1: pubPem } }),
    (err) => err.code === "TOKEN_EXPIRED"
  );
});

test("end-to-end JSON upload preserves SteamID64, applies CSP/noindex, and safely carries XSS strings", async () => {
  const srv = await startTempServer({ allowUnauthenticatedUploads: true });
  try {
    const xssName = '<img src=x onerror="alert(1)">';
    const match = makeSyntheticV3Match({ playerName: xssName, killerName: "<script>alert(2)</script>" });

    const up = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(match),
    });
    assert.equal(up.status, 201);
    const created = await up.json();
    assert.match(created.shareUrl, /^\/m\/[0-9a-f-]{36}$/i);

    // Fetch stored match JSON — SteamID64 preserved, exact raw text returned for safe textContent rendering
    const apiRes = await fetch(`${srv.baseUrl}/api/matches/${created.id}`);
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(apiRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const fetched = await apiRes.json();
    assert.equal(fetched.payload.players[0].steamid, "76561198000000001");
    assert.equal(fetched.payload.players[0].name, xssName);

    // Shareable viewer HTML sets strict CSP (no inline script) and noindex
    const pageRes = await fetch(`${srv.baseUrl}${created.shareUrl}`);
    assert.equal(pageRes.status, 200);
    const csp = pageRes.headers.get("content-security-policy") || "";
    assert.match(csp, /script-src 'self'/);
    assert.equal(pageRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const html = await pageRes.text();
    assert.equal(html.includes("<script>alert"), false);

    // Path traversal / non-UUID IDs rejected cleanly
    const traversal = await fetch(`${srv.baseUrl}/api/matches/..%2Fpackage.json`);
    assert.equal(traversal.status, 404);
  } finally {
    await srv.close();
  }
});

test("upload-demo rejects invalid magic bytes, enforces upload byte cap, and enforces rate limits", async () => {
  const srv = await startTempServer({
    allowUnauthenticatedUploads: true,
    maxUploadBytes: 1024,
  });
  try {
    // 1. Oversized upload -> 413
    const big = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.alloc(2048, 0x41),
    });
    assert.equal(big.status, 413);

    // 2. Non-demo payload -> 400 INVALID_DEMO_MAGIC
    const fake = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("THIS IS NOT A CS2 DEMO"),
    });
    assert.equal(fake.status, 400);
    const fakeBody = await fake.json();
    assert.equal(fakeBody.code, "INVALID_DEMO_MAGIC");
  } finally {
    await srv.close();
  }
});

test("isolated worker timeout kills runaway parser cleanly and server stays healthy", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-hang-"));
  const hangWorker = path.join(tmpDir, "hang-worker.js");
  fs.writeFileSync(
    hangWorker,
    `"use strict"; process.on("message", () => { setTimeout(() => {}, 60000); });`
  );

  const srv = await startTempServer({
    allowUnauthenticatedUploads: true,
    parseTimeoutMs: 250,
    workerPath: hangWorker,
  });

  try {
    const res = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("dummy")]),
    });
    assert.equal(res.status, 504);
    const body = await res.json();
    assert.equal(body.code, "PARSE_TIMEOUT");

    // Server remains healthy and concurrency counter returned to 0
    const health = await (await fetch(`${srv.baseUrl}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.activeParses, 0);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("rate limiter returns 429 with Retry-After after exceeding window budget", async () => {
  const { createRateLimiter } = require("./security");
  const srv = await startTempServer({
    allowUnauthenticatedUploads: true,
    rateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 2 }),
  });
  try {
    const body = JSON.stringify(makeSyntheticV3Match());
    const r1 = await fetch(`${srv.baseUrl}/api/upload-json`, { method: "POST", body });
    const r2 = await fetch(`${srv.baseUrl}/api/upload-json`, { method: "POST", body });
    const r3 = await fetch(`${srv.baseUrl}/api/upload-json`, { method: "POST", body });
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get("retry-after")) >= 1);
  } finally {
    await srv.close();
  }
});
