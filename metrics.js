"use strict";

// Receipt v3. Time windows are review heuristics, not engine accuracy guarantees.
const TICK_RATE = 64;
const BUFFER = 15;
const KNIFE = /knife|bayonet|karambit|daggers|talon|stiletto|ursus|navaja|bowie|falchion|kukri/i;
const ms = ticks => Math.round(ticks * 1000 / TICK_RATE);

function finalBurst(fires, death, start) {
  const burst = [];
  for (let i = fires.length - 1; i >= 0; i--) {
    const s = fires[i];
    if (s.tick > death) continue;
    if (s.tick < start) break;
    const next = burst.at(-1);
    if (!next && death - s.tick > 160) break;
    if (next && (s.weapon !== next.weapon || next.tick - s.tick > 16)) break;
    burst.push(s);
  }
  // Preserve the actual beginning, including a sustained burst crossing the lookback.
  return burst.reverse();
}

// The fire event supplies the first reading. The adjacent interval ends at the
// opening tick, so no later bullet or post-shot movement is used for verification.
function openingEvidence(previous, opening, killer) {
  const hasXY = row => Number.isFinite(row?.X) && Number.isFinite(row?.Y);
  const located = row => hasXY(row) && Number.isFinite(row.Z);
  const grounded = row => hasXY(row) && row.is_alive === true && row.is_airborne === false;
  const range = located(opening) && located(killer) && opening.tick === killer.tick
    ? Math.round(Math.hypot(opening.X - killer.X, opening.Y - killer.Y, opening.Z - killer.Z))
    : null;
  const adjacent = grounded(previous) && grounded(opening) &&
    previous.tick + 1 === opening.tick && previous.steamid === opening.steamid
    ? Math.round(TICK_RATE * Math.hypot(opening.X - previous.X, opening.Y - previous.Y))
    : null;
  return { engage_dist_u: range, adjacent_speed_u: adjacent };
}

function movementCheck(shots, distance, afterRound, adjacentSpeed) {
  if (afterRound) return "post_round";
  if (!shots.length) return "no_shots";
  const first = shots[0];
  if (shots.at(-1).ms_before < -1000) return "earlier_burst";
  if (shots.some(s => s.hit?.vs_killer === false) && !shots.some(s => s.hit?.vs_killer))
    return "other_target";
  if (!Number.isFinite(distance)) return "unknown_range";
  if (distance <= 350) return "close";
  if (first.posture === "AIR") return "airborne";
  if (first.threshold_u == null) return "unsupported";
  if (!Number.isFinite(first.speed_u) || !["STAND", "CROUCH"].includes(first.posture))
    return "unknown_motion";
  if (!Number.isFinite(adjacentSpeed)) return "unverified_motion";
  if (Math.min(first.speed_u, adjacentSpeed) > first.threshold_u + BUFFER) return "over";
  if (Math.max(first.speed_u, adjacentSpeed) <= first.threshold_u) return "within";
  return "borderline";
}

function equipmentAtDeath(holding, equips, fires, tick) {
  const current = equips.at(-1);
  const previous = equips.at(-2);
  const last = fires.at(-1);
  const knife = KNIFE.test(holding);
  const result = {
    previous_item: previous?.item ?? null,
    equipped_ms: current ? ms(tick - current.tick) : null,
    switch_status: null,
  };
  if (!knife || !last || !["awp", "ssg08"].includes(last.weapon) || tick - last.tick > TICK_RATE)
    return result;
  // An intervening pistol, grenade or second switch defeats the exemption.
  if (!current || !KNIFE.test(current.item) || !previous) {
    result.switch_status = "unverified";
  } else if (previous.item === last.weapon && previous.tick <= last.tick && last.tick <= current.tick) {
    result.switch_status = "likely";
  }
  return result;
}

module.exports = { TICK_RATE, BUFFER, ms, finalBurst, openingEvidence, movementCheck, equipmentAtDeath };
