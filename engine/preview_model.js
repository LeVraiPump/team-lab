'use strict';
/**
 * Learned team preview ("distilled" AI). Every way to bring 4 of 6 with a lead pair (15 fours x 6 lead pairs = 90
 * choices) gets a score: weights x features of the choice against this foe team, plus a learned bias per species for
 * being brought and for leading. The choice is drawn from softmax(score), so the AI varies like real players do.
 *
 * The weights are learned (engine/distill.js, on GitHub Actions) from two teachers:
 *   - the deep AI's team preview (it tests its candidate fours in quick games against this exact team),
 *   - real players of the Showdown Reg M-D Bo3 ladder (top 100 level), from public replays.
 * The model is data/preview_model.json; without it the bot keeps its hand-written rule.
 */

const WEATHER_SET = { drought: 'sun', drizzle: 'rain', sandstream: 'sand', snowwarning: 'snow', orichalcumpulse: 'sun' };
const WEATHER_MOVE = { sunnyday: 'sun', raindance: 'rain', sandstorm: 'sand', snowscape: 'snow', chillyreception: 'snow' };
const WEATHER_USER = { swiftswim: 'rain', chlorophyll: 'sun', sandrush: 'sand', slushrush: 'snow', solarpower: 'sun', protosynthesis: 'sun', sandforce: 'sand' };
const WEATHER_MOVE_USER = { weatherball: '*', solarbeam: 'sun', solarblade: 'sun', thunder: 'rain', hurricane: 'rain', blizzard: 'snow', auroraveil: 'snow' };

/** Per-Pokémon facts for team preview, from one side's point of view (bot = a Bot, for its damage estimates). */
function monFeatures(bot, battle, side) {
	const foes = side.foe.pokemon;
	const speeds = [];
	const rows = side.pokemon.map(p => {
		let off = 0, def = 0, cover = 0, threat = 0;
		const offv = [], defv = [];
		for (const f of foes) {
			const o = Math.min(1, bot.bestHit(battle, p, f)), d = Math.min(1, bot.bestHit(battle, f, p));
			off += o; def += d; if (o >= 0.9) cover++; if (d >= 0.9) threat++;
			offv.push(o); defv.push(d);
		}
		const n = foes.length || 1;
		const ids = p.moveSlots.map(m => m.id);
		const mega = bot.megaInfo(battle, p);
		const ab = mega ? mega.ability : p.ability;
		let wSet = WEATHER_SET[ab] || null;
		for (const m of ids) if (WEATHER_MOVE[m]) wSet = wSet || WEATHER_MOVE[m];
		let wUse = WEATHER_USER[ab] || null;
		for (const m of ids) if (WEATHER_MOVE_USER[m]) wUse = wUse || WEATHER_MOVE_USER[m];
		const spe = bot.speedOf(p) * (mega ? mega.spe || 1 : 1);
		speeds.push(spe);
		return {
			species: p.species.name, off: off / n, def: def / n, cover: cover / n, threat: threat / n,
			fakeout: ids.includes('fakeout') ? 1 : 0, intimidate: p.ability === 'intimidate' ? 1 : 0,
			tailwind: ids.includes('tailwind') ? 1 : 0, trickroom: ids.includes('trickroom') ? 1 : 0,
			speeddrop: ids.some(m => ['icywind', 'electroweb'].includes(m)) ? 1 : 0,
			redirect: ids.some(m => ['followme', 'ragepowder', 'spotlight'].includes(m)) ? 1 : 0,
			wide: ids.includes('wideguard') ? 1 : 0, mega: mega ? 1 : 0, wset: wSet, wuse: wUse, spe, offv, defv,
		};
	});
	const foeSpe = foes.map(f => bot.speedOf(f)).sort((a, b) => a - b);
	const med = foeSpe[Math.floor(foeSpe.length / 2)] || 100;
	// the hand-written rule's own scores (bot.teamPreview, without its noise): the model starts from them
	const P = bot.P;
	for (const r of rows) {
		r.fast = r.spe > med ? 1 : 0; r.spe = Math.min(2, r.spe / 150);
		r.rule = r.off - P.prev_def * r.def + P.prev_fakeout * r.fakeout + P.prev_intimidate * r.intimidate
			+ P.prev_speedctrl * Math.min(1, r.tailwind + r.trickroom + r.speeddrop) + P.prev_redirect * r.redirect + P.prev_mega * r.mega;
		r.rule_lead = r.rule + (r.fakeout || r.tailwind || r.trickroom ? P.lead_support : 0);
	}
	return rows;
}

/** The 90 choices for a team of n (fewer when n < 6): { four: [i...], lead: [i, j] }. forcedLead restricts them. */
function choices(n, forcedLead) {
	const out = [];
	const pick = Math.min(4, n);
	const rec = (start, acc) => {
		if (acc.length === pick) {
			for (let i = 0; i < acc.length; i++) for (let j = i + 1; j < acc.length; j++) {
				if (forcedLead && !(acc[i] === Math.min(...forcedLead) && acc[j] === Math.max(...forcedLead))) continue;
				out.push({ four: acc.slice(), lead: [acc[i], acc[j]] });
			}
			return;
		}
		for (let k = start; k < n; k++) rec(k + 1, acc.concat(k));
	};
	rec(0, []);
	return out;
}

const FEATS = ['off', 'def', 'cover', 'threat', 'fakeout', 'intimidate', 'speedctrl', 'redirect', 'wide', 'mega_one', 'mega_extra',
	'fakeout_pair', 'lead_off', 'lead_def', 'lead_threat', 'lead_fakeout', 'lead_speedctrl', 'lead_intimidate', 'lead_redirect',
	'lead_mega', 'lead_spe', 'weather_core', 'weather_lead', 'tr_slow', 'tw_fast', 'tr_and_tw',
	'rule_four', 'rule_lead', 'set_cover', 'set_wall', 'set_exposed', 'lead_cover', 'lead_exposed'];
/** Starting weights: the hand-written rule (sharp), nothing else. Training pulls towards these, not towards 0. */
const PRIOR = Object.fromEntries(FEATS.map(f => [f, f === 'rule_four' ? 25 : f === 'rule_lead' ? 5 : 0]));

/** Average over the foes of the best (Math.max) or lowest (Math.min) value among the chosen Pokémon. */
function setStat(list, k, agg) {
	const nf = list[0][k].length;
	let t = 0;
	for (let f = 0; f < nf; f++) { let v = list[0][k][f]; for (let i = 1; i < list.length; i++) v = agg(v, list[i][k][f]); t += v; }
	return t / (nf || 1);
}

/** Feature vector of one choice (same order as FEATS). */
function choiceFeatures(rows, c) {
	const F = c.four.map(i => rows[i]), L = c.lead.map(i => rows[i]);
	const sum = (list, k) => list.reduce((s, r) => s + (r[k] || 0), 0);
	const megas = sum(F, 'mega');
	const sets = new Set(F.map(r => r.wset).filter(Boolean));
	const wcore = F.some(r => r.wuse && (r.wuse === '*' ? sets.size : sets.has(r.wuse))) && sets.size ? 1 : 0;
	const lsets = new Set(L.map(r => r.wset).filter(Boolean));
	const wlead = lsets.size && F.some(r => r.wuse && (r.wuse === '*' || lsets.has(r.wuse))) ? 1 : 0;
	const tr = sum(F, 'trickroom') > 0, tw = sum(F, 'tailwind') > 0;
	const slow = F.filter(r => !r.fast).length, fast = F.filter(r => r.fast).length;
	return [
		sum(F, 'off'), sum(F, 'def'), sum(F, 'cover'), sum(F, 'threat'), Math.min(2, sum(F, 'fakeout')), Math.min(2, sum(F, 'intimidate')),
		Math.min(2, sum(F, 'tailwind') + sum(F, 'trickroom') + sum(F, 'speeddrop')), Math.min(1, sum(F, 'redirect')), Math.min(1, sum(F, 'wide')),
		megas >= 1 ? 1 : 0, Math.max(0, megas - 1), sum(L, 'fakeout') >= 2 ? 1 : 0,
		sum(L, 'off'), sum(L, 'def'), sum(L, 'threat'), sum(L, 'fakeout'), Math.min(1, sum(L, 'tailwind') + sum(L, 'trickroom') + sum(L, 'speeddrop')),
		sum(L, 'intimidate'), sum(L, 'redirect'), sum(L, 'mega'), sum(L, 'spe'),
		wcore, wlead, tr ? slow / 4 : 0, tw ? fast / 4 : 0, tr && tw ? 1 : 0,
		sum(F, 'rule') - 2 * Math.max(0, megas - 1), sum(L, 'rule_lead'), // the rule never brings a second Mega Stone holder if it can avoid it
		setStat(F, 'offv', Math.max), setStat(F, 'defv', Math.min), setStat(F, 'defv', Math.max),
		setStat(L, 'offv', Math.max), setStat(L, 'defv', Math.max),
	];
}

/** Scores of every choice under a model ({ w, bring, lead }). */
function scoreChoices(model, rows, list) {
	const w = model.w, bring = model.bring || {}, lead = model.lead || {};
	return list.map(c => {
		const x = choiceFeatures(rows, c);
		let s = 0;
		for (let k = 0; k < x.length; k++) s += (w[k] || 0) * x[k];
		for (const i of c.four) s += bring[rows[i].species] || 0;
		for (const i of c.lead) s += lead[rows[i].species] || 0;
		return s;
	});
}

/** Team preview answer ('team 3142': leads first) drawn from the model; rng in [0, 1). */
function modelPreview(model, bot, battle, side, forcedLead, rng) {
	const rows = monFeatures(bot, battle, side);
	const list = choices(rows.length, forcedLead);
	const s = scoreChoices(model, rows, list);
	const t = model.temp || 1, mx = Math.max(...s);
	const p = s.map(v => Math.exp((v - mx) / t)), tot = p.reduce((a, b) => a + b, 0);
	let r = rng() * tot, k = 0;
	while (k < p.length - 1 && (r -= p[k]) > 0) k++;
	const c = list[k];
	const back = c.four.filter(i => !c.lead.includes(i));
	return 'team ' + [...c.lead, ...back].map(i => i + 1).join('');
}

/** The best choices of the model (for the deep AI's candidates). */
function topChoices(model, rows, k) {
	const list = choices(rows.length, null), s = scoreChoices(model, rows, list);
	return list.map((c, i) => ({ c, s: s[i] })).sort((a, b) => b.s - a.s).slice(0, k).map(x => x.c);
}

/** 'team 3142' -> { four, lead } (0-based). */
function parsePick(pick) {
	const d = String(pick).replace(/^team /, '').split('').map(c => +c - 1);
	return { four: d.slice(0, 4).sort((a, b) => a - b), lead: d.slice(0, 2).sort((a, b) => a - b) };
}

// compact storage of the per-Pokémon facts (training data kept in git)
const KEYS = ['species', 'off', 'def', 'cover', 'threat', 'fakeout', 'intimidate', 'tailwind', 'trickroom', 'speeddrop', 'redirect', 'wide', 'mega', 'wset', 'wuse', 'spe', 'fast', 'rule', 'rule_lead', 'offv', 'defv'];
const r3 = x => typeof x === 'number' ? Math.round(x * 1000) / 1000 : Array.isArray(x) ? x.map(r3) : x;
const packRows = rows => rows.map(r => KEYS.map(k => r3(r[k])));
const unpackRows = rows => rows.map(a => Array.isArray(a) ? Object.fromEntries(KEYS.map((k, i) => [k, a[i]])) : a);

module.exports = { FEATS, PRIOR, packRows, unpackRows, monFeatures, choices, choiceFeatures, scoreChoices, modelPreview, topChoices, parsePick };
