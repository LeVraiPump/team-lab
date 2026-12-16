'use strict';
/**
 * Stat points for open team sheets (no "EVs:" line): the spread players actually use for that Pokémon, taken from the
 * pool teams whose stat points are public (VGCPastes / shared pastes), weighted by team weight. Most specific first:
 *   same species + nature + item  ->  species + nature  ->  species + item  ->  species  ->  a standard spread
 * (standard: 32 in the attacking stat and Speed, or HP + attack under Trick Room natures, or HP + the boosted defence).
 */
const { Teams, Dex, FORMAT } = require('./sim');
const dex = Dex.forFormat(FORMAT);
const STATS = ['hp', 'atk', 'def', 'spa', 'spd', 'spe'];
const LABEL = { hp: 'HP', atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe' };

let cache = null, cacheBuilt = null;
function table(meta) {
	if (cache && cacheBuilt === meta.built) return cache;
	const t = new Map();
	const add = (k, sp, w) => { let m = t.get(k); if (!m) t.set(k, m = new Map()); m.set(sp, (m.get(sp) || 0) + w); };
	for (const team of meta.teams) {
		const o = team.spread_origin || {};
		if (!o.paste || Object.keys(o).length > 1) continue; // only teams whose stat points are all real
		for (const m of team.mons || []) {
			if (!m.spread) continue;
			const sp = JSON.stringify(STATS.map(s => m.spread[s] || 0));
			const w = team.weight || 1, s = m.species, n = m.nature || '', i = m.item || '';
			add(`${s}|${n}|${i}`, sp, w); add(`${s}|${n}|`, sp, w); add(`${s}||${i}`, sp, w); add(`${s}||`, sp, w);
		}
	}
	cache = t; cacheBuilt = meta.built;
	return t;
}

function standardSpread(set) {
	const nat = dex.natures.get(set.nature || 'Serious');
	let phys = 0, spec = 0;
	for (const m of set.moves || []) { const mv = dex.moves.get(m); if (mv.category === 'Physical') phys++; else if (mv.category === 'Special') spec++; }
	const atk = phys >= spec ? 'atk' : 'spa';
	if (nat.minus === 'spe') return { hp: 32, [atk]: 32, def: 2 };
	if (nat.plus === 'def' || nat.plus === 'spd') return { hp: 32, [nat.plus]: 32, [nat.plus === 'def' ? 'spd' : 'def']: 2 };
	return { hp: 2, [atk]: 32, spe: 32 };
}

const LEVELS = [['same nature and item', s => `${s.species}|${s.nature || ''}|${s.item || ''}`], ['same nature', s => `${s.species}|${s.nature || ''}|`],
	['same item', s => `${s.species}||${s.item || ''}`], ['any set', s => `${s.species}||`]];

/** Fills the sets with no stat points. Returns { paste, filled: [{ species, spread, origin, samples }] }. */
function fillSpreads(paste, meta) {
	const sets = Teams.import(paste) || [];
	const t = table(meta);
	const filled = [];
	for (const s of sets) {
		s.level = 50;
		const total = STATS.reduce((a, k) => a + ((s.evs && s.evs[k]) || 0), 0);
		if (total > 0) continue;
		const species = dex.species.get(s.species).name;
		let spread = null, origin = null, samples = 0;
		for (const [label, key] of LEVELS) {
			const m = t.get(key({ ...s, species }));
			if (!m) continue;
			const [sp, w] = [...m.entries()].sort((a, b) => b[1] - a[1])[0];
			spread = Object.fromEntries(STATS.map((k, i) => [k, JSON.parse(sp)[i]]));
			origin = `tournament teams, ${label}`; samples = [...m.values()].reduce((a, b) => a + b, 0);
			break;
		}
		if (!spread) { spread = Object.assign(Object.fromEntries(STATS.map(k => [k, 0])), standardSpread(s)); origin = 'standard spread (never seen in the pool)'; }
		s.evs = Object.assign(Object.fromEntries(STATS.map(k => [k, 0])), spread);
		filled.push({ species, spread: STATS.filter(k => s.evs[k]).map(k => `${s.evs[k]} ${LABEL[k]}`).join(' / '), origin, nature: s.nature || 'Serious', item: s.item || '' });
	}
	return { paste: Teams.export(sets).replace(/ +\n/g, '\n').trim(), sets, filled };
}

module.exports = { fillSpreads, standardSpread };
