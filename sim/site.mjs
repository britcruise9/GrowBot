// sim/site.mjs: copies exactly the files the web sim page loads into one folder, in the kit's layout, and checks every
// hash on the way. Node 18 or newer, no packages. It writes only inside OUTDIR.
//
//   node sim/site.mjs OUTDIR [--live-root DIR]
//
// The page is then OUTDIR/sim/index.html (on growbot.dev: vercel-app/walk/ gives https://growbot.dev/walk/sim/).
// --live-root DIR: the site's own root (vercel-app). Also fails when a runtime the sim pins differs from the one the
// site serves at its own path (for example a newer /normal-spin.js): then the sim needs updating before it ships.
// The list of files comes from the page itself: FILES and EXTRA in sim/app.mjs, policies/index.json, vendor/pins.json.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalSha256 } from '../train/canon.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.resolve(HERE, '..');
const args = process.argv.slice(2);
const OUT = args[0] && !args[0].startsWith('--') ? path.resolve(args[0]) : null;
const LIVE = args.includes('--live-root') ? path.resolve(args[args.indexOf('--live-root') + 1]) : null;
if (!OUT) { console.log('usage: node sim/site.mjs OUTDIR [--live-root DIR]'); process.exit(2); }
if (OUT === KIT || OUT.startsWith(KIT + path.sep)) { console.log('FAIL OUTDIR must be outside the kit'); process.exit(2); }

let fails = 0;
const line = (ok, s) => { console.log((ok ? 'PASS ' : 'FAIL ') + s); if (!ok) fails++; return ok; };
const sha = (b) => createHash('sha256').update(b).digest('hex');
const read = (p) => readFileSync(path.join(KIT, p));

// Where each runtime the page pins lives on growbot.dev (vercel-app), for --live-root.
const LIVE_PATH = {
  'train/policy-residual.mjs': 'policy-residual.mjs',
  'app/forward-walk.js': 'forward-walk.js', 'app/normal-spin.js': 'normal-spin.js',
  'app/optional-gyro-bench/runner.mjs': 'optional-gyro-bench/runner.mjs',
  'app/optional-gyro-bench/baseline-runner.mjs': 'optional-gyro-bench/baseline-runner.mjs',
  'app/growbot_runner.js': 'growbot_runner.js', 'app/growbot_policy.js': 'growbot_policy.js',
  'app/spin-wire.js': 'spin-wire.js', 'app/v3/body.json': 'v3/body.json',
};

async function main() {
  const appText = read('sim/app.mjs').toString('utf8');
  const quoted = (re) => Array.from(appText.matchAll(re), (m) => m[1]);
  const files = new Map();   // kit path -> expected sha256 (or null: checked another way below)
  for (const p of ['sim/index.html', 'sim/app.mjs', 'sim/sim.mjs', 'sim/walk.mjs', 'sim/view.mjs', 'sim/vendor/README.md',
    'sim/vendor/pins.json', 'train/canon.mjs', 'train/seed-link.mjs']) files.set(p, null);
  // FILES in app.mjs (body, xml, seeds, index, episodes, runtime) and EXTRA (pinned runtimes)
  for (const p of quoted(/'((?:body|policies|sim|train)\/[^' ]+\.[a-z]+)'/g)) if (!files.has(p)) files.set(p, null);
  const pins = {};
  for (const m of appText.matchAll(/'(app\/[^']+)': '([0-9a-f]{64})'/g)) pins[m[1]] = m[2];
  const runtimeSha = (appText.match(/RUNTIME_SHA = '([0-9a-f]{64})'/) || [])[1];
  for (const m of appText.matchAll(/'(app\/[^']+)': RUNTIME_SHA/g)) pins[m[1]] = runtimeSha;
  pins['train/policy-residual.mjs'] = runtimeSha;
  for (const p of Object.keys(pins)) files.set(p, pins[p]);
  const vendor = JSON.parse(read('sim/vendor/pins.json'));
  for (const p of Object.keys(vendor)) files.set(p, vendor[p]);
  const index = JSON.parse(read('policies/index.json'));
  for (const row of index.policies) files.set('policies/' + row.file, row.sha256);

  // the chain the page checks at load: body.xml in body.json, body.json's hash in episodes.json
  const body = JSON.parse(read('body/stock/body.json')), eps = JSON.parse(read('sim/episodes.json'));
  const bodySha = await canonicalSha256(body, webcrypto.subtle);
  line(sha(read('body/stock/body.xml')) === body.wiring.sim_xml.sha256, 'body.xml matches body.json');
  line(bodySha === eps.body_sha256, 'sim/episodes.json was made for this body.json');

  let bytes = 0;
  for (const [p, want] of files) {
    const src = path.join(KIT, p);
    if (!existsSync(src)) { line(false, 'missing in the kit: ' + p); continue; }
    const b = readFileSync(src);
    let got = sha(p === 'train/policy-residual.mjs' ? Buffer.from(b.toString('utf8').replace(/\r\n/g, '\n')) : b);
    if (want && got !== want) { line(false, p + ' is not the pinned file (' + got.slice(0, 12) + ', pinned ' + want.slice(0, 12) + ')'); continue; }
    const dst = path.join(OUT, p);
    mkdirSync(path.dirname(dst), { recursive: true });
    writeFileSync(dst, b);
    bytes += b.length;
    if (LIVE && LIVE_PATH[p]) {
      const lp = path.join(LIVE, LIVE_PATH[p]);
      const same = existsSync(lp) && sha(readFileSync(lp)) === sha(b);
      line(same, 'the site serves the same ' + LIVE_PATH[p] + ' as the sim pins' + (same ? '' : ': update and re-check the sim before shipping'));
    }
  }
  const extra = [];
  (function walk(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (!files.has(path.relative(OUT, f).split(path.sep).join('/'))) extra.push(path.relative(OUT, f));
    }
  })(OUT);
  line(!extra.length, extra.length ? OUT + ' also holds files the page does not load (left from an older copy?): ' + extra.join(', ') : 'nothing else in ' + OUT);
  line(fails === 0, 'copied ' + files.size + ' files, ' + (bytes / 1048576).toFixed(1) + ' MB, to ' + OUT + ' (page: ' + path.join(OUT, 'sim', 'index.html') + ')');
}

main().catch((e) => line(false, 'site stopped: ' + (e && e.stack || e))).then(() => {
  console.log(fails ? 'site: ' + fails + ' FAIL' : 'site: all PASS');
  process.exit(fails ? 1 : 0);
});
