// Node's util, as far as Showdown's simulator uses it
function isDeepStrictEqual(a, b) {
	if (a === b) return true;
	if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return Number.isNaN(a) && Number.isNaN(b);
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const ka = Object.keys(a), kb = Object.keys(b);
	if (ka.length !== kb.length) return false;
	return ka.every(k => isDeepStrictEqual(a[k], b[k]));
}
module.exports = { isDeepStrictEqual, inspect: x => { try { return JSON.stringify(x); } catch (e) { return String(x); } }, inherits(c, p) { Object.setPrototypeOf(c.prototype, p.prototype); } };
