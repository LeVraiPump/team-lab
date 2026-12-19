'use strict';
/**
 * Overnight training of the battle AI.
 *
 *   node --use-system-ca engine/train.js [--hours 8] [--validate 20] [--c 0.2] [--eta 0.0003] [--out dir]   (or train.cmd)
 *
 * Method: SPSA (simultaneous perturbation stochastic approximation), the way chess engines tune their settings from
 * game results. Every game pair perturbs ALL the AI's weights at once: a random +/- sign per weight gives two versions,
 * theta+ = theta * e^(+c*sign) and theta- = theta * e^(-c*sign), which play each other on a random pair of meta teams,
 * twice with the teams swapped and the same seed (so only the play decides). The result moves every weight a little
 * towards the side that won. One pair is too noisy to say anything, but tens of thousands add up to a clear direction
 * for each weight, and no game is thrown away (the old method kept 1 change out of ~150 tried, each costing 400+ games).
 * The worker pool is never idle: a new pair starts as soon as one ends, with the weights as they are at that moment.
 *
 * Safety: every --validate minutes (and at the end) the average of the weights over that period (the "candidate")
 * plays the saved AI (the "champion") on fixed team pairs. If it wins clearly (z > 2) it must still predict the real
 * tournament matches (data/matches.json, both teams known) at least as well; only then it is saved to
 * data/bot_params.json, which the web app uses at once. A candidate clearly worse sends the search back to the champion.
 *
 * Progress: data/training/status.json (shown in the app, Sources & method) and data/training/log.jsonl. The search
 * state is saved too, so a stopped session resumes where it was. Stop at any time: the last champion is already saved.
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('./pool');
const { DEFAULTS, FIXED, AI_VERSION } = require('./bot');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def; };
const HOURS = Number(arg('hours', 8));
const VALIDATE_MIN = Number(arg('validate', 20)); // minutes between two candidate checks
const C = Number(arg('c', 0.2));                  // perturbation: +/- 22% on every weight (log scale)
const ETA0 = Number(arg('eta', 3e-4));            // step per game pair (log scale), decays slowly
const ETA_A = 200000;                             // pairs before the step has shrunk by ~1/3
const CHECK = Number(arg('check', 1500));         // real matches used for the reality check
const CHECK_GAMES = Number(arg('check-games', 6));
const VAL_PAIRS = Number(arg('val-pairs', 300));  // candidate vs champion: 300 pairs, + 600 if unclear
const OUT = arg('out', null);                     // test runs: write everything in another folder

const DIR = OUT ? path.resolve(OUT) : path.join(ROOT, 'data', 'training');
fs.mkdirSync(DIR, { recursive: true });
const PARAMS_PATH = OUT ? path.join(DIR, 'bot_params.json') : path.join(ROOT, 'data', 'bot_params.json');
const STATUS_PATH = path.join(DIR, 'status.json');
const LOG_PATH = path.join(DIR, 'log.jsonl');
const END = Date.now() + HOURS * 3600e3;

// ------------------------------------------------------------------ deterministic random
let state = (Date.now() % 2147483647) || 987654321;
function rnd() { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; }
function seeded(s) { let x = s % 2147483648; return () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; }; }

// ------------------------------------------------------------------ data
const meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'meta.json'), 'utf8'));
const pool = meta.teams.filter(t => !t.carryover).slice(0, 150);
const cum = []; let tot = 0;
for (const t of pool) { tot += t.weight; cum.push(tot); }
function pickTeam(r = rnd) { const v = r() * tot; return pool[cum.findIndex(c => c >= v)].paste; }

const real = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'matches.json'), 'utf8'));
const checkSet = (() => {
	// a team with a Pokémon the simulator does not know (a source's own spelling of a form) would crash the games
	const { knownSpecies } = require('./sim'), ok = new Map(), known = k => { if (!ok.has(k)) ok.set(k, !!real.teams[k] && knownSpecies(real.teams[k])); return ok.get(k); };
	const r = seeded(987654321), m = real.matches.filter(([a, b]) => known(a) && known(b));
	for (let i = m.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [m[i], m[j]] = [m[j], m[i]]; }
	return m.slice(0, CHECK);
})();
// fingerprint of the real matches used: a saved check is only reused on the same matches
const CHECK_ID = (() => { let h = 2166136261; for (const c of JSON.stringify(checkSet)) { h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; } return h.toString(36); })();

// ------------------------------------------------------------------ weights <-> search space (log of each weight)
const KEYS = Object.keys(DEFAULTS).filter(k => !FIXED.has(k)); // switches (lookahead on/off, search widths) are not tuned
const LO = {}, HI = {};
for (const k of KEYS) { LO[k] = Math.log(DEFAULTS[k] / 8); HI[k] = Math.log(DEFAULTS[k] * 8); }
LO.temperature = Math.log(0.015); HI.temperature = Math.log(0.3);
const clampX = (k, v) => Math.min(HI[k], Math.max(LO[k], v));
const toX = params => Object.fromEntries(KEYS.map(k => [k, clampX(k, Math.log(Math.max(1e-4, params[k] ?? DEFAULTS[k])))]));
const toParams = (x, round = false) => Object.fromEntries(KEYS.map(k => [k, round ? Number(Math.exp(x[k]).toPrecision(3)) : Math.exp(x[k])]));

// ------------------------------------------------------------------ state
const champion = { params: { ...DEFAULTS } };
if (fs.existsSync(PARAMS_PATH)) {
	try { Object.assign(champion.params, JSON.parse(fs.readFileSync(PARAMS_PATH, 'utf8')).params); } catch (e) {}
}
let status = fs.existsSync(STATUS_PATH) ? JSON.parse(fs.readFileSync(STATUS_PATH, 'utf8')) : {};
status = { sessions: status.sessions || 0, total_iterations: status.total_iterations || 0, total_accepted: status.total_accepted || 0,
	total_pairs: status.total_pairs || 0, history: status.history || [], baseline_check: status.baseline_check || null,
	current_check: status.current_check || null, spsa: status.spsa || null, method: 'spsa' };
status.sessions++;
status.session = { started: new Date().toISOString(), hours: HOURS, ends: new Date(END).toISOString(), iterations: 0, accepted: 0,
	pairs: 0, running: true };
// resume the search where the last session left it (same weights list), else start from the champion
let x = status.spsa && status.spsa.params && KEYS.every(k => k in status.spsa.params) ? toX(status.spsa.params) : toX(champion.params);
// a new version of the AI starts with full-size steps again (the old ones had shrunk over millions of pairs)
let k = status.spsa?.ai === AI_VERSION ? status.spsa.k || 0 : 0;

function save() {
	status.updated = new Date().toISOString();
	status.params = champion.params;
	status.defaults = DEFAULTS;
	status.spsa = { params: toParams(x, true), k, c: C, eta: eta(), ai: AI_VERSION };
	fs.writeFileSync(STATUS_PATH, JSON.stringify(status, null, 1));
}
function log(o) { fs.appendFileSync(LOG_PATH, JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n'); }
const eta = () => ETA0 * Math.pow(ETA_A / (ETA_A + k), 0.602);

/** Largest differences between two weight sets, as "key a → b" (for the log and the app). */
function changes(from, to, n = 6) {
	return KEYS.map(key => [key, Math.abs(Math.log(to[key] / from[key]))]).filter(e => e[1] > 0.02)
		.sort((a, b) => b[1] - a[1]).slice(0, n).map(([key]) => `${key} ${Number(from[key].toPrecision(3))} → ${Number(to[key].toPrecision(3))}`);
}

// ------------------------------------------------------------------ SPSA, kept running on every core
const workers = new Pool();
const INFLIGHT = workers.size * 3;
let inflight = 0, dispatching = true, sessionSeed = Math.floor(rnd() * 1e9);
let winSum = null, winN = 0;          // average of the weights since the last candidate check (the next candidate)
let sqSum = 0, resN = 0;              // noise of the pair results (for the log)
let wake = null;

function dispatch() {
	while (dispatching && inflight < INFLIGHT) {
		const sign = {}, plus = {}, minus = {};
		for (const key of KEYS) {
			sign[key] = rnd() < 0.5 ? -1 : 1;
			plus[key] = Math.exp(clampX(key, x[key] + C * sign[key]));
			minus[key] = Math.exp(clampX(key, x[key] - C * sign[key]));
		}
		inflight++;
		workers.duel(pickTeam(), pickTeam(), plus, minus, sessionSeed + (k + inflight) * 7919)
			.then(([a, b]) => {
				const r = a + b - 1;             // -1 .. 1: how much theta+ beat theta-
				const step = eta() * r;
				for (const key of KEYS) x[key] = clampX(key, x[key] + step * sign[key]);
				k++; status.session.pairs++; status.total_pairs++;
				sqSum += r * r; resN++;
				if (!winSum) winSum = Object.fromEntries(KEYS.map(key => [key, 0]));
				for (const key of KEYS) winSum[key] += x[key];
				winN++;
			})
			.catch(e => { if (!String(e).includes('Cancelled')) console.error(e); })
			.finally(() => { inflight--; dispatch(); if (wake && !dispatching && inflight === 0) wake(); });
	}
}

// ------------------------------------------------------------------ checks
/** Candidate vs champion on fixed team pairs: mean score of the candidate and its z-score against 50%. */
async function match(cand, champ, pairs, seed) {
	const r = seeded(seed), jobs = [];
	for (let i = 0; i < pairs; i++) jobs.push(workers.duel(pickTeam(r), pickTeam(r), cand, champ, seed + i * 13));
	return (await Promise.all(jobs)).map(([a, b]) => (a + b) / 2);
}
function zScore(scores) {
	const n = scores.length, m = scores.reduce((a, b) => a + b, 0) / n;
	const v = scores.reduce((a, s) => a + (s - m) ** 2, 0) / (n - 1);
	return { mean: m, z: (m - 0.5) / Math.sqrt(Math.max(v, 1e-6) / n), pairs: n };
}

/** How well the AI (same settings on both sides) predicts real tournament matches. */
async function realityCheck(params) {
	const jobs = checkSet.map(([a, b], i) => workers.series(real.teams[a], real.teams[b], CHECK_GAMES, 777000 + i * 7, { params: [params, params] }));
	const res = await Promise.all(jobs);
	const ps = [], ys = [];
	let right = 0;
	res.forEach((games, i) => {
		const w = games.reduce((s, g) => s + g.win, 0);
		const p = (w + 1) / (games.length + 2);       // Laplace: never 0 or 1
		const y = checkSet[i][2] === 'a' ? 1 : 0;
		ps.push(p); ys.push(y);
		if ((p > 0.5 && y) || (p < 0.5 && !y)) right++; else if (p === 0.5) right += 0.5;
	});
	const n = res.length;
	// players' skill weighs more than the team matchup: shrink the AI's odds towards 50% by the factor that fits
	// the real results best, then score (log-loss below ln 2 = better than a coin flip)
	const lossFor = s => ps.reduce((a, p, i) => { const q = 0.5 + s * (p - 0.5); return a - (ys[i] ? Math.log(q) : Math.log(1 - q)); }, 0) / n;
	let best = { k: 0, ll: Math.log(2) };
	for (let s = 0.05; s <= 1.0001; s += 0.05) { const ll = lossFor(s); if (ll < best.ll) best = { k: Math.round(s * 100) / 100, ll }; }
	const brier = ps.reduce((a, p, i) => a + (0.5 + best.k * (p - 0.5) - ys[i]) ** 2, 0) / n;
	return { matches: n, log_loss: best.ll, shrink: best.k, raw_log_loss: lossFor(1), brier, accuracy: right / n, coin_flip_log_loss: Math.log(2), set: CHECK_ID };
}

let champCheck = null;
async function validate() {
	if (winN < 2000) return;                    // too few pairs since the last check
	const xc = Object.fromEntries(KEYS.map(key => [key, winSum[key] / winN]));
	const cand = toParams(xc, true), pairsUsed = winN;
	winSum = null; winN = 0;
	status.session.iterations++; status.total_iterations++;
	const n = status.total_iterations, seed = 3e6 + n * 100003;
	const say = s => { status.last = s; console.log(s); save(); };
	say(`Check #${n}: candidate (average of ${pairsUsed.toLocaleString()} pairs) vs the saved AI...`);
	let scores = await match(cand, champion.params, VAL_PAIRS, seed);
	let t = zScore(scores);
	if (t.z > 0 && t.z <= 2.5) { scores = scores.concat(await match(cand, champion.params, VAL_PAIRS * 2, seed + 1e5)); t = zScore(scores); }
	let verdict = 'rejected', check = null;
	const diff = changes(champion.params, cand);
	if (t.z > 2) {
		say(`Check #${n}: candidate wins ${(100 * t.mean).toFixed(1)}% (z ${t.z.toFixed(1)}), checking real matches...`);
		check = await realityCheck(cand);
		if (check.log_loss <= champCheck.log_loss + 0.001) {
			verdict = 'accepted';
			const changed = diff;
			champion.params = cand;
			champCheck = check;
			status.session.accepted++; status.total_accepted++;
			status.current_check = check;
			status.spsa_check_params = cand;
			status.history.push({ t: new Date().toISOString(), iteration: n, pairs: status.total_pairs, changed, duel: t.mean,
				z: t.z, accuracy: check.accuracy, log_loss: check.log_loss });
			fs.writeFileSync(PARAMS_PATH, JSON.stringify({ updated: new Date().toISOString(), params: cand, check }, null, 1));
		} else verdict = 'rejected by the reality check';
	} else if (t.z < -2) {
		verdict = 'worse: search restarted from the saved AI';
		x = toX(champion.params);
	}
	log({ check: n, pairs: pairsUsed, total_pairs: status.total_pairs, duel: t.mean, z: t.z, duel_pairs: t.pairs, reality: check, verdict, changed: diff });
	say(`Check #${n} ${verdict}: candidate ${(100 * t.mean).toFixed(1)}% over ${t.pairs} pairs (z ${t.z.toFixed(1)})`);
}

// ------------------------------------------------------------------ main
let stopping = false;
process.on('SIGINT', () => { stopping = true; console.log('\nStopping (the champion is already saved)...'); });

(async () => {
	console.log(`AI training (SPSA) for ${HOURS} h on ${workers.size} cores. Meta teams: ${pool.length}, real matches: ${real.matches.length} (check on ${checkSet.length}).`);
	status.last = 'Checking the current AI on real tournament matches (about a minute)...';
	save();
	champCheck = status.current_check && status.current_check.set === CHECK_ID && status.spsa_check_params
		&& JSON.stringify(status.spsa_check_params) === JSON.stringify(champion.params) ? status.current_check : await realityCheck(champion.params);
	status.spsa_check_params = champion.params;
	if (!status.baseline_check || status.baseline_check.set !== CHECK_ID) {  // first run, or the real matches changed
		status.baseline_check = JSON.stringify(champion.params) === JSON.stringify(DEFAULTS) ? champCheck : await realityCheck({ ...DEFAULTS });
	}
	status.current_check = champCheck;
	console.log(`  accuracy ${(100 * champCheck.accuracy).toFixed(1)}%, log-loss ${champCheck.log_loss.toFixed(4)} (coin flip ${Math.log(2).toFixed(4)})`);
	save();

	const t0 = Date.now();
	let lastCheck = Date.now(), lastReport = Date.now(), pairs0 = status.session.pairs;
	dispatch();
	while (Date.now() < END && !stopping) {
		await new Promise(r => setTimeout(r, 1000));
		if (Date.now() - lastReport >= 60e3) {
			const rate = 2 * (status.session.pairs - pairs0) / ((Date.now() - lastReport) / 1000);
			const moved = changes(champion.params, toParams(x), 4);
			status.last = `${status.session.pairs.toLocaleString()} game pairs this session · ${rate.toFixed(0)} games/s · step ${eta().toExponential(1)}`
				+ (moved.length ? ` · moving: ${moved.join(', ')}` : '');
			console.log(status.last);
			log({ progress: status.session.pairs, total_pairs: status.total_pairs, games_per_s: rate, noise: Math.sqrt(sqSum / Math.max(1, resN)), params: toParams(x, true) });
			save();
			lastReport = Date.now(); pairs0 = status.session.pairs;
		}
		if (Date.now() - lastCheck >= VALIDATE_MIN * 60e3) {
			await validate();
			lastCheck = Date.now();
		}
	}
	// end: stop new pairs, then a last check of what was learnt since the previous one
	dispatching = false;
	if (inflight) await new Promise(r => { wake = r; });
	if (!stopping) await validate();
	status.session.running = false;
	status.session.finished = new Date().toISOString();
	save();
	workers.close();
	console.log(`Done in ${((Date.now() - t0) / 3600e3).toFixed(1)} h: ${status.session.pairs.toLocaleString()} game pairs, ${status.session.accepted} improvement(s) saved out of ${status.session.iterations} check(s).`);
	console.log(`Real matches: accuracy ${(100 * status.baseline_check.accuracy).toFixed(1)}% → ${(100 * champCheck.accuracy).toFixed(1)}%, log-loss ${status.baseline_check.log_loss.toFixed(4)} → ${champCheck.log_loss.toFixed(4)}`);
})().catch(e => { console.error(e); status.session.running = false; status.session.error = String(e); save(); process.exit(1); });
