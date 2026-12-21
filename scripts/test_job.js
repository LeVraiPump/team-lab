'use strict';
/**
 * "Test vs meta" on GitHub Actions (workflow team-test.yml), for the web / phone app: the games run on the GitHub runner
 * instead of the phone. The app packs the request into one line: base64url of JSON { id, paste, options, name }.
 * This script runs analysis.testTeam and writes test/<id>.json (the result the app shows), which the workflow commits
 * to the deep-results branch where the app picks it up.
 *   node scripts/test_job.js <request> [out dir]
 */
const fs = require('fs');
const path = require('path');

const clamp = (v, lo, hi, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };

async function main() {
	const raw = String(process.argv[2] || '').trim();
	if (!raw) throw new Error('No request: paste the line the app copied into the "request" field');
	let req;
	try { req = JSON.parse(Buffer.from(raw.replace(/\s+/g, ''), 'base64url').toString('utf8')); }
	catch (e) { throw new Error('This request line is damaged: copy it again from the app'); }
	if (!req || !/^[a-z0-9]{6,20}$/.test(req.id || '') || !req.paste) throw new Error('This request line is incomplete');
	const out = path.resolve(process.argv[3] || 'test');
	fs.mkdirSync(out, { recursive: true });
	const file = path.join(out, req.id + '.json');
	const A = require('../engine/analysis');
	const { Pool } = require('../engine/pool');
	const pool = new Pool(Number(process.env.VGC_WORKERS) || require('os').cpus().length);
	const t0 = Date.now();
	const o = req.options || {};
	const options = { opponents: clamp(o.opponents, 10, 300, 60), games: clamp(o.games, 2, 100, 12), leads: o.leads !== false };
	const about = { id: req.id, name: String(req.name || '').slice(0, 80) || undefined, options, started: new Date(t0).toISOString() };
	let last = 0;
	try {
		const paste = (await require('../engine/importer').resolveTeam(req.paste)).paste;
		console.log(`Request ${req.id}: Test ${JSON.stringify(options)}, ${pool.size} workers`);
		const R = await A.testTeam(pool, paste, options, (p, msg) => {
			if (Date.now() - last > 30e3) { last = Date.now(); console.log(`${(100 * p).toFixed(0)}%  ${msg || ''}  ${Math.round((Date.now() - t0) / 1000)} s`); }
		});
		R.ran_on = 'github';
		R.seconds = Math.round((Date.now() - t0) / 1000);
		fs.writeFileSync(file, JSON.stringify({ ...about, ok: true, finished: new Date().toISOString(), result: R }));
		console.log(`Done in ${R.seconds} s: ${(100 * R.win_rate).toFixed(1)}% -> ${file}`);
	} catch (e) {
		fs.writeFileSync(file, JSON.stringify({ ...about, ok: false, finished: new Date().toISOString(), error: String(e && e.message || e) }));
		console.error(e);
	} finally {
		await pool.close?.();
		process.exit(0);
	}
}
main().catch(e => { console.error(e.message || e); process.exit(1); });
