'use strict';
/**
 * Turns what the user submits into a Showdown paste:
 *   - a Showdown paste (returned as is)
 *   - a vrpastes.com link  (https://www.vrpastes.com/<id>)  -> Victory Road paste API (stat points included when the owner shares them)
 *   - a pokepast.es link   (https://pokepast.es/<id>)       -> /json
 * Node needs the Windows certificate store on this PC: start the server with NODE_OPTIONS=--use-system-ca.
 */
const LABEL = { hp: 'HP', atk: 'Atk', def: 'Def', spa: 'SpA', spd: 'SpD', spe: 'Spe' };

async function getJSON(url) {
	const r = await fetch(url, { headers: { 'User-Agent': 'vgc-coach/1.0 (personal research tool)' } });
	if (!r.ok) throw new Error(`${url} answered ${r.status}`);
	return r.json();
}

function vrToPaste(data) {
	return data.teams.map(p => {
		const gender = p.gender && !/-F$/.test(p.species) ? ` (${p.gender})` : '';
		const lines = [`${p.species}${gender}${p.item ? ' @ ' + p.item : ''}`];
		if (p.ability) lines.push(`Ability: ${p.ability}`);
		lines.push('Level: 50');
		const evs = p.evs && Object.entries(p.evs).filter(([, v]) => v);
		if (evs && evs.length) lines.push('EVs: ' + evs.map(([k, v]) => `${v} ${LABEL[k] || k}`).join(' / '));
		if (p.nature) lines.push(`${p.nature} Nature`);
		for (const m of p.moves || []) lines.push(`- ${m}`);
		return lines.join('\n');
	}).join('\n\n');
}

/** Returns { paste, source, title, hasStatPoints }. */
async function resolveTeam(input) {
	const text = String(input || '').trim();
	let m = text.match(/^(?:https?:\/\/)?(?:www\.)?vrpastes\.com\/([A-Za-z0-9_-]+)\/?$/);
	if (m) {
		const data = await getJSON(`https://vrpaste-backend.vercel.app/api/paste/${m[1]}?lang=english`);
		if (!data.teams || !data.teams.length) throw new Error('This vrpastes link has no team (it may be password protected)');
		const paste = vrToPaste(data);
		return { paste, source: text, title: data.title, hasStatPoints: data.teams.some(p => p.evs && Object.keys(p.evs).length) };
	}
	m = text.match(/^(?:https?:\/\/)?(?:www\.)?pokepast\.es\/([a-f0-9]+)\/?(?:raw|json)?$/);
	if (m) {
		const data = await getJSON(`https://pokepast.es/${m[1]}/json`);
		return { paste: data.paste.replace(/\r/g, ''), source: text, title: data.title, hasStatPoints: /EVs:/.test(data.paste) };
	}
	if (/^https?:\/\//.test(text)) throw new Error('Only vrpastes.com and pokepast.es links are supported. You can also paste the team itself.');
	return { paste: text, source: 'paste', title: null, hasStatPoints: /EVs:/.test(text) };
}

module.exports = { resolveTeam };
