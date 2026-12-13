# CS2 Death Receipts

Lightweight Counter-Strike 2 demo parser and interactive death-receipt concept UI. Instead of black-box ratings or subjective coaching labels, every death generates a plain-English mechanical receipt of your final shot burst, velocity vs. accuracy cutoff, stance, held item, and a one-click `demo_gototick` command.

- **Interactive Static Concept Demo:** [jonnyhwang.com/receipts](https://jonnyhwang.com/receipts) *(or open `mockup.html` directly via `file://`)*
- **Sample Output:** Real 29-round FACEIT `de_anubis` match (10 players, 206 deaths)

---

## Why It's Lightweight Enough to Integrate Into Existing Match Pipelines

| Metric (29-round OT FACEIT demo) | Result |
|---|---|
| **Decompress (`.dem.zst`, native `node:zlib`)** | `~1.1–1.2s` |
| **Parse (`@laihoe/demoparser2`, all 10 players)** | `~2.6–2.7s` |
| **Exported 10-player JSON (raw)** | `125.2 KB` |
| **Exported 10-player JSON (gzip)** | **`12.4 KB`** |
| **Exported 10-player JSON (zstd)** | `14.5 KB` |

Parsing all 10 players in one pass extracts only `player_death`, `weapon_fire`, `player_hurt`, `round_start`/`round_end`, and `parseTicks` strictly on unique death ticks—no full-match tick iteration.

---

## Objective Flags vs. Fight Context

### Mechanical Mistakes (3 objective flags)
- **Shot While Moving (`FAILED_COUNTER_STRAFE`):** Engagement distance `> 350u`, grounded shot (`!is_airborne`) in the first 3 shots of the stored final burst with `speed_u > threshold_u + 15` (rifles, Deagle, AWP, Scout only; SMGs/shotguns/other pistols excluded).
- **Caught With Util / Knife (`CAUGHT_UTIL_OR_KNIFE`):** Holding a grenade, C4, or knife on death—excluding AWP/Scout quick-switches to knife within 1.0s of firing.
- **Shot Mid-Air (`MID_AIR_SHOT`):** Fired a shot while airborne (`is_airborne === true`) within the final 3 shots of the burst.

### Fight Context (separated — never counted as mistakes)
- **Crossfired (`CROSSFIRED`):** `>= 2` distinct enemy shooters dealt gun damage within 1.0s before death.
- **Traded:** Teammate killed the attacker within 4.0s (`256` ticks).
- **Post-Round (`after_round_end`):** Death occurred strictly after `round_end` and before the next `round_start`.
- **Non-Combat (`non_combat_cause`):** Bomb explosion, self/world damage, or teamkill preserved for 1:1 scoreboard parity without false flags.

---

## Run Locally

```bash
npm install
node cli.js path/to/match.dem.zst            # lists all 10 players + exports ./out/<name>.receipts.json
node cli.js path/to/match.dem.zst <nickname> # also prints per-death receipts & demo_gototick ticks
```

Works with both raw `.dem` and FACEIT `.dem.zst` archives (auto-decompresses to `os.tmpdir()` using native Node `zlib.createZstdDecompress` with `fzstd` fallback, and deletes the temp file in a `finally` block).
