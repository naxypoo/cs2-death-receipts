# CS2 Death Receipts

Lightweight Counter-Strike 2 demo parser and interactive death-receipt concept UI. Instead of black-box ratings or subjective coaching labels, every death generates a plain-English mechanical receipt of your final shot burst, velocity vs. accuracy cutoff, stance, held item, and a one-click `demo_gototick` command.

- **Interactive Static Concept Demo:** [jonnyhwang.com/receipts](https://jonnyhwang.com/receipts) *(or open `mockup.html` directly via `file://`)*
- **Sample Output:** Real 29-round FACEIT `de_anubis` match (10 players, 206 deaths)

---

## Reading version 3 receipts

Open `mockup.html` locally to explore the original Anubis match. The featured links open a confirmed movement flag (`#r09`), a borderline opening (`#borderline`) and an exempt AWP-to-knife switch (`#quick-switch`). Select **Load receipts.json** to inspect your own match. The bundled match uses the same rules as the CLI. Only the checked opening uses verdict colors. Later shots use blue-gray bars for context. The viewer preserves version 1 flags as legacy results because truncated bursts cannot reliably be recovered from those files. Version 2 retains its single-speed checks and distance at death. Reparse the original demo for paired readings and opening range.

- The last gunshot must be within 160 ticks of death. Trace the complete same-weapon burst back through gaps up to 16 ticks in the same round. Use only the opening for movement. Later shots provide evidence without grading spray accuracy, recoil control or patterns.
- Skip bursts ending more than 64 ticks earlier or hitting only other players. Misses do not identify the intended target. Range uses 3D distance to the eventual killer at the opening tick, even if the shot was aimed elsewhere. Missing opening range stays unavailable. Hits use the first matching weapon damage event on the same or following tick, so multi-target hits can be incomplete.
- Movement needs known grounded speed, a supported weapon and distance over 350 units. The existing weapon estimates and +15 u/s margin are review heuristics. Version 3 records `adjacent_speed_u` from horizontal displacement over ticks T−1 to T, where T is the opening tick. At 64 ticks/s both samples must be alive and grounded. This checks timing sensitivity without reconstructing subtick speed. Both the event and adjacent speed must exceed the buffered threshold to trigger `FAILED_COUNTER_STRAFE`. Both at or below base qualify as within. All other measured pairs are borderline. A missing comparison is unverified. The movement denominator includes within, borderline and over. This is a death-only sample.
- Airborne openings have a separate flag, with Scout openings left as context. Utility, C4 and knife flags exempt detected objective use and direct AWP/Scout-to-knife switches with a shot in the last second. Incomplete sniper switch histories are unverified and left out of item flags.
- Two enemies dealing gun damage within one second means multiple attackers (historical JSON key `CROSSFIRED`). A trade must occur within four seconds in the same round. Prior gun damage excludes the death tick. Reload and plant events are timing clues, not proof of uninterrupted actions.
- Fire, self/world, bomb explosions, team kills and post-round deaths stay in totals without mechanical flags. Timing assumes 64 ticks per second. Run `npm test` for synthetic boundaries.

## Run Locally

```bash
npm ci
node cli.js path/to/match.dem.zst            # lists all 10 players + exports ./out/<name>.receipts.json
node cli.js path/to/match.dem.zst <nickname> # also prints per-death receipts & demo_gototick ticks
```

Works with both raw `.dem` and FACEIT `.dem.zst` archives (auto-decompresses to `os.tmpdir()` using native Node `zlib.createZstdDecompress` with `fzstd` fallback, and deletes the temp file in a `finally` block).
