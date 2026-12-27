"use strict";

const MOVE_TOLERANCE_U = 15;
const MECHANICAL_FLAGS = ["FAILED_COUNTER_STRAFE", "CAUGHT_UTIL_OR_KNIFE", "MID_AIR_SHOT"];
const MECH_FLAGS = new Set(MECHANICAL_FLAGS);
const KNIFE_RE = /knife|bayonet|karambit|daggers|talon|stiletto|ursus|navaja|bowie|falchion|kukri/i;

const FLAG_LABELS = {
  FAILED_COUNTER_STRAFE: { name: "Shot while moving" },
  CAUGHT_UTIL_OR_KNIFE: { name: "Utility / knife equipped" },
  MID_AIR_SHOT: { name: "Airborne shot" },
  CROSSFIRED: { name: "Multiple attackers" },
};

const ITEM_LABELS = {
  flashbang: "Flashbang",
  smokegrenade: "Smoke",
  hegrenade: "HE Grenade",
  molotov: "Molotov",
  incgrenade: "Incendiary",
  incendiary: "Incendiary",
  decoy: "Decoy",
  c4: "C4",
};

const WEAPON_NAMES = {
  ak47: "AK-47",
  m4a1: "M4A4",
  m4a1_silencer: "M4A1-S",
  galilar: "Galil AR",
  famas: "FAMAS",
  aug: "AUG",
  sg556: "SG 553",
  awp: "AWP",
  ssg08: "Scout",
  deagle: "Deagle",
  usp_silencer: "USP-S",
  hkp2000: "P2000",
  glock: "Glock-18",
  p250: "P250",
  tec9: "Tec-9",
  fiveseven: "Five-SeveN",
  cz75a: "CZ75-Auto",
  elite: "Dualies",
  mac10: "MAC-10",
  mp9: "MP9",
  mp7: "MP7",
  mp5sd: "MP5-SD",
  ump45: "UMP-45",
  p90: "P90",
  bizon: "PP-Bizon",
  xm1014: "XM1014",
  mag7: "MAG-7",
  nova: "Nova",
  sawedoff: "Sawed-Off",
  inferno: "Molotov",
  hegrenade: "HE Grenade",
  planted_c4: "Bomb Explosion",
};

const HITGROUP_NAMES = {
  head: "Head",
  chest: "Chest",
  stomach: "Stomach",
  left_arm: "Left Arm",
  right_arm: "Right Arm",
  left_leg: "Left Leg",
  right_leg: "Right Leg",
  neck: "Neck",
  generic: "Body",
};

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function mechanicalFlags(d) {
  return (Array.isArray(d?.flags) ? d.flags : []).filter((f) => MECH_FLAGS.has(f));
}

function hasMechFlag(d) {
  return mechanicalFlags(d).length > 0;
}

function flaggedDeathCount(player) {
  return (Array.isArray(player?.deaths) ? player.deaths : []).filter(hasMechFlag).length;
}

function isEligibleOpening(d) {
  return ["over", "within", "borderline"].includes(d?.movement_check);
}

function isBorderline(d) {
  return d?.movement_check === "borderline";
}

function fmtMapName(raw) {
  const clean = String(raw || "Unknown").replace(/^(de_|cs_)/i, "");
  return clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : "Unknown";
}

function fmtWeapon(raw) {
  const k = String(raw || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(WEAPON_NAMES, k) ? WEAPON_NAMES[k] : raw || "Unknown";
}

function fmtCallout(raw) {
  if (!raw || raw === "Unknown") return "Unknown";
  return String(raw).replace(/([a-z])([A-Z])/g, "$1 $2");
}

function fmtStance(posture) {
  if (posture === "CROUCH") return "Crouched";
  if (posture === "AIR") return "Mid-Air";
  return posture === "STAND" ? "Standing" : "Unknown";
}

function fmtHitgroup(hg) {
  const k = String(hg || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(HITGROUP_NAMES, k) ? HITGROUP_NAMES[k] : hg || "Body";
}

function fmtItem(raw) {
  const key = String(raw || "unknown").replace(/^weapon_/, "").toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ITEM_LABELS, key)) return ITEM_LABELS[key];
  if (/c4/i.test(key)) return "C4";
  if (KNIFE_RE.test(key)) return key === "knife" ? "Knife" : `Knife (${key})`;
  return key;
}

function formatFlagLabel(flag, d) {
  if (flag === "CAUGHT_UTIL_OR_KNIFE") {
    const held = String(d?.holding || "");
    if (KNIFE_RE.test(held)) {
      const knifeName = held.replace(/^weapon_/i, "").trim();
      return /^knife$/i.test(knifeName) ? "Caught with Knife" : `Caught with Knife (${knifeName})`;
    }
    if (/c4/i.test(held)) return "Caught with C4";
    return `Caught with Util (${fmtItem(held)})`;
  }
  if (flag === "FAILED_COUNTER_STRAFE") return "Shot While Moving";
  if (flag === "MID_AIR_SHOT") return "Shot Mid-Air";
  return flag;
}

function formatPlayerSub(p, schemaVersion) {
  if (schemaVersion === 1) {
    const flaggedCount = flaggedDeathCount(p);
    return `${p.deaths_total} deaths · ${flaggedCount} flagged deaths (legacy v1)`;
  }
  const eligibleCount =
    typeof p.movement_eligible === "number"
      ? p.movement_eligible
      : (Array.isArray(p.deaths) ? p.deaths : []).filter(isEligibleOpening).length;
  return (
    `${p.deaths_total} deaths · ` +
    `${p.flag_counts?.FAILED_COUNTER_STRAFE || 0} moving / ${eligibleCount} eligible openings`
  );
}

function computeFlagCounts(deaths) {
  const counts = {
    CAUGHT_UTIL_OR_KNIFE: 0,
    MID_AIR_SHOT: 0,
    CROSSFIRED: 0,
    FAILED_COUNTER_STRAFE: 0,
  };
  for (const d of deaths) {
    for (const fl of d.flags || []) {
      if (Object.prototype.hasOwnProperty.call(counts, fl)) {
        counts[fl]++;
      }
    }
  }
  return counts;
}

/**
 * Normalizes a v1/v2/v3 match payload for display. Uses opaque player keys
 * (p01, p02, ...) and never exposes raw SteamID64s in the rendered DOM.
 */
function normalizeMatchForViewer(raw) {
  const schemaVersion = Number(raw?.schema_version) || 3;
  const players = (Array.isArray(raw?.players) ? raw.players : []).map((p, pIdx) => {
    const opaqueKey =
      typeof p.player_key === "string" && /^[a-z]\d{2,}$/i.test(p.player_key)
        ? p.player_key
        : "p" + String(pIdx + 1).padStart(2, "0");

    const deaths = (Array.isArray(p.deaths) ? p.deaths : []).map((d, dIdx) => ({
      stable_idx: dIdx,
      movement_check: schemaVersion >= 2 ? d.movement_check : "legacy",
      adjacent_speed_u: schemaVersion === 3 && Number.isFinite(d.adjacent_speed_u) ? d.adjacent_speed_u : null,
      equipment: isPlainObject(d.equipment) ? d.equipment : null,
      prior_gun_damage: Number.isFinite(d.prior_gun_damage) ? d.prior_gun_damage : null,
      flashed: d.flashed === true,
      defusing: d.defusing === true,
      planting: d.planting === true,
      reload_ms: Number.isFinite(d.reload_ms) ? d.reload_ms : null,
      trade_ms: Number.isFinite(d.trade_ms) ? d.trade_ms : null,
      round: Number(d.round) || 0,
      tick: Number(d.tick) || 0,
      place: d.place == null || d.place === "" ? "Unknown" : String(d.place),
      killer_name: d.killer_name == null || d.killer_name === "" ? "Unknown" : String(d.killer_name),
      killer_weapon: d.killer_weapon == null ? "unknown" : String(d.killer_weapon),
      headshot: Boolean(d.headshot),
      holding: d.holding == null || d.holding === "" ? "Unknown" : String(d.holding),
      after_round_end: Boolean(d.after_round_end),
      non_combat_cause: d.non_combat_cause == null ? null : String(d.non_combat_cause),
      engage_dist_u: Number.isFinite(d.engage_dist_u) ? d.engage_dist_u : null,
      traded: Boolean(d.traded),
      nearest_mate_dist_u: Number.isFinite(d.nearest_mate_dist_u) ? d.nearest_mate_dist_u : null,
      crossfire_enemies: Number.isFinite(d.crossfire_enemies) ? d.crossfire_enemies : 0,
      flags: Array.isArray(d.flags) ? [...new Set(d.flags.map(String))] : [],
      shots: (Array.isArray(d.shots) ? d.shots : []).map((s) => ({
        tick: Number.isFinite(s.tick) ? s.tick : 0,
        ms_before: Number.isFinite(s.ms_before) ? s.ms_before : 0,
        weapon: s.weapon == null ? "unknown" : String(s.weapon),
        speed_u: Number.isFinite(s.speed_u) ? s.speed_u : null,
        threshold_u: Number.isFinite(s.threshold_u) ? s.threshold_u : null,
        posture: ["AIR", "STAND", "CROUCH"].includes(s.posture) ? s.posture : "UNKNOWN",
        hit: isPlainObject(s.hit)
          ? {
              hitgroup: String(s.hit.hitgroup || "generic"),
              dmg_health: Number(s.hit.dmg_health || 0),
              vs_killer: s.hit.vs_killer === false ? false : true,
            }
          : null,
      })),
    }));

    return {
      player_key: opaqueKey,
      name: String(p.name || `Player ${pIdx + 1}`),
      team_num: Number.isFinite(p.team_num) ? p.team_num : null,
      deaths_total: deaths.length,
      movement_eligible: deaths.filter(isEligibleOpening).length,
      flag_counts: computeFlagCounts(deaths),
      deaths,
    };
  });

  return {
    schema_version: schemaVersion,
    map: raw?.map ? String(raw.map) : "unknown",
    tickrate: Number.isFinite(raw?.tickrate) && raw.tickrate > 0 ? raw.tickrate : 64,
    parsed_ms: Number.isFinite(raw?.parsed_ms) ? raw.parsed_ms : null,
    players,
  };
}

function getSwitchTiming(d) {
  const shots = Array.isArray(d?.shots) ? d.shots : [];
  const shot = shots.length ? shots[shots.length - 1] : null;
  const eq = d?.equipment;
  if (
    eq?.switch_status !== "likely" ||
    !shot ||
    !["awp", "ssg08"].includes(shot.weapon) ||
    !Number.isFinite(eq.equipped_ms) ||
    eq.equipped_ms < 0 ||
    -shot.ms_before < eq.equipped_ms ||
    -shot.ms_before > 1000
  ) {
    return null;
  }
  return { weapon: fmtWeapon(shot.weapon), fired: -shot.ms_before, held: eq.equipped_ms };
}

function getReceiptTone(d) {
  if (!d) return "neutral";
  if (hasMechFlag(d)) return "over";
  if (isBorderline(d)) return "borderline";
  if (d.movement_check === "within" || d.equipment?.switch_status === "likely") return "clear";
  return "neutral";
}

function buildHeadlineParts(d, schemaVersion) {
  const plainCases = {
    unverified_motion: "Opening speed unverified.",
    earlier_burst: "Earlier shots only.",
    unknown_motion: "Movement data incomplete.",
    unknown_range: "Distance unavailable.",
    close: "Close-range fight.",
    unsupported: "No movement threshold.",
    airborne: "Airborne on shot one.",
    post_round: "After the round ended.",
    other_target: "Hits on another player.",
    no_shots: "No recent shots.",
    excluded: "Excluded from checks.",
  };

  if (schemaVersion === 1) {
    const names = mechanicalFlags(d).map((k) => FLAG_LABELS[k]?.name || k);
    return { prefix: names.join(" · ") || "Legacy receipt", emText: "", emClass: "" };
  }
  if (d.after_round_end) return { prefix: plainCases.post_round, emText: "", emClass: "" };
  if (d.non_combat_cause) {
    return { prefix: `${String(d.non_combat_cause).replace(/_/g, " ").toLowerCase()} · excluded`, emText: "", emClass: "" };
  }
  if (d.movement_check === "over") return { prefix: "Moving too fast ", emText: "on shot one.", emClass: "" };
  if (d.flags.includes("CAUGHT_UTIL_OR_KNIFE")) {
    return { prefix: `${d.holding} `, emText: "equipped at death.", emClass: "" };
  }
  if (d.equipment?.switch_status === "likely") {
    return { prefix: "Likely ", emText: "sniper quick-switch.", emClass: "clear" };
  }
  if (d.movement_check === "borderline") return { prefix: "Borderline ", emText: "on shot one.", emClass: "caution" };
  if (d.movement_check === "within") {
    return { prefix: "Opening speed ", emText: "within threshold.", emClass: "clear" };
  }
  if (d.planting) return { prefix: "Plant attempt before death.", emText: "", emClass: "" };
  if (d.defusing) return { prefix: "Defusing at death.", emText: "", emClass: "" };
  return { prefix: plainCases[d.movement_check] || "Review this death", emText: "", emClass: "" };
}

function formatShotSpeed(s) {
  return s?.speed_u == null ? "Unavailable" : `${s.speed_u} u/s`;
}

function buildEvidenceText(d, schemaVersion) {
  const first = d.shots[0];
  const check = d.movement_check;
  if (schemaVersion === 1) {
    return "Original flags preserved. The first stored shot may be mid-burst. Reparse with v3 for opening checks.";
  }
  const timing = getSwitchTiming(d);
  if (timing && !hasMechFlag(d)) {
    return `Death came ${timing.fired} ms after the ${timing.weapon} shot, inside the one-second exemption. No knife flag.`;
  }
  if (isEligibleOpening(d) && first && schemaVersion === 3) {
    const limit = first.threshold_u + MOVE_TOLERANCE_U;
    if (check === "over") return `Both readings exceeded the ${limit} u/s review line.`;
    if (check === "within") return `Both readings were at or below the estimated ${first.threshold_u} u/s base.`;
    const readings = `Opening speed was ${formatShotSpeed(first)} and the adjacent tick measured ${d.adjacent_speed_u} u/s. `;
    return (
      readings +
      (Math.max(first.speed_u, d.adjacent_speed_u) > limit
        ? `Only one reading exceeded ${limit} u/s. No movement flag.`
        : `At least one reading fell in the ${MOVE_TOLERANCE_U} u/s buffer. No movement flag.`)
    );
  }
  if (isEligibleOpening(d) && first) {
    const delta = first.speed_u - first.threshold_u - MOVE_TOLERANCE_U;
    if (check === "over") {
      return (
        `Shot one was ${delta} u/s above the review line. ` +
        (first.hit ? `It dealt ${first.hit.dmg_health} damage.` : "No damage was recorded for that shot.")
      );
    }
    if (check === "borderline") return "Above the base threshold but inside the 15 u/s buffer. No movement flag.";
    return "Shot one was at or below the estimated movement threshold.";
  }

  const fallback = {
    post_round: "Post-round deaths stay out of mechanical totals.",
    excluded: "This cause of death is excluded from mechanical totals.",
    close:
      `The killer was ${d.engage_dist_u} units away ` +
      (schemaVersion === 3 ? "at the opening shot." : "at death.") +
      " Movement checks start beyond 350 units.",
    unverified_motion: "No comparable grounded reading for the adjacent tick. Excluded from movement totals.",
    airborne:
      "Airborne openings skip the grounded movement check." +
      (first?.weapon === "ssg08" ? " Jump Scouts are context only." : ""),
    unsupported: "No supported threshold for this weapon or scope state.",
    unknown_motion: "Missing velocity or ground state. Movement was not evaluated.",
    unknown_range: "The distance to the killer is unknown. Movement was not evaluated.",
    earlier_burst: "The last shot was over one second before death. This burst may belong to an earlier fight.",
    other_target: "All recorded hits in this burst were on other players. The intended target is unknown.",
    no_shots: "No gunfire recorded from this player in the 2.5 seconds before death.",
  };
  return fallback[check] || "Movement was not evaluated.";
}

function formatShotOutcome(s) {
  if (!s.hit) return "Miss";
  return (
    `${fmtHitgroup(s.hit.hitgroup)} · ${s.hit.dmg_health}\u00a0dmg` +
    (s.hit.vs_killer === false ? " (other player)" : "")
  );
}

function clampPct(n) {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function initViewerPage() {
  const byId = (id) => document.getElementById(id);
  const matchBar = byId("match-bar");
  const errorBox = byId("error-box");
  const matchContent = byId("match-content");
  const playersEl = byId("players");
  const mobilePicker = byId("mobile-picker");
  const compareBtn = byId("compare");
  const comparisonDialog = byId("comparison");
  const compareTableEl = byId("compare-table");
  const summaryEl = byId("summary");
  const timelineEl = byId("timeline");
  const receiptStatusEl = byId("receipt-status");
  const receiptEl = byId("receipt");
  const listHeaderEl = byId("list-header");
  const entriesEl = byId("entries");
  const sourceEl = byId("source");
  const copyShareBtn = byId("copy-share-btn");
  const downloadJsonBtn = byId("download-json-btn");
  const copyToastEl = byId("copy-toast");

  let activeData = null;
  let rawPayload = null;
  let matchMetaRecord = null;
  let selectedPlayerKey = null;
  let viewMode = "flags";
  let flagFilter = null;
  let current = null;
  let hasRenderedDesk = false;
  let toastTimer = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  const roundLabel = (d) => "R" + String(d.round).padStart(2, "0");
  const flagNames = (d) => mechanicalFlags(d).map((k) => FLAG_LABELS[k]?.name || k);
  const getSortedLobby = () =>
    [...activeData.players].sort((a, b) => flaggedDeathCount(b) - flaggedDeathCount(a) || a.name.localeCompare(b.name));
  const selected = () => activeData.players.find((p) => p.player_key === selectedPlayerKey) || activeData.players[0];
  const visible = (p) => {
    if (!p) return [];
    if (viewMode === "borderline") return p.deaths.filter(isBorderline);
    return p.deaths.filter((d) => viewMode === "all" || (flagFilter ? d.flags.includes(flagFilter) : hasMechFlag(d)));
  };

  function coverageText(p) {
    if (activeData.schema_version === 1) return "Legacy flags";
    return `${p.flag_counts.FAILED_COUNTER_STRAFE} flagged / ${p.deaths.filter(isEligibleOpening).length} eligible openings`;
  }

  function showToast(message, isError) {
    if (!copyToastEl) return;
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    copyToastEl.textContent = message;
    copyToastEl.className = "copy-toast" + (isError ? " is-error" : "");
    copyToastEl.hidden = false;
    toastTimer = setTimeout(() => {
      copyToastEl.hidden = true;
      toastTimer = null;
    }, 2600);
  }

  function fallbackCopy(text) {
    if (typeof document.execCommand !== "function") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.className = "sr-only";
    document.body.appendChild(ta);
    ta.select();
    let copied = false;
    try {
      copied = Boolean(document.execCommand("copy"));
    } catch {
      copied = false;
    }
    document.body.removeChild(ta);
    return copied;
  }

  async function copyTextWithFeedback(btn, text, toastPrefix) {
    if (!btn || !text) return;
    const origLabel = btn.dataset.origLabel || btn.textContent;
    btn.dataset.origLabel = origLabel;

    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        ok = fallbackCopy(text);
      }
    } else {
      ok = fallbackCopy(text);
    }

    if (btn._copyResetTimer) clearTimeout(btn._copyResetTimer);
    btn.classList.remove("copied", "copy-error");

    if (ok) {
      btn.classList.add("copied");
      btn.textContent = "Copied!";
      showToast(`${toastPrefix}: ${text}`, false);
    } else {
      btn.classList.add("copy-error");
      btn.textContent = "Copy failed";
      showToast(`Clipboard unavailable — copy manually: ${text}`, true);
    }

    btn._copyResetTimer = setTimeout(() => {
      if (!btn.isConnected) return;
      btn.classList.remove("copied", "copy-error");
      btn.textContent = origLabel;
    }, 1800);
  }

  function focusSelectedPlayer(playerKey) {
    const sidebarBtn = playersEl.querySelector(`[data-player="${playerKey}"]`);
    if (sidebarBtn && sidebarBtn.getClientRects().length > 0) {
      sidebarBtn.focus({ preventScroll: true });
      return;
    }
    if (mobilePicker && mobilePicker.getClientRects().length > 0) {
      mobilePicker.focus({ preventScroll: true });
      return;
    }
    summaryEl.querySelector("button")?.focus({ preventScroll: true });
  }

  function buildSwitchSequence(d) {
    const timing = getSwitchTiming(d);
    if (!timing) return null;

    const fig = el("div", "figure");
    const head = el("div", "between");
    head.appendChild(el("h3", "", "Weapon switch"));
    head.appendChild(el("span", "fine", "Time before death"));
    fig.appendChild(head);

    const position = clampPct(timing.fired ? (100 * (timing.fired - timing.held)) / timing.fired : 50);
    const list = el("ol", "sequence");
    list.style.setProperty("--switch-position", `${position}%`);

    const events = [
      [timing.fired, `${timing.weapon} fired`],
      [timing.held, "Knife equipped"],
      [0, "Death"],
    ];
    for (const [ms, label] of events) {
      const li = document.createElement("li");
      const timeEl = el("time", "", `${ms} ms`);
      timeEl.setAttribute("datetime", `PT${ms / 1000}S`);
      li.appendChild(timeEl);
      li.appendChild(el("b", "", label));
      list.appendChild(li);
    }
    fig.appendChild(list);
    fig.appendChild(
      el(
        "p",
        "fine",
        "The knife followed the sniper shot directly. The demo shows the sequence, but intent requires replay review."
      )
    );
    return fig;
  }

  function buildChart(d) {
    const shots = d.shots.slice(0, 3);
    if (!shots.length) return null;

    const legacy = activeData.schema_version === 1;
    const base = isEligibleOpening(d) && !legacy ? shots[0].threshold_u : null;
    const limit = base == null ? 0 : base + MOVE_TOLERANCE_U;
    const adj =
      base != null && activeData.schema_version === 3 && Number.isFinite(d.adjacent_speed_u)
        ? d.adjacent_speed_u
        : null;
    const max = Math.max(260, limit * 1.32, (adj || 0) * 1.32, ...shots.map((s) => (s.speed_u || 0) * 1.32));
    const pct = (n) => `${clampPct((n * 100) / max)}%`;

    const fig = el("div", "figure");
    const header = el("div", "between");
    header.appendChild(el("h3", "", "Movement speed at each shot"));

    if (base == null) {
      header.appendChild(el("span", "fine", "Context only"));
    } else {
      const legend = el("div", "legend");
      legend.appendChild(el("span", "legend-base", `Base ${base} u/s`));
      legend.appendChild(el("span", "legend-flag", `Flag above ${limit} u/s${adj != null ? " (both)" : ""}`));
      if (adj != null) {
        legend.appendChild(el("span", "legend-adj", `Prev tick ${adj} u/s`));
      }
      header.appendChild(legend);
    }
    fig.appendChild(header);

    const ariaParts = shots.map(
      (s, i) => `Shot ${i + 1} ${formatShotSpeed(s)}${i === 0 && adj != null ? ` (previous tick ${adj} u/s)` : ""}`
    );
    const plot = el("div", "plot");
    plot.setAttribute("role", "img");
    plot.setAttribute("aria-label", ariaParts.join(", "));

    if (base != null) {
      const band = el("div", "band");
      band.style.bottom = pct(base);
      band.style.height = pct(MOVE_TOLERANCE_U);
      plot.appendChild(band);
    }

    shots.forEach((s, i) => {
      const val = s.speed_u || 0;
      const tone = i === 0 && base != null ? d.movement_check : "neutral";
      const col = el("div", `column ${tone}`);

      const valLabel = document.createElement("b");
      if (s.speed_u == null) {
        valLabel.textContent = "N/A";
      } else {
        valLabel.appendChild(document.createTextNode(String(s.speed_u)));
        valLabel.appendChild(el("small", "", " u/s"));
      }

      let labelBottom = pct(val);
      if (i === 0 && adj != null) {
        if (adj > val) {
          const stem = el("span", "adj-stem");
          stem.setAttribute("aria-hidden", "true");
          stem.style.bottom = pct(val);
          stem.style.height = pct(adj - val);
          col.appendChild(stem);
        }
        const marker = el("span", "adj-marker");
        marker.setAttribute("aria-hidden", "true");
        marker.title = `Previous tick (T−1): ${adj} u/s`;
        marker.style.bottom = adj === 0 ? "1px" : pct(adj);
        col.appendChild(marker);

        const gapPx = ((val - adj) * 158) / max;
        if (gapPx < 8) {
          labelBottom = `calc(${pct(Math.max(val, adj))} + 7px)`;
        }
      }

      valLabel.style.bottom = labelBottom;
      col.appendChild(valLabel);

      const bar = document.createElement("i");
      bar.style.height = pct(val);
      col.appendChild(bar);
      plot.appendChild(col);
    });
    fig.appendChild(plot);

    const outcomes = el("div", "outcomes");
    shots.forEach((s, i) => {
      const cell = document.createElement("div");
      const label = `${legacy ? "Stored " : "Shot "}${i + 1}${i === 0 && base != null ? " · checked" : ""}`;
      cell.appendChild(el("span", "", label));
      cell.appendChild(document.createTextNode(formatShotOutcome(s)));
      outcomes.appendChild(cell);
    });
    fig.appendChild(outcomes);

    const caption = legacy
      ? "Legacy export · up to six stored shots."
      : (shots.length > 1 ? `Shot${shots.length > 2 ? "s 2–3 are" : " 2 is"} context only. ` : "") +
        (d.shots.length > 3 ? `All ${d.shots.length} shots are in Technical details.` : "");
    if (caption) {
      fig.appendChild(el("p", "fine", caption));
    }
    return fig;
  }

  function buildDetails(d) {
    const firstTick = d.shots[0]?.tick || d.tick;
    const gotoTick = Math.max(0, Math.min(d.tick, firstTick) - Math.round(3 * activeData.tickrate));
    const cmd = `demo_gototick ${gotoTick}`;
    const eq = d.equipment;

    const details = el("details", "detail");
    details.appendChild(
      el("summary", "", `Technical details · ${d.shots.length} shot${d.shots.length === 1 ? "" : "s"} · Replay command`)
    );

    const metaP = document.createElement("p");
    const line1Parts = [`Death tick ${d.tick}`, `Equipped ${d.holding}`];
    if (eq?.equipped_ms != null) line1Parts.push(`Last equip event ${eq.equipped_ms} ms earlier`);
    if (eq?.previous_item) line1Parts.push(`Previous item ${fmtWeapon(eq.previous_item)}`);
    line1Parts.push(
      (activeData.schema_version === 3 ? "Range to killer on shot one " : "Distance to killer at death ") +
        (d.engage_dist_u == null ? "unknown" : `${d.engage_dist_u} u`)
    );
    metaP.appendChild(document.createTextNode(line1Parts.join(" · ")));

    if (activeData.schema_version === 3 && d.shots.length) {
      metaP.appendChild(document.createElement("br"));
      metaP.appendChild(
        document.createTextNode(
          `Adjacent speed from horizontal displacement, ticks ${d.shots[0].tick - 1}–${d.shots[0].tick} · ` +
            (d.adjacent_speed_u == null ? "unavailable" : `${d.adjacent_speed_u} u/s`)
        )
      );
    }
    metaP.appendChild(
      document.createTextNode(
        ` · Nearest teammate at death within 180 u elevation ${
          d.nearest_mate_dist_u == null ? "unavailable" : `${d.nearest_mate_dist_u} u`
        }`
      )
    );
    details.appendChild(metaP);

    if (getSwitchTiming(d)) {
      const extraChart = buildChart(d);
      if (extraChart) details.appendChild(extraChart);
    }

    if (d.shots.length) {
      const scroll = el("div", "table-scroll");
      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      for (const h of ["Shot", "Tick", "Time", "Weapon", "Speed", "Stance", "Result"]) {
        headRow.appendChild(el("th", "", h));
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      d.shots.forEach((s, i) => {
        const tr = document.createElement("tr");
        tr.appendChild(el("td", "", i + 1));
        tr.appendChild(el("td", "", s.tick));
        tr.appendChild(el("td", "", `${s.ms_before} ms`));
        tr.appendChild(el("td", "", fmtWeapon(s.weapon)));
        tr.appendChild(el("td", "", formatShotSpeed(s)));
        tr.appendChild(el("td", "", fmtStance(s.posture)));
        tr.appendChild(el("td", "", formatShotOutcome(s)));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      scroll.appendChild(table);
      details.appendChild(scroll);
    }

    const cmdRow = el("p", "between");
    cmdRow.appendChild(el("code", "", cmd));
    const copyBtn = el("button", "tool-btn", "Copy demo command");
    copyBtn.type = "button";
    copyBtn.dataset.copy = cmd;
    cmdRow.appendChild(copyBtn);
    details.appendChild(cmdRow);

    return details;
  }

  function renderLobby() {
    const sorted = getSortedLobby();
    const max = Math.max(1, ...sorted.map(flaggedDeathCount));
    const currentPlayer = selected();

    playersEl.replaceChildren();
    mobilePicker.replaceChildren();

    for (const p of sorted) {
      const n = flaggedDeathCount(p);
      const btn = el("button", "player");
      btn.type = "button";
      btn.dataset.player = p.player_key;
      btn.setAttribute("aria-pressed", String(p === currentPlayer));
      btn.setAttribute("aria-label", `${p.name}, ${n} flagged deaths`);

      const side = el("span", `side${p.team_num === 3 ? " blue" : ""}`, p.team_num === 3 ? "B" : p.team_num === 2 ? "A" : "?");
      const nameEl = el("b", "", p.name);
      nameEl.title = p.name;
      const numEl = el("span", "num", n);
      const bar = document.createElement("i");
      bar.style.setProperty("--fraction", `${clampPct((n * 100) / max)}%`);

      btn.append(side, nameEl, numEl, bar);
      playersEl.appendChild(btn);

      const opt = el("option", "", `${p.name} · ${n} flagged`);
      opt.value = p.player_key;
      mobilePicker.appendChild(opt);
    }
    mobilePicker.value = selectedPlayerKey;

    compareTableEl.replaceChildren();
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const col of ["Player", "Deaths", "Flagged", "Movement", "Borderline", "Item", "Air", "Multiple attackers"]) {
      headRow.appendChild(el("th", "", col));
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const p of sorted) {
      const tr = document.createElement("tr");
      const nameTd = document.createElement("td");
      const nameBtn = el("button", "signal", p.name);
      nameBtn.type = "button";
      nameBtn.dataset.player = p.player_key;
      nameTd.appendChild(nameBtn);
      tr.appendChild(nameTd);

      const moveText =
        p.flag_counts.FAILED_COUNTER_STRAFE +
        (activeData.schema_version === 1 ? " (legacy)" : ` / ${p.deaths.filter(isEligibleOpening).length}`);
      tr.appendChild(el("td", "", p.deaths.length));
      tr.appendChild(el("td", "", flaggedDeathCount(p)));
      tr.appendChild(el("td", "", moveText));
      tr.appendChild(el("td", "", activeData.schema_version === 1 ? "—" : p.deaths.filter(isBorderline).length));
      tr.appendChild(el("td", "", p.flag_counts.CAUGHT_UTIL_OR_KNIFE));
      tr.appendChild(el("td", "", p.flag_counts.MID_AIR_SHOT));
      tr.appendChild(el("td", "", p.flag_counts.CROSSFIRED));
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    compareTableEl.appendChild(table);
  }

  function renderTimeline(p) {
    const rows = p ? p.deaths : [];
    timelineEl.hidden = !rows.length || rows.length > 36;
    timelineEl.replaceChildren();
    if (timelineEl.hidden) return;

    timelineEl.appendChild(el("span", "mini", "Rounds"));
    for (const d of rows) {
      const btn = el(
        "button",
        hasMechFlag(d) ? "marked" : isBorderline(d) ? "caution" : "",
        String(d.round).padStart(2, "0")
      );
      btn.type = "button";
      btn.dataset.roundIndex = String(d.stable_idx);
      btn.setAttribute("aria-pressed", String(d === current));
      const detailLabel = flagNames(d).join(" · ") || (isBorderline(d) ? "Borderline" : "No flag");
      btn.title = `${roundLabel(d)} · ${fmtCallout(d.place)} · ${detailLabel}`;
      btn.setAttribute(
        "aria-label",
        `Round ${d.round}${hasMechFlag(d) ? ", flagged" : isBorderline(d) ? ", borderline" : ""}`
      );
      timelineEl.appendChild(btn);
    }
  }

  function renderDesk(focusSelector) {
    const p = selected();
    if (!p) return;

    const list = visible(p);
    if (!list.includes(current)) current = list[0] || null;
    const d = current;
    const borderlineCount = p.deaths.filter(isBorderline).length;

    renderTimeline(p);

    // Summary header + view switches
    summaryEl.replaceChildren();
    const identity = el("div", "identity");
    identity.appendChild(el("b", "", p.name));
    identity.appendChild(el("span", "", `Movement · ${coverageText(p)}`));
    summaryEl.appendChild(identity);

    const switches = el("div", "switches");
    const addSwitch = (mode, label) => {
      const btn = el("button", "", label);
      btn.type = "button";
      btn.dataset.mode = mode;
      btn.setAttribute("aria-pressed", String(viewMode === mode));
      switches.appendChild(btn);
    };
    addSwitch("flags", `Flagged (${flaggedDeathCount(p)})`);
    if (borderlineCount) addSwitch("borderline", `Borderline (${borderlineCount})`);
    addSwitch("all", `All deaths (${p.deaths.length})`);
    summaryEl.appendChild(switches);

    // Selected death receipt
    receiptEl.replaceChildren();
    if (!d) {
      receiptEl.appendChild(
        el("p", "", p.deaths.length ? "No flagged deaths. Select All deaths to review this player." : "No deaths recorded.")
      );
    } else {
      const lead = el("div", "lead");
      const weaponOrHeld = d.shots.length ? fmtWeapon(d.shots[0].weapon) : d.holding;
      lead.appendChild(
        el("div", `eyebrow ${getReceiptTone(d)}`, `${roundLabel(d)} \u00a0/\u00a0 ${fmtCallout(d.place)} \u00a0/\u00a0 ${weaponOrHeld}`)
      );

      const h2 = document.createElement("h2");
      const parts = buildHeadlineParts(d, activeData.schema_version);
      if (parts.prefix) h2.appendChild(document.createTextNode(parts.prefix));
      if (parts.emText) h2.appendChild(el("em", parts.emClass, parts.emText));
      lead.appendChild(h2);

      const meta = el("div", "meta");
      meta.appendChild(el("b", "", p.name));
      meta.appendChild(document.createTextNode(" killed by "));
      meta.appendChild(el("b", "", d.killer_name));
      meta.appendChild(
        document.createTextNode(` · ${fmtWeapon(d.killer_weapon)}${d.headshot ? " · Headshot" : ""}`)
      );
      lead.appendChild(meta);

      lead.appendChild(el("p", "", buildEvidenceText(d, activeData.schema_version)));

      if (activeData.schema_version === 3 && d.shots.length) {
        const ver = el("div", "verification");
        const addStat = (label, value) => {
          const sp = el("span", "", label);
          sp.appendChild(el("b", "", value));
          ver.appendChild(sp);
        };
        addStat("Opening speed", formatShotSpeed(d.shots[0]));
        addStat("Adjacent tick", d.adjacent_speed_u == null ? "Unavailable" : `${d.adjacent_speed_u} u/s`);
        addStat("Opening range", d.engage_dist_u == null ? "Unavailable" : `${d.engage_dist_u} u`);
        lead.appendChild(ver);
      }

      const ctxItems = [];
      const eq = d.equipment;
      const hasSwitchFig = Boolean(getSwitchTiming(d));
      if (d.after_round_end) ctxItems.push("Post-round");
      if (d.flags.includes("CROSSFIRED")) ctxItems.push("Multiple attackers");
      if (d.traded) ctxItems.push(`Traded${d.trade_ms != null ? ` in ${d.trade_ms} ms` : ""}`);
      if (d.prior_gun_damage) ctxItems.push(`${d.prior_gun_damage} gun damage taken in prior second`);
      if (d.flashed) ctxItems.push("Flash effect recorded");
      if (d.defusing) ctxItems.push("Defusing");
      if (d.planting) ctxItems.push("Recent plant attempt");
      if (d.reload_ms != null) ctxItems.push(`Reload event ${d.reload_ms} ms earlier`);
      if (eq?.switch_status && !hasSwitchFig) {
        ctxItems.push(eq.switch_status === "likely" ? "Sniper → knife · exempt" : "Switch unverified · exempt");
      }
      if (d.flags.includes("CAUGHT_UTIL_OR_KNIFE") || (eq?.switch_status && !hasSwitchFig)) {
        ctxItems.push(`${d.holding}${eq?.equipped_ms != null ? ` held for ${eq.equipped_ms} ms` : " equipped"}`);
      }
      if (d.flags.includes("MID_AIR_SHOT")) ctxItems.push("Airborne opening");

      if (ctxItems.length) {
        const ctxDiv = el("div", "context");
        for (const item of ctxItems) ctxDiv.appendChild(el("span", "", item));
        lead.appendChild(ctxDiv);
      }

      receiptEl.appendChild(lead);

      const primaryVisual = buildSwitchSequence(d) || buildChart(d);
      if (primaryVisual) receiptEl.appendChild(primaryVisual);
      receiptEl.appendChild(buildDetails(d));
    }

    if (receiptStatusEl) {
      if (hasRenderedDesk) {
        if (!d) {
          receiptStatusEl.textContent = `${p.name}: ${p.deaths.length ? "no deaths in this view." : "no deaths recorded."}`;
        } else {
          const hp = buildHeadlineParts(d, activeData.schema_version);
          receiptStatusEl.textContent = `${p.name}, ${roundLabel(d)} ${fmtCallout(d.place)}: ${hp.prefix}${hp.emText}`;
        }
      }
      hasRenderedDesk = true;
    }

    // List header + flag filter select
    listHeaderEl.replaceChildren();
    const scopeName = viewMode === "borderline" ? "Borderline" : viewMode === "all" ? "All deaths" : "Flagged";
    listHeaderEl.appendChild(el("b", "", `${scopeName} · ${list.length}`));

    const availableFlags = MECHANICAL_FLAGS.filter((f) => p.flag_counts[f]);
    if (viewMode === "flags" && availableFlags.length) {
      const sel = document.createElement("select");
      sel.id = "filter";
      sel.setAttribute("aria-label", "Filter flagged deaths");
      const allOpt = el("option", "", "All flags");
      allOpt.value = "";
      sel.appendChild(allOpt);
      for (const f of availableFlags) {
        const opt = el("option", "", `${FLAG_LABELS[f].name} (${p.flag_counts[f]})`);
        opt.value = f;
        if (flagFilter === f) opt.selected = true;
        sel.appendChild(opt);
      }
      listHeaderEl.appendChild(sel);
    }

    // Round entries list
    const scopeLabel = viewMode === "borderline" ? "Borderline deaths" : viewMode === "all" ? "All deaths" : "Flagged deaths";
    entriesEl.setAttribute("aria-label", scopeLabel);
    entriesEl.replaceChildren();

    for (const row of list) {
      const label =
        (getSwitchTiming(row) && !hasMechFlag(row) ? "Quick-switch exemption" : "") ||
        [...flagNames(row), ...(isBorderline(row) ? ["Borderline"] : [])].join(" · ") ||
        (row.movement_check === "unverified_motion" ? "Unverified" : "") ||
        (row.after_round_end
          ? "Post-round"
          : row.non_combat_cause
            ? "Excluded"
            : row.traded
              ? "Traded"
              : row.flags.includes("CROSSFIRED")
                ? "Multiple attackers"
                : "No flag");

      const btn = el("button", "entry");
      btn.type = "button";
      btn.dataset.index = String(row.stable_idx);
      btn.setAttribute("aria-pressed", String(row === d));

      btn.appendChild(el("span", "round", roundLabel(row)));
      btn.appendChild(el("b", "location", fmtCallout(row.place)));
      btn.appendChild(el("span", "killer", `${row.killer_name} · ${fmtWeapon(row.killer_weapon)}`));
      btn.appendChild(
        el("span", `tag${hasMechFlag(row) ? " signal" : isBorderline(row) ? " caution" : ""}`, label)
      );
      entriesEl.appendChild(btn);
    }

    if (focusSelector) {
      document.querySelector(focusSelector)?.focus({ preventScroll: true });
    }
  }

  function selectPlayer(key) {
    selectedPlayerKey = key;
    const p = selected();
    viewMode = p && flaggedDeathCount(p) ? "flags" : "all";
    flagFilter = null;
    current = null;
    renderLobby();
    renderDesk();
  }

  function downloadMatchJson() {
    if (!rawPayload) return;
    const safeMap = String(activeData?.map || "match").replace(/[^a-z0-9_-]/gi, "_");
    const shortId = String(matchMetaRecord?.id || "receipts").slice(0, 8);
    const filename = `${safeMap}-${shortId}.receipts.json`;
    const blob = new Blob([JSON.stringify(rawPayload, null, 2)], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Downloaded ${filename}`, false);
  }

  if (copyShareBtn) {
    copyShareBtn.addEventListener("click", () => {
      copyTextWithFeedback(copyShareBtn, window.location.href, "Share link copied");
    });
  }

  if (downloadJsonBtn) {
    downloadJsonBtn.addEventListener("click", downloadMatchJson);
  }

  if (compareBtn && comparisonDialog) {
    compareBtn.addEventListener("click", () => comparisonDialog.showModal());
  }

  if (mobilePicker) {
    mobilePicker.addEventListener("change", (e) => selectPlayer(e.target.value));
  }

  const deskEl = byId("desk");
  if (deskEl) {
    deskEl.addEventListener("change", (e) => {
      if (e.target.id !== "filter") return;
      flagFilter = e.target.value || null;
      renderDesk("#filter");
    });
  }

  document.addEventListener("click", (e) => {
    const button = e.target.closest("button");
    if (!button || !activeData) return;
    const { player, mode, index, copy } = button.dataset;
    if (player) {
      if (comparisonDialog?.open) comparisonDialog.close();
      selectPlayer(player);
      focusSelectedPlayer(player);
    } else if (button.dataset.roundIndex !== undefined) {
      const p = selected();
      current = p.deaths[Number(button.dataset.roundIndex)] || null;
      if (current && !visible(p).includes(current)) {
        viewMode = "all";
        flagFilter = null;
      }
      renderDesk(`[data-round-index="${current?.stable_idx ?? 0}"]`);
    } else if (mode) {
      viewMode = mode;
      flagFilter = null;
      renderDesk(`[data-mode="${mode}"]`);
    } else if (index !== undefined) {
      current = selected().deaths[Number(index)] || null;
      renderDesk(`[data-index="${index}"]`);
      if (summaryEl.getBoundingClientRect().top < 0) {
        summaryEl.scrollIntoView({ block: "start" });
      }
    } else if (copy) {
      copyTextWithFeedback(button, copy, "Copied to clipboard");
    }
  });

  async function init() {
    const id = window.location.pathname.replace(/^\/m\//, "");
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.payload) {
        errorBox.textContent = data.error || "Match not found or expired.";
        errorBox.hidden = false;
        matchBar.textContent = "Match unavailable";
        return;
      }

      matchMetaRecord = data;
      rawPayload = data.payload;
      activeData = normalizeMatchForViewer(data.payload);

      const allDeaths = activeData.players.flatMap((p) => p.deaths);
      const maxRound = Math.max(0, ...allDeaths.map((d) => d.round));
      const expiresText = data.expiresAt ? `Expires ${new Date(data.expiresAt).toLocaleDateString()}` : "30-day TTL";

      matchBar.replaceChildren();
      matchBar.appendChild(el("b", "", fmtMapName(activeData.map)));
      matchBar.appendChild(
        document.createTextNode(
          ` · ${maxRound} rounds · ${allDeaths.length} deaths · ${activeData.tickrate}Hz · ${expiresText}`
        )
      );

      document.title = `${fmtMapName(activeData.map)} — CS2 Death Receipts`;
      if (sourceEl) {
        sourceEl.textContent = `Shared match · Schema v${activeData.schema_version} · ${expiresText}`;
      }
      if (downloadJsonBtn) downloadJsonBtn.disabled = false;

      matchContent.hidden = false;
      const sorted = getSortedLobby();
      if (sorted.length > 0) {
        selectPlayer(sorted[0].player_key);
      }
    } catch (err) {
      errorBox.textContent = `Failed to load match: ${err.message}`;
      errorBox.hidden = false;
      matchBar.textContent = "Failed to load";
    }
  }

  init();
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hasMechFlag,
    fmtItem,
    fmtMapName,
    fmtWeapon,
    fmtCallout,
    fmtStance,
    fmtHitgroup,
    formatFlagLabel,
    formatPlayerSub,
    normalizeMatchForViewer,
    getSwitchTiming,
    getReceiptTone,
    buildHeadlineParts,
    buildEvidenceText,
  };
}

if (typeof document !== "undefined" && document.getElementById("players")) {
  initViewerPage();
}
