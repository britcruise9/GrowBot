// sim/sim.mjs: the GrowBot bench floor in the browser (and in Node, for sim/parity.mjs).
//
// A twin of train/env.py GrowBotEnv for the 'bench' profile, the floor gb.py eval scores on. It does not draw its
// own random episodes: it replays the ones env.py drew (sim/episodes.json, written by sim/make_episodes.py), so a
// walk meets the same bodies, floors, delays and lost packets here as in gb.py eval. For watching only, it can also lay
// env.py's carpet stand-in over that floor (CARPET below); Score and the parity gate never use it.
// The servo numbers come from the walk's own runtime: train/policy-residual.mjs (the served file) for a
// residual-v1 walk, the live app's runtimes for the other moves. Signs, gain and the leg map come from body.json.
// ES2018 (no ?. or ??). Needs the official MuJoCo WASM build (sim/vendor/mujoco-4.0.1), passed in as mj.

import { ResidualPolicy } from '../train/policy-residual.mjs';

var D2R = Math.PI / 180;
var SITE = 'imu', BASE = 'base_body';               // names inside body.xml (train/env.py IMU and BASE)
var GEOM_NAMES = ['batteries', 'phone'];             // the geoms env.py moves and weighs per episode (BATTERY, PHONE)
var FLOOR = 'floor';                                 // env.py FLOOR

// Carpet, for watching only: train/env.py's 'compliant' floor (its rough floor's stand-in for carpet; env.py calls
// these "uncalibrated contact proxies, not a carpet model"), at the middle of each of its ranges: friction 1.2 to 3,
// torsion 0.02 to 0.12, contact time constant 0.015 to 0.04 s, impedance 0.7 to 0.95. Everything else stays the bench
// episode's. Score and the parity gate use only the bench floor ('smooth').
export var CARPET = { friction: 2.1, torsion: 0.07, timeconst: 0.0275, impedance: 0.825 };

function isNum(v) { return typeof v === 'number' && isFinite(v); }

// ---------------------------------------------------------------- the phone's arithmetic (env.py, from body.json)

// Joint degrees -> the whole servo degrees the phone sends (half up, clamped). env.py servo_command.
export function servoCommand(joints, trims, wiring) {
  var sv = wiring.servo, out = [];
  for (var k = 0; k < 2; k++) {
    var v = Math.round(sv.neutral + trims[k] + sv.sign[k] * joints[k] * sv.gain);   // Math.round = half up, as the phone
    out.push(Math.min(sv.clamp[1], Math.max(sv.clamp[0], v)));
  }
  return out;
}

// Servo degrees -> sim joint radians (+ = leg tip toward the battery end). env.py servo_to_q.
export function servoToQ(s, trims, wiring) {
  var n = wiring.servo.neutral, sg = wiring.servo_to_joint_sign;
  return [sg[0] * (s[0] - n - trims[0]) * D2R, sg[1] * (s[1] - n - trims[1]) * D2R];
}

// The calibration a run forces on any walk: signs and gain from body.json, trims 0 (the sim has none).
// Same as train/parity.mjs forcedCal: a walk file's own contract.cal is never read.
export function forcedCal(wiring) {
  var s = wiring.servo;
  return { L_SIGN: s.sign[0], R_SIGN: s.sign[1], L_OFF: 0, R_OFF: 0, gain: s.gain, SWAP: false };
}

// ---------------------------------------------------------------- drivers: (gyro, acc) in the body frame -> servo [L, R]

// A residual-v1 walk on the served runtime, built like train/parity.mjs runtime(): from a copy whose contract.cal
// is the forced one, and only once res_deg is a number from 1 to 12 (the runtime's `res_deg || 12` never fires).
export function residualDriver(walk, wiring) {
  var r = walk.contract.res_deg;
  if (!(isNum(r) && r >= 1 && r <= 12)) throw Error('res_deg must be a number from 1 to 12');
  var cal = forcedCal(wiring);
  var p = Object.assign({}, walk, { contract: Object.assign({}, walk.contract, { cal: cal }) });
  var R = new ResidualPolicy(p);
  if (R.cal !== cal || R.p.contract.res_deg !== r) throw Error('the runtime did not take the forced calibration');
  return { tick: function (g, a) { return R.tickBody(g, a).servo; } };
}

// ---------------------------------------------------------------- small helpers

// A seeded random stream (mulberry32) for sensor noise. Noise only reaches a walk with a learned correction;
// a rhythm-only walk never reads its sensors, so its numbers do not depend on this stream.
function rand(seed) {
  var a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    var t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(r) {
  var u = 0;
  while (u === 0) u = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

// ---------------------------------------------------------------- the sim

// mj: the loaded MuJoCo module. xml: body.xml text. body: parsed body.json. eps: parsed sim/episodes.json.
export function Sim(mj, xml, body, eps) {
  if (!eps || eps.format !== 'growbot-sim-episodes/1') throw Error('sim/episodes.json has an unknown format');
  var w = body.wiring;
  if (!w || w.contract !== 'residual-v1') throw Error('body.json has no residual-v1 wiring');
  this.mj = mj; this.xml = xml; this.body = body; this.w = w; this.eps = eps;
  this.legs = w.legs.slice().sort(function (a, b) { return a.output - b.output; });
  this.trims = [0, 0];
  this.neutral = servoCommand([0, 0], this.trims, w);
  this.phone = phoneMap(w);
}

// ---------------------------------------------------------------- the phone's own readings (for the older moves)

// The moves that are not residual-v1 (backward walk, escape spin) read the phone's raw sensors through the live app's
// own code, so the sim hands them what a phone would report. Built only from body.json wiring: the inverse of
// phone_to_body (gyro and acc axes) and the phone_mount, for a phone whose gravity sign is +1 (the live app measures
// the sign and multiplies by it, so every phone reaches its code in this sign).
function axisTok(t) { return { name: String(t).replace(/^[-+]/, ''), sign: String(t).charAt(0) === '-' ? -1 : 1 }; }
var BODY_AXIS = { X: 0, Y: 1, Z: 2 };
function phoneMap(w) {
  var pb = w.phone_to_body, pm = w.phone_mount;
  if (!pb || !pm) return null;
  var P = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];   // P[body axis][phone axis]: phone x, y, z as body vectors (columns)
  ['phone_x', 'phone_y', 'phone_z'].forEach(function (k, j) {
    var t = axisTok(pm[k]);
    P[BODY_AXIS[t.name]][j] = t.sign;
  });
  return { gyro: pb.gyro.axes.map(axisTok), acc: pb.acc.axes.map(axisTok), P: P };
}

// W3C deviceorientation angles (degrees) of a phone whose frame-to-world rotation is R (row-major 3x3).
function orientation(R) {
  var a, b, g, PI = Math.PI;
  if (R[8] > 0) { a = Math.atan2(-R[1], R[4]); b = Math.asin(R[7]); g = Math.atan2(-R[6], R[8]); }
  else if (R[8] < 0) { a = Math.atan2(R[1], -R[4]); b = -Math.asin(R[7]); b += b >= 0 ? -PI : PI; g = Math.atan2(R[6], -R[8]); }
  else if (R[6] > 0) { a = Math.atan2(-R[1], R[4]); b = Math.asin(R[7]); g = -PI / 2; }
  else if (R[6] < 0) { a = Math.atan2(R[1], -R[4]); b = -Math.asin(R[7]); b += b >= 0 ? -PI : PI; g = -PI / 2; }
  else { a = Math.atan2(R[3], R[0]); b = R[7] > 0 ? PI / 2 : -PI / 2; g = 0; }
  if (a < 0) a += 2 * PI;
  return { a: a / D2R, b: b / D2R, g: g / D2R };
}

function addSensor(mj, spec, name, type) {
  var s = mj.mjs_addSensor(spec);
  s.type = type; s.objtype = mj.mjtObj.mjOBJ_SITE; s.objname = SITE;
  mj.mjs_setName(s.element, name);
  s.delete();
}

// The compiled model of one episode, built the way env.py _build does: geom masses and positions set by name
// in the spec before compiling, two sensors added at the IMU site, then friction and servo strength by name after.
Sim.prototype.model = function (ep, floor) {
  var mj = this.mj, spec = mj.parseXMLString(this.xml), m;
  try {
    for (var i = 0; i < GEOM_NAMES.length; i++) {
      var el = mj.mjs_findElement(spec, mj.mjtObj.mjOBJ_GEOM, GEOM_NAMES[i]);
      if (!el) throw Error('body.xml has no geom ' + GEOM_NAMES[i]);
      var g = mj.mjs_asGeom(el), v = ep.geoms[GEOM_NAMES[i]];
      g.pos[0] = v[0]; g.mass = v[1];
      g.delete();
    }
    addSensor(mj, spec, 'gyro', mj.mjtSensor.mjSENS_GYRO);
    addSensor(mj, spec, 'acc', mj.mjtSensor.mjSENS_ACCELEROMETER);
    m = mj.mj_compile(spec);
  } finally { spec.delete(); }
  var f = m.geom_friction;
  for (var gi = 0; gi < m.ngeom; gi++) { f[gi * 3] = ep.friction[0]; f[gi * 3 + 1] = ep.friction[1]; }
  if (floor === 'carpet') {   // as env.py _surface() sets its 'compliant' floor, after compiling
    var fl = mj.mj_name2id(m, mj.mjtObj.mjOBJ_GEOM.value, FLOOR);
    if (fl < 0) { m.delete(); throw Error('body.xml has no geom ' + FLOOR); }
    m.geom_priority[fl] = 1;                                    // the floor's contact numbers win over the feet's
    f[fl * 3] = CARPET.friction; f[fl * 3 + 1] = CARPET.torsion;
    m.geom_solref[fl * 2] = CARPET.timeconst; m.geom_solref[fl * 2 + 1] = 1;
    m.geom_solimp.set([CARPET.impedance, CARPET.impedance, 0.01, 0.5, 2], fl * 5);
  } else if (floor && floor !== 'smooth') { m.delete(); throw Error('no floor ' + floor); }
  for (var k = 0; k < 2; k++) {
    var id = mj.mj_name2id(m, mj.mjtObj.mjOBJ_ACTUATOR.value, this.legs[k].sim_actuator);
    if (id !== k) throw Error('sim actuators must be in output order');
    var a = ep.actuators[k], nb = m.actuator_gainprm.length / m.nu, nf = 2;
    m.actuator_gainprm[k * nb] = a[0];
    m.actuator_biasprm[k * nb + 1] = a[1]; m.actuator_biasprm[k * nb + 2] = a[2];
    m.actuator_forcerange[k * nf] = a[3]; m.actuator_forcerange[k * nf + 1] = a[4];
  }
  return m;
};

// One 10 s episode. makeDriver() returns a fresh driver: {tick(gyro, acc, phone) -> [servoL, servoR]}. A driver with
// phone: true also gets the phone's raw readings (Episode.phoneOf); the others get null there.
// log (optional): an array that receives each tick's servo command as the servo takes it (after delay and lost packets).
// floor (optional): 'smooth' (the default: the bench floor, as gb.py eval) or 'carpet' (CARPET above).
export function Episode(sim, index, makeDriver, log, floor) {
  var mj = sim.mj, ep = sim.eps.episodes[index];
  if (!ep) throw Error('no episode ' + index);
  this.sim = sim; this.ep = ep; this.index = index; this.mj = mj; this.log = log || null;
  this.driver = makeDriver();                               // before any WASM memory, so a bad walk cannot leak a model
  var m = sim.model(ep, floor), d;
  try { d = new mj.MjData(m); } catch (e) { m.delete(); throw e; }
  this.m = m; this.d = d;
  try { this.init(sim, ep); } catch (e) { this.free(); throw e; }
}

Episode.prototype.init = function (sim, ep) {
  var mj = this.mj, m = this.m, d = this.d, i;
  this.base = mj.mj_name2id(m, mj.mjtObj.mjOBJ_BODY.value, BASE);
  this.dt0 = m.opt.timestep;
  this.noise = rand(ep.seed);
  d.qpos.set(ep.qpos0);                                     // start pose, as env.py reset() sets it
  this.qInt = servoToQ(sim.neutral, sim.trims, sim.w);
  this.apply();
  var settle = Math.trunc(sim.eps.start_settle_s / this.dt0);  // int(1.5 / timestep), as env.py
  for (i = 0; i < settle; i++) mj.mj_step(m, d);
  this.ticks = 0; this.physics = 0; this.t = 0; this.fell = false; this.done = false; this.yaw = 0;
  this.cmdQ = []; for (i = 0; i <= ep.act_delay; i++) this.cmdQ.push(sim.neutral.slice());
  var s0 = this.sense(); this.sensed = []; for (i = 0; i <= ep.obs_delay; i++) this.sensed.push(s0);
  this.drops = {}; for (i = 0; i < ep.drops.length; i++) this.drops[ep.drops[i]] = true;
  this.start = [d.xpos[this.base * 3], d.xpos[this.base * 3 + 1], d.xpos[this.base * 3 + 2]];
  var R = this.R(), h = [R[2], R[5], 0], n = Math.hypot(h[0], h[1], h[2]);   // run_episode: heading = body Z on the floor
  if (n < 1e-5) { h = [R[0], R[3], 0]; n = Math.hypot(h[0], h[1], h[2]); }
  this.heading = [h[0] / n, h[1] / n, 0];
  this.side = [-this.heading[1], this.heading[0], 0];          // cross([0, 0, 1], heading)
  this.servo = sim.neutral.slice();
};

Episode.prototype.R = function () {
  var x = this.d.xmat, o = this.base * 9;
  return [x[o], x[o + 1], x[o + 2], x[o + 3], x[o + 4], x[o + 5], x[o + 6], x[o + 7], x[o + 8]];
};
Episode.prototype.apply = function () {
  var c = this.d.ctrl, e = this.ep.trim_err;
  c[0] = this.qInt[0] + e[0]; c[1] = this.qInt[1] + e[1];
};
// The phone's raw readings for one sensed sample: rotationRate {a, b, g} (deg/s), accelerationIncludingGravity
// {x, y, z} and deviceorientation {a, b, g} (deg), from the body-frame gyro and acc and the pose R (row-major).
Episode.prototype.phoneOf = function (g, a, R) {
  var map = this.sim.phone, raw = {};
  if (!map) return null;
  for (var k = 0; k < 3; k++) {
    raw['r_' + map.gyro[k].name] = map.gyro[k].sign * g[k] / D2R;
    raw['a_' + map.acc[k].name] = map.acc[k].sign * a[k];
  }
  // phone frame to world: R (body to world) . imu_R^T (the tilted phone's frame, as env.py reads its sensors) . P
  var M = this.ep.imu_R, P = map.P, RP = [], i, j, q;
  for (i = 0; i < 3; i++) for (j = 0; j < 3; j++) {
    var v = 0;
    for (q = 0; q < 3; q++) v += R[i * 3 + q] * (M[0 * 3 + q] * P[0][j] + M[1 * 3 + q] * P[1][j] + M[2 * 3 + q] * P[2][j]);
    RP.push(v);
  }
  return { rate: { a: raw.r_alpha, b: raw.r_beta, g: raw.r_gamma }, accel: { x: raw.a_x, y: raw.a_y, z: raw.a_z }, ori: orientation(RP) };
};

// gyro (rad/s) and gravity-including acc (m/s2) in the body frame: the tilted phone (imu_R) plus noise, as env.py _sense.
// The third item is the pose at that moment, so a phone's orientation is read with the same delay as its motion.
Episode.prototype.sense = function () {
  var s = this.d.sensordata, M = this.ep.imu_R, nz = this.sim.eps.noise, g = [0, 0, 0], a = [0, 0, 0];
  for (var i = 0; i < 3; i++) {
    g[i] = M[i * 3] * s[0] + M[i * 3 + 1] * s[1] + M[i * 3 + 2] * s[2] + nz.gyro * gauss(this.noise);
    a[i] = M[i * 3] * s[3] + M[i * 3 + 1] * s[4] + M[i * 3 + 2] * s[5] + nz.acc * gauss(this.noise);
  }
  return [g, a, this.R()];
};

// One 25 Hz control tick: the driver's servo command (after the episode's delay, or the last one if this
// packet is lost), the servo's setpoint moving at its top speed, 8 physics steps. Mirrors env.py step().
Episode.prototype.tick = function () {
  if (this.done) return false;
  var mj = this.mj, m = this.m, d = this.d, hz = this.sim.eps.hz, b = this.base;
  this.ticks++;
  // env.py uses Python's round (ties to even); the value is always near a whole number (8, 16, ...), so no tie occurs.
  var target = Math.round(this.ticks / hz / this.dt0), nsub = target - this.physics;
  this.physics = target;
  var dt = nsub * this.dt0, sv = this.sensed[0];
  var s = this.driver.tick(sv[0], sv[1], this.driver.phone ? this.phoneOf(sv[0], sv[1], sv[2]) : null);
  this.servo = s;
  this.cmdQ.push(this.drops[this.ticks - 1] ? this.cmdQ[this.cmdQ.length - 1] : s);
  var cmd = this.cmdQ.shift();
  if (this.log) this.log.push(cmd.slice());
  var q = servoToQ(cmd, this.sim.trims, this.sim.w), step = this.ep.slew * this.dt0;
  for (var i = 0; i < nsub; i++) {
    for (var k = 0; k < 2; k++) this.qInt[k] += Math.max(-step, Math.min(step, q[k] - this.qInt[k]));
    this.apply();
    mj.mj_step(m, d);
  }
  this.t += dt;
  this.yaw += d.cvel[b * 6 + 2] * dt;                            // + = counterclockwise from above
  var tilt = Math.acos(Math.max(-1, Math.min(1, d.xmat[b * 9 + 8]))) / D2R;
  this.fell = tilt < 15 || tilt > 115;
  this.sensed.shift(); this.sensed.push(this.sense());
  this.done = this.fell || this.t >= this.sim.eps.seconds - 1e-8;
  return !this.done;
};

// Distance along the start heading and sideways (cm), turn (deg), as env.py run_episode.
Episode.prototype.result = function () {
  var x = this.d.xpos, o = this.base * 3, dp = [x[o] - this.start[0], x[o + 1] - this.start[1], x[o + 2] - this.start[2]];
  var h = this.heading, sd = this.side;
  return {
    seed: this.ep.seed,
    forward_cm: 100 * (dp[0] * h[0] + dp[1] * h[1] + dp[2] * h[2]),
    lateral_cm: 100 * (dp[0] * sd[0] + dp[1] * sd[1] + dp[2] * sd[2]),
    yaw_deg: this.yaw / D2R, fell: this.fell, seconds: this.t, steps: this.ticks
  };
};
Episode.prototype.free = function () {
  if (this.d) this.d.delete();
  if (this.m) this.m.delete();
  this.d = this.m = null;
};

// The whole episode, start to end.
export function runEpisode(sim, index, makeDriver) {
  var e = new Episode(sim, index, makeDriver);
  try { while (e.tick()) { /* 10 s */ } return e.result(); } finally { e.free(); }
}

// gb.py summary(): mean and median distance, falls, mean |drift|, median |turn|.
export function summary(rows) {
  var f = rows.map(function (r) { return r.forward_cm; }).sort(function (a, b) { return a - b; });
  var n = f.length, sum = 0, drift = 0, i;
  for (i = 0; i < n; i++) { sum += f[i]; drift += Math.abs(rows[i].lateral_cm); }
  var turns = rows.map(function (r) { return Math.abs(r.yaw_deg); }).sort(function (a, b) { return a - b; });
  var med = function (a) { return a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2; };
  return { n: n, mean: sum / n, median: med(f), falls: rows.filter(function (r) { return r.fell; }).length,
           drift: drift / n, turn: med(turns) };
}

// gb.py t95 and paired(): a minus b episode by episode (the same seeds), the paired 95% CI (Student t) and the median.
var T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131,
  2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042];
export function t95(df) {
  if (df <= T95.length) return T95[df - 1];
  var z = 1.959964;
  return z + (z * z * z + z) / (4 * df) + (5 * Math.pow(z, 5) + 16 * z * z * z + 3 * z) / (96 * df * df);
}
export function paired(a, b) {
  var n = Math.min(a.length, b.length), d = [], i, m = 0, v = 0;
  for (i = 0; i < n; i++) { if (a[i].seed !== b[i].seed) throw Error('paired rows ran different episodes'); d.push(a[i].forward_cm - b[i].forward_cm); m += d[i]; }
  m /= n;
  for (i = 0; i < n; i++) v += (d[i] - m) * (d[i] - m);
  var half = n > 1 ? t95(n - 1) * Math.sqrt(v / (n - 1)) / Math.sqrt(n) : Infinity;
  var s = d.slice().sort(function (x, y) { return x - y; });
  var med = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  return { n: n, mean: m, lo: m - half, hi: m + half, median: med };
}
// gb.py eval's rule: a clear difference when the paired 95% CI excludes 0 and |median| is at least 2.0 cm, or the
// falls differ by 2 or more. Returns {distance, falls, p, fallsA, fallsB}.
export var CLEAR_CM = 2.0, CLEAR_FALLS = 2;
export function clearDifference(a, b) {
  var p = paired(a, b), fa = a.filter(function (r) { return r.fell; }).length, fb = b.filter(function (r) { return r.fell; }).length;
  return { p: p, fallsA: fa, fallsB: fb, distance: (p.lo > 0 || p.hi < 0) && Math.abs(p.median) >= CLEAR_CM,
           falls: Math.abs(fa - fb) >= CLEAR_FALLS };
}
