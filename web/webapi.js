// Phone / web version: the app's /api/... calls are answered in the browser. The engine (engine.js, built by
// scripts/build_web.js) runs the simulations in Web Workers; the data files come from site/data/.
const WEBAPI = (() => {
	const files = {};
	let ready = null, pool = null;
	const jobs = new Map(), queue = [];
	let running = null, nextId = 1;

	function boot() {
		if (ready) return ready;
		ready = (async () => {
			await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'engine.js'; s.onload = res; s.onerror = () => rej(new Error('Could not load the engine')); document.head.appendChild(s); });
			for (const f of ['meta.json', 'ranking.json', 'bot_params.json', 'preview_model.json', 'training/status.json', 'training/distill_status.json']) {
				try { const r = await fetch('data/' + f, { cache: 'no-cache' }); if (r.ok) files['data/' + f] = await r.text(); } catch (e) {}
			}
			VGC.loadFiles(files);
		})();
		return ready;
	}

	// ------------------------------------------------------------ Web Worker pool (same interface as engine/pool.js)
	class WebPool {
		constructor() {
			// phones: up to 8 workers; computers: up to 12, as many as the PC server (more cores share memory and gain little)
			// (Brave and others report a random core count, often too low: computers get at least 8 workers)
			const cores = navigator.hardwareConcurrency || 4, pc = matchMedia('(pointer: fine)').matches;
			this.size = pc ? Math.min(12, Math.max(8, cores - 1)) : Math.max(1, Math.min(8, cores - 1));
			this.workers = []; this.queue = []; this.pending = new Map(); this.nextId = 1;
			for (let i = 0; i < this.size; i++) this.spawn();
		}
		spawn() {
			const w = new Worker('engine.js');
			w.postMessage({ files });
			w.busy = false;
			w.onmessage = e => {
				const m = e.data, p = this.pending.get(m.id);
				this.pending.delete(m.id); w.busy = false;
				if (p) m.error ? p.reject(new Error(m.error)) : p.resolve(m.games);
				this.pump();
			};
			this.workers.push(w);
		}
		add(task) { return new Promise((resolve, reject) => { this.queue.push({ task: { id: this.nextId++, ...task }, resolve, reject }); this.pump(); }); }
		series(a, b, n, seed, opts) { return this.add({ kind: 'series', a, b, n, seed: seed ?? Math.floor(Math.random() * 1e9), opts }); }
		detail(a, b, n, seed, opts) { return this.add({ kind: 'detail', a, b, n, seed, opts }); }
		cancelQueued() { const q = this.queue.splice(0); for (const j of q) j.reject(new Error('Cancelled')); return q.length; }
		pump() {
			for (const w of this.workers) {
				if (w.busy || !this.queue.length) continue;
				const job = this.queue.shift();
				w.busy = true;
				this.pending.set(job.task.id, job);
				w.postMessage(job.task);
			}
		}
	}

	async function runJob(job) {
		pool = pool || new WebPool();
		const A = VGC.analysis;
		const progress = (p, msg) => { if (job.cancelled) { pool.cancelQueued(); throw new Error('Cancelled'); } job.progress = p; if (msg) job.message = msg; };
		const o = job.options || {};
		switch (job.type) {
			case 'test': return A.testTeam(pool, job.paste, o, progress);
			case 'evolve': return A.evolveTeam(pool, job.paste, o, progress);
			case 'rank': return A.rankMeta(pool, o, progress);
			case 'matchup': return VGC.matchup.analyseMatchup(pool, job.input, o, progress);
			default: throw new Error('Not available in the phone app: ' + job.type);
		}
	}
	async function pump() {
		if (running || !queue.length) return;
		running = queue.shift();
		running.status = 'running';
		try { running.result = await runJob(running); running.status = 'done'; running.progress = 1; }
		catch (e) { running.status = running.cancelled ? 'cancelled' : 'error'; running.error = String(e && e.message || e); console.error(e); }
		running = null;
		pump();
	}

	const json = t => t ? JSON.parse(t) : null;
	async function api(url, body) {
		await boot();
		const u = new URL(url, location.href), p = u.pathname.replace(/^.*?\/api\//, '/api/');
		const A = VGC.analysis;
		if (p === '/api/meta') {
			const meta = A.loadMeta(), ranking = json(files['data/ranking.json']);
			if (ranking) ranking.stale = ranking.meta_built !== meta.built;
			return { ...meta, ranking };
		}
		if (p === '/api/speed') return VGC.speed.speedTable(A.loadMeta());
		if (p === '/api/stats') return VGC.speed.speciesStats(body.species) || { error: 'Unknown Pokémon' };
		if (p === '/api/validate') {
			try {
				const team = await VGC.importer.resolveTeam(body.paste);
				return { ...team, problems: A.validate(team.paste), static: A.staticReport(VGC.sim.toSets(team.paste)) };
			} catch (e) { return { problems: [String(e.message || e)] }; }
		}
		if (p === '/api/training') return { status: json(files['data/training/status.json']), distill: json(files['data/training/distill_status.json']), running_here: false, log: [], web: true };
		if (p === '/api/rank-plan') {
			const plan = A.rankPlan({ teams: +u.searchParams.get('teams'), games: +u.searchParams.get('games') });
			return { teams: plan.K, opponents: plan.all.length, games: plan.games, games_per_second: 12 * (pool ? pool.size : 4) };
		}
		if (p === '/api/jobs' && body) {
			if (['test', 'evolve'].includes(body.type)) {
				body.paste = (await VGC.importer.resolveTeam(body.paste)).paste;
				const problems = A.validate(body.paste);
				if (problems.length) throw Object.assign(new Error('This team is not legal in Reg M-D'), { data: { problems } });
			}
			const job = { id: String(nextId++), type: body.type, paste: body.paste, input: body.input, options: body.options || {}, status: 'queued', progress: 0, message: 'Starting', log: [] };
			jobs.set(job.id, job); queue.push(job); pump();
			return { id: job.id };
		}
		let m = p.match(/^\/api\/jobs\/(\d+)\/cancel$/);
		if (m) { const j = jobs.get(m[1]); if (j) { j.cancelled = true; if (pool) pool.cancelQueued(); if (j.status === 'queued') { queue.splice(queue.indexOf(j), 1); j.status = 'cancelled'; } } return { ok: true }; }
		m = p.match(/^\/api\/jobs\/(\d+)$/);
		if (m) { const j = jobs.get(m[1]); if (!j) throw new Error('No such job'); return { ...j, queue_position: queue.indexOf(j) + 1 }; }
		throw new Error('Not available in the phone app: ' + p);
	}
	return { api };
})();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
