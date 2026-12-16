'use strict';
/** Benchmark: node engine/bench.js [games] — single-thread speed of playGame on meta pairs (fixed seeds). */
const { playGame, toSets } = require('./sim');
const meta = require('../data/meta.json');
const N = +process.argv[2] || 300;
const teams = meta.teams.slice(0, 60).map(t => toSets(t.paste));
let turns = 0, wins = 0, hash = 0;
for (let i = 0; i < 20; i++) playGame(teams[i % 60], teams[(i * 7 + 3) % 60], 1 + i); // warm-up
const t0 = process.hrtime.bigint();
for (let i = 0; i < N; i++) {
	const r = playGame(teams[i % 60], teams[(i * 7 + 3) % 60], 1000 + i);
	turns += r.turns; wins += r.winner === 0 ? 1 : 0; hash = (hash * 31 + r.turns * 3 + (r.winner ?? 2) + r.left[0] * 7 + r.left[1] * 11) % 1000000007;
}
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
console.log(`${N} games: ${(ms / N).toFixed(2)} ms/game, ${(turns / N).toFixed(2)} turns/game, ${(ms / turns).toFixed(2)} ms/turn, p1 wins ${wins}, checksum ${hash}`);
