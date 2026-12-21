# VGC Coach (Pokémon Champions, Reg M-D)

Local tool, in English, inspired by wispcoach.com: weighted meta of tournament teams, team testing against the meta,
simulated ranking of the best teams, and an "Evolve" search that changes Pokémon, items, moves, natures and stat points
when it raises the win rate.

Run `start.cmd` (or `node engine/server.js` with `NODE_OPTIONS=--use-system-ca`), then open http://127.0.0.1:8777/.

## Pieces

| Path | Role |
|---|---|
| `config.json` | Regulation window, sources thresholds (100 players online, top 32), weighting (14-day half-life, 60-day max age) |
| `scripts/collect.py` | Finds Reg M-D events (pokedata.ovh / RK9, Victory Road circuit, Limitless = the events LabMaus lists) and the VGCPastes sheet; caches finished events in `data/raw/` |
| `scripts/build_meta.py` | Weights, merges and prunes teams -> `data/meta.json` (teams, Pokémon stats, common sets, trends) |
| `engine/bot.js` | Doubles AI: heuristics (bring 4, damage estimates, KOs, speed, Protect, Fake Out, Tailwind/Trick Room, redirection...) plus a one-turn lookahead against the foe's likely choices |
| `engine/sim.js`, `engine/pool.js` | Games in the Pokémon Showdown engine (`vendor/pokemon-showdown`), on all CPU cores |
| `engine/analysis.js` | Test vs meta, round-robin ranking, Evolve, type chart and speed tiers |
| `engine/speed.js` | **Speed tiers** tab: every Pokémon legal in the format (validator; Megas whose stone is legal on their own row), Level 50 speeds: Max (+Spe, 32 points), Neutral (32 points), Min (−Spe, 0 points), Scarf (Max ×1.5), plus meta usage and its most common spread. Champions stat = base + points + 20, nature ×1.1/×0.9, rounded down |
| `engine/matchup.js`, `engine/spreads.js` | **Matchup** tab: every lead pair of A vs every lead pair of B (AI picks the back two) + free games; lead matrix, optimal lead mix (zero-sum game), top / worst leads, back lines, per-Pokémon value (ridge regression on who was brought), KOs, damage, speed, written keys. Open team sheets get the most used tournament spread for the same nature + item (else a standard spread) |
| `engine/importer.js` | Showdown paste, vrpastes.com or pokepast.es link -> paste |
| `engine/server.js`, `web/index.html` | Local web app; the **Update meta** button re-runs collect + build_meta |

## Keeping the meta current

Press **Update meta** whenever you want (e.g. after a weekend of tournaments). New events are picked up automatically,
old results fade (half their weight every 14 days) but never leave the pool because of age, and Pokémon success is
recency-weighted. Teams are only removed on a format change. When Reg M-D ends: in `config.json` set the new `format`, the new
`regulation` (name, start, end) and `previous: "M-D"`. The top 60 M-D teams (from `data/archive/meta_M-D.json`) then form a
temporary pool whose weight shrinks as the new regulation's first 3 events arrive, then they leave (`carry_over`).

Command line: `python scripts/collect.py && python scripts/build_meta.py`.

## How the AI plays

1. Every action of each active Pokémon gets a value from heuristics (damage as a share of the target's HP, KO bonus, Protect, speed control...), and pairs of actions are scored together.
2. **Lookahead** (since 2026-12-14): the AI scores the foe's options the same way and keeps its 8 likeliest pairs of actions. Then it plays out the turn in its head for its own 30 best pairs against each of them: priority and speed order (Trick Room aware), Protect, Fake Out flinches, Follow Me / Rage Powder, switches, a foe KO'd before it moves, and a move going to the other foe when its target is already down. It picks from the expected results.
3. Measured on meta team pairs (same teams swapped, same luck): the lookahead AI wins 72.5% against the AI it replaced (600 pairs), and 68% against an AI with other settings that it models less well. It predicts the real matches about as well (52.8% vs 52.3%, inside the noise).
4. **Rules it knows** (version 3, 2026-12-15): Focus Sash / Sturdy (no one-hit KO from full HP), No Guard, Fairy Aura, Lightning Rod / Storm Drain pulling Electric / Water moves, Good as Gold / Magic Bounce and Prankster-into-Dark blocking status moves, Blizzard / Thunder / Hurricane accuracy in weather, Sucker Punch failing when the target does not attack, Aurora Veil as soon as a Snow Warning Mega evolves, a Mega moving at its new Speed on the turn it evolves, no second Protect in a row. With two Mega Stone holders on the field, only the one that gains most is offered the Mega. Replacements after a KO weigh the HP left and whether the Pokémon will act before dropping. Together: 53.0% against version 2 (6,000 pairs, z 8.8); real matches unchanged within the noise (52.2% / log-loss 0.6914 vs 52.9% / 0.6907) until the weights are retrained.
5. **Bring 4 and leads were measured, not changed**: for 200 matchups, all 15 groups of 4 (and then the 6 lead pairs) were played 40 times each. The choice matters a lot (best and worst group 75 points apart), the current choice beats a random group (54% vs 41%) and a random lead pair (53% vs 50%), and no scoring of the group as a whole, nor any refit of simple criteria, did better on matchups it had not seen. Bringing both Mega Stone holders is slightly worse on average, so the AI keeps bringing one. Doing better would take playing out games at team preview, ~40x slower per game.
6. **Deep AI** (2026-12-16, Matchup option on the PC): `preview_sims` = team preview by simulation (best fours of the rule, two lead pairs each, 60 quick games with successive halving, cached per pair of teams), `search_turns` = on turns 1-2 its 4 best pairs of actions are played out in copies of the battle against the foe's 3 likeliest answers (fresh random numbers, 3 turns, then HP / Pokémon left). Duels on meta pairs: preview 69.2% vs the normal AI (600 pairs; 30 games 66.6%, 120 vs 60 games 52.5%), search 55.6% vs normal, preview + search 55.1% vs preview alone. Real matches: no better (accuracy 50.4% vs 53.3% on 1500, 51.3% / 50.0% / 53.0% on 600 for both / preview / normal), so the normal AI stays the default. Cost: ~40x per game. Where it runs: PC server (Matchup → AI "Deep, on this computer", ~6 min at Quick), the web app on a computer with 8+ cores (same option, in the browser; any computer, since Brave hides the real core count), or any device with "Deep, on GitHub": the app copies a one-line request (base64url of JSON `{id, a, b, games}`) to paste into *Run workflow* of `.github/workflows/deep-matchup.yml` (or starts it itself with a fine-grained GitHub key, Actions read/write on this repo only, kept in the browser). `scripts/deep_matchup.js` runs it on the 4-core runner (~20 min at Quick) and the workflow commits `deep/<id>.json` to the `deep-results` branch (30 newest kept, not main: no redeploy), which the app polls through the GitHub API. Note: the repo is public, so these teams and results can be read by anyone.
7. Switches in `DEFAULTS`: `lookahead` (0 = old AI), `look_mine` / `look_foe` (search widths: 30 / 8 gain 1.7% over 14 / 6, wider gains nothing). Training leaves them alone. A game costs ~30 ms on one core with the lookahead, against ~22 ms without.

## Test your team: best leads

With **Find the best leads** (on by default), the Test first plays every lead pair of the team (15 for six Pokémon)
once against each opponent, the AI picking the two in the back. The best lead overall is the main lead; an archetype
(opponents grouped by their first tag) gets another lead only when that lead clearly beat the main one on the same
opponents (paired games: mean gain > 5 points and > 2 standard errors, 8+ teams); the back pair follows the same rule.
Picking each archetype's apparent best followed noise (1 game per opponent): the plan changed from one test to the
next and scored ~5 points lower than the main four. Then, for each of those
leads, every pair of the other Pokémon is tried in the back (2 games against each opponent of its archetypes), and the
Test plays each archetype with its best four (lead + back). The result's **Best leads** card gives each lead's share of the meta (how often to use it), the archetypes
it is for and its win rate. Leads are recorded as the two Pokémon actually sent out first (`lead` in each game).
**Bench check**: a Pokémon the plan never brings replaces each of the plan's four in turn against every opponent (4
games, same seeds as the plan's four); for an archetype where a swap gains more than 5 points, 12 new paired games per
team decide (one-sided 95%): if the gain holds, the Test brings that four there. The result card lists, per bench
Pokémon, where it helps and whether it was used.

## Pokémon tab

- **Trend** (`trend_15d` in `meta.json`): change of the share of players bringing the Pokémon over the last 15 days,
  in points: a straight line (weighted by players) through the usage at every event of those days with 16+ players.
- **Base stats** in a Pokémon's detail come from the simulator (`/api/stats`, `engine/speed.js` `speciesStats`),
  with a button per Mega form; switching animates the bars to the Mega's stats and shows the gain or loss.
- The table scrolls inside its card so its header row stays on screen.

## Victory Road's Metagame and Megas tables

For every Victory Road event of the regulation, `scripts/collect.py` rebuilds the tables of its *Metagame* and *Megas*
pages from the event page it already reads (players, their six Pokémon and items, round results): per Pokémon and per
Mega (a Pokémon holding its own Mega Stone, VR's rule), the teams that brought it and their game wins / losses, byes
left out. They match VR's pages to within a game or a team. They go to `teams.json` (`vr_metagame`).
`scripts/build_meta.py` gives them their own weight: a Pokémon's success (which scales the weight of every team that
uses it) is taken `weighting.vr_metagame` (0.6) from these VR tables and the rest from the whole field, and a Pokémon
holding its own Mega Stone is judged on its Mega's VR results. Recency-weighted (14-day half-life); an event still
running is left out until it is over. `meta.json` gets `vr_usage` / `vr_win_rate` per Pokémon and
`victory_road.megas`, shown in the Pokémon tab.

## Simulated ranking on GitHub

`update-meta.yml` re-runs the simulated ranking every morning right after the new meta (`scripts/rank_job.js`:
500 teams ranked, 2 games per opponent on average, ~1.5-2 h on the 4-core runner, free on a public repo: nearly
the whole pool, so the best team of the whole meta comes out, not only the best of the most played), so
`data/ranking.json` always matches the meta the phone app shows. In the phone app, **Re-run on GitHub** (Meta tab)
starts the same workflow with the chosen settings (with the GitHub key, or by opening *Run workflow*);
**Run on this device** still runs it in the browser. `ranking: no` in *Run workflow* skips it.

## Evolve on GitHub (phone app)

In the phone / web app, the Evolve tab has **Run on: This device / GitHub** (GitHub by default on a phone). On GitHub
the search runs in `.github/workflows/evolve.yml` (`scripts/evolve_job.js`, standard runner, free on a public repo)
instead of on the phone's processor. Like Deep matchup: the app checks the team, then copies a one-line request
(base64url of JSON `{id, paste, options}`) to paste into *Run workflow*, or starts it itself with the same GitHub key.
The result is committed to `evolve/<id>.json` on the `deep-results` branch (every run kept, no redeploy) and the app
polls for it, even after being closed. `scripts/evolve_index.js` keeps `evolve/index.json` (every run, newest first),
which the app's **Past runs on GitHub** list reads: 10 at a time, with a search box (team, Pokémon, change). The team and its result can be read by anyone, as the repo is public.

## Automatic training on GitHub (learned team preview)

`.github/workflows/train-ai.yml`, every 6 hours, free (public repository, standard runner): `scripts/collect_replays.py`
reads the public replays of the Showdown **Reg M-D Bo3** ladder (`gen9championsvgc2026regmdbo3`; open team sheets, so
both full teams, the four each player brought, the leads, the winner and the ratings), then `engine/distill.js cycle`:

1. real players: the choices of players rated at least the ladder's #100 before the game (a margin of 100 below is kept
   at 0.4 weight); a player's unrevealed back Pokémon count as any of the consistent fours;
2. deep AI: for random team pairs (meta pool, and the teams of those ladder games) the deep AI's team preview, with
   the current champion as the AI inside its test games (each generation searches around the last one);
3. a softmax model over the 90 choices (4 of 6 + lead pair, `engine/preview_model.js`: 26 features + a bring and a
   lead bias per species), both teachers equal in total; its sharpness (temperature) is picked by quick duels;
4. kept only if it beats the champion in a 2,000-pair duel (z >= 2) without predicting the 1,500 real tournament matches
   worse (+0.002 log-loss at most), or predicts them clearly better (-0.002) without losing the duel (>= 48%);
5. kept -> `data/preview_model.json` (loaded by `tunedParams()`, phone app included; without it the bot uses its
   hand-written rule) and `data/training/distill_status.json` (shown in *Sources & method*); main is redeployed.

Three rejections in a row = plateau: each run then only collects replays (~2 min) until 200 new games or a new meta.
The training data is on the `ai-training` branch (a single commit, replaced at each run). Run by hand:
*Actions → Train the AI → Run workflow* (`force: yes` to run on a plateau). Locally:
`node engine/distill.js cycle --data train-data --minutes 30 --dry` (nothing saved).

## Training the AI (overnight)

`train.cmd [hours]` (default 8), or the **Train the AI** button in *Sources & method*. Stop any time (Ctrl+C or the Stop button): the best version so far is already saved.

- The AI's judgment is a set of weights (`DEFAULTS` in `engine/bot.js`: value of a KO, of Protect, of Tailwind, bring-4 choices...).
- `engine/train.js` uses SPSA, the method chess engines use to tune their settings from games. For every game pair a random +/- sign per weight gives two versions (each weight x e^(+-0.2)). They play each other on a random pair of meta teams, twice with the teams swapped and the same seed, and every weight moves a little towards the winning side. One pair says almost nothing, tens of thousands give a clear direction for each weight, and no game is thrown away. The pool is never idle: a new pair starts as soon as one ends.
- The old method (change 1 to 3 weights, duel of 400 to 1,200 games) could not see the differences: in 296 tries the duels ranged 43-56% around 50%, which is the noise of a 200-game duel.
- Every 20 minutes (`--validate`) the average of the weights over that period plays the saved AI on fixed team pairs (300, + 600 if unclear) and must win clearly (z > 2). It then has to predict the real tournament matches at least as well as the saved AI: 1,500 out of `data/matches.json`, which has the games where both teams are known (Limitless pairings, and the rounds of official events once there are some: the Las Vegas Regional was left out because it was played in Reg M-C). A candidate clearly worse sends the search back to the saved AI.
- The search state is saved in `status.json` every minute: a stopped session resumes where it was. Options: `--c` (perturbation, 0.2), `--eta` (step, 0.0003, decays slowly), `--out dir` (test run in another folder).
- Kept versions are written to `data/bot_params.json`, which every simulation reads (Test, Evolve, ranking). Progress is in `data/training/status.json` and `log.jsonl`.
- Real matches are mostly decided by the players, so expect accuracy just above 50%. The useful sign is the log-loss going down.
- A new way of playing (`AI_VERSION` in `engine/bot.js`) restarts the training with full-size steps; the tuned weights are kept as the starting point.
- After a big meta update, run `collect.py` + `build_meta.py` (or *Update meta*) first: `data/matches.json` is rebuilt with them.

## Speed

- A game takes about 28 ms on one core with the lookahead AI (19 ms for the old AI after the optimisations of 2026-12-13, 29.8 ms before them). `node engine/bench.js` prints a checksum: a speed-only change must not change it.
- The AI caches its damage estimates, speeds, types and weather for the length of a decision. Showdown's handler lookup (`getCallback`) is cached for static effects in `engine/sim.js`.
- Workers: half the logical CPUs + 4 (12 on a 5800X). More workers are no faster because the cores share frequency and memory; each worker uses about 230 MB. Override with the `VGC_WORKERS` environment variable. Measure with `node engine/bench-pool.js [workers]`.
- Training keeps every worker busy all the time (3 game pairs in flight per worker).
