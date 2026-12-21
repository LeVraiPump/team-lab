'use strict';
/**
 * VGC Coach local server: http://127.0.0.1:8777/
 *   GET  /api/meta            meta pool + last ranking
 *   POST /api/validate        { paste } -> legality problems + static report
 *   POST /api/jobs            { type: 'test' | 'evolve' | 'rank' | 'update', paste?, options? } -> { id }
 *   GET  /api/jobs/:id        progress, log and result
 * Jobs run one at a time, in order. 'update' re-collects the tournaments and rebuilds the weighted meta.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Pool } = require('./pool');
const A = require('./analysis');
const { resolveTeam } = require('./importer');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 8777);
const pool = new Pool();
const jobs = new Map();
const queue = [];
let running = null;
let nextId = 1;
let trainer = null;          // engine/train.js child process started from the app
const trainerLog = [];

function send(res, code, body, type = 'application/json') {
	res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
	res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let data = '';
		req.on('data', c => { data += c; if (data.length > 2e6) req.destroy(); });
		req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
	});
}

function runPython(script, job, args = []) {
	return new Promise((resolve, reject) => {
		const py = spawn(process.env.PYTHON || 'python', [path.join(ROOT, 'scripts', script), ...args], {
			cwd: ROOT, env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
		});
		const onData = d => String(d).split(/\r?\n/).filter(Boolean).forEach(l => job.log.push(l));
		py.stdout.on('data', onData);
		py.stderr.on('data', onData);
		py.on('close', code => code === 0 ? resolve() : reject(new Error(`${script} exited with code ${code}`)));
	});
}

async function runJob(job) {
	const progress = (p, msg) => {
		if (job.cancelled) { pool.cancelQueued(); throw new Error('Cancelled'); }
		job.progress = p; if (msg) { job.message = msg; }
	};
	const o = job.options || {};
	switch (job.type) {
	case 'test': return A.testTeam(pool, job.paste, o, progress);
	case 'evolve': return A.evolveTeam(pool, job.paste, o, progress);
	case 'rank': return A.rankMeta(pool, o, progress);
	case 'matchup': return require('./matchup').analyseMatchup(pool, job.input, o, progress);
	case 'update': {
		const before = A.loadMeta();
		progress(0.05, 'Looking for new Reg ' + before.regulation.name + ' tournaments');
		await runPython('collect.py', job);
		progress(0.55, 'Re-weighting the team pool');
		await runPython('build_meta.py', job);
		progress(0.7, 'Measuring how much official results should count');
		await runPython('official_weight.py', job, ['10']);
		progress(0.9, 'Re-weighting with the measured official weight');
		await runPython('build_meta.py', job);
		const after = A.loadMeta();
		const newEvents = after.events.filter(e => e.is_new).map(e => e.name);
		return { before: { teams: before.teams.length, events: before.events.length, built: before.built },
			after: { teams: after.teams.length, events: after.events.length, built: after.built, pool: after.pool },
			new_events: newEvents, new_teams: after.teams.filter(t => t.is_new).length };
	}
	case 'publish': {
		// Publish to phone: send this PC's data (meta, trained AI) and code to GitHub, after taking what changed there
		// (meta updates, edits made with Claude Code on the web). GitHub then rebuilds the phone app (deploy.yml).
		const git = (args, label) => new Promise((resolve, reject) => {
			progress(job.progress, label);
			execFile('git', args, { cwd: ROOT }, (err, out, errOut) => {
				const text = (String(out) + String(errOut)).trim();
				if (text) job.log.push(...text.split(/\r?\n/).slice(-8));
				err ? reject(new Error(label + ' failed: ' + (text.split(/\r?\n/).pop() || err.message))) : resolve(text);
			});
		});
		progress(0.1, 'Saving the changes of this PC');
		await git(['add', '-A'], 'Saving the changes of this PC');
		let committed = true;
		try { await git(['commit', '-m', 'Publish from PC ' + new Date().toISOString().slice(0, 16).replace('T', ' ')], 'Saving the changes of this PC'); } catch (e) { committed = false; }
		job.progress = 0.4;
		await git(['pull', '--rebase', '--autostash', '-X', 'theirs', 'origin', 'main'], 'Taking the changes made on GitHub');
		job.progress = 0.7;
		await git(['push', 'origin', 'HEAD:main'], 'Sending to GitHub');
		return { committed, message: 'Sent. The phone app is rebuilt on GitHub in 2 to 3 minutes; reopen it to get the new version.' };
	}
	default: throw new Error('Unknown job type ' + job.type);
	}
}

async function pump() {
	if (running || !queue.length) return;
	running = queue.shift();
	running.status = 'running';
	running.started = Date.now();
	try {
		running.result = await runJob(running);
		running.status = 'done';
		running.progress = 1;
	} catch (e) {
		if (running.cancelled) { running.status = 'cancelled'; running.message = 'Cancelled'; running.finished = Date.now(); running = null; pump(); return; }
		running.status = 'error';
		running.error = String(e && e.message || e);
		console.error(e);
	}
	running.finished = Date.now();
	running = null;
	pump();
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url, 'http://localhost');
		if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
			return send(res, 200, fs.readFileSync(path.join(ROOT, 'web', 'index.html')), 'text/html; charset=utf-8');
		}
		if (req.method === 'GET' && url.pathname === '/api/meta') {
			const meta = A.loadMeta();
			let ranking = null;
			const rp = path.join(ROOT, 'data', 'ranking.json');
			if (fs.existsSync(rp)) {
				ranking = JSON.parse(fs.readFileSync(rp, 'utf8'));
				ranking.stale = ranking.meta_built !== meta.built;
			}
			return send(res, 200, { ...meta, ranking });
		}
		if (req.method === 'POST' && url.pathname === '/api/stats') {
			const body = await readBody(req);
			return send(res, 200, require('./speed').speciesStats(body.species) || { error: 'Unknown Pokémon' });
		}
		if (req.method === 'GET' && url.pathname === '/api/speed') {
			return send(res, 200, require('./speed').speedTable(A.loadMeta()));
		}
		if (req.method === 'POST' && url.pathname === '/api/validate') {
			const body = await readBody(req);
			try {
				const team = await resolveTeam(body.paste);
				return send(res, 200, { ...team, problems: A.validate(team.paste), static: A.staticReport(require('./sim').toSets(team.paste)) });
			} catch (e) {
				return send(res, 200, { problems: [String(e.message || e)] });
			}
		}
		if (req.method === 'POST' && url.pathname === '/api/jobs') {
			const body = await readBody(req);
			if (['test', 'evolve'].includes(body.type)) {
				try { body.paste = (await resolveTeam(body.paste)).paste; } catch (e) { return send(res, 400, { error: String(e.message || e) }); }
				const problems = A.validate(body.paste);
				if (problems.length) return send(res, 400, { error: 'This team is not legal in Reg M-D', problems });
			}
			const job = { id: String(nextId++), type: body.type, paste: body.paste, input: body.input, options: body.options || {}, status: 'queued',
				progress: 0, message: 'Waiting', log: [], created: Date.now() };
			jobs.set(job.id, job);
			queue.push(job);
			pump();
			return send(res, 200, { id: job.id, position: queue.length });
		}
		if (url.pathname === '/api/training') {
			const sp = path.join(ROOT, 'data', 'training', 'status.json');
			if (req.method === 'POST') {
				const body = await readBody(req);
				if (body.action === 'start' && !trainer) {
					const hours = Math.max(0.1, Math.min(24, Number(body.hours) || 8));
					trainer = spawn(process.execPath, ['--use-system-ca', path.join(__dirname, 'train.js'), '--hours', String(hours)], { cwd: ROOT });
					trainer.stdout.on('data', d => { trainerLog.push(...String(d).split(/\r?\n/).filter(Boolean)); trainerLog.splice(0, Math.max(0, trainerLog.length - 60)); });
					trainer.stderr.on('data', d => trainerLog.push(String(d)));
					trainer.on('close', () => { trainer = null; });
				} else if (body.action === 'stop' && trainer) {
					trainer.kill();
					trainer = null;
					try { const st = JSON.parse(fs.readFileSync(sp, 'utf8')); st.session.running = false; st.session.finished = new Date().toISOString(); st.session.stopped = true; fs.writeFileSync(sp, JSON.stringify(st, null, 1)); } catch (e) {}
				}
			}
			let st = null;
			try { st = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch (e) {}
			if (st && st.session && st.session.running && !trainer && Date.parse(st.updated) < Date.now() - 10 * 60e3) st.session.running = false; // stale
			let distill = null;
			try { distill = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'training', 'distill_status.json'), 'utf8')); } catch (e) {}
			return send(res, 200, { status: st, distill, running_here: !!trainer, log: trainerLog.slice(-15) });
		}
		if (req.method === 'GET' && url.pathname === '/api/rank-plan') {
			const plan = A.rankPlan({ teams: +url.searchParams.get('teams'), games: +url.searchParams.get('games') });
			let rate = 200; // games/s, replaced by the speed of the last ranking
			try { const r = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'ranking.json'), 'utf8')); if (r.seconds > 20) rate = r.games_total / r.seconds; } catch (e) {}
			return send(res, 200, { teams: plan.K, opponents: plan.all.length, games: plan.games, games_per_second: rate });
		}
		const c = url.pathname.match(/^\/api\/jobs\/(\d+)\/cancel$/);
		if (req.method === 'POST' && c) {
			const job = jobs.get(c[1]);
			if (!job) return send(res, 404, { error: 'No such job' });
			if (job.status === 'queued') { queue.splice(queue.indexOf(job), 1); job.status = 'cancelled'; job.message = 'Cancelled'; }
			else if (job.status === 'running') {
				job.cancelled = true;
				job.message = 'Cancelling...';
				if (job.type !== 'update') pool.cancelQueued(); // simulations stop within a second; an update finishes its download
			}
			return send(res, 200, { status: job.status });
		}
		const m = url.pathname.match(/^\/api\/jobs\/(\d+)$/);
		if (req.method === 'GET' && m) {
			const job = jobs.get(m[1]);
			if (!job) return send(res, 404, { error: 'No such job' });
			const { paste, ...pub } = job;
			return send(res, 200, { ...pub, log: job.log.slice(-40), queue_position: queue.indexOf(job) + 1 });
		}
		send(res, 404, { error: 'Not found' });
	} catch (e) {
		console.error(e);
		send(res, 500, { error: String(e.message || e) });
	}
});

server.listen(PORT, '127.0.0.1', () => {
	console.log(`VGC Coach running on http://127.0.0.1:${PORT}/  (${pool.size} simulation workers)`);
});
