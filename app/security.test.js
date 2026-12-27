"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const http2 = require("node:http2");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

const {
  CS2_DEMO_MAGIC,
  createRateLimiter,
  decompressZstdSafe,
  getClientIp,
  validateReceiptsPayload,
  verifyFirebaseIdToken,
} = require("./security");
const { LocalMatchStore, FirestoreMatchStore } = require("./store");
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
        name: overrides.playerName !== undefined ? overrides.playerName : "TestPlayer",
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
            holding: overrides.holding || "ak47",
            after_round_end: false,
            non_combat_cause: null,
            engage_dist_u: overrides.engageDist ?? 640,
            adjacent_speed_u: overrides.adjacentSpeed ?? 145,
            traded: false,
            trade_ms: null,
            movement_check: overrides.movementCheck || "over",
            equipment: { previous_item: null, equipped_ms: null, switch_status: null },
            flashed: true,
            defusing: false,
            planting: true,
            reload_ms: 450,
            nearest_mate_dist_u: 420,
            crossfire_enemies: 1,
            prior_gun_damage: 0,
            flags: overrides.flags || ["FAILED_COUNTER_STRAFE"],
            shots: overrides.shots || [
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
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-test-tmp-"));
  const { server, store, config } = createAppServer({
    storeDir,
    tempRoot,
    allowEphemeralStore: true,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    port: addr.port,
    store,
    storeDir,
    tempRoot,
    config,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(storeDir, { recursive: true, force: true });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

test("decompressZstdSafe blocks zstd decompression bomb and deletes temp output", async () => {
  if (typeof zlib.zstdCompressSync !== "function") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-bomb-"));
  const inPath = path.join(tmpDir, "bomb.dem.zst");
  const outPath = path.join(tmpDir, "out.dem");
  try {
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

test("validateReceiptsPayload blocks prototype pollution (including unicode escapes), rounding drift, and preserves v3 fields", () => {
  const polluted = '{"__proto__":{"polluted":true},"schema_version":3,"players":[]}';
  assert.equal(validateReceiptsPayload(polluted).code, "FORBIDDEN_KEY");

  const unicodePolluted = '{"\\u005f_proto__":{"polluted":true},"schema_version":3,"players":[]}';
  assert.equal(validateReceiptsPayload(unicodePolluted).code, "FORBIDDEN_KEY");

  const oversized = " ".repeat(1024 * 600);
  assert.equal(validateReceiptsPayload(oversized, { maxJsonBytes: 512 * 1024 }).status, 413);

  // Rounding boundary: 350.4 rounds to 350 (<= 350 -> "close"), so claiming "over" must fail
  const roundingDrift = makeSyntheticV3Match({ engageDist: 350.4, movementCheck: "over" });
  assert.equal(validateReceiptsPayload(JSON.stringify(roundingDrift)).code, "INCONSISTENT_V3_EVIDENCE");

  // Legitimate 150-shot Negev burst, whitespace-only Steam name, duplicate flags, and v3 context fields
  const negevShots = Array.from({ length: 150 }, (_, idx) => ({
    tick: 67000 + idx,
    ms_before: -181 + idx,
    weapon: "negev",
    speed_u: 100,
    threshold_u: null,
    posture: "STAND",
    hit: null,
  }));
  const negevMatch = makeSyntheticV3Match({
    playerName: "   ",
    movementCheck: "unsupported",
    flags: ["CAUGHT_UTIL_OR_KNIFE", "CAUGHT_UTIL_OR_KNIFE"],
    holding: "C4 Explosive",
    shots: negevShots,
  });
  const res = validateReceiptsPayload(JSON.stringify(negevMatch));
  assert.equal(res.ok, true);
  assert.equal(res.data.players[0].name, "76561198000000001");
  assert.equal(res.data.players[0].deaths[0].shots.length, 150);
  assert.deepEqual(res.data.players[0].deaths[0].flags, ["CAUGHT_UTIL_OR_KNIFE"]);
  assert.equal(res.data.players[0].flag_counts.CAUGHT_UTIL_OR_KNIFE, 1);
  // Verify v3 context fields are preserved
  assert.equal(res.data.players[0].deaths[0].flashed, true);
  assert.equal(res.data.players[0].deaths[0].defusing, false);
  assert.equal(res.data.players[0].deaths[0].planting, true);
  assert.equal(res.data.players[0].deaths[0].reload_ms, 450);
});

test("production mode requires Firestore unless allowEphemeralStore is set and fails closed on auth", async () => {
  assert.throws(
    () => createAppServer({ nodeEnv: "production", firestoreProjectId: "", allowEphemeralStore: false }),
    /FIRESTORE_PROJECT_ID is required/
  );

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

test("Firebase RS256 ID token verifier handles valid, expired, bad aud/iss, tampered sig, alg:none, kid:constructor, and email allowlist", async () => {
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

  const baseClaims = {
    aud: "demo-proj",
    iss: "https://securetoken.google.com/demo-proj",
    sub: "uid-123",
    email: "owner@example.com",
    email_verified: true,
    iat: nowSec - 10,
    exp: nowSec + 300,
  };

  const valid = signJwt({ alg: "RS256", kid: "k1" }, baseClaims);
  const claims = await verifyFirebaseIdToken(valid, "demo-proj", { certs: { k1: pubPem } });
  assert.equal(claims.sub, "uid-123");

  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt({ alg: "RS256", kid: "k1" }, { ...baseClaims, exp: nowSec - 10 }), "demo-proj", { certs: { k1: pubPem } }),
    (err) => err.code === "TOKEN_EXPIRED"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt({ alg: "RS256", kid: "k1" }, { ...baseClaims, aud: "wrong" }), "demo-proj", { certs: { k1: pubPem } }),
    (err) => err.code === "BAD_CLAIMS"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt({ alg: "RS256", kid: "k1" }, { ...baseClaims, iss: "https://evil.example" }), "demo-proj", { certs: { k1: pubPem } }),
    (err) => err.code === "BAD_CLAIMS"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt({ alg: "none", kid: "k1" }, baseClaims), "demo-proj", { certs: { k1: pubPem } }),
    (err) => err.code === "INVALID_TOKEN_ALG"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt({ alg: "RS256", kid: "constructor" }, baseClaims), "demo-proj", { certs: { k1: pubPem } }),
    (err) => err.code === "UNKNOWN_KEY_ID"
  );
  const tampered = valid.slice(0, -4) + "AAAA";
  await assert.rejects(
    () => verifyFirebaseIdToken(tampered, "demo-proj", { certs: { k1: pubPem } }),
    (err) => err.code === "BAD_SIGNATURE"
  );

  // Test email allowlist + UID rate limiting across spoofed X-Forwarded-For headers
  const srv = await startTempServer({
    nodeEnv: "production",
    trustProxy: true,
    allowedEmails: ["owner@example.com"],
    verifyToken: async (tok) => verifyFirebaseIdToken(tok, "demo-proj", { certs: { k1: pubPem } }),
    rateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 1 }),
  });
  try {
    const otherTok = signJwt({ alg: "RS256", kid: "k1" }, { ...baseClaims, email: "other@example.com" });
    const forbidden = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { Authorization: `Bearer ${otherTok}` },
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(forbidden.status, 403);

    // First valid upload succeeds
    const ok1 = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { Authorization: `Bearer ${valid}`, "X-Forwarded-For": "1.1.1.1, 203.0.113.9" },
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(ok1.status, 201);

    // Second upload with spoofed XFF still hits 429 because UID + rightmost IP are both enforced
    const blocked = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { Authorization: `Bearer ${valid}`, "X-Forwarded-For": "9.9.9.9, 8.8.8.8, 203.0.113.9" },
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(blocked.status, 429);
  } finally {
    await srv.close();
  }
});

test("getClientIp extracts from the right side of X-Forwarded-For (immune to leftmost spoofing)", () => {
  const req = {
    headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8, 198.51.100.42" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.equal(getClientIp(req, { trustProxy: true, trustedProxyHops: 1 }), "198.51.100.42");
  assert.equal(getClientIp(req, { trustProxy: true, trustedProxyHops: 2 }), "5.6.7.8");
  assert.equal(getClientIp(req, { trustProxy: false }), "127.0.0.1");
});

test("end-to-end JSON upload preserves SteamID64 + v3 fields, applies CSP/noindex, and handles malformed Host safely", async () => {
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

    const apiRes = await fetch(`${srv.baseUrl}/api/matches/${created.id}`);
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(apiRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const fetched = await apiRes.json();
    assert.equal(fetched.payload.players[0].steamid, "76561198000000001");
    assert.equal(fetched.payload.players[0].name, xssName);
    assert.equal(fetched.payload.players[0].deaths[0].flashed, true);
    assert.equal(fetched.payload.players[0].deaths[0].reload_ms, 450);

    // Malformed Host header does not crash with 500
    const hostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: srv.port, path: "/healthz", headers: { Host: "bad host:invalid:port" } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(hostStatus, 200);

    // Path traversal rejected cleanly
    const traversal = await fetch(`${srv.baseUrl}/api/matches/..%2Fpackage.json`);
    assert.equal(traversal.status, 404);
  } finally {
    await srv.close();
  }
});

test("cleartext HTTP/2 (USE_HTTP2=1 / h2c) works end-to-end for Cloud Run >32 MiB compatibility", async () => {
  const srv = await startTempServer({ allowUnauthenticatedUploads: true, useHttp2: true });
  const client = http2.connect(`http://127.0.0.1:${srv.port}`);
  try {
    const h2Req = (headers, bodyBuf = null) =>
      new Promise((resolve, reject) => {
        const req = client.request(headers);
        let status = 0;
        const chunks = [];
        req.on("response", (h) => {
          status = Number(h[":status"]);
        });
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
        req.on("error", reject);
        if (bodyBuf) req.write(bodyBuf);
        req.end();
      });

    const health = await h2Req({ ":method": "GET", ":path": "/healthz" });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).protocol, "h2c");

    const upload = await h2Req(
      { ":method": "POST", ":path": "/api/upload-json", "content-type": "application/json" },
      Buffer.from(JSON.stringify(makeSyntheticV3Match()))
    );
    assert.equal(upload.status, 201);
    const created = JSON.parse(upload.body);
    assert.match(created.shareUrl, /^\/m\/[0-9a-f-]{36}$/i);

    const fetched = await h2Req({ ":method": "GET", ":path": `/api/matches/${created.id}` });
    assert.equal(fetched.status, 200);
  } finally {
    client.close();
    await srv.close();
  }
});

test("upload-demo rejects invalid magic, oversized payloads (with Connection: close), and enforces rate limits", async () => {
  const srv = await startTempServer({
    allowUnauthenticatedUploads: true,
    maxUploadBytes: 1024,
    rateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 2 }),
  });
  try {
    const big = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.alloc(2048, 0x41),
    });
    assert.equal(big.status, 413);
    assert.equal(fs.readdirSync(srv.tempRoot).length, 0, "oversized upload must not leak temp dirs");

    const fake = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("THIS IS NOT A CS2 DEMO"),
    });
    assert.equal(fake.status, 400);
    assert.equal((await fake.json()).code, "INVALID_DEMO_MAGIC");

    const limited = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("THIRD REQUEST"),
    });
    assert.equal(limited.status, 429);
  } finally {
    await srv.close();
  }
});

test("worker timeout SIGKILL cleans up worker-created decompressed files and returns 503 PARSER_BUSY while occupied", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-hang-"));
  const hangWorker = path.join(tmpDir, "hang-worker.js");
  // Simulate a worker that writes a decompressed file inside jobDir and then hangs forever
  fs.writeFileSync(
    hangWorker,
    `"use strict";
const fs = require("node:fs");
const path = require("node:path");
process.on("message", (job) => {
  fs.writeFileSync(path.join(job.jobDir, "decompressed.dem"), Buffer.alloc(4096, 0x55));
  setTimeout(() => {}, 60000);
});`
  );

  const srv = await startTempServer({
    allowUnauthenticatedUploads: true,
    parseTimeoutMs: 350,
    maxConcurrentUploads: 2,
    maxConcurrentParses: 1,
    workerPath: hangWorker,
  });

  try {
    const p1 = fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("dummy1")]),
    });

    // Wait briefly so p1 enters the parse phase, then verify p2 gets 503 PARSER_BUSY
    await new Promise((r) => setTimeout(r, 90));
    const p2 = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("dummy2")]),
    });
    assert.equal(p2.status, 503);
    assert.equal((await p2.json()).code, "PARSER_BUSY");

    const r1 = await p1;
    assert.equal(r1.status, 504);
    assert.equal((await r1.json()).code, "PARSE_TIMEOUT");

    // Verify ZERO leaked job dirs or decompressed.dem files remain in tempRoot
    assert.deepEqual(fs.readdirSync(srv.tempRoot), []);

    const health = await (await fetch(`${srv.baseUrl}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.activeParses, 0);
    assert.equal(health.activeUploads, 0);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LocalMatchStore never touches unrelated JSON files during pruning and enforces TTL expiry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-localstore-"));
  try {
    const unrelated = path.join(dir, "config.json");
    fs.writeFileSync(unrelated, '{"keep":true}', "utf8");

    const store = new LocalMatchStore({ dir, ttlDays: 1, maxDocs: 2 });
    const s1 = await store.save(makeSyntheticV3Match());
    await new Promise((r) => setTimeout(r, 15));
    const s2 = await store.save(makeSyntheticV3Match());
    await new Promise((r) => setTimeout(r, 15));
    const s3 = await store.save(makeSyntheticV3Match());

    // Unrelated JSON file must remain intact!
    assert.equal(fs.existsSync(unrelated), true);
    assert.equal(fs.readFileSync(unrelated, "utf8"), '{"keep":true}');
    // Oldest managed match evicted while newest remains
    assert.equal(await store.get(s1.id), null);
    assert.ok(await store.get(s2.id));
    assert.ok(await store.get(s3.id));
    // Expired lookup returns null
    const futureNow = Date.now() + 2 * 24 * 60 * 60 * 1000;
    assert.equal(await store.get(s3.id, futureNow), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("FirestoreMatchStore saves, reads, and safely returns null on malformed documents", async () => {
  const docs = new Map();
  const mockFetch = async (url, init = {}) => {
    if (String(url).includes("metadata.google.internal")) {
      return { ok: true, status: 200, json: async () => ({ access_token: "tok", expires_in: 300 }) };
    }
    if (init.method === "PATCH") {
      docs.set(url, JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (!docs.has(url)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => docs.get(url) };
  };

  const store = new FirestoreMatchStore({ projectId: "demo-proj", fetchImpl: mockFetch });
  const saved = await store.save(makeSyntheticV3Match(), { ownerUid: "u1" });
  const loaded = await store.get(saved.id);
  assert.equal(loaded.id, saved.id);
  assert.equal(loaded.payload.map, "de_anubis");

  // Corrupt Firestore doc (missing payloadJson) returns null instead of throwing TypeError
  docs.set(store._docUrl(saved.id), { fields: {} });
  assert.equal(await store.get(saved.id), null);
});
