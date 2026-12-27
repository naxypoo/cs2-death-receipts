"use strict";

const MECH_FLAGS = new Set(["FAILED_COUNTER_STRAFE", "CAUGHT_UTIL_OR_KNIFE", "MID_AIR_SHOT"]);
const KNIFE_RE = /knife|bayonet|karambit|daggers|talon|stiletto|ursus|navaja|bowie|falchion|kukri/i;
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

function hasMechFlag(d) {
  return Array.isArray(d?.flags) && d.flags.some((f) => MECH_FLAGS.has(f));
}

function fmtItem(raw) {
  const key = String(raw || "unknown").replace(/^weapon_/, "").toLowerCase();
  if (ITEM_LABELS[key]) return ITEM_LABELS[key];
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
  const idPrefix = p.steamid ? `SteamID64 ${p.steamid} · ` : "";
  if (schemaVersion === 1) {
    const flaggedCount = (Array.isArray(p.deaths) ? p.deaths : []).filter(hasMechFlag).length;
    return `${idPrefix}${p.deaths_total} deaths · ${flaggedCount} flagged deaths (legacy v1)`;
  }
  return (
    `${idPrefix}${p.deaths_total} deaths · ` +
    `${p.flag_counts?.FAILED_COUNTER_STRAFE || 0} moving / ${p.movement_eligible || 0} eligible openings`
  );
}

function initViewerPage() {
  const matchMeta = document.getElementById("match-meta");
  const errorBox = document.getElementById("error-box");
  const matchContent = document.getElementById("match-content");
  const matchTitle = document.getElementById("match-title");
  const matchSub = document.getElementById("match-sub");
  const lobbyBody = document.getElementById("lobby-body");
  const playerHeading = document.getElementById("player-heading");
  const playerSub = document.getElementById("player-sub");
  const filterBar = document.getElementById("filter-bar");
  const receiptsList = document.getElementById("receipts-list");

  let matchData = null;
  let selectedIdx = 0;
  let filterMode = "flagged";

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function renderLobby() {
    lobbyBody.replaceChildren();
    matchData.players.forEach((p, idx) => {
      const tr = document.createElement("tr");
      if (idx === selectedIdx) tr.className = "is-selected";

      const tdName = document.createElement("td");
      const btn = el("button", "player-btn", p.name);
      btn.type = "button";
      btn.addEventListener("click", () => {
        selectedIdx = idx;
        renderLobby();
        renderReceipts();
      });
      tdName.appendChild(btn);

      tr.appendChild(tdName);
      tr.appendChild(el("td", "mono muted", p.steamid || "—"));
      tr.appendChild(el("td", "mono", p.deaths_total));
      tr.appendChild(el("td", "mono", p.flag_counts?.FAILED_COUNTER_STRAFE || 0));
      tr.appendChild(el("td", "mono", matchData.schema_version === 1 ? "—" : p.movement_borderline || 0));
      tr.appendChild(el("td", "mono", p.flag_counts?.CAUGHT_UTIL_OR_KNIFE || 0));
      tr.appendChild(el("td", "mono", p.flag_counts?.MID_AIR_SHOT || 0));
      lobbyBody.appendChild(tr);
    });
  }

  function renderReceipts() {
    const p = matchData.players[selectedIdx];
    if (!p) return;

    playerHeading.textContent = p.name;
    playerSub.textContent = formatPlayerSub(p, matchData.schema_version);

    for (const btn of filterBar.querySelectorAll("button")) {
      btn.classList.toggle("btn-primary", btn.dataset.filter === filterMode);
    }

    const filtered = p.deaths.filter((d) => {
      if (filterMode === "all") return true;
      if (filterMode === "borderline") return d.movement_check === "borderline";
      return hasMechFlag(d);
    });

    receiptsList.replaceChildren();
    if (filtered.length === 0) {
      receiptsList.appendChild(el("p", "muted", "No deaths match this filter."));
      return;
    }

    for (const d of filtered) {
      const card = el("article", "receipt-item");
      const head = el("div", "receipt-head");
      const title = el(
        "strong",
        "",
        `R${String(d.round).padStart(2, "0")} · ${d.place} · Killed by ${d.killer_name} (${d.killer_weapon}${d.headshot ? " HS" : ""})`
      );

      const gotoCmd = `demo_gototick ${Math.max(0, d.tick - 192)}`;
      const copyBtn = el("button", "btn mono", gotoCmd);
      copyBtn.type = "button";
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(gotoCmd);
          copyBtn.textContent = "Copied!";
          setTimeout(() => {
            copyBtn.textContent = gotoCmd;
          }, 1400);
        } catch {
          copyBtn.textContent = "Copy failed";
        }
      });

      head.appendChild(title);
      head.appendChild(copyBtn);
      card.appendChild(head);

      const pills = el("div", "");
      const checkTone =
        d.movement_check === "over"
          ? "pill-over"
          : d.movement_check === "borderline"
            ? "pill-borderline"
            : d.movement_check === "within"
              ? "pill-within"
              : "pill-neutral";
      pills.appendChild(el("span", `pill ${checkTone}`, `opening: ${d.movement_check || "legacy"}`));
      if (d.holding && d.holding !== "unknown") {
        pills.appendChild(el("span", "pill pill-neutral", `holding: ${fmtItem(d.holding)}`));
      }
      if (d.engage_dist_u != null) pills.appendChild(el("span", "pill pill-neutral", `range: ${d.engage_dist_u}u`));
      if (d.adjacent_speed_u != null) pills.appendChild(el("span", "pill pill-neutral", `adj speed: ${d.adjacent_speed_u} u/s`));
      if (d.traded) pills.appendChild(el("span", "pill pill-within", `traded (${d.trade_ms ?? "?"}ms)`));
      if (d.flashed === true) pills.appendChild(el("span", "pill pill-neutral", "flashed"));
      if (d.planting === true) pills.appendChild(el("span", "pill pill-neutral", "planting"));
      if (d.defusing === true) pills.appendChild(el("span", "pill pill-neutral", "defusing"));
      if (d.reload_ms != null) pills.appendChild(el("span", "pill pill-neutral", `reloaded ${d.reload_ms}ms ago`));
      if (d.after_round_end) pills.appendChild(el("span", "pill pill-neutral", "post-round"));
      if (d.non_combat_cause) pills.appendChild(el("span", "pill pill-neutral", `non-combat: ${d.non_combat_cause}`));
      for (const flag of d.flags || []) {
        pills.appendChild(el("span", `pill ${MECH_FLAGS.has(flag) ? "pill-over" : "pill-neutral"}`, formatFlagLabel(flag, d)));
      }
      card.appendChild(pills);

      if (d.equipment && (d.equipment.equipped_ms != null || d.equipment.switch_status)) {
        const eqParts = [];
        if (d.equipment.equipped_ms != null) {
          eqParts.push(`Held ${fmtItem(d.holding)} for ${d.equipment.equipped_ms}ms before death`);
        }
        if (d.equipment.previous_item) {
          eqParts.push(`switched from ${fmtItem(d.equipment.previous_item)}`);
        }
        if (d.equipment.switch_status === "likely") {
          eqParts.push("exempted sniper quick-switch");
        }
        if (eqParts.length) {
          card.appendChild(el("p", "muted mono mt-sm m-0", `Equipment: ${eqParts.join(" · ")}`));
        }
      }

      if (d.shots && d.shots.length > 0) {
        const s0 = d.shots[0];
        const summary = el(
          "p",
          "muted mono mt-sm m-0",
          `Opening shot: ${s0.weapon} · speed ${s0.speed_u ?? "n/a"} u/s (cutoff ${s0.threshold_u ?? "n/a"} u/s) · ${s0.posture} · ${d.shots.length} shot(s) in burst`
        );
        card.appendChild(summary);
      }

      receiptsList.appendChild(card);
    }
  }

  filterBar.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-filter]");
    if (!btn) return;
    filterMode = btn.dataset.filter;
    renderReceipts();
  });

  async function init() {
    const id = window.location.pathname.replace(/^\/m\//, "");
    try {
      const res = await fetch(`/api/matches/${encodeURIComponent(id)}`);
      const data = await res.json();
      if (!res.ok) {
        errorBox.textContent = data.error || "Match not found or expired.";
        errorBox.classList.remove("hidden");
        matchMeta.textContent = "Not found";
        return;
      }

      matchData = data.payload;
      matchMeta.textContent = `Schema v${matchData.schema_version} · Expires ${new Date(data.expiresAt).toLocaleDateString()}`;
      matchTitle.textContent = `${matchData.map} — Death Receipts`;
      const totalDeaths = matchData.players.reduce((s, p) => s + p.deaths_total, 0);
      matchSub.textContent = `${matchData.players.length} players · ${totalDeaths} deaths · Tickrate ${matchData.tickrate}Hz`;
      matchContent.classList.remove("hidden");

      renderLobby();
      renderReceipts();
    } catch (err) {
      errorBox.textContent = `Failed to load match: ${err.message}`;
      errorBox.classList.remove("hidden");
    }
  }

  init();
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { hasMechFlag, fmtItem, formatFlagLabel, formatPlayerSub };
}

if (typeof document !== "undefined" && document.getElementById("lobby-body")) {
  initViewerPage();
}
