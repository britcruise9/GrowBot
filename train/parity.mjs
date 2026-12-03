// train/parity.mjs: proves that the kit's walk runtime sends the robot's exact servo numbers.
// Node 18 or newer, no packages. Paths are found from this file, so it runs from any folder.
//
//   node train/parity.mjs [golden] [--body DIR]
//       Replays body/stock/golden.json (ticks recorded from the live forward-walk.js) through
//       train/policy-residual.mjs at all three trim sets, then the hand-built half-up and clamp ticks.
//       Servo integers, half up and clamp must match exactly; inputs and outputs within GOLDEN_TOL.
//       This is the parity part of `gb.py check`.
//   node train/parity.mjs walk FILE.json [--body DIR]
//       Checks a my-walk.json: file shape, door bounds, body stamp. Then replays the golden sensor
//       streams through it and prints the servo ranges beside the stock walk's. The body stamp is the body's
//       full hash, or for a walk built from a Try my walk link (train.how "seed link") its first 16 hex.
//   node train/parity.mjs sim TICKS.jsonl --walk FILE.json [--body DIR] [--trims L,R] [--tol 1e-5]
//       Replays sim ticks written by env.py (format below) through policy-residual.mjs and counts mismatches.
//
// --body DIR is a body folder (body.json + body.xml). The default is body/stock.
// Every check prints one line that starts with PASS or FAIL. NOTE lines are information only.
// Exit code: 0 when nothing failed, 1 when a check failed, 2 when the command line is wrong.
//
// policy-residual.mjs trusts the walk file in places the robot does not. This file never lets it:
//   - calibration: signs and gain come from body.json wiring.servo, trims from the run (on the robot,
//     from the phone). The runtime is built from a copy whose contract.cal is ours; the file's is never seen.
//   - res_deg must be a number from 1 to 12 before the runtime is built, so its `res_deg || 12` never fires.
//   - seed mode must be "stroke", activation "tanh", final "clip[-1,1]", 30 inputs, 2 outputs,
//     every number finite, and the door bounds below hold.
//
// Sim tick file, format growbot-simticks/1, one JSON object per line:
//   optional first line: {"format":"growbot-simticks/1","policy_sha256":HEX,"body_sha256":HEX,"trims":[L,R]}
//   one line per tick:   {"ep":0,"k":0,"gyro":[3],"acc":[3],"obs":[30],"action":[2],"servo":[2]}
//     gyro, acc: the body-frame rad/s and m/s2 that went into this tick's newest frame (before /5, clip, /9.81)
//     obs:       the 30 inputs the policy saw
//     action:    its 2 outputs, clipped to -1..1
//     servo:     the 2 whole numbers computed this tick, before any simulated delay or dropped command
//   A new episode starts when ep changes or k is 0. k counts ticks from 0 with no gaps.
//   gyro and acc may be left out; they are then rebuilt from the newest frame of obs.
//   Trims: --trims, else the header's trims, else 0,0.

import { readFileSync, existsSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResidualPolicy, forward, phoneToBody } from './policy-residual.mjs';
import { canonicalSha256, canonicalString } from './canon.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.resolve(HERE, '..');
const STOCK_DIR = path.join(KIT, 'body', 'stock');
const GOLDEN_FILE = path.join(STOCK_DIR, 'golden.json');
const INDEX_FILE = path.join(KIT, 'policies', 'index.json');

// The served vercel-app/policy-residual.mjs. Line endings are ignored so a Windows checkout still passes.
const RUNTIME_SHA = '1c60aceff0ddeaab8a4bb3804a3b0d7550f5c7a1fb24bd04467b0011494cf029';
// The live forward walk (policies/forward.json). It has no contract.version and no body stamp. It is
// accepted by this sha as residual-v1 on the stock body, the way the live page pins it.
const LIVE_FORWARD_SHA = '1ad9c42e06a064f1169b4a779c7d94e24ace4adbc64d73da68740dc1e27d5685';
const LIVE_FORWARD_ID = 'growbot-seed-first4-0930-walk_fwd';
const IN = 30, OUT = 2, GOLDEN_RUNS = 3, GOLDEN_TICKS = 750;
// golden.json was recorded with Node on an Apple arm64 chip. On another chip (Linux or Windows on x86) Math.sin,
// Math.cos and Math.tanh can differ in the last bits, so the 30 inputs and 2 outputs may differ by about 1e-14 at most.
// Servo integers must still match exactly, and the half-up and clamp ticks are compared exactly.
// Evidence (11-29, check-ulp-sim): up to 64 last-bit steps of noise on every sin, cos and tanh result moved inputs at
// most 7.1e-15 and outputs 8.5e-16 (all 2250 servo integers the same); numpy on x86 CI stayed within 1e-12.
// Edits to the walk's arithmetic fail from about 1e-11 of a value's size upward: gravity 9.81 to 9.8100001 in
// forward-walk.js moves inputs up to 1.5e-8, 9.81 to 9.8100000001 up to 1.5e-11, gyro / 5.00000000002 1.1e-11,
// sin(phase + 5e-12) 5.0e-12, all past this tolerance. A smaller edit can pass: the bound is absolute, so a relative
// change under about 1e-12 divided by the value's size is not seen (tanh times 1 - 4e-12 in env.py moved outputs by
// exactly 1.0e-12 and passed). Any edit that changes a servo integer fails, however small.
// make_golden.mjs --check and tools/golden_replay.py use the same numbers.
const GOLDEN_TOL = { inputs: 1e-12, outputs: 1e-12 };
// Door bounds for any my-walk.json: tempo (hz), stance and stride (height and amplitude, each more than 0, and
// |height| + |amplitude| at most reach), duty, res_deg. The same rule as gb.py, seed-link.mjs and the page (Brit 11-29).
const DOOR = { hz: [0.3, 3], reach: 80, duty: [0.3, 0.7], res: [1, 12] };
const PLAIN_NAME = /^[A-Za-z0-9._-]+$/;
// A Try my walk link (train/SEED-LINK.md) carries only the first 16 hex of a custom body's hash, and the page has no
// body.json to expand it, so the walk it builds is stamped with those 16 hex. That stamp is accepted only on a walk
// whose train.how is "seed link", and only when it is the start of this body's hash.
const SEED_LINK_HOW = 'seed link';
const SEED_SHA = /^[0-9a-f]{16}$/;

const HELP = [
  'usage:',
  '  node train/parity.mjs [golden] [--body DIR]',
  '  node train/parity.mjs walk FILE.json [--body DIR]',
  '  node train/parity.mjs sim TICKS.jsonl --walk FILE.json [--body DIR] [--trims L,R] [--tol 1e-5]',
  'Every check prints a PASS or FAIL line. Exit code 0 = all PASS, 1 = a FAIL, 2 = wrong command line.',
].join('\n');

// ---------- small helpers ----------
let fails = 0;
function line(ok, text) { console.log((ok ? 'PASS ' : 'FAIL ') + text); if (!ok) fails++; return ok; }
function note(text) { console.log('NOTE ' + text); }
class UsageError extends Error {}

const isNum = (v) => typeof v === 'number' && isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const short = (hex) => String(hex).slice(0, 8);
const shown = (p) => path.relative(process.cwd(), p) || '.';
const sci = (x) => (x === 0 ? '0' : x.toExponential(1));
const f3 = (x) => x.toFixed(3);
const zeros = (n) => new Array(n).fill(0);
const ZERO_W = [zeros(IN), zeros(IN)];

function same(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function maxDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}
// Like maxDiff, but a length difference, a missing or a non-finite value counts as Infinity, so it can never pass a tolerance.
function farthest(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Infinity;
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!(d <= Infinity) || typeof a[i] !== 'number' || typeof b[i] !== 'number') return Infinity;
    if (d > m) m = d;
  }
  return m;
}
function readBytes(file, what) {
  try { return readFileSync(file); } catch (e) { throw Error('cannot read ' + what + ' ' + shown(file)); }
}
function readJson(file, what) {
  const text = readBytes(file, what).toString('utf8');
  try { return JSON.parse(text); } catch (e) { throw Error(what + ' ' + shown(file) + ' is not valid JSON: ' + e.message); }
}
// JSON.parse turns 1e400 into Infinity, so finite numbers have to be checked after parsing.
function firstNonFinite(v, where) {
  if (typeof v === 'number') return isFinite(v) ? '' : where || '(top)';
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) { const r = firstNonFinite(v[i], where + '[' + i + ']'); if (r) return r; }
  } else if (isObj(v)) {
    for (const k of Object.keys(v)) { const r = firstNonFinite(v[k], where ? where + '.' + k : k); if (r) return r; }
  }
  return '';
}
// Records every value policy-residual.mjs hands to Math.round while fn runs (it looks Math.round up at call time).
function watchRound(fn) {
  const real = Math.round, seen = [];
  Math.round = function (v) { seen.push(v); return real(v); };
  try { return { out: fn(), rounds: seen }; } finally { Math.round = real; }
}
// A raw devicemotion reading as golden.json stores it, through the runtime's own phone-to-body step.
// The page multiplies x, y, z by the measured gravity sign first; phoneToBody does not do that itself.
function phoneFrame(raw, sign) {
  return phoneToBody({ alpha: raw.a, beta: raw.b, gamma: raw.g }, { x: raw.x * sign, y: raw.y * sign, z: raw.z * sign }, [0, 1, 2]);
}

// ---------- the forced runtime ----------
// Calibration for one run: signs and gain from body.json, trims from the run (the phone owns them).
function forcedCal(body, trims) {
  const s = body.wiring.servo;
  if (!(Array.isArray(trims) && trims.length === 2 && trims.every((t) => isNum(t) && Math.abs(t) <= s.trim_max))) {
    throw Error('trims ' + JSON.stringify(trims) + ' must be two numbers within ' + s.trim_max + ' degrees');
  }
  return { L_SIGN: s.sign[0], R_SIGN: s.sign[1], L_OFF: trims[0], R_OFF: trims[1], gain: s.gain };
}
// policy-residual.mjs copies contract.cal from the file (line 56) and uses `res_deg || 12` (line 77).
// Build it from a copy whose contract.cal is the forced one, and only once res_deg is known to be 1..12.
function runtime(policy, cal) {
  const r = policy.contract.res_deg;
  if (!(isNum(r) && r >= DOOR.res[0] && r <= DOOR.res[1])) throw Error('res_deg ' + JSON.stringify(r) + ' is not a number from 1 to 12');
  const p = Object.assign({}, policy, { contract: Object.assign({}, policy.contract, { cal: cal }) });
  const R = new ResidualPolicy(p);
  if (R.cal !== cal || R.p.contract.res_deg !== r) throw Error('the runtime did not take the forced calibration');
  return R;
}

// ---------- runtime file and body folder ----------
function checkRuntimeFile() {
  const text = readBytes(path.join(HERE, 'policy-residual.mjs'), 'runtime').toString('utf8').replace(/\r\n/g, '\n');
  const got = sha256(Buffer.from(text, 'utf8'));
  return line(got === RUNTIME_SHA, 'runtime train/policy-residual.mjs is the served file (sha256 ' + short(got) + ', expected ' + short(RUNTIME_SHA) + ')');
}

async function loadBody(dir) {
  const body = readJson(path.join(dir, 'body.json'), 'body file');
  return { dir, body, sha: await canonicalSha256(body, webcrypto.subtle) };
}

function wiringWithoutXml(body) {
  const w = Object.assign({}, body.wiring);
  delete w.sim_xml;
  return canonicalString(w);
}

// The facts policy-residual.mjs hard-codes. A body.json that says anything else cannot run on it.
function bodyProblems(B, stock) {
  const b = B.body, w = isObj(b) ? b.wiring : null, out = [];
  if (!isObj(w)) return ['body.json has no wiring block'];
  const s = isObj(w.servo) ? w.servo : {}, legs = w.legs, x = w.sim_xml;
  if (typeof b.id !== 'string' || !b.id || typeof b.name !== 'string' || !b.name) out.push('body.json needs an id and a name');
  if (w.contract !== 'residual-v1') out.push('wiring.contract must be "residual-v1"');
  if (!(Array.isArray(s.sign) && s.sign.length === 2 && s.sign.every((v) => v === 1 || v === -1))) out.push('wiring.servo.sign must be two numbers, each 1 or -1');
  if (!(isNum(s.gain) && s.gain > 0)) out.push('wiring.servo.gain must be a number above 0');
  if (s.neutral !== 90) out.push('wiring.servo.neutral must be 90 (the runtime adds to 90)');
  if (s.round !== 'half_up') out.push('wiring.servo.round must be "half_up" (the runtime uses Math.round)');
  if (!same(s.clamp, [0, 180])) out.push('wiring.servo.clamp must be [0, 180] (the runtime clamps to 0..180)');
  if (!(isNum(s.trim_max) && s.trim_max >= 0 && s.trim_max <= 45)) out.push('wiring.servo.trim_max must be a number from 0 to 45');
  if (w.control_hz !== 25) out.push('wiring.control_hz must be 25');
  if (w.hist !== 3) out.push('wiring.hist must be 3');
  if (!isObj(w.timing) || w.timing.ramp_s !== 0.7) out.push('wiring.timing.ramp_s must be 0.7 (the runtime fades the rhythm in over 0.7 s)');
  if (!(Array.isArray(legs) && legs.length === 2 && isObj(legs[0]) && isObj(legs[1]) &&
        legs[0].output === 0 && legs[0].wire === 'l' && legs[1].output === 1 && legs[1].wire === 'r')) {
    out.push('wiring.legs must send output 0 on wire l and output 1 on wire r');
  }
  if (!isObj(x) || typeof x.file !== 'string' || !PLAIN_NAME.test(x.file) || typeof x.sha256 !== 'string') {
    out.push('wiring.sim_xml must name a file in the body folder and its sha256');
  } else {
    const f = path.join(B.dir, x.file);
    if (!existsSync(f)) out.push(x.file + ' is missing from ' + shown(B.dir));
    else if (sha256(readFileSync(f)) !== x.sha256) out.push(x.file + ' does not match the sha256 in body.json (was it edited without updating body.json?)');
  }
  if (stock && B.sha !== stock.sha && isObj(stock.body.wiring) && wiringWithoutXml(b) !== wiringWithoutXml(stock.body)) {
    out.push('wiring differs from the stock body; the runtime only runs the stock wiring (only sim_xml may change)');
  }
  return out;
}

function checkBody(B, stock) {
  const probs = bodyProblems(B, stock);
  probs.forEach((p) => line(false, 'body ' + shown(B.dir) + ': ' + p));
  if (!probs.length) {
    line(true, 'body ' + shown(B.dir) + ': "' + B.body.name + '", body hash ' + short(B.sha) + ', ' + B.body.wiring.sim_xml.file +
      ' matches, signs ' + B.body.wiring.servo.sign.join(',') + ' gain ' + B.body.wiring.servo.gain + ' (forced on every walk)');
  }
  return probs.length === 0;
}

async function bodies(opts) {
  const stock = await loadBody(STOCK_DIR);
  const B = opts.body ? await loadBody(path.resolve(opts.body)) : stock;
  return { stock, B, ok: checkBody(B, stock) };
}

// ---------- walk files ----------
function loadWalk(file) {
  const bytes = readBytes(file, 'walk file'), sha = sha256(bytes);
  let json = null, err = '';
  try { json = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { err = e.message; }
  return { file, sha, json, err, pinned: sha === LIVE_FORWARD_SHA };
}

function layerProblems(L) {
  if (!Array.isArray(L) || L.length < 1) return ['layers must be a list of at least one {W, b} layer'];
  let width = IN;
  for (let k = 0; k < L.length; k++) {
    const l = L[k];
    if (!isObj(l) || !Array.isArray(l.W) || !Array.isArray(l.b)) return ['layers[' + k + '] must be {W, b}'];
    if (l.W.length < 1 || l.W.length !== l.b.length) return ['layers[' + k + ']: W has ' + l.W.length + ' rows but b has ' + l.b.length + ' numbers'];
    for (let i = 0; i < l.W.length; i++) {
      const row = l.W[i];
      if (!Array.isArray(row) || row.length !== width) {
        return ['layers[' + k + '].W[' + i + '] must have ' + width + ' numbers' + (k === 0 ? ' (the 30 inputs)' : ' (the width of the layer before)') +
          ', got ' + (Array.isArray(row) ? row.length : typeof row)];
      }
      if (!row.every((v) => typeof v === 'number')) return ['layers[' + k + '].W[' + i + '] must hold only numbers'];
    }
    if (!l.b.every((v) => typeof v === 'number')) return ['layers[' + k + '].b must hold only numbers'];
    width = l.W.length;
  }
  return width === OUT ? [] : ['the last layer must have 2 outputs, got ' + width];
}

function seedProblems(s) {
  if (!isObj(s)) return ['contract.seed is missing'];
  const out = [];
  if (s.mode !== 'stroke') out.push('contract.seed.mode must be "stroke" (the live walk only runs the stroke rhythm), got ' + JSON.stringify(s.mode));
  if (!(isNum(s.hz) && s.hz >= DOOR.hz[0] && s.hz <= DOOR.hz[1])) out.push('tempo contract.seed.hz must be ' + DOOR.hz[0] + ' to ' + DOOR.hz[1] + ' steps per second, got ' + JSON.stringify(s.hz));
  if (!isNum(s.amplitude) || !isNum(s.height)) out.push('stride contract.seed.amplitude and stance contract.seed.height must be numbers');
  else {
    if (!(s.height > 0)) out.push('stance contract.seed.height must be more than 0, got ' + JSON.stringify(s.height));
    if (!(s.amplitude > 0)) out.push('stride contract.seed.amplitude must be more than 0, got ' + JSON.stringify(s.amplitude));
    if (Math.abs(s.height) + Math.abs(s.amplitude) > DOOR.reach) out.push('stance and stride combined (|height| + |amplitude|) must be at most ' + DOOR.reach + ' degrees, got ' + (Math.abs(s.height) + Math.abs(s.amplitude)));
  }
  if (!(isNum(s.duty) && s.duty >= DOOR.duty[0] && s.duty <= DOOR.duty[1])) out.push('push time contract.seed.duty must be ' + DOOR.duty[0] + ' to ' + DOOR.duty[1] + ', got ' + JSON.stringify(s.duty));
  if (s.dir !== 1 && s.dir !== -1) out.push('contract.seed.dir must be 1 or -1, got ' + JSON.stringify(s.dir));
  return out;
}

// True when the walk is stamped with the first 16 hex of this body's hash and was built from a seed link.
function seedLinkStamp(p, B) {
  if (!isObj(p) || !isObj(p.train) || p.train.how !== SEED_LINK_HOW || !isObj(p.body)) return false;
  const s = p.body.sha256;
  return typeof s === 'string' && SEED_SHA.test(s) && B.sha.startsWith(s);
}

function walkProblems(p, pinned, B) {
  if (!isObj(p)) return ['the file is not a JSON object'];
  const out = [], bad = firstNonFinite(p, '');
  if (bad) out.push('a number is not finite at ' + bad);
  if (typeof p.id !== 'string' || !p.id) out.push('id must be a non-empty string');
  else if (!pinned && p.id === LIVE_FORWARD_ID) out.push('id is the live forward walk\'s id but the bytes are not the live file; give the walk its own id');
  if (p.task !== undefined && typeof p.task !== 'string') out.push('task must be a string');
  if (p.activation !== 'tanh') out.push('activation must be "tanh" (the runtime always uses tanh), got ' + JSON.stringify(p.activation));
  if (p.final !== 'clip[-1,1]') out.push('final must be "clip[-1,1]" (the runtime always clips the last layer), got ' + JSON.stringify(p.final));
  layerProblems(p.layers).forEach((x) => out.push(x));
  const c = p.contract;
  if (!isObj(c)) { out.push('contract is missing'); return out; }
  if (!pinned && c.version !== 'residual-v1') out.push('contract.version must be "residual-v1", got ' + JSON.stringify(c.version));
  if (c.control_hz !== 25) out.push('contract.control_hz must be 25');
  if (c.hist !== 3) out.push('contract.hist must be 3');
  if (!(isNum(c.res_deg) && c.res_deg >= DOOR.res[0] && c.res_deg <= DOOR.res[1])) {
    out.push('contract.res_deg must be a number from 1 to 12, got ' + JSON.stringify(c.res_deg) + (c.res_deg === 0 ? ' (the shared runtime would quietly use 12)' : ''));
  }
  seedProblems(c.seed).forEach((x) => out.push(x));
  if (!pinned) {
    const b = p.body;
    if (!isObj(b)) out.push('the body stamp is missing: body {id, name, sha256}');
    else {
      if (b.sha256 !== B.sha && !seedLinkStamp(p, B)) {
        const start = typeof b.sha256 === 'string' && SEED_SHA.test(b.sha256) && B.sha.startsWith(b.sha256);
        out.push('body.sha256 ' + JSON.stringify(b.sha256) + ' is not this body\'s hash ' + B.sha + (start
          ? ' (it is the start of it, but only a walk built from a Try my walk link, train.how "' + SEED_LINK_HOW + '", may carry just 16 hex)'
          : ''));
      }
      if (b.id !== B.body.id) out.push('body.id ' + JSON.stringify(b.id) + ' is not this body\'s id ' + JSON.stringify(B.body.id));
      if (b.name !== B.body.name) out.push('body.name ' + JSON.stringify(b.name) + ' is not this body\'s name ' + JSON.stringify(B.body.name));
    }
  }
  return out;
}

function describe(p) {
  const c = p.contract, s = c.seed;
  return 'residual-v1, ' + IN + ' in, ' + OUT + ' out, layers ' + p.layers.map((l) => l.W.length + 'x' + l.W[0].length).join(',') +
    ', res_deg ' + c.res_deg + ', tempo ' + f3(s.hz) + ' Hz, stride ' + s.amplitude + ', stance ' + s.height + ', duty ' + s.duty + ', dir ' + s.dir;
}

function acceptWalk(w, B, stock) {
  const name = shown(w.file);
  if (!w.json) return line(false, 'walk ' + name + ' is not valid JSON: ' + w.err);
  let ok = true;
  if (w.pinned) {
    line(true, 'walk ' + name + ' is the live forward walk (sha256 ' + short(w.sha) + '): accepted as residual-v1 on the stock body without a version or body stamp');
    if (B.sha !== stock.sha) ok = line(false, 'the live forward walk only runs on the stock body (' + short(stock.sha) + '); this body is ' + short(B.sha));
  }
  const probs = walkProblems(w.json, w.pinned, B);
  probs.forEach((p) => line(false, 'walk ' + name + ': ' + p));
  if (!probs.length) line(true, 'walk ' + name + ': ' + describe(w.json) + (w.pinned ? '' : ', trained for "' + B.body.name + '" (' + short(B.sha) + ')'));
  if (!probs.length && !w.pinned && w.json.body.sha256 !== B.sha) {
    note('walk ' + name + ' is stamped with the first 16 hex of this body\'s hash (' + w.json.body.sha256 + '), as a Try my walk ' +
      'link gives it (train.how "' + SEED_LINK_HOW + '"): accepted for this body');
  }
  if (isObj(w.json.contract) && w.json.contract.cal !== undefined) note('walk ' + name + ' has a contract.cal block: ignored. Signs and gain come from body.json, trims from the phone.');
  return ok && probs.length === 0;
}

// ---------- mode golden: (a) the three recorded runs, (b) half up and clamp ----------
function goldenPolicy(g) {
  const want = isObj(g.source) && isObj(g.source.policy) ? g.source.policy.sha256 : undefined;
  if (want !== LIVE_FORWARD_SHA) { line(false, 'golden.json was recorded with policy ' + short(want) + ', not the live forward walk ' + short(LIVE_FORWARD_SHA)); return null; }
  const tries = [];
  try {
    const row = (readJson(INDEX_FILE, 'index').policies || []).find((r) => isObj(r) && r.sha256 === want);
    if (row && PLAIN_NAME.test(row.file)) tries.push(path.join(KIT, 'policies', row.file));
  } catch (e) { /* fall back to the file golden.json names */ }
  if (typeof g.source.policy.file === 'string') tries.push(path.join(KIT, g.source.policy.file));
  for (const f of tries) {
    if (!existsSync(f)) continue;
    const w = loadWalk(f);
    return line(w.sha === want, 'golden policy ' + shown(f) + ': sha256 ' + short(w.sha) + ', expected ' + short(want)) ? w : null;
  }
  line(false, 'no copy of the golden policy found (looked in policies/index.json and ' + g.source.policy.file + ')');
  return null;
}

// Servo integers must be equal. Inputs and outputs may differ by GOLDEN_TOL (last bits on another chip).
function replayGolden(policy, body, run) {
  const R = runtime(policy, forcedCal(body, run.trims));
  let n = 0, servoBad = 0, outBad = 0, inBad = 0, bits = 0, first = -1, maxOut = 0, maxIn = 0;
  for (const t of run.ticks) {
    const o = R.tickBody(t.gyro, t.acc);
    n++;
    if (!same(o.servo, t.lr)) { servoBad++; if (first < 0) first = t.k; }
    const dOut = farthest(o.action, t.out), dIn = farthest(o.obs, t.obs);
    if (!(dOut <= GOLDEN_TOL.outputs)) outBad++;
    if (!(dIn <= GOLDEN_TOL.inputs)) inBad++;
    if (same(o.action, t.out) && same(o.obs, t.obs)) bits++;
    maxOut = Math.max(maxOut, dOut); maxIn = Math.max(maxIn, dIn);
  }
  line(n >= GOLDEN_TICKS && servoBad === 0 && outBad === 0 && inBad === 0,
    'golden run ' + run.name + ' (' + run.stream + '), trims ' + run.trims.join(',') + ', gravity sign ' + run.sign + ': ' + n + ' ticks, ' +
    servoBad + ' servo mismatches, ' + outBad + ' output mismatches (over ' + GOLDEN_TOL.outputs + '), ' + inBad + ' input mismatches (over ' +
    GOLDEN_TOL.inputs + '), max output diff ' + sci(maxOut) + ', max input diff ' + sci(maxIn) + ', ' + bits + ' of ' + n + ' ticks bit for bit' +
    (first >= 0 ? ', first servo mismatch at tick ' + first : ''));
}

function halfUp(g, live, body) {
  const cases = Array.isArray(g.half_up) ? g.half_up : [];
  const parts = [];
  let ok = cases.length > 0;
  for (const c of cases) {
    const p = Object.assign({}, live, { layers: [{ W: ZERO_W, b: c.layers[0].b }] });
    const f = phoneFrame(c.raw, c.sign), R = runtime(p, forcedCal(body, c.trims));
    const r = watchRound(() => R.tickBody(f.gyro, f.acc)), sent = r.out.servo;
    const onHalf = r.rounds.length === 2 && same(r.rounds, c.servo_raw) && r.rounds.every((v) => v % 1 === 0.5);
    const up = onHalf && same(sent, r.rounds.map((v) => v + 0.5)) && same(sent, c.lr) && !same(sent, c.half_even_would_give);
    ok = ok && up;
    parts.push(r.rounds.join('/') + ' sent ' + sent.join('/') + ' (half-even ' + c.half_even_would_give.join('/') + ')');
  }
  line(ok, 'half up: ' + cases.length + ' hand-built ticks land exactly on .5 inside the runtime and go up: ' + parts.join('; '));
}

function clampCheck(g, live, body) {
  const c = g.clamp;
  if (!isObj(c) || !Array.isArray(c.ticks) || !c.ticks.length) return line(false, 'clamp: golden.json has no clamp ticks');
  const p = Object.assign({}, live, { layers: [{ W: ZERO_W, b: c.layers[0].b }] });
  const f = phoneFrame(c.raw, c.sign), R = runtime(p, forcedCal(body, c.trims));
  let bad = 0, past = 0, last = null;
  for (const t of c.ticks) {
    const r = watchRound(() => R.tickBody(f.gyro, f.acc));
    if (!same(r.out.servo, t.lr) || !same(r.rounds, t.servo_raw)) bad++;
    if (r.rounds.some((v) => v < 0 || v > 180)) past++;
    last = r.out.servo;
  }
  return line(bad === 0 && past > 0, 'clamp: trims ' + c.trims.join(',') + ', ' + c.ticks.length + ' ticks, ' + past + ' past 0..180 before rounding, ' +
    bad + ' mismatches, last sent ' + last.join('/'));
}

function phoneFrameCheck(g) {
  let n = 0, bad = 0;
  for (const run of g.runs) {
    for (const t of run.ticks) {
      const b = phoneFrame(t.raw, t.sign);
      if (!same(b.gyro, t.gyro) || !same(b.acc, t.acc)) bad++;
      n++;
    }
  }
  line(bad === 0, 'phone to body: ' + n + ' raw phone readings (x, y, z times the gravity sign) give the golden gyro and acc bit for bit, ' + bad + ' mismatches');
}

async function goldenMode(opts) {
  checkRuntimeFile();
  const { stock, B, ok } = await bodies(opts);
  if (!ok) return;
  const g = readJson(GOLDEN_FILE, 'golden file');
  const runs = Array.isArray(g.runs) ? g.runs : [];
  const shapeOk = g.format === 'growbot-golden/1' && runs.length >= GOLDEN_RUNS &&
    runs.every((r) => isObj(r) && Array.isArray(r.trims) && Array.isArray(r.ticks) && r.ticks.length >= GOLDEN_TICKS);
  line(shapeOk && g.body_sha256 === B.sha, 'golden.json: ' + runs.length + ' runs of ' + runs.map((r) => (r.ticks || []).length).join('/') +
    ' ticks, recorded on body ' + short(g.body_sha256) + ', this body ' + short(B.sha));
  if (!shapeOk) return;
  const w = goldenPolicy(g);
  if (!w || !acceptWalk(w, B, stock)) return;
  for (const run of runs) replayGolden(w.json, B.body, run);
  halfUp(g, w.json, B.body);
  clampCheck(g, w.json, B.body);
  phoneFrameCheck(g);
}

// ---------- mode walk: (c) shape, bounds, stamp, then servo ranges on the golden streams ----------
function replayRanges(w, body, run) {
  const R = runtime(w.json, forcedCal(body, run.trims));
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity], slo = [Infinity, Infinity], shi = [-Infinity, -Infinity];
  let n = 0, bad = 0, stops = 0, sameN = 0, olo = Infinity, ohi = -Infinity;
  for (const t of run.ticks) {
    const o = R.tickBody(t.gyro, t.acc);
    n++;
    for (let i = 0; i < 2; i++) {
      const v = o.servo[i];
      if (!Number.isInteger(v) || v < 0 || v > 180) bad++;
      if (v === 0 || v === 180) stops++;
      lo[i] = Math.min(lo[i], v); hi[i] = Math.max(hi[i], v);
      slo[i] = Math.min(slo[i], t.lr[i]); shi[i] = Math.max(shi[i], t.lr[i]);
      olo = Math.min(olo, o.action[i]); ohi = Math.max(ohi, o.action[i]);
    }
    if (same(o.servo, t.lr)) sameN++;
  }
  line(bad === 0 && (!w.pinned || sameN === n),
    'replay ' + run.name + ' (' + run.stream + '), trims ' + run.trims.join(',') + ': ' + n + ' ticks, left ' + lo[0] + '..' + hi[0] +
    ' (stock ' + slo[0] + '..' + shi[0] + '), right ' + lo[1] + '..' + hi[1] + ' (stock ' + slo[1] + '..' + shi[1] + '), outputs ' +
    f3(olo) + '..' + f3(ohi) + ', ' + stops + ' at a 0 or 180 stop, ' + sameN + ' of ' + n + ' ticks the same as the stock walk' +
    (bad ? ', ' + bad + ' servo values not a whole number from 0 to 180' : ''));
}

async function walkMode(file, opts) {
  if (!file) throw new UsageError('walk needs a file: node train/parity.mjs walk my-walk.json');
  checkRuntimeFile();
  const { stock, B, ok } = await bodies(opts);
  if (!ok) return;
  const w = loadWalk(path.resolve(file));
  if (!acceptWalk(w, B, stock)) return;
  const g = readJson(GOLDEN_FILE, 'golden file');
  for (const run of g.runs) replayRanges(w, B.body, run);
}

// ---------- mode sim: (d) ticks written by env.py ----------
function tickProblem(o) {
  if (!(Array.isArray(o.obs) && o.obs.length === IN && o.obs.every(isNum))) return 'obs must be 30 finite numbers';
  if (!(Array.isArray(o.action) && o.action.length === OUT && o.action.every((v) => isNum(v) && v >= -1 && v <= 1))) return 'action must be 2 numbers from -1 to 1';
  if (!(Array.isArray(o.servo) && o.servo.length === 2 && o.servo.every((v) => Number.isInteger(v) && v >= 0 && v <= 180))) return 'servo must be 2 whole numbers from 0 to 180';
  for (const k of ['gyro', 'acc']) {
    if (o[k] !== undefined && !(Array.isArray(o[k]) && o[k].length === 3 && o[k].every(isNum))) return k + ' must be 3 finite numbers';
  }
  if ((o.gyro === undefined) !== (o.acc === undefined)) return 'give both gyro and acc, or neither';
  if (o.k !== undefined && !(Number.isInteger(o.k) && o.k >= 0)) return 'k must be a whole number from 0';
  if (o.ep !== undefined && typeof o.ep !== 'number' && typeof o.ep !== 'string') return 'ep must be a number or a string';
  return '';
}

function readTicks(file) {
  const rows = readBytes(file, 'tick file').toString('utf8').split(/\r?\n/);
  const eps = [], probs = [];
  let header = null, cur = null;
  rows.forEach((s, i) => {
    if (!s.trim()) return;
    let o;
    try { o = JSON.parse(s); } catch (e) { probs.push('line ' + (i + 1) + ' is not JSON'); return; }
    if (!isObj(o)) { probs.push('line ' + (i + 1) + ' is not a JSON object'); return; }
    if (o.obs === undefined && o.format !== undefined) {
      if (header || eps.length) probs.push('line ' + (i + 1) + ': only the first line may be a header');
      else header = o;
      return;
    }
    const p = tickProblem(o);
    if (p) { probs.push('line ' + (i + 1) + ': ' + p); return; }
    const ep = o.ep === undefined ? 0 : o.ep;
    if (!cur || cur.ep !== ep || (o.k === 0 && cur.ticks.length)) { cur = { ep, ticks: [] }; eps.push(cur); }
    cur.ticks.push(o);
  });
  return { header, eps, probs };
}

// Three replays of one episode:
//   net:   the walk's own net on the logged inputs, against the logged outputs
//   servo: the runtime fed the logged outputs (zero weights, bias = output), against the logged servo numbers.
//          This covers rhythm, fade-in, res_deg, signs, gain, trims, rounding and clamp with nothing else varying.
//   full:  the runtime with its own net and its own frames from gyro and acc, against everything logged.
//          A float32 sim can land a hair across a .5 now and then. A one-degree difference is counted as a flip
//          (allowed) only when the servo replay matched on that tick and the output differs by more than 0 but
//          within the tolerance. Anything else is a mismatch.
function replaySim(ep, policy, cal, tol) {
  const full = runtime(policy, cal);
  const fed = runtime(Object.assign({}, policy, { layers: [{ W: ZERO_W, b: [0, 0] }] }), cal);
  let n = 0, gap = '', fedBad = 0, fullBad = 0, flips = 0, dNet = 0, dFrames = 0, dOut = 0, dIn = 0, rebuilt = 0, first = -1;
  ep.ticks.forEach((t, i) => {
    if (t.k !== undefined && t.k !== i && !gap) gap = 'tick ' + i + ' has k ' + t.k;
    let gyro = t.gyro, acc = t.acc;
    if (!gyro) {
      gyro = [t.obs[0] * 5, t.obs[1] * 5, t.obs[2] * 5];
      acc = [t.obs[3] * 9.81, t.obs[4] * 9.81, t.obs[5] * 9.81];
      rebuilt++;
    }
    dNet = Math.max(dNet, maxDiff(forward(policy, t.obs), t.action));
    fed.p.layers = [{ W: ZERO_W, b: t.action.slice() }];
    const o2 = fed.tickBody(gyro, acc), fedOk = same(o2.servo, t.servo);
    if (!fedOk) { fedBad++; if (first < 0) first = i; }
    dFrames = Math.max(dFrames, maxDiff(o2.obs, t.obs));
    const o1 = full.tickBody(gyro, acc), da = maxDiff(o1.action, t.action);
    dOut = Math.max(dOut, da);
    dIn = Math.max(dIn, maxDiff(o1.obs, t.obs));
    if (!same(o1.servo, t.servo)) {
      if (fedOk && maxDiff(o1.servo, t.servo) === 1 && da > 0 && da <= tol) flips++;
      else { fullBad++; if (first < 0) first = i; }
    }
    n++;
  });
  const ok = !gap && fedBad === 0 && fullBad === 0 && dNet <= tol && dFrames <= tol && dOut <= tol && dIn <= tol;
  line(ok, 'sim episode ' + ep.ep + ': ' + n + ' ticks; servo from the logged outputs ' + fedBad + ' mismatches; net on the logged inputs max diff ' +
    sci(dNet) + '; frames max input diff ' + sci(dFrames) + '; full replay ' + fullBad + ' servo mismatches, ' + flips + ' one-degree flips, max output diff ' +
    sci(dOut) + ', max input diff ' + sci(dIn) + (first >= 0 ? '; first servo mismatch at tick ' + first : '') + (gap ? '; ticks missing (' + gap + ')' : '') +
    (rebuilt ? '; gyro and acc rebuilt from obs on ' + rebuilt + ' ticks' : ''));
  return { n, bad: fedBad + fullBad, flips };
}

async function simMode(file, opts) {
  if (!file || !opts.walk) throw new UsageError('sim needs a tick file and the walk it ran: node train/parity.mjs sim ticks.jsonl --walk my-walk.json');
  const tol = opts.tol === undefined ? 1e-5 : opts.tol;
  checkRuntimeFile();
  const { stock, B, ok } = await bodies(opts);
  if (!ok) return;
  const w = loadWalk(path.resolve(opts.walk));
  if (!acceptWalk(w, B, stock)) return;
  const { header, eps, probs } = readTicks(path.resolve(file));
  probs.slice(0, 5).forEach((p) => line(false, 'tick file: ' + p));
  if (probs.length > 5) line(false, 'tick file: ' + (probs.length - 5) + ' more bad lines');
  let trims = [0, 0], from = 'default';
  if (header) {
    line(header.format === 'growbot-simticks/1', 'tick file format ' + JSON.stringify(header.format) + ', expected "growbot-simticks/1"');
    if (header.policy_sha256 !== undefined) line(header.policy_sha256 === w.sha, 'tick file was written for walk ' + short(header.policy_sha256) + ', the walk given is ' + short(w.sha));
    if (header.body_sha256 !== undefined) line(header.body_sha256 === B.sha, 'tick file was written for body ' + short(header.body_sha256) + ', this body is ' + short(B.sha));
    if (header.trims !== undefined) { trims = header.trims; from = 'the tick file header'; }
  }
  if (opts.trims) { trims = opts.trims; from = '--trims'; }
  const cal = forcedCal(B.body, trims);
  note('trims ' + trims.join(',') + ' from ' + from + ', signs ' + cal.L_SIGN + ',' + cal.R_SIGN + ' and gain ' + cal.gain + ' from body.json, tolerance ' + tol);
  if (!eps.length) { line(false, 'tick file has no ticks'); return; }
  let n = 0, bad = 0, flips = 0;
  for (const ep of eps) { const r = replaySim(ep, w.json, cal, tol); n += r.n; bad += r.bad; flips += r.flips; }
  note('sim total: ' + eps.length + ' episodes, ' + n + ' ticks, ' + bad + ' servo mismatches, ' + flips + ' one-degree flips');
}

// ---------- command line ----------
function parseArgs(argv) {
  const opts = {}, pos = [];
  const value = (i, name) => { if (i >= argv.length) throw new UsageError(name + ' needs a value'); return argv[i]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { mode: 'help', pos, opts };
    if (a === '--body') opts.body = value(++i, a);
    else if (a === '--walk' || a === '--policy') opts.walk = value(++i, a);
    else if (a === '--trims') {
      const t = value(++i, a).split(',').map(Number);
      if (t.length !== 2 || !t.every(isNum)) throw new UsageError('--trims needs two numbers, like --trims 0,0');
      opts.trims = t;
    } else if (a === '--tol') {
      const t = Number(value(++i, a));
      if (!(isNum(t) && t > 0)) throw new UsageError('--tol needs a number above 0');
      opts.tol = t;
    } else if (a.startsWith('--')) throw new UsageError('unknown option ' + a);
    else pos.push(a);
  }
  const mode = pos.length ? pos.shift() : 'golden';
  if (['golden', 'walk', 'sim'].indexOf(mode) < 0) throw new UsageError('unknown mode ' + mode);
  return { mode, pos, opts };
}

async function main() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!(major >= 18)) { line(false, 'Node ' + process.versions.node + ' is too old; Node 18 or newer is needed'); return; }
  const { mode, pos, opts } = parseArgs(process.argv.slice(2));
  if (mode === 'help') { console.log(HELP); return; }
  if (mode === 'golden') await goldenMode(opts);
  else if (mode === 'walk') await walkMode(pos[0], opts);
  else await simMode(pos[0], opts);
  console.log(fails ? 'parity: ' + fails + ' FAIL' : 'parity: all PASS');
}

main().then(
  () => { process.exitCode = fails ? 1 : 0; },
  (e) => {
    if (e instanceof UsageError) { console.error('parity.mjs: ' + e.message + '\n' + HELP); process.exitCode = 2; return; }
    line(false, (e && e.message) || String(e));
    console.log('parity: ' + fails + ' FAIL');
    process.exitCode = 1;
  });
