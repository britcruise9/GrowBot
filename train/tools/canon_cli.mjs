// Node helper for train/canon.mjs: prints one JSON line per file, {file, sha256, hex} (hex = canonical bytes).
// Usage: node train/tools/canon_cli.mjs FILE.json [FILE.json ...]
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { canonicalBytes, sha256Hex } from '../canon.mjs';

for (const file of process.argv.slice(2)) {
  const bytes = canonicalBytes(JSON.parse(readFileSync(file, 'utf8')));
  const sha256 = await sha256Hex(bytes, webcrypto.subtle);
  console.log(JSON.stringify({ file, sha256, hex: Buffer.from(bytes).toString('hex') }));
}
