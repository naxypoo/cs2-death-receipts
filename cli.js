"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const { performance } = require("node:perf_hooks");
const { parseEvent, parseEvents, parseHeader, parseTicks } = require("@laihoe/demoparser2");

const { TICK_RATE, ms, finalBurst, openingEvidence, movementCheck, equipmentAtDeath } = require("./metrics");

const ACTIVITY_EVENT_TYPES = [
  "item_equip",
  "weapon_reload",
  "bomb_beginplant",
  "bomb_abortplant",
  "bomb_planted",
];
const ACTIVITY_EVENT_SET = new Set(ACTIVITY_EVENT_TYPES);
const PARSE_EVENT_NAMES = [
  "round_start",
  "round_end",
  "round_announce_match_start",
  "player_death",
  "weapon_fire",
  "player_hurt",
  ...ACTIVITY_EVENT_TYPES,
];
const PARSE_EVENT_PLAYER_EXTRA = [
  "X",
  "Y",
  "Z",
  "team_num",
  "active_weapon_name",
  "last_place_name",
  "is_defusing",
  "flash_duration",
  "velocity_X",
  "velocity_Y",
  "is_airborne",
  "duck_amount",
  "is_scoped",
];
const PARSE_EVENT_OTHER_EXTRA = ["total_rounds_played", "is_warmup_period"];

// Rule 6: Weapon accuracy thresholds (u/s)
const MOVE_THRESHOLDS = {
  ak47: 73,
  m4a1: 76,
  m4a1_silencer: 76,
  galilar: 73,
  famas: 75,
  aug: 75,
  sg556: 71,
  deagle: 78,
  ssg08: 78,
  awp: 68, // 34 when is_scoped === true
};

const NON_GUN_FIRE =
  /knife|bayonet|karambit|daggers|talon|stiletto|ursus|navaja|bowie|falchion|kukri|grenade|flashbang|smoke|molotov|incgrenade|incendiary|decoy|c4|taser|zeus/i;

const NON_GUN_HURT =
  /inferno|hegrenade|flashbang|smokegrenade|smoke|molotov|incgrenade|incendiary|decoy|knife|bayonet|karambit|daggers|talon|stiletto|ursus|navaja|bowie|falchion|kukri|taser|zeus|world|planted_c4|c4/i;

const UTIL_OR_KNIFE_NAME =
  /grenade|flash|smoke|molotov|incendiary|decoy|c4|knife|bayonet|karambit|daggers|talon|stiletto|ursus|navaja|bowie|falchion|kukri/i;

const HITGROUPS = {
  0: "generic",
  1: "head",
  2: "chest",
  3: "stomach",
  4: "left_arm",
  5: "right_arm",
  6: "left_leg",
  7: "right_leg",
  8: "neck",
  10: "gear",
};

const normWeapon = (w) => String(w || "").replace(/^weapon_/, "").toLowerCase().trim();
const dist3D = (a, b) =>
  Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0), (a.z || 0) - (b.z || 0));
const speed2D = (vx, vy) => Math.hypot(vx, vy);

function fmtHitgroup(hg) {
  if (typeof hg === "number") return HITGROUPS[hg] || `hg${hg}`;
  return String(hg || "generic").toLowerCase();
}

function getMoveThreshold(weapon, isScoped) {
  if (weapon === "awp" && isScoped == null) return null;
  if (weapon === "awp" && isScoped) return 34;
  return Object.prototype.hasOwnProperty.call(MOVE_THRESHOLDS, weapon)
    ? MOVE_THRESHOLDS[weapon]
    : null;
}

function getDemoBaseName(filePath) {
  let base = path.basename(filePath);
  if (/\.dem\.zst$/i.test(base)) return base.replace(/\.dem\.zst$/i, "");
  if (/\.zst$/i.test(base)) return base.replace(/\.zst$/i, "");
  if (/\.dem$/i.test(base)) return base.replace(/\.dem$/i, "");
  return base;
}

async function prepareDemoPath(inputPath) {
  if (!/\.zst$/i.test(inputPath)) {
    return { demoPath: inputPath, tempPath: null, decompressMs: 0, method: "none" };
  }

  const tempPath = path.join(
    os.tmpdir(),
    `cs2-death-receipts-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.dem`
  );

  const t0 = performance.now();
  if (typeof zlib.createZstdDecompress === "function") {
    await pipeline(
      fs.createReadStream(inputPath),
      zlib.createZstdDecompress(),
      fs.createWriteStream(tempPath)
    );
    return {
      demoPath: tempPath,
      tempPath,
      decompressMs: Math.round(performance.now() - t0),
      method: "node:zlib",
    };
  }

  // Fallback to fzstd on older Node versions
  const fzstd = require("fzstd");
  const compressed = fs.readFileSync(inputPath);
  const decompressed = fzstd.decompress(compressed);
  fs.writeFileSync(tempPath, Buffer.from(decompressed.buffer, decompressed.byteOffset, decompressed.byteLength));
  return {
    demoPath: tempPath,
    tempPath,
    decompressMs: Math.round(performance.now() - t0),
    method: "fzstd",
  };
}

function resolveMatchBoundary(demoPath, rawRoundStarts, rawFires, parseEvent, preloadedMatchStarts = null) {
  // Rule 1: Last round_announce_match_start where total_rounds_played === 0
  let matchStartEvents = [];
  if (Array.isArray(preloadedMatchStarts)) {
    matchStartEvents = preloadedMatchStarts;
  } else {
    try {
      matchStartEvents = parseEvent(
        demoPath,
        "round_announce_match_start",
        [],
        ["total_rounds_played", "is_warmup_period"]
      );
    } catch {
      matchStartEvents = [];
    }
  }

  const r0Starts = matchStartEvents
    .filter((e) => !e.is_warmup_period && Number(e.total_rounds_played || 0) === 0)
    .sort((a, b) => a.tick - b.tick);

  if (r0Starts.length > 0) {
    return { matchStartTick: r0Starts[r0Starts.length - 1].tick, usedFallback: false };
  }

  // Fallback if round_announce_match_start is missing:
  // skip round 0 if no gun weapon_fire occurred in round 0.
  const nonWarmupStarts = rawRoundStarts
    .filter((e) => !e.is_warmup_period)
    .sort((a, b) => a.tick - b.tick);

  const r0Tick = nonWarmupStarts.find((e) => Number(e.total_rounds_played || 0) === 0)?.tick ?? 0;
  const r1Start = nonWarmupStarts.find((e) => Number(e.total_rounds_played || 0) >= 1);

  if (r1Start) {
    const gunFiredInR0 = rawFires.some(
      (f) => !f.is_warmup_period && f.tick >= r0Tick && f.tick < r1Start.tick && !NON_GUN_FIRE.test(f.weapon || "")
    );
    if (!gunFiredInR0) {
      return { matchStartTick: r1Start.tick, usedFallback: true };
    }
  }

  return { matchStartTick: r0Tick, usedFallback: true };
}

function buildRoundMapper(rawRoundStarts, rawRoundEnds, matchStartTick) {
  const liveStarts = rawRoundStarts
    .filter((e) => !e.is_warmup_period && e.tick >= matchStartTick)
    .sort((a, b) => a.tick - b.tick);

  // Deduplicate identical ticks while keeping the latest entry
  const deduped = [];
  for (const rs of liveStarts) {
    if (deduped.length && deduped[deduped.length - 1].tick === rs.tick) {
      deduped[deduped.length - 1] = rs;
    } else {
      deduped.push(rs);
    }
  }

  const liveEnds = rawRoundEnds
    .filter((e) => !e.is_warmup_period && e.tick >= matchStartTick)
    .sort((a, b) => a.tick - b.tick);

  // Rule 2: Warn if total_rounds_played ever decreases (mid-match round restore)
  let prevTotal = -1;
  for (const rs of deduped) {
    const trp = Number(rs.total_rounds_played ?? 0);
    if (prevTotal >= 0 && trp < prevTotal) {
      console.warn(
        `[WARN] Mid-match round restore detected at tick ${rs.tick} (total_rounds_played dropped from ${prevTotal} to ${trp}).`
      );
    }
    prevTotal = trp;
  }

  function getRoundContextForTick(tick, fallbackTotalRoundsPlayed) {
    if (!deduped.length) {
      return {
        round: Number(fallbackTotalRoundsPlayed ?? 0) + 1,
        afterRoundEnd: false,
      };
    }
    let chosenIdx = -1;
    for (let i = 0; i < deduped.length; i++) {
      if (deduped[i].tick <= tick) {
        chosenIdx = i;
      } else {
        break;
      }
    }
    if (chosenIdx < 0) {
      return { round: 1, afterRoundEnd: false };
    }
    const curStartTick = deduped[chosenIdx].tick;
    const nextStartTick = chosenIdx + 1 < deduped.length ? deduped[chosenIdx + 1].tick : Infinity;
    const trp = deduped[chosenIdx].total_rounds_played;
    const round = Number.isFinite(Number(trp)) ? Number(trp) + 1 : chosenIdx + 1;

    // Strictly after round_end tick (same-tick deaths caused the round end) and before next round_start
    const afterRoundEnd = liveEnds.some(
      (re) => re.tick >= curStartTick && re.tick < nextStartTick && re.tick < tick
    );

    return { round, afterRoundEnd, start: curStartTick, end: nextStartTick };
  }

  return { getRoundContextForTick, roundCount: deduped.length };
}

function parseDemoReceipts(demoPath, source = { parseHeader, parseEvent, parseEvents, parseTicks }) {
  const { parseHeader, parseEvent, parseEvents, parseTicks } = source;
  const useBatchedParser = typeof parseEvents === "function";
  const t0 = performance.now();

  const header = parseHeader(demoPath) || {};
  const mapName = header.map_name || "unknown";

  let rawRoundStarts = [];
  let rawRoundEnds = [];
  let rawMatchStarts = null;
  let rawDeaths = [];
  let rawFires = [];
  let rawHurts = [];
  const activity = new Map();

  if (useBatchedParser) {
    rawMatchStarts = [];
    const allEvents = parseEvents(
      demoPath,
      PARSE_EVENT_NAMES,
      PARSE_EVENT_PLAYER_EXTRA,
      PARSE_EVENT_OTHER_EXTRA
    ) || [];

    for (const event of allEvents) {
      const name = event.event_name;
      if (name === "round_start") {
        rawRoundStarts.push(event);
      } else if (name === "round_end") {
        rawRoundEnds.push(event);
      } else if (name === "round_announce_match_start") {
        rawMatchStarts.push(event);
      } else if (name === "player_death") {
        rawDeaths.push(event);
      } else if (name === "weapon_fire") {
        rawFires.push(event);
      } else if (name === "player_hurt") {
        rawHurts.push(event);
      } else if (ACTIVITY_EVENT_SET.has(name)) {
        if (!event.user_steamid || event.is_warmup_period) continue;
        const id = String(event.user_steamid);
        if (!activity.has(id)) activity.set(id, []);
        activity.get(id).push({ type: name, tick: event.tick, item: normWeapon(event.item) });
      }
    }
  } else {
    rawRoundStarts = parseEvent(
      demoPath,
      "round_start",
      [],
      ["total_rounds_played", "is_warmup_period"]
    );

    rawRoundEnds = parseEvent(
      demoPath,
      "round_end",
      [],
      ["total_rounds_played", "is_warmup_period"]
    );

    rawDeaths = parseEvent(
      demoPath,
      "player_death",
      ["X", "Y", "Z", "team_num", "active_weapon_name", "last_place_name", "is_defusing", "flash_duration"],
      ["total_rounds_played", "is_warmup_period"]
    );

    rawFires = parseEvent(
      demoPath,
      "weapon_fire",
      ["velocity_X", "velocity_Y", "is_airborne", "duck_amount", "is_scoped"],
      ["is_warmup_period"]
    );

    rawHurts = parseEvent(
      demoPath,
      "player_hurt",
      [],
      ["is_warmup_period"]
    );

    for (const type of ACTIVITY_EVENT_TYPES) {
      for (const event of parseEvent(demoPath, type, [], ["is_warmup_period"])) {
        if (!event.user_steamid || event.is_warmup_period) continue;
        const id = String(event.user_steamid);
        if (!activity.has(id)) activity.set(id, []);
        activity.get(id).push({ type, tick: event.tick, item: normWeapon(event.item) });
      }
    }
  }
  for (const events of activity.values()) events.sort((a, b) => a.tick - b.tick);

  // Rule 1: Live match boundary
  const { matchStartTick } = resolveMatchBoundary(demoPath, rawRoundStarts, rawFires, parseEvent, rawMatchStarts);
  const { getRoundContextForTick } = buildRoundMapper(rawRoundStarts, rawRoundEnds, matchStartTick);

  // Filter all events to live match (tick >= matchStartTick && !is_warmup_period)
  // Keep ALL live-match player_death events (1:1 scoreboard death count — no silent drops)
  const allLiveDeaths = rawDeaths
    .filter((d) => !d.is_warmup_period && d.tick >= matchStartTick && d.user_steamid)
    .sort((a, b) => a.tick - b.tick);

  const gunFires = rawFires
    .filter(
      (f) =>
        !f.is_warmup_period &&
        f.tick >= matchStartTick &&
        f.user_steamid &&
        !NON_GUN_FIRE.test(f.weapon || "")
    )
    .sort((a, b) => a.tick - b.tick);

  const gunHurts = rawHurts
    .filter(
      (h) =>
        !h.is_warmup_period &&
        h.tick >= matchStartTick &&
        h.attacker_steamid &&
        h.user_steamid &&
        !NON_GUN_HURT.test(h.weapon || "")
    )
    .sort((a, b) => a.tick - b.tick);

  // Index gun fires & gun hurts per player
  const firesByPlayer = new Map();
  for (const f of gunFires) {
    const id = String(f.user_steamid);
    if (!firesByPlayer.has(id)) firesByPlayer.set(id, []);
    firesByPlayer.get(id).push(f);
  }

  const hurtsDealtByPlayer = new Map();
  const hurtsTakenByPlayer = new Map();
  for (const h of gunHurts) {
    const attId = String(h.attacker_steamid);
    const vicId = String(h.user_steamid);
    if (!hurtsDealtByPlayer.has(attId)) hurtsDealtByPlayer.set(attId, []);
    hurtsDealtByPlayer.get(attId).push(h);
    if (!hurtsTakenByPlayer.has(vicId)) hurtsTakenByPlayer.set(vicId, []);
    hurtsTakenByPlayer.get(vicId).push(h);
  }

  // Rule 4: Annotate each player's gun weapon_fire with first unused gun-only player_hurt on tick or tick+1
  const annotatedFiresByPlayer = new Map();
  for (const [playerId, pFires] of firesByPlayer.entries()) {
    const pHurts = hurtsDealtByPlayer.get(playerId) || [];
    const usedHurtIdx = new Set();
    let hurtCursor = 0;

    const annotated = pFires.map((f) => {
      const weapon = normWeapon(f.weapon);
      const isScoped = f.user_is_scoped;
      const isAirborne = Boolean(f.user_is_airborne);
      const duckAmount = Number(f.user_duck_amount || 0);
      const speedU = Number.isFinite(f.user_velocity_X) && Number.isFinite(f.user_velocity_Y)
        ? Math.round(speed2D(f.user_velocity_X, f.user_velocity_Y)) : null;
      const thresholdU = getMoveThreshold(weapon, isScoped);
      const posture = f.user_is_airborne == null ? "UNKNOWN" : isAirborne ? "AIR" : duckAmount >= 0.75 ? "CROUCH" : "STAND";

      // Advance cursor past hurts older than fire.tick
      while (hurtCursor < pHurts.length && pHurts[hurtCursor].tick < f.tick) {
        hurtCursor++;
      }

      let matchedHurt = null;
      for (let i = hurtCursor; i < pHurts.length; i++) {
        if (pHurts[i].tick > f.tick + 1) break;
        if (usedHurtIdx.has(i) || normWeapon(pHurts[i].weapon) !== weapon) continue;
        // Skip self-damage if any
        if (String(pHurts[i].user_steamid) === playerId) continue;
        usedHurtIdx.add(i);
        matchedHurt = pHurts[i];
        break;
      }

      return {
        tick: f.tick,
        weapon,
        speed_u: speedU,
        threshold_u: thresholdU,
        is_airborne: isAirborne,
        posture,
        hit: matchedHurt
          ? {
              hitgroup: fmtHitgroup(matchedHurt.hitgroup),
              dmg_health: Number(matchedHurt.dmg_health || 0),
              victim_steamid: String(matchedHurt.user_steamid),
            }
          : null,
      };
    });

    annotatedFiresByPlayer.set(playerId, annotated);
  }

  // Group ALL live-match deaths by victim steamid
  const deathsByVictim = new Map();
  for (const d of allLiveDeaths) {
    const vicId = String(d.user_steamid);
    if (!deathsByVictim.has(vicId)) deathsByVictim.set(vicId, []);
    deathsByVictim.get(vicId).push(d);
  }

  // Gather both death-snapshot ticks and opening-shot ticks up front so real parses
  // fetch every required player snapshot in a single parseTicks pass.
  const uniqueDeathTicks = [...new Set(allLiveDeaths.map((d) => d.tick))].sort((a, b) => a - b);
  const deathTickSet = new Set(uniqueDeathTicks);
  const openings = new Map();
  const requested = new Set();
  for (const d of allLiveDeaths) {
    const ctx = getRoundContextForTick(d.tick, d.total_rounds_played);
    const start = ctx.start ?? matchStartTick;
    const burst = finalBurst(annotatedFiresByPlayer.get(String(d.user_steamid)) || [], d.tick, start);
    openings.set(d, { ctx, burst });
    if (!burst.length) continue;
    requested.add(burst[0].tick);
    if (burst[0].tick > start) requested.add(burst[0].tick - 1);
  }

  const rowsByTick = new Map();
  const positions = new Map();
  if (useBatchedParser) {
    const allWantedTicks = [...new Set([...uniqueDeathTicks, ...requested])].sort((a, b) => a - b);
    const tickRows = allWantedTicks.length
      ? parseTicks(demoPath, ["X", "Y", "Z", "team_num", "is_alive", "is_airborne"], allWantedTicks)
      : [];
    for (const r of tickRows) {
      if (deathTickSet.has(r.tick)) {
        if (!rowsByTick.has(r.tick)) rowsByTick.set(r.tick, []);
        rowsByTick.get(r.tick).push(r);
      }
      if (requested.has(r.tick)) {
        positions.set(r.tick + ":" + r.steamid, r);
      }
    }
  } else {
    const tickRows = uniqueDeathTicks.length
      ? parseTicks(demoPath, ["X", "Y", "Z", "team_num", "is_alive"], uniqueDeathTicks)
      : [];
    for (const r of tickRows) {
      if (!rowsByTick.has(r.tick)) rowsByTick.set(r.tick, []);
      rowsByTick.get(r.tick).push(r);
    }
    if (requested.size) {
      const samples = parseTicks(
        demoPath,
        ["X", "Y", "Z", "is_alive", "is_airborne"],
        [...requested].sort((a, b) => a - b)
      );
      for (const row of samples) positions.set(row.tick + ":" + row.steamid, row);
    }
  }
  const position = (tick, id) => positions.get(tick + ":" + id);

  // Build roster of all players in the match (lock team_num to each player's earliest
  // live-match playing side: 2 = started T-side, 3 = started CT-side, so halftime/OT
  // swaps can never flip a player's roster team relative to teammates)
  const roster = new Map();
  const upsertPlayer = (steamid, name, teamNum) => {
    if (!steamid) return;
    const id = String(steamid);
    if (!id || id === "0") return;
    const prev = roster.get(id) || { steamid: id, name: "", team_num: null };
    if (name && !prev.name) prev.name = String(name);
    const tn = Number(teamNum);
    if (prev.team_num === null && (tn === 2 || tn === 3)) prev.team_num = tn;
    roster.set(id, prev);
  };

  for (const tick of uniqueDeathTicks) {
    for (const r of rowsByTick.get(tick) || []) {
      upsertPlayer(r.steamid, r.name, r.team_num);
    }
  }
  for (const d of allLiveDeaths) {
    upsertPlayer(d.user_steamid, d.user_name, d.user_team_num);
    upsertPlayer(d.attacker_steamid, d.attacker_name, d.attacker_team_num);
  }
  for (const f of gunFires) upsertPlayer(f.user_steamid, f.user_name, null);

  // Build player output
  const playersOut = [];
  for (const playerMeta of roster.values()) {
    const playerId = playerMeta.steamid;
    const pDeaths = deathsByVictim.get(playerId) || [];
    const pHurtsTaken = hurtsTakenByPlayer.get(playerId) || [];

    const flagCounts = {
      CAUGHT_UTIL_OR_KNIFE: 0,
      MID_AIR_SHOT: 0,
      CROSSFIRED: 0,
      FAILED_COUNTER_STRAFE: 0,
    };

    const deathReceipts = [];

    for (const d of pDeaths) {
      const killerId = d.attacker_steamid ? String(d.attacker_steamid) : "";
      const victimTeam = Number(d.user_team_num);
      const killerWeapon = normWeapon(d.weapon);
      const { ctx, burst } = openings.get(d);
      const { round, afterRoundEnd, start = matchStartTick, end = Infinity } = ctx;
      const holding = d.user_active_weapon_name || "Unknown";

      // Classify non-combat deaths without dropping them
      let nonCombatCause = null;
      if (killerWeapon === "planted_c4") {
        nonCombatCause = "BOMB_EXPLOSION";
      } else if (!killerId || killerId === "0" || killerId === playerId) {
        nonCombatCause = "SELF_OR_WORLD";
      } else if (Number(d.attacker_team_num) === victimTeam) {
        nonCombatCause = "TEAMKILL";
      } else if (["inferno", "molotov", "incgrenade"].includes(killerWeapon)) {
        nonCombatCause = "FIRE_DAMAGE";
      }

      // Rule 8: nearest_mate_dist_u (closest alive teammate on same floor |dZ| <= 180)
      const tickEntities = rowsByTick.get(d.tick) || [];
      const teamAtTick = new Map();
      const sameFloorAliveMates = [];
      for (const r of tickEntities) {
        const sid = String(r.steamid);
        teamAtTick.set(sid, Number(r.team_num));
        if (
          sid !== playerId &&
          Number(r.team_num) === victimTeam &&
          Boolean(r.is_alive) && [r.X,r.Y,r.Z].every(Number.isFinite) &&
          Math.abs(Number(d.user_Z || 0) - Number(r.Z || 0)) <= 180
        ) {
          sameFloorAliveMates.push(r);
        }
      }

      const nearestMateDistU = [d.user_X,d.user_Y,d.user_Z].every(Number.isFinite) && sameFloorAliveMates.length
        ? Math.round(
            Math.min(
              ...sameFloorAliveMates.map((m) =>
                dist3D(
                  { x: d.user_X, y: d.user_Y, z: d.user_Z },
                  { x: m.X, y: m.Y, z: m.Z }
                )
              )
            )
          )
        : null;

      if (nonCombatCause !== null) {
        deathReceipts.push({
          round,
          tick: d.tick,
          place: d.user_last_place_name || "Unknown",
          killer_name: d.attacker_name || "World",
          killer_weapon: killerWeapon,
          headshot: Boolean(d.headshot),
          holding,
          after_round_end: afterRoundEnd,
          non_combat_cause: nonCombatCause,
          engage_dist_u: null,
          adjacent_speed_u: null,
          traded: false,
          nearest_mate_dist_u: nearestMateDistU,
          movement_check: "excluded",
          flags: [],
          shots: [],
        });
        continue;
      }

      const tick = burst[0]?.tick;
      const evidence = tick == null ? { engage_dist_u: null, adjacent_speed_u: null } :
        openingEvidence(tick > start ? position(tick - 1, playerId) : null,
          position(tick, playerId), position(tick, killerId));

      // Rule 8: traded (teammate killed killer within death.tick < k.tick <= death.tick + 256)
      const trade = allLiveDeaths.find(
        (k) =>
          k.tick > d.tick && k.tick < end &&
          k.tick <= d.tick + 4 * TICK_RATE &&
          String(k.user_steamid) === killerId &&
          k.attacker_steamid &&
          String(k.attacker_steamid) !== killerId &&
          Number(k.attacker_team_num) === victimTeam
      );

      const recent = (activity.get(playerId) || []).filter(e => e.tick >= start && e.tick <= d.tick);
      const equips = recent.filter(e => e.type === "item_equip");
      const equipment = equipmentAtDeath(holding, equips, burst, d.tick);
      const reload = recent.findLast(e => e.type === "weapon_reload");
      const plant = recent.findLast(e => e.type.startsWith("bomb_"));
      const planting = plant?.type === "bomb_beginplant" && d.tick - plant.tick <= 4 * TICK_RATE
        && /c4/i.test(holding);
      const flags = [];
      if (!afterRoundEnd && UTIL_OR_KNIFE_NAME.test(holding) && !equipment.switch_status &&
          !planting && !d.user_is_defusing) flags.push("CAUGHT_UTIL_OR_KNIFE");

      // 3) CROSSFIRED (>= 2 distinct enemy attacker_steamids dealt gun-only damage in [death.tick - 64, death.tick])
      const enemyAttackers = new Set();
      let priorDamage = 0;
      for (const h of pHurtsTaken) {
        if (h.tick < Math.max(start, d.tick - TICK_RATE)) continue;
        if (h.tick > d.tick) break;
        const attId = String(h.attacker_steamid);
        if (!attId || attId === playerId) continue;
        const attTeam = teamAtTick.get(attId);
        if (![2, 3].includes(attTeam) || attTeam === victimTeam) continue; // skip friendly fire
        enemyAttackers.add(attId);
        if (h.tick < d.tick) priorDamage += Number(h.dmg_health || 0);
      }
      if (enemyAttackers.size >= 2) {
        flags.push("CROSSFIRED");
      }

      const receiptShots = burst.map((s) => ({
        tick: s.tick,
        ms_before: ms(s.tick - d.tick),
        weapon: s.weapon,
        speed_u: s.speed_u,
        threshold_u: s.threshold_u,
        posture: s.posture,
        hit: s.hit
          ? {
              hitgroup: s.hit.hitgroup,
              dmg_health: s.hit.dmg_health,
              vs_killer: s.hit.victim_steamid === killerId,
            }
          : null,
      }));

      const check = movementCheck(receiptShots, evidence.engage_dist_u, afterRoundEnd, evidence.adjacent_speed_u);
      if (check === "over") flags.push("FAILED_COUNTER_STRAFE");
      // An airborne opening is observable. A jump Scout is context only.
      if (check === "airborne" && burst[0].weapon !== "ssg08") flags.push("MID_AIR_SHOT");
      for (const fl of flags) flagCounts[fl]++;

      deathReceipts.push({
        round,
        tick: d.tick,
        place: d.user_last_place_name || "Unknown",
        killer_name: d.attacker_name || "Unknown",
        killer_weapon: killerWeapon,
        headshot: Boolean(d.headshot),
        holding,
        after_round_end: afterRoundEnd,
        non_combat_cause: null,
        ...evidence,
        traded: Boolean(trade),
        trade_ms: trade ? ms(trade.tick - d.tick) : null,
        movement_check: check,
        equipment,
        flashed: Number.isFinite(d.user_flash_duration) ? d.user_flash_duration > 0 : null,
        defusing: d.user_is_defusing ?? null,
        planting,
        reload_ms: reload && d.tick - reload.tick <= 3 * TICK_RATE ? ms(d.tick - reload.tick) : null,
        nearest_mate_dist_u: nearestMateDistU,
        crossfire_enemies: enemyAttackers.size,
        prior_gun_damage: priorDamage,
        flags,
        shots: receiptShots,
      });
    }

    playersOut.push({
      steamid: playerId,
      name: playerMeta.name || playerId,
      team_num: playerMeta.team_num,
      deaths_total: deathReceipts.length,
      movement_borderline: deathReceipts.filter(d => d.movement_check === "borderline").length,
      movement_eligible: deathReceipts.filter(d => ["over", "within", "borderline"].includes(d.movement_check)).length,
      flag_counts: flagCounts,
      deaths: deathReceipts,
    });
  }

  // Sort players by team_num then name for clean consistent output
  playersOut.sort((a, b) => (a.team_num || 99) - (b.team_num || 99) || a.name.localeCompare(b.name));

  const parsedMs = Math.round(performance.now() - t0);

  return {
    payload: {
      schema_version: 3,
      map: mapName,
      tickrate: TICK_RATE,
      parsed_ms: parsedMs,
      players: playersOut,
    },
    meta: {
      matchStartTick,
      rawDeaths,
    },
  };
}

function printMatchAudit(payload) {
  let totalDeaths = 0;
  const nonCombatTotals = {
    BOMB_EXPLOSION: 0,
    SELF_OR_WORLD: 0,
    TEAMKILL: 0,
    FIRE_DAMAGE: 0,
  };
  const flagTotals = {
    CAUGHT_UTIL_OR_KNIFE: 0,
    MID_AIR_SHOT: 0,
    CROSSFIRED: 0,
    FAILED_COUNTER_STRAFE: 0,
  };

  for (const p of payload.players) {
    totalDeaths += p.deaths_total;
    for (const fl of Object.keys(flagTotals)) {
      flagTotals[fl] += p.flag_counts[fl] || 0;
    }
    for (const d of p.deaths) {
      if (d.non_combat_cause && Object.prototype.hasOwnProperty.call(nonCombatTotals, d.non_combat_cause)) {
        nonCombatTotals[d.non_combat_cause]++;
      }
    }
  }

  console.log(`\n=== 10-PLAYER MATCH AUDIT (${payload.players.length} players | ${totalDeaths} total deaths) ===`);
  console.log("Non-Combat Causes:");
  for (const [cause, count] of Object.entries(nonCombatTotals)) {
    console.log(`  ${cause.padEnd(24)} ${count}`);
  }
  console.log("Flag Totals (all 10 players):");
  for (const [flag, count] of Object.entries(flagTotals)) {
    console.log(`  ${flag.padEnd(24)} ${count}`);
  }
  console.log("Per-Player Breakdown:");
  console.log("  PLAYER                   | DTH | NC | UTIL | AIR | MULTI | OPENING");
  for (const p of payload.players) {
    const nc = p.deaths.filter((d) => d.non_combat_cause !== null).length;
    console.log(
      `  ${p.name.padEnd(24)} | ${String(p.deaths_total).padStart(3)} | ${String(nc).padStart(2)} | ${String(p.flag_counts.CAUGHT_UTIL_OR_KNIFE).padStart(4)} | ${String(p.flag_counts.MID_AIR_SHOT).padStart(3)} | ${String(p.flag_counts.CROSSFIRED).padStart(5)} | ${String(p.flag_counts.FAILED_COUNTER_STRAFE).padStart(7)}`
    );
  }
}

function printRawDeathDebug(player, matchStartTick, rawDeaths) {
  const playerRaw = rawDeaths
    .filter((d) => String(d.user_steamid) === player.steamid)
    .sort((a, b) => a.tick - b.tick);

  console.log(`\n=== RAW player_death DEBUG: ${player.name} (${player.steamid}) | matchStartTick=${matchStartTick} | rawCount=${playerRaw.length} ===`);
  console.log("  #  | TICK     | TRP | WARMUP | INCLUDED | ATTACKER_STEAMID  | ATTACKER_NAME    | WEAPON");
  playerRaw.forEach((d, idx) => {
    const included = !d.is_warmup_period && d.tick >= matchStartTick ? "YES" : "NO";
    console.log(
      `  ${String(idx + 1).padStart(2)} | ${String(d.tick).padStart(8)} | ${String(d.total_rounds_played ?? "?").padStart(3)} | ${String(Boolean(d.is_warmup_period)).padEnd(6)} | ${included.padEnd(8)} | ${String(d.attacker_steamid || "null").padEnd(17)} | ${String(d.attacker_name || "null").padEnd(16)} | ${d.weapon || "null"}`
    );
  });
}

function printPlayerReport(player, mapName) {
  console.log(`\n=== DEATH RECEIPTS: ${player.name} (${player.steamid}) | ${mapName} | ${player.deaths_total} deaths ===`);
  console.log("Movement flags: " + player.flag_counts.FAILED_COUNTER_STRAFE + " / " + player.movement_eligible + " eligible openings, " + player.movement_borderline + " borderline");
  for (const [flag, count] of Object.entries(player.flag_counts)) {
    console.log(`  ${flag.padEnd(24)} ${count} / ${player.deaths_total}`);
  }

  for (const d of player.deaths) {
    const flagStr = d.flags.length ? `[${d.flags.join(", ")}]` : "[NONE]";
    const mateStr = d.nearest_mate_dist_u === null ? "none (same floor)" : `${d.nearest_mate_dist_u}u`;
    const hsStr = d.headshot ? " HS" : "";
    const distStr = d.engage_dist_u === null ? "n/a" : `${d.engage_dist_u}u`;
    const ncStr = d.non_combat_cause ? ` | Non-Combat: ${d.non_combat_cause}` : "";
    const postStr = d.after_round_end ? " [POST-ROUND]" : "";
    console.log(
      `\nR${String(d.round).padStart(2, "0")} | tick ${d.tick} | ${d.place} | Killed by ${d.killer_name} (${d.killer_weapon}${hsStr})${postStr}`
    );
    console.log("  Opening check: " + d.movement_check + " | Adjacent speed: " + (d.adjacent_speed_u == null ? "unavailable" : d.adjacent_speed_u + " u/s") + (d.traded ? " | Trade: " + d.trade_ms + " ms" : ""));
    console.log(
      `  Holding: ${d.holding} | Opening range: ${distStr} | Traded: ${d.traded ? "YES" : "NO"} | Nearest mate: ${mateStr}${ncStr}`
    );
    console.log(`  Flags: ${flagStr}`);

    if (d.non_combat_cause) {
      console.log(`  Receipt: (non-combat death: ${d.non_combat_cause})`);
      continue;
    }

    if (!d.shots.length) {
      console.log("  Receipt: (0 shots in final burst)");
      continue;
    }

    console.log("  Receipt (final burst, opening shot only assessed):");
    console.log("    TICK     | MS_BEF | WEAPON        | SPEED   | THRESH  | POSTURE | OUTCOME");
    for (const [index, s] of d.shots.entries()) {
      const threshStr = s.threshold_u === null ? "n/a" : `${s.threshold_u}u/s`;
      const overFlag =
        index === 0 && d.movement_check === "over" ? "!" : " ";
      const outcome = s.hit
        ? `HIT ${s.hit.hitgroup} (${s.hit.dmg_health} dmg)${s.hit.vs_killer ? "" : " (other)"}`
        : "MISS";
      console.log(
        `    ${String(s.tick).padStart(8)} | ${String(s.ms_before + "ms").padStart(6)} | ${s.weapon.padEnd(13)} | ${String(s.speed_u == null ? "n/a" : s.speed_u + "u/s").padStart(6)}${overFlag} | ${threshStr.padEnd(7)} | ${s.posture.padEnd(7)} | ${outcome}`
      );
    }
  }
}

async function main() {
  const [inputPath, playerQuery] = process.argv.slice(2);
  if (!inputPath) {
    console.error("Usage: node cli.js <path-to-demo.dem-or-.dem.zst> [playerNameOrSteamId]");
    process.exit(1);
  }

  if (!fs.existsSync(inputPath)) {
    console.error(`File not found: ${inputPath}`);
    process.exit(1);
  }

  let tempPath = null;
  try {
    const prep = await prepareDemoPath(inputPath);
    tempPath = prep.tempPath;

    const { payload, meta } = parseDemoReceipts(prep.demoPath);

    // Export 10-player JSON to ./out/<demoBaseName>.receipts.json
    const outDir = path.join(__dirname, "out");
    fs.mkdirSync(outDir, { recursive: true });
    const baseName = getDemoBaseName(inputPath);
    const outPath = path.join(outDir, `${baseName}.receipts.json`);

    const jsonStr = JSON.stringify(payload);
    fs.writeFileSync(outPath, jsonStr, "utf8");

    // Measure exact payload size
    const rawBuf = Buffer.from(jsonStr, "utf8");
    const gzipBuf = zlib.gzipSync(rawBuf);
    const zstdBuf = typeof zlib.zstdCompressSync === "function" ? zlib.zstdCompressSync(rawBuf) : null;

    console.log("=== BENCHMARK & EXPORT ===");
    console.log(`Map:          ${payload.map}`);
    console.log(`Players:      ${payload.players.length}`);
    console.log(`MatchStart:   tick ${meta.matchStartTick}`);
    console.log(`Decompress:   ${prep.decompressMs} ms (${prep.method})`);
    console.log(`Parse:        ${payload.parsed_ms} ms`);
    console.log(`Exported:     ${outPath}`);
    console.log(`JSON raw:     ${rawBuf.length} bytes (${(rawBuf.length / 1024).toFixed(2)} KB)`);
    console.log(`JSON gzip:    ${gzipBuf.length} bytes (${(gzipBuf.length / 1024).toFixed(2)} KB)`);
    if (zstdBuf) {
      console.log(`JSON zstd:    ${zstdBuf.length} bytes (${(zstdBuf.length / 1024).toFixed(2)} KB)`);
    }

    printMatchAudit(payload);

    if (!playerQuery) {
      console.log("\n=== PLAYERS IN MATCH ===");
      for (const p of payload.players) {
        const teamLabel =
          p.team_num === 2 ? "Team A · T-start" : p.team_num === 3 ? "Team B · CT-start" : "Team ?";
        console.log(`  ${p.name.padEnd(24)} ${p.steamid}  (${teamLabel}, ${p.deaths_total} deaths)`);
      }
      return;
    }

    const q = playerQuery.toLowerCase();
    const matched =
      payload.players.find((p) => p.steamid === playerQuery || p.name.toLowerCase() === q) ||
      payload.players.find((p) => p.name.toLowerCase().includes(q));

    if (!matched) {
      console.error(`\nPlayer "${playerQuery}" not found. Players in match:`);
      for (const p of payload.players) {
        console.error(`  ${p.name} (${p.steamid})`);
      }
      process.exit(1);
    }

    printRawDeathDebug(matched, meta.matchStartTick, meta.rawDeaths);
    printPlayerReport(matched, payload.map);
  } finally {
    if (tempPath) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}

module.exports = { parseDemoReceipts };

if (require.main === module) main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
