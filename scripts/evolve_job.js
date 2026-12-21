'use strict';
/**
 * Evolve on GitHub Actions (workflow evolve.yml), for the web / phone app: the search runs on the GitHub runner
 * instead of the phone. The app packs the request into one line: base64url of JSON { id, paste, options, name }.
 * This script runs analysis.evolveTeam and writes evolve/<id>.json (the same result the app shows), which the
 * workflow commits to the deep-results branch where the app picks it up.
 *   node scripts/evolve_job.js <request> [out dir]
 */
const fs = require('fs');
const path = require('path');

// same limits as the inputs of the Evolve tab
const clamp = (v, lo, hi, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };

async function main() {
	const raw = String(process.argv[2] || process.env.EVOLVE_REQUEST || '').trim();
	if (!raw) throw new Error('No request: paste the line the app copied into the "request" field');
	let req;
	try { req = JSON.parse(Buffer.from(raw.replace(/\s+/g, ''), 'base64url').toString('utf8')); }
	catch (e) { throw new Error('This request line is damaged: copy it again from the app'); }
	if (!req || !/^[a-z0-9]{6,20}$/.test(req.id || '') || !req.paste) throw new Error('This request line is incomplete');
	const out = path.resolve(process.argv[3] || 'evolve');
	fs.mkdirSync(out, { recursive: true });
	const file = path.join(out, req.id + '.json');

	const A = require('../engine/analysis');
	const { Pool } = require('../engine/pool');
	const pool = new Pool(Number(process.env.VGC_WORKERS) || require('os').cpus().length);
	const t0 = Date.now();
	let last = 0;
	// kept with the result: the Evolve history in the app lists and searches them
	const about = { id: req.id, name: String(req.name || '').slice(0, 80) || undefined, start_paste: req.paste, options: req.options || null, started: new Date(t0).toISOString() };
	try {
		const paste = (await require('../engine/importer').resolveTeam(req.paste)).paste;
		const problems = A.validate(paste);
		if (problems.length) throw new Error('This team is not legal in Reg M-D: ' + problems.join(' · '));
		const o = req.options || {};
		const options = {
			generations: clamp(o.generations, 1, 200, 4),
			opponents: clamp(o.opponents, 10, 120, 30),
			candidates: clamp(o.candidates, 10, 150, 40),
			baseGames: clamp(o.baseGames, 6, 60, 16),
		};
		console.log(`Request ${req.id}: Evolve ${JSON.stringify(options)}, ${pool.size} workers`);
		// GitHub stops a job after 6 h (evolve.yml: timeout 355 min): the search stops starting generations in time
		// to check the result and publish it, and says so
		const hours = Number(process.env.EVOLVE_HOURS) || 5.25;
		options.deadline = t0 + hours * 3600e3;
		const R = await A.evolveTeam(pool, paste, options, (p, msg) => {
			if (Date.now() - last > 30e3) { last = Date.now(); console.log(`${(100 * p).toFixed(0)}%  ${msg || ''}  ${Math.round((Date.now() - t0) / 1000)} s`); }
		});
		R.ran_on = 'github';
		R.seconds = Math.round((Date.now() - t0) / 1000);
		delete options.deadline;
		if (R.stopped) console.log(`Stopped after ${R.stopped.after} of ${R.stopped.asked} generations: time limit`);
		fs.writeFileSync(file, JSON.stringify({ ...about, options, ok: true, finished: new Date().toISOString(), result: R }));
		console.log(`Done in ${R.seconds} s -> ${file}`);
	} catch (e) {
		// the app shows this message instead of waiting forever
		fs.writeFileSync(file, JSON.stringify({ ...about, ok: false, finished: new Date().toISOString(), error: String(e && e.message || e) }));
		console.error(e);
	} finally {
		await pool.close?.();
		process.exit(0);
	}
}
main().catch(e => { console.error(e.message || e); process.exit(1); });
