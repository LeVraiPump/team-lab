# VGC Coach

Pokémon Champions Reg M-D team tool. **The UI stays in English** (Pump writes in French; answer him in French).

Two versions of the same app, same code:
- **PC app**: `start.cmd` → Node server `engine/server.js` on http://127.0.0.1:8777/ (simulations on all cores,
  AI training `train.cmd`, "Update meta" runs the Python scripts, "Publish to phone" pushes to GitHub).
- **Phone app** (GitHub Pages): `scripts/build_web.js` builds `site/` — the engine and Pokémon Showdown run in the
  browser (Web Workers), `web/webapi.js` answers the `/api/...` calls the server answers on the PC. No server.

Every push to `main` rebuilds and redeploys the phone app (`.github/workflows/deploy.yml`, ~2–3 min).
`evolve.yml` / `deep-matchup.yml` / `team-test.yml` run Evolve, Deep matchup and Test vs meta for the phone app (results on the `deep-results` branch).
`update-meta.yml` refreshes the meta every morning (04:23 UTC) or on demand, re-runs the simulated ranking (500 teams,
2 games per opponent, ~1.5-2 h; shown 100 a page), commits `data/`, redeploys.

## Rules for changes (also from Claude Code on the web / phone)
- One UI file for both versions: `web/index.html`. Server-only features must also work, or be hidden, when
  `window.VGC_WEB` is set (phone app). New `/api/...` routes need a twin in `web/webapi.js`.
- Engine code (`engine/*.js`) is bundled for the browser: no new Node-only modules in what `analysis.js`,
  `matchup.js`, `speed.js`, `spreads.js`, `sim.js`, `bot.js` require (fs/path go through `web/shims/`).
- Check before pushing: `bash scripts/setup_showdown.sh` (once, gets the pinned simulator into `vendor/`), then
  `node scripts/build_web.js` must succeed. Quick engine test: `node -e "require('./engine/matchup')"`.
- `data/bot_params.json` = the AI weights trained on the PC, `data/preview_model.json` = the team preview learned by
  `train-ai.yml` on GitHub (README: "Automatic training on GitHub"); do not edit either by hand.
- Data sources and weighting rules: see README.md ("Keeping the meta current"). Do not spoof headers to get around
  an API that refuses non-browser calls.
