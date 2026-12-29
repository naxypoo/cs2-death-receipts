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
  authorizeWriteRequest,
  buildFirebaseClientConfig,
  createRateLimiter,
  decompressZstdSafe,
  fetchFirebaseCerts,
  getClientIp,
  resetFirebaseCertCache,
  validateReceiptsPayload,
  verifyFirebaseIdToken,
} = require("./security");
const { LocalMatchStore, FirestoreMatchStore } = require("./store");
const { createAppServer, summarizeMatch } = require("./server");
const { runJob } = require("./parse-worker");
const {
  applyAuthUiState,
  applyUploadMode,
  getAuthUiState,
  getUploadModeConfig,
  resolveAuthToken,
} = require("./public/app");
const {
  buildEvidenceText,
  buildHeadlineParts,
  formatFlagLabel,
  formatPlayerSub,
  getReceiptTone,
  getSwitchTiming,
  normalizeMatchForViewer,
} = require("./public/viewer");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, { timeoutMs = 2000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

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
            after_round_end: overrides.afterRoundEnd ?? false,
            non_combat_cause: overrides.nonCombatCause ?? null,
            engage_dist_u: overrides.engageDist !== undefined ? overrides.engageDist : 640,
            adjacent_speed_u: overrides.adjacentSpeed !== undefined ? overrides.adjacentSpeed : 145,
            traded: false,
            trade_ms: null,
            movement_check: overrides.movementCheck || "over",
            equipment:
              overrides.equipment !== undefined
                ? overrides.equipment
                : { previous_item: null, equipped_ms: null, switch_status: null },
            flashed: overrides.flashed !== undefined ? overrides.flashed : true,
            defusing: overrides.defusing !== undefined ? overrides.defusing : false,
            planting: overrides.planting !== undefined ? overrides.planting : false,
            reload_ms: overrides.reloadMs !== undefined ? overrides.reloadMs : 450,
            nearest_mate_dist_u: 420,
            crossfire_enemies: 1,
            prior_gun_damage: 0,
            flags: overrides.flags || ["FAILED_COUNTER_STRAFE"],
            shots:
              overrides.shots !== undefined
                ? overrides.shots
                : [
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

/**
 * Isolated test server factory — explicitly pins LocalMatchStore, firestoreProjectId: "",
 * and firebaseProjectId: "" so ambient environment variables can never touch live GCP.
 */
async function startTempServer(options = {}) {
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-test-store-"));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-test-tmp-"));
  const explicitStore = options.store ?? new LocalMatchStore({ dir: storeDir });

  const { server, store, config } = createAppServer({
    store: explicitStore,
    storeDir,
    tempRoot,
    firestoreProjectId: "",
    firebaseProjectId: "",
    firebaseWebApiKey: "",
    firebaseAuthDomain: "",
    allowEphemeralStore: true,
    ...options,
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    port: addr.port,
    server,
    store,
    storeDir,
    tempRoot,
    config,
    async close() {
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(storeDir, { recursive: true, force: true });
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

function h2Request(client, headers, bodyBuf = null) {
  return new Promise((resolve, reject) => {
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
}

async function getHealth(srv) {
  if (!srv.config.useHttp2) {
    const res = await fetch(`${srv.baseUrl}/healthz`);
    return res.json();
  }
  const client = http2.connect(`http://127.0.0.1:${srv.port}`);
  try {
    const r = await h2Request(client, { ":method": "GET", ":path": "/healthz" });
    return JSON.parse(r.body);
  } finally {
    client.close();
  }
}

// ===========================================================================
// 1. Zstd Decompression, Magic Header & Direct parse-worker.js Tests
// ===========================================================================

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

test("parse-worker runJob decompresses .zst, unlinks compressed input early, and cleans decompressed output", async () => {
  if (typeof zlib.zstdCompressSync !== "function") return;
  const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-worker-direct-"));
  const inputPath = path.join(jobDir, "upload.bin");
  try {
    const raw = Buffer.concat([CS2_DEMO_MAGIC, Buffer.alloc(16 * 1024, 0x22)]);
    fs.writeFileSync(inputPath, zlib.zstdCompressSync(raw));

    let sawInputDeletedDuringParse = false;
    let sawDecompressedDuringParse = false;
    const expectedMatch = makeSyntheticV3Match();

    const result = await runJob(
      { inputPath, jobDir, maxDecompressedBytes: 1024 * 1024 },
      {
        parseDemo(demPath) {
          sawInputDeletedDuringParse = !fs.existsSync(inputPath);
          sawDecompressedDuringParse = fs.existsSync(demPath);
          return { payload: expectedMatch };
        },
      }
    );

    assert.equal(result.ok, true);
    assert.equal(sawInputDeletedDuringParse, true, ".zst upload must be unlinked before parseDemo runs");
    assert.equal(sawDecompressedDuringParse, true, "decompressed.dem must exist for parseDemo");
    assert.deepEqual(fs.readdirSync(jobDir), [], "worker must remove decompressed.dem in finally");
  } finally {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Mechanical Consistency (v1/v2/v3), Bundled Anubis Round-Trip & Summary
// ===========================================================================

test("validateReceiptsPayload enforces v3 consistency, long Negev bursts (65 & 150), exemptions, dedup, and serialization readback", () => {
  const polluted = '{"__proto__":{"polluted":true},"schema_version":3,"players":[]}';
  assert.equal(validateReceiptsPayload(polluted).code, "FORBIDDEN_KEY");

  const unicodePolluted = '{"\\u005f_proto__":{"polluted":true},"schema_version":3,"players":[]}';
  assert.equal(validateReceiptsPayload(unicodePolluted).code, "FORBIDDEN_KEY");

  assert.equal(validateReceiptsPayload(" ".repeat(600 * 1024), { maxJsonBytes: 512 * 1024 }).status, 413);

  // Rounding drift: 350.4 -> 350 ("close") cannot claim "over"
  assert.equal(
    validateReceiptsPayload(JSON.stringify(makeSyntheticV3Match({ engageDist: 350.4, movementCheck: "over" }))).code,
    "INCONSISTENT_V3_EVIDENCE"
  );

  // Valid 65-shot and 150-shot Negev bursts (no contradictory planting/CAUGHT_UTIL_OR_KNIFE)
  for (const shotCount of [65, 150]) {
    const shots = Array.from({ length: shotCount }, (_, idx) => ({
      tick: 67000 + idx,
      ms_before: -500 + idx,
      weapon: "negev",
      speed_u: 100,
      threshold_u: null,
      posture: "STAND",
      hit: null,
    }));
    const negev = makeSyntheticV3Match({
      playerName: "   ",
      movementCheck: "unsupported",
      flags: [],
      holding: "negev",
      planting: false,
      shots,
    });
    const res = validateReceiptsPayload(JSON.stringify(negev));
    assert.equal(res.ok, true);
    assert.equal(res.data.players[0].name, "76561198000000001");
    assert.equal(res.data.players[0].deaths[0].shots.length, shotCount);
    assert.equal(res.data.players[0].deaths[0].flashed, true);
    assert.equal(res.data.players[0].deaths[0].reload_ms, 450);
    // Readback round-trip after JSON serialization
    assert.equal(validateReceiptsPayload(JSON.stringify(res.data)).ok, true);
  }

  // Flag deduplication on legitimate CAUGHT_UTIL_OR_KNIFE (not planting/defusing/switch)
  const dupFlags = makeSyntheticV3Match({
    movementCheck: "no_shots",
    shots: [],
    holding: "flashbang",
    planting: false,
    defusing: false,
    flags: ["CAUGHT_UTIL_OR_KNIFE", "CAUGHT_UTIL_OR_KNIFE"],
  });
  const dupRes = validateReceiptsPayload(JSON.stringify(dupFlags));
  assert.equal(dupRes.ok, true);
  assert.deepEqual(dupRes.data.players[0].deaths[0].flags, ["CAUGHT_UTIL_OR_KNIFE"]);
  assert.equal(dupRes.data.players[0].flag_counts.CAUGHT_UTIL_OR_KNIFE, 1);

  // v3 MID_AIR_SHOT: required for airborne AK47, forbidden for airborne ssg08, forbidden on grounded
  const airborneAkOk = makeSyntheticV3Match({
    movementCheck: "airborne",
    flags: ["MID_AIR_SHOT"],
    shots: [{ tick: 67165, ms_before: -250, weapon: "ak47", speed_u: 100, threshold_u: 73, posture: "AIR", hit: null }],
  });
  assert.equal(validateReceiptsPayload(JSON.stringify(airborneAkOk)).ok, true);

  const airborneAkMissingFlag = makeSyntheticV3Match({
    movementCheck: "airborne",
    flags: [],
    shots: [{ tick: 67165, ms_before: -250, weapon: "ak47", speed_u: 100, threshold_u: 73, posture: "AIR", hit: null }],
  });
  assert.equal(validateReceiptsPayload(JSON.stringify(airborneAkMissingFlag)).code, "INCONSISTENT_V3_EVIDENCE");

  const airborneScoutOk = makeSyntheticV3Match({
    movementCheck: "airborne",
    flags: [],
    shots: [{ tick: 67165, ms_before: -250, weapon: "ssg08", speed_u: 100, threshold_u: 78, posture: "AIR", hit: null }],
  });
  assert.equal(validateReceiptsPayload(JSON.stringify(airborneScoutOk)).ok, true);

  const airborneScoutFlagged = makeSyntheticV3Match({
    movementCheck: "airborne",
    flags: ["MID_AIR_SHOT"],
    shots: [{ tick: 67165, ms_before: -250, weapon: "ssg08", speed_u: 100, threshold_u: 78, posture: "AIR", hit: null }],
  });
  assert.equal(validateReceiptsPayload(JSON.stringify(airborneScoutFlagged)).code, "INCONSISTENT_V3_EVIDENCE");

  // v3 CAUGHT_UTIL_OR_KNIFE forbidden when planting, defusing, or switch_status is set
  for (const exemption of [
    { planting: true, holding: "C4 Explosive" },
    { defusing: true, holding: "knife" },
    { equipment: { previous_item: "awp", equipped_ms: 120, switch_status: "likely" }, holding: "knife" },
    { equipment: { previous_item: null, equipped_ms: 120, switch_status: "unverified" }, holding: "knife" },
  ]) {
    const bad = makeSyntheticV3Match({
      movementCheck: "no_shots",
      shots: [],
      flags: ["CAUGHT_UTIL_OR_KNIFE"],
      ...exemption,
    });
    assert.equal(validateReceiptsPayload(JSON.stringify(bad)).code, "INCONSISTENT_V3_EVIDENCE");
  }

  // v3 mechanical flags forbidden on non_combat_cause and after_round_end
  assert.equal(
    validateReceiptsPayload(
      JSON.stringify(makeSyntheticV3Match({ nonCombatCause: "BOMB_EXPLOSION", movementCheck: "excluded", shots: [], flags: ["CAUGHT_UTIL_OR_KNIFE"] }))
    ).code,
    "INCONSISTENT_V3_EVIDENCE"
  );
  assert.equal(
    validateReceiptsPayload(
      JSON.stringify(makeSyntheticV3Match({ afterRoundEnd: true, movementCheck: "post_round", shots: [], flags: ["CAUGHT_UTIL_OR_KNIFE"] }))
    ).code,
    "INCONSISTENT_V3_EVIDENCE"
  );
});

test("validateReceiptsPayload handles v2 single-speed consistency and preserves v1 legacy without inventing v2/v3 fields", () => {
  // v2 valid over/borderline/within
  const makeV2 = (speed, check, flags, extra = {}) => ({
    schema_version: 2,
    map: "de_mirage",
    tickrate: 64,
    players: [
      {
        steamid: "76561198000000002",
        name: "V2Player",
        team_num: 3,
        deaths: [
          {
            round: 4,
            tick: 22000,
            place: "A",
            killer_name: "K",
            killer_weapon: "m4a1",
            headshot: false,
            holding: "ak47",
            after_round_end: false,
            non_combat_cause: null,
            engage_dist_u: 500,
            traded: false,
            movement_check: check,
            flags,
            shots: [{ tick: 21990, ms_before: -156, weapon: "ak47", speed_u: speed, threshold_u: 73, posture: "STAND", hit: null }],
            ...extra,
          },
        ],
      },
    ],
  });

  assert.equal(validateReceiptsPayload(JSON.stringify(makeV2(120, "over", ["FAILED_COUNTER_STRAFE"]))).ok, true);
  assert.equal(validateReceiptsPayload(JSON.stringify(makeV2(80, "borderline", []))).ok, true);
  assert.equal(validateReceiptsPayload(JSON.stringify(makeV2(50, "within", []))).ok, true);
  // v2 mismatches rejected
  assert.equal(validateReceiptsPayload(JSON.stringify(makeV2(50, "over", ["FAILED_COUNTER_STRAFE"]))).code, "INCONSISTENT_V2_EVIDENCE");
  assert.equal(validateReceiptsPayload(JSON.stringify(makeV2(120, "over", []))).code, "INCONSISTENT_V2_EVIDENCE");
  assert.equal(
    validateReceiptsPayload(JSON.stringify(makeV2(50, "post_round", ["CAUGHT_UTIL_OR_KNIFE"], { after_round_end: true }))).code,
    "INCONSISTENT_V2_EVIDENCE"
  );
  assert.equal(
    validateReceiptsPayload(JSON.stringify(makeV2(50, "excluded", ["CAUGHT_UTIL_OR_KNIFE"], { non_combat_cause: "WORLD" }))).code,
    "INCONSISTENT_V2_EVIDENCE"
  );

  // v1 legacy preserves legacy flags without requiring or inventing v2/v3 fields
  const v1 = {
    schema_version: 1,
    map: "de_inferno",
    players: [
      {
        steamid: "76561198000000003",
        name: "LegacyPlayer",
        team_num: 2,
        deaths: [
          {
            round: 2,
            tick: 12000,
            place: "Banana",
            killer_name: "Enemy",
            killer_weapon: "ak47",
            headshot: true,
            holding: "ak47",
            engage_dist_u: 450,
            flags: ["FAILED_COUNTER_STRAFE", "CAUGHT_UTIL_OR_KNIFE"],
            shots: [{ tick: 11990, ms_before: -156, weapon: "ak47", speed_u: 140, threshold_u: 73, posture: "STAND", hit: null }],
          },
        ],
      },
    ],
  };
  const v1Res = validateReceiptsPayload(JSON.stringify(v1));
  assert.equal(v1Res.ok, true);
  assert.equal("movement_check" in v1Res.data.players[0].deaths[0], false);
  assert.equal("adjacent_speed_u" in v1Res.data.players[0].deaths[0], false);
  assert.equal("movement_eligible" in v1Res.data.players[0], false);
  assert.deepEqual(v1Res.data.players[0].deaths[0].flags, ["FAILED_COUNTER_STRAFE", "CAUGHT_UTIL_OR_KNIFE"]);
  assert.equal(validateReceiptsPayload(JSON.stringify(v1Res.data)).ok, true);
});

test("bundled 206-death Anubis sample from mockup.html round-trips cleanly through /api/upload-json", async () => {
  const mockupPath = path.resolve(__dirname, "..", "mockup.html");
  const mockupHtml = fs.readFileSync(mockupPath, "utf8");
  const marker = "const RECEIPTS_DATA = ";
  const startIdx = mockupHtml.indexOf(marker);
  assert.ok(startIdx >= 0, "RECEIPTS_DATA must be present in mockup.html");
  const jsonStart = startIdx + marker.length;
  const lineEnd = mockupHtml.indexOf("\n", jsonStart);
  const rawLine = (lineEnd === -1 ? mockupHtml.slice(jsonStart) : mockupHtml.slice(jsonStart, lineEnd)).trim();
  const sampleJson = rawLine.endsWith(";") ? rawLine.slice(0, -1) : rawLine;

  const srv = await startTempServer({ allowUnauthenticatedUploads: true });
  try {
    const up = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: sampleJson,
    });
    assert.equal(up.status, 201);
    const created = await up.json();
    assert.equal(created.summary.deaths, 206);
    assert.ok(created.summary.flagged > 0 && created.summary.flagged <= 206);

    const fetched = await (await fetch(`${srv.baseUrl}/api/matches/${created.id}`)).json();
    assert.equal(fetched.payload.players.length, 10);
    assert.equal(validateReceiptsPayload(JSON.stringify(fetched.payload)).ok, true);
  } finally {
    await srv.close();
  }
});

test("summarizeMatch counts unique mechanically flagged deaths and viewer formats v1/v2/v3 and C4 cleanly", () => {
  const summary = summarizeMatch({
    schema_version: 3,
    map: "de_anubis",
    players: [
      {
        deaths: [
          { flags: ["FAILED_COUNTER_STRAFE", "CAUGHT_UTIL_OR_KNIFE", "MID_AIR_SHOT"] }, // 3 flags -> 1 death
          { flags: ["FAILED_COUNTER_STRAFE", "FAILED_COUNTER_STRAFE"] }, // dup -> 1 death
          { flags: ["CROSSFIRED"] }, // context only -> 0
          { flags: [] }, // clean -> 0
        ],
      },
    ],
  });
  assert.equal(summary.deaths, 4);
  assert.equal(summary.flagged, 2);
  assert.ok(summary.flagged <= summary.deaths);

  // Viewer formatting helpers (dependency-free)
  assert.equal(formatFlagLabel("CAUGHT_UTIL_OR_KNIFE", { holding: "C4 Explosive" }), "Caught with C4");
  assert.equal(formatFlagLabel("CAUGHT_UTIL_OR_KNIFE", { holding: "flashbang" }), "Caught with Util (Flashbang)");
  assert.equal(formatFlagLabel("CAUGHT_UTIL_OR_KNIFE", { holding: "karambit" }), "Caught with Knife (karambit)");
  assert.equal(formatFlagLabel("CAUGHT_UTIL_OR_KNIFE", { holding: "weapon_knife" }), "Caught with Knife");
  assert.equal(formatFlagLabel("CAUGHT_UTIL_OR_KNIFE", { holding: "Talon Knife" }), "Caught with Knife (Talon Knife)");

  const v1Sub = formatPlayerSub(
    { steamid: "76561198000000001", deaths_total: 10, deaths: [{ flags: ["FAILED_COUNTER_STRAFE", "CAUGHT_UTIL_OR_KNIFE"] }, { flags: ["CROSSFIRED"] }] },
    1
  );
  assert.match(v1Sub, /1 flagged deaths \(legacy v1\)/);
  assert.equal(v1Sub.includes("eligible openings"), false);

  const v3Sub = formatPlayerSub(
    { steamid: "76561198000000001", deaths_total: 10, movement_eligible: 6, flag_counts: { FAILED_COUNTER_STRAFE: 2 } },
    3
  );
  assert.match(v3Sub, /2 moving \/ 6 eligible openings/);
});

// ===========================================================================
// 3. Firebase Auth (auth_time, cert-outage 503, rotation, prod sanitization)
// ===========================================================================

test("Firebase auth validates auth_time, rotates keys on unknown kid, maps cert outages to 503, and sanitizes prod errors", async () => {
  const kp1 = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kp2 = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pub1 = kp1.publicKey.export({ type: "spki", format: "pem" });
  const pub2 = kp2.publicKey.export({ type: "spki", format: "pem" });
  const nowSec = Math.floor(Date.now() / 1000);

  const signJwt = (privateKey, header, payload) => {
    const h = Buffer.from(JSON.stringify(header)).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(`${h}.${p}`);
    signer.end();
    return `${h}.${p}.${signer.sign(privateKey).toString("base64url")}`;
  };

  const baseClaims = {
    aud: "demo-proj",
    iss: "https://securetoken.google.com/demo-proj",
    sub: "uid-123",
    email: "owner@example.com",
    email_verified: true,
    iat: nowSec - 10,
    auth_time: nowSec - 20,
    exp: nowSec + 300,
  };

  // Valid token
  const valid = signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, baseClaims);
  const verified = await verifyFirebaseIdToken(valid, "demo-proj", { certs: { k1: pub1 } });
  assert.equal(verified.sub, "uid-123");

  // auth_time validation: missing, non-integer, <=0, future
  for (const badAuthTime of [undefined, "12345", 123.45, 0, -5, nowSec + 600]) {
    const claims = { ...baseClaims };
    if (badAuthTime === undefined) delete claims.auth_time;
    else claims.auth_time = badAuthTime;
    const tok = signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, claims);
    await assert.rejects(
      () => verifyFirebaseIdToken(tok, "demo-proj", { certs: { k1: pub1 } }),
      (err) => err.code === "BAD_AUTH_TIME" && err.status === 401
    );
  }

  // Standard rejections: expired, bad aud, bad iss, alg:none, kid:constructor, tampered sig
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...baseClaims, exp: nowSec - 10 }), "demo-proj", { certs: { k1: pub1 } }),
    (err) => err.code === "TOKEN_EXPIRED"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...baseClaims, aud: "wrong" }), "demo-proj", { certs: { k1: pub1 } }),
    (err) => err.code === "BAD_CLAIMS"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt(kp1.privateKey, { alg: "RS256", kid: "k1" }, { ...baseClaims, iss: "https://evil.example" }), "demo-proj", { certs: { k1: pub1 } }),
    (err) => err.code === "BAD_CLAIMS"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt(kp1.privateKey, { alg: "none", kid: "k1" }, baseClaims), "demo-proj", { certs: { k1: pub1 } }),
    (err) => err.code === "INVALID_TOKEN_ALG"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt(kp1.privateKey, { alg: "RS256", kid: "constructor" }, baseClaims), "demo-proj", { certs: { k1: pub1 } }),
    (err) => err.code === "UNKNOWN_KEY_ID"
  );
  await assert.rejects(
    () => verifyFirebaseIdToken(valid.slice(0, -4) + "AAAA", "demo-proj", { certs: { k1: pub1 } }),
    (err) => err.code === "BAD_SIGNATURE"
  );

  // Key rotation forced refresh via injectable fetchCerts
  const rotatedToken = signJwt(kp2.privateKey, { alg: "RS256", kid: "k2" }, baseClaims);
  const calls = [];
  const rotatedClaims = await verifyFirebaseIdToken(rotatedToken, "demo-proj", {
    fetchCerts: async ({ forceRefresh }) => {
      calls.push(forceRefresh);
      return forceRefresh ? { k2: pub2 } : { k1: pub1 };
    },
  });
  assert.deepEqual(calls, [false, true]);
  assert.equal(rotatedClaims.sub, "uid-123");

  // Cert-fetch outage -> 503 AUTH_PROVIDER_UNAVAILABLE (both non-2xx and network error)
  resetFirebaseCertCache();
  await assert.rejects(
    () => fetchFirebaseCerts({ fetchImpl: async () => ({ ok: false, status: 502 }) }),
    (err) => err.status === 503 && err.code === "AUTH_PROVIDER_UNAVAILABLE"
  );
  resetFirebaseCertCache();
  await assert.rejects(
    () => fetchFirebaseCerts({ fetchImpl: async () => { throw new Error("ECONNRESET secret-host"); } }),
    (err) => err.status === 503 && err.code === "AUTH_PROVIDER_UNAVAILABLE"
  );

  // Production authorizeWriteRequest never leaks raw internal error messages
  const prodSanitized = await authorizeWriteRequest(
    { headers: { authorization: "Bearer some.token.here" } },
    {
      nodeEnv: "production",
      verifyToken: async () => {
        throw new Error("INTERNAL_DB_PASSWORD_OR_STACK");
      },
    }
  );
  assert.equal(prodSanitized.ok, false);
  assert.equal(prodSanitized.status, 401);
  assert.equal(prodSanitized.error, "Invalid authentication token.");
  assert.equal(prodSanitized.error.includes("INTERNAL_DB"), false);
});

test("startTempServer stays isolated even when ambient FIRESTORE_PROJECT_ID is set", async () => {
  const prev = process.env.FIRESTORE_PROJECT_ID;
  process.env.FIRESTORE_PROJECT_ID = "ambient-real-gcp-project";
  try {
    const srv = await startTempServer({ allowUnauthenticatedUploads: true });
    try {
      assert.ok(srv.store instanceof LocalMatchStore);
      const up = await fetch(`${srv.baseUrl}/api/upload-json`, {
        method: "POST",
        body: JSON.stringify(makeSyntheticV3Match()),
      });
      assert.equal(up.status, 201);
    } finally {
      await srv.close();
    }
  } finally {
    if (prev === undefined) delete process.env.FIRESTORE_PROJECT_ID;
    else process.env.FIRESTORE_PROJECT_ID = prev;
  }
});

// ===========================================================================
// 4. Early Cancellation Tests (HTTP/1.1 & HTTP/2 — Auth, mkdtemp, Mid-Stream, Exhaustion, JSON)
// ===========================================================================

for (const useHttp2 of [false, true]) {
  const protoLabel = useHttp2 ? "HTTP/2" : "HTTP/1.1";

  test(`[${protoLabel}] early cancellations (auth, mkdtemp, mid-stream, repeated exhaustion, JSON auth) leak zero slots or temp dirs`, async () => {
    let authGate = null;
    let authEntered = null;
    let mkdtempGate = null;
    let mkdtempEntered = null;
    const validMatch = makeSyntheticV3Match();

    const srv = await startTempServer({
      useHttp2,
      maxInFlightJobs: 1,
      rateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 100 }),
      verifyToken: async () => {
        if (authEntered) authEntered.resolve();
        if (authGate) await authGate.promise;
        return { sub: "u1", email: "owner@example.com", email_verified: true };
      },
      mkdtemp: async (prefix) => {
        if (mkdtempEntered) mkdtempEntered.resolve();
        if (mkdtempGate) await mkdtempGate.promise;
        return fs.promises.mkdtemp(prefix);
      },
      parseDemoWorker: async () => validMatch,
    });

    const openAbortableRequest = (reqPath, { sendChunk = null } = {}) => {
      if (!useHttp2) {
        const req = http.request({
          host: "127.0.0.1",
          port: srv.port,
          method: "POST",
          path: reqPath,
          headers: { Authorization: "Bearer tok", "Content-Type": "application/octet-stream" },
        });
        req.on("error", () => {});
        if (sendChunk) req.write(sendChunk);
        else req.flushHeaders();
        return { abort: () => req.destroy() };
      }
      const client = http2.connect(`http://127.0.0.1:${srv.port}`);
      client.on("error", () => {});
      const stream = client.request({
        ":method": "POST",
        ":path": reqPath,
        authorization: "Bearer tok",
        "content-type": "application/octet-stream",
      });
      stream.on("error", () => {});
      if (sendChunk) stream.write(sendChunk);
      return {
        abort: () => {
          try {
            stream.close(http2.constants.NGHTTP2_CANCEL);
          } catch {
            // ignore
          }
          client.destroy();
        },
      };
    };

    try {
      // (a) Demo upload cancelled during pending auth
      authGate = deferred();
      authEntered = deferred();
      const rA = openAbortableRequest("/api/upload-demo", { sendChunk: Buffer.from("partial") });
      await authEntered.promise;
      rA.abort();
      authGate.resolve();
      authGate = null;
      authEntered = null;
      await waitFor(async () => (await getHealth(srv)).inFlightJobs === 0);
      assert.deepEqual(fs.readdirSync(srv.tempRoot), []);

      // (b) Demo upload cancelled during pending mkdtemp
      mkdtempGate = deferred();
      mkdtempEntered = deferred();
      const rB = openAbortableRequest("/api/upload-demo", { sendChunk: Buffer.from("partial") });
      await mkdtempEntered.promise;
      rB.abort();
      mkdtempGate.resolve();
      mkdtempGate = null;
      mkdtempEntered = null;
      await waitFor(async () => (await getHealth(srv)).inFlightJobs === 0 && fs.readdirSync(srv.tempRoot).length === 0);

      // (c) Demo upload cancelled mid-stream (after mkdtemp + first chunk written)
      const rC = openAbortableRequest("/api/upload-demo", { sendChunk: Buffer.concat([CS2_DEMO_MAGIC, Buffer.alloc(4096, 1)]) });
      await waitFor(() => fs.readdirSync(srv.tempRoot).length > 0);
      rC.abort();
      await waitFor(async () => (await getHealth(srv)).inFlightJobs === 0 && fs.readdirSync(srv.tempRoot).length === 0);

      // (d) Repeated cancellations exceeding capacity followed by a succeeding 201 upload
      for (let i = 0; i < 3; i++) {
        const rx = openAbortableRequest("/api/upload-demo", { sendChunk: Buffer.concat([CS2_DEMO_MAGIC, Buffer.alloc(1024, i)]) });
        await waitFor(async () => (await getHealth(srv)).inFlightJobs === 1);
        rx.abort();
        await waitFor(async () => (await getHealth(srv)).inFlightJobs === 0 && fs.readdirSync(srv.tempRoot).length === 0);
      }

      // (e) JSON upload cancelled during pending auth
      authGate = deferred();
      authEntered = deferred();
      const rE = openAbortableRequest("/api/upload-json", { sendChunk: Buffer.from('{"schema_version":3') });
      await authEntered.promise;
      rE.abort();
      authGate.resolve();
      authGate = null;
      authEntered = null;
      await waitFor(async () => (await getHealth(srv)).ok === true);

      // Final healthy 201 upload must succeed cleanly
      if (!useHttp2) {
        const okRes = await fetch(`${srv.baseUrl}/api/upload-demo`, {
          method: "POST",
          headers: { Authorization: "Bearer tok", "Content-Type": "application/octet-stream" },
          body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("ok")]),
        });
        assert.equal(okRes.status, 201);
      } else {
        const client = http2.connect(`http://127.0.0.1:${srv.port}`);
        try {
          const okRes = await h2Request(
            client,
            { ":method": "POST", ":path": "/api/upload-demo", authorization: "Bearer tok" },
            Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("ok")])
          );
          assert.equal(okRes.status, 201);
        } finally {
          client.close();
        }
      }

      const h = await getHealth(srv);
      assert.equal(h.inFlightJobs, 0);
      assert.equal(h.activeUploads, 0);
      assert.equal(h.activeParses, 0);
      assert.deepEqual(fs.readdirSync(srv.tempRoot), []);
    } finally {
      await srv.close();
    }
  });
}

// ===========================================================================
// 5. HTTP/2 Mid-Stream 413 Stream Closure & Upload Deadline Timeouts
// ===========================================================================

test("HTTP/2 mid-stream oversized 413 closes individual stream promptly on both upload routes and keeps session reusable", async () => {
  const srv = await startTempServer({
    useHttp2: true,
    allowUnauthenticatedUploads: true,
    maxUploadBytes: 2048,
    maxJsonBytes: 2048,
    rateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 50 }),
  });

  const client = http2.connect(`http://127.0.0.1:${srv.port}`);
  try {
    for (const endpoint of ["/api/upload-demo", "/api/upload-json"]) {
      const result = await new Promise((resolve, reject) => {
        const stream = client.request({ ":method": "POST", ":path": endpoint });
        let status = 0;
        const chunks = [];
        let gotClose = false;

        const deadline = setTimeout(() => reject(new Error(`Timed out waiting for stream close on ${endpoint}`)), 2000);

        stream.on("response", (h) => {
          status = Number(h[":status"]);
        });
        stream.on("data", (c) => chunks.push(c));
        stream.on("error", () => {
          // RST_STREAM after 413 response is expected on incomplete upload
        });
        stream.on("close", () => {
          gotClose = true;
          clearTimeout(deadline);
          resolve({ status, body: Buffer.concat(chunks).toString("utf8"), gotClose });
        });

        // Write more than 2048 bytes WITHOUT calling stream.end() — server must close the stream itself!
        stream.write(Buffer.alloc(1500, 0x41));
        stream.write(Buffer.alloc(1500, 0x42));
      });

      assert.equal(result.status, 413);
      assert.equal(result.gotClose, true);
      assert.deepEqual(fs.readdirSync(srv.tempRoot), []);
    }

    // Same HTTP/2 session still succeeds on a normal request afterward!
    const followUp = await h2Request(
      client,
      { ":method": "POST", ":path": "/api/upload-json", "content-type": "application/json" },
      Buffer.from(JSON.stringify(makeSyntheticV3Match()))
    );
    assert.equal(followUp.status, 201);
  } finally {
    client.close();
    await srv.close();
  }
});

for (const useHttp2 of [false, true]) {
  test(`[${useHttp2 ? "HTTP/2" : "HTTP/1.1"}] absolute upload deadline (408 UPLOAD_TIMEOUT) releases capacity and cleans temp dirs`, async () => {
    const srv = await startTempServer({
      useHttp2,
      allowUnauthenticatedUploads: true,
      uploadTimeoutMs: 120,
      maxInFlightJobs: 1,
    });

    try {
      if (!useHttp2) {
        const status = await new Promise((resolve, reject) => {
          const req = http.request(
            { host: "127.0.0.1", port: srv.port, method: "POST", path: "/api/upload-demo" },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            }
          );
          req.on("error", reject);
          req.write(Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("stall")]));
          // Never call req.end() — absolute deadline must fire 408
        });
        assert.equal(status, 408);
      } else {
        const client = http2.connect(`http://127.0.0.1:${srv.port}`);
        try {
          const status = await new Promise((resolve, reject) => {
            const stream = client.request({ ":method": "POST", ":path": "/api/upload-demo" });
            let code = 0;
            stream.on("response", (h) => {
              code = Number(h[":status"]);
            });
            stream.on("data", () => {});
            stream.on("error", () => {});
            stream.on("close", () => resolve(code));
            stream.write(Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("stall")]));
          });
          assert.equal(status, 408);
        } finally {
          client.close();
        }
      }

      await waitFor(async () => (await getHealth(srv)).inFlightJobs === 0);
      assert.deepEqual(fs.readdirSync(srv.tempRoot), []);
    } finally {
      await srv.close();
    }
  });
}

// ===========================================================================
// 6. Multi-Chunk HTTP/2 .zst Uploads (Fast Default + Opt-in 33 MiB Test)
// ===========================================================================

test("HTTP/2 multi-chunk .zst /api/upload-demo (512 KB) runs real decompressZstdSafe, unlinks .zst early, and cleans up", async () => {
  if (typeof zlib.zstdCompressSync !== "function") return;
  const raw = Buffer.concat([CS2_DEMO_MAGIC, crypto.randomBytes(512 * 1024)]);
  const compressed = zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } });
  const expected = makeSyntheticV3Match();
  let sawUnlinkedZst = false;

  const srv = await startTempServer({
    useHttp2: true,
    allowUnauthenticatedUploads: true,
    parseDemoWorker: async (inputPath, jobDir, opts) => {
      const r = await runJob(
        { inputPath, jobDir, maxDecompressedBytes: opts.maxDecompressedBytes },
        {
          parseDemo(demPath) {
            sawUnlinkedZst = !fs.existsSync(inputPath) && fs.existsSync(demPath);
            return { payload: expected };
          },
        }
      );
      if (!r.ok) throw new Error(r.error);
      return r.payload;
    },
  });

  const client = http2.connect(`http://127.0.0.1:${srv.port}`);
  try {
    const res = await new Promise((resolve, reject) => {
      const stream = client.request({ ":method": "POST", ":path": "/api/upload-demo" });
      let status = 0;
      const chunks = [];
      stream.on("response", (h) => {
        status = Number(h[":status"]);
      });
      stream.on("data", (c) => chunks.push(c));
      stream.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
      stream.on("error", reject);

      // Write in 64 KB chunks
      for (let off = 0; off < compressed.length; off += 64 * 1024) {
        stream.write(compressed.subarray(off, Math.min(off + 64 * 1024, compressed.length)));
      }
      stream.end();
    });

    assert.equal(res.status, 201);
    assert.equal(sawUnlinkedZst, true);
    assert.deepEqual(fs.readdirSync(srv.tempRoot), []);
  } finally {
    client.close();
    await srv.close();
  }
});

test(
  "opt-in >32 MiB (33 MiB) HTTP/2 .zst /api/upload-demo with real Zstandard decompression",
  { skip: process.env.RUN_LARGE_H2_TEST !== "1" },
  async () => {
    if (typeof zlib.zstdCompressSync !== "function") return;
    const raw = Buffer.concat([CS2_DEMO_MAGIC, crypto.randomBytes(33 * 1024 * 1024)]);
    const compressed = zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } });
    assert.ok(compressed.length > 32 * 1024 * 1024, `expected >32 MiB on wire, got ${compressed.length}`);

    const expected = makeSyntheticV3Match();
    let parsedBytes = 0;

    const srv = await startTempServer({
      useHttp2: true,
      allowUnauthenticatedUploads: true,
      maxUploadBytes: 64 * 1024 * 1024,
      maxDecompressedBytes: 64 * 1024 * 1024,
      parseDemoWorker: async (inputPath, jobDir, opts) => {
        const r = await runJob(
          { inputPath, jobDir, maxDecompressedBytes: opts.maxDecompressedBytes },
          {
            parseDemo(demPath) {
              parsedBytes = fs.statSync(demPath).size;
              return { payload: expected };
            },
          }
        );
        if (!r.ok) throw new Error(r.error);
        return r.payload;
      },
    });

    const client = http2.connect(`http://127.0.0.1:${srv.port}`);
    try {
      const res = await new Promise((resolve, reject) => {
        const stream = client.request({ ":method": "POST", ":path": "/api/upload-demo" });
        let status = 0;
        const chunks = [];
        stream.on("response", (h) => {
          status = Number(h[":status"]);
        });
        stream.on("data", (c) => chunks.push(c));
        stream.on("end", () => resolve({ status, body: Buffer.concat(chunks).toString("utf8") }));
        stream.on("error", reject);

        const chunkSize = 256 * 1024;
        let off = 0;
        const pump = () => {
          while (off < compressed.length) {
            const slice = compressed.subarray(off, Math.min(off + chunkSize, compressed.length));
            off += slice.length;
            if (!stream.write(slice)) {
              stream.once("drain", pump);
              return;
            }
          }
          stream.end();
        };
        pump();
      });

      assert.equal(res.status, 201);
      assert.equal(parsedBytes, raw.length);
      assert.deepEqual(fs.readdirSync(srv.tempRoot), []);
    } finally {
      client.close();
      await srv.close();
    }
  }
);

// ===========================================================================
// 7. Combined MAX_IN_FLIGHT_JOBS=1, DISABLE_DEMO_UPLOADS=1, HTTP/1.1 413 Connection: close, Worker Crash/Timeout
// ===========================================================================

test("MAX_IN_FLIGHT_JOBS=1 rejects excess demo uploads before touching disk, and HTTP/1.1 413 sends Connection: close", async () => {
  const parseGate = deferred();
  const parseStarted = deferred();
  let mkdtempCalls = 0;

  const srv = await startTempServer({
    allowUnauthenticatedUploads: true,
    maxInFlightJobs: 1,
    maxUploadBytes: 1024,
    mkdtemp: async (prefix) => {
      mkdtempCalls++;
      return fs.promises.mkdtemp(prefix);
    },
    parseDemoWorker: async () => {
      parseStarted.resolve();
      await parseGate.promise;
      return makeSyntheticV3Match();
    },
  });

  try {
    // 1. Oversized HTTP/1.1 upload -> 413 + Connection: close + zero mkdtemp calls
    const res413 = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          method: "POST",
          path: "/api/upload-demo",
          headers: { "Content-Length": "2048" },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode, connection: res.headers.connection });
        }
      );
      req.on("error", reject);
      req.end(Buffer.alloc(2048, 0x41));
    });
    assert.equal(res413.status, 413);
    assert.equal(res413.connection, "close");
    assert.equal(mkdtempCalls, 0);

    // 2. First demo holds single job slot -> second demo rejected 503 BEFORE mkdtemp
    const p1 = fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("job1")]),
    });
    await parseStarted.promise;
    assert.equal(mkdtempCalls, 1);

    const p2 = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("job2")]),
    });
    assert.equal(p2.status, 503);
    assert.equal((await p2.json()).code, "PARSER_BUSY");
    assert.equal(mkdtempCalls, 1, "rejected excess demo must not create a jobDir on disk");

    parseGate.resolve();
    assert.equal((await p1).status, 201);
    assert.deepEqual(fs.readdirSync(srv.tempRoot), []);
  } finally {
    await srv.close();
  }
});

test("DISABLE_DEMO_UPLOADS=1 rejects /api/upload-demo before disk/capacity and app.js mode helper switches to JSON-only", async () => {
  let mkdtempCalls = 0;
  const srv = await startTempServer({
    allowUnauthenticatedUploads: true,
    disableDemoUploads: true,
    mkdtemp: async (prefix) => {
      mkdtempCalls++;
      return fs.promises.mkdtemp(prefix);
    },
  });

  try {
    const health = await getHealth(srv);
    assert.equal(health.demoUploadsEnabled, false);

    const demoRes = await fetch(`${srv.baseUrl}/api/upload-demo`, {
      method: "POST",
      body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("blocked")]),
    });
    assert.equal(demoRes.status, 403);
    assert.equal((await demoRes.json()).code, "DEMO_UPLOADS_DISABLED");
    assert.equal(mkdtempCalls, 0);

    // JSON uploads still succeed cleanly
    const jsonRes = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(jsonRes.status, 201);

    // Frontend mode helper switches fileInput.accept and copy cleanly
    const attrs = {};
    const mockEls = {
      fileInput: { accept: ".dem,.zst,.json" },
      modeBadge: { textContent: "" },
      introCopy: { textContent: "" },
      dropzoneTitle: { textContent: "" },
      dropzoneSub: { textContent: "" },
      dropzone: { setAttribute: (k, v) => (attrs[k] = v) },
    };
    const cfg = applyUploadMode(mockEls, false);
    assert.equal(cfg.accept, ".json");
    assert.equal(mockEls.fileInput.accept, ".json");
    assert.match(mockEls.dropzoneTitle.textContent, /\.receipts\.json/);
    assert.equal(getUploadModeConfig(true).accept, ".dem,.zst,.json");
    assert.ok(attrs["aria-label"].includes("receipts.json"));
  } finally {
    await srv.close();
  }
});

test("abrupt worker exit, SIGKILL timeout, and clean completion all leave zero temp jobDirs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-workers-"));
  const crashWorker = path.join(tmpDir, "crash-worker.js");
  const hangWorker = path.join(tmpDir, "hang-worker.js");
  const okWorker = path.join(tmpDir, "ok-worker.js");

  fs.writeFileSync(
    crashWorker,
    `"use strict";
const fs = require("node:fs");
const path = require("node:path");
process.on("message", (job) => {
  fs.writeFileSync(path.join(job.jobDir, "decompressed.dem"), Buffer.alloc(1024, 0x33));
  process.stderr.write("simulated crash\\n");
  process.exit(1);
});`
  );
  fs.writeFileSync(
    hangWorker,
    `"use strict";
const fs = require("node:fs");
const path = require("node:path");
process.on("message", (job) => {
  fs.writeFileSync(path.join(job.jobDir, "decompressed.dem"), Buffer.alloc(1024, 0x55));
  setTimeout(() => {}, 60000);
});`
  );
  fs.writeFileSync(
    okWorker,
    `"use strict";
const fs = require("node:fs");
const path = require("node:path");
const payload = ${JSON.stringify(makeSyntheticV3Match())};
process.on("message", (job) => {
  fs.writeFileSync(path.join(job.jobDir, "decompressed.dem"), Buffer.alloc(1024, 0x77));
  process.send({ ok: true, payload }, () => process.exit(0));
});`
  );

  try {
    for (const [workerPath, expectedStatus] of [
      [crashWorker, 500],
      [hangWorker, 504],
      [okWorker, 201],
    ]) {
      const srv = await startTempServer({
        allowUnauthenticatedUploads: true,
        parseTimeoutMs: 250,
        workerPath,
      });
      try {
        const res = await fetch(`${srv.baseUrl}/api/upload-demo`, {
          method: "POST",
          body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("demo")]),
        });
        assert.equal(res.status, expectedStatus);
        assert.deepEqual(fs.readdirSync(srv.tempRoot), []);
        const health = await getHealth(srv);
        assert.equal(health.inFlightJobs, 0);
        assert.equal(health.activeParses, 0);
      } finally {
        await srv.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 8. XFF Right-Side IP, Stores, Malformed Host & Rate Limiting
// ===========================================================================

test("getClientIp extracts from the right side of X-Forwarded-For and UID rate limiting resists XFF spoofing", async () => {
  const req = {
    headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8, 198.51.100.42" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.equal(getClientIp(req, { trustProxy: true, trustedProxyHops: 1 }), "198.51.100.42");
  assert.equal(getClientIp(req, { trustProxy: true, trustedProxyHops: 2 }), "5.6.7.8");
  assert.equal(getClientIp(req, { trustProxy: false }), "127.0.0.1");

  const srv = await startTempServer({
    nodeEnv: "production",
    trustProxy: true,
    allowedEmails: ["owner@example.com"],
    verifyToken: async () => ({ sub: "uid-rate", email: "owner@example.com", email_verified: true }),
    rateLimiter: createRateLimiter({ windowMs: 60_000, maxRequests: 1 }),
  });
  try {
    const r1 = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { Authorization: "Bearer tok", "X-Forwarded-For": "1.1.1.1, 203.0.113.9" },
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(r1.status, 201);

    const r2 = await fetch(`${srv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { Authorization: "Bearer tok", "X-Forwarded-For": "9.9.9.9, 8.8.8.8, 203.0.113.9" },
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(r2.status, 429);
  } finally {
    await srv.close();
  }
});

test("LocalMatchStore never deletes unrelated JSON files, FirestoreMatchStore guards corrupt docs, and malformed Host is safe", async () => {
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

    assert.equal(fs.readFileSync(unrelated, "utf8"), '{"keep":true}');
    assert.equal(await store.get(s1.id), null);
    assert.ok(await store.get(s2.id));
    assert.ok(await store.get(s3.id));
    assert.equal(await store.get(s3.id, Date.now() + 2 * 86400_000), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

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
  const fsStore = new FirestoreMatchStore({ projectId: "demo-proj", fetchImpl: mockFetch });
  const saved = await fsStore.save(makeSyntheticV3Match(), { ownerUid: "u1" });
  assert.equal((await fsStore.get(saved.id)).payload.map, "de_anubis");
  docs.set(fsStore._docUrl(saved.id), { fields: {} });
  assert.equal(await fsStore.get(saved.id), null);

  // Malformed Host header + path traversal + production missing Firestore check
  assert.throws(
    () => createAppServer({ nodeEnv: "production", firestoreProjectId: "", allowEphemeralStore: false }),
    /FIRESTORE_PROJECT_ID is required/
  );

  const srv = await startTempServer({ allowUnauthenticatedUploads: true });
  try {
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
    assert.equal((await fetch(`${srv.baseUrl}/api/matches/..%2Fpackage.json`)).status, 404);
  } finally {
    await srv.close();
  }
});

// ===========================================================================
// 9. Browser Google Sign-In (Firebase Client Config, Scoped CSP/COOP, UI State)
// ===========================================================================

test("buildFirebaseClientConfig validates hostnames/semver and blocks CSP or CDN path injection", () => {
  assert.equal(buildFirebaseClientConfig({ firebaseProjectId: "my-proj", firebaseWebApiKey: "" }), null);

  const def = buildFirebaseClientConfig({
    firebaseProjectId: "cs2-receipts-prod",
    firebaseWebApiKey: "AIzaSyPublicWebKey123",
  });
  assert.deepEqual(def, {
    apiKey: "AIzaSyPublicWebKey123",
    authDomain: "cs2-receipts-prod.firebaseapp.com",
    projectId: "cs2-receipts-prod",
    sdkVersion: "13.5.1",
  });

  const custom = buildFirebaseClientConfig({
    firebaseProjectId: "cs2-receipts-prod",
    firebaseWebApiKey: "AIzaSyPublicWebKey123",
    firebaseAuthDomain: "auth.jonnyhwang.com",
    firebaseJsSdkVersion: "13.6.0",
  });
  assert.equal(custom.authDomain, "auth.jonnyhwang.com");
  assert.equal(custom.sdkVersion, "13.6.0");

  assert.throws(
    () => buildFirebaseClientConfig({ firebaseProjectId: "", firebaseWebApiKey: "AIzaKey" }),
    /FIREBASE_PROJECT_ID is required/
  );
  for (const badHost of [
    "evil.com; script-src 'unsafe-inline'",
    "https://auth.example.com",
    "bad host.com",
    "localhost",
    "evil.com/path",
  ]) {
    assert.throws(
      () =>
        buildFirebaseClientConfig({
          firebaseProjectId: "p",
          firebaseWebApiKey: "AIzaKey",
          firebaseAuthDomain: badHost,
        }),
      /FIREBASE_AUTH_DOMAIN/
    );
  }
  assert.throws(
    () =>
      buildFirebaseClientConfig({
        firebaseProjectId: "p",
        firebaseWebApiKey: "AIzaKey",
        firebaseJsSdkVersion: "13.5.1/../../evil",
      }),
    /FIREBASE_JS_SDK_VERSION/
  );
});

test("GET /api/auth-config and scoped CSP/COOP enable Google Sign-In on / while keeping /m/<uuid> strict", async () => {
  // 1. Local-dev mode keeps strict CSP/COOP even on /
  const localSrv = await startTempServer({ allowUnauthenticatedUploads: true });
  try {
    const cfg = await (await fetch(`${localSrv.baseUrl}/api/auth-config`)).json();
    assert.equal(cfg.authMode, "local-dev");
    assert.equal(cfg.googleSignInEnabled, false);
    assert.equal(cfg.firebase, null);

    const homeRes = await fetch(`${localSrv.baseUrl}/`);
    assert.equal(homeRes.headers.get("cache-control"), "no-store");
    assert.equal(homeRes.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(homeRes.headers.get("referrer-policy"), "no-referrer");
    assert.match(homeRes.headers.get("content-security-policy"), /script-src 'self';/);

    const jsRes = await fetch(`${localSrv.baseUrl}/app.js`);
    assert.equal(jsRes.headers.get("cache-control"), "public, max-age=300");
    assert.equal(jsRes.headers.get("referrer-policy"), "no-referrer");
  } finally {
    await localSrv.close();
  }

  // 2. Production mode with FIREBASE_WEB_API_KEY scopes popup CSP/COOP strictly to GET /
  const prodSrv = await startTempServer({
    nodeEnv: "production",
    firebaseProjectId: "cs2-receipts-demo",
    firebaseWebApiKey: "AIzaSyPublicClientKey",
    allowedEmails: ["secret-owner@example.com"],
    verifyToken: async () => ({ sub: "u1", email: "secret-owner@example.com", email_verified: true }),
  });
  try {
    const cfgRes = await fetch(`${prodSrv.baseUrl}/api/auth-config`);
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.headers.get("cache-control"), "no-store");
    assert.equal(cfgRes.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(cfgRes.headers.get("referrer-policy"), "no-referrer");
    const cfg = await cfgRes.json();
    assert.equal(cfg.authMode, "firebase");
    assert.equal(cfg.googleSignInEnabled, true);
    assert.deepEqual(cfg.firebase, {
      apiKey: "AIzaSyPublicClientKey",
      authDomain: "cs2-receipts-demo.firebaseapp.com",
      projectId: "cs2-receipts-demo",
      sdkVersion: "13.5.1",
    });
    assert.equal(JSON.stringify(cfg).includes("secret-owner@example.com"), false, "never leak allowedEmails");

    // GET / gets same-origin-allow-popups + strict-origin-when-cross-origin + Google/Firebase CSP without unsafe-inline
    const homeRes = await fetch(`${prodSrv.baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.ok((await homeRes.text()).includes('href="https://jonnyhwang.com/#tools"'));
    assert.equal(homeRes.headers.get("cache-control"), "no-store");
    assert.equal(homeRes.headers.get("cross-origin-opener-policy"), "same-origin-allow-popups");
    assert.equal(homeRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    const homeCsp = homeRes.headers.get("content-security-policy");
    assert.match(homeCsp, /script-src 'self' https:\/\/www\.gstatic\.com https:\/\/apis\.google\.com/);
    assert.equal(homeCsp.includes("unsafe-inline"), false);
    assert.match(homeCsp, /connect-src [^;]*https:\/\/identitytoolkit\.googleapis\.com/);
    assert.match(homeCsp, /frame-src [^;]*https:\/\/cs2-receipts-demo\.firebaseapp\.com/);
    assert.match(homeCsp, /frame-src [^;]*https:\/\/accounts\.google\.com/);

    // Upload a match and verify /m/<uuid> and /api/matches/<uuid> stay 100% strict
    const up = await fetch(`${prodSrv.baseUrl}/api/upload-json`, {
      method: "POST",
      headers: { Authorization: "Bearer tok", "Content-Type": "application/json" },
      body: JSON.stringify(makeSyntheticV3Match()),
    });
    assert.equal(up.status, 201);
    const created = await up.json();

    const viewerRes = await fetch(`${prodSrv.baseUrl}${created.shareUrl}`);
    assert.equal(viewerRes.status, 200);
    assert.ok((await viewerRes.text()).includes('href="https://jonnyhwang.com/#tools"'));
    assert.equal(viewerRes.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(viewerRes.headers.get("referrer-policy"), "no-referrer");
    assert.match(viewerRes.headers.get("content-security-policy"), /script-src 'self';/);
    assert.match(viewerRes.headers.get("content-security-policy"), /connect-src 'self';/);
    assert.equal(viewerRes.headers.get("x-robots-tag"), "noindex, nofollow");
  } finally {
    await prodSrv.close();
  }
});

test("app.js Google Sign-In UI state helpers and token resolution handle all auth modes", async () => {
  const makeEl = () => {
    const classes = new Set();
    return {
      textContent: "",
      open: false,
      classList: {
        toggle(name, force) {
          if (force) classes.add(name);
          else classes.delete(name);
        },
        contains(name) {
          return classes.has(name);
        },
      },
    };
  };

  // Local-dev hides auth bar and manual token
  const els = {
    authBar: makeEl(),
    authHeading: makeEl(),
    authUserLabel: makeEl(),
    signInBtn: makeEl(),
    signOutBtn: makeEl(),
    manualTokenBox: makeEl(),
  };
  applyAuthUiState(els, getAuthUiState({ authMode: "local-dev", googleSignInEnabled: false, user: null }));
  assert.equal(els.authBar.classList.contains("hidden"), true);
  assert.equal(els.manualTokenBox.classList.contains("hidden"), true);

  // Firebase + Google Sign-In signed out shows Google button
  applyAuthUiState(els, getAuthUiState({ authMode: "firebase", googleSignInEnabled: true, user: null }));
  assert.equal(els.authBar.classList.contains("hidden"), false);
  assert.equal(els.signInBtn.classList.contains("hidden"), false);
  assert.equal(els.signOutBtn.classList.contains("hidden"), true);
  assert.equal(els.manualTokenBox.open, false);

  // Signed in shows email + Sign out button and hides Sign in + manual token
  applyAuthUiState(
    els,
    getAuthUiState({ authMode: "firebase", googleSignInEnabled: true, user: { email: "player@example.com", uid: "u1" } })
  );
  assert.equal(els.authUserLabel.textContent, "player@example.com");
  assert.equal(els.signInBtn.classList.contains("hidden"), true);
  assert.equal(els.signOutBtn.classList.contains("hidden"), false);
  assert.equal(els.manualTokenBox.classList.contains("hidden"), true);

  // Firebase without Web API key opens manual Bearer token box
  applyAuthUiState(els, getAuthUiState({ authMode: "firebase", googleSignInEnabled: false, user: null }));
  assert.equal(els.signInBtn.classList.contains("hidden"), true);
  assert.equal(els.manualTokenBox.classList.contains("hidden"), false);
  assert.equal(els.manualTokenBox.open, true);

  // Config probe failure ("unknown") shows unavailable state + manual token fallback rather than local-dev
  applyAuthUiState(els, getAuthUiState({ authMode: "unknown", googleSignInEnabled: false, user: null }));
  assert.equal(els.authBar.classList.contains("hidden"), false);
  assert.equal(els.authHeading.textContent, "Server config unavailable");
  assert.equal(els.signInBtn.classList.contains("hidden"), true);
  assert.equal(els.manualTokenBox.classList.contains("hidden"), false);
  assert.equal(await resolveAuthToken({ authMode: "unknown", manualToken: "  fallback-jwt  " }), "fallback-jwt");

  // Token resolution prefers fresh currentUser.getIdToken() over manual fallback
  assert.equal(await resolveAuthToken({ authMode: "local-dev", manualToken: "ignored" }), "");
  assert.equal(
    await resolveAuthToken({
      authMode: "firebase",
      currentUser: { getIdToken: async () => "fresh-google-jwt" },
      manualToken: "stale-manual",
    }),
    "fresh-google-jwt"
  );
  assert.equal(
    await resolveAuthToken({ authMode: "firebase", currentUser: null, manualToken: "  manual-jwt  " }),
    "manual-jwt"
  );
});

// ===========================================================================
// 10. Polished Viewer Helpers, Zero-innerHTML Guard & /api/health Alias
// ===========================================================================

test("GET /api/health mirrors /healthz and polished viewer uses strict DOM-only rendering without raw SteamIDs", async () => {
  // Static regression guard: zero HTML injection sinks in browser scripts
  for (const rel of ["public/viewer.js", "public/app.js"]) {
    const src = fs.readFileSync(path.join(__dirname, rel), "utf8");
    assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(src), false, `${rel} must not use innerHTML`);
    assert.equal(/setAttribute\s*\(\s*["']style["']/.test(src), false, `${rel} must not set inline style attributes`);
  }

  // Normalize drops raw steamid from viewer objects and generates opaque player keys
  const rawMatch = makeSyntheticV3Match();
  rawMatch.players[0].steamid = "76561198000000001";
  const norm = normalizeMatchForViewer(rawMatch);
  assert.equal(norm.players[0].player_key, "p01");
  assert.equal("steamid" in norm.players[0], false);
  assert.equal(norm.players[0].deaths_total, rawMatch.players[0].deaths.length);

  // Headlines, evidence text, tones, and sniper quick-switch timing
  const overDeath = norm.players[0].deaths[0];
  assert.equal(getReceiptTone(overDeath), "over");
  assert.deepEqual(buildHeadlineParts(overDeath, 3), {
    prefix: "Moving too fast ",
    emText: "on shot one.",
    emClass: "",
  });
  assert.match(buildEvidenceText(overDeath, 3), /Both readings exceeded the 88 u\/s review line/);

  const quickSwitchDeath = {
    movement_check: "within",
    adjacent_speed_u: 10,
    after_round_end: false,
    non_combat_cause: null,
    holding: "Knife",
    flags: [],
    equipment: { previous_item: "awp", equipped_ms: 210, switch_status: "likely" },
    shots: [{ tick: 1000, ms_before: -450, weapon: "awp", speed_u: 10, threshold_u: 34, posture: "STAND", hit: null }],
  };
  assert.deepEqual(getSwitchTiming(quickSwitchDeath), { weapon: "AWP", fired: 450, held: 210 });
  assert.equal(getReceiptTone(quickSwitchDeath), "clear");
  assert.deepEqual(buildHeadlineParts(quickSwitchDeath, 3), {
    prefix: "Likely ",
    emText: "sniper quick-switch.",
    emClass: "clear",
  });
  assert.match(buildEvidenceText(quickSwitchDeath, 3), /450 ms after the AWP shot/);

  // /api/health returns identical health JSON as /healthz (works externally on Cloud Run where GFE reserves /healthz)
  const srv = await startTempServer({ allowUnauthenticatedUploads: true });
  try {
    const h1 = await (await fetch(`${srv.baseUrl}/healthz`)).json();
    const res2 = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(res2.status, 200);
    assert.deepEqual(await res2.json(), h1);
  } finally {
    await srv.close();
  }
});

test("production surfaces safe 504 PARSE_TIMEOUT message, masks unexpected 500s, and logs non-PII upload timings", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cdr-prod-timeout-"));
  const crashWorker = path.join(tmpDir, "crash-worker.js");
  const hangWorker = path.join(tmpDir, "hang-worker.js");
  const okWorker = path.join(tmpDir, "ok-worker.js");

  fs.writeFileSync(
    crashWorker,
    `"use strict";
process.on("message", () => {
  process.stderr.write("sensitive internal worker trace\\n");
  process.exit(1);
});`
  );
  fs.writeFileSync(
    hangWorker,
    `"use strict";
process.on("message", () => {
  setTimeout(() => {}, 60000);
});`
  );
  fs.writeFileSync(
    okWorker,
    `"use strict";
const payload = ${JSON.stringify(makeSyntheticV3Match())};
process.on("message", () => {
  process.send({ ok: true, payload, metrics: { decompressMs: 12, decompressedBytes: 4096, parseMs: 34 } }, () => process.exit(0));
});`
  );

  try {
    // 1. Default parseTimeoutMs is 120s
    const defSrv = await startTempServer({ allowUnauthenticatedUploads: true });
    try {
      assert.equal(defSrv.config.parseTimeoutMs, 120_000);
    } finally {
      await defSrv.close();
    }

    // 2. Production 504 PARSE_TIMEOUT shows actionable timeout message + logs non-PII timings
    const timeoutLogs = [];
    const hangSrv = await startTempServer({
      nodeEnv: "production",
      parseTimeoutMs: 150,
      workerPath: hangWorker,
      verifyToken: async () => ({ sub: "uid-secret", email: "owner@example.com", email_verified: true }),
      logDemoUpload: (entry) => timeoutLogs.push(entry),
    });
    try {
      const res = await fetch(`${hangSrv.baseUrl}/api/upload-demo`, {
        method: "POST",
        headers: { Authorization: "Bearer tok" },
        body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("slow-demo")]),
      });
      assert.equal(res.status, 504);
      const body = await res.json();
      assert.deepEqual(body, { code: "PARSE_TIMEOUT", error: "Demo parsing timed out." });
      assert.equal(timeoutLogs.length, 1);
      assert.equal(timeoutLogs[0].event, "upload_demo");
      assert.equal(timeoutLogs[0].status, 504);
      assert.equal(timeoutLogs[0].code, "PARSE_TIMEOUT");
      assert.equal(timeoutLogs[0].uploadBytes, CS2_DEMO_MAGIC.length + 9);
      assert.ok(Number.isFinite(timeoutLogs[0].uploadMs) && timeoutLogs[0].uploadMs >= 0);
      assert.ok(Number.isFinite(timeoutLogs[0].workerMs) && timeoutLogs[0].workerMs >= 100);
      assert.equal(JSON.stringify(timeoutLogs[0]).includes("owner@example.com"), false);
      assert.equal(JSON.stringify(timeoutLogs[0]).includes("uid-secret"), false);
    } finally {
      await hangSrv.close();
    }

    // 3. Production 500 WORKER_CRASHED still strictly masks internal details
    const crashLogs = [];
    const crashSrv = await startTempServer({
      nodeEnv: "production",
      parseTimeoutMs: 500,
      workerPath: crashWorker,
      verifyToken: async () => ({ sub: "uid-secret", email: "owner@example.com", email_verified: true }),
      logDemoUpload: (entry) => crashLogs.push(entry),
    });
    try {
      const res = await fetch(`${crashSrv.baseUrl}/api/upload-demo`, {
        method: "POST",
        headers: { Authorization: "Bearer tok" },
        body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("bad-demo")]),
      });
      assert.equal(res.status, 500);
      const body = await res.json();
      assert.deepEqual(body, { code: "WORKER_CRASHED", error: "Internal server error." });
      assert.equal(crashLogs.length, 1);
      assert.equal(crashLogs[0].status, 500);
      assert.equal(crashLogs[0].code, "WORKER_CRASHED");
    } finally {
      await crashSrv.close();
    }

    // 4. Success logs worker decompress/parse metrics cleanly
    const okLogs = [];
    const okSrv = await startTempServer({
      nodeEnv: "production",
      workerPath: okWorker,
      verifyToken: async () => ({ sub: "uid-secret", email: "owner@example.com", email_verified: true }),
      logDemoUpload: (entry) => okLogs.push(entry),
    });
    try {
      const res = await fetch(`${okSrv.baseUrl}/api/upload-demo`, {
        method: "POST",
        headers: { Authorization: "Bearer tok" },
        body: Buffer.concat([CS2_DEMO_MAGIC, Buffer.from("good-demo")]),
      });
      assert.equal(res.status, 201);
      assert.equal(okLogs.length, 1);
      assert.equal(okLogs[0].status, 201);
      assert.equal(okLogs[0].code, "OK");
      assert.equal(okLogs[0].decompressMs, 12);
      assert.equal(okLogs[0].decompressedBytes, 4096);
      assert.equal(okLogs[0].parseMs, 34);
    } finally {
      await okSrv.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
