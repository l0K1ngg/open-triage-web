// Sync shared files into the peer site so each site is a self-contained
// bundle. Single source of truth: runtime/runtime.js and bridge/*.
// Run: node scripts/sync-shared.mjs
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const copies = [
  ['runtime/runtime.js', 'peer/runtime/runtime.js'],
  ['bridge/bridge.html', 'peer/bridge/bridge.html'],
  ['bridge/bridge.js', 'peer/bridge/bridge.js']
];
for (const [from, to] of copies) {
  const dest = join(root, to);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(root, from), dest);
  console.log('copied', from, '->', to);
}
