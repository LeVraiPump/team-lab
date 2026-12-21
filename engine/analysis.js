'use strict';
/**
 * Team analysis against the weighted meta (data/meta.json):
 *   testTeam   - win rate vs the meta (weighted by each team's meta share), by archetype, matchups, threats, bring rates
 *   rankMeta   - round robin between the top meta teams -> "best teams" ranking
 *   evolveTeam - hill climbing on Pokémon / items / moves / natures / stat points, kept only when the win rate rises
 *   staticReport - type weaknesses, coverage and speed tiers (no simulation)
 */
const fs = require('fs');
const path = require('path');
const { validate, toSets, Teams, Dex, FORMAT } = require('./sim');

const ROOT = path.join(__dirname, '..');
const META_PATH = path.join(ROOT, 'data', 'meta.json');
const dex = Dex.forFormat ? Dex.forFormat(FORMAT) : Dex.mod('champions');
const STATS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];

let metaCache = null, metaMtime = 0;
function loadMeta() {
	const st = fs.statSync(META_PATH);
	if (!metaCache || st.mtimeMs !== metaMtime) {
		metaCache = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
		metaMtime = st.mtimeMs;
	}
	return metaCache;
}

const legalCache = new Map();
function isLegal(t) {
	// teams carried over from a previous regulation may be illegal in the new format
	if (!legalCache.has(t.id)) {
		let ok = false;
		try { ok = validate(t.paste).length === 0; } catch (e) { ok = false; }
		legalCache.set(t.id, ok);
	}
	return legalCache.get(t.id);
}

function opponents(n) {
	const meta = loadMeta();
	const out = [];
	for (const t of meta.teams) {
		if (out.length >= n) break;
		if (isLegal(t)) out.push(t);
	}
	return out;
}

function wilson(p, n) {
	if (!n) return [0, 1];
	const z = 1.96, d = 1 + z * z / n;
	const c = (p + z * z / (2 * n)) / d, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
	return [Math.max(0, c - h), Math.min(1, c + h)];
}

// ------------------------------------------------------------------ test
async function testTeam(pool, paste, opts = {}, progress = () => {}) {
	const sets = toSets(paste);
	const problems = validate(sets);
	const opps = opponents(opts.opponents || 60);
	const gamesPer = opts.games || 12;
	const AI = require('./sim').SMART_AI;
	// Lead scan (opts.leads !== false, 5+ Pokémon): every lead pair of the team plays one game against every opponent
	// (the AI picks the two in the back). The best lead overall is the main lead; an archetype (opponents grouped by
	// their first tag) gets another lead only when it clearly beat the main one against it. The test then plays each
	// archetype that way, and each lead's share of the meta says how often to use it.
	const pairs = [];
	if (opts.leads !== false && sets.length > 4) for (let i = 0; i < sets.length; i++) for (let j = i + 1; j < sets.length; j++) pairs.push([i, j]);
	const scanGames = pairs.length * opps.length;
	// the back scan's size is known once the leads are chosen: until then, count it as ~1/3 of the lead scan
	let total = scanGames + opps.length * gamesPer + (pairs.length ? Math.round(scanGames / 3) : 0), backTotal = 0, played = 0, backPlayed = 0;
	const tick = (n, back) => {
		played += n; if (back) backPlayed += n;
		progress(Math.min(1, played / total), back ? `Choosing the Pokémon in the back: ${backPlayed}/${backTotal} games`
			: played <= scanGames && pairs.length ? `Finding the best leads: ${played}/${scanGames} games` : `Playing the meta with them: ${Math.max(0, played - scanGames - backTotal)}/${opps.length * gamesPer} games`);
	};
	const arch = o => (o.tags && o.tags[0]) || 'Other';
	const clearlyBetter = (ks, f) => { // f(k) = gain of the alternative over the default on opponent k
		if (ks.length < 8) return -Infinity;
		const d = ks.map(f), m = d.reduce((a, x) => a + x, 0) / d.length;
		const sd = Math.sqrt(d.reduce((a, x) => a + (x - m) ** 2, 0) / (d.length - 1) || 0);
		return m > Math.max(0.05, 2 * sd / Math.sqrt(d.length)) ? m : -Infinity;
	};
	let plan = null;
	if (pairs.length) {
		const scan = await Promise.all(opps.map((o, k) => Promise.all(pairs.map((pr, pi) =>
			pool.series(sets, o.paste, 1, (opts.seed || 1000) + 500000 + k * 997 + pi * 31, { ai: AI, leads: [pr, null] }).then(g => { tick(1); return g[0].win; })))));
		const wsum = opps.reduce((a, o) => a + o.weight, 0);
		const overall = pairs.map((_, pi) => opps.reduce((a, o, k) => a + o.weight * scan[k][pi], 0) / wsum);
		// One main lead (best against the whole meta, weighted); an archetype gets another lead only when that lead beat
		// the main one clearly on the same opponents (paired games: mean gain > 5 points and > 2 standard errors, 8+
		// teams). Otherwise the differences are noise, and following them made the plan change from one test to the next.
		const main = overall.indexOf(Math.max(...overall)), best = {};
		for (const tag of new Set(opps.map(arch))) {
			const ks = opps.map((o, k) => k).filter(k => arch(opps[k]) === tag);
			const gains = pairs.map((_, pi) => pi === main ? 0 : clearlyBetter(ks, k => scan[k][pi] - scan[k][main]));
			best[tag] = gains.indexOf(Math.max(...gains));
		}
		plan = { pairs, overall, best, scan, back: {} };
		// Back scan: for the lead each archetype gets, every pair of the other Pokémon is tried in the back (2 games
		// against each opponent of that archetype); the best back pair (shrunk towards the pair's result with that lead
		// over all its archetypes) completes the four the test then brings against that archetype.
		const leadTags = {};
		for (const [tag, pi] of Object.entries(best)) (leadTags[pi] = leadTags[pi] || []).push(tag);
		const backJobs = [];
		for (const [pi, tags] of Object.entries(leadTags)) {
			const pr = pairs[pi], rest = sets.map((_, i) => i).filter(i => !pr.includes(i)), backs = [];
			for (let a = 0; a < rest.length; a++) for (let b = a + 1; b < rest.length; b++) backs.push([rest[a], rest[b]]);
			const ks = opps.map((o, k) => k).filter(k => tags.includes(arch(opps[k])));
			backJobs.push({ pi: +pi, pr, backs, ks, tags });
		}
		backTotal = backJobs.reduce((a, j) => a + j.backs.length * j.ks.length * 2, 0);
		total += backTotal - Math.round(scanGames / 3);
		for (const j of backJobs) {
			const res = await Promise.all(j.ks.map(k => Promise.all(j.backs.map((bk, bi) => {
				const pick = 'team ' + [...j.pr, ...bk].map(i => i + 1).join('');
				return pool.series(sets, opps[k].paste, 2, (opts.seed || 1000) + 900000 + k * 997 + j.pi * 131 + bi * 17, { ai: AI, picks: [pick, null] })
					.then(g => { tick(2, true); return (g[0].win + g[1].win) / 2; });
			}))));
			// same rule for the back: the pair that did best with this lead overall, unless another pair clearly beat it
			const all = j.backs.map((_, bi) => j.ks.reduce((a, _, x) => a + res[x][bi], 0) / j.ks.length);
			const mainBack = all.indexOf(Math.max(...all));
			for (const tag of j.tags) {
				const xs = j.ks.map((k, x) => x).filter(x => arch(opps[j.ks[x]]) === tag);
				const gains = j.backs.map((_, bi) => bi === mainBack ? 0 : clearlyBetter(xs, x => res[x][bi] - res[x][mainBack]));
				plan.back[tag] = j.backs[gains.indexOf(Math.max(...gains))];
			}
		}
	}
	// Bench check: a Pokémon the plan never brings gets its own chance. In each four of the plan it replaces each
	// Pokémon in turn (taking its place, in the lead or the back), and each variant plays the same games (same seeds)
	// as the plan's four against every opponent of those archetypes. Where a variant clearly beats the plan against
	// an archetype (same rule as for the leads), the test brings it there; the gains are reported either way.
	const four = tag => plan ? [...pairs[plan.best[tag]], ...(plan.back[tag] || [])] : null;
	let bench = [];
	if (plan && opts.bench !== false) {
		const tags = [...new Set(opps.map(arch))];
		const used = new Set(tags.flatMap(t => four(t)).filter(i => i != null));
		const benchMons = sets.map((_, i) => i).filter(i => !used.has(i) && tags.every(t => four(t).length === 4));
		const G = 4, pickOf = f => 'team ' + f.map(i => i + 1).join('');
		const variantsOf = (b, f) => f.map((x, si) => { const v = f.slice(); v[si] = b; return { v, out: x }; });
		const benchGames = benchMons.length * opps.length * G * 5 + (benchMons.length ? opps.length * G : 0);
		total += benchGames;
		let benchPlayed = 0;
		const btick = n => { benchPlayed += n; played += n; if (played > total) total = played; progress(Math.min(1, played / total), `Checking the Pokémon never brought: ${benchPlayed} games`); };
		const seedOf = k => (opts.seed || 1000) + 1300000 + k * 997;
		const score = g => g.reduce((a, x) => a + x.win, 0) / g.length;
		const mainRes = benchMons.length ? await Promise.all(opps.map((o, k) => pool.series(sets, o.paste, G, seedOf(k), { ai: AI, picks: [pickOf(four(arch(o))), null] }).then(g => { btick(G); return score(g); }))) : [];
		plan.override = {};
		for (const b of benchMons) {
			const res = await Promise.all(opps.map((o, k) => Promise.all(variantsOf(b, four(arch(o))).map(({ v }) =>
				pool.series(sets, o.paste, G, seedOf(k), { ai: AI, picks: [pickOf(v), null] }).then(g => { btick(G); return score(g) - mainRes[k]; })))));
			const report = { species: sets[b].species, by_archetype: [] };
			for (const tag of tags) {
				const ks = opps.map((o, k) => k).filter(k => arch(opps[k]) === tag);
				const vs = variantsOf(b, four(tag));
				const means = vs.map((_, vi) => ks.reduce((a, k) => a + res[k][vi], 0) / ks.length);
				const vi = means.indexOf(Math.max(...means));
				let clear = clearlyBetter(ks, k => res[k][vi]), gain = means[vi], games = G;
				// promising (> 5 points) but not clear on 4 games: a second look on 12 new games of the plan and of the variant
				// against each team of the archetype (new seeds, paired). The decision uses only these new games, which
				// the choice of the variant did not see (no selection bias), so a one-sided 95% bar is enough.
				if (clear === -Infinity && gain > 0.05 && ks.length >= 8) {
					const more = await Promise.all(ks.map(k => Promise.all([four(tag), vs[vi].v].map(f =>
						pool.series(sets, opps[k].paste, 12, seedOf(k) + 50000, { ai: AI, picks: [pickOf(f), null] }).then(g => { btick(12); return score(g); })))));
					const d = more.map(([m, v]) => v - m), m = d.reduce((a, x) => a + x, 0) / d.length;
					const se = Math.sqrt(d.reduce((a, x) => a + (x - m) ** 2, 0) / (d.length - 1)) / Math.sqrt(d.length);
					clear = m > Math.max(0.05, 1.65 * se) ? m : -Infinity;
					gain = m; games = 12;
				}
				const share = ks.reduce((a, k) => a + opps[k].weight, 0) / opps.reduce((a, o) => a + o.weight, 0);
				report.by_archetype.push({ tag, teams: ks.length, share, gain, games, instead_of: sets[vs[vi].out].species, used: clear > -Infinity });
				if (clear > -Infinity && !(plan.override[tag] && plan.override[tag].gain >= gain)) plan.override[tag] = { four: vs[vi].v, gain, species: sets[b].species };
			}
			report.by_archetype.sort((x, y) => y.gain - x.gain);
			bench.push(report);
		}
	}
	const results = await Promise.all(opps.map(async (o, k) => {
		const ov = plan && plan.override && plan.override[arch(o)];
		const lead = plan ? (ov ? ov.four.slice(0, 2) : pairs[plan.best[arch(o)]]) : null, back = plan ? (ov ? ov.four.slice(2) : plan.back[arch(o)]) : null;
		const how = !lead ? {} : back ? { picks: ['team ' + [...lead, ...back].map(i => i + 1).join(''), null] } : { leads: [lead, null] };
		const games = await pool.series(sets, o.paste, gamesPer, (opts.seed || 1000) + k * 997, { ai: AI, ...how });
		tick(gamesPer);
		return { o, games };
	}));
	const R = summarise(sets, results, problems);
	if (plan) {
		const wsum = opps.reduce((a, o) => a + o.weight, 0);
		// the lead and back actually played against an archetype (a bench Pokémon may have changed them)
		const effLead = tag => { const ov = plan.override && plan.override[tag]; if (!ov) return plan.best[tag]; const l = ov.four.slice(0, 2).sort((a, b) => a - b); return pairs.findIndex(p => p[0] === l[0] && p[1] === l[1]); };
		const effBack = tag => { const ov = plan.override && plan.override[tag]; return ov ? ov.four.slice(2) : plan.back[tag]; };
		R.leads = pairs.map((pr, pi) => {
			const vs = opps.map((o, k) => k).filter(k => effLead(arch(opps[k])) === pi);
			const use = vs.reduce((a, k) => a + opps[k].weight, 0) / wsum;
			const tags = {};
			for (const k of vs) tags[arch(opps[k])] = (tags[arch(opps[k])] || 0) + opps[k].weight / wsum;
			const used = vs.flatMap(k => results[k].games);
			const backs = {};
			for (const k of vs) { const bk = effBack(arch(opps[k])); if (bk) { const key = bk.map(i => sets[i].species).join(' + '); backs[key] = (backs[key] || 0) + opps[k].weight / wsum; } }
			return { slots: pr, lead: pr.map(i => sets[i].species), use, scan_win_rate: plan.overall[pi],
				backs: Object.entries(backs).sort((a, b) => b[1] - a[1]).map(([back, share]) => ({ back: back.split(' + '), share })),
				win_rate: used.length ? used.reduce((a, g) => a + g.win, 0) / used.length : null,
				against: Object.entries(tags).sort((a, b) => b[1] - a[1]).map(([tag, share]) => ({ tag, share })) };
		}).sort((a, b) => b.use - a.use || b.scan_win_rate - a.scan_win_rate);
		R.lead_scan = { games: scanGames, opponents: opps.length, per_lead: opps.length, back_games: backTotal };
		R.bench = bench;
		R.plan_overrides = Object.entries(plan.override || {}).map(([tag, o]) => ({ tag, four: o.four.map(i => sets[i].species), gain: o.gain, species: o.species }));
	}
	return R;
}

function summarise(sets, results, problems = []) {
	let wSum = 0, wWin = 0, nGames = 0, nWins = 0;
	const byTag = {}, threat = {}, mine = {};
	for (const s of sets) mine[s.species] = { brought: 0, lead: 0, wins: 0, games: 0 };
	const matchups = [];
	for (const { o, games } of results) {
		const wr = games.reduce((a, g) => a + g.win, 0) / games.length;
		matchups.push({ id: o.id, label: o.label, species: o.species, items: o.items, player: o.player, event: o.event, rank: o.rank,
			meta_rank: o.meta_rank, share: o.meta_share, win_rate: wr, games: games.length });
		wSum += o.weight; wWin += o.weight * wr;
		nGames += games.length; nWins += games.reduce((a, g) => a + g.win, 0);
		for (const tag of (o.tags.length ? o.tags : ['Other'])) {
			byTag[tag] = byTag[tag] || { w: 0, ww: 0, teams: 0 };
			byTag[tag].w += o.weight; byTag[tag].ww += o.weight * wr; byTag[tag].teams++;
		}
		for (const g of games) {
			const gw = o.weight / games.length;
			g.brought[0].forEach((sp, i) => {
				const key = Object.keys(mine).find(k => dex.species.get(k).baseSpecies === dex.species.get(sp).baseSpecies || k === sp);
				if (!key) return;
				mine[key].brought += gw; mine[key].wins += gw * g.win; mine[key].games += gw;
				if (g.lead ? g.lead[0].some(l => dex.species.get(l).baseSpecies === dex.species.get(sp).baseSpecies) : i < 2) mine[key].lead += gw;
			});
			for (const sp of g.brought[1]) {
				threat[sp] = threat[sp] || { w: 0, ww: 0 };
				threat[sp].w += gw; threat[sp].ww += gw * g.win;
			}
		}
	}
	const overall = wWin / wSum;
	const [lo, hi] = wilson(nWins / nGames, nGames);
	const threats = Object.entries(threat).map(([sp, t]) => ({
		species: sp, seen: t.w / wSum, win_rate: t.ww / t.w,
		impact: (overall - t.ww / t.w) * (t.w / wSum), // how many win-rate points this Pokémon costs you overall
	})).filter(t => t.seen > 0.03).sort((a, b) => b.impact - a.impact);
	matchups.sort((a, b) => a.win_rate - b.win_rate);
	return {
		format: FORMAT, problems,
		win_rate: overall, unweighted_win_rate: nWins / nGames, ci95: [lo, hi], games: nGames, opponents: results.length,
		by_archetype: Object.entries(byTag).map(([tag, t]) => ({ tag, win_rate: t.ww / t.w, share: t.w / wSum, teams: t.teams }))
			.sort((a, b) => b.share - a.share),
		matchups, threats: threats.slice(0, 15),
		mons: Object.entries(mine).map(([sp, m]) => ({ species: sp, bring_rate: m.brought / wSum, lead_rate: m.lead / wSum,
			win_rate_brought: m.games ? m.wins / m.games : null })),
		static: staticReport(sets),
	};
}

// ------------------------------------------------------------------ static report
function statValue(species, set, stat) {
	const base = species.baseStats[stat];
	const sp = (set.evs && set.evs[stat]) || 0;
	if (stat === 'hp') return base + sp + 75;
	let v = base + sp + 20;
	const nat = dex.natures.get(set.nature || 'Serious');
	if (nat.plus === stat) v = Math.floor(v * 1.1);
	if (nat.minus === stat) v = Math.floor(v * 0.9);
	return v;
}

function megaSpecies(set) {
	const item = dex.items.get(set.item);
	if (item && item.megaStone) {
		const target = typeof item.megaStone === 'string' ? item.megaStone : Object.values(item.megaStone)[0];
		const sp = dex.species.get(target);
		if (sp.exists) return sp;
	}
	return null;
}

function staticReport(sets) {
	const types = dex.types.names ? dex.types.names() : dex.types.all().map(t => t.name);
	const mons = sets.map(s => {
		const sp = dex.species.get(s.species);
		const mega = megaSpecies(s);
		const form = mega || sp;
		return { set: s, species: sp, form, types: form.types, ability: mega ? Object.values(mega.abilities)[0] : s.ability,
			speed: statValue(form, s, 'spe'), stats: Object.fromEntries(STATS.map(st => [st, statValue(form, s, st)])) };
	});
	const defensive = types.filter(t => t !== 'Stellar').map(atk => {
		const row = { type: atk, weak: 0, resist: 0, immune: 0, mons: [] };
		for (const m of mons) {
			let mult = dex.getImmunity(atk, m.types) ? Math.pow(2, dex.getEffectiveness(atk, m.types)) : 0;
			const ab = dex.abilities.get(m.ability).id;
			if ((atk === 'Ground' && ab === 'levitate') || (atk === 'Fire' && ['flashfire', 'wellbakedbody'].includes(ab)) ||
				(atk === 'Water' && ['waterabsorb', 'stormdrain', 'dryskin'].includes(ab)) ||
				(atk === 'Electric' && ['voltabsorb', 'lightningrod', 'motordrive'].includes(ab)) || (atk === 'Grass' && ab === 'sapsipper')) mult = 0;
			if (ab === 'thickfat' && (atk === 'Fire' || atk === 'Ice')) mult /= 2;
			row.mons.push(mult);
			if (mult === 0) row.immune++; else if (mult > 1) row.weak++; else if (mult < 1) row.resist++;
		}
		return row;
	});
	// speed tiers against the meta's most common spreads
	const meta = loadMeta();
	const tiers = [];
	for (const p of meta.pokemon.slice(0, 40)) {
		const sp = dex.species.get(p.species);
		if (!sp.exists) continue;
		const spread = p.spreads[0] ? p.spreads[0][0] : {};
		const nature = p.natures[0] ? p.natures[0][0] : 'Serious';
		const item = p.items[0] ? p.items[0][0] : '';
		const set = { species: p.species, evs: spread, nature, item };
		const form = megaSpecies(set) || sp;
		tiers.push({ species: form.name, speed: statValue(form, set, 'spe'), scarf: item === 'Choice Scarf', meta: true, usage: p.weighted_usage });
	}
	for (const m of mons) tiers.push({ species: m.form.name, speed: m.speed, scarf: m.set.item === 'Choice Scarf', mine: true });
	tiers.sort((a, b) => b.speed - a.speed);
	return {
		mons: mons.map(m => ({ species: m.species.name, form: m.form.name, types: m.types, ability: m.ability, stats: m.stats,
			item: m.set.item || '', nature: m.set.nature || '', spe_sp: (m.set.evs && m.set.evs.spe) || 0 })),
		defensive, speed_tiers: tiers,
	};
}

// ------------------------------------------------------------------ meta ranking (round robin)
/**
 * Simulated ranking. The `teams` heaviest legal teams are ranked; each one plays EVERY legal team of the pool,
 * and its win rate is the average weighted by each opponent's meta weight. Games are shared out by weight
 * (heavy opponents get more games, every opponent at least one): `games` is the average per opponent.
 */
function rankPlan(opts = {}) {
	const meta = loadMeta();
	const all = meta.teams.filter(isLegal);
	const K = Math.max(1, Math.min(opts.teams || 50, all.length));
	const avg = Math.max(1, opts.games || 2);
	const W = all.reduce((a, t) => a + t.weight, 0);
	const per = all.map(t => Math.max(1, Math.min(avg * 6, Math.round(avg * all.length * t.weight / W))));
	const tasks = [];
	for (let i = 0; i < K; i++) {
		for (let j = 0; j < all.length; j++) {
			if (j === i || (j < K && j < i)) continue; // a pair of two ranked teams is played once, counted for both
			tasks.push([i, j, j < K ? Math.max(per[i], per[j]) : per[j]]);
		}
	}
	return { all, K, avg, tasks, games: tasks.reduce((a, t) => a + t[2], 0) };
}

async function rankMeta(pool, opts = {}, progress = () => {}) {
	const { all, K, avg, tasks, games } = rankPlan(opts);
	const t0 = Date.now();
	const wr = all.slice(0, K).map(() => ({ w: 0, ww: 0, games: 0 }));
	let done = 0, played = 0;
	await Promise.all(tasks.map(async ([i, j, n], k) => {
		const res = await pool.series(all[i].paste, all[j].paste, n, 50000 + k * 31);
		const r = res.reduce((a, g) => a + g.win, 0) / res.length;
		wr[i].w += all[j].weight; wr[i].ww += all[j].weight * r; wr[i].games += n;
		if (j < K) { wr[j].w += all[i].weight; wr[j].ww += all[i].weight * (1 - r); wr[j].games += n; }
		done++; played += n;
		if (done % 20 === 0 || done === tasks.length) progress(played / games, `${played.toLocaleString('en')}/${games.toLocaleString('en')} games`);
	}));
	const meta = loadMeta();
	const ranking = all.slice(0, K).map((t, i) => ({ id: t.id, label: t.label, species: t.species, items: t.items, player: t.player, event: t.event,
		rank: t.rank, meta_rank: t.meta_rank, share: t.meta_share, win_rate: wr[i].ww / wr[i].w, games: wr[i].games, paste: t.paste }))
		.sort((a, b) => b.win_rate - a.win_rate);
	const out = { built: new Date().toISOString(), meta_built: meta.built, teams: K, opponents: all.length, games_avg: avg,
		games_total: games, seconds: (Date.now() - t0) / 1000, ranking };
	fs.writeFileSync(path.join(ROOT, 'data', 'ranking.json'), JSON.stringify(out, null, 1));
	return out;
}

// ------------------------------------------------------------------ evolve
function clone(sets) { return JSON.parse(JSON.stringify(sets)); }
function fmtSpread(evs) { return STATS.filter(s => evs && evs[s]).map(s => `${evs[s]} ${{ hp: 'HP', atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe' }[s]}`).join(' / ') || 'none'; }
function pick(arr, rng) { return arr[Math.floor(rng() * arr.length)]; }

function setFromMeta(p) {
	const moves = p.moves.slice(0, 4).map(m => m[0]);
	return { species: p.species, name: '', item: p.items[0]?.[0] || '', ability: p.abilities[0]?.[0] || '', nature: p.natures[0]?.[0] || 'Serious',
		moves, evs: Object.assign({ hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, p.spreads[0]?.[0] || {}), level: 50 };
}

// sets no player would build: a Choice item locks into one move, so Protect-type moves are wasted; Assault Vest forbids status moves
const PROTECTS = new Set(['protect', 'detect', 'spikyshield', 'kingsshield', 'banefulbunker', 'silktrap', 'burningbulwark', 'obstruct', 'maxguard', 'endure']);
function nonsenseSet(s) {
	const item = dex.items.get(s.item || '').id;
	const moves = (s.moves || []).map(m => dex.moves.get(m));
	if (['choicescarf', 'choiceband', 'choicespecs'].includes(item) && moves.some(m => PROTECTS.has(m.id))) return true;
	if (item === 'assaultvest' && moves.some(m => m.category === 'Status')) return true;
	return false;
}

function mutations(sets, rng, max = 40) {
	const meta = loadMeta();
	const bySpecies = Object.fromEntries(meta.pokemon.map(p => [p.species, p]));
	const out = [];
	const items = new Set(sets.map(s => s.item));
	const species = new Set(sets.map(s => dex.species.get(s.species).baseSpecies));
	sets.forEach((s, i) => {
		const p = bySpecies[s.species] || bySpecies[dex.species.get(s.species).name];
		// replace this Pokémon with a meta Pokémon (its most common set)
		for (const cand of meta.pokemon.slice(0, 35)) {
			const base = dex.species.get(cand.species).baseSpecies;
			if (species.has(base)) continue;
			const ns = setFromMeta(cand);
			if (items.has(ns.item) && ns.item !== s.item) {
				const alt = cand.items.map(x => x[0]).find(it => !items.has(it) || it === s.item);
				if (!alt) continue;
				ns.item = alt;
			}
			const t = clone(sets); t[i] = ns;
			out.push({ sets: t, kind: 'pokemon', desc: `Replace ${s.species} with ${cand.species} (${ns.item}, ${ns.nature}, ${ns.moves.join(' / ')})` });
		}
		if (!p) return;
		for (const [it] of p.items) {
			if (it === s.item || (items.has(it) && it)) continue;
			const t = clone(sets); t[i].item = it;
			out.push({ sets: t, kind: 'item', desc: `${s.species}: ${s.item || 'no item'} → ${it}` });
		}
		for (const [mv] of p.moves) {
			if (s.moves.includes(mv)) continue;
			for (let k = 0; k < s.moves.length; k++) {
				const t = clone(sets); t[i].moves[k] = mv;
				out.push({ sets: t, kind: 'move', desc: `${s.species}: ${s.moves[k]} → ${mv}` });
			}
		}
		for (const [nat] of p.natures) {
			if (nat === s.nature) continue;
			const t = clone(sets); t[i].nature = nat;
			out.push({ sets: t, kind: 'nature', desc: `${s.species}: ${s.nature} → ${nat} nature` });
		}
		for (const [sp] of p.spreads) {
			const evs = Object.assign({ hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, sp);
			if (STATS.every(st => (s.evs[st] || 0) === evs[st])) continue;
			const t = clone(sets); t[i].evs = evs;
			out.push({ sets: t, kind: 'spread', desc: `${s.species}: stat points ${fmtSpread(s.evs)} → ${fmtSpread(evs)}` });
		}
		// local stat point shifts (4 or 8 points from one stat to another; 66 total, 32 max per stat)
		for (let k = 0; k < 4; k++) {
			const from = pick(STATS.filter(st => (s.evs[st] || 0) >= 4), rng), to = pick(STATS.filter(st => (s.evs[st] || 0) <= 28), rng);
			if (!from || !to || from === to) continue;
			const amount = Math.min(pick([4, 8], rng), s.evs[from], 32 - (s.evs[to] || 0));
			const t = clone(sets); t[i].evs = Object.assign({}, s.evs); t[i].evs[from] -= amount; t[i].evs[to] = (t[i].evs[to] || 0) + amount;
			out.push({ sets: t, kind: 'spread', desc: `${s.species}: ${amount} stat points ${from.toUpperCase()} → ${to.toUpperCase()} (${fmtSpread(t[i].evs)})` });
		}
	});
	// keep a varied, capped sample: every kind is represented
	const byKind = {};
	for (const m of out) if (!m.sets.some(nonsenseSet)) (byKind[m.kind] = byKind[m.kind] || []).push(m);
	for (const k in byKind) byKind[k].sort(() => rng() - 0.5);
	const quota = { pokemon: 0.3, item: 0.15, move: 0.3, nature: 0.1, spread: 0.15 };
	const chosen = [];
	for (const k in quota) chosen.push(...(byKind[k] || []).slice(0, Math.ceil(max * quota[k])));
	return chosen.slice(0, max);
}

async function evalSets(pool, sets, opps, gamesPer, seed) {
	const rs = await Promise.all(opps.map((o, k) => pool.series(sets, o.paste, gamesPer, seed + k * 7919)));
	let w = 0, ww = 0, n = 0;
	rs.forEach((games, k) => {
		const r = games.reduce((a, g) => a + g.win, 0) / games.length;
		w += opps[k].weight; ww += opps[k].weight * r; n += games.length;
	});
	return { wr: ww / w, n };
}

async function evolveTeam(pool, paste, opts = {}, progress = () => {}) {
	let rngState = opts.seed || 12345;
	const rng = () => { rngState = (rngState * 1103515245 + 12345) % 2147483648; return rngState / 2147483648; };
	let current = toSets(paste).map(s => Object.assign({ evs: {} }, s, { evs: Object.assign({ hp: 0, atk: 0, def: 0, spa: 0, spd: 0, spe: 0 }, s.evs || {}) }));
	const opps = opponents(opts.opponents || 30);
	const generations = opts.generations || 4;
	const history = [];
	const baseSeed = 900000;
	progress(0, 'Measuring your team');
	let base = await evalSets(pool, current, opps, opts.baseGames || 16, baseSeed);
	const start = base.wr;
	// opts.deadline (ms timestamp, GitHub's run time limit): no new generation that would not finish before it
	const tLoop = Date.now();
	let stopped = null;
	// changes already confirmed and refused against the current team: the confirmation games are always the same
	// (same seeds), so testing one again would give the same number and waste a generation. Cleared when a change is kept.
	let refused = new Set();
	for (let gen = 1; gen <= generations; gen++) {
		if (opts.deadline && gen > 1 && Date.now() + 1.3 * (Date.now() - tLoop) / (gen - 1) > opts.deadline) {
			stopped = { after: gen - 1, asked: generations, reason: 'time limit' };
			break;
		}
		const cands = mutations(current, rng, opts.candidates || 40).filter(c => !refused.has(c.desc) && validate(c.sets).length === 0);
		progress((gen - 1) / generations, `Generation ${gen}: testing ${cands.length} changes`);
		// successive halving: many candidates on few games, the best ones on more games
		let pool1 = await Promise.all(cands.map(async c => ({ c, r: await evalSets(pool, c.sets, opps, 2, baseSeed + gen * 100) })));
		pool1.sort((a, b) => b.r.wr - a.r.wr);
		let survivors = pool1.slice(0, 8);
		progress((gen - 0.6) / generations, `Generation ${gen}: ${survivors.length} best changes, more games`);
		survivors = await Promise.all(survivors.map(async s => {
			const r2 = await evalSets(pool, s.c.sets, opps, 6, baseSeed + gen * 100 + 50);
			return { c: s.c, r: { wr: (s.r.wr * 2 + r2.wr * 6) / 8, n: s.r.n + r2.n } };
		}));
		survivors.sort((a, b) => b.r.wr - a.r.wr);
		const finals = survivors.slice(0, 3);
		progress((gen - 0.3) / generations, `Generation ${gen}: confirming the top 3`);
		const confirmed = await Promise.all(finals.map(async s => {
			const r3 = await evalSets(pool, s.c.sets, opps, opts.baseGames || 16, baseSeed); // same seeds as the baseline
			return { c: s.c, wr: r3.wr, n: r3.n };
		}));
		confirmed.sort((a, b) => b.wr - a.wr);
		const best = confirmed[0];
		const se = Math.sqrt(0.25 / best.n + 0.25 / base.n), bar = Math.max(0.01, 1.2 * se);
		let accepted = best && best.wr - base.wr > bar, second = null;
		// a promising change just under the bar gets a second look on new games (the same new games for the current
		// team and the change), and both looks are pooled: twice the games, so a smaller real gain can pass
		if (best && !accepted && best.wr - base.wr > bar / 2) {
			progress((gen - 0.1) / generations, `Generation ${gen}: second look at ${best.c.desc}`);
			const s2 = baseSeed + 500000 + gen * 1000;
			const [a, b] = await Promise.all([evalSets(pool, current, opps, opts.baseGames || 16, s2), evalSets(pool, best.c.sets, opps, opts.baseGames || 16, s2)]);
			const gain = ((best.wr - base.wr) * best.n + (b.wr - a.wr) * b.n) / (best.n + b.n);
			const se2 = Math.sqrt(0.25 / (best.n + b.n) + 0.25 / (base.n + a.n));
			second = { gain: b.wr - a.wr, pooled: gain };
			accepted = b.wr > a.wr && gain > Math.max(0.01, 1.2 * se2);
		}
		confirmed.forEach(x => { if (!(accepted && x === best)) refused.add(x.c.desc); });
		history.push({ generation: gen, tested: cands.length, best: best ? best.c.desc : null, kind: best?.c.kind,
			before: base.wr, after: best ? best.wr : base.wr, accepted, second,
			runners_up: confirmed.slice(1).map(x => ({ desc: x.c.desc, win_rate: x.wr })) });
		if (accepted) { current = best.c.sets; base = { wr: best.wr, n: best.n }; refused = new Set(); }
	}
	// independent check on fresh games: the search picks the luckiest changes, so its own numbers run high
	const original = toSets(paste);
	let verified = null;
	if (history.some(h => h.accepted)) {
		progress(0.97, 'Checking the result on new games');
		const vg = Math.max(12, Math.round((opts.baseGames || 16) * 1.5));
		const [v0, v1] = await Promise.all([evalSets(pool, original, opps, vg, 4242000), evalSets(pool, current, opps, vg, 4242000)]);
		verified = { start: v0.wr, final: v1.wr, games: v0.n };
	}
	progress(1, 'Done');
	return { start_win_rate: start, final_win_rate: base.wr, verified, history, paste: Teams.export(current), opponents: opps.length, stopped };
}

module.exports = {
	nonsenseSet,
	rankPlan, testTeam, rankMeta, evolveTeam, staticReport, loadMeta, validate };
