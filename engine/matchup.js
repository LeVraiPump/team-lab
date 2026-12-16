'use strict';
/**
 * Matchup analysis between two teams (A and B), played by the simulator AI:
 *   - every lead pair of A against every lead pair of B (15 x 15 with 6 Pokémon), the AI choosing the two in the back
 *   - plus games where both AIs choose everything themselves ("free play": what each side tends to bring)
 * From these: who is favoured, best / worst leads, back lines, the optimal lead mix of each side (zero-sum game),
 * per-Pokémon importance (win rate when brought vs left out), damage, KOs, and a written summary of the keys.
 * Open team sheets (no stat points) are completed by engine/spreads.js.
 */
const { toSets, validate, Dex, FORMAT } = require('./sim');
const { fillSpreads } = require('./spreads');
const { resolveTeam } = require('./importer');
const dex = Dex.forFormat(FORMAT);

const pairsOf = n => { const out = []; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) out.push([i, j]); return out; };
const key = p => p.join('-');

/** Solves A x = b (Gaussian elimination with partial pivoting). */
function solveLinear(A, b) {
	const n = b.length, M = A.map((r, i) => r.concat([b[i]]));
	for (let c = 0; c < n; c++) {
		let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
		[M[c], M[p]] = [M[p], M[c]];
		for (let r = 0; r < n; r++) { if (r === c || !M[c][c]) continue; const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
	}
	return M.map((r, i) => r[n] / (r[i] || 1));
}

/** Optimal mixed strategies of a zero-sum matrix game (A maximises M) by fictitious play. */
function solveGame(M, iters = 30000) {
	const m = M.length, n = M[0].length;
	const ca = new Array(m).fill(0), cb = new Array(n).fill(0), rowSum = new Array(m).fill(0), colSum = new Array(n).fill(0);
	let i = 0, j = 0;
	for (let t = 0; t < iters; t++) {
		ca[i]++; cb[j]++;
		for (let b = 0; b < n; b++) colSum[b] += M[i][b];
		for (let a = 0; a < m; a++) rowSum[a] += M[a][j];
		i = rowSum.indexOf(Math.max(...rowSum)); j = colSum.indexOf(Math.min(...colSum));
	}
	const p = ca.map(x => x / iters), q = cb.map(x => x / iters);
	let v = 0;
	for (let a = 0; a < m; a++) for (let b = 0; b < n; b++) v += p[a] * q[b] * M[a][b];
	return { p, q, value: v };
}

function speedInfo(set) {
	const sp = dex.species.get(set.species);
	const item = dex.items.get(set.item || '');
	let form = sp;
	if (item.megaStone) { const t = typeof item.megaStone === 'string' ? item.megaStone : item.megaStone[sp.name] || Object.values(item.megaStone)[0]; const f = dex.species.get(t); if (f.exists) form = f; }
	const nat = dex.natures.get(set.nature || 'Serious');
	const calc = b => { let v = b + ((set.evs && set.evs.spe) || 0) + 20; if (nat.plus === 'spe') v = Math.floor(v * 1.1); if (nat.minus === 'spe') v = Math.floor(v * 0.9); return v; };
	let speed = calc(form.baseStats.spe);
	const scarf = item.id === 'choicescarf';
	return { form: form.name, speed: scarf ? Math.floor(speed * 1.5) : speed, base_form_speed: form !== sp ? calc(sp.baseStats.spe) : null, scarf };
}

const ROLE_MOVES = {
	tailwind: 'Tailwind', trickroom: 'Trick Room', icywind: 'Icy Wind', electroweb: 'Electroweb', thunderwave: 'Thunder Wave',
	fakeout: 'Fake Out', followme: 'Follow Me', ragepowder: 'Rage Powder', partingshot: 'Parting Shot', helpinghand: 'Helping Hand',
	spore: 'Spore', sleeppowder: 'Sleep Powder', willowisp: 'Will-O-Wisp', reflect: 'Reflect', lightscreen: 'Light Screen', auroraveil: 'Aurora Veil',
	wideguard: 'Wide Guard', quickguard: 'Quick Guard', taunt: 'Taunt', encore: 'Encore', imprison: 'Imprison', perishsong: 'Perish Song',
};
const WEATHER_AB = { drought: 'sun', drizzle: 'rain', sandstream: 'sand', snowwarning: 'snow', psychicsurge: 'Psychic Terrain', grassysurge: 'Grassy Terrain', electricsurge: 'Electric Terrain', mistysurge: 'Misty Terrain' };

function roles(set) {
	const out = [];
	for (const m of set.moves || []) { const id = dex.moves.get(m).id; if (ROLE_MOVES[id]) out.push(ROLE_MOVES[id]); }
	const ab = dex.abilities.get(set.ability || '').id;
	if (ab === 'intimidate') out.push('Intimidate');
	if (WEATHER_AB[ab]) out.push(WEATHER_AB[ab][0] === WEATHER_AB[ab][0].toUpperCase() ? WEATHER_AB[ab] : WEATHER_AB[ab][0].toUpperCase() + WEATHER_AB[ab].slice(1));
	const item = dex.items.get(set.item || '');
	if (item.megaStone) out.push('Mega');
	return out;
}

async function analyseMatchup(pool, input, opts = {}, progress = () => {}) {
	const meta = require('./analysis').loadMeta();
	const teams = [];
	for (const [label, raw] of [['A', input.a], ['B', input.b]]) {
		const r = await resolveTeam(raw);
		const f = fillSpreads(r.paste, meta);
		const sets = toSets(f.paste);
		if (sets.length < 4) throw new Error(`Team ${label} needs at least 4 Pokémon`);
		teams.push({ label, title: r.title, paste: f.paste, sets, filled: f.filled, problems: validate(sets) });
	}
	const [A, B] = teams;
	const LA = pairsOf(A.sets.length), LB = pairsOf(B.sets.length);
	const G = Math.max(2, Math.round((opts.games || 16) / 2) * 2);   // games per lead pairing (even: both sides)
	const NAT = Math.max(50, opts.natural || 600);                   // free-play games
	const seed0 = opts.seed || 4242;
	const total = LA.length * LB.length * G + NAT;
	let done = 0;
	const tick = n => { done += n; progress(done / total, `${done.toLocaleString('en')} / ${total.toLocaleString('en')} games`); };

	const cellJobs = [];
	LA.forEach((la, a) => LB.forEach((lb, b) => {
		cellJobs.push(pool.detail(A.sets, B.sets, G, seed0 + (a * 31 + b) * 1009, { leads: [la, lb] }).then(g => { tick(g.length); return { a, b, games: g }; }));
	}));
	const natJobs = [];
	for (let k = 0; k < NAT; k += 50) natJobs.push(pool.detail(A.sets, B.sets, Math.min(50, NAT - k), seed0 + 7777777 + k, { leads: null }).then(g => { tick(g.length); return g; }));
	const cells = await Promise.all(cellJobs);
	const natural = (await Promise.all(natJobs)).flat();

	// ------------------------------------------------------------ lead matrix and optimal mixes
	const M = LA.map(() => LB.map(() => 0));
	for (const c of cells) M[c.a][c.b] = c.games.reduce((s, g) => s + g.win, 0) / c.games.length;
	const game = solveGame(M);
	const gridGames = cells.flatMap(c => c.games.map(g => ({ ...g, la: c.a, lb: c.b })));
	const natWin = natural.reduce((s, g) => s + g.win, 0) / natural.length;
	const gridWin = gridGames.reduce((s, g) => s + g.win, 0) / gridGames.length;

	// natural lead frequencies
	const natLead = [new Map(), new Map()];
	for (const g of natural) for (let t = 0; t < 2; t++) {
		const k = key(g.mons[t].map((m, i) => m.lead ? i : -1).filter(i => i >= 0));
		natLead[t].set(k, (natLead[t].get(k) || 0) + 1);
	}

	// ------------------------------------------------------------ leads of each team
	const leadTable = t => {
		const mine = t === 0 ? LA : LB, theirs = t === 0 ? LB : LA, team = teams[t], foe = teams[1 - t];
		const mix = t === 0 ? game.q : game.p; // the opponent's optimal mix
		const own = t === 0 ? game.p : game.q;
		return mine.map((l, i) => {
			const vs = theirs.map((_, j) => t === 0 ? M[i][j] : 1 - M[j][i]);
			const mean = vs.reduce((a, b) => a + b, 0) / vs.length;
			const worst = vs.indexOf(Math.min(...vs)), best = vs.indexOf(Math.max(...vs));
			const vsOptimal = vs.reduce((a, v, j) => a + v * mix[j], 0);
			// back lines the AI picked with this lead, and how they did
			const backs = new Map();
			for (const g of gridGames) {
				if ((t === 0 ? g.la : g.lb) !== i) continue;
				const k = key(g.mons[t].map((m, s) => m.brought && !m.lead ? s : -1).filter(s => s >= 0));
				const w = t === 0 ? g.win : 1 - g.win;
				const b = backs.get(k) || { n: 0, w: 0 }; b.n++; b.w += w; backs.set(k, b);
			}
			const nGames = [...backs.values()].reduce((a, b) => a + b.n, 0);
			const backList = [...backs.entries()].map(([k, b]) => ({ mons: k ? k.split('-').map(s => team.sets[+s].species) : [], share: b.n / nGames, win: b.w / b.n, n: b.n }))
				.sort((x, y) => y.n - x.n);
			return {
				lead: l.map(s => team.sets[s].species), slots: l, mean, vs_optimal: vsOptimal, optimal_share: own[i],
				natural_share: (natLead[t].get(key(l)) || 0) / natural.length,
				worst: { win: vs[worst], lead: theirs[worst].map(s => foe.sets[s].species) },
				best: { win: vs[best], lead: theirs[best].map(s => foe.sets[s].species) },
				backs: backList.slice(0, 4),
			};
		}).sort((x, y) => y.mean - x.mean);
	};
	const leads = [leadTable(0), leadTable(1)];

	// ------------------------------------------------------------ Pokémon of each team
	// importance: ridge regression of the result on which Pokémon each side brought (forced-lead games). Since every side
	// brings exactly 4, only differences matter: a Pokémon's value = its coefficient minus the average of its team's, i.e.
	// what the team gains when it plays instead of an average teammate, partners and opponents being accounted for.
	const nA = A.sets.length, nB = B.sets.length, F = nA + nB;
	const XtX = Array.from({ length: F }, () => new Array(F).fill(0)), Xty = new Array(F).fill(0);
	for (const g of gridGames.concat(natural)) {
		const x = g.mons[0].map(m => m.brought).concat(g.mons[1].map(m => m.brought));
		for (let i = 0; i < F; i++) { if (!x[i]) continue; Xty[i] += g.win - 0.5; for (let j = 0; j < F; j++) XtX[i][j] += x[j]; }
	}
	const lambda = 5;
	for (let i = 0; i < F; i++) XtX[i][i] += lambda;
	const coef = solveLinear(XtX, Xty);
	const centred = t => { const c = t === 0 ? coef.slice(0, nA) : coef.slice(nA).map(v => -v); const m = c.reduce((a, b) => a + b, 0) / c.length; return c.map(v => (v - m) * 4 / 3); };
	const value = [centred(0), centred(1)];
	const all = gridGames.concat(natural);
	const monTable = t => teams[t].sets.map((set, i) => {
		let b = 0, bw = 0, nb = 0, nbw = 0, dmg = 0, kos = 0, faint = 0, lead = 0, alive = 0;
		for (const g of all) {
			const m = g.mons[t][i], w = t === 0 ? g.win : 1 - g.win;
			if (m.brought) { b++; bw += w; dmg += m.dmg; kos += m.kos; faint += m.fainted; lead += m.lead; } else { nb++; nbw += w; }
		}
		let nat = 0, natW = 0, natLeadN = 0;
		for (const g of natural) { const m = g.mons[t][i]; if (m.brought) { nat++; natW += t === 0 ? g.win : 1 - g.win; } if (m.lead) natLeadN++; }
		// importance: win rate with it in the four minus without it, over the forced-lead games (every Pokémon is brought often there)
		let gb = 0, gbw = 0, gn = 0, gnw = 0;
		for (const g of gridGames) { const m = g.mons[t][i], w = t === 0 ? g.win : 1 - g.win; if (m.brought) { gb++; gbw += w; } else { gn++; gnw += w; } }
		const sp = speedInfo(set);
		return {
			species: set.species, item: set.item, ability: set.ability, nature: set.nature, moves: set.moves, spread: set.evs,
			form: sp.form, speed: sp.speed, scarf: sp.scarf, base_form_speed: sp.base_form_speed, roles: roles(set),
			bring_rate: nat / natural.length, lead_rate: natLeadN / natural.length,
			win_brought: gb ? gbw / gb : null, win_left: gn ? gnw / gn : null,
			impact: value[t][i], always: gn === 0,
			dmg: b ? dmg / b : 0, kos: b ? kos / b : 0, survival: b ? 1 - faint / b : 0, games_brought: b,
		};
	});
	const mons = [monTable(0), monTable(1)];

	const result = {
		teams: teams.map((t, i) => ({ label: t.label, title: t.title, paste: t.paste, filled: t.filled, problems: t.problems, species: t.sets.map(s => s.species) })),
		games: { per_pairing: G, pairings: LA.length * LB.length, free_play: natural.length, total: gridGames.length + natural.length },
		win: { optimal: game.value, free_play: natWin, average_leads: gridWin },
		matrix: { a: LA.map(l => l.map(s => A.sets[s].species)), b: LB.map(l => l.map(s => B.sets[s].species)), m: M, p: game.p, q: game.q },
		leads, mons,
		speed: teams.flatMap((t, ti) => mons[ti].map(m => ({ team: ti, species: m.form, speed: m.speed, scarf: m.scarf, base_form_speed: m.base_form_speed })))
			.sort((x, y) => y.speed - x.speed),
	};
	result.keys = writeKeys(result);
	return result;
}

// ---------------------------------------------------------------- written summary
const P = x => (100 * x).toFixed(0) + '%';
const names = l => l.join(' + ');
function writeKeys(R) {
	const L = ['A', 'B'];
	const out = { verdict: '', teams: [[], []], speed: [] };
	const v = R.win.optimal, fav = v >= 0.5 ? 0 : 1, edge = Math.abs(v - 0.5);
	const strength = edge >= 0.1 ? 'clearly favoured' : edge >= 0.05 ? 'favoured' : edge >= 0.02 ? 'slightly favoured' : null;
	out.verdict = strength
		? `Team ${L[fav]} is ${strength}: ${P(fav === 0 ? v : 1 - v)} when both sides pick their best leads (${P(fav === 0 ? R.win.free_play : 1 - R.win.free_play)} when the AI plays freely).`
		: `Even matchup: ${P(v)} for A when both sides pick their best leads, ${P(R.win.free_play)} in free play. Leads and in-game decisions will decide it.`;

	for (let t = 0; t < 2; t++) {
		const me = R.mons[t], foe = R.mons[1 - t], leads = R.leads[t], foeLeads = R.leads[1 - t];
		const lines = out.teams[t];
		const score = l => 0.5 * l.mean + 0.5 * l.vs_optimal;
		const best = leads.slice().sort((x, y) => score(y) - score(x))[0];
		const back = best.backs[0];
		lines.push(`Game plan: lead ${names(best.lead)}${back && back.mons.length ? ', with ' + names(back.mons) + ' in the back' : ''} — ${P(best.mean)} against every reply, ${P(best.vs_optimal)} against the opponent's best lead mix. Their best answer to it is ${names(best.worst.lead)} (you still win ${P(best.worst.win)}).`);
		const mixed = leads.filter(l => l.optimal_share >= 0.1).sort((x, y) => y.optimal_share - x.optimal_share);
		if (mixed.length > 1) lines.push(`Mix your leads: the best lead mix uses ${mixed.map(l => `${names(l.lead)} ${P(l.optimal_share)}`).join(', ')} of the time, so the opponent cannot prepare for one lead.`);
		const worst = leads[leads.length - 1];
		lines.push(`Do not lead ${names(worst.lead)}: ${P(worst.mean)} on average, ${P(worst.worst.win)} into ${names(worst.worst.lead)}.`);
		const byImpact = me.filter(m => m.impact != null).sort((x, y) => y.impact - x.impact);
		const key = byImpact[0];
		if (key) lines.push(`Key Pokémon: ${key.species} — playing it instead of an average teammate is worth ${key.impact >= 0 ? '+' : ''}${(100 * key.impact).toFixed(0)} pts of win rate. Keep it healthy; it should be in every four.`);
		const mvp = me.slice().sort((x, y) => y.kos - x.kos)[0];
		if (mvp && mvp !== key) lines.push(`Main damage dealer: ${mvp.species}, ${mvp.kos.toFixed(2)} KOs and ${P(mvp.dmg)} of a Pokémon's HP per game it plays.`);
		const always = me.filter(m => m.bring_rate >= 0.8).map(m => m.species);
		if (always.length) lines.push(`Always brought by the AI: ${always.join(', ')}.`);
		const never = me.filter(m => m.bring_rate < 0.15);
		if (never.length) lines.push(`Rarely or never brought: ${never.map(m => `${m.species} (${P(m.bring_rate)})`).join(', ')}.`);
		const dead = byImpact.filter(m => m.impact < -0.04);
		if (dead.length) lines.push(`Weak in this matchup: ${dead.map(m => `${m.species} (${(100 * m.impact).toFixed(0)} pts vs an average teammate)`).join(', ')} — leave ${dead.length > 1 ? 'them' : 'it'} at home if you can.`);
		const sleeper = me.filter(m => m.bring_rate < 0.15 && m.impact > 0.02);
		if (sleeper.length) lines.push(`Worth bringing although the AI rarely does: ${sleeper.map(m => `${m.species} (+${(100 * m.impact).toFixed(0)} pts)`).join(', ')}.`);
		const threat = foe.slice().sort((x, y) => y.kos - x.kos)[0];
		const foeKey = foe.filter(m => m.impact != null).sort((x, y) => y.impact - x.impact)[0];
		if (threat) lines.push(`Biggest threat: their ${threat.species} (${threat.kos.toFixed(2)} KOs per game it plays, brought ${P(threat.bring_rate)} of the time)${foeKey && foeKey !== threat ? `; their key Pokémon is ${foeKey.species} (+${(100 * foeKey.impact).toFixed(0)} pts for them)` : ''}. Plan how to remove or slow it down early.`);
		const foeRoles = [...new Set(foe.flatMap(m => m.roles.filter(r => ['Tailwind', 'Trick Room', 'Fake Out', 'Follow Me', 'Rage Powder', 'Intimidate', 'Wide Guard', 'Perish Song', 'Spore', 'Sleep Powder', 'Sun', 'Rain', 'Sand', 'Snow'].includes(r)).map(r => r + ' (' + m.species + ')')))];
		if (foeRoles.length) lines.push(`Their tools to play around: ${foeRoles.join(', ')}.`);
		const foeBest = foeLeads.slice().sort((x, y) => score(y) - score(x))[0];
		lines.push(`Expect ${names(foeBest.lead)} as their lead (their strongest one here); your best reply to it is ${names(foeBest.worst.lead)} (${P(1 - foeBest.worst.win)} for you).`);
	}

	// speed: who outspeeds whom, and speed control
	const S = R.speed;
	for (let t = 0; t < 2; t++) {
		const mine = S.filter(s => s.team === t), foe = S.filter(s => s.team !== t);
		const fastest = mine[0];
		const slower = foe.filter(f => f.speed < fastest.speed).length;
		out.speed.push(`${L[t]}: fastest is ${fastest.species} at ${fastest.speed}${fastest.scarf ? ' (Scarf)' : ''}, faster than ${slower} of ${foe.length} on the other side.`);
		const tw = R.mons[t].filter(m => m.roles.includes('Tailwind')).map(m => m.species), tr = R.mons[t].filter(m => m.roles.includes('Trick Room')).map(m => m.species);
		if (tw.length) {
			const doubled = mine.filter(s => !s.scarf).map(s => ({ ...s, tw: s.speed * 2 }));
			const outrun = doubled.filter(s => foe.every(f => s.tw > f.speed)).map(s => s.species);
			out.speed.push(`${L[t]} has Tailwind (${tw.join(', ')}): under it ${outrun.length ? outrun.join(', ') + ' outspeed' + (outrun.length === 1 ? 's' : '') + ' the whole opposing team' : 'not everything outspeeds them'}.`);
		}
		if (tr.length) out.speed.push(`${L[t]} has Trick Room (${tr.join(', ')}): the slowest move first, ${mine.slice().reverse().slice(0, 2).map(s => s.species + ' ' + s.speed).join(', ')}.`);
	}
	const ties = [];
	for (const a of S.filter(s => s.team === 0)) for (const b of S.filter(s => s.team === 1)) if (a.speed === b.speed) ties.push(`${a.species} / ${b.species} (${a.speed})`);
	if (ties.length) out.speed.push(`Speed ties: ${ties.join(', ')}.`);
	return out;
}

module.exports = { analyseMatchup, solveGame };
