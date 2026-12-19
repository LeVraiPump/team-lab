'use strict';
/**
 * Training of the learned team preview (engine/preview_model.js), run by .github/workflows/train-ai.yml.
 *
 *   node engine/distill.js cycle --data train-data [--minutes 200] [--reserve 45]
 *   node engine/distill.js should-run --data train-data      (prints "run" or "skip: <why>")
 *
 * One cycle:
 *  1. real players: games of the Reg M-D Bo3 ladder (scripts/collect_replays.py -> replays.jsonl). A side is imitated
 *     when its player was rated at least the #100 of the ladder before the game (top 100 level).
 *  2. deep AI: for random pairs of teams (meta pool, and the teams of those real games) the deep AI picks its four
 *     and leads by playing quick games, with the current champion as the AI inside those games: each generation
 *     searches around the previous one, so the model keeps improving while it can.
 *  3. fit: softmax over the 90 choices (4 of 6 + lead pair), both teachers weighted equally in total.
 *  4. check against the champion (the current model, or the hand-written rule):
 *       duel on meta team pairs (teams swapped, same seeds)  +  prediction of real tournament matches (data/matches.json)
 *     accepted when it wins the duel clearly (z >= 2) without predicting real matches worse (+0.002 log-loss at most),
 *     or predicts real matches clearly better (-0.002) without losing the duel (>= 48%).
 *  5. accepted -> data/preview_model.json (the app's AI, phone included) + data/training/distill_status.json
 *     Rejected 3 times in a row -> plateau: cycles stop until there is enough new data (200 new top games or a new meta).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const PM = require('./preview_model');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? (typeof d === 'number' ? Number(argv[i + 1]) : argv[i + 1]) : d; };
const DATA = path.resolve(arg('data', 'train-data'));
const STATE_PATH = path.join(DATA, 'state.json');
const MODEL_PATH = path.join(ROOT, 'data', 'preview_model.json');
const STATUS_PATH = path.join(ROOT, 'data', 'training', 'distill_status.json');
const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };
function readLines(p) { // line by line: the files can be tens of MB
	if (!fs.existsSync(p)) return [];
	const out = [], fd = fs.openSync(p, 'r'), buf = Buffer.alloc(1 << 20);
	let rest = '', n;
	while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
		const parts = (rest + buf.toString('utf8', 0, n)).split('\n');
		rest = parts.pop();
		for (const l of parts) if (l) { try { out.push(JSON.parse(l)); } catch (e) {} }
	}
	if (rest) { try { out.push(JSON.parse(rest)); } catch (e) {} }
	fs.closeSync(fd);
	return out;
}
const MAX_DEEP = 40000; // deep AI choices kept (newest)
const DATA_VERSION = 2;  // facts stored per Pokémon: older lines are dropped
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function seeded(s) { let x = s % 2147483648; return () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; }; }
function hash(str) { let h = 2166136261; for (const c of String(str)) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; }

// ------------------------------------------------------------------ data
function metaPool() {
	const meta = require('./analysis').loadMeta();
	const pool = meta.teams.filter(t => !t.carryover);
	const cum = []; let tot = 0;
	for (const t of pool) { tot += t.weight; cum.push(tot); }
	return { meta, pick: r => { const v = r() * tot; return pool[Math.max(0, cum.findIndex(c => c >= v))].paste; } };
}

function replayTeams(rep, meta) {
	const { unpackToPaste } = require('./distill_core');
	const { fillSpreads } = require('./spreads');
	return rep.teams.map(p => fillSpreads(unpackToPaste(p), meta).paste);
}

function topCutoff() {
	const l = readJSON(path.join(DATA, 'ladder.json'), null);
	return l && l.top100_cutoff ? l.top100_cutoff : 1400;
}

/** Real players' choices not featurized yet -> human.jsonl ({ id, side, rows, known, lead, rating }) */
async function featurizeHumans(pool, meta) {
	const reps = readLines(path.join(DATA, 'replays.jsonl'));
	const outPath = path.join(DATA, 'human.jsonl');
	const done = new Set(readLines(outPath).filter(h => (h.v || 0) === DATA_VERSION || h.side === -1).map(h => h.id));
	const cut = topCutoff() - 100; // a margin below the #100: kept, weighted down in the fit
	const todo = reps.filter(r => !done.has(r.id) && r.rating.some(x => (x || 0) >= cut));
	let n = 0;
	const out = fs.createWriteStream(outPath, { flags: 'a' });
	await Promise.all(todo.map(async r => {
		const sides = [0, 1].filter(s => (r.rating[s] || 0) >= cut);
		let res = [];
		try { res = await pool.job('feat', { teams: replayTeams(r, meta), brought: r.brought, leads: r.leads, sides }); } catch (e) { res = []; }
		for (const x of res) { out.write(JSON.stringify({ v: DATA_VERSION, id: r.id, side: x.side, rating: r.rating[x.side], rows: x.rows, known: x.known, lead: x.lead }) + '\n'); n++; }
		if (!res.length) out.write(JSON.stringify({ id: r.id, side: -1 }) + '\n'); // nothing usable: do not try again
	}));
	await new Promise(r => out.end(r));
	log(`real players: ${n} new choices from ${todo.length} new games (${reps.length} games collected, top 100 cutoff ${topCutoff()})`);
}

/** Deep AI choices for `minutes` -> deep.jsonl */
async function makeLabels(pool, meta, minutes, champParams) {
	const { pick } = metaPool();
	const reps = readLines(path.join(DATA, 'replays.jsonl')).filter(r => r.rating.some(x => (x || 0) >= topCutoff() - 200));
	const outPath = path.join(DATA, 'deep.jsonl');
	// every pair of teams once: the deep AI's answer for a pair is always the same (it is cached)
	const old = readLines(outPath);
	const seen = new Set(old.filter(d => (d.v || 0) === DATA_VERSION).map(d => d.k).filter(Boolean));
	if (old.length > MAX_DEEP) fs.writeFileSync(outPath, old.slice(-MAX_DEEP).map(d => JSON.stringify(d)).join('\n') + '\n');
	const out = fs.createWriteStream(outPath, { flags: 'a' });
	const r = seeded(Date.now() % 2147483647);
	const end = Date.now() + minutes * 60e3;
	const modelId = champParams.preview_model ? champParams.preview_model.id : 'rule';
	let n = 0, inflight = 0;
	await new Promise(resolve => {
		const next = () => {
			while (inflight < pool.size * 2 && Date.now() < end) {
				let a, b, k, tries = 0;
				do {
					if (reps.length && r() < 0.5) { try { [a, b] = replayTeams(reps[Math.floor(r() * reps.length)], meta); } catch (e) { a = b = null; } }
					else { a = pick(r); b = pick(r); }
					k = a && b ? hash(a).toString(36) + ':' + hash(b).toString(36) + ':' + modelId : null;
				} while ((!k || seen.has(k)) && ++tries < 200);
				if (!k || seen.has(k)) { if (!inflight) return resolve(); return; }
				seen.add(k);
				inflight++;
				pool.job('label', { a, b, seed: Math.floor(r() * 1e9), params: champParams }).then(res => {
					for (const x of res) { out.write(JSON.stringify({ v: DATA_VERSION, k, teacher: modelId, rows: x.rows, four: x.four, lead: x.lead }) + '\n'); n++; }
				}).catch(() => {}).finally(() => { inflight--; if (Date.now() >= end && !inflight) resolve(); else next(); });
			}
			if (!inflight) resolve();
		};
		next();
	});
	await new Promise(res => out.end(res));
	log(`deep AI: ${n} new choices in ${minutes} min`);
}

// ------------------------------------------------------------------ fit
const CH = PM.choices(6, null);
const CH_KEY = new Map(CH.map((c, i) => [c.four.join() + '|' + c.lead.join(), i]));

function examples() {
	const cut = topCutoff();
	const ok = d => d.rows && d.rows.length === 6 && Array.isArray(d.rows[0]) && (d.v || 0) === DATA_VERSION;
	const deep = readLines(path.join(DATA, 'deep.jsonl')).filter(ok).slice(-MAX_DEEP).map(d => (d.rows = PM.unpackRows(d.rows), d));
	const human = readLines(path.join(DATA, 'human.jsonl')).filter(ok).map(h => (h.rows = PM.unpackRows(h.rows), h));
	const ex = [];
	deep.forEach((d, i) => {
		const t = CH_KEY.get(d.four.join() + '|' + d.lead.join());
		if (t !== undefined) ex.push({ src: 'deep', rows: d.rows, target: [t], w: 1, val: hash('d' + i + d.rows[0].species) % 10 === 0 });
	});
	const nDeep = ex.length;
	const hum = [];
	for (const h of human) {
		const target = [];
		CH.forEach((c, i) => { if (c.lead[0] === h.lead[0] && c.lead[1] === h.lead[1] && h.known.every(k => c.four.includes(k))) target.push(i); });
		if (!target.length) continue;
		hum.push({ src: 'human', rows: h.rows, target, w: h.rating >= cut ? 1 : 0.4, val: hash(h.id) % 10 === 0 });
	}
	const hw = hum.reduce((s, h) => s + h.w, 0);
	const scale = hw ? Math.min(6, Math.max(1, nDeep / hw)) : 1; // both teachers about equal in total (a real game counts 6x at most)
	for (const h of hum) { h.w *= scale; ex.push(h); }
	return { ex, nDeep, nHuman: hum.length, humanScale: scale };
}

function speciesIndex(ex, prev) {
	const S = new Map();
	for (const e of ex) for (const r of e.rows) if (!S.has(r.species)) S.set(r.species, S.size);
	return S;
}

function fit(ex, warm) {
	const NF = PM.FEATS.length;
	const S = speciesIndex(ex);
	const NS = S.size, NP = NF + 2 * NS;
	const theta = new Float64Array(NP), prior = new Float64Array(NP);
	PM.FEATS.forEach((f, k) => { prior[k] = PM.PRIOR[f] || 0; theta[k] = prior[k]; });
	if (warm && warm.feats && warm.feats.join() === PM.FEATS.join()) {
		PM.FEATS.forEach((f, k) => { theta[k] = warm.w[k] || 0; });
		for (const [s, i] of S) { theta[NF + i] = (warm.bring || {})[s] || 0; theta[NF + NS + i] = (warm.lead || {})[s] || 0; }
	}
	// cache: features of the 90 choices of every example, and its species slots
	for (const e of ex) {
		e.X = new Float32Array(CH.length * NF);
		CH.forEach((c, i) => e.X.set(PM.choiceFeatures(e.rows, c), i * NF));
		e.sp = e.rows.map(r => S.get(r.species));
	}
	const train = ex.filter(e => !e.val), val = ex.filter(e => e.val);
	const s = new Float64Array(CH.length), p = new Float64Array(CH.length);
	const lossOf = (e, g, gw) => {
		for (let i = 0; i < CH.length; i++) {
			let v = 0; const o = i * NF;
			for (let k = 0; k < NF; k++) v += theta[k] * e.X[o + k];
			const c = CH[i];
			for (const j of c.four) v += theta[NF + e.sp[j]];
			for (const j of c.lead) v += theta[NF + NS + e.sp[j]];
			s[i] = v;
		}
		let mx = -Infinity; for (let i = 0; i < CH.length; i++) mx = Math.max(mx, s[i]);
		let z = 0; for (let i = 0; i < CH.length; i++) { p[i] = Math.exp(s[i] - mx); z += p[i]; }
		let zt = 0; for (const t of e.target) zt += p[t];
		const loss = Math.log(z) - Math.log(zt);
		if (g) {
			const inT = new Set(e.target);
			for (let i = 0; i < CH.length; i++) {
				const d = gw * (p[i] / z - (inT.has(i) ? p[i] / zt : 0));
				if (Math.abs(d) < 1e-9) continue;
				const o = i * NF;
				for (let k = 0; k < NF; k++) g[k] += d * e.X[o + k];
				const c = CH[i];
				for (const j of c.four) g[NF + e.sp[j]] += d;
				for (const j of c.lead) g[NF + NS + e.sp[j]] += d;
			}
		}
		return loss;
	};
	const evalSet = (list) => {
		const by = { deep: [0, 0], human: [0, 0] };
		for (const e of list) { const l = lossOf(e, null, 0); by[e.src][0] += l; by[e.src][1]++; }
		return { deep: by.deep[1] ? by.deep[0] / by.deep[1] : null, human: by.human[1] ? by.human[0] / by.human[1] : null,
			all: (by.deep[0] + by.human[0]) / Math.max(1, by.deep[1] + by.human[1]) };
	};
	const L2 = new Float64Array(NP).fill(1e-3);
	for (let k = NF; k < NP; k++) L2[k] = 2e-3;
	const m = new Float64Array(NP), v = new Float64Array(NP);
	const lr = 0.02, b1 = 0.9, b2 = 0.999, B = 256;
	let step = 0, best = { loss: Infinity, theta: theta.slice(), epoch: 0 };
	const r = seeded(12345);
	for (let epoch = 1; epoch <= 40; epoch++) {
		for (let i = train.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [train[i], train[j]] = [train[j], train[i]]; }
		for (let b0 = 0; b0 < train.length; b0 += B) {
			const g = new Float64Array(NP);
			const batch = train.slice(b0, b0 + B);
			const W = batch.reduce((a, e) => a + e.w, 0);
			for (const e of batch) lossOf(e, g, e.w / W);
			step++;
			for (let k = 0; k < NP; k++) {
				const gk = g[k] + L2[k] * (theta[k] - prior[k]);
				m[k] = b1 * m[k] + (1 - b1) * gk; v[k] = b2 * v[k] + (1 - b2) * gk * gk;
				theta[k] -= lr * (m[k] / (1 - b1 ** step)) / (Math.sqrt(v[k] / (1 - b2 ** step)) + 1e-8);
			}
		}
		const vl = evalSet(val);
		if (vl.all < best.loss - 1e-4) best = { loss: vl.all, theta: theta.slice(), epoch, val: vl };
		else if (epoch - best.epoch >= 4) break;
	}
	theta.set(best.theta);
	const model = { id: 'pm' + Date.now().toString(36), trained: new Date().toISOString(), feats: PM.FEATS, w: Array.from(theta.slice(0, NF), x => +x.toFixed(4)), bring: {}, lead: {}, temp: 1 };
	for (const [sp, i] of S) {
		const bb = theta[NF + i], ll = theta[NF + NS + i];
		if (Math.abs(bb) > 1e-3) model.bring[sp] = +bb.toFixed(4);
		if (Math.abs(ll) > 1e-3) model.lead[sp] = +ll.toFixed(4);
	}
	// how often the model's top choice matches the real players' (held-out games): four and lead pair
	let hit4 = 0, hitL = 0, nh = 0;
	for (const e of val.filter(e => e.src === 'human')) {
		lossOf(e, null, 0);
		let bi = 0; for (let i = 1; i < CH.length; i++) if (s[i] > s[bi]) bi = i;
		const c = CH[bi], tgt = CH[e.target[0]];
		nh++; if (e.target.includes(bi)) hit4++;
		if (c.lead[0] === tgt.lead[0] && c.lead[1] === tgt.lead[1]) hitL++;
	}
	return { model, val: best.val, epochs: best.epoch, human_val: nh, human_exact: nh ? hit4 / nh : null, human_lead: nh ? hitL / nh : null, valSet: val };
}

/** Held-out log-loss of a model on a set of examples (null model: uniform over the choices). */
function heldOutLoss(model, list) {
	let l = 0, n = 0;
	for (const e of list) {
		if (e.src !== 'human') continue;
		const s = model ? PM.scoreChoices(model, e.rows, CH) : CH.map(() => 0);
		const mx = Math.max(...s), z = s.reduce((a, v) => a + Math.exp(v - mx), 0);
		const zt = e.target.reduce((a, t) => a + Math.exp(s[t] - mx), 0);
		l += Math.log(z) - Math.log(zt); n++;
	}
	return n ? l / n : null;
}

// ------------------------------------------------------------------ check against the champion
async function duel(pool, chal, champ, pairs) {
	const { pick } = metaPool();
	const r = seeded(pairs === 500 ? 31337 : 424242);
	const jobs = [];
	for (let i = 0; i < pairs; i++) { const a = pick(r), b = pick(r); jobs.push(pool.duel(a, b, chal, champ, 900000 + i * 13)); }
	const sc = (await Promise.all(jobs)).map(x => (x[0] + x[1]) / 2);
	const mean = sc.reduce((a, b) => a + b, 0) / sc.length;
	const sd = Math.sqrt(sc.reduce((a, b) => a + (b - mean) ** 2, 0) / (sc.length - 1));
	return { pairs, mean, z: (mean - 0.5) / (sd / Math.sqrt(sc.length) || 1) };
}

async function reality(pool, params, n) {
	const real = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'matches.json'), 'utf8'));
	// a team with a Pokémon the simulator does not know (a source's own spelling of a form) would crash the games
	const { knownSpecies } = require('./sim'), ok = new Map(), known = k => { if (!ok.has(k)) ok.set(k, !!real.teams[k] && knownSpecies(real.teams[k])); return ok.get(k); };
	const r = seeded(987654321), m = real.matches.filter(([a, b]) => known(a) && known(b));
	if (m.length < real.matches.length) log(`real matches: ${real.matches.length - m.length} left out (a Pokémon the simulator does not know)`);
	for (let i = m.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [m[i], m[j]] = [m[j], m[i]]; }
	const set = m.slice(0, n), G = 6;
	const res = await Promise.all(set.map(([a, b], i) => pool.series(real.teams[a], real.teams[b], G, 777000 + i * 7, { params: [params, params] })));
	const ps = [], ys = []; let right = 0;
	res.forEach((g, i) => { const w = g.reduce((s, x) => s + x.win, 0), p = (w + 1) / (g.length + 2), y = set[i][2] === 'a' ? 1 : 0; ps.push(p); ys.push(y); if ((p > .5 && y) || (p < .5 && !y)) right++; else if (p === .5) right += .5; });
	const loss = k => ps.reduce((a, p, i) => { const q = .5 + k * (p - .5); return a - (ys[i] ? Math.log(q) : Math.log(1 - q)); }, 0) / ps.length;
	let best = { k: 0, ll: Math.log(2) }; for (let k = .05; k <= 1.0001; k += .05) { const ll = loss(k); if (ll < best.ll) best = { k: +k.toFixed(2), ll }; }
	return { matches: set.length, accuracy: right / set.length, log_loss: best.ll };
}

// ------------------------------------------------------------------ commands
function shouldRun() {
	const st = readJSON(STATE_PATH, {});
	if (!st.rejects || st.rejects < 3) return 'run';
	const human = readLines(path.join(DATA, 'human.jsonl')).length;
	const reps = readLines(path.join(DATA, 'replays.jsonl')).length;
	const built = readJSON(path.join(ROOT, 'data', 'meta.json'), {}).built;
	if (built !== st.meta_built) return 'run';
	if (reps - (st.replays || 0) >= 200 || human - (st.human || 0) >= 200) return 'run';
	return `skip: plateau (${st.rejects} rejected in a row), waiting for new data (${reps - (st.replays || 0)} new games of 200)`;
}

async function cycle() {
	const t0 = Date.now();
	const minutes = arg('minutes', 200), reserve = arg('reserve', 45);
	fs.mkdirSync(DATA, { recursive: true });
	const { Pool } = require('./pool');
	const pool = new Pool(Number(process.env.VGC_WORKERS) || os.cpus().length);
	const { tunedParams } = require('./sim');
	const champ = Object.assign({}, tunedParams() || {});
	const champModel = champ.preview_model || null;
	const { meta } = metaPool();
	log(`cycle: ${pool.size} workers, champion = ${champModel ? 'model ' + champModel.id : 'hand-written rule'}`);
	await featurizeHumans(pool, meta);
	const left = minutes - reserve - (Date.now() - t0) / 60e3;
	if (left > 1) await makeLabels(pool, meta, left, champ);
	const E = examples();
	log(`fit: ${E.nDeep} deep AI choices, ${E.nHuman} real players' choices (each counts ${E.humanScale.toFixed(1)}x)`);
	const F = fit(E.ex, champModel);
	// sharpness of the choice: drawn like the teachers (1) or closer to the model's favourite (lower); quick duels decide
	let bestT = { t: 1, mean: -1 };
	for (const t of [1, 0.5, 0.25]) {
		const d = await duel(pool, Object.assign({}, champ, { preview_model: Object.assign({}, F.model, { temp: t }) }), champ, 500);
		log(`  temperature ${t}: ${(100 * d.mean).toFixed(1)}% in a quick duel`);
		if (d.mean > bestT.mean) bestT = { t, mean: d.mean };
	}
	F.model.temp = bestT.t;
	const chal = Object.assign({}, champ, { preview_model: F.model });
	log(`fit done (${F.epochs} epochs): held-out loss ${F.val.all.toFixed(3)}; real players' exact four+lead ${F.human_exact == null ? '-' : (100 * F.human_exact).toFixed(1) + '%'}, lead pair ${F.human_lead == null ? '-' : (100 * F.human_lead).toFixed(1) + '%'} (${F.human_val} games)`);
	const humanLoss = { challenger: heldOutLoss(F.model, F.valSet), champion: heldOutLoss(champModel, F.valSet) };
	const D = await duel(pool, chal, champ, Number(arg('pairs', 2000)));
	log(`duel vs champion: ${(100 * D.mean).toFixed(1)}% over ${D.pairs} pairs (z ${D.z.toFixed(2)})`);
	const RC = await reality(pool, chal, 1500), RP = await reality(pool, champ, 1500);
	log(`real matches: challenger ${(100 * RC.accuracy).toFixed(1)}% / ${RC.log_loss.toFixed(4)}, champion ${(100 * RP.accuracy).toFixed(1)}% / ${RP.log_loss.toFixed(4)}`);
	const dll = RC.log_loss - RP.log_loss;
	const accept = (D.z >= 2 && dll <= 0.002) || (dll <= -0.002 && D.mean >= 0.48);
	const verdict = accept ? 'accepted' : D.z < 2 && dll > -0.002 ? 'rejected: no clear gain' : 'rejected: worse at predicting real matches';
	log(verdict);

	if (argv.includes('--dry')) { fs.writeFileSync(path.join(DATA, 'dry_model.json'), JSON.stringify(F.model)); log('dry run: model in', path.join(DATA, 'dry_model.json')); pool.close(); return; }
	const st = readJSON(STATE_PATH, {});
	st.rejects = accept ? 0 : (st.rejects || 0) + 1;
	st.meta_built = meta.built;
	st.replays = readLines(path.join(DATA, 'replays.jsonl')).length;
	st.human = readLines(path.join(DATA, 'human.jsonl')).length;
	const entry = { date: new Date().toISOString(), verdict, challenger: F.model.id, champion: champModel ? champModel.id : 'rule',
		deep_choices: E.nDeep, real_choices: E.nHuman, duel: { mean: +D.mean.toFixed(4), z: +D.z.toFixed(2), pairs: D.pairs },
		real_matches: { challenger: { accuracy: +RC.accuracy.toFixed(4), log_loss: +RC.log_loss.toFixed(4) }, champion: { accuracy: +RP.accuracy.toFixed(4), log_loss: +RP.log_loss.toFixed(4) } },
		real_players: { games: F.human_val, exact: F.human_exact, lead: F.human_lead, loss: humanLoss }, minutes: Math.round((Date.now() - t0) / 60e3) };
	st.history = (st.history || []).concat(entry).slice(-200);
	fs.writeFileSync(STATE_PATH, JSON.stringify(st, null, 1));
	if (argv.includes('--dry')) { log('dry run: nothing saved'); pool.close(); return; }
	if (accept) {
		F.model.check = entry;
		fs.writeFileSync(MODEL_PATH, JSON.stringify(F.model));
	}
	const status = readJSON(STATUS_PATH, {});
	status.updated = entry.date;
	status.champion = accept ? F.model.id : status.champion || (champModel ? champModel.id : 'rule');
	status.plateau = st.rejects >= 3;
	status.rejects_in_a_row = st.rejects;
	status.history = (status.history || []).concat(entry).slice(-60);
	fs.mkdirSync(path.dirname(STATUS_PATH), { recursive: true });
	fs.writeFileSync(STATUS_PATH, JSON.stringify(status, null, 1));
	pool.close();
	log(`cycle done in ${Math.round((Date.now() - t0) / 60e3)} min`);
}

(async () => {
	const cmd = argv[0];
	if (cmd === 'should-run') { console.log(shouldRun()); return; }
	if (cmd === 'cycle') { await cycle(); process.exit(0); }
	console.log('usage: node engine/distill.js cycle|should-run --data <dir>');
})().catch(e => { console.error(e); process.exit(1); });
