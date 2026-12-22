// The published page loads gta7.js, so it has to be rebuilt after every change in src/.
import fs from 'node:fs';
import { kallsumma } from '../tools/kallsumma.mjs';
const root = new URL('../', import.meta.url), read = (f) => fs.readFileSync(new URL(f, root), 'utf8');
const inne = read('gta7.js').slice(0, 200).match(/src:([0-9a-f]+)/)?.[1];
if (inne !== kallsumma()) { console.error('gta7.js är inte byggd efter senaste ändringen i src/. Kör: npm install && npm run build'); process.exit(1); }
const v = JSON.parse(read('package.json')).version;
if (!read('index.html').includes(`var V = '${v}'`)) { console.error(`index.html: ändra "var V" till '${v}', annars kan telefonen få en gammal gta7.js.`); process.exit(1); }
console.log('Bundle check passed');
