// Node helper for train/seed-link.mjs: reads Try my walk links the way the page does. One JSON line per link:
// {"walk": {...}} or {"error": "..."}. The page knows one body, body/stock; any other body_sha is a custom body.
// Usage: node train/tools/seed_link_cli.mjs LINK [LINK ...]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webcrypto } from 'node:crypto';
import { canonicalSha256 } from '../canon.mjs';
import { readSeedLink, seedWalk } from '../seed-link.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const json = JSON.parse(readFileSync(path.join(KIT, 'body', 'stock', 'body.json'), 'utf8'));
const stock = { json, sha256: await canonicalSha256(json, webcrypto.subtle) };
for (const link of process.argv.slice(2)) {
  try {
    console.log(JSON.stringify({ walk: await seedWalk(readSeedLink(link), stock, webcrypto.subtle) }));
  } catch (e) {
    console.log(JSON.stringify({ error: e.message }));
  }
}
