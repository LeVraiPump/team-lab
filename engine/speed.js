'use strict';
/**
 * Speed tiers of every Pokémon legal in the format (Megas as their own rows), Level 50:
 *   Champions stat = base + stat points + 20 (IVs are fixed), nature ×1.1 / ×0.9, Choice Scarf ×1.5 (all rounded down).
 * Each row also carries its meta usage and the speed of its most common meta spread.
 */
const { Dex, FORMAT } = require('./sim');
const { TeamValidator } = require('../vendor/pokemon-showdown/dist/sim');

const dex = Dex.forFormat(FORMAT);
const MAX_SP = 32;
const speedOf = (base, sp, nature) => { // nature: 1 (+Spe), 0 (neutral), -1 (−Spe)
	const v = base + sp + 20;
	return nature > 0 ? Math.floor(v * 1.1) : nature < 0 ? Math.floor(v * 0.9) : v;
};

let legalCache = null;
/** Every species the format allows (validator), plus the Megas whose stone it allows. Cosmetic and in-battle forms are left out. */
function legalSpecies() {
	if (legalCache) return legalCache;
	const v = TeamValidator.get(FORMAT);
	const out = [];
	for (const s of dex.species.all()) {
		if (!s.exists || s.isNonstandard || s.isCosmeticForme) continue;
		if (s.battleOnly && !s.isMega) continue;
		if (s.isMega) {
			const stone = dex.items.get(s.requiredItem || (s.requiredItems || [])[0]);
			if (!stone.exists || stone.isNonstandard) continue;
			const base = dex.species.get(s.battleOnly);
			if (!base.exists || base.isNonstandard) continue;
		}
		const set = { species: s.isMega ? s.battleOnly : s.name, ability: '', moves: ['protect'], level: 50, evs: {}, nature: 'Serious',
			item: s.isMega ? (s.requiredItem || s.requiredItems[0]) : '' };
		set.ability = Object.values(dex.species.get(set.species).abilities)[0];
		const errs = (v.validateSet(set, {}) || []).filter(e => !/protect|move|Stat Points/i.test(e));
		if (errs.length) continue;
		out.push(s);
	}
	legalCache = out;
	return out;
}

function natureSign(name) {
	const n = dex.natures.get(name || 'Serious');
	return n.plus === 'spe' ? 1 : n.minus === 'spe' ? -1 : 0;
}

/** Table rows for the Speed tab. `meta` = data/meta.json (usage, common spreads, items). */
function speedTable(meta) {
	const byName = new Map(meta.pokemon.map(p => [p.species, p]));
	const rows = legalSpecies().map(s => {
		const baseName = s.isMega ? s.battleOnly : s.name;
		const p = byName.get(baseName);
		const stone = s.isMega ? (s.requiredItem || s.requiredItems[0]) : null;
		const items = p ? p.items : [];
		const share = name => { const i = items.find(x => x[0] === name); return i ? i[1] : 0; };
		// usage: the species' pool usage; a Mega gets the part of it that holds its stone, the base form the rest
		const stones = legalSpecies().filter(m => m.isMega && m.battleOnly === s.name).map(m => m.requiredItem || m.requiredItems[0]);
		let usage = null;
		if (p) usage = stone ? p.weighted_usage * share(stone) / 100
			: p.weighted_usage * Math.max(0, 1 - stones.reduce((a, st) => a + share(st), 0) / 100);
		const b = s.baseStats.spe;
		const row = {
			name: s.name, base_species: baseName, sprite: s.spriteid, base_sprite: dex.species.get(baseName).spriteid,
			types: s.types, mega: !!s.isMega, stone, base: b,
			max: speedOf(b, MAX_SP, 1), neutral: speedOf(b, MAX_SP, 0), zero: speedOf(b, 0, 0), min: speedOf(b, 0, -1),
			scarf: stone ? null : Math.floor(speedOf(b, MAX_SP, 1) * 1.5),
			usage: usage == null ? null : Math.round(usage * 100) / 100,
			scarf_use: stone || !p ? null : share('Choice Scarf'),
			common: null,
		};
		if (p && p.spreads && p.spreads[0]) {
			const sp = (p.spreads[0][0] || {}).spe || 0, nat = p.natures[0] ? p.natures[0][0] : 'Serious';
			row.common = { speed: speedOf(b, sp, natureSign(nat)), sp, nature: nat };
		}
		return row;
	});
	return { rows, max_sp: MAX_SP, built: meta.built };
}

/** Base stats of a species and of each Mega its stone allows in the format (Pokémon tab detail). */
function speciesStats(name) {
	const s = dex.species.get(name);
	if (!s.exists) return null;
	const info = x => ({ name: x.name, types: x.types, stats: x.baseStats, bst: Object.values(x.baseStats).reduce((a, b) => a + b, 0),
		abilities: Object.values(x.abilities).filter(Boolean) });
	const megas = legalSpecies().filter(x => x.isMega && x.battleOnly === s.name)
		.map(x => ({ ...info(x), stone: dex.items.get(x.requiredItem || (x.requiredItems || [])[0]).name }));
	return { ...info(s), megas };
}

module.exports = { speedTable, speedOf, legalSpecies, natureSign, speciesStats };
