// Checksum of everything in src/, so that the test can tell when gta7.js is out of date.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
export function kallsumma() {
  const dir = new URL('../src/', import.meta.url), h = createHash('sha256');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js')).sort()) h.update(f).update(fs.readFileSync(new URL(f, dir), 'utf8').replace(/\r\n/g, '\n'));
  return h.digest('hex').slice(0, 16);
}
