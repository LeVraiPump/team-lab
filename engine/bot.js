'use strict';
/**
 * Heuristic VGC doubles player for the Pokémon Showdown simulator (Champions, Reg M-D).
 *
 * It plays with open team sheets (species, items, moves and abilities are public in Bo3; stat points are not,
 * but the bot reads the real stats, which is close enough). Each turn it scores every legal action of each
 * active Pokémon (estimated damage as a fraction of the target's HP, KO bonus, speed order, Protect value,
 * speed control, support moves...), scores the pairs of actions together (focus fire, overkill, hitting its
 * own partner with a spread move) and picks a pair with a softmax so games are not all identical.
 */

const PROTECT = new Set(['protect', 'detect', 'spikyshield', 'kingsshield', 'banefulbunker', 'silktrap', 'burningbulwark', 'obstruct', 'maxguard']);
const SETUP = new Set(['swordsdance', 'nastyplot', 'calmmind', 'dragondance', 'coil', 'bulkup', 'quiverdance', 'shellsmash', 'clangoroussoul',
	'bellydrum', 'shiftgear', 'victorydance', 'tailglow', 'irondefense', 'cosmicpower', 'growth', 'workup', 'agility', 'rockpolish',
	'autotomize', 'geomancy', 'filletaway', 'tidyup', 'howl', 'curse', 'amnesia', 'acidarmor', 'barrier', 'cottonguard']);
const HEAL = new Set(['recover', 'roost', 'slackoff', 'softboiled', 'moonlight', 'synthesis', 'morningsun', 'strengthsap', 'shoreup',
	'milkdrink', 'lifedew', 'junglehealing', 'wish', 'rest', 'lunarblessing']);
const SLEEP = new Set(['spore', 'sleeppowder', 'hypnosis', 'sing', 'yawn', 'lovelykiss', 'darkvoid', 'grasswhistle']);
const SCREENS = { reflect: 'reflect', lightscreen: 'lightscreen', auroraveil: 'auroraveil' };
const WEATHER_MOVES = { sunnyday: 'sunnyday', raindance: 'raindance', sandstorm: 'sandstorm', snowscape: 'snowscape', chillyreception: 'snowscape' };
const REDIRECT = new Set(['followme', 'ragepowder', 'spotlight']);
const SPEED_DROP = new Set(['icywind', 'electroweb', 'bulldoze', 'rocktomb', 'mudshot', 'lowsweep', 'scaryface', 'stringshot', 'cottonspore']);
const PIVOT = new Set(['uturn', 'voltswitch', 'flipturn', 'partingshot', 'chillyreception', 'shedtail', 'teleport']);
const IMMUNE_ABILITY = {
	Ground: ['levitate', 'eartheater'], Fire: ['flashfire', 'wellbakedbody'], Water: ['waterabsorb', 'stormdrain', 'dryskin'],
	Electric: ['voltabsorb', 'lightningrod', 'motordrive'], Grass: ['sapsipper'],
};
const ATE = { aerilate: 'Flying', pixilate: 'Fairy', refrigerate: 'Ice', galvanize: 'Electric', dragonize: 'Dragon' };

/** Tunable weights of the AI. engine/train.js tunes them and writes data/bot_params.json (loaded by engine/sim.js). */
const DEFAULTS = {
	temperature: 0.07,      // randomness between good options
	ko_bonus: 0.35,         // extra value for a KO
	speed_drop: 0.08,       // Icy Wind, Electroweb...
	fakeout_base: 0.3, fakeout_threat: 0.25,
	faint_risk: 0.55,       // value kept by an attack when the user may faint before moving
	protect_mult: 0.85,     // Protect value per expected damage avoided
	tailwind_base: 0.45, trickroom_value: 0.85, trickroom_reverse: 0.5,
	redirect_base: 0.15, redirect_threat: 0.5, helping_hand: 0.35,
	setup_value: 0.42, heal_mult: 0.55, sleep_base: 0.35, burn_value: 0.42, screens: 0.45,
	switch_cost: 0.3, switch_def: 0.45,
	overkill: 0.7, combined_ko: 0.3, ally_hit: 1.2,
	threat_focus: 0.75, threat_other: 0.35,  // how foes are expected to spread their attacks
	prev_def: 0.55, prev_fakeout: 0.12, prev_intimidate: 0.08, prev_speedctrl: 0.1, prev_redirect: 0.06,
	prev_mega: 0.25, prev_noise: 0.12, lead_support: 0.2,   // team preview (bring 4) and leads
	foe_temp: 0.12,         // lookahead: how spread out the foe's likely choices are
	lookahead: 1,           // 1: plays out the turn against the foe's likely choices (0: older AI, no lookahead)
	look_mine: 30, look_foe: 8, // lookahead: own pairs of actions re-scored, foe pairs considered
	preview_sims: 0,        // > 0: team preview tests its best fours and leads in that many quick games (0: rule only)
	search_turns: 0,        // > 0: on turns 1..search_turns, plays out its best actions in the simulator before choosing
	search_mine: 4, search_foe: 3, search_rolls: 2, search_depth: 3, // search: own / foe options, rollouts each, turns played
};
/** Settings that are switches, not weights: engine/train.js leaves them alone. */
const FIXED = new Set(['lookahead', 'look_mine', 'look_foe', 'preview_sims', 'search_turns', 'search_mine', 'search_foe', 'search_rolls', 'search_depth']);
const PM = require('./preview_model');
const PREVIEW_CACHE = new Map(); // both teams + settings -> team preview choice found by simulation

const MEGA_CACHE = new Map(); // species|item -> Mega preview (depends on nothing else)
const UIDS = new WeakMap();
let nextUid = 1;
function uid(p) { let u = UIDS.get(p); if (!u) { u = nextUid++; UIDS.set(p, u); } return u; }

function clamp(x, a, b) { return Math.max(a, Math.min(b, x)); }
function hpFrac(p) { return p.fainted || !p.maxhp ? 0 : p.hp / p.maxhp; }
function alive(list) { return list.filter(p => p && !p.fainted && p.hp > 0); }

class Bot {
	/** @param {object} opts { params, rng } — params: tunable weights (DEFAULTS below, tuned by engine/train.js) */
	constructor(opts = {}) {
		this.P = Object.assign({}, DEFAULTS, opts.params || {});
		if (opts.temperature !== undefined) this.P.temperature = opts.temperature;
		this.temperature = this.P.temperature;
		this.rng = opts.rng || Math.random;
		this.lead = opts.lead || null; // forced leads (two team slots, 0-5): matchup analysis
		this.pick = opts.pick || null; // forced team preview answer ('team 1234'): simulations of the smart preview
		this.cache = new Map(); // estimates of the current decision (cleared at each choose)
	}

	// ------------------------------------------------------------------ Mega Evolution preview
	/** For a Pokémon that holds its Mega Stone and has not evolved yet: stat ratios, ability and weather of the Mega. */
	megaInfo(battle, p) {
		if (!p) return null;
		const k = p.species.id + '|' + p.item;
		let v = MEGA_CACHE.get(k);
		if (v === undefined) { v = this._megaInfo(battle, p); MEGA_CACHE.set(k, v); }
		return v;
	}

	_megaInfo(battle, p) {
		if (p.species.isMega) return null;
		const it = p.getItem();
		if (!it || !it.megaStone) return null;
		const target = typeof it.megaStone === 'string' ? it.megaStone : Object.values(it.megaStone)[0];
		const ms = battle.dex.species.get(target);
		if (!ms.exists) return null;
		const ab = battle.dex.abilities.get(Object.values(ms.abilities)[0]).id;
		const r = st => (ms.baseStats[st] + 52) / (p.species.baseStats[st] + 52);
		const weather = { drought: 'sunnyday', drizzle: 'raindance', sandstream: 'sandstorm', snowwarning: 'snowscape' }[ab];
		return { atk: r('atk'), spa: r('spa'), def: r('def'), spd: r('spd'), spe: r('spe'), ability: ab, weather, types: ms.types };
	}

	// ------------------------------------------------------------------ damage estimate (fraction of target max HP)
	moveType(battle, user, move, ab = user.ability, weather = null) {
		let type = move.type;
		if (move.id === 'weatherball') {
			const w = weather || this.weather(battle);
			type = { sunnyday: 'Fire', desolateland: 'Fire', raindance: 'Water', primordialsea: 'Water', sandstorm: 'Rock', snowscape: 'Ice', hail: 'Ice' }[w] || 'Normal';
		} else if (move.id === 'terrainpulse' && this.grounded(user)) {
			const t = battle.field.terrain;
			type = { electricterrain: 'Electric', grassyterrain: 'Grass', mistyterrain: 'Fairy', psychicterrain: 'Psychic' }[t] || 'Normal';
		} else if (type === 'Normal' && ATE[ab]) {
			type = ATE[ab];
		} else if (ab === 'liquidvoice' && move.flags.sound) {
			type = 'Water';
		} else if (ab === 'normalize') {
			type = 'Normal';
		}
		return type;
	}

	/** Cached per decision: the battle does not change while the AI is choosing. */
	estimate(battle, user, target, move, opts = {}) {
		if (!move || move.category === 'Status' || !target || target.fainted) return 0;
		const k = 'e' + uid(user) + '>' + uid(target) + move.id + '|' + (opts.spread ? 1 : 0) + (opts.megaUser ? 1 : 0) + (opts.megaTarget ? 1 : 0)
			+ (opts.targetStatus ? 1 : 0) + (opts.helpingHand ? 1 : 0) + (opts.weather || '');
		let v = this.cache.get(k);
		if (v === undefined) { v = this._estimate(battle, user, target, move, opts); this.cache.set(k, v); }
		return v;
	}

	_estimate(battle, user, target, move, opts = {}) {
		if (!move || move.category === 'Status' || !target || target.fainted) return 0;
		const dex = battle.dex;
		const uMega = opts.megaUser || null;   // user will Mega Evolve this turn / is previewed as its Mega
		const tMega = opts.megaTarget || null;
		const uAb = uMega ? uMega.ability : user.ability;
		const W = opts.weather || (uMega && uMega.weather) || this.weather(battle);
		const type = this.moveType(battle, user, move, uAb, W);
		const tAb = tMega ? tMega.ability : target.ability;
		const tTypes = tMega ? tMega.types : this.typesOf(target);
		if (!dex.getImmunity(type, tTypes) && !(type === 'Ground' && target.hasItem('ironball'))) {
			if (!(uAb === 'scrappy' || uAb === 'mindseye') || !['Normal', 'Fighting'].includes(type)) return 0;
		}
		if (type === 'Ground' && (target.hasItem('airballoon') || tAb === 'levitate') && move.id !== 'thousandarrows') return 0;
		if (IMMUNE_ABILITY[type]?.includes(tAb) && !['moldbreaker', 'teravolt', 'turboblaze', 'myceliummight'].includes(user.ability)) return 0;
		if (move.flags.sound && tAb === 'soundproof') return 0;
		if (move.flags.bullet && tAb === 'bulletproof') return 0;
		if (move.flags.wind && tAb === 'windrider') return 0;
		if (move.priority > 0 && target.side !== user.side) {
			if (battle.field.isTerrain('psychicterrain') && this.grounded(target)) return 0;
			if (['dazzling', 'queenlymajesty', 'armortail'].includes(tAb) || alive(target.side.active).some(a => ['dazzling', 'queenlymajesty', 'armortail'].includes(a.ability))) return 0;
		}
		if (move.id === 'fakeout' || move.id === 'firstimpression') {
			if (user.activeTurns > 0) return 0;
			if (move.id === 'fakeout' && (tAb === 'innerfocus' || tTypes.includes('Ghost'))) return 0;
		}
		if (move.id === 'suckerpunch' && opts.targetStatus) return 0;
		if (move.ohko) return 0.3;

		// fixed damage
		if (move.damage === 'level') return clamp(50 / target.maxhp, 0, 1);
		if (move.id === 'superfang' || move.id === 'ruination' || move.id === 'naturesmadness') return hpFrac(target) / 2;
		if (move.damage) return clamp(move.damage / target.maxhp, 0, 1);

		let bp = move.basePower;
		switch (move.id) {
		case 'lowkick': case 'grassknot': case 'heatcrash': case 'heavyslam': bp = 80; break;
		case 'lastrespects': bp = 50 + 50 * user.side.pokemon.filter(p => p.fainted).length; break;
		case 'ragefist': bp = 50 + 50 * Math.min(6, user.timesAttacked || 0); break;
		case 'eruption': case 'waterspout': case 'dragonenergy': bp = Math.max(1, Math.floor(150 * hpFrac(user))); break;
		case 'acrobatics': if (!user.item) bp *= 2; break;
		case 'facade': if (user.status) bp *= 2; break;
		case 'hex': if (target.status) bp *= 2; break;
		case 'storedpower': case 'powertrip': bp = 20 + 20 * Object.values(user.boosts).filter(v => v > 0).reduce((a, b) => a + b, 0); break;
		case 'electroshot': case 'solarbeam': case 'solarblade': case 'meteorbeam': {
			const instant = (move.id === 'electroshot' && W === 'raindance') || (move.id.startsWith('solar') && W === 'sunnyday') || user.hasItem('powerherb');
			if (!instant) bp *= 0.5; // two-turn move: half value
			break;
		}
		}
		if (!bp) bp = 60;
		if (user.ability === 'technician' && bp <= 60) bp *= 1.5;
		let hits = 1;
		if (Array.isArray(move.multihit)) hits = user.ability === 'skilllink' ? move.multihit[1] : user.hasItem('loadeddice') ? 4 : 3.1;
		else if (move.multihit) hits = move.multihit;

		const physical = move.category === 'Physical';
		let atkStat = physical ? 'atk' : 'spa';
		if (move.id === 'bodypress') atkStat = 'def';
		let defStat = physical || move.overrideDefensiveStat === 'def' ? 'def' : 'spd';
		const attacker = move.id === 'foulplay' ? target : user;
		let A = attacker.getStat(atkStat, false, true);
		let D = target.getStat(defStat, false, true);
		if (uMega && attacker === user) A *= uMega[atkStat] || 1;
		if (tMega) D *= tMega[defStat] || 1;
		if (user.ability === 'unaware') D = target.getStat(defStat, true, true);
		if (tAb === 'unaware') A = attacker.getStat(atkStat, true, true);

		// attacker stat modifiers
		if (physical && ['hugepower', 'purepower'].includes(uAb)) A *= 2;
		if (physical && user.ability === 'hustle') A *= 1.5;
		if (physical && user.hasItem('choiceband')) A *= 1.5;
		if (!physical && user.hasItem('choicespecs')) A *= 1.5;
		if (physical && user.ability === 'guts' && user.status) A *= 1.5;
		if (uAb === 'solarpower' && !physical && W === 'sunnyday') A *= 1.5;
		// defender stat modifiers
		if (!physical && target.hasItem('assaultvest')) D *= 1.5;
		if (target.hasItem('eviolite')) D *= 1.5;
		if (physical && tAb === 'furcoat') D *= 2;
		if (!physical && tTypes.includes('Rock') && W === 'sandstorm') D *= 1.5;
		if (physical && tTypes.includes('Ice') && W === 'snowscape') D *= 1.5;

		let dmg = Math.floor(Math.floor(Math.floor(2 * user.level / 5 + 2) * bp * A / Math.max(1, D)) / 50) + 2;
		// spread
		if (opts.spread) dmg *= 0.75;
		// weather
		const w = W;
		if (w === 'sunnyday') { if (type === 'Fire') dmg *= 1.5; else if (type === 'Water') dmg *= 0.5; }
		if (w === 'raindance') { if (type === 'Water') dmg *= 1.5; else if (type === 'Fire') dmg *= 0.5; }
		// terrain
		if (this.grounded(user)) {
			if (type === 'Grass' && battle.field.isTerrain('grassyterrain')) dmg *= 1.3;
			if (type === 'Electric' && battle.field.isTerrain('electricterrain')) dmg *= 1.3;
			if (type === 'Psychic' && battle.field.isTerrain('psychicterrain')) dmg *= 1.3;
		}
		if (['earthquake', 'bulldoze'].includes(move.id) && battle.field.isTerrain('grassyterrain') && this.grounded(target)) dmg *= 0.5;
		if (type === 'Dragon' && battle.field.isTerrain('mistyterrain') && this.grounded(target)) dmg *= 0.5;
		if (move.id === 'expandingforce' && battle.field.isTerrain('psychicterrain') && this.grounded(user)) dmg *= 1.5;
		// STAB and type effectiveness
		const uTypes = uMega ? uMega.types : this.typesOf(user);
		if (uTypes.includes(type) || ATE[uAb] === type) dmg *= uAb === 'adaptability' ? 2 : 1.5;
		if (ATE[uAb] === type && move.type === 'Normal') dmg *= 1.2;
		let eff = dex.getEffectiveness(type, tTypes);
		if (move.id === 'freezedry' && tTypes.includes('Water')) eff += 2;
		if (move.id === 'flyingpress') eff += dex.getEffectiveness('Flying', tTypes);
		let mult = Math.pow(2, eff);
		if (eff < 0 && uAb === 'tintedlens') mult *= 2;
		if (eff > 0 && ['filter', 'solidrock', 'prismarmor'].includes(tAb)) mult *= 0.75;
		if (eff > 0 && user.hasItem('expertbelt')) mult *= 1.2;
		dmg *= mult;
		// burn
		if (physical && user.status === 'brn' && user.ability !== 'guts' && move.id !== 'facade') dmg *= 0.5;
		// attacker abilities / items
		const flags = move.flags;
		if (uAb === 'toughclaws' && flags.contact) dmg *= 1.3;
		if (uAb === 'ironfist' && flags.punch) dmg *= 1.2;
		if (uAb === 'strongjaw' && flags.bite) dmg *= 1.5;
		if (uAb === 'sharpness' && flags.slicing) dmg *= 1.5;
		if (uAb === 'megalauncher' && flags.pulse) dmg *= 1.5;
		if (uAb === 'punkrock' && flags.sound) dmg *= 1.3;
		if (uAb === 'sheerforce' && move.secondaries) dmg *= 1.3;
		if (uAb === 'reckless' && move.recoil) dmg *= 1.2;
		if (['transistor'].includes(uAb) && type === 'Electric') dmg *= 1.3;
		if (['dragonsmaw'].includes(uAb) && type === 'Dragon') dmg *= 1.5;
		if (uAb === 'waterbubble' && type === 'Water') dmg *= 2;
		if (uAb === 'steelworker' && type === 'Steel') dmg *= 1.5;
		if (uAb === 'rockypayload' && type === 'Rock') dmg *= 1.5;
		if (uAb === 'supremeoverlord') dmg *= 1 + 0.1 * user.side.pokemon.filter(p => p.fainted).length;
		if (['blaze', 'overgrow', 'torrent', 'swarm'].includes(user.ability) && hpFrac(user) <= 1 / 3) {
			if ({ blaze: 'Fire', overgrow: 'Grass', torrent: 'Water', swarm: 'Bug' }[user.ability] === type) dmg *= 1.5;
		}
		if (user.hasItem('lifeorb')) dmg *= 1.3;
		const item = user.getItem();
		if (item && item.onBasePower && !['lifeorb', 'expertbelt'].includes(item.id)) {
			// type-boosting items (Charcoal, Mystic Water, Fairy Feather...) and plates
			const boosted = item.id.replace(/plate$/, '');
			if (item.name && (move.type === type) && (dex.items.get(item.id).desc || '').includes(type)) dmg *= 1.2;
			else if (boosted === item.id && /feather|seed|incense|charcoal|water|magnet|belt|spoon|band|coat|gem|beak|glasses|fang|scarf|powder|rock|stone|scale|silk|orb/.test(item.id)) dmg *= 1.0;
		}
		// defender abilities / items / screens
		if (tAb === 'multiscale' || tAb === 'shadowshield') { if (target.hp === target.maxhp) dmg *= 0.5; }
		if (tAb === 'thickfat' && (type === 'Fire' || type === 'Ice')) dmg *= 0.5;
		if (tAb === 'icescales' && !physical) dmg *= 0.5;
		if (tAb === 'fluffy' && flags.contact) dmg *= 0.5;
		if (tAb === 'fluffy' && type === 'Fire') dmg *= 2;
		if (tAb === 'heatproof' && type === 'Fire') dmg *= 0.5;
		if (tAb === 'purifyingsalt' && type === 'Ghost') dmg *= 0.5;
		if (tAb === 'punkrock' && flags.sound) dmg *= 0.5;
		const sc = target.side.sideConditions;
		if (!['infiltrator'].includes(user.ability)) {
			if (sc.auroraveil || (physical && sc.reflect) || (!physical && sc.lightscreen)) dmg *= 2 / 3;
		}
		const ally = target.side.active.find(a => a && a !== target && !a.fainted);
		if (ally && ally.ability === 'friendguard') dmg *= 0.75;
		if (eff > 0) {
			const berry = target.getItem();
			if (berry && berry.isBerry && berry.onSourceModifyDamage && (dex.items.get(berry.id).desc || '').includes(type)) dmg *= 0.5;
		}
		dmg *= hits;
		if (opts.helpingHand) dmg *= 1.5;
		// Fairy Aura (Mega Floette): Fairy moves x1.33 for everyone on the field
		if (type === 'Fairy' && (uAb === 'fairyaura' || battle.sides.some(sd => sd.active.some(a => a && !a.fainted && a.ability === 'fairyaura')))) dmg *= 4 / 3;
		dmg *= 0.925; // average damage roll
		const noGuard = uAb === 'noguard' || tAb === 'noguard';
		let acc = move.accuracy === true || noGuard ? 1 : (move.accuracy / 100) * (user.ability === 'compoundeyes' ? 1.3 : 1);
		// weather accuracy: Blizzard never misses in snow, Thunder / Hurricane in rain (50% in sun)
		if (move.id === 'blizzard' && ['snowscape', 'hail'].includes(W)) acc = 1;
		if (['thunder', 'hurricane'].includes(move.id)) acc = W === 'raindance' ? 1 : W === 'sunnyday' ? 0.5 : acc;
		let frac = clamp(dmg / target.maxhp, 0, 3);
		// Focus Sash / Sturdy: a single hit cannot KO from full HP (multi-hit moves break it)
		if (hits === 1 && target.hp === target.maxhp && frac >= 1
			&& (target.hasItem('focussash') || (tAb === 'sturdy' && !['moldbreaker', 'teravolt', 'turboblaze'].includes(user.ability)))) frac = 0.99;
		return frac * clamp(acc, 0, 1);
	}

	/** Best damage (fraction of HP) a Pokémon can deal to a target with any of its moves. */
	bestHit(battle, user, target, opts = {}) {
		const k = 'b' + uid(user) + '>' + uid(target) + '|' + (opts.noMega ? 1 : 0) + (opts.weather || '');
		let v = this.cache.get(k);
		if (v === undefined) { v = this._bestHit(battle, user, target, opts); this.cache.set(k, v); }
		return v;
	}

	_bestHit(battle, user, target, opts = {}) {
		let best = 0;
		// a Pokémon that can still Mega Evolve is judged as its Mega (it will evolve on its first turn)
		const megaUser = opts.noMega ? null : this.megaInfo(battle, user);
		const megaTarget = opts.noMega ? null : this.megaInfo(battle, target);
		for (const slot of user.moveSlots) {
			const move = battle.dex.moves.get(slot.id);
			if (move.category === 'Status') continue;
			const spread = ['allAdjacentFoes', 'allAdjacent'].includes(move.target);
			best = Math.max(best, this.estimate(battle, user, target, move, { spread, megaUser, megaTarget, weather: opts.weather }));
		}
		return best;
	}

	typesOf(p) {
		const k = 't' + uid(p);
		let v = this.cache.get(k);
		if (v === undefined) { v = p.getTypes(); this.cache.set(k, v); }
		return v;
	}

	hasType(p, t) {
		const ts = this.typesOf(p);
		return Array.isArray(t) ? t.some(x => ts.includes(x)) : ts.includes(t);
	}

	grounded(p) {
		const k = 'g' + uid(p);
		let v = this.cache.get(k);
		if (v === undefined) { v = p.isGrounded(); this.cache.set(k, v); }
		return v;
	}

	weather(battle) {
		let v = this.cache.get('w');
		if (v === undefined) { v = battle.field.effectiveWeather(); this.cache.set('w', v); }
		return v;
	}

	speedOf(p) {
		const k = 's' + uid(p);
		let v = this.cache.get(k);
		if (v === undefined) { v = p.getActionSpeed ? p.getActionSpeed() : p.getStat('spe'); this.cache.set(k, v); }
		return v;
	}

	/** Does `a` move before `b` (ignoring priority)? Trick Room aware. */
	movesFirst(battle, a, b) {
		const tr = !!battle.field.pseudoWeather.trickroom;
		const sa = this.speedOf(a), sb = this.speedOf(b);
		return tr ? sa < sb : sa > sb;
	}

	// ------------------------------------------------------------------ team preview: bring 4 of 6
	teamPreview(battle, side) {
		if (this.pick) return this.pick;
		const P = this.P;
		const mine = side.pokemon;
		// learned team preview (data/preview_model.json, engine/distill.js); the deep AI keeps its own search below
		if (P.preview_model && !(P.preview_sims > 0) && mine.length > 4) return PM.modelPreview(P.preview_model, this, battle, side, this.lead, this.rng);
		const foes = side.foe.pokemon;
		const scores = mine.map(p => {
			let off = 0, def = 0;
			for (const f of foes) {
				off += Math.min(1, this.bestHit(battle, p, f));
				def += Math.min(1, this.bestHit(battle, f, p));
			}
			off /= foes.length; def /= foes.length;
			let role = 0;
			const ids = p.moveSlots.map(m => m.id);
			if (ids.includes('fakeout')) role += P.prev_fakeout;
			if (['intimidate'].includes(p.ability)) role += P.prev_intimidate;
			if (ids.some(m => ['tailwind', 'trickroom', 'icywind', 'electroweb'].includes(m))) role += P.prev_speedctrl;
			if (ids.some(m => REDIRECT.has(m))) role += P.prev_redirect;
			if (this.megaInfo(battle, p)) role += P.prev_mega; // the Mega is usually the core of the team
			return { p, score: off - P.prev_def * def + role + (this.rng() - 0.5) * P.prev_noise };
		});
		// at most one Mega Stone holder can Mega Evolve: prefer bringing only the best one
		scores.sort((a, b) => b.score - a.score);
		if (this.lead) { // forced leads: those two first, then the best two of the rest (one Mega at most if possible)
			const leads = this.lead.map(i => scores.find(s => s.p.position === i)).filter(Boolean);
			let megas = leads.filter(s => s.p.getItem().megaStone).length;
			const back = [];
			for (const s of scores) {
				if (leads.includes(s) || back.length === 2) continue;
				const mega = !!s.p.getItem().megaStone;
				if (mega && megas >= 1) continue;
				back.push(s); if (mega) megas++;
			}
			for (const s of scores) if (back.length < 2 && !leads.includes(s) && !back.includes(s)) back.push(s);
			return 'team ' + [...leads, ...back].map(s => s.p.position + 1).join('');
		}
		const chosen = [];
		let megas = 0;
		for (const s of scores) {
			const mega = !!s.p.getItem().megaStone;
			if (mega && megas >= 1 && scores.length - chosen.length > 4 - chosen.length) { s.score -= 0.2; continue; }
			chosen.push(s); if (mega) megas++;
			if (chosen.length === 4) break;
		}
		for (const s of scores) if (chosen.length < 4 && !chosen.includes(s)) chosen.push(s);
		// weather / Trick Room setters come along with their partners
		// leads: Fake Out / speed control first, then the strongest
		const leadScore = s => s.score + (s.p.moveSlots.some(m => ['fakeout', 'tailwind', 'trickroom'].includes(m.id)) ? P.lead_support : 0) + (this.rng() - 0.5) * P.prev_noise * 1.6;
		chosen.sort((a, b) => leadScore(b) - leadScore(a));
		const rule = 'team ' + chosen.map(s => s.p.position + 1).join('');
		if (P.preview_sims > 0 && mine.length > 4) return this.smartPreview(battle, side, scores, leadScore, rule);
		return rule;
	}

	/**
	 * Team preview by simulation: the best fours of the rule's scores, each with its two best lead pairs, are played
	 * against the foe's own choice in quick games (successive halving: the weaker half drops out each round), with the
	 * same seeds for every candidate. The answer depends only on the two teams, so it is cached for the next games.
	 */
	smartPreview(battle, side, scores, leadScore, rule) {
		const P = this.P;
		const pack = t => t.map(x => [x.species, x.item, x.ability, x.nature, (x.moves || []).join('/'), JSON.stringify(x.evs || {})].join(':')).join(';');
		const key = pack(side.team) + '||' + pack(side.foe.team) + '||' + P.preview_sims + '|' + JSON.stringify({ ...P, preview_model: P.preview_model ? P.preview_model.id : null });
		if (PREVIEW_CACHE.has(key)) return PREVIEW_CACHE.get(key);
		const { playGame } = require('./sim'); // loaded here: sim.js requires this file
		const byPos = new Map(scores.map(s => [s.p.position, s]));
		const n = side.team.length, isMega = i => !!byPos.get(i).p.getItem().megaStone;
		const fours = [];
		for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) {
			const f = [a, b, c, d], megas = f.filter(isMega).length;
			fours.push({ f, v: f.reduce((x, i) => x + byPos.get(i).score, 0) - (megas > 1 ? 0.3 * (megas - 1) : 0) });
		}
		fours.sort((x, y) => y.v - x.v);
		const cands = new Map();
		const add = order => { const k = 'team ' + order.map(i => i + 1).join(''); if (!cands.has(k)) cands.set(k, { pick: k, n: 0, w: 0 }); };
		add(rule.slice(5).split('').map(c => +c - 1));
		// with a learned preview, its best choices are candidates too (each generation searches around the last one)
		if (P.preview_model) for (const c of PM.topChoices(P.preview_model, PM.monFeatures(this, battle, side), 8)) add(c.lead.concat(c.four.filter(i => !c.lead.includes(i))));
		for (const { f } of fours.slice(0, P.preview_model ? 3 : 5)) {
			const leads = [];
			for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) leads.push({ l: [f[i], f[j]], v: leadScore(byPos.get(f[i])) + leadScore(byPos.get(f[j])) });
			leads.sort((x, y) => y.v - x.v);
			for (const { l } of leads.slice(0, 2)) add(l.concat(f.filter(i => !l.includes(i))));
		}
		const inner = Object.assign({}, P, { preview_sims: 0, search_turns: 0 });
		const mine = side.team, foe = side.foe.team;
		let list = [...cands.values()];
		const rounds = 3, perRound = Math.max(list.length, Math.floor(P.preview_sims / rounds));
		const seed0 = Math.floor(this.rng() * 1e9);
		let s = 0;
		for (let r = 0; r < rounds && list.length > 1; r++) {
			const g = Math.max(1, Math.floor(perRound / list.length));
			for (let k = 0; k < g; k++, s++) for (const c of list) {
				const res = playGame(mine, foe, seed0 + s * 7919, { params: [inner, inner], picks: [c.pick, null] });
				c.n++; c.w += (res.winner === 0 ? 1 : res.winner === 1 ? 0 : 0.5) + 0.04 * (res.left[0] - res.left[1]);
			}
			list.sort((x, y) => y.w / y.n - x.w / x.n);
			list = list.slice(0, Math.max(1, Math.ceil(list.length / 2.5)));
		}
		const best = list[0].pick;
		if (PREVIEW_CACHE.size > 3000) PREVIEW_CACHE.clear();
		PREVIEW_CACHE.set(key, best);
		return best;
	}

	// ------------------------------------------------------------------ turn choice
	threatOn(battle, me) {
		// expected damage `me` takes this turn: best foe hit, weighted as if each foe targets its best target
		let t = 0;
		for (const f of alive(me.side.foe.active)) {
			const onMe = this.bestHit(battle, f, me);
			const onAlly = Math.max(0, ...alive(me.side.active).filter(a => a !== me).map(a => this.bestHit(battle, f, a)));
			t += onMe * (onMe >= onAlly ? this.P.threat_focus : this.P.threat_other);
		}
		return t;
	}

	/**
	 * One Mega Evolution per game: when both active Pokémon could Mega Evolve, only the one that gains the most
	 * (damage dealt minus damage taken against the foes on the field) is offered it. Else the slot that can.
	 */
	megaSlot(battle, side) {
		const k = 'm' + side.n;
		let v = this.cache.get(k);
		if (v !== undefined) return v;
		const reqs = side.activeRequest?.active || [];
		const can = side.active.map((p, i) => !!(p && !p.fainted && reqs[i]?.canMegaEvo));
		if (can[0] && can[1]) {
			const foes = alive(side.foe.active);
			const gain = p => foes.reduce((s, f) => s
				+ Math.min(1, this.bestHit(battle, p, f)) - Math.min(1, this.bestHit(battle, p, f, { noMega: true }))
				- (Math.min(1, this.bestHit(battle, f, p)) - Math.min(1, this.bestHit(battle, f, p, { noMega: true }))), 0)
				+ 0.1 * ((this.megaInfo(battle, p)?.spe || 1) - 1);
			v = gain(side.active[0]) >= gain(side.active[1]) ? 0 : 1;
		} else v = can[0] ? 0 : can[1] ? 1 : -1;
		this.cache.set(k, v);
		return v;
	}

	/** A status move aimed at a foe that fails: Good as Gold, a Prankster move into a Dark type, Magic Bounce. */
	statusBlocked(me, f, move) {
		if (move.category !== 'Status') return false;
		if (['goodasgold', 'magicbounce'].includes(f.ability)) return true;
		return me.ability === 'prankster' && this.hasType(f, 'Dark');
	}

	options(battle, side, i, req) {
		const P = this.P;
		const me = side.active[i];
		const opts = [];
		const foes = side.foe.active;
		const allyIdx = i === 0 ? 1 : 0;
		const ally = side.active[allyIdx];
		const hp = hpFrac(me);
		const threat = this.threatOn(battle, me);
		const tr = !!battle.field.pseudoWeather.trickroom;
		const mySpeeds = alive(side.pokemon).map(p => p.getStat('spe', true, true));
		const foeSpeeds = alive(side.foe.pokemon).map(p => p.getStat('spe', true, true));
		const avg = a => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
		const slowTeam = avg(mySpeeds) < avg(foeSpeeds) * 0.85;
		const canMega = !!req.canMegaEvo && this.megaSlot(battle, side) === i;

		req.moves.forEach((m, mi) => {
			if (m.disabled || (m.pp !== undefined && m.pp <= 0)) return;
			const move = battle.dex.moves.get(m.id);
			// a move the Pokémon is locked into (charging turn, Outrage...): the request gives no target and takes none
			const base = { slot: i, kind: 'move', index: mi + 1, move, mega: canMega, locked: m.maxpp === undefined && m.target === undefined };
			const id = move.id;
			if (id === 'steelroller' && !battle.field.terrain) return; // fails without a terrain
			if (move.category !== 'Status') {
				const spread = ['allAdjacentFoes', 'allAdjacent'].includes(move.target);
				const targets = spread || ['randomNormal', 'all', 'foeSide', 'self', 'allySide', 'scripted'].includes(move.target) ? [null] : [1, 2];
				for (const tl of targets) {
					const tgtList = tl === null ? alive(foes) : [foes[tl - 1]].filter(f => f && !f.fainted);
					if (!tgtList.length) continue;
					const dmgs = new Map(), extras = new Map();
					let value = 0;
					// Lightning Rod / Storm Drain on the other foe pull single-target Electric / Water moves (and absorb them)
					if (tl !== null) {
						const rodAb = { Electric: 'lightningrod', Water: 'stormdrain' }[this.moveType(battle, me, move, canMega && this.megaInfo(battle, me) ? this.megaInfo(battle, me).ability : me.ability)];
						if (rodAb && !['stalwart', 'propellertail'].includes(me.ability)
							&& alive(foes).some(f => f !== tgtList[0] && f.ability === rodAb)) continue;
					}
					for (const f of tgtList) {
						const d = this.estimate(battle, me, f, move, { spread: spread && alive(foes).length > 1,
							megaUser: canMega ? this.megaInfo(battle, me) : null, megaTarget: this.megaInfo(battle, f) });
						dmgs.set(f, d);
						const fhp = hpFrac(f);
						value += Math.min(d, fhp) + (d >= fhp ? P.ko_bonus : 0);
						let ex = 0;
						if (SPEED_DROP.has(id) && !tr) ex += P.speed_drop;
						if (id === 'snarl' || id === 'strugglebug') ex += 0.06;
						if (['rockslide', 'airslash', 'iciclecrash', 'fakeout'].includes(id) && this.movesFirst(battle, me, f)) ex += 0.04;
						extras.set(f, ex);
						value += ex;
					}
					const perTarget = value;
					let allyHit = 0;
					if (move.target === 'allAdjacent' && ally && !ally.fainted) {
						allyHit = this.estimate(battle, me, ally, move, { spread: true });
					}
					let flinch = 0;
					if (id === 'fakeout' && value > 0) flinch = P.fakeout_base + P.fakeout_threat * Math.min(1, ...tgtList.map(f => this.bestHit(battle, f, me) + this.bestHit(battle, f, ally || me)));
					value += flinch;
					if (PIVOT.has(id)) value += 0.05;
					if (move.drain) value += 0.15 * (1 - hp);
					if (move.recoil) value -= 0.1 * Math.min(1, value);
					if (move.self?.boosts && Object.values(move.self.boosts).some(v => v < 0)) value -= 0.04;
					const extra = value - perTarget - flinch; // pivot, drain, recoil... (not tied to a target)
					// risk of fainting before acting
					const pri = move.priority > 0 || (id === 'grassyglide' && battle.field.isTerrain('grassyterrain'));
					if (!pri && threat >= hp && alive(foes).some(f => this.movesFirst(battle, f, me))) value *= P.faint_risk;
					opts.push({ ...base, user: me, target: tl, value, dmgs, extras, extra, allyHit, priority: pri,
						prio: move.priority + (pri && move.priority <= 0 ? 1 : 0), single: !spread && tl !== null });
				}
				return;
			}
			// status moves
			let v = 0.05;
			let target = null;
			let guard = false;
			const foeList = alive(foes);
			if (PROTECT.has(id)) {
				const last = me.lastMove && PROTECT.has(me.lastMove.id) && me.moveThisTurnResult !== false;
				const stall = me.volatiles['stall'];
				guard = !(last || stall);
				v = (last || stall) ? -0.1 : Math.min(threat, hp) * P.protect_mult + 0.03; // a second Protect in a row fails
				if (me.volatiles['perishsong'] || foeList.some(f => f.volatiles['dynamax'])) v += 0.1;
				if (battle.field.pseudoWeather.trickroom && !slowTeam && battle.field.pseudoWeather.trickroom.duration <= 2) v += 0.25;
				if (side.sideConditions.tailwind === undefined && side.foe.sideConditions.tailwind?.duration <= 2) v += 0.1;
			} else if (id === 'tailwind') {
				v = side.sideConditions.tailwind ? 0 : (tr ? 0.1 : P.tailwind_base + (slowTeam ? -0.15 : 0.15));
			} else if (id === 'trickroom') {
				if (tr) v = slowTeam ? 0 : P.trickroom_reverse;
				else v = slowTeam ? P.trickroom_value : 0.02;
			} else if (REDIRECT.has(id)) {
				const allyThreat = ally && !ally.fainted ? this.threatOn(battle, ally) : 0;
				v = ally && !ally.fainted ? P.redirect_base + P.redirect_threat * Math.min(1, allyThreat) : 0;
				if (foeList.some(f => this.hasType(f, 'Grass') || f.ability === 'stalwart' || f.ability === 'propellertail') && id === 'ragepowder') v *= 0.6;
			} else if (id === 'helpinghand') {
				v = ally && !ally.fainted ? P.helping_hand * Math.max(0, ...foeList.map(f => Math.min(hpFrac(f), this.bestHit(battle, ally, f)))) : 0;
			} else if (SETUP.has(id)) {
				const boosts = Object.values(me.boosts).reduce((a, b) => a + Math.max(0, b), 0);
				v = hp > 0.6 && threat < 0.45 && boosts < 3 ? P.setup_value - boosts * 0.1 : 0.03;
			} else if (HEAL.has(id)) {
				v = hp < 0.6 ? (1 - hp) * P.heal_mult : 0.02;
			} else if (SLEEP.has(id)) {
				let best = 0;
				for (const [k, f] of foes.entries()) {
					if (!f || f.fainted || f.status || this.hasType(f, move.flags.powder ? 'Grass' : '???') || this.statusBlocked(me, f, move)) continue;
					if (['insomnia', 'vitalspirit', 'sweetveil', 'overcoat'].includes(f.ability) || f.hasItem('safetygoggles')) continue;
					if (battle.field.isTerrain(['electricterrain', 'mistyterrain']) && this.grounded(f)) continue;
					const val = (move.accuracy === true ? 1 : move.accuracy / 100) * (P.sleep_base + 0.3 * this.bestHit(battle, f, me));
					if (val > best) { best = val; target = k + 1; }
				}
				v = best;
			} else if (id === 'willowisp') {
				let best = 0;
				for (const [k, f] of foes.entries()) {
					if (!f || f.fainted || f.status || this.hasType(f, 'Fire') || f.ability === 'guts' || this.statusBlocked(me, f, move)) continue;
					const phys = f.getStat('atk', true, true) > f.getStat('spa', true, true);
					const val = phys ? P.burn_value : 0.08;
					if (val > best) { best = val; target = k + 1; }
				}
				v = best * 0.85;
			} else if (['thunderwave', 'glare', 'nuzzle', 'stunspore'].includes(id)) {
				let best = 0;
				for (const [k, f] of foes.entries()) {
					if (!f || f.fainted || f.status || (id === 'thunderwave' && (this.hasType(f, 'Ground') || this.hasType(f, 'Electric'))) || this.statusBlocked(me, f, move)) continue;
					const val = this.movesFirst(battle, f, me) ? 0.3 : 0.12;
					if (val > best) { best = val; target = k + 1; }
				}
				v = best;
			} else if (id === 'taunt') {
				let best = 0;
				for (const [k, f] of foes.entries()) {
					if (!f || f.fainted || this.statusBlocked(me, f, move)) continue;
					const status = f.moveSlots.filter(s => battle.dex.moves.get(s.id).category === 'Status' && !PROTECT.has(s.id)).length;
					const val = status ? 0.12 + 0.08 * status + (f.moveSlots.some(s => s.id === 'trickroom') && !slowTeam ? 0.3 : 0) : 0;
					if (val > best) { best = val; target = k + 1; }
				}
				v = best;
			} else if (id === 'encore') {
				let best = 0;
				for (const [k, f] of foes.entries()) {
					if (!f || f.fainted || !f.lastMove || this.statusBlocked(me, f, move)) continue;
					const lm = battle.dex.moves.get(f.lastMove.id);
					const val = lm.category === 'Status' ? 0.45 : 0.05;
					if (val > best) { best = val; target = k + 1; }
				}
				v = best;
			} else if (id === 'wideguard') {
				v = foeList.some(f => f.moveSlots.some(s => ['allAdjacentFoes', 'allAdjacent'].includes(battle.dex.moves.get(s.id).target) && battle.dex.moves.get(s.id).category !== 'Status')) ? 0.3 : 0.02;
			} else if (id === 'perishsong') {
				v = foeList.some(f => f.volatiles['perishsong']) ? 0 : 0.25 + (side.active.some(p => p && p.ability === 'shadowtag') ? 0.3 : 0);
			} else if (SCREENS[id]) {
				// Aurora Veil needs snow: a Snow Warning Mega sets it as it evolves, before moves
				const snow = ['snowscape', 'hail'].includes(this.weather(battle)) || (canMega && this.megaInfo(battle, me)?.weather === 'snowscape');
				v = side.sideConditions[id] ? 0 : (id === 'auroraveil' && !snow ? 0 : P.screens);
			} else if (WEATHER_MOVES[id]) {
				v = this.weather(battle) === WEATHER_MOVES[id] ? 0 : 0.25;
			} else if (['haze', 'clearsmog'].includes(id)) {
				v = foeList.some(f => Object.values(f.boosts).some(b => b > 0)) ? 0.5 : 0.02;
			} else if (id === 'partingshot') {
				v = 0.25; target = 1;
			} else if (['allyswitch'].includes(id)) {
				v = 0.08;
			} else if (['coaching', 'decorate', 'howl'].includes(id)) {
				v = ally && !ally.fainted ? 0.25 : 0.05;
			} else if (id === 'pollenpuff' || id === 'lifedew') {
				v = ally && !ally.fainted && hpFrac(ally) < 0.6 ? 0.3 : 0.05;
			} else if (id === 'substitute') {
				v = hp > 0.5 && threat < 0.3 ? 0.18 : 0.01;
			} else if (id === 'roar' || id === 'whirlwind' || id === 'dragontail') {
				v = foeList.some(f => Object.values(f.boosts).some(b => b > 1)) ? 0.45 : 0.03;
			}
			// generic targeted status moves need a foe slot
			if (target === null && ['normal', 'any', 'adjacentFoe'].includes(move.target)) {
				target = foes[0] && !foes[0].fainted ? 1 : 2;
			}
			if (target === null && move.target === 'adjacentAlly') target = allyIdx === 0 ? -1 : -2;
			if (move.target === 'adjacentAlly' && (!ally || ally.fainted)) return;
			opts.push({ ...base, user: me, target, value: v, dmgs: new Map(), allyHit: 0, status: true, guard,
				prio: move.priority + (me.ability === 'prankster' ? 1 : 0), redirect: REDIRECT.has(id) && !!ally && !ally.fainted ? id : null });
		});

		// switching
		if (!req.trapped && !req.maybeTrapped) {
			const bench = side.pokemon.filter(p => !p.isActive && !p.fainted && p.hp > 0 && side.pokemon.indexOf(p) < side.pokemon.length);
			const bestStay = Math.max(0, ...opts.map(o => o.value));
			const matchup = p => {
				const off = Math.max(0, ...alive(foes).map(f => Math.min(1, this.bestHit(battle, p, f))));
				const def = alive(foes).reduce((s, f) => s + Math.min(1, this.bestHit(battle, f, p)), 0);
				return 0.5 * off - P.switch_def * def;
			};
			const here = matchup(me) * hp;
			for (const b of bench) {
				const idx = side.pokemon.indexOf(b) + 1;
				if (idx > (battle.ruleTable.pickedTeamSize || side.pokemon.length)) continue;
				// switching costs a turn: only worth it when the bench Pokémon is clearly better placed
				let v = (matchup(b) * hpFrac(b) - here) - P.switch_cost;
				if (threat >= hp && this.movesFirst(battle, alive(foes)[0] || me, me)) v += 0.15;
				if (bestStay > 0.45) v -= 0.25;
				if (Object.values(me.boosts).some(x => x > 0)) v -= 0.2;
				opts.push({ slot: i, kind: 'switch', index: idx, value: v, dmgs: new Map(), allyHit: 0, user: me, incoming: b, prio: 7 });
			}
		}
		if (!opts.length) opts.push({ slot: i, kind: 'move', index: 1, value: 0, dmgs: new Map(), allyHit: 0, user: me, status: true, target: req.moves[0]?.target === 'normal' ? 1 : null });
		for (const o of opts) if (!Number.isFinite(o.value)) o.value = 0; // e.g. 'recharge' after Hyper Beam
		return opts;
	}

	pairValue(a, b) {
		let v = a.value + (b ? b.value : 0);
		if (!b) return v;
		if (a.kind === 'switch' && b.kind === 'switch' && a.index === b.index) return -99;
		// focus fire / overkill on the same target
		const all = new Map();
		for (const o of [a, b]) for (const [f, d] of o.dmgs) all.set(f, (all.get(f) || 0) + d);
		for (const [f, total] of all) {
			const da = a.dmgs.get(f) || 0, db = b.dmgs.get(f) || 0;
			const fhp = hpFrac(f);
			if (da && db) {
				if (da >= fhp || db >= fhp) v -= Math.min(da, db) * this.P.overkill; // overkill
				else if (total >= fhp) v += this.P.combined_ko; // combined KO
			}
		}
		// spread move hitting the partner
		for (const [x, y] of [[a, b], [b, a]]) {
			if (x.allyHit) {
				const protectedPartner = y.kind === 'move' && y.move && PROTECT.has(y.move.id);
				if (!protectedPartner) v -= x.allyHit * this.P.ally_hit;
				else v += 0.05;
			}
			if (x.move?.id === 'helpinghand' && y.kind === 'move' && y.move?.category !== 'Status') {
				v += 0.4 * Math.max(0, ...[...y.dmgs.values()]);
			}
			if (x.move && REDIRECT.has(x.move.id) && y.move && (y.move.id === 'trickroom' || SETUP.has(y.move.id))) v += 0.25;
		}
		// one Mega Evolution per side
		return v;
	}

	// ------------------------------------------------------------------ lookahead (one turn, against the foe's likely choices)
	/** The foe's likely pairs of actions, scored by the same heuristics from its side: [{ a, b, w }] (w sums to 1). */
	foeModel(battle, side) {
		const fs = side.foe, req = fs.activeRequest;
		if (!req || req.wait || req.teamPreview || req.forceSwitch || !req.active) return null;
		const per = req.active.map((a, i) => {
			const f = fs.active[i];
			if (!a || !f || f.fainted || a.commanding || f.volatiles['commanding']) return null;
			return this.options(battle, fs, i, a);
		});
		const pairs = [];
		for (const a of per[0] || [null]) for (const b of per[1] || [null]) {
			if (!a && !b) continue;
			const v = a && b ? this.pairValue(a, b) : (a || b).value;
			if (v > -50) pairs.push({ a, b, v });
		}
		if (!pairs.length) return null;
		pairs.sort((x, y) => y.v - x.v);
		const top = pairs.slice(0, this.P.look_foe);
		const T = Math.max(0.01, this.P.foe_temp);
		let sum = 0;
		for (const p of top) { p.w = Math.exp((p.v - top[0].v) / T); sum += p.w; }
		for (const p of top) p.w /= sum;
		return top;
	}

	/**
	 * Plays one turn in the head: both sides' actions in priority / speed order, with Protect, Fake Out flinches,
	 * redirection, switches, KOs before moving and moves that go to the other foe when their target is down.
	 * Returns (value of my side's actions) - (value of the foe's), in the same units as the option values.
	 */
	playTurn(battle, side, mine, theirs) {
		const P = this.P;
		const acts = [];
		for (const o of mine) if (o) acts.push({ o, s: 0 });
		for (const o of theirs) if (o) acts.push({ o, s: 1 });
		const hp = new Map();
		const H = p => { let v = hp.get(p); if (v === undefined) { v = hpFrac(p); hp.set(p, v); } return v; };
		const tr = !!battle.field.pseudoWeather.trickroom;
		const guarded = new Set(), flinched = new Set(), into = new Map(), byUser = new Map(), moved = new Set();
		const redirector = [null, null], redirectMove = [null, null];
		for (const { o, s } of acts) {
			if (o.guard) guarded.add(o.user);
			if (o.redirect) { redirector[s] = o.user; redirectMove[s] = o.redirect; }
			if (o.kind === 'switch') into.set(o.user, o.incoming);
			byUser.set(o.user, o);
		}
		// a Pokémon that Mega Evolves this turn already moves at its Mega's Speed
		const spd = o => this.speedOf(o.user) * (o.mega && o.kind === 'move' ? (this.megaInfo(battle, o.user)?.spe || 1) : 1);
		acts.sort((x, y) => (y.o.prio || 0) - (x.o.prio || 0) || (tr ? spd(x.o) - spd(y.o) : spd(y.o) - spd(x.o)));
		const score = [0, 0];
		const sides = [side, side.foe];
		for (const { o, s } of acts) {
			const u = o.user;
			if (o.kind === 'switch') { score[s] += o.value; continue; }
			if (H(u) <= 0 || flinched.has(u)) continue; // fainted or flinched before moving: the action is lost
			moved.add(u);
			if (o.status) { score[s] += o.guard ? 0.03 : o.value; continue; }
			score[s] += o.extra || 0;
			const foeSide = sides[1 - s];
			for (const [f, d0] of o.dmgs) {
				// Sucker Punch fails unless its target is about to attack
				if (o.move.id === 'suckerpunch') { const ta = byUser.get(f); if (!ta || ta.status || ta.kind === 'switch' || moved.has(f)) continue; }
				let t = f, d = d0;
				if (o.single) {
					const r = redirector[1 - s];
					if (r && r !== t && H(r) > 0 && !(redirectMove[1 - s] === 'ragepowder' && (this.hasType(u, 'Grass') || u.ability === 'overcoat'))
						&& !['stalwart', 'propellertail'].includes(u.ability)) t = r;
					else if (H(t) <= 0) t = foeSide.active.find(x => x && x !== f && !x.fainted && H(x) > 0) || null;
					if (!t) continue;
				}
				if (into.has(t)) t = into.get(t);
				if (t !== f) d = this.estimate(battle, u, t, o.move, { spread: !o.single && o.dmgs.size > 1 });
				const h = H(t);
				if (h <= 0 || guarded.has(t) || !(d > 0)) continue;
				score[s] += Math.min(d, h) + (d >= h ? P.ko_bonus : 0) + (o.extras?.get(f) || 0);
				hp.set(t, h - d);
				if (o.move.id === 'fakeout' && d > 0) flinched.add(t);
			}
			if (o.allyHit) {
				const partner = sides[s].active.find(x => x && x !== u && !x.fainted);
				if (partner && !guarded.has(partner) && !into.has(partner)) { score[s] -= o.allyHit * P.ally_hit; hp.set(partner, H(partner) - o.allyHit); }
			}
		}
		return score[0] - score[1];
	}

	/** Pair bonuses the turn play-out does not see (Follow Me covering Trick Room or a boost, Helping Hand). */
	synergy(a, b) {
		let v = 0;
		for (const [x, y] of [[a, b], [b, a]]) {
			if (!x || !y) continue;
			if (x.move?.id === 'helpinghand' && y.kind === 'move' && y.move?.category !== 'Status') v += 0.4 * Math.max(0, ...[...y.dmgs.values()]);
			if (x.redirect && y.move && (y.move.id === 'trickroom' || SETUP.has(y.move.id))) v += 0.25;
		}
		return v;
	}

	softmaxPick(items, key) {
		const T = this.temperature;
		const max = Math.max(...items.map(key));
		const ws = items.map(x => Math.exp((key(x) - max) / T));
		const sum = ws.reduce((a, b) => a + b, 0);
		let r = this.rng() * sum;
		for (let k = 0; k < items.length; k++) { r -= ws[k]; if (r <= 0) return items[k]; }
		return items[items.length - 1];
	}

	fmt(o, megaUsed) {
		if (o.kind === 'switch') return `switch ${o.index}`;
		let s = `move ${o.index}`;
		if (o.target !== null && o.target !== undefined && !o.locked) s += ` ${o.target}`;
		if (o.mega && !megaUsed) s += ' mega';
		return s;
	}

	forcedSwitch(battle, side, req) {
		const used = new Set();
		const parts = [];
		const picked = battle.ruleTable.pickedTeamSize || side.pokemon.length;
		req.forceSwitch.forEach((must, i) => {
			if (!must) { parts.push('pass'); return; }
			const bench = side.pokemon.map((p, k) => ({ p, k: k + 1 }))
				.filter(({ p, k }) => k > side.active.length && k <= picked && !p.fainted && p.hp > 0 && !used.has(k));
			if (!bench.length) { parts.push('pass'); return; }
			const scored = bench.map(({ p, k }) => {
				const foes = alive(side.foe.active);
				const off = Math.max(0, ...foes.map(f => Math.min(1, this.bestHit(battle, p, f))));
				const def = foes.reduce((s, f) => s + this.bestHit(battle, f, p), 0);
				// HP left counts: a Pokémon that drops before acting (slower and KO'd by the foes) wastes its hit
				const hp = hpFrac(p);
				const fast = foes.length && foes.every(f => this.movesFirst(battle, p, f));
				const survives = def < hp || fast;
				return { k, v: off * (survives ? 1 : 0.35) - 0.5 * def + 0.3 * hp + (this.rng() - 0.5) * 0.1 };
			}).sort((x, y) => y.v - x.v);
			used.add(scored[0].k);
			parts.push(`switch ${scored[0].k}`);
		});
		return parts.join(', ');
	}

	choose(battle, side) {
		const req = side.activeRequest;
		if (!req || req.wait) return null;
		this.cache.clear();
		if (req.teamPreview) return this.teamPreview(battle, side);
		if (req.forceSwitch) return this.forcedSwitch(battle, side, req);
		const per = req.active.map((a, i) => {
			const me = side.active[i];
			if (!me || me.fainted || a.commanding || me.volatiles['commanding']) return null; // Tatsugiri inside Dondozo: 'pass'
			return this.options(battle, side, i, a);
		});
		const A = per[0] || [null], B = per[1] || [null];
		const pairs = [];
		for (const a of A) for (const b of B) {
			if (!a && !b) continue;
			const v = a && b ? this.pairValue(a, b) : (a || b).value;
			pairs.push({ a, b, v });
		}
		let pool = pairs;
		if (this.P.lookahead && pairs.length > 1) {
			const foe = this.foeModel(battle, side);
			if (foe) {
				pool = pairs.filter(p => p.v > -50).sort((x, y) => y.v - x.v).slice(0, this.P.look_mine);
				for (const p of pool) {
					let e = 0;
					for (const q of foe) e += q.w * this.playTurn(battle, side, [p.a, p.b], [q.a, q.b]);
					p.v = e + this.synergy(p.a, p.b);
				}
			}
		}
		const pick = this.P.search_turns > 0 && battle.turn <= this.P.search_turns && pool.length > 1
			? this.search(battle, side, pool) || this.softmaxPick(pool, p => p.v)
			: this.softmaxPick(pool, p => p.v);
		const parts = [];
		let megaUsed = false;
		for (const [i, o] of [[0, pick.a], [1, pick.b]]) {
			if (!req.active[i]) continue;
			if (!o) { parts.push(per[i] === null && req.active[i] ? 'pass' : 'default'); continue; }
			parts.push(this.fmt(o, megaUsed));
			if (o.mega && o.kind === 'move') megaUsed = true;
		}
		return parts.join(', ');
	}
}

/**
 * Search (early turns): the best few pairs of actions are played out in copies of the battle, against the foe's most
 * likely answers, for a few turns (both sides then played by the normal AI), with fresh random numbers in each copy
 * (no peeking at the real ones, nor at the foe's real choice). Same seeds for every own option, so luck cancels out.
 * Each copy ends with a score: win / loss, else Pokémon left and their HP.
 */
Bot.prototype.search = function (battle, side, pool) {
	const P = this.P;
	const { Battle, PRNG, seedFrom } = require('./sim');
	const mine = pool.slice().sort((x, y) => y.v - x.v).slice(0, P.search_mine);
	let foe = this.foeModel(battle, side);
	if (!foe || !foe.length) return null;
	foe = foe.slice(0, P.search_foe);
	const tw = foe.reduce((a, q) => a + q.w, 0);
	const myReq = side.activeRequest, foeReq = side.foe.activeRequest;
	const str = (req, pick) => {
		const parts = []; let megaUsed = false;
		for (const [i, o] of [[0, pick.a], [1, pick.b]]) {
			if (!req || !req.active || !req.active[i]) continue;
			if (!o) { parts.push('default'); continue; }
			parts.push(this.fmt(o, megaUsed)); if (o.mega && o.kind === 'move') megaUsed = true;
		}
		return parts.join(', ');
	};
	const inner = Object.assign({}, P, { search_turns: 0, preview_sims: 0 });
	const json = battle.toJSON();
	const me = side.n, start = battle.turn;
	const seed0 = Math.floor(this.rng() * 1e9);
	const tryChoose = (b, sd, c) => {
		let ok = false;
		try { ok = b.choose(sd.id, c); } catch (e) { ok = false; }
		if (!ok) { try { sd.choice.error = ''; sd.clearChoice?.(); sd.autoChoose(); if (b.allChoicesDone()) b.commitChoices(); } catch (e) {} }
	};
	const value = b => {
		if (b.ended) return b.winner === b.sides[me].name ? 1 : b.winner ? 0 : 0.5;
		const sc = sd => sd.pokemon.slice(0, 4).reduce((a, p) => a + (p.fainted || p.hp <= 0 ? 0 : 0.5 + 0.5 * p.hp / p.maxhp), 0);
		return 1 / (1 + Math.exp(-1.2 * (sc(b.sides[me]) - sc(b.sides[1 - me]))));
	};
	for (const c of mine) {
		const myStr = str(myReq, c);
		let e = 0;
		foe.forEach((q, qi) => {
			const foeStr = str(foeReq, q);
			let v = 0;
			for (let r = 0; r < P.search_rolls; r++) {
				const b = Battle.fromJSON(json);
				b.log = []; b.sentLogPos = 0; // the copy shares the log array with the real battle otherwise
				b.prng = new PRNG(seedFrom(seed0 + qi * 1009 + r * 7919));
				for (const sd of b.sides) { try { sd.clearChoice(); } catch (e) {} }
				tryChoose(b, b.sides[me], myStr);
				if (!b.ended && b.turn === start) tryChoose(b, b.sides[1 - me], foeStr);
				const rng = (() => { let a = (seed0 + qi * 31 + r) >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; })();
				const bots = [new Bot({ rng, params: inner }), new Bot({ rng, params: inner })];
				let guard = 0;
				while (!b.ended && b.turn <= start + P.search_depth && guard++ < 60) {
					let progressed = false;
					for (let s = 0; s < 2; s++) {
						const sd = b.sides[s], req = sd.activeRequest;
						if (!req || req.wait || sd.isChoiceDone()) continue;
						let ch = null;
						try { ch = bots[s].choose(b, sd); } catch (e) { ch = null; }
						if (ch) { tryChoose(b, sd, ch); progressed = true; } else { try { sd.autoChoose(); if (b.allChoicesDone()) b.commitChoices(); progressed = true; } catch (e) {} }
					}
					if (!progressed) break;
				}
				v += value(b);
			}
			e += (q.w / tw) * v / P.search_rolls;
		});
		c.search = e;
	}
	mine.sort((x, y) => y.search - x.search);
	return mine[0];
};

/** Bumped when the way the AI plays changes (2: one-turn lookahead; 3: rule fixes, Mega choice, replacements): training restarts its step size. */
const AI_VERSION = 3;

module.exports = { Bot, DEFAULTS, FIXED, AI_VERSION };
