"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const zlib = require("node:zlib");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { BUFFER, movementCheck } = require("../metrics");

// Source 2 CS2 demo header ("PBDEMS2\0") and Zstandard frame magic
const CS2_DEMO_MAGIC = Buffer.from([0x50, 0x42, 0x44, 0x45, 0x4d, 0x53, 0x32, 0x00]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const DEFAULT_FIREBASE_JS_SDK_VERSION = "13.5.1";

const MECH_FLAGS = new Set(["FAILED_COUNTER_STRAFE", "CAUGHT_UTIL_OR_KNIFE", "MID_AIR_SHOT"]);
const ELIGIBLE_CHECKS = new Set(["over", "within", "borderline"]);
const V2_CHECKS = new Set([
  "over",
  "borderline",
  "within",
  "airborne",
  "unsupported",
  "unknown_motion",
  "unknown_range",
  "earlier_burst",
  "other_target",
  "close",
  "post_round",
  "no_shots",
  "excluded",
]);
const V3_CHECKS = new Set([...V2_CHECKS, "unverified_motion"]);

const DEFAULTS = {
  maxUploadBytes: 750 * 1024 * 1024, // 750 MB (covers long OT raw .dem and .dem.zst)
  maxDecompressedBytes: 1200 * 1024 * 1024, // 1200 MB hard cap against zstd bombs in Cloud Run tmpfs
  maxJsonBytes: 512 * 1024, // 512 KB for pre-parsed receipts.json
  uploadTimeoutMs: 240_000, // 4 min absolute upload deadline (pair with Cloud Run --timeout=360)
  maxPlayers: 20,
  maxDeathsPerPlayer: 200,
  maxTotalDeaths: 1200,
  maxShotsPerDeath: 200, // Accommodates continuous 150-round Negev / 100-round M249 bursts
};

function createHttpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.isHttpError = true;
  return err;
}

function hasMechanicalFlag(death) {
  return Array.isArray(death?.flags) && death.flags.some((f) => MECH_FLAGS.has(f));
}

function isPlainObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeysDeep(value, depth = 0) {
  if (depth > 20) return true;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasForbiddenKeysDeep(item, depth + 1)) return true;
    }
    return false;
  }
  if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) return true;
      if (hasForbiddenKeysDeep(value[key], depth + 1)) return true;
    }
  }
  return false;
}

function parseJsonStrict(rawText) {
  let forbiddenFound = false;
  const parsed = JSON.parse(rawText, (key, value) => {
    if (FORBIDDEN_KEYS.has(key)) {
      forbiddenFound = true;
      return undefined;
    }
    return value;
  });
  return { parsed, forbiddenFound };
}

function isValidMatchId(id) {
  return typeof id === "string" && UUID_V4_RE.test(id);
}

function isValidHostname(host) {
  return typeof host === "string" && host.length > 0 && host.length <= 253 && HOSTNAME_RE.test(host);
}

function isValidSdkVersion(version) {
  return typeof version === "string" && SEMVER_RE.test(version);
}

/**
 * Builds validated public Firebase Web App config for browser Google Sign-In.
 * Strictly validates authDomain and sdkVersion so untrusted values can never
 * be interpolated into CSP headers or CDN module URLs.
 */
function buildFirebaseClientConfig({
  firebaseProjectId = "",
  firebaseWebApiKey = "",
  firebaseAuthDomain = "",
  firebaseJsSdkVersion = DEFAULT_FIREBASE_JS_SDK_VERSION,
} = {}) {
  const projectId = String(firebaseProjectId || "").trim();
  const apiKey = String(firebaseWebApiKey || "").trim();
  const rawAuthDomain = String(firebaseAuthDomain || "").trim();
  const sdkVersion = String(firebaseJsSdkVersion || DEFAULT_FIREBASE_JS_SDK_VERSION).trim();

  if (!apiKey) return null;
  if (!projectId) {
    throw new Error("FIREBASE_PROJECT_ID is required when FIREBASE_WEB_API_KEY is set.");
  }

  const authDomain = rawAuthDomain || `${projectId}.firebaseapp.com`;
  if (!isValidHostname(authDomain)) {
    throw new Error("FIREBASE_AUTH_DOMAIN must be a valid hostname (no scheme, path, spaces, or semicolons).");
  }
  if (!isValidSdkVersion(sdkVersion)) {
    throw new Error("FIREBASE_JS_SDK_VERSION must be a semver string (e.g. 13.5.1).");
  }

  return { apiKey, authDomain, projectId, sdkVersion };
}

function hasCs2DemoMagic(buf) {
  return Buffer.isBuffer(buf) && buf.length >= CS2_DEMO_MAGIC.length && buf.subarray(0, 8).equals(CS2_DEMO_MAGIC);
}

function hasZstdMagic(buf) {
  return Buffer.isBuffer(buf) && buf.length >= ZSTD_MAGIC.length && buf.subarray(0, 4).equals(ZSTD_MAGIC);
}

async function readFileHeader(filePath, byteCount = 8) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const buf = Buffer.alloc(byteCount);
    const { bytesRead } = await handle.read(buf, 0, byteCount, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Safely decompresses a .zst CS2 demo to outPath while enforcing:
 *  1) Valid Zstd magic bytes on input
 *  2) Valid CS2 Source 2 ("PBDEMS2\0") header on the first 8 decompressed bytes
 *  3) Hard maximum decompressed byte cap to defeat zip/zstd bombs in Cloud Run tmpfs
 * Always removes partial outPath on error.
 */
async function decompressZstdSafe(inputPath, outPath, options = {}) {
  const maxBytes = options.maxDecompressedBytes ?? DEFAULTS.maxDecompressedBytes;
  const header = await readFileHeader(inputPath, 4);
  if (!hasZstdMagic(header)) {
    throw createHttpError(400, "INVALID_ZSTD_HEADER", "File is not a valid Zstandard (.zst) archive.");
  }

  if (typeof zlib.createZstdDecompress !== "function") {
    throw createHttpError(
      500,
      "ZSTD_STREAM_UNAVAILABLE",
      "Streaming zstd decompression requires Node.js 22.15+ (refusing unbounded in-memory fallback)."
    );
  }

  let totalOut = 0;
  let checkedHeader = false;
  let headChunks = [];
  let headLen = 0;

  const guard = new Transform({
    transform(chunk, _enc, cb) {
      totalOut += chunk.length;
      if (totalOut > maxBytes) {
        cb(
          createHttpError(
            413,
            "DECOMPRESSED_LIMIT_EXCEEDED",
            `Decompressed demo exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB safety limit.`
          )
        );
        return;
      }

      if (!checkedHeader) {
        headChunks.push(chunk);
        headLen += chunk.length;
        if (headLen >= CS2_DEMO_MAGIC.length) {
          const combined = Buffer.concat(headChunks, headLen);
          headChunks = [];
          if (!hasCs2DemoMagic(combined)) {
            cb(
              createHttpError(
                400,
                "INVALID_DEMO_MAGIC",
                "Decompressed file does not begin with a valid CS2 Source 2 demo header (PBDEMS2)."
              )
            );
            return;
          }
          checkedHeader = true;
        }
      }

      cb(null, chunk);
    },
    flush(cb) {
      if (!checkedHeader) {
        const combined = Buffer.concat(headChunks, headLen);
        if (!hasCs2DemoMagic(combined)) {
          cb(
            createHttpError(
              400,
              "INVALID_DEMO_MAGIC",
              "Decompressed file is too small or missing CS2 Source 2 demo header (PBDEMS2)."
            )
          );
          return;
        }
      }
      cb();
    },
  });

  try {
    await pipeline(
      fs.createReadStream(inputPath),
      zlib.createZstdDecompress(),
      guard,
      fs.createWriteStream(outPath, { mode: 0o600 })
    );
    return { decompressedBytes: totalOut };
  } catch (err) {
    try {
      await fs.promises.unlink(outPath);
    } catch {
      // ignore cleanup error
    }
    if (err && err.status) throw err;
    if (err && err.code === "ENOSPC") {
      throw createHttpError(507, "INSUFFICIENT_STORAGE", "Server temporary storage exhausted while decompressing demo.");
    }
    if (err && ["EACCES", "EPERM", "EMFILE", "ENFILE"].includes(err.code)) {
      throw createHttpError(500, "TEMP_IO_ERROR", "Server temporary storage I/O failure.");
    }
    throw createHttpError(400, "ZSTD_DECOMPRESS_FAILED", "Corrupt or unsupported .zst demo archive.");
  }
}

/**
 * Validates raw receipts.json (v1, v2, or v3) before storage.
 * Enforces mechanical evidence consistency across v2/v3 matching cli.js, metrics.js, and mockup.html
 * without inventing missing fields or breaking legitimate v1/v2/v3 exports.
 */
function validateReceiptsPayload(rawText, options = {}) {
  const maxBytes = options.maxJsonBytes ?? DEFAULTS.maxJsonBytes;
  if (typeof rawText !== "string" || rawText.length === 0) {
    return { ok: false, status: 400, code: "EMPTY_BODY", error: "Request body is empty." };
  }

  const byteLen = Buffer.byteLength(rawText, "utf8");
  if (byteLen > maxBytes) {
    return {
      ok: false,
      status: 413,
      code: "JSON_TOO_LARGE",
      error: `JSON payload exceeds ${Math.round(maxBytes / 1024)} KB limit.`,
    };
  }

  let parsed;
  let forbiddenFound = false;
  try {
    const res = parseJsonStrict(rawText);
    parsed = res.parsed;
    forbiddenFound = res.forbiddenFound;
  } catch {
    return { ok: false, status: 400, code: "INVALID_JSON", error: "Invalid JSON syntax." };
  }

  if (forbiddenFound || !isPlainObject(parsed) || hasForbiddenKeysDeep(parsed)) {
    return {
      ok: false,
      status: 400,
      code: forbiddenFound ? "FORBIDDEN_KEY" : "INVALID_ROOT",
      error: forbiddenFound
        ? "Payload contains forbidden object prototype keys."
        : "Root JSON value must be a clean plain object.",
    };
  }

  if (![1, 2, 3].includes(parsed.schema_version)) {
    return { ok: false, status: 400, code: "UNSUPPORTED_SCHEMA", error: "schema_version must be 1, 2, or 3." };
  }

  const schemaVersion = parsed.schema_version;

  if (parsed.map !== undefined && parsed.map !== null && (typeof parsed.map !== "string" || parsed.map.length > 64)) {
    return { ok: false, status: 400, code: "INVALID_MAP", error: 'Field "map" must be a string up to 64 chars.' };
  }

  if (
    parsed.tickrate !== undefined &&
    parsed.tickrate !== null &&
    (typeof parsed.tickrate !== "number" || !Number.isFinite(parsed.tickrate) || parsed.tickrate <= 0 || parsed.tickrate > 1024)
  ) {
    return { ok: false, status: 400, code: "INVALID_TICKRATE", error: 'Field "tickrate" must be 1..1024.' };
  }

  if (
    parsed.parsed_ms !== undefined &&
    parsed.parsed_ms !== null &&
    (typeof parsed.parsed_ms !== "number" || !Number.isFinite(parsed.parsed_ms) || parsed.parsed_ms < 0)
  ) {
    return { ok: false, status: 400, code: "INVALID_PARSED_MS", error: 'Field "parsed_ms" must be non-negative.' };
  }

  if (!Array.isArray(parsed.players) || parsed.players.length === 0 || parsed.players.length > DEFAULTS.maxPlayers) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PLAYERS",
      error: `Field "players" must be an array with 1..${DEFAULTS.maxPlayers} players.`,
    };
  }

  let totalDeaths = 0;
  const cleanPlayers = [];

  for (let i = 0; i < parsed.players.length; i++) {
    const p = parsed.players[i];
    if (!isPlainObject(p)) {
      return { ok: false, status: 400, code: "INVALID_PLAYER", error: `players[${i}] must be an object.` };
    }
    if (typeof p.name !== "string" || p.name.length > 120) {
      return { ok: false, status: 400, code: "INVALID_PLAYER_NAME", error: `players[${i}].name must be a string up to 120 chars.` };
    }
    if (
      p.steamid !== undefined &&
      p.steamid !== null &&
      (typeof p.steamid !== "string" || p.steamid.length > 32)
    ) {
      return { ok: false, status: 400, code: "INVALID_STEAMID", error: `players[${i}].steamid must be a string up to 32 chars.` };
    }
    const cleanSteamId = typeof p.steamid === "string" ? p.steamid : "";
    const cleanName = p.name.trim().length > 0 ? p.name : cleanSteamId || "Unnamed";

    if (
      p.team_num !== undefined &&
      p.team_num !== null &&
      (!Number.isInteger(p.team_num) || p.team_num < 0 || p.team_num > 10)
    ) {
      return { ok: false, status: 400, code: "INVALID_TEAM", error: `players[${i}].team_num must be integer 0..10.` };
    }
    if (!Array.isArray(p.deaths) || p.deaths.length > DEFAULTS.maxDeathsPerPlayer) {
      return { ok: false, status: 400, code: "INVALID_DEATHS", error: `players[${i}].deaths exceeds limit.` };
    }
    if (p.deaths_total !== undefined && p.deaths_total !== p.deaths.length) {
      return { ok: false, status: 400, code: "DEATH_COUNT_MISMATCH", error: `players[${i}].deaths_total mismatch.` };
    }

    totalDeaths += p.deaths.length;
    if (totalDeaths > DEFAULTS.maxTotalDeaths) {
      return { ok: false, status: 400, code: "TOO_MANY_DEATHS", error: "Total deaths exceed plausible match limit." };
    }

    const cleanDeaths = [];
    for (let j = 0; j < p.deaths.length; j++) {
      const d = p.deaths[j];
      if (!isPlainObject(d)) {
        return { ok: false, status: 400, code: "INVALID_DEATH", error: `players[${i}].deaths[${j}] must be an object.` };
      }
      if (!Number.isInteger(d.round) || d.round < 0 || d.round > 500) {
        return { ok: false, status: 400, code: "INVALID_ROUND", error: `Invalid round in players[${i}].deaths[${j}].` };
      }
      if (!Number.isInteger(d.tick) || d.tick < 0 || d.tick > 100000000) {
        return { ok: false, status: 400, code: "INVALID_TICK", error: `Invalid tick in players[${i}].deaths[${j}].` };
      }
      if (!Array.isArray(d.flags) || d.flags.length > 16 || d.flags.some((f) => typeof f !== "string" || f.length > 48)) {
        return { ok: false, status: 400, code: "INVALID_FLAGS", error: `Invalid flags in players[${i}].deaths[${j}].` };
      }
      if (!Array.isArray(d.shots) || d.shots.length > DEFAULTS.maxShotsPerDeath) {
        return { ok: false, status: 400, code: "INVALID_SHOTS", error: `Invalid shots in players[${i}].deaths[${j}].` };
      }
      if (d.engage_dist_u !== undefined && d.engage_dist_u !== null && (!Number.isFinite(d.engage_dist_u) || d.engage_dist_u < 0 || d.engage_dist_u > 100000)) {
        return { ok: false, status: 400, code: "INVALID_DISTANCE", error: `Invalid engage_dist_u in players[${i}].deaths[${j}].` };
      }
      if (d.adjacent_speed_u !== undefined && d.adjacent_speed_u !== null && (!Number.isInteger(d.adjacent_speed_u) || d.adjacent_speed_u < 0 || d.adjacent_speed_u > 10000)) {
        return { ok: false, status: 400, code: "INVALID_ADJACENT_SPEED", error: `Invalid adjacent_speed_u in players[${i}].deaths[${j}].` };
      }
      if (d.non_combat_cause !== undefined && d.non_combat_cause !== null && (typeof d.non_combat_cause !== "string" || d.non_combat_cause.length > 40)) {
        return { ok: false, status: 400, code: "INVALID_NON_COMBAT", error: `Invalid non_combat_cause in players[${i}].deaths[${j}].` };
      }
      if (d.flashed !== undefined && d.flashed !== null && typeof d.flashed !== "boolean") {
        return { ok: false, status: 400, code: "INVALID_FLASHED", error: `Invalid flashed in players[${i}].deaths[${j}].` };
      }
      if (d.defusing !== undefined && d.defusing !== null && typeof d.defusing !== "boolean") {
        return { ok: false, status: 400, code: "INVALID_DEFUSING", error: `Invalid defusing in players[${i}].deaths[${j}].` };
      }
      if (d.planting !== undefined && d.planting !== null && typeof d.planting !== "boolean") {
        return { ok: false, status: 400, code: "INVALID_PLANTING", error: `Invalid planting in players[${i}].deaths[${j}].` };
      }
      if (d.reload_ms !== undefined && d.reload_ms !== null && (!Number.isInteger(d.reload_ms) || d.reload_ms < 0 || d.reload_ms > 60000)) {
        return { ok: false, status: 400, code: "INVALID_RELOAD_MS", error: `Invalid reload_ms in players[${i}].deaths[${j}].` };
      }
      if (d.equipment !== undefined && d.equipment !== null) {
        if (
          !isPlainObject(d.equipment) ||
          (d.equipment.equipped_ms !== undefined && d.equipment.equipped_ms !== null && !Number.isFinite(d.equipment.equipped_ms))
        ) {
          return { ok: false, status: 400, code: "INVALID_EQUIPMENT", error: `Invalid equipment in players[${i}].deaths[${j}].` };
        }
      }

      if (schemaVersion === 2 && !V2_CHECKS.has(d.movement_check)) {
        return { ok: false, status: 400, code: "INVALID_MOVEMENT_CHECK", error: `Invalid v2 movement_check in players[${i}].deaths[${j}].` };
      }
      if (schemaVersion === 3 && !V3_CHECKS.has(d.movement_check)) {
        return { ok: false, status: 400, code: "INVALID_MOVEMENT_CHECK", error: `Invalid v3 movement_check in players[${i}].deaths[${j}].` };
      }

      const cleanShots = [];
      for (let k = 0; k < d.shots.length; k++) {
        const s = d.shots[k];
        if (!isPlainObject(s) || typeof s.weapon !== "string" || s.weapon.trim().length === 0 || s.weapon.length > 40) {
          return { ok: false, status: 400, code: "INVALID_SHOT", error: `Invalid shot in players[${i}].deaths[${j}].shots[${k}].` };
        }
        if (
          !(schemaVersion >= 2 && s.speed_u === null) &&
          (typeof s.speed_u !== "number" || !Number.isFinite(s.speed_u) || s.speed_u < 0 || s.speed_u > 10000)
        ) {
          return { ok: false, status: 400, code: "INVALID_SPEED", error: `Invalid speed_u in shot ${k}.` };
        }
        if (s.threshold_u !== undefined && s.threshold_u !== null && (typeof s.threshold_u !== "number" || !Number.isFinite(s.threshold_u) || s.threshold_u < 0 || s.threshold_u > 10000)) {
          return { ok: false, status: 400, code: "INVALID_THRESHOLD", error: `Invalid threshold_u in shot ${k}.` };
        }
        let cleanHit = null;
        if (s.hit !== undefined && s.hit !== null) {
          if (!isPlainObject(s.hit) || typeof s.hit.dmg_health !== "number" || !Number.isFinite(s.hit.dmg_health) || s.hit.dmg_health < 0 || s.hit.dmg_health > 10000) {
            return { ok: false, status: 400, code: "INVALID_HIT", error: `Invalid hit object in shot ${k}.` };
          }
          cleanHit = {
            hitgroup: typeof s.hit.hitgroup === "string" ? s.hit.hitgroup.slice(0, 32) : "generic",
            dmg_health: Math.round(s.hit.dmg_health),
            vs_killer: s.hit.vs_killer === undefined ? true : Boolean(s.hit.vs_killer),
          };
        }
        cleanShots.push({
          tick: Number.isInteger(s.tick) && s.tick >= 0 ? s.tick : d.tick,
          ms_before: Number.isFinite(s.ms_before) ? s.ms_before : 0,
          weapon: s.weapon.slice(0, 40),
          speed_u: s.speed_u === null ? null : Math.round(s.speed_u),
          threshold_u: s.threshold_u == null ? null : Math.round(s.threshold_u),
          posture: typeof s.posture === "string" ? s.posture.slice(0, 16) : "STAND",
          hit: cleanHit,
        });
      }

      // Deduplicate flags and sanitize death record without inventing absent optional v2/v3 fields on v1
      const cleanFlags = Array.from(new Set(d.flags.map((f) => f.slice(0, 48))));
      const cleanDeath = {
        round: d.round,
        tick: d.tick,
        place: typeof d.place === "string" ? d.place.slice(0, 64) : "Unknown",
        killer_name: typeof d.killer_name === "string" ? d.killer_name.slice(0, 120) : "Unknown",
        killer_weapon: typeof d.killer_weapon === "string" ? d.killer_weapon.slice(0, 40) : "unknown",
        headshot: Boolean(d.headshot),
        holding: typeof d.holding === "string" ? d.holding.slice(0, 40) : "unknown",
        after_round_end: Boolean(d.after_round_end),
        non_combat_cause: typeof d.non_combat_cause === "string" ? d.non_combat_cause.slice(0, 40) : null,
        engage_dist_u: Number.isFinite(d.engage_dist_u) ? Math.round(d.engage_dist_u) : null,
        traded: Boolean(d.traded),
        nearest_mate_dist_u: Number.isFinite(d.nearest_mate_dist_u) ? Math.round(d.nearest_mate_dist_u) : null,
        crossfire_enemies: Number.isInteger(d.crossfire_enemies) ? d.crossfire_enemies : 0,
        prior_gun_damage: Number.isFinite(d.prior_gun_damage) ? Math.round(d.prior_gun_damage) : 0,
        flags: cleanFlags,
        shots: cleanShots,
      };

      if (d.trade_ms !== undefined) {
        cleanDeath.trade_ms = Number.isFinite(d.trade_ms) ? Math.round(d.trade_ms) : null;
      }
      if (d.movement_check !== undefined || schemaVersion >= 2) {
        cleanDeath.movement_check = typeof d.movement_check === "string" ? d.movement_check.slice(0, 32) : null;
      }
      if (d.adjacent_speed_u !== undefined || schemaVersion === 3) {
        cleanDeath.adjacent_speed_u = Number.isInteger(d.adjacent_speed_u) ? d.adjacent_speed_u : null;
      }
      if (d.equipment !== undefined) {
        cleanDeath.equipment = isPlainObject(d.equipment)
          ? {
              previous_item: typeof d.equipment.previous_item === "string" ? d.equipment.previous_item.slice(0, 40) : null,
              equipped_ms: Number.isFinite(d.equipment.equipped_ms) ? Math.round(d.equipment.equipped_ms) : null,
              switch_status: typeof d.equipment.switch_status === "string" ? d.equipment.switch_status.slice(0, 24) : null,
            }
          : null;
      }
      if (d.flashed !== undefined) cleanDeath.flashed = d.flashed;
      if (d.defusing !== undefined) cleanDeath.defusing = d.defusing;
      if (d.planting !== undefined) cleanDeath.planting = Boolean(d.planting);
      if (d.reload_ms !== undefined) cleanDeath.reload_ms = d.reload_ms;

      // Enforce v2 & v3 mechanical consistency against the sanitized record
      if (schemaVersion === 2) {
        const first = cleanDeath.shots[0];
        const assessed = ELIGIBLE_CHECKS.has(cleanDeath.movement_check);
        if (cleanDeath.non_combat_cause || cleanDeath.after_round_end) {
          if (assessed || hasMechanicalFlag(cleanDeath)) {
            return {
              ok: false,
              status: 400,
              code: "INCONSISTENT_V2_EVIDENCE",
              error: `Non-combat or post-round death cannot carry mechanical flags in players[${i}].deaths[${j}].`,
            };
          }
        }
        if (assessed) {
          const validOpening =
            first &&
            first.speed_u != null &&
            first.threshold_u != null &&
            ["STAND", "CROUCH"].includes(first.posture) &&
            cleanDeath.engage_dist_u > 350;
          const expectedV2 = validOpening
            ? first.speed_u > first.threshold_u + BUFFER
              ? "over"
              : first.speed_u > first.threshold_u
                ? "borderline"
                : "within"
            : null;
          if (!validOpening || cleanDeath.movement_check !== expectedV2) {
            return {
              ok: false,
              status: 400,
              code: "INCONSISTENT_V2_EVIDENCE",
              error: `Opening assessment conflicts with v2 evidence in players[${i}].deaths[${j}].`,
            };
          }
        }
        if (cleanDeath.flags.includes("FAILED_COUNTER_STRAFE") !== (cleanDeath.movement_check === "over")) {
          return {
            ok: false,
            status: 400,
            code: "INCONSISTENT_V2_EVIDENCE",
            error: `FAILED_COUNTER_STRAFE conflicts with v2 movement_check in players[${i}].deaths[${j}].`,
          };
        }
      } else if (schemaVersion === 3) {
        const expected = cleanDeath.non_combat_cause
          ? "excluded"
          : movementCheck(cleanDeath.shots, cleanDeath.engage_dist_u, cleanDeath.after_round_end, cleanDeath.adjacent_speed_u);
        if (
          expected !== cleanDeath.movement_check ||
          cleanDeath.flags.includes("FAILED_COUNTER_STRAFE") !== (expected === "over")
        ) {
          return {
            ok: false,
            status: 400,
            code: "INCONSISTENT_V3_EVIDENCE",
            error: `Opening assessment conflicts with recorded evidence in players[${i}].deaths[${j}].`,
          };
        }
        if ((cleanDeath.non_combat_cause || cleanDeath.after_round_end) && hasMechanicalFlag(cleanDeath)) {
          return {
            ok: false,
            status: 400,
            code: "INCONSISTENT_V3_EVIDENCE",
            error: `Non-combat or post-round death cannot carry mechanical flags in players[${i}].deaths[${j}].`,
          };
        }
        const expectedMidAir = cleanDeath.movement_check === "airborne" && cleanDeath.shots[0]?.weapon !== "ssg08";
        if (cleanDeath.flags.includes("MID_AIR_SHOT") !== expectedMidAir) {
          return {
            ok: false,
            status: 400,
            code: "INCONSISTENT_V3_EVIDENCE",
            error: `MID_AIR_SHOT conflicts with v3 opening posture/weapon in players[${i}].deaths[${j}].`,
          };
        }
        if (
          cleanDeath.flags.includes("CAUGHT_UTIL_OR_KNIFE") &&
          (cleanDeath.planting === true || cleanDeath.defusing === true || Boolean(cleanDeath.equipment?.switch_status))
        ) {
          return {
            ok: false,
            status: 400,
            code: "INCONSISTENT_V3_EVIDENCE",
            error: `CAUGHT_UTIL_OR_KNIFE conflicts with objective/quick-switch exemption in players[${i}].deaths[${j}].`,
          };
        }
      }

      cleanDeaths.push(cleanDeath);
    }

    const flagCounts = {
      FAILED_COUNTER_STRAFE: 0,
      CAUGHT_UTIL_OR_KNIFE: 0,
      MID_AIR_SHOT: 0,
      CROSSFIRED: 0,
    };
    for (const d of cleanDeaths) {
      for (const fl of d.flags) {
        if (Object.prototype.hasOwnProperty.call(flagCounts, fl)) flagCounts[fl]++;
      }
    }

    const cleanPlayer = {
      steamid: cleanSteamId,
      name: cleanName,
      team_num: Number.isInteger(p.team_num) ? p.team_num : 0,
      deaths_total: cleanDeaths.length,
      flag_counts: flagCounts,
      deaths: cleanDeaths,
    };
    if (schemaVersion >= 2) {
      cleanPlayer.movement_borderline = cleanDeaths.filter((d) => d.movement_check === "borderline").length;
      cleanPlayer.movement_eligible = cleanDeaths.filter((d) => ELIGIBLE_CHECKS.has(d.movement_check)).length;
    }

    cleanPlayers.push(cleanPlayer);
  }

  return {
    ok: true,
    data: {
      schema_version: schemaVersion,
      map: typeof parsed.map === "string" && parsed.map.trim() ? parsed.map.trim() : "unknown",
      tickrate: parsed.tickrate ?? 64,
      parsed_ms: parsed.parsed_ms ?? 0,
      players: cleanPlayers,
    },
  };
}

/**
 * Bounded per-key sliding-window rate limiter.
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, maxRequests = 10, maxTrackedKeys = 5000 } = {}) {
  const hits = new Map();

  return function check(key, now = Date.now()) {
    const id = String(key || "unknown");
    const cutoff = now - windowMs;
    const prev = hits.get(id) || [];
    const recent = prev.filter((ts) => ts > cutoff);

    if (recent.length >= maxRequests) {
      hits.set(id, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      return { allowed: false, remaining: 0, retryAfterSec };
    }

    recent.push(now);
    if (hits.size >= maxTrackedKeys && !hits.has(id)) {
      const oldestKey = hits.keys().next().value;
      if (oldestKey !== undefined) hits.delete(oldestKey);
    }
    hits.set(id, recent);
    return { allowed: true, remaining: Math.max(0, maxRequests - recent.length), retryAfterSec: 0 };
  };
}

/**
 * Extracts client IP safely from the right side of X-Forwarded-For using trustedProxyHops.
 * On Cloud Run (behind Google Front End), GFE appends the real client IP on the right,
 * so reading index 0 is trivially spoofable by callers.
 */
function getClientIp(req, options = {}) {
  const trustProxy = typeof options === "boolean" ? options : Boolean(options.trustProxy);
  const trustedProxyHops =
    typeof options === "object" && Number.isInteger(options.trustedProxyHops) && options.trustedProxyHops >= 1
      ? options.trustedProxyHops
      : 1;

  if (trustProxy && typeof req.headers["x-forwarded-for"] === "string") {
    const parts = req.headers["x-forwarded-for"]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const idx = Math.max(0, parts.length - trustedProxyHops);
      return parts[idx];
    }
  }
  return req.socket?.remoteAddress || "127.0.0.1";
}

function decodeBase64UrlJson(segment) {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

// Cached Google public certs for Firebase Auth ID tokens (RS256)
let cachedCerts = null;
let cachedCertsExpiryMs = 0;
let lastForcedRefreshMs = 0;

function resetFirebaseCertCache() {
  cachedCerts = null;
  cachedCertsExpiryMs = 0;
  lastForcedRefreshMs = 0;
}

async function fetchFirebaseCerts({ forceRefresh = false, fetchImpl = fetch, nowMs = Date.now() } = {}) {
  if (!forceRefresh && cachedCerts && nowMs < cachedCertsExpiryMs) return cachedCerts;
  if (forceRefresh && cachedCerts && nowMs - lastForcedRefreshMs < 60_000) return cachedCerts;

  try {
    const res = await fetchImpl(
      "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com",
      { signal: AbortSignal.timeout(5000) }
    );
    if (!res || !res.ok) {
      throw createHttpError(503, "AUTH_PROVIDER_UNAVAILABLE", "Authentication service temporarily unavailable.");
    }
    const cc = res.headers?.get?.("cache-control") || "";
    const match = /max-age=(\d+)/i.exec(cc);
    const ttlMs = match ? Math.min(Number(match[1]) * 1000, 6 * 3600 * 1000) : 3600 * 1000;
    const data = await res.json();
    if (!isPlainObject(data)) {
      throw createHttpError(503, "AUTH_PROVIDER_UNAVAILABLE", "Authentication service temporarily unavailable.");
    }
    cachedCerts = data;
    cachedCertsExpiryMs = nowMs + ttlMs;
    if (forceRefresh) lastForcedRefreshMs = nowMs;
    return cachedCerts;
  } catch (err) {
    if (err && err.isHttpError) throw err;
    throw createHttpError(503, "AUTH_PROVIDER_UNAVAILABLE", "Authentication service temporarily unavailable.");
  }
}

/**
 * Verifies a Firebase Auth JWT ID token (RS256) using Google's x509 certs.
 * Zero extra npm packages required; validates auth_time, handles safe own-property kid lookup,
 * rate-limited key-rotation refresh, and maps cert-fetch outages to 503.
 */
async function verifyFirebaseIdToken(idToken, projectId, options = {}) {
  if (typeof idToken !== "string" || idToken.split(".").length !== 3) {
    throw createHttpError(401, "INVALID_TOKEN", "Malformed Bearer token.");
  }
  const [headerB64, payloadB64, sigB64] = idToken.split(".");
  let header;
  let payload;
  try {
    header = decodeBase64UrlJson(headerB64);
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    throw createHttpError(401, "INVALID_TOKEN", "Could not decode Bearer token.");
  }

  if (!isPlainObject(header) || !isPlainObject(payload)) {
    throw createHttpError(401, "INVALID_TOKEN", "Malformed JWT structure.");
  }

  if (header.alg !== "RS256" || typeof header.kid !== "string" || header.kid.length === 0) {
    throw createHttpError(401, "INVALID_TOKEN_ALG", "Unsupported token signing algorithm.");
  }

  const getCerts =
    typeof options.fetchCerts === "function"
      ? options.fetchCerts
      : (opts) => fetchFirebaseCerts({ ...opts, fetchImpl: options.fetchImpl || fetch, nowMs: options.nowMs ?? Date.now() });

  let certs = options.certs || (await getCerts({ forceRefresh: false }));
  let certPem = isPlainObject(certs) && Object.prototype.hasOwnProperty.call(certs, header.kid) ? certs[header.kid] : null;
  if (!certPem && !options.certs) {
    // Retry once on key rotation (rate-limited inside fetchFirebaseCerts)
    certs = await getCerts({ forceRefresh: true });
    certPem = isPlainObject(certs) && Object.prototype.hasOwnProperty.call(certs, header.kid) ? certs[header.kid] : null;
  }
  if (typeof certPem !== "string" || (!certPem.includes("BEGIN CERTIFICATE") && !certPem.includes("BEGIN PUBLIC KEY"))) {
    throw createHttpError(401, "UNKNOWN_KEY_ID", "Unknown Firebase signing key.");
  }

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();

  const sig = Buffer.from(sigB64.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (!verifier.verify(certPem, sig)) {
    throw createHttpError(401, "BAD_SIGNATURE", "Invalid token signature.");
  }

  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  if (payload.aud !== projectId || payload.iss !== expectedIssuer) {
    throw createHttpError(401, "BAD_CLAIMS", "Token audience or issuer mismatch.");
  }
  if (!Number.isFinite(payload.exp) || payload.exp <= nowSec) {
    throw createHttpError(401, "TOKEN_EXPIRED", "Authentication token has expired.");
  }
  if (!Number.isFinite(payload.iat) || payload.iat > nowSec + 300) {
    throw createHttpError(401, "TOKEN_FUTURE", "Token issued-at timestamp is invalid.");
  }
  if (!Number.isInteger(payload.auth_time) || payload.auth_time <= 0 || payload.auth_time > nowSec + 300) {
    throw createHttpError(401, "BAD_AUTH_TIME", "Token auth_time claim is invalid.");
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    throw createHttpError(401, "BAD_SUBJECT", "Token missing subject.");
  }

  return payload;
}

/**
 * Write-route authentication guard.
 * Fail-closed in production and never leaks raw internal exception messages when NODE_ENV=production.
 */
async function authorizeWriteRequest(req, config = {}) {
  const isProd = config.nodeEnv === "production";
  const allowLocalBypass = !isProd && Boolean(config.allowUnauthenticatedUploads);

  if (allowLocalBypass) {
    return { ok: true, user: { uid: "local-dev", email: null, mode: "local-dev" } };
  }

  const authHeader = req.headers["authorization"] || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

  if (!config.firebaseProjectId && typeof config.verifyToken !== "function") {
    return {
      ok: false,
      status: 503,
      code: "AUTH_NOT_CONFIGURED",
      error: "Uploads require Firebase Auth Bearer token configuration (fail-closed).",
    };
  }

  if (!token) {
    return {
      ok: false,
      status: 401,
      code: "AUTH_REQUIRED",
      error: "Authorization Bearer token required to upload matches.",
    };
  }

  try {
    const claims =
      typeof config.verifyToken === "function"
        ? await config.verifyToken(token)
        : await verifyFirebaseIdToken(token, config.firebaseProjectId, {
            fetchCerts: config.fetchCerts,
            fetchImpl: config.fetchImpl,
          });

    if (Array.isArray(config.allowedEmails) && config.allowedEmails.length > 0) {
      const email = String(claims.email || "").toLowerCase();
      if (!claims.email_verified || !config.allowedEmails.includes(email)) {
        return {
          ok: false,
          status: 403,
          code: "EMAIL_NOT_ALLOWED",
          error: "Your account is not authorized to upload to this instance.",
        };
      }
    }

    return { ok: true, user: { uid: claims.sub, email: claims.email || null, mode: "firebase" } };
  } catch (err) {
    if (err && err.isHttpError) {
      return {
        ok: false,
        status: err.status || 401,
        code: err.code || "AUTH_INVALID",
        error: err.message,
      };
    }
    return {
      ok: false,
      status: 401,
      code: "AUTH_INVALID",
      error: isProd ? "Invalid authentication token." : err?.message || "Invalid authentication token.",
    };
  }
}

function applySecurityHeaders(res, { noIndex = false, firebaseAuthDomain = null } = {}) {
  const allowGooglePopup = Boolean(firebaseAuthDomain && isValidHostname(firebaseAuthDomain));
  const csp = allowGooglePopup
    ? [
        "default-src 'self'",
        "script-src 'self' https://www.gstatic.com https://apis.google.com",
        "style-src 'self'",
        "img-src 'self' data: https://*.googleusercontent.com https://www.gstatic.com",
        `connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://${firebaseAuthDomain}`,
        `frame-src 'self' https://${firebaseAuthDomain} https://accounts.google.com`,
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ]
    : [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "font-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ];

  res.setHeader("Content-Security-Policy", csp.join("; "));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", allowGooglePopup ? "strict-origin-when-cross-origin" : "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", allowGooglePopup ? "same-origin-allow-popups" : "same-origin");
  if (noIndex) {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
  }
}

module.exports = {
  CS2_DEMO_MAGIC,
  ZSTD_MAGIC,
  MECH_FLAGS,
  DEFAULTS,
  DEFAULT_FIREBASE_JS_SDK_VERSION,
  createHttpError,
  hasMechanicalFlag,
  isValidMatchId,
  isValidHostname,
  isValidSdkVersion,
  buildFirebaseClientConfig,
  hasCs2DemoMagic,
  hasZstdMagic,
  readFileHeader,
  decompressZstdSafe,
  validateReceiptsPayload,
  createRateLimiter,
  getClientIp,
  fetchFirebaseCerts,
  resetFirebaseCertCache,
  verifyFirebaseIdToken,
  authorizeWriteRequest,
  applySecurityHeaders,
};
