'use strict';
/** Benchmark of the worker pool: node engine/bench-pool.js [workers] [games] */
const { Pool } = require('./pool');
const meta = require('../data/meta.json');
const W = +process.argv[2] || undefined, N = +process.argv[3] || 3000;
(async () => {
	const pool = new Pool(W);
	const teams = meta.teams.slice(0, 80).map(t => t.paste);
	await Promise.all(Array.from({ length: pool.size * 2 }, (_, i) => pool.series(teams[i % 80], teams[(i + 1) % 80], 1, i))); // warm-up
	const t0 = Date.now();
	const jobs = [];
	for (let i = 0; i < N / 2; i++) jobs.push(pool.series(teams[i % 80], teams[(i * 7 + 3) % 80], 2, 5000 + i));
	await Promise.all(jobs);
	const s = (Date.now() - t0) / 1000;
	console.log(`${pool.size} workers: ${N} games in ${s.toFixed(1)} s = ${(N / s).toFixed(0)} games/s`);
	console.log('memory (all workers):', Math.round(process.memoryUsage().rss / 1e6), 'MB');
	pool.close();
})();
