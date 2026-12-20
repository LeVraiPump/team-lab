'use strict';
/**
 * Index of every Evolve run on GitHub (deep-results branch, evolve/index.json), newest first: what the phone app's
 * Evolve history lists and searches without opening each result. Rebuilt from all evolve/<id>.json files.
 *   node scripts/evolve_index.js <evolve dir>
 */
const fs = require('fs');
const path = require('path');

const dir = path.resolve(process.argv[2] || 'evolve');
// a team's name when the request had none (runs before names were sent): its Pokémon
const speciesOf = paste => String(paste || '').split(/\n\s*\n/).map(b => {
	const l = (b.trim().split('\n')[0] || '').split(' @ ')[0].replace(/\((M|F)\)/g, '').trim();
	const m = l.match(/\(([^()]+)\)\s*$/);
	return (m ? m[1] : l).trim();
}).filter(Boolean);

const list = [];
for (const f of fs.readdirSync(dir)) {
	if (!/^[a-z0-9]+\.json$/.test(f) || f === 'index.json') continue;
	let d;
	try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch (e) { continue; }
	const R = d.result || {};
	let mons = speciesOf(d.start_paste || R.paste);
	if (!d.start_paste) {  // older runs kept only the evolved team: undo its "Replace A with B" changes to name the team it started from
		for (const h of (R.history || []).filter(h => h.accepted).reverse()) {
			const m = /^Replace (.+?) with (.+?) \(/.exec(h.best || '');
			if (m) mons = mons.map(x => x === m[2] ? m[1] : x);
		}
	}
	list.push({
		id: d.id || f.slice(0, -5), ok: !!d.ok, finished: d.finished || null, started: d.started || null,
		name: d.name || mons.slice(0, 3).join(' / ') || '?', mons,
		options: d.options || null, error: d.ok ? undefined : d.error,
		start: R.start_win_rate ?? null, final: R.final_win_rate ?? null,
		verified: R.verified ? { start: R.verified.start, final: R.verified.final } : null,
		changes: (R.history || []).filter(h => h.accepted).map(h => h.best),
		seconds: R.seconds ?? null,
	});
}
list.sort((a, b) => String(b.finished).localeCompare(String(a.finished)));
fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ updated: new Date().toISOString(), runs: list }));
console.log(`evolve/index.json: ${list.length} runs`);
