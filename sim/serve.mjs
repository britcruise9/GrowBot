// sim/serve.mjs: open the web sim on this computer. Node 18 or newer, no packages.
//   node sim/serve.mjs [PORT] [ROOT] [APPROOT]      then open http://localhost:8790/sim/
// Serves the kit folder (the page loads ../body, ../train, ../policies, ../app) to this computer only. ROOT serves
// another folder instead, for example one made by sim/site.mjs. APPROOT (optional) answers every path ROOT does not
// have: a copy of growbot.dev's vercel-app, so the page and the GrowBot app share one origin, as on growbot.dev, and
// Send to GrowBot shows (ROOT = the folder holding walk/, from sim/site.mjs).
// Opening sim/index.html as a file does not work: browsers block modules and fetch on file:// pages.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[3] ? path.resolve(process.argv[3]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2]) || 8790;
const APP = process.argv[4] ? path.resolve(process.argv[4]) : null;
const TYPES = { '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript', '.js': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm', '.xml': 'text/xml', '.svg': 'image/svg+xml', '.md': 'text/plain; charset=utf-8' };

createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const roots = APP ? [ROOT, APP] : [ROOT];
  for (const root of roots) {
    const file = path.resolve(root, '.' + p);
    if (!file.startsWith(root + path.sep) || file.split(path.sep).some((s) => s.startsWith('.') && s.length > 1)) {
      res.writeHead(403); return res.end('no');
    }
    try {
      const body = await readFile(file).catch(() => readFile(path.join(file, 'index.html')));   // a folder without its last slash, as Vercel serves it
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || (path.extname(file) ? 'application/octet-stream' : TYPES['.html']), 'Cache-Control': 'no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) { /* not in this root */ }
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, '127.0.0.1', () => console.log('web sim: http://localhost:' + PORT + '/sim/'));
