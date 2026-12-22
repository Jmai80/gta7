// Packs src/ and three.js into one file, gta7.js, which is what the published page loads.
// One request instead of almost a hundred: if a single module got stuck on a phone, the game never started.
// Usage: npm install && npm run build
import { build } from 'esbuild';
import fs from 'node:fs';
import { kallsumma } from './kallsumma.mjs';

const three = { name: 'three-local', setup(b) {
  b.onResolve({ filter: /^https:\/\/cdn\.jsdelivr\.net\/npm\/three@/ }, (a) => ({ path: new URL('../node_modules/three/' + a.path.split(/three@[^/]+\//)[1], import.meta.url).pathname }));
} };
const r = await build({ entryPoints: ['src/main.js'], bundle: true, minify: true, format: 'esm', target: ['safari16', 'chrome100', 'firefox110'], legalComments: 'none', plugins: [three], write: false });
fs.writeFileSync('gta7.js', `/* GTA 7, byggd av tools/bygg.mjs. src:${kallsumma()} Innehåller three.js (MIT, three.js authors). */\n${r.outputFiles[0].text}`);
console.log(`gta7.js ${(fs.statSync('gta7.js').size / 1024).toFixed(0)} kB`);
