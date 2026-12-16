// Browser bundle of the engine. In a Web Worker it plays games (like engine/pool.js workers); on the page it exposes
// the analysis modules on globalThis.VGC. Files the engine reads are put in memory first (web/shims/fs.js).
const fs = require('fs');
const isWorker = typeof document === 'undefined' && typeof self !== 'undefined';

function loadFiles(files) { for (const k in files) fs.setFile(k, files[k]); }

if (isWorker) {
	let sim = null;
	self.onmessage = e => {
		const task = e.data;
		if (task.files) { loadFiles(task.files); return; }
		try {
			sim = sim || require('../engine/sim');
			let games;
			if (task.kind === 'detail') {
				games = [];
				const o = task.opts || {};
				for (let i = 0; i < task.n; i++) {
					const swap = i % 2 === 1, la = o.leads ? o.leads[0] : null, lb = o.leads ? o.leads[1] : null;
					const r = swap ? sim.playDetailed(task.b, task.a, task.seed + i, { leads: [lb, la], ai: o.ai }) : sim.playDetailed(task.a, task.b, task.seed + i, { leads: [la, lb], ai: o.ai });
					games.push({ win: r.winner === null ? 0.5 : (r.winner === (swap ? 1 : 0) ? 1 : 0), turns: r.turns, mons: swap ? [r.mons[1], r.mons[0]] : r.mons, acts: swap ? [r.acts[1], r.acts[0]] : r.acts });
				}
			} else games = sim.playSeries(task.a, task.b, task.n, task.seed, task.opts || {});
			self.postMessage({ id: task.id, games });
		} catch (err) { self.postMessage({ id: task.id, error: String(err && err.stack || err) }); }
	};
} else {
	globalThis.VGC = {
		loadFiles,
		get analysis() { return require('../engine/analysis'); },
		get matchup() { return require('../engine/matchup'); },
		get speed() { return require('../engine/speed'); },
		get spreads() { return require('../engine/spreads'); },
		get importer() { return require('../engine/importer'); },
		get sim() { return require('../engine/sim'); },
	};
}
