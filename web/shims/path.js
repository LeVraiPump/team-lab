// Minimal POSIX path for the browser bundle.
function norm(parts) { const out = []; for (const p of parts) { if (!p || p === '.') continue; if (p === '..') out.pop(); else out.push(p); } return out; }
const join = (...a) => { const s = a.join('/').replace(/\\/g, '/'); return (s.startsWith('/') ? '/' : '') + norm(s.split('/')).join('/'); };
const resolve = (...a) => { let s = ''; for (const x of a) { const y = String(x).replace(/\\/g, '/'); s = y.startsWith('/') ? y : s + '/' + y; } return '/' + norm(s.split('/')).join('/'); };
module.exports = { join, resolve, dirname: p => p.replace(/\/[^/]*$/, '') || '/', basename: p => p.replace(/^.*\//, ''), extname: p => (p.match(/\.[^./]*$/) || [''])[0], sep: '/' };
