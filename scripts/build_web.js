'use strict';
/**
 * Builds the phone / web version of VGC Coach into site/: a static site where the engine runs in the browser
 * (Web Workers), no server needed. Run: node scripts/build_web.js
 *   site/index.html      the app (web/index.html + web/webapi.js)
 *   site/engine.js       engine + Pokémon Showdown (only base + champions data) bundled with esbuild
 *   site/data/*.json     meta, ranking, tuned AI weights
 *   site/manifest.webmanifest, site/sw.js, site/icon-*.png   installable app (PWA), works offline
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const PS = path.join(ROOT, 'vendor', 'pokemon-showdown');
const esbuild = require(path.join(PS, 'node_modules', 'esbuild'));
const OUT = path.join(ROOT, 'site');

const MODS = ['champions'];
const DATA_FILES = ['abilities', 'rulesets', 'formats-data', 'items', 'learnsets', 'moves', 'natures', 'pokedex', 'pokemongo', 'scripts', 'conditions', 'typechart', 'aliases'];

// every data file Showdown may load for the format, as static requires the bundler can follow
function dataModule() {
	const lines = ['module.exports = {'];
	const add = (key, file) => { if (fs.existsSync(file + '.js')) lines.push(`  ${JSON.stringify(key)}: () => require(${JSON.stringify(file.replace(/\\/g, '/') + '.js')}),`); };
	for (const f of DATA_FILES) add('/data/' + f, path.join(PS, 'dist', 'data', f));
	for (const m of MODS) for (const f of DATA_FILES) add(`/data/mods/${m}/${f}`, path.join(PS, 'dist', 'data', 'mods', m, f));
	lines.push('};');
	return lines.join('\n');
}

const psPlugin = {
	name: 'vgc-ps',
	setup(build) {
		// Node-only parts of Showdown (server, tools, networking, child processes, random battles) are never used here
		const NODE = /^(node:)?(crypto|events|stream|net|child_process|url|http|https|process|timers|buffer|tls|cluster|assert|zlib|string_decoder|repl|querystring|os|module|dns|fs\/promises|worker_threads|better-sqlite3|node-oom-heapdump)$/;
		build.onResolve({ filter: NODE }, () => ({ path: 'empty', namespace: 'vgc-empty' }));
		build.onLoad({ filter: /.*/, namespace: 'vgc-empty' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
		build.onLoad({ filter: /dist[\\/](server|tools|data[\\/]random-battles)[\\/].*\.js$|dist[\\/]lib[\\/](net|process-manager|repl|sql|crashlogger)\.js$/ }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
		build.onResolve({ filter: /^vgc-data$/ }, () => ({ path: 'vgc-data', namespace: 'vgc' }));
		build.onLoad({ filter: /.*/, namespace: 'vgc' }, () => ({ contents: dataModule(), resolveDir: ROOT, loader: 'js' }));
		build.onResolve({ filter: /pokemon-showdown[\\/]dist[\\/]sim$/ }, () => ({ path: path.join(ROOT, 'web', 'ps-entry.js') }));
		build.onResolve({ filter: /^(node:)?(fs|path|util)$/ }, a => ({ path: path.join(ROOT, 'web', 'shims', a.path.replace('node:', '') + '.js') }));
		// Showdown loads its data with require(<computed path>): route those through the static table
		build.onLoad({ filter: /dist[\\/]sim[\\/](dex|dex-text|dex-formats)\.js$/ }, a => {
			let src = fs.readFileSync(a.path, 'utf8');
			src = src.replace(/require\(filePath\)/g, 'require("vgc-data-loader")(filePath)')
				.replace(/require\(path\.resolve\(DATA_DIR, "aliases"\)\)/g, 'require("vgc-data-loader")("/data/aliases")')
				.replace(/fs\.readdirSync\(MODS_DIR\)/g, JSON.stringify(MODS))
				.replace(/require\(`\$\{__dirname\}\/\.\.\/config\/custom-formats`\)/g, '(() => { throw Object.assign(new Error("none"), { code: "MODULE_NOT_FOUND" }); })()')
				.replace(/require\(`\$\{__dirname\}\/\.\.\/config\/formats`\)/g, '({ Formats: require("../config/formats").Formats.filter(f => f.section || !f.mod || ' + JSON.stringify(['gen9', ...MODS]) + '.includes(f.mod)) })');
			return { contents: src, loader: 'js' };
		});
		build.onResolve({ filter: /^vgc-data-loader$/ }, () => ({ path: 'vgc-data-loader', namespace: 'vgcl' }));
		build.onLoad({ filter: /.*/, namespace: 'vgcl' }, () => ({ resolveDir: ROOT, loader: 'js', contents: `
const table = require('vgc-data');
module.exports = p => { const k = String(p).replace(/\\\\/g, '/').replace(/^.*?(\\/data\\/)/, '/data/').replace(/\\.js$/, '');
  if (table[k]) return table[k]();
  const e = new Error('Cannot find module ' + k); e.code = 'MODULE_NOT_FOUND'; throw e; };` }));
		// engine/sim.js requires the simulator through a computed path
		build.onLoad({ filter: /engine[\\/]sim\.js$/ }, a => ({ loader: 'js', contents: fs.readFileSync(a.path, 'utf8').replace('require(PS)', "require('../web/ps-entry.js')") }));
	},
};

async function main() {
	fs.mkdirSync(path.join(OUT, 'data'), { recursive: true });
	const r = await esbuild.build({
		entryPoints: [path.join(ROOT, 'web', 'engine-entry.js')], bundle: true, outfile: path.join(OUT, 'engine.js'),
		platform: 'browser', format: 'iife', minify: true, target: ['es2020'], plugins: [psPlugin], logLevel: 'warning',
		define: { __dirname: '"/x/sim"', 'process.env.NODE_ENV': '"production"' },
		inject: [path.join(ROOT, 'web', 'shims', 'process.js')], metafile: true,
	});
	const size = fs.statSync(path.join(OUT, 'engine.js')).size;
	console.log(`engine.js ${(size / 1e6).toFixed(1)} MB`);
	for (const f of ['meta.json', 'ranking.json', 'bot_params.json', 'preview_model.json']) {
		const src = path.join(ROOT, 'data', f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT, 'data', f));
	}
	fs.mkdirSync(path.join(OUT, 'data', 'training'), { recursive: true });
	const ts = path.join(ROOT, 'data', 'training', 'status.json');
	if (fs.existsSync(ts)) fs.copyFileSync(ts, path.join(OUT, 'data', 'training', 'status.json'));
	const ds = path.join(ROOT, 'data', 'training', 'distill_status.json');
	if (fs.existsSync(ds)) fs.copyFileSync(ds, path.join(OUT, 'data', 'training', 'distill_status.json'));
	let html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
	const webapi = fs.readFileSync(path.join(ROOT, 'web', 'webapi.js'), 'utf8');
	const version = new Date().toISOString().slice(0, 16).replace('T', ' ');
	html = html.replace('<head>', `<head>\n<meta name="robots" content="noindex, nofollow, noarchive">\n<meta name="referrer" content="no-referrer">\n<link rel="manifest" href="manifest.webmanifest">\n<meta name="theme-color" content="#0f1218">\n<link rel="apple-touch-icon" href="icon-192.png">`)
		.replace('<script>', `<script>window.VGC_WEB = ${JSON.stringify({ version, repo: process.env.VGC_REPO || '' })};\n${webapi}\n</script>\n<script>`);
	fs.writeFileSync(path.join(OUT, 'index.html'), html);
	for (const f of ['manifest.webmanifest', 'icon-192.png', 'icon-512.png']) {
		const src = path.join(ROOT, 'web', 'pwa', f);
		if (fs.existsSync(src)) fs.copyFileSync(src, path.join(OUT, f));
	}
	const sw = fs.readFileSync(path.join(ROOT, 'web', 'pwa', 'sw.js'), 'utf8').replace('__VERSION__', version);
	fs.writeFileSync(path.join(OUT, 'sw.js'), sw);
	fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
	fs.writeFileSync(path.join(OUT, 'robots.txt'), 'User-agent: *\nDisallow: /\n');  // private tool: keep it out of search engines
	console.log('site/ built, version', version);
}
main().catch(e => { console.error(e); process.exit(1); });
