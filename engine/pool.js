'use strict';
/** Worker-thread pool: runs playSeries tasks on every CPU core but one. */
const { Worker, isMainThread, parentPort } = require('worker_threads');
const os = require('os');

if (!isMainThread) {
	const { playSeries, playDuel, playDetailed } = require('./sim');
	// matchup analysis: n games with forced leads (null = the AI chooses), A on each side in turn; results from A's side
	const detailed = (a, b, n, seed0, opts) => {
		const out = [];
		for (let i = 0; i < n; i++) {
			const swap = i % 2 === 1, la = opts.leads ? opts.leads[0] : null, lb = opts.leads ? opts.leads[1] : null;
			const r = swap ? playDetailed(b, a, seed0 + i, { leads: [lb, la], ai: opts.ai }) : playDetailed(a, b, seed0 + i, { leads: [la, lb], ai: opts.ai });
			const win = r.winner === null ? 0.5 : (r.winner === (swap ? 1 : 0) ? 1 : 0);
			out.push({ win, turns: r.turns, mons: swap ? [r.mons[1], r.mons[0]] : r.mons, acts: swap ? [r.acts[1], r.acts[0]] : r.acts });
		}
		return out;
	};
	parentPort.on('message', task => {
		try {
			const games = task.kind === 'label' || task.kind === 'feat' ? require('./distill_core')[task.kind](task) : task.kind === 'detail' ? detailed(task.a, task.b, task.n, task.seed, task.opts || {}) : task.kind === 'duel'
				? playDuel(task.a, task.b, task.opts.challenger, task.opts.champion, task.seed)
				: playSeries(task.a, task.b, task.n, task.seed, task.opts || {});
			parentPort.postMessage({ id: task.id, games });
		} catch (e) {
			parentPort.postMessage({ id: task.id, error: String(e && e.stack || e) });
		}
	});
} else {
	class Pool {
		/**
		 * Default size: half the logical CPUs + 4 (12 on an 8-core / 16-thread CPU). Measured on a Ryzen 7 5800X:
		 * 12 workers play as fast as 15 (the cores share frequency and memory), with ~700 MB less RAM and free
		 * threads for the rest of the PC. Override with the VGC_WORKERS environment variable.
		 */
		constructor(size = Number(process.env.VGC_WORKERS) || Math.max(1, Math.min(os.cpus().length - 1, Math.floor(os.cpus().length / 2) + 4))) {
			this.size = size;
			this.workers = [];
			this.queue = [];
			this.pending = new Map();
			this.nextId = 1;
			for (let i = 0; i < size; i++) this.spawn();
		}

		spawn() {
			const w = new Worker(__filename);
			w.busy = false;
			w.on('message', msg => {
				const p = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				w.busy = false;
				if (p) msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.games);
				this.pump();
			});
			w.on('error', err => {
				for (const [id, p] of this.pending) if (p.worker === w) { p.reject(err); this.pending.delete(id); }
				this.workers = this.workers.filter(x => x !== w);
				this.spawn();
				this.pump();
			});
			this.workers.push(w);
		}

		/** Play n games of a vs b (pastes or set arrays). Resolves to per-game summaries from a's side. */
		series(a, b, n, seed, opts) {
			return new Promise((resolve, reject) => {
				this.queue.push({ task: { id: this.nextId++, a, b, n, seed: seed ?? Math.floor(Math.random() * 1e9), opts }, resolve, reject });
				this.pump();
			});
		}

		/** Matchup analysis: n detailed games of a vs b with opts.leads = [[i, j] | null, [k, l] | null]. */
		detail(a, b, n, seed, opts) {
			return new Promise((resolve, reject) => {
				this.queue.push({ task: { id: this.nextId++, kind: 'detail', a, b, n, seed, opts }, resolve, reject });
				this.pump();
			});
		}

		/** Challenger vs champion AI settings on teams a and b (two games, teams swapped). Resolves to [score, score]. */
		duel(a, b, challenger, champion, seed) {
			return new Promise((resolve, reject) => {
				this.queue.push({ task: { id: this.nextId++, kind: 'duel', a, b, n: 2, seed, opts: { challenger, champion } }, resolve, reject });
				this.pump();
			});
		}

		/** Training data for the learned team preview (engine/distill_core.js): kind 'label' or 'feat'. */
		job(kind, payload) {
			return new Promise((resolve, reject) => {
				this.queue.push({ task: { id: this.nextId++, kind, ...payload }, resolve, reject });
				this.pump();
			});
		}

		/** Drop every task still waiting (running ones finish): their promises reject with "Cancelled". */
		cancelQueued() {
			const q = this.queue.splice(0);
			for (const job of q) job.reject(new Error('Cancelled'));
			return q.length;
		}

		pump() {
			for (const w of this.workers) {
				if (w.busy || !this.queue.length) continue;
				const job = this.queue.shift();
				w.busy = true;
				this.pending.set(job.task.id, { resolve: job.resolve, reject: job.reject, worker: w });
				w.postMessage(job.task);
			}
		}

		close() { for (const w of this.workers) w.terminate(); }
	}
	module.exports = { Pool };
}
