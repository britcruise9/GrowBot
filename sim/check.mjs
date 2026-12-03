// sim/check.mjs: the web sim's gate. Runs the page's own modules (sim.mjs, walk.mjs) in Node on the same
// vendored MuJoCo WASM build the page loads, and holds them against the kit's Python. Every line says PASS or FAIL.
//
//   node sim/check.mjs --py .venv/bin/python [--quick] [--live residual-v1.js]
//
//   1. vendor     the vendored files are the pinned bytes (sim/vendor/README.md)
//   2. episodes   sim/episodes.json is what train/env.py draws now
//   3. model      the page builds each episode's model exactly as env.py does (first 3 episodes, every field)
//   4. walk       the page's my-walk.json equals gb.py tune's file for the same knobs (all but train.how)
//   5. link       the page's Try my walk link equals gb.py qr's, and reads back (train/seed-link.mjs) into the walk
//   6. refuse     the page refuses exactly the walks train/parity.mjs walk refuses, plus those breaking the live Try my
//                 walk page's limits (with --live: the live page's own validate, from growbot.dev's residual-v1.js)
//   7. ticks      rhythm-only walks: the servo command the servo takes on every tick equals env.py's (exact)
//   8. distance   rhythm-only walks, 50 bench episodes (gb.py eval): browser vs Python, the table and its gate
//   9. send       Send to GrowBot writes what Try my walk's "Use this walk in my GrowBot" writes, and v3/next.html's
//                 rule reads it back (with --live only: growbot.dev's own residual-v1.js)
// --quick skips 7 and 8. GB_NODE: the node command for parity.mjs (default: this node).

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import loadMujoco from './vendor/mujoco-4.0.1/mujoco.js';
import { Sim, Episode, residualDriver, summary, clearDifference } from './sim.mjs';
import { tunedWalk, walkText, seedLink, checkWalk, pyRound, scaledSeed, sendToApp, resetApp, appSaved, APP_MARKER } from './walk.mjs';
import { canonicalSha256 } from '../train/canon.mjs';
import { readSeedLink, seedWalk } from '../train/seed-link.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.resolve(HERE, '..');
const at = (p) => path.join(KIT, p);
const args = process.argv.slice(2);
const PY = args.includes('--py') ? args[args.indexOf('--py') + 1] : process.env.GB_PYTHON;
const QUICK = args.includes('--quick');
const LIVE_JS = args.includes('--live') ? args[args.indexOf('--live') + 1] : null;
const NODE = process.env.GB_NODE || process.execPath;
if (!PY) { console.log('usage: node sim/check.mjs --py PYTHON [--quick]   (PYTHON: the kit venv, mujoco 4.0.1)'); process.exit(2); }

let fails = 0;
const line = (ok, s) => { console.log((ok ? 'PASS ' : 'FAIL ') + s); if (!ok) fails++; return ok; };
const sha = (b) => createHash('sha256').update(b).digest('hex');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'websim-check-'));
function run(cmd, a, env) {
  const r = spawnSync(cmd, a, { cwd: KIT, encoding: 'utf8', env: Object.assign({}, process.env, { GB_NODE: NODE }, env || {}), maxBuffer: 1 << 26 });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
const py = (a) => run(PY, a);
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

// Knob settings for 4, 5 and 7: the stock rhythm, the plan's example, and settings that move every knob.
const KNOBS = [
  { tempo: 1, stride: 1, stance: 1 },
  { tempo: 0.8, stride: 0.8, stance: 1 },
  { tempo: 1.2, stride: 1.2, stance: 1.1 },
  { tempo: 0.6, stride: 1.5, stance: 0.9 },
  { tempo: 1.5, stride: 2, stance: 0.9 },
  { tempo: 1.37, stride: 0.53, stance: 0.71 },
  { tempo: 1.65, stride: 0.6, stance: 1.3 },   // falls about 10 times in 50 in Python: the falls check
];

async function main() {
  // 1. vendor
  const pins = JSON.parse(readFileSync(path.join(HERE, 'vendor', 'pins.json'), 'utf8'));
  for (const f of Object.keys(pins)) line(sha(readFileSync(at(f))) === pins[f], 'vendor ' + f + ' is the pinned file (' + pins[f].slice(0, 12) + ')');

  // 2. episodes
  let r = py(['sim/make_episodes.py', '--check']);
  line(r.code === 0, 'episodes: ' + r.out.trim().split('\n').pop());

  const mj = await loadMujoco();
  const body = JSON.parse(readFileSync(at('body/stock/body.json'), 'utf8'));
  const B = { json: body, sha256: await canonicalSha256(body, webcrypto.subtle) };
  const stockSeed = JSON.parse(readFileSync(at('body/stock/seeds.json'), 'utf8')).seeds.forward;
  const eps = JSON.parse(readFileSync(at('sim/episodes.json'), 'utf8'));
  const sim = new Sim(mj, readFileSync(at('body/stock/body.xml'), 'utf8'), body, eps);

  // 4 and 5 first: they make the walk files 7 runs.
  const files = [];
  for (const k of KNOBS) {
    const out = path.join(tmp, 'tune-' + files.length + '.json');
    r = py(['train/gb.py', 'tune', '--tempo', String(k.tempo), '--stride', String(k.stride), '--stance', String(k.stance),
      '--out', out, '--episodes', '1', '--profile', 'bench']);
    if (!line(r.code === 0, 'gb.py tune ' + JSON.stringify(k) + ' ran')) { console.log(r.out); continue; }
    const pyWalk = JSON.parse(readFileSync(out, 'utf8'));
    const k4 = Object.assign({ duty: 1 }, k);
    const jsWalk = await tunedWalk(B, stockSeed, k4, webcrypto.subtle);
    const a = Object.assign({}, pyWalk, { train: null }), b = Object.assign({}, jsWalk, { train: null });
    const how = pyWalk.train.how === 'tune' && jsWalk.train.how === 'web sim' &&
      same(Object.assign({}, pyWalk.train, { how: 0 }), Object.assign({}, jsWalk.train, { how: 0 }));
    line(same(a, b) && how, 'walk ' + JSON.stringify(k) + ': the page writes gb.py tune\'s file (id ' + jsWalk.id + '), all but train.how');
    const q = py(['train/gb.py', 'qr', out]);
    const pyUrl = (q.out.split('\n').filter((s) => s.indexOf('https://') === 0)[0] || '').trim();
    const jsUrl = seedLink(jsWalk);
    const back = await seedWalk(readSeedLink(jsUrl), B, webcrypto.subtle);
    line(jsUrl === pyUrl && same(Object.assign({}, back, { train: null }), b), 'link ' + JSON.stringify(k) + ': same as gb.py qr, and reads back into the walk');
    const mine = path.join(tmp, 'web-' + files.length + '.json');
    writeFileSync(mine, walkText(jsWalk));
    files.push({ k: k, py: out, js: mine, walk: jsWalk });
  }
  // pyRound: Python's round(x, 6), including exact ties (0.0078125 is a tie at 6 decimals: Python gives 0.007812)
  const ties = [[0.0078125, 0.007812], [0.0234375, 0.023438], [2.5e-7, 0], [1.0000005, 1.000001], [-0.0078125, -0.007812]];
  line(ties.every((t) => pyRound(t[0], 6) === t[1]), 'walk: pyRound rounds exact ties to even, as Python round()');
  const many = []; for (let i = 0; i < 400; i++) many.push({ tempo: 0.17 + i * 0.0037, stride: 0.1 + i * 0.0072, stance: 0.1 + i * 0.0034, duty: 1 });
  writeFileSync(path.join(tmp, 'knobs.json'), JSON.stringify(many));
  r = py(['-c', 'import json,sys; sys.path.insert(0,"train"); import gb; s=json.load(open("body/stock/seeds.json"))["seeds"]["forward"]; ' +
    'print(json.dumps([gb.scaled_seed(s,k["tempo"],k["stride"],k["stance"],k["duty"]) for k in json.load(open(sys.argv[1]))]))', path.join(tmp, 'knobs.json')]);
  const pySeeds = JSON.parse(r.out);
  const bad = many.filter((k, i) => !same(scaledSeed(stockSeed, k), pySeeds[i]));
  line(bad.length === 0, 'walk: 400 more knob settings give gb.py scaled_seed\'s numbers to the last bit' + (bad.length ? ' (' + bad.length + ' differ)' : ''));
  // The sliders hold exactly the stops gb.py tune takes with the other two knobs at 1 (its door bounds). The Colab
  // notebook's sliders use the same set.
  const html = readFileSync(path.join(HERE, 'index.html'), 'utf8');
  const sliders = ['tempo', 'stride', 'stance'].map((id) => {
    const m = html.match(new RegExp('id=' + id + ' min=([0-9.]+) max=([0-9.]+) step=([0-9.]+)'));
    return m ? { id: id, min: Number(m[1]), max: Number(m[2]), step: Number(m[3]) } : { id: id };
  });
  r = py(['-c', 'import json,sys; sys.path.insert(0,"train"); import gb; s=json.load(open("body/stock/seeds.json"))["seeds"]["forward"]; ' +
    'out={}\nfor k in json.loads(sys.argv[1]):\n stops=[round(i*k["step"],2) for i in range(1,int(round(4/k["step"]))+1)]\n' +
    ' m=lambda v: {**dict(tempo=1,stride=1,stance=1),k["id"]:v}\n' +
    ' ok=[v for v in stops if not gb.door_problems(gb.scaled_seed(s,m(v)["tempo"],m(v)["stride"],m(v)["stance"],1))]\n' +
    ' out[k["id"]]=[ok[0],ok[-1],ok==[v for v in stops if ok[0]<=v<=ok[-1]]]\nprint(json.dumps(out))', JSON.stringify(sliders)]);
  const door = r.code === 0 ? JSON.parse(r.out) : {};
  const off = sliders.filter((s) => !door[s.id] || s.step !== 0.05 || door[s.id][0] !== s.min || door[s.id][1] !== s.max || !door[s.id][2]);
  line(!off.length, 'sliders: ' + sliders.map((s) => s.id + ' ' + s.min + ' to ' + s.max).join(', ') +
    ' in 0.05 steps, exactly the stops gb.py tune takes with the other knobs at 1' +
    (off.length ? ' (gb.py: ' + JSON.stringify(door) + ')' : ''));

  // 6. refuse: the page refuses what parity.mjs walk refuses, and what the live page refuses
  const live = readFileSync(at('policies/forward.json'));
  const w0 = files[1].walk, edit = (f) => { const c = JSON.parse(JSON.stringify(w0)); f(c); return c; };
  const linkWalk = await seedWalk({ body_sha: B.sha256.slice(0, 16), duty: 0.5, stance: 50, stride: 12, tempo: 1.5 }, B, webcrypto.subtle);
  const corpus = [
    ['live forward walk', live], ['tuned walk', w0], ['seed-link walk (16 hex)', linkWalk],
    ['16 hex but not from a link', edit((c) => { c.body.sha256 = c.body.sha256.slice(0, 16); })],
    ['res_deg 0', edit((c) => { c.contract.res_deg = 0; })], ['res_deg 13', edit((c) => { c.contract.res_deg = 13; })],
    ['stance + stride 81', edit((c) => { c.contract.seed.height = 67; c.contract.seed.amplitude = 14; })],
    ['tempo 3.5', edit((c) => { c.contract.seed.hz = 3.5; })], ['duty 0.8', edit((c) => { c.contract.seed.duty = 0.8; })],
    ['stance 0', edit((c) => { c.contract.seed.height = 0; })], ['stride -3', edit((c) => { c.contract.seed.amplitude = -3; })],
    ['mode rhythm', edit((c) => { c.contract.seed.mode = 'rhythm'; })], ['dir 2', edit((c) => { c.contract.seed.dir = 2; })],
    ['dir -1', edit((c) => { c.contract.seed.dir = -1; })],
    ['activation relu', edit((c) => { c.activation = 'relu'; })], ['31 inputs', edit((c) => { c.layers[0].W[0].push(0); c.layers[0].W[1].push(0); })],
    ['3 outputs', edit((c) => { c.layers[0].W.push(c.layers[0].W[0].slice()); c.layers[0].b.push(0); })],
    ['another body', edit((c) => { c.body.sha256 = '0'.repeat(64); })], ['body name changed', edit((c) => { c.body.name = 'x'; })],
    ['live id, other bytes', edit((c) => { c.id = 'growbot-seed-first4-0930-walk_fwd'; })],
    ['no version', edit((c) => { delete c.contract.version; })], ['hist 4', edit((c) => { c.contract.hist = 4; })],
    ['task 7', edit((c) => { c.task = 7; })], ['extra key', edit((c) => { c.note = 'hi'; })],
    ['no body', edit((c) => { delete c.body; })], ['string weight', edit((c) => { c.layers[0].W[0][3] = '0'; })],
    ['res_deg 1e400', Buffer.from(walkText(w0).replace('"res_deg":1', '"res_deg":1e400'))],
    // parity.mjs has no size limits or task rule; the live page does (true = only the live page refuses it)
    ['task walk_back', edit((c) => { c.task = 'walk_back'; }), true],
    ['5 layers', edit((c) => { for (let k = 0; k < 4; k++) c.layers.push({ W: [[0, 0], [0, 0]], b: [0, 0] }); }), true],
    ['129 wide', edit((c) => { c.layers = [{ W: Array.from({ length: 129 }, () => new Array(30).fill(0)), b: new Array(129).fill(0) },
      { W: [new Array(129).fill(0), new Array(129).fill(0)], b: [0, 0] }]; }), true],
    ['id of 101 characters', edit((c) => { c.id = 'w'.repeat(101); }), true],
    ['id with a control character', edit((c) => { c.id = 'my\u0007walk'; }), true],
  ];
  const liveValidate = LIVE_JS ? createRequire(import.meta.url)(path.resolve(LIVE_JS)).validate : null;
  let agree = 0;
  for (const [name, w, liveOnly] of corpus) {
    const bytes = Buffer.isBuffer(w) ? w : Buffer.from(walkText(w));
    const f = path.join(tmp, 'c.json');
    writeFileSync(f, bytes);
    const js = checkWalk(JSON.parse(bytes.toString('utf8')), sha(bytes), B).length === 0;
    const pm = run(NODE, ['train/parity.mjs', 'walk', f]).code === 0;
    const lv = liveValidate ? liveValidate(new Uint8Array(bytes)).ok : !liveOnly;
    if (js === (pm && lv)) agree++;
    else line(false, 'refuse: "' + name + '": the page ' + (js ? 'accepts' : 'refuses') + ', parity.mjs walk ' + (pm ? 'accepts' : 'refuses') +
      ', the live page ' + (lv ? 'accepts' : 'refuses') + (liveValidate ? '' : ' (by its limits)'));
  }
  line(agree === corpus.length, 'refuse: on all ' + corpus.length + ' files the page accepts exactly what both parity.mjs walk and the live page accept' +
    (liveValidate ? ' (live: ' + path.basename(LIVE_JS) + ' validate)' : ' (live: by its limits; pass --live for its own validate)'));

  // 9. send: Send to GrowBot writes what tester/mywalk.html's "Use this walk in my GrowBot" writes for a stock walk, and
  // v3/next.html's own rule (_cwSaved: no marker, so the stock key; then validate, and the body must be the key's)
  // reads it back. Needs the live runtime: without --live this is a SKIP, never a PASS.
  if (!LIVE_JS) console.log('SKIP send: pass --live <growbot.dev residual-v1.js> to check Send to GrowBot');
  else {
    const R = createRequire(import.meta.url)(path.resolve(LIVE_JS));
    const KEY = 'gb_custom_policy_v1:' + B.sha256 + ':walk_fwd';
    class Store {   // localStorage, in insertion order; fail = true makes setItem throw (a full or private store)
      constructor(fail) { this.m = new Map(); this.fail = fail; }
      get length() { return this.m.size; }
      key(i) { return Array.from(this.m.keys())[i] === undefined ? null : Array.from(this.m.keys())[i]; }
      getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
      setItem(k, v) { if (this.fail) throw Error('QuotaExceededError'); this.m.set(k, String(v)); }
      removeItem(k) { this.m.delete(k); }
    }
    const nextReads = (st) => {   // v3/next.html _cwSaved + _cwEngine load, for a phone with no marker
      if (st.getItem('gb_custom_body_v1') !== null) return null;
      const raw = st.getItem('gb_custom_policy_v1:' + R.STOCK.sha256 + ':walk_fwd');
      if (raw === null) return null;
      const v = R.validate(raw);
      return v.ok && v.body.sha === R.STOCK.sha256 ? v.walk.id : null;
    };
    const sends = files.map((f) => ({ name: 'walk ' + JSON.stringify(f.k), bytes: readFileSync(f.js) }))
      .concat([{ name: 'live forward walk', bytes: live }, { name: 'seed-link walk (16 hex)', bytes: Buffer.from(walkText(linkWalk)) }]);
    let good = 0;
    for (const t of sends) {
      const st = new Store(false), other = 'gb_custom_policy_v1:' + 'a'.repeat(64) + ':walk_fwd';
      st.setItem('gb_walk_id', 'abc'); st.setItem(other, '{}'); st.setItem(APP_MARKER, JSON.stringify({ v: 1, sha: 'a'.repeat(64), name: null }));
      const res = sendToApp(R, st, new Uint8Array(t.bytes)), id = JSON.parse(t.bytes.toString('utf8')).id;
      const ok = res.ok && res.key === KEY && st.getItem(KEY) === t.bytes.toString('utf8') && st.getItem(other) === null &&
        st.getItem(APP_MARKER) === null && st.getItem('gb_walk_id') === 'abc' && st.length === 2 && nextReads(st) === id &&
        appSaved(R, st).text === 'Your GrowBot uses ' + id + '. Trained for ' + R.STOCK.name + '. Saved on this phone only.';
      resetApp(R, st);
      const back = st.length === 1 && st.getItem('gb_walk_id') === 'abc' && nextReads(st) === null && appSaved(R, st).any === false;
      if (ok && back) good++;
      else line(false, 'send ' + t.name + ': ' + JSON.stringify({ res: res.ok ? res.key : res, keys: Array.from(st.m.keys()) }));
    }
    line(good === sends.length, 'send: on ' + sends.length + ' walks Send to GrowBot writes only ' + KEY.slice(0, 28) + '...:walk_fwd = the file\'s text, ' +
      'clears other bodies\' keys and ' + APP_MARKER + ', leaves other storage alone; next.html\'s rule reads the walk back; Reset leaves the stock walk');
    const custom = JSON.parse(walkText(w0)); custom.body.sha256 = 'c'.repeat(64);
    const st1 = new Store(false), r1 = sendToApp(R, st1, new Uint8Array(Buffer.from(walkText(custom))));
    const st2 = new Store(true), r2 = sendToApp(R, st2, new Uint8Array(Buffer.from(walkText(w0))));
    line(!r1.ok && r1.why === 'refused' && st1.length === 0 && !r2.ok && r2.why === 'storage' && st2.length === 0,
      'send: a custom-body walk is refused and a store that cannot save is left empty, nothing written');
  }

  // 3. model, and 7. distance
  const refFile = path.join(tmp, 'ref.json'), nudgeFile = path.join(tmp, 'nudge.json');
  const walkArgs = QUICK ? [] : ['stock-rhythm'].concat(files.slice(1).map((f) => f.py)).concat(['policies/forward.json']);
  r = py(['sim/make_episodes.py', '--reference', refFile].concat(walkArgs.length ? walkArgs : ['stock-rhythm']).concat(QUICK ? ['--n', '1'] : []));
  if (!line(r.code === 0, 'Python reference ran (gb.py episodes(), mujoco ' + (r.code === 0 ? JSON.parse(readFileSync(refFile, 'utf8')).mujoco : '?') + ')')) { console.log(r.out); return; }
  const ref = JSON.parse(readFileSync(refFile, 'utf8'));
  let worst = 0, n = 0;
  ref.models.forEach((pm, i) => {
    const m = sim.model(eps.episodes[i]);
    for (const f of Object.keys(pm)) { const a = m[f]; n++; for (let j = 0; j < pm[f].length; j++) worst = Math.max(worst, Math.abs(a[j] - pm[f][j])); if (a.length !== pm[f].length) worst = Infinity; }
    m.delete();
  });
  line(worst <= 1e-12, 'model: the first 3 episodes compile to env.py\'s model, ' + n + ' fields, largest difference ' + worst.toExponential(1) + ' (limit 1e-12)');
  if (QUICK) return;

  const gatedKeys = ['stock-rhythm'].concat(files.slice(1).map((f) => f.py));
  r = py(['sim/make_episodes.py', '--reference', nudgeFile, '--nudge', '1e-14'].concat(gatedKeys));
  if (!line(r.code === 0, 'Python reference with friction x (1 + 1e-14) ran: chaos alone')) { console.log(r.out); return; }
  const nudge = JSON.parse(readFileSync(nudgeFile, 'utf8')).walks;

  const N = 50, rows = [];
  const zeroRhythm = (seed) => ({ layers: [{ W: [new Array(30).fill(0), new Array(30).fill(0)], b: [0, 0] }],
    contract: { version: 'residual-v1', control_hz: 25, hist: 3, res_deg: 1, seed: seed } });
  const jobs = [{ name: 'stock rhythm', key: 'stock-rhythm', walk: zeroRhythm(stockSeed), gate: true }]
    .concat(files.slice(1).map((f) => ({ name: 'tempo ' + f.k.tempo + ', stride ' + f.k.stride + ', stance ' + f.k.stance, key: f.py, walk: f.walk, gate: true })))
    .concat([{ name: 'stock walk (live file, learned part)', key: 'policies/forward.json', walk: JSON.parse(live.toString('utf8')), gate: false }]);
  console.log('\ndistance: the first ' + N + ' bench episodes of gb.py eval, browser (WASM) vs Python (native), mujoco 4.0.1');
  console.log('  walk                                 |  Python cm falls drift | browser cm falls drift |  diff cm | paired 95% CI  | gb.py eval rule     | chaos cm | ticks');
  const sg = (x) => (x >= 0 ? '+' : '') + x.toFixed(2);
  let ticks = 0, tickBad = 0;
  for (const j of jobs) {
    const pyRows = ref.walks[j.key].episodes.slice(0, N);
    const jsRows = [];
    let bad = 0;
    for (let i = 0; i < N; i++) {
      const log = [], e = new Episode(sim, i, () => residualDriver(j.walk, body.wiring), log);
      try { while (e.tick()) { /* 10 s */ } jsRows.push(e.result()); } finally { e.free(); }
      if (!j.gate) continue;   // a learned part reads its sensors, so its commands follow the (chaotic) physics
      const pc = pyRows[i].cmds, m = Math.min(log.length, pc.length);
      ticks += m;
      for (let t = 0; t < m; t++) if (log[t][0] !== pc[t][0] || log[t][1] !== pc[t][1]) { bad++; break; }
    }
    tickBad += bad;
    const a = summary(pyRows), b = summary(jsRows), c = clearDifference(jsRows, pyRows);
    const sameRule = !c.distance && !c.falls;
    const ok = Math.abs(b.mean - a.mean) <= 1.0 && Math.abs(b.falls - a.falls) <= 1 && sameRule;
    const chaos = j.gate ? Math.abs(summary(nudge[j.key].episodes).mean - a.mean) : null;
    rows.push({ j, a, b, c, ok, jsRows, chaos });
    const f = (x, w) => x.toFixed(2).padStart(w);
    console.log('  ' + j.name.padEnd(36) + ' | ' + f(a.mean, 9) + String(a.falls).padStart(6) + f(a.drift, 6) + ' | ' + f(b.mean, 10) + String(b.falls).padStart(6) + f(b.drift, 6) +
      ' | ' + sg(b.mean - a.mean).padStart(8) + ' | ' + (sg(c.p.lo) + ' to ' + sg(c.p.hi)).padEnd(14) + ' | ' + (sameRule ? 'no clear difference' : 'CLEAR difference   ') +
      ' | ' + (j.gate ? chaos.toFixed(2).padStart(8) : '       -') + ' | ' + (j.gate ? (bad ? bad + ' differ' : 'same') : '(not gated)'));
  }
  console.log('  chaos cm = |mean of Python with every friction x (1 + 1e-14) - mean of Python|: how far chaos alone moves the 50-episode mean');
  console.log('  gate (each gated walk): |browser - Python| <= 1.0 cm on the 50-episode mean, falls differ by at most 1, and no clear difference by gb.py eval\'s rule');
  line(tickBad === 0, 'ticks: the servo command the servo takes is the same as env.py\'s on all ' + ticks + ' ticks of every gated walk and episode' + (tickBad ? ' (' + tickBad + ' episodes differ)' : ''));
  for (const x of rows.filter((q) => q.j.gate)) line(x.ok, 'distance ' + x.j.name + ': ' + x.b.mean.toFixed(2) + ' vs ' + x.a.mean.toFixed(2) + ' cm, falls ' + x.b.falls + ' vs ' + x.a.falls);
  const g30 = rows.filter((q) => q.j.gate).map((x) => {
    const p30 = summary(ref.walks[x.j.key].episodes.slice(0, 30)), b30 = summary(x.jsRows.slice(0, 30));
    return x.j.name + ': ' + p30.mean.toFixed(2) + ' vs ' + b30.mean.toFixed(2) + ' cm, falls ' + p30.falls + ' vs ' + b30.falls;
  });
  console.log('  the page scores the first 30 (Python vs browser):\n    ' + g30.join('\n    '));
}

main().catch((e) => { line(false, 'check stopped: ' + (e && e.stack || e)); }).then(() => {
  rmSync(tmp, { recursive: true, force: true });
  console.log(fails ? 'check: ' + fails + ' FAIL' : 'check: all PASS');
  process.exit(fails ? 1 : 0);
});
