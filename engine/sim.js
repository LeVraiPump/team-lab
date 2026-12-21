'use strict';
/**
 * Plays games between two teams with the Pokémon Showdown simulator, in-process (no server, no network).
 * Used directly or from worker threads (engine/pool.js).
 */
const path = require('path');
const PS = path.join(__dirname, '..', 'vendor', 'pokemon-showdown', 'dist', 'sim');
const { Battle, Teams, TeamValidator, Dex, PRNG } = require(PS);
const { Bot } = require('./bot');

const FORMAT = require('../config.json').format;

/*
 * Speed-up of Showdown's event system, without changing its behaviour: getCallback (a third of the engine's time)
 * looks up a handler on an effect object, and most lookups miss, which walks the whole prototype chain.
 * Static effects (abilities, items, conditions, formats...) never change, so the answer is cached per effect.
 * Moves are left out: a move in use gets handlers assigned during the turn.
 */
{
	const CB = new WeakMap();
	const original = Battle.prototype.getCallback;
	Battle.prototype.getCallback = function (target, effect, name) {
		if (name === 'onSwitchIn' || !effect || effect.effectType === 'Move') return original.call(this, target, effect, name);
		let m = CB.get(effect);
		if (!m) { m = new Map(); CB.set(effect, m); }
		let cb = m.get(name);
		if (cb === undefined) { cb = effect[name]; m.set(name, cb === undefined ? null : cb); }
		return cb === null ? undefined : cb;
	};
}
const fs = require('fs');
const PARAMS_PATH = path.join(__dirname, '..', 'data', 'bot_params.json');
const MODEL_PATH = path.join(__dirname, '..', 'data', 'preview_model.json');
let paramsCache = null, paramsMtime = -1, paramsChecked = 0, modelMtime = -2;
/** Tuned AI weights (engine/train.js), re-read when the file changes (checked at most every 2 s, not every game). */
function tunedParams() {
	const now = Date.now();
	if (now - paramsChecked < 2000) return paramsCache;
	paramsChecked = now;
	let m = 0;
	try { m = fs.statSync(PARAMS_PATH).mtimeMs; } catch (e) { paramsCache = null; paramsMtime = -1; return null; }
	if (m !== paramsMtime) {
		try { paramsCache = JSON.parse(fs.readFileSync(PARAMS_PATH, 'utf8')).params; } catch (e) { paramsCache = null; }
		paramsMtime = m;
		modelMtime = -2;
	}
	// learned team preview (engine/distill.js): part of the AI as soon as the file exists
	let mm = -1;
	try { mm = fs.statSync(MODEL_PATH).mtimeMs; } catch (e) {}
	if (mm !== modelMtime) {
		modelMtime = mm;
		let model = null;
		try { if (mm >= 0) model = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8')); } catch (e) {}
		if (paramsCache || model) paramsCache = Object.assign({}, paramsCache || {}, { preview_model: model || undefined });
		if (paramsCache && !model) delete paramsCache.preview_model;
	}
	return paramsCache;
}

function toSets(team) {
	if (Array.isArray(team)) return team;
	const sets = Teams.import(team);
	if (!sets || !sets.length) throw new Error('Could not read the team paste');
	for (const s of sets) s.level = 50;
	return sets;
}

/** Problems with a team for the format, [] when legal. */
function validate(team) {
	const sets = toSets(team);
	const v = TeamValidator.get(FORMAT);
	return v.validateTeam(sets) || [];
}

function seedFrom(n) {
	// PRNG seeds: four 16-bit numbers (older builds) or a 'sodium,<hex>' string (newer builds)
	const r = [];
	let x = (n * 2654435761) >>> 0;
	for (let i = 0; i < 4; i++) { x = (x * 1103515245 + 12345) >>> 0; r.push(x & 0xffff); }
	return r;
}

function mulberry(seed) {
	let a = seed >>> 0;
	return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/**
 * Play one game. Returns { winner: 0 | 1 | null, turns, brought: [[species...],[species...]], left: [n, n], faints }.
 */
function playGame(teamA, teamB, seed = Math.floor(Math.random() * 1e9), opts = {}) {
	const rng = mulberry(seed);
	const base = opts.params ? null : tunedParams();
	let pa = opts.params ? opts.params[0] : base, pb = opts.params ? opts.params[1] : base;
	if (opts.ai) { pa = Object.assign({}, pa, opts.ai); pb = Object.assign({}, pb, opts.ai); } // e.g. { preview_sims: 60 }: see SMART_AI
	const picks = opts.picks || [null, null], leads = opts.leads || [null, null]; // leads: [[i, j] | null, ...] forced lead slots
	const bots = [new Bot({ rng, params: pa, temperature: opts.temperature, pick: picks[0], lead: leads[0] }), new Bot({ rng, params: pb, temperature: opts.temperature, pick: picks[1], lead: leads[1] })];
	let battle;
	try {
		battle = new Battle({ formatid: FORMAT, seed: seedFrom(seed) });
	} catch (e) {
		battle = new Battle({ formatid: FORMAT });
	}
	battle.setPlayer('p1', { name: 'A', team: toSets(teamA) });
	battle.setPlayer('p2', { name: 'B', team: toSets(teamB) });
	const maxTurns = opts.maxTurns || 60;
	let guard = 0;
	let leadsSeen = null; // the two Pokémon each side sent out first (side.pokemon is reordered by switches)
	while (!battle.ended && battle.turn <= maxTurns && guard++ < 1000) {
		if (!leadsSeen && battle.turn >= 1) leadsSeen = battle.sides.map(side => side.active.filter(Boolean).map(p => p.baseSpecies.name));
		let progressed = false;
		for (let s = 0; s < 2; s++) {
			const side = battle.sides[s];
			const req = side.activeRequest;
			if (!req || req.wait || side.isChoiceDone()) continue;
			let choice = null;
			try { choice = bots[s].choose(battle, side); } catch (e) { choice = null; if (opts.debug) console.error(e); }
			let ok = false;
			if (choice) {
				try { ok = battle.choose(side.id, choice); } catch (e) { ok = false; if (opts.debug) console.error(e.stack); }
			}
			if (!ok) {
				if (opts.debug) console.error(`bad choice "${choice}" on turn ${battle.turn}: ${side.choice?.error}`);
				try { side.choice.error = ''; side.clearChoice?.(); } catch (e) {}
				try { side.autoChoose(); if (battle.allChoicesDone()) battle.commitChoices(); ok = true; } catch (e) {}
			}
			progressed = progressed || ok;
		}
		if (!progressed) break;
	}
	const brought = battle.sides.map(side => side.pokemon.slice(0, battle.ruleTable.pickedTeamSize || 4).map(p => p.baseSpecies.name));
	const left = battle.sides.map(side => side.pokemon.slice(0, battle.ruleTable.pickedTeamSize || 4).filter(p => !p.fainted).length);
	let winner = null;
	if (battle.ended) winner = battle.winner === 'A' ? 0 : battle.winner === 'B' ? 1 : null;
	else if (left[0] !== left[1]) winner = left[0] > left[1] ? 0 : 1; // turn limit: more Pokémon left wins
	const mega = battle.sides.map(side => side.pokemon.find(p => p.species.isMega)?.species.name || null);
	return { winner, turns: battle.turn, brought, left, mega, lead: leadsSeen || [[], []], ...(opts.returnLog ? { log: battle.log } : {}) };
}

/**
 * One game with per-Pokémon detail, for the matchup analysis. opts.leads = [[i, j] | null, [k, l] | null] forces team slots as leads
 * (the AI picks the two in the back). Returns { winner, turns, mons: [[...6], [...6]] } where each Pokémon has
 * { brought, lead, fainted, hp (0-1 left), dmg (sum of foe HP fractions taken by its moves), kos, mega }.
 */
function playDetailed(teamA, teamB, seed, opts = {}) {
	const rng = mulberry(seed);
	const P = Object.assign({}, opts.params || tunedParams(), opts.ai || {});
	const leads = opts.leads || [null, null];
	const bots = [new Bot({ rng, params: P, lead: leads[0] }), new Bot({ rng, params: P, lead: leads[1] })];
	const sets = [toSets(teamA), toSets(teamB)];
	const battle = new Battle({ formatid: FORMAT, seed: seedFrom(seed) });
	battle.setPlayer('p1', { name: 'A', team: sets[0] });
	battle.setPlayer('p2', { name: 'B', team: sets[1] });
	let guard = 0;
	while (!battle.ended && battle.turn <= 60 && guard++ < 1000) {
		let progressed = false;
		for (let s = 0; s < 2; s++) {
			const side = battle.sides[s], req = side.activeRequest;
			if (!req || req.wait || side.isChoiceDone()) continue;
			let ok = false;
			try { const c = bots[s].choose(battle, side); ok = !!c && battle.choose(side.id, c); } catch (e) { ok = false; }
			if (!ok) { try { side.choice.error = ''; side.clearChoice?.(); side.autoChoose(); if (battle.allChoicesDone()) battle.commitChoices(); ok = true; } catch (e) {} }
			progressed = progressed || ok;
		}
		if (!progressed) break;
	}
	// the slot of each battle Pokémon in the submitted team (team preview reorders side.pokemon)
	const slotOf = battle.sides.map((side, si) => {
		const used = new Set(), map = new Map();
		for (const p of side.pokemon) {
			const i = sets[si].findIndex((st, k) => !used.has(k) && Dex.species.get(st.species).name === Dex.species.get(p.set.species).name);
			used.add(i); map.set(p.name, i);
		}
		return map;
	});
	const picked = battle.ruleTable.pickedTeamSize || 4;
	const mons = battle.sides.map((side, si) => sets[si].map(() => ({ brought: 0, lead: 0, fainted: 0, hp: 0, dmg: 0, kos: 0, mega: 0, moves: {} })));
	// what each side did on turns 1 and 2: [{ t, slot, act, target }]
	const acts = [[], []];
	let turn = 0;
	battle.sides.forEach((side, si) => side.pokemon.slice(0, picked).forEach((p, k) => {
		const m = mons[si][slotOf[si].get(p.name)];
		m.brought = 1; m.fainted = p.fainted ? 1 : 0; m.hp = p.fainted ? 0 : p.hp / p.maxhp; m.mega = p.species.isMega ? 1 : 0;
	}));
	// credit damage and KOs to the Pokémon whose move caused them (exact HP lines follow "|split|")
	const who = id => { const m = id.match(/^p([12])[ab]?: (.+)$/); return m ? { side: +m[1] - 1, name: m[2] } : null; };
	const hp = new Map();
	let mover = null, lastHitBy = new Map(), started = false, movedThisTurn = false;
	const L = battle.log;
	for (let i = 0; i < L.length; i++) {
		const line = L[i];
		const exact = i > 0 && L[i - 1].startsWith('|split|');
		const f = line.split('|');
		if (f[1] === 'turn') { started = true; turn = +f[2]; movedThisTurn = false; }
		if (!started && f[1] === 'switch' && exact) { const u = who(f[2]); const slot = slotOf[u.side].get(u.name); if (slot != null && slot >= 0) mons[u.side][slot].lead = 1; }
		if (f[1] === 'move') {
			mover = who(f[2]); movedThisTurn = true;
			const slot = mover ? slotOf[mover.side].get(mover.name) : null;
			if (slot != null && slot >= 0 && !/\[from\]/.test(line)) {
				const mv = f[3], m = mons[mover.side][slot];
				m.moves[mv] = (m.moves[mv] || 0) + 1;
				if (turn >= 1 && turn <= 2) {
					const tg = f[4] ? who(f[4]) : null;
					let target = '';
					if (/\[spread\]/.test(line)) target = 'spread';
					else if (tg && tg.side !== mover.side) { const ts = slotOf[tg.side].get(tg.name); target = ts != null && ts >= 0 ? sets[tg.side][ts].species : ''; }
					else if (tg && tg.name !== mover.name) target = 'ally';
					acts[mover.side].push({ t: turn, slot, act: mv, target });
				}
			}
		}
		else if (f[1] === '-mega' && turn >= 1 && turn <= 2) { const u = who(f[2]); const slot = u && slotOf[u.side].get(u.name); if (slot != null && slot >= 0) acts[u.side].push({ t: turn, slot, act: 'Mega', target: '' }); }
		else if (f[1] === 'switch' && started && turn >= 1 && turn <= 2 && exact && !movedThisTurn) { // switches go first: later ones replace a fainted Pokémon
			const u = who(f[2]); const slot = u && slotOf[u.side].get(u.name);
			if (slot != null && slot >= 0) acts[u.side].push({ t: turn, slot, act: 'Switch in', target: '' });
		}
		else if ((f[1] === 'switch' || f[1] === 'drag') && exact) { const u = who(f[2]); const [c, mx] = f[4].split(' ')[0].split('/').map(Number); hp.set(u.side + u.name, { c, mx }); }
		else if ((f[1] === '-damage' || f[1] === '-heal') && exact) {
			const u = who(f[2]); if (!u) continue;
			const k = u.side + u.name, h = hp.get(k);
			const now = f[3].startsWith('0') ? 0 : Number(f[3].split('/')[0]);
			if (h) {
				if (f[1] === '-damage' && !f[4] && mover && mover.side !== u.side) {
					const slot = slotOf[mover.side].get(mover.name);
					if (slot != null && slot >= 0) mons[mover.side][slot].dmg += Math.max(0, h.c - now) / h.mx;
					lastHitBy.set(k, mover);
				} else if (f[1] === '-damage') lastHitBy.delete(k);
				h.c = now;
			}
		} else if (f[1] === 'faint') {
			const u = who(f[2]); const by = u && lastHitBy.get(u.side + u.name);
			if (by && by.side !== u.side) { const slot = slotOf[by.side].get(by.name); if (slot != null && slot >= 0) mons[by.side][slot].kos++; }
		} else if (f[1] === 'turn' || f[1] === 'upkeep') mover = null;
	}
	const left = battle.sides.map(side => side.pokemon.slice(0, picked).filter(p => !p.fainted).length);
	let winner = null;
	if (battle.ended) winner = battle.winner === 'A' ? 0 : battle.winner === 'B' ? 1 : null;
	else if (left[0] !== left[1]) winner = left[0] > left[1] ? 0 : 1;
	return { winner, turns: battle.turn, mons, acts };
}

/** Play n games of A vs B, alternating sides. Returns per-game summaries from A's point of view. */
function playSeries(teamA, teamB, n, seed0 = Math.floor(Math.random() * 1e9), opts = {}) {
	const a = toSets(teamA), b = toSets(teamB);
	const games = [];
	for (let i = 0; i < n; i++) {
		const swap = i % 2 === 1;
		const o = !swap ? opts : { ...opts, ...(opts.leads ? { leads: [opts.leads[1], opts.leads[0]] } : {}), ...(opts.picks ? { picks: [opts.picks[1], opts.picks[0]] } : {}) };
		const r = swap ? playGame(b, a, seed0 + i, o) : playGame(a, b, seed0 + i, o);
		const flip = x => swap ? [x[1], x[0]] : x;
		games.push({
			win: r.winner === null ? 0.5 : (swap ? (r.winner === 1 ? 1 : 0) : (r.winner === 0 ? 1 : 0)),
			turns: r.turns, brought: flip(r.brought), left: flip(r.left), mega: flip(r.mega), lead: flip(r.lead),
		});
	}
	return games;
}

/**
 * Duel between two AI settings on the same pair of teams, played twice with the teams swapped and the same seed,
 * so team strength and luck cancel out. Returns the challenger's score (0, 0.5 or 1 per game).
 */
function playDuel(teamX, teamY, challenger, champion, seed) {
	const x = toSets(teamX), y = toSets(teamY);
	const g1 = playGame(x, y, seed, { params: [challenger, champion] });
	const g2 = playGame(y, x, seed, { params: [challenger, champion] });
	const sc = r => r.winner === null ? 0.5 : r.winner === 0 ? 1 : 0;
	return [sc(g1), sc(g2)];
}

/**
 * Stronger AI (Matchup option "Deep"): team preview by simulation (60 quick games) and a search of turns 1-2.
 * Measured 2026-12-16 on meta pairs: preview alone wins 69% against the normal AI, the search adds 55% on top.
 * But it predicts real tournament matches no better (accuracy 50-51% vs 53%, 600-1500 matches), so the normal AI
 * stays the default everywhere.
 */
const DEEP_AI = { preview_sims: 60, search_turns: 2 };
const SMART_AI = {}; // settings added to the analyses people read (Test your team, Matchup): none for now

/** True when every Pokémon of the team is one the simulator knows (a source may spell a form its own way). */
function knownSpecies(team) {
	try { const sets = toSets(team); return sets.length > 0 && sets.every(st => Dex.species.get(st.species).exists); } catch (e) { return false; }
}

module.exports = { knownSpecies, SMART_AI, DEEP_AI, playGame, playSeries, playDuel, playDetailed, validate, toSets, tunedParams, seedFrom, Battle, PRNG, Teams, Dex, FORMAT };
