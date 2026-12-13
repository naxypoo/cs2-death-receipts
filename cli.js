"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const { performance } = require("node:perf_hooks");
const { parseEvent, parseHeader, parseTicks } = require("@laihoe/demoparser2");

const TICK_RATE = 64;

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
const speed2D = (vx, vy) => Math.hypot(Number(vx || 0), Number(vy || 0));

function fmtHitgroup(hg) {
  if (typeof hg === "number") return HITGROUPS[hg] || `hg${hg}`;
  return String(hg || "generic").toLowerCase();
}

function getMoveThreshold(weapon, isScoped) {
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

function resolveMatchBoundary(demoPath, rawRoundStarts, rawFires) {
  // Rule 1: Last round_announce_match_start where total_rounds_played === 0
  let matchStartEvents = [];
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

    return { round, afterRoundEnd };
  }

  return { getRoundContextForTick, roundCount: deduped.length };
}

function parseDemoReceipts(demoPath) {
  const t0 = performance.now();

  const header = parseHeader(demoPath) || {};
  const mapName = header.map_name || "unknown";

  const rawRoundStarts = parseEvent(
    demoPath,
    "round_start",
    [],
    ["total_rounds_played", "is_warmup_period"]
  );

  const rawRoundEnds = parseEvent(
    demoPath,
    "round_end",
    [],
    ["total_rounds_played", "is_warmup_period"]
  );

  const rawDeaths = parseEvent(
    demoPath,
    "player_death",
    ["X", "Y", "Z", "team_num", "active_weapon_name", "last_place_name"],
    ["total_rounds_played", "is_warmup_period"]
  );

  const rawFires = parseEvent(
    demoPath,
    "weapon_fire",
    ["velocity_X", "velocity_Y", "is_airborne", "duck_amount", "is_scoped"],
    ["is_warmup_period"]
  );

  const rawHurts = parseEvent(
    demoPath,
    "player_hurt",
    [],
    ["is_warmup_period"]
  );

  // Rule 1: Live match boundary
  const { matchStartTick } = resolveMatchBoundary(demoPath, rawRoundStarts, rawFires);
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

  // Rule 3: parseTicks ONLY on unique death ticks
  const uniqueDeathTicks = [...new Set(allLiveDeaths.map((d) => d.tick))].sort((a, b) => a - b);
  const tickRows = uniqueDeathTicks.length
    ? parseTicks(demoPath, ["X", "Y", "Z", "team_num", "is_alive"], uniqueDeathTicks)
    : [];

  const rowsByTick = new Map();
  for (const r of tickRows) {
    if (!rowsByTick.has(r.tick)) rowsByTick.set(r.tick, []);
    rowsByTick.get(r.tick).push(r);
  }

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
      const isScoped = Boolean(f.user_is_scoped);
      const isAirborne = Boolean(f.user_is_airborne);
      const duckAmount = Number(f.user_duck_amount || 0);
      const speedU = Math.round(speed2D(f.user_velocity_X, f.user_velocity_Y));
      const thresholdU = getMoveThreshold(weapon, isScoped);
      const posture = isAirborne ? "AIR" : duckAmount >= 0.75 ? "CROUCH" : "STAND";

      // Advance cursor past hurts older than fire.tick
      while (hurtCursor < pHurts.length && pHurts[hurtCursor].tick < f.tick) {
        hurtCursor++;
      }

      let matchedHurt = null;
      for (let i = hurtCursor; i < pHurts.length; i++) {
        if (pHurts[i].tick > f.tick + 1) break;
        if (usedHurtIdx.has(i)) continue;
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

  // Build 10-player output
  const playersOut = [];
  for (const playerMeta of roster.values()) {
    const playerId = playerMeta.steamid;
    const pDeaths = deathsByVictim.get(playerId) || [];
    const pFires = annotatedFiresByPlayer.get(playerId) || [];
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
      const { round, afterRoundEnd } = getRoundContextForTick(d.tick, d.total_rounds_played);
      const holding = d.user_active_weapon_name || "Unknown";

      // Classify non-combat deaths without dropping them
      let nonCombatCause = null;
      if (killerWeapon === "planted_c4") {
        nonCombatCause = "BOMB_EXPLOSION";
      } else if (!killerId || killerId === "0" || killerId === playerId) {
        nonCombatCause = "SELF_OR_WORLD";
      } else if (Number(d.attacker_team_num) === victimTeam) {
        nonCombatCause = "TEAMKILL";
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
          Boolean(r.is_alive) &&
          Math.abs(Number(d.user_Z || 0) - Number(r.Z || 0)) <= 180
        ) {
          sameFloorAliveMates.push(r);
        }
      }

      const nearestMateDistU = sameFloorAliveMates.length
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
          traded: false,
          nearest_mate_dist_u: nearestMateDistU,
          flags: [],
          shots: [],
        });
        continue;
      }

      // Rule 8: engage_dist_u
      const engageDistU = Math.round(
        dist3D(
          { x: d.user_X, y: d.user_Y, z: d.user_Z },
          { x: d.attacker_X, y: d.attacker_Y, z: d.attacker_Z }
        )
      );

      // Rule 8: traded (teammate killed killer within death.tick < k.tick <= death.tick + 256)
      const traded = allLiveDeaths.some(
        (k) =>
          k.tick > d.tick &&
          k.tick <= d.tick + 4 * TICK_RATE &&
          String(k.user_steamid) === killerId &&
          k.attacker_steamid &&
          String(k.attacker_steamid) !== killerId &&
          Number(k.attacker_team_num) === victimTeam
      );

      // Rule 5: Final contiguous burst within [death.tick - 160, death.tick]
      const recentShots = pFires.filter((s) => s.tick >= d.tick - 160 && s.tick <= d.tick);
      const finalBurst = [];
      if (recentShots.length > 0) {
        const latest = recentShots[recentShots.length - 1];
        finalBurst.push(latest);
        let prevTick = latest.tick;
        for (let i = recentShots.length - 2; i >= 0; i--) {
          const cur = recentShots[i];
          if (cur.weapon === latest.weapon && prevTick - cur.tick <= 16) {
            finalBurst.push(cur);
            prevTick = cur.tick;
          } else {
            break;
          }
        }
        finalBurst.reverse();
      }

      // Rule 7: Exact 4 death flags (no others)
      const flags = [];
      const displayedBurst = finalBurst.slice(-6);
      const firstThreeReceipt = displayedBurst.slice(0, 3);
      const lastThreeBurst = finalBurst.slice(-3);

      // 1) CAUGHT_UTIL_OR_KNIFE (exclude AWP/Scout quick-switch to knife within 1.0s of firing)
      const isKnifeHolding = /knife|bayonet|karambit|daggers|talon|stiletto|ursus|navaja|bowie|falchion|kukri/i.test(holding);
      const recentSniperQuickSwitch =
        isKnifeHolding &&
        pFires.some(
          (s) =>
            (s.weapon === "awp" || s.weapon === "ssg08") &&
            s.tick >= d.tick - TICK_RATE &&
            s.tick <= d.tick
        );
      if (UTIL_OR_KNIFE_NAME.test(holding) && !recentSniperQuickSwitch) {
        flags.push("CAUGHT_UTIL_OR_KNIFE");
      }

      // 2) MID_AIR_SHOT (last 3 shots of finalBurst)
      if (lastThreeBurst.some((s) => s.is_airborne)) {
        flags.push("MID_AIR_SHOT");
      }

      // 3) CROSSFIRED (>= 2 distinct enemy attacker_steamids dealt gun-only damage in [death.tick - 64, death.tick])
      const enemyAttackers = new Set();
      for (const h of pHurtsTaken) {
        if (h.tick < d.tick - TICK_RATE) continue;
        if (h.tick > d.tick) break;
        const attId = String(h.attacker_steamid);
        if (!attId || attId === playerId) continue;
        const attTeam = teamAtTick.get(attId);
        if (attTeam !== undefined && attTeam === victimTeam) continue; // skip friendly fire
        enemyAttackers.add(attId);
      }
      if (enemyAttackers.size >= 2) {
        flags.push("CROSSFIRED");
      }

      // 4) FAILED_COUNTER_STRAFE (first 3 grounded shots of stored shots array — avoids double-counting MID_AIR_SHOT)
      if (
        engageDistU > 350 &&
        firstThreeReceipt.some(
          (s) => !s.is_airborne && s.threshold_u !== null && s.speed_u > s.threshold_u + 15
        )
      ) {
        flags.push("FAILED_COUNTER_STRAFE");
      }

      for (const fl of flags) {
        flagCounts[fl]++;
      }

      // Up to last 6 shots of finalBurst (with vs_killer flag on hit)
      const receiptShots = displayedBurst.map((s) => ({
        tick: s.tick,
        ms_before: Math.round(((s.tick - d.tick) / TICK_RATE) * 1000),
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
        engage_dist_u: engageDistU,
        traded,
        nearest_mate_dist_u: nearestMateDistU,
        crossfire_enemies: enemyAttackers.size,
        flags,
        shots: receiptShots,
      });
    }

    playersOut.push({
      steamid: playerId,
      name: playerMeta.name || playerId,
      team_num: playerMeta.team_num,
      deaths_total: deathReceipts.length,
      flag_counts: flagCounts,
      deaths: deathReceipts,
    });
  }

  // Sort players by team_num then name for clean consistent output
  playersOut.sort((a, b) => (a.team_num || 99) - (b.team_num || 99) || a.name.localeCompare(b.name));

  const parsedMs = Math.round(performance.now() - t0);

  return {
    payload: {
      schema_version: 1,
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
  console.log("  PLAYER                   | DTH | NC | UTIL | AIR | XFIRE | CSTRAFE");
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
  console.log("Flag Summary:");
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
    console.log(
      `  Holding: ${d.holding} | Dist: ${distStr} | Traded: ${d.traded ? "YES" : "NO"} | Nearest mate: ${mateStr}${ncStr}`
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

    console.log("  Receipt (final burst, up to last 6 shots):");
    console.log("    TICK     | MS_BEF | WEAPON        | SPEED   | THRESH  | POSTURE | OUTCOME");
    for (const s of d.shots) {
      const threshStr = s.threshold_u === null ? "n/a" : `${s.threshold_u}u/s`;
      const overFlag =
        s.threshold_u !== null && s.speed_u > s.threshold_u + 15 ? "!" : " ";
      const outcome = s.hit
        ? `HIT ${s.hit.hitgroup} (${s.hit.dmg_health} dmg)${s.hit.vs_killer ? "" : " (other)"}`
        : "MISS";
      console.log(
        `    ${String(s.tick).padStart(8)} | ${String(s.ms_before + "ms").padStart(6)} | ${s.weapon.padEnd(13)} | ${String(s.speed_u + "u/s").padStart(6)}${overFlag} | ${threshStr.padEnd(7)} | ${s.posture.padEnd(7)} | ${outcome}`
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

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
