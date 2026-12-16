// Browser stand-in for Node's fs: files the engine reads (data/meta.json, data/bot_params.json...) are served from memory.
const files = (globalThis.__vgcFiles = globalThis.__vgcFiles || {});
function key(p) { return String(p).replace(/\\/g, '/').replace(/^.*\/data\//, 'data/'); }
module.exports = {
	readFileSync(p) { const k = key(p); if (!(k in files)) { const e = new Error('ENOENT: ' + k); e.code = 'ENOENT'; throw e; } return files[k]; },
	existsSync(p) { return key(p) in files; },
	statSync(p) { const k = key(p); if (!(k in files)) { const e = new Error('ENOENT: ' + k); e.code = 'ENOENT'; throw e; } return { mtimeMs: (globalThis.__vgcFileTimes || {})[k] || 1 }; },
	writeFileSync() {}, mkdirSync() {}, readdirSync() { return []; },
	setFile(k, text) { files[k] = text; (globalThis.__vgcFileTimes = globalThis.__vgcFileTimes || {})[k] = Date.now(); },
};
