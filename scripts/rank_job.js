'use strict';
/**
 * Simulated ranking of the meta on GitHub Actions (step of update-meta.yml): the same as "Run ranking" in the app,
 * written to data/ranking.json. Settings: the arguments, else Pump's standard: 500 teams ranked (nearly the whole pool, so the best team
 * of the whole meta comes out, not only the best of the most played), 2 games per opponent on average (~1.5-2 h).
 *   node scripts/rank_job.js [teams] [games per opponent]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const clamp = (v, lo, hi) => { v = Math.round(+v); return Number.isFinite(v) && v > 0 ? Math.max(lo, Math.min(hi, v)) : null; };

async function main() {
	const teams = clamp(process.argv[2], 5, 1000) || 500;
	const games = clamp(process.argv[3], 1, 20) || 2;
	const A = require('../engine/analysis');
	const { Pool } = require('../engine/pool');
	const pool = new Pool(Number(process.env.VGC_WORKERS) || require('os').cpus().length);
	const plan = A.rankPlan({ teams, games });
	console.log(`Ranking: top ${plan.K} teams x ${plan.all.length} opponents, ${plan.games.toLocaleString('en')} games, ${pool.size} workers`);
	const t0 = Date.now();
	let shown = 0;
	const R = await A.rankMeta(pool, { teams, games }, (p, msg) => {
		if (Date.now() - shown > 60e3) { shown = Date.now(); console.log(`${(100 * p).toFixed(0)}%  ${msg || ''}  ${Math.round((Date.now() - t0) / 1000)} s`); }
	});
	console.log(`Done in ${Math.round(R.seconds)} s. Top 5:`);
	R.ranking.slice(0, 5).forEach((t, i) => console.log(`  ${i + 1}. ${(100 * t.win_rate).toFixed(1)}%  ${t.label}  (${t.player})`));
	await pool.close?.();
	process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
