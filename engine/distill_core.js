'use strict';
/**
 * Worker side of the learned team preview training (engine/distill.js): builds a battle at team preview and returns
 * the per-Pokémon facts the model reads, plus the answer of a teacher.
 *   label: the deep AI's team preview (60 quick games per side) for both sides of a team pair
 *   feat:  facts for a real game (a public replay), whose players' choices are the answer
 */
const { Battle, toSets, FORMAT, seedFrom, Teams } = require('./sim');
const { Bot } = require('./bot');
const PM = require('./preview_model');

function mulberry(seed) {
	let a = seed >>> 0;
	return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// numbers rounded to 3 decimals: the training data stays small (it is kept in git)
const compact = rows => PM.packRows(rows);

function previewBattle(a, b, seed) {
	let battle;
	try { battle = new Battle({ formatid: FORMAT, seed: seedFrom(seed) }); } catch (e) { battle = new Battle({ formatid: FORMAT }); }
	battle.setPlayer('p1', { name: 'A', team: toSets(a) });
	battle.setPlayer('p2', { name: 'B', team: toSets(b) });
	return battle;
}

/** { a, b, seed, params } -> [{ rows, four, lead }, { ... }] (side A, side B) */
function label(task) {
	const battle = previewBattle(task.a, task.b, task.seed);
	const out = [];
	for (let s = 0; s < 2; s++) {
		const side = battle.sides[s];
		if (side.pokemon.length <= 4) continue;
		const bot = new Bot({ rng: mulberry(task.seed * 2 + s), params: Object.assign({}, task.params || {}, { preview_sims: task.sims || 60, search_turns: 0 }) });
		const rows = compact(PM.monFeatures(bot, battle, side));
		const pick = PM.parsePick(bot.teamPreview(battle, side));
		out.push({ rows, four: pick.four, lead: pick.lead });
	}
	return out;
}

/** Matches a species name seen in a replay with a team slot (formes: 'Floette-Eternal', Megas already stripped). */
function slotOf(side, name) {
	const n = String(name).toLowerCase();
	let i = side.pokemon.findIndex(p => p.species.name.toLowerCase() === n);
	if (i < 0) i = side.pokemon.findIndex(p => p.baseSpecies.name.toLowerCase() === n || p.species.name.toLowerCase().startsWith(n) || n.startsWith(p.species.name.toLowerCase()));
	return i;
}

/** { teams: [pasteA, pasteB] (spreads filled), brought, leads, sides: [0, 1] } -> [{ side, rows, known, lead }] */
function feat(task) {
	const battle = previewBattle(task.teams[0], task.teams[1], 1);
	const bot = new Bot({ rng: mulberry(1), params: task.params || {} });
	const out = [];
	for (const s of task.sides) {
		const side = battle.sides[s];
		if (side.pokemon.length <= 4) continue;
		const known = task.brought[s].map(n => slotOf(side, n));
		const lead = task.leads[s].map(n => slotOf(side, n));
		if (known.some(i => i < 0) || lead.some(i => i < 0) || known.length > 4) continue;
		out.push({ side: s, rows: compact(PM.monFeatures(bot, battle, side)), known: [...new Set(known)].sort((x, y) => x - y), lead: lead.sort((x, y) => x - y) });
	}
	return out;
}

/** Packed Showdown team (open team sheet) -> paste. */
function unpackToPaste(packed) {
	const sets = Teams.unpack(packed);
	if (!sets) throw new Error('bad team');
	for (const s of sets) { s.level = 50; s.evs = undefined; s.ivs = undefined; }
	return Teams.export(sets);
}

module.exports = { label, feat, unpackToPaste, previewBattle };
