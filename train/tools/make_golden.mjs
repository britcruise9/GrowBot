// Make body/stock/golden.json: recorded ticks of the LIVE stock forward walk.
//
// Loads train/ref/forward-walk.js (a byte copy of the served file) in a node vm context with a
// window stub and drives its real frame() and Policy.tickBody() with synthetic phone streams.
// Nothing here re-implements the walk. Servo values before rounding are read by wrapping the
// context's Math.round; joint angles come from a shadow Policy whose calibration is set so its
// servo value before rounding IS the joint angle (offset -90, sign +1, gain 1).
//
// Usage: node train/tools/make_golden.mjs [--check] [--cross path/to/policy-residual.mjs]
//   --check  rebuild in memory and compare with the file on disk (exit 1 if different). Byte for byte passes.
//            Otherwise every key, string, count, sha, integer, servo value, half-up and clamp tick must be equal,
//            and only the floats of the recorded run ticks may differ, by at most FLOAT_TOL (another chip's last bits).
//   --cross  also replay every tick through the served policy-residual.mjs and count servo mismatches
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { canonicalSha256 } from '../canon.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const rel = (p) => path.join(ROOT, p);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const TICKS = 750;
const LIVE_POLICY_SHA = '1ad9c42e06a064f1169b4a779c7d94e24ace4adbc64d73da68740dc1e27d5685';

// ---------- the live code, unmodified, in its own context ----------
const walkSrc = readFileSync(rel('train/ref/forward-walk.js'));
const policyBytes = readFileSync(rel('train/ref/walk_fwd.json'));
if (sha(policyBytes) !== LIVE_POLICY_SHA) throw Error('train/ref/walk_fwd.json is not the live forward walk');
const ctx = vm.createContext({ window: {}, performance: { now: () => 0 } });
vm.runInContext(walkSrc.toString('utf8'), ctx, { filename: 'forward-walk.js' });
vm.runInContext('(function(){var r=Math.round;Math.round=function(v){if(globalThis.__rec)globalThis.__rec.push(v);return r(v);};})()', ctx);
const F = ctx.window.GBForwardWalk;
if (F.SHA !== LIVE_POLICY_SHA) throw Error('forward-walk.js pins a different policy');
const livePolicy = JSON.parse(policyBytes.toString('utf8'));

function recorded(fn) {
  ctx.__rec = [];
  const out = fn();
  const rec = ctx.__rec;
  ctx.__rec = null;
  return { out, rec };
}

// ---------- synthetic phone streams (deterministic) ----------
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r3 = (v) => Math.round(v * 1000) / 1000;   // sensors report a few decimals
const D = Math.PI / 180, HZ = 1.80969723562966;

// The body-frame truth for one tick, then the raw phone event that the live page would see.
// body acc = sign*[y, -x, z]  =>  x = -sign*acc_y, y = sign*acc_x, z = sign*acc_z
// body gyro = [beta, -alpha, gamma] deg/s  =>  alpha = -gy, beta = gx, gamma = gz
function stream(kind, seed, sign) {
  const rnd = mulberry32(seed), n = () => (rnd() + rnd() + rnd() - 1.5) * 1.4;
  const out = [];
  for (let k = 0; k < TICKS; k++) {
    const t = k / 25, w = 2 * Math.PI * HZ * t;
    let tilt = 62 + 5 * Math.sin(w + 0.4) + 1.5 * n(), roll = 4 * Math.sin(w) + n(), bump = 0.8;
    let g = [40 * Math.sin(w + 1) + 15 * n(), 30 * Math.cos(w) + 15 * n(), 10 + 20 * Math.sin(w / 2) + 10 * n()];
    if (kind === 'rough') {
      tilt += 9 * Math.sin(w / 3); bump = 1.6;
      if (k % 97 < 6) g = g.map((v) => v * 12);                                   // bursts up to a few hundred deg/s
      if (k >= 400 && k < 440) tilt += 40 * Math.sin(Math.PI * (k - 400) / 40);    // a stumble toward upright
    }
    if (kind === 'extreme') {
      const s = k / TICKS;                                                          // tilt sweeps flat, then past upside down
      tilt = s < 0.3 ? 62 - 200 * s : s < 0.6 ? 2 + 450 * (s - 0.3) : 137 - 250 * (s - 0.6);
      roll = 70 * Math.sin(2 * Math.PI * s * 3); bump = 2.5;
      if (k % 53 < 3) g = [1200 * (rnd() - 0.5) * 2, -950, 900 + 400 * rnd()];       // past the +-15 rad/s clip
    }
    const th = tilt * D, ph = roll * D;
    const acc = [9.81 * Math.sin(th) * Math.cos(ph) + bump * n(), 9.81 * Math.sin(ph) + bump * n(), 9.81 * Math.cos(th) * Math.cos(ph) + bump * n()].map(r3);
    g = g.map(r3);   // round in the body frame first, so flipping the sign below is exact
    out.push({ a: -g[1], b: g[0], g: g[2], x: -sign * acc[1], y: sign * acc[0], z: sign * acc[2] });
  }
  return out;
}

// What next.html captureForwardMotion builds from one devicemotion event (x, y, z times the measured sign).
function sampleOf(raw, sign, now) {
  return { t: now, a: raw.a, b: raw.b, g: raw.g, x: raw.x * sign, y: raw.y * sign, z: raw.z * sign, sign: sign, linear: null };
}

function makePolicy(p, trims) {
  const cal = { L_OFF: trims[0], R_OFF: trims[1], SWAP: false };
  return new F.Policy(p, F.calibration(cal));
}
function makeShadow(p) {
  const s = new F.Policy(p, F.calibration({ L_OFF: 0, R_OFF: 0, SWAP: false }));
  s.cal = { L_OFF: -90, R_OFF: -90, L_SIGN: 1, R_SIGN: 1, gain: 1, turn: 0, SWAP: false };   // value before rounding = joint deg
  return s;
}

function run(p, trims, sign, raws) {
  const P = makePolicy(p, trims), S = makeShadow(p), ticks = [];
  raws.forEach((raw, k) => {
    const now = 1000 + 40 * k, s = sampleOf(raw, sign, now);
    const fr = F.frame(s, now, sign);
    const m = recorded(() => P.tickBody(fr.gyro, fr.acc));
    const j = recorded(() => S.tickBody(fr.gyro, fr.acc));
    if (m.rec.length !== 2 || j.rec.length !== 2) throw Error('unexpected Math.round calls');
    if (JSON.stringify(m.out.obs) !== JSON.stringify(j.out.obs) || JSON.stringify(m.out.action) !== JSON.stringify(j.out.action)) throw Error('shadow drifted');
    ticks.push({ k, sign, raw, gyro: fr.gyro.slice(), acc: fr.acc.slice(), obs: m.out.obs.slice(), out: m.out.action.slice(),
      joints: j.rec.slice(), servo_raw: m.rec.slice(), lr: m.out.servo.slice() });
  });
  return ticks;
}

// ---------- hand-built ticks that land exactly on .5 before rounding ----------
const f64 = new Float64Array(1), i64 = new BigInt64Array(f64.buffer);
function nextUp(x, dir) { f64[0] = x; i64[0] += BigInt(dir * (x >= 0 ? 1 : -1)); return f64[0]; }
// the live expression for one leg on the first tick (ramp 0, seed term 0): base + (-1*(0+4*act))*0.99
function preRound(trim, act) { return 90 + trim + -1 * (0 + 4 * act) * 0.99; }
function findAct(trim, target) {
  let a = (90 + trim - target) / (4 * 0.99);
  for (let i = 0; i < 400; i++) {
    for (const d of [1, -1]) {
      let x = a;
      for (let s = 0; s < i; s++) x = nextUp(x, d);
      if (preRound(trim, x) === target) return x;
    }
  }
  throw Error('no exact .5 for ' + target);
}
function halfUpCases() {
  const cases = [[[0, 0], [90.5, 88.5]], [[5, -7], [96.5, 84.5]], [[-12, 10], [78.5, 100.5]]];
  const still = { a: 0, b: 0, g: 0, x: 0, y: 8.69, z: 4.55 };
  return cases.map(([trims, target]) => {
    const bias = [findAct(trims[0], target[0]), findAct(trims[1], target[1])];
    const p = { id: F.ID, contract: Object.assign({}, livePolicy.contract), layers: [{ W: [new Array(30).fill(0), new Array(30).fill(0)], b: bias }] };
    const P = makePolicy(p, trims), sign = 1, s = sampleOf(still, sign, 1000), fr = F.frame(s, 1000, sign);
    const m = recorded(() => P.tickBody(fr.gyro, fr.acc));
    if (m.rec[0] !== target[0] || m.rec[1] !== target[1]) throw Error('not exactly .5');
    return { trims, sign, raw: still, layers: [{ W: 'zeros 2x30', b: bias }], out: m.out.action.slice(), servo_raw: m.rec.slice(), lr: m.out.servo.slice(),
      half_even_would_give: m.rec.map((v) => (Math.floor(v) % 2 === 0 ? Math.floor(v) : Math.floor(v) + 1)) };
  });
}

// ---------- hand-built ticks past the 0..180 clamp (largest trims, largest correction) ----------
function clampCase() {
  const trims = [-45, 45], sign = 1, still = { a: 0, b: 0, g: 0, x: 0, y: 8.69, z: 4.55 };
  const p = { id: F.ID, contract: Object.assign({}, livePolicy.contract), layers: [{ W: [new Array(30).fill(0), new Array(30).fill(0)], b: [1, -1] }] };
  const P = makePolicy(p, trims), ticks = [];
  for (let k = 0; k < 40; k++) {
    const now = 1000 + 40 * k, fr = F.frame(sampleOf(still, sign, now), now, sign);
    const m = recorded(() => P.tickBody(fr.gyro, fr.acc));
    ticks.push({ k, servo_raw: m.rec.slice(), lr: m.out.servo.slice() });
  }
  if (!ticks.some((t) => t.servo_raw[0] < 0) || !ticks.some((t) => t.servo_raw[1] > 180)) throw Error('clamp not reached');
  return { trims, sign, raw: still, layers: [{ W: 'zeros 2x30', b: [1, -1] }], ticks };
}

// ---------- build ----------
async function build() {
  const body = JSON.parse(readFileSync(rel('body/stock/body.json'), 'utf8'));
  const bodySha = await canonicalSha256(body, webcrypto.subtle);
  const plan = [
    { name: 'A', stream: 'walk', seed: 11, trims: [0, 0], sign: 1 },
    { name: 'B', stream: 'rough', seed: 22, trims: [5, -7], sign: -1 },
    { name: 'C', stream: 'extreme', seed: 33, trims: [-12, 10], sign: 1 },
  ];
  const runs = plan.map((r) => Object.assign({}, r, { ticks: run(livePolicy, r.trims, r.sign, stream(r.stream, r.seed, r.sign)) }));
  // Trims and the gravity sign must not change a single input or output: replay A's body-frame stream
  // at every trim set and with the sign flipped (raw x, y, z negated), bit for bit.
  const inv = [];
  for (const trims of [[0, 0], [5, -7], [-12, 10]]) for (const sign of [1, -1]) {
    const raws = stream('walk', 11, sign), t = run(livePolicy, trims, sign, raws);
    const same = t.every((x, i) => JSON.stringify([x.gyro, x.acc, x.obs, x.out]) === JSON.stringify([runs[0].ticks[i].gyro, runs[0].ticks[i].acc, runs[0].ticks[i].obs, runs[0].ticks[i].out]));
    inv.push({ trims, sign, same_inputs_and_outputs: same });
  }
  if (!inv.every((x) => x.same_inputs_and_outputs)) throw Error('trims or sign changed an input');
  return {
    format: 'growbot-golden/1',
    body_id: body.id,
    body_sha256: bodySha,
    source: {
      forward_walk_js: { file: 'train/ref/forward-walk.js', sha256: sha(walkSrc) },
      policy: { file: 'train/ref/walk_fwd.json', sha256: sha(policyBytes), id: livePolicy.id },
    },
    made_by: 'train/tools/make_golden.mjs',
    tick: { raw: 'devicemotion: rotationRate a=alpha b=beta g=gamma deg/s, accelerationIncludingGravity x y z m/s2, before the sign',
      gyro_acc: 'frame() output, body frame', obs: 'the 30 inputs', out: 'the 2 clipped outputs',
      joints: 'commanded joint deg (seed*ramp + 4*out)', servo_raw: 'servo value before rounding', lr: 'servo integers sent as l,r' },
    invariance: inv,
    runs,
    half_up: halfUpCases(),
    clamp: clampCase(),
  };
}

async function cross(golden, modPath) {
  const mod = await import(pathToFileURL(path.resolve(modPath)).href);
  let n = 0, bad = 0, maxAct = 0;
  for (const r of golden.runs) {
    const p = JSON.parse(policyBytes.toString('utf8'));
    p.contract.cal = { L_SIGN: -1, R_SIGN: -1, L_OFF: r.trims[0], R_OFF: r.trims[1], gain: 0.99 };
    const R = new mod.ResidualPolicy(p);
    for (const t of r.ticks) {
      const o = R.tickBody(t.gyro, t.acc);
      n++;
      if (o.servo[0] !== t.lr[0] || o.servo[1] !== t.lr[1]) bad++;
      maxAct = Math.max(maxAct, Math.abs(o.action[0] - t.out[0]), Math.abs(o.action[1] - t.out[1]));
    }
  }
  return { ticks: n, servo_mismatches: bad, max_output_diff: maxAct };
}

// ---------- compare a fresh build with golden.json ----------
// golden.json was recorded with Node on an Apple arm64 chip. On another chip Math.sin, Math.cos and Math.tanh can
// differ in the last bit, so these float fields of runs[].ticks[] may differ by at most this much (absolute).
// The same numbers as parity.mjs GOLDEN_TOL; degrees = joints and servo values before rounding (4 degrees x outputs here).
// Degrees keep 1e-12 too: they are below 200, where one last-bit step is 2.8e-14, and 64 last-bit steps of noise on
// every sin, cos and tanh moved them at most 2.8e-14 (check-ulp-sim, 11-29), so no looser bound is needed.
// Every other value must be equal: keys, strings, shas, counts, k, sign, trims, lr (the servo integers),
// invariance, and the half_up and clamp blocks (built from plain arithmetic, the same on every chip).
const TOL = { inputs: 1e-12, outputs: 1e-12, degrees: 1e-12 };
const FLOAT_TOL = { raw: 'inputs', gyro: 'inputs', acc: 'inputs', obs: 'inputs', out: 'outputs', joints: 'degrees', servo_raw: 'degrees' };
const TICK_PATH = /^runs\[\d+\]\.ticks\[\d+\]$/;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function compareGolden(disk, fresh) {
  const max = { inputs: 0, outputs: 0, degrees: 0 }, first = [];
  let exact = 0, floats = 0, bits = 0, bad = 0;
  const show = (v) => (Array.isArray(v) ? v.length + ' items' : JSON.stringify(v));
  const miss = (where, text) => { bad++; if (first.length < 3) first.push(where + ': ' + text); };
  function walk(a, b, where, tol) {
    if (tol && typeof a === 'number' && typeof b === 'number') {
      const d = Math.abs(a - b);
      if (d > max[tol]) max[tol] = d;
      if (!(d <= TOL[tol])) miss(where, 'golden.json ' + a + ', fresh build ' + b + ' (differs by ' + d + ', allowed ' + TOL[tol].toExponential() + ')');
      else { floats++; if (d === 0) bits++; }
    } else if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return miss(where, a.length + ' items in golden.json, ' + b.length + ' in the fresh build');
      for (let i = 0; i < a.length; i++) walk(a[i], b[i], where + '[' + i + ']', tol);
    } else if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      const ka = Object.keys(a).sort().join(','), kb = Object.keys(b).sort().join(',');
      if (ka !== kb) return miss(where || '(top)', 'keys ' + ka + ' in golden.json, ' + kb + ' in the fresh build');
      for (const k of Object.keys(a)) {
        walk(a[k], b[k], where ? where + '.' + k : k, tol || (TICK_PATH.test(where) && own(FLOAT_TOL, k) ? FLOAT_TOL[k] : undefined));
      }
    } else if (a !== b) miss(where, 'golden.json ' + show(a) + ', fresh build ' + show(b) + ' (must be equal)');
    else exact++;
  }
  walk(disk, fresh, '', undefined);
  return { ok: bad === 0, bad, first, exact, floats, bits, max };
}

const args = process.argv.slice(2);
const golden = await build();
const text = JSON.stringify(golden) + '\n';
const out = rel('body/stock/golden.json');
if (args.includes('--check')) {
  const disk = readFileSync(out, 'utf8');
  const s = (x) => (x === 0 ? '0' : x.toExponential(1));
  const maxes = (r) => 'max diff ' + Object.keys(TOL).map((g) => g + ' ' + s(r.max[g]) + ' (allowed ' + TOL[g].toExponential() + ')').join(', ');
  let r = null;
  if (disk !== text) {
    try { r = compareGolden(JSON.parse(disk), JSON.parse(text)); } catch (e) { r = { ok: false, bad: 1, first: ['golden.json is not valid JSON: ' + e.message] }; }
  }
  if (!r) console.log('golden.json: same as a fresh build, byte for byte (max diff 0)');
  else if (r.ok) {
    console.log('golden.json: same as a fresh build within tolerance: ' + r.exact + ' values equal (shas, k, trims, servo integers, half up, clamp), ' +
      r.floats + ' tick floats within tolerance (' + r.bits + ' bit for bit); ' + maxes(r));
  } else {
    console.log('golden.json: DIFFERENT from a fresh build: ' + r.bad + ' values differ; ' + (r.max ? maxes(r) + '; ' : '') + 'first: ' + r.first.join('; '));
  }
  if (r && !r.ok) process.exitCode = 1;
} else {
  writeFileSync(out, text);
  console.log('wrote ' + path.relative(ROOT, out) + ' (' + text.length + ' bytes, sha256 ' + sha(text) + ')');
}
const ticks = golden.runs.reduce((s, r) => s + r.ticks.length, 0);
const clipped = golden.runs.reduce((s, r) => s + r.ticks.filter((t) => t.obs.slice(0, 3).some((v) => Math.abs(v) === 3)).length, 0);
const halves = golden.runs.reduce((s, r) => s + r.ticks.filter((t) => t.servo_raw.some((v) => v % 1 === 0.5)).length, 0);
console.log('runs: ' + golden.runs.map((r) => r.name + ' trims ' + r.trims.join(',') + ' sign ' + r.sign + ' ticks ' + r.ticks.length).join('; '));
console.log('ticks ' + ticks + ', ticks with a clipped gyro input ' + clipped + ', live ticks landing on .5 ' + halves);
console.log('half-up cases: ' + golden.half_up.map((c) => c.servo_raw.join('/') + ' -> ' + c.lr.join('/') + ' (half-even ' + c.half_even_would_give.join('/') + ')').join('; '));
console.log('clamp case: ' + golden.clamp.ticks.filter((t) => t.servo_raw[0] < 0 || t.servo_raw[1] > 180).length + ' of 40 ticks past 0..180, sent ' + golden.clamp.ticks[39].lr.join('/'));
console.log('trim and sign invariance: ' + golden.invariance.map((x) => x.trims.join(',') + ' s' + x.sign + ' ' + (x.same_inputs_and_outputs ? 'same' : 'DIFF')).join('; '));
console.log('body_sha256 ' + golden.body_sha256);
const ci = args.indexOf('--cross');
if (ci >= 0) {
  const c = await cross(golden, args[ci + 1]);
  console.log('cross-check vs ' + path.basename(args[ci + 1]) + ': ' + c.ticks + ' ticks, servo mismatches ' + c.servo_mismatches + ', max output diff ' + c.max_output_diff);
  if (c.servo_mismatches) process.exitCode = 1;
}
