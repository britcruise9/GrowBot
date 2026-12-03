// sim/app.mjs: the web sim page. Loads the kit's own files (paths below, relative to this folder), checks each one
// by its hash. Two parts: Current GrowBot motions (watch the live moves) and Build your own walk (tune the rhythm
// with three knobs, score it and save it). The floor picker lays a carpet over the bench floor, for watching only.
// Nothing is uploaded: every file is read from this site, and Save and the link happen in this browser.

import loadMujoco from './vendor/mujoco-4.0.1/mujoco.js';
import { Sim, Episode, residualDriver, forcedCal, summary, clearDifference } from './sim.mjs';
import { tunedWalk, walkText, seedLink, checkWalk, rhythmOnly, doorProblems, LIVE_FORWARD_SHA, sendToApp, resetApp, appSaved } from './walk.mjs';
import { canonicalSha256 } from '../train/canon.mjs';
import { readSeedLink, seedWalk } from '../train/seed-link.mjs';
import { View } from './view.mjs';

var KIT = '../';
var FILES = { body: 'body/stock/body.json', xml: 'body/stock/body.xml', seeds: 'body/stock/seeds.json',
  index: 'policies/index.json', episodes: 'sim/episodes.json', runtime: 'train/policy-residual.mjs' };
// The served runtimes, pinned (train/parity.mjs pins policy-residual.mjs the same way). The page refuses other bytes.
var RUNTIME_SHA = '1c60aceff0ddeaab8a4bb3804a3b0d7550f5c7a1fb24bd04467b0011494cf029';
var EXTRA = {
  'app/forward-walk.js': 'faaf5085a28e925e9a74c69f26eb12a0f15204f27f479ca9d2b7f324fa6a2a59',
  'app/normal-spin.js': '231172d4208ec859e8861ad281390e6af6faa8f82422fec1c8aac7964a91acb0',
  'app/optional-gyro-bench/runner.mjs': 'b6d099c6138fbe734dbfddd1d020888bc4d8003f0df7d5e55a79a3d3d0daef14',
  'app/optional-gyro-bench/baseline-runner.mjs': RUNTIME_SHA,
  // the older moves (backward walk, escape spin): growbot.dev's legacy runner, its spin wiring and the stock phone cal
  'app/growbot_runner.js': 'bb4936cb0555fdd3686251a45ef9c4832822e9981c4563325bfa1be84074534c',
  'app/growbot_policy.js': '9d3600a4c6aee6a59dfcc697b315fec633959b39a849ab77aaf92290c23bdc32',
  'app/spin-wire.js': '90a18a8000795b74bcc1dc1491e9fbe4b40c06ddc2a533426f503ada7a860903',
  'app/v3/body.json': 'f9c9e6102d5f7fb3802c30d2f5f3cbf9e89973451c7deb7faec73ce5c6c78911'
};
var SCORE_N = 30;   // the first 30 of gb.py eval's 50 episodes: gb.py tune's default

var $ = function (id) { return document.getElementById(id); };
var K = {};          // the loaded kit: mj, sim, B {json, sha256}, stockSeed, index, forward (the live walk)
var mine = null;     // your walk: {walk, sha, bytes (when loaded from a file), from: 'knobs'|'file'|'link'}
var knobs = { tempo: 1, stride: 1, stance: 1, duty: 1 };
var watch = null, scoring = false, stockRows = [], view = null;
var mode = 'motions';  // 'motions' | 'build' (#build in the address opens Build your own walk)
var watchEp = 0;       // the try Watch shows: the bench try with the lowest floor friction (set in boot)
var app = null;        // growbot.dev's residual-v1 runtime, when the GrowBot app shares this page's storage (findApp)
var store = null; try { store = window.localStorage; } catch (e) { store = null; }

// ---------------------------------------------------------------- loading and checking the kit's files

function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
function sha(bytes) { return crypto.subtle.digest('SHA-256', bytes).then(hex); }
function get(path) {
  return fetch(KIT + path).then(function (r) {
    if (!r.ok) throw Error(path + ' is missing (' + r.status + ')');
    return r.arrayBuffer();
  });
}
function text(buf) { return new TextDecoder().decode(buf).replace(/^﻿/, ''); }
function need(ok, what) { if (!ok) throw Error(what); }

function boot() {
  say('load', 'Loading the sim (up to 12 MB the first time)', 'wait');
  var names = Object.keys(FILES), got = {};
  return Promise.all(names.map(function (n) { return get(FILES[n]).then(function (b) { got[n] = b; }); }))
    .then(function () {
      var body = JSON.parse(text(got.body)), eps = JSON.parse(text(got.episodes)), index = JSON.parse(text(got.index));
      var seeds = JSON.parse(text(got.seeds)), rt = new TextEncoder().encode(text(got.runtime).replace(/\r\n/g, '\n'));
      return Promise.all([canonicalSha256(body), sha(got.xml), sha(rt)]).then(function (h) {
        need(h[1] === body.wiring.sim_xml.sha256, 'body.xml does not match body.json');
        need(h[0] === eps.body_sha256 && h[1] === eps.xml_sha256, 'sim/episodes.json was made for another body: run python sim/make_episodes.py');
        need(h[2] === RUNTIME_SHA, 'train/policy-residual.mjs is not the served runtime');
        need(seeds.body_id === body.id, 'seeds.json is for another body');
        K.B = { json: body, sha256: h[0] }; K.index = index; K.stockSeed = seeds.seeds.forward;
        K.sim = { xml: text(got.xml), body: body, eps: eps };
        return policy('forward');
      });
    })
    .then(function (fwd) {
      need(fwd.sha === LIVE_FORWARD_SHA, 'policies/forward.json is not the live forward walk');
      K.forward = fwd.json;
      return loadMujoco();
    })
    .then(function (mj) {
      K.mj = mj;
      K.sim = new Sim(mj, K.sim.xml, K.sim.body, K.sim.eps);
      var fr = K.sim.eps.episodes.map(function (e) { return e.friction[0]; });
      watchEp = fr.indexOf(Math.min.apply(null, fr));   // so "Smooth (low friction)" shows just that
      view = new View($('view'));
      return setKnobs(knobs, 'knobs');
    })
    .then(function () {
      say('load', '', '');
      document.body.classList.add('ready');
      startWatch();
      requestAnimationFrame(frame);
      findApp().then(function (R) { app = R; paintSend(); });
    })
    .catch(function (e) { say('load', 'Could not load the sim: ' + e.message, 'bad'); });
}

// A policy file by its role in policies/index.json, checked against the sha256 there (once per page load).
var policies = {};
function policy(role) {
  if (!policies[role]) {
    policies[role] = loadPolicy(role);
    policies[role].catch(function () { delete policies[role]; });
  }
  return policies[role];
}
function loadPolicy(role) {
  var row = K.index.policies.filter(function (p) { return p.role === role; })[0];
  if (!row) return Promise.reject(Error('policies/index.json has no ' + role));
  return get('policies/' + row.file).then(function (b) {
    return sha(b).then(function (h) {
      need(h === row.sha256, 'policies/' + row.file + ' does not match policies/index.json');
      return { json: JSON.parse(text(b)), sha: h, row: row };
    });
  });
}

// The live app's other runtimes (spins, no-gyro forward, the older moves), checked by hash before they run.
var extras = null;
function loadExtras() {
  if (extras) return extras;
  var paths = Object.keys(EXTRA), got = {};
  extras = Promise.all(paths.map(function (p) {
    return get(p).then(function (b) { return sha(b).then(function (h) { need(h === EXTRA[p], p + ' is not the served file'); got[p] = text(b); }); });
  })).then(function () {
    ['app/forward-walk.js', 'app/normal-spin.js', 'app/spin-wire.js'].forEach(function (p) {   // classic scripts: run the checked text itself
      var s = document.createElement('script'); s.textContent = got[p]; document.head.appendChild(s);
    });
    need(window.GBForwardWalk && window.GBNormalSpin && window.GBSpinWire, 'the spin runtime did not load');
    var v3 = JSON.parse(got['app/v3/body.json']);
    need(v3.id === K.B.json.id && v3.walk && v3.walk.cal, 'app/v3/body.json is not the stock body');
    return Promise.all([import(KIT + 'app/optional-gyro-bench/runner.mjs'), import(KIT + 'app/growbot_runner.js')]).then(function (m) {
      // cal: what next.html calNow() gives a stock kit with nothing saved on the phone (v3/body.json walk.cal)
      return { noGyro: m[0], runner: m[1], spin: window.GBNormalSpin, wire: window.GBSpinWire, cal: v3.walk.cal, bodyId: v3.id };
    });
  });
  extras.catch(function () { extras = null; });
  return extras;
}

// ---------------------------------------------------------------- moves

var ESCAPE_NOTE = 'A hard turn GrowBot uses to get unstuck. On the robot it was tried starting from lying flat; here it starts standing.';
var MOVES = {
  mine: { label: 'Your walk', walk: true },
  forward: { label: 'Forward walk', walk: true, role: 'forward' },
  'forward-no-gyro': { label: 'Forward walk, phone with no gyro', walk: true, role: 'forward-no-gyro' },
  'spin-right': { label: 'Spin right', role: 'spin-right', dir: 'cw' },
  'spin-left': { label: 'Spin left', role: 'spin-left', dir: 'ccw' },
  backward: { label: 'Backward walk', walk: true, role: 'backward', legacy: true,
    note: 'This walk was made for an older body. It has never been tried on this robot, so yours may not move like this.' },
  'escape-right': { label: 'Escape spin right', role: 'escape-spin', legacy: true, ccw: false, note: ESCAPE_NOTE },
  'escape-left': { label: 'Escape spin left', role: 'escape-spin', legacy: true, ccw: true, note: ESCAPE_NOTE }
};

// ---------------------------------------------------------------- the older moves, as growbot.dev runs them
// Both run growbot_runner.js's Walker on the phone's raw readings (sim.mjs phoneOf), exactly as v3/next.html feeds it:
// backward walk = runGait for gait "official" (screen-backward), escape spin = runSpinPolicy (spin-v4-0911). Servo
// numbers are rounded as relay-transport.js pose() rounds them. Trims are 0 and no leg swap, as everywhere in the sim.

var D2R = Math.PI / 180;
function wrap(a) { a = a % (2 * Math.PI); if (a > Math.PI) a -= 2 * Math.PI; if (a < -Math.PI) a += 2 * Math.PI; return a; }   // next.html wrap()

function backwardDriver(X, p) {
  return function () {
    var w = new X.runner.Walker(p, Object.assign({}, X.cal)), rot = null;   // loadGait: new Walker(policy, calNow())
    return { phone: true, tick: function (g, a, ph) {
      var A = ph.accel, G = { x: ph.rate.g * D2R, y: ph.rate.b * D2R, z: ph.rate.a * D2R };   // runGait's gyro order
      if (rot === null) rot = w.usesAccel ? Math.atan2(A.y, A.z) : 0;   // imuRot, taken once after the stance settle
      if (w.usesAccel && rot) {
        var c = Math.cos(rot), s = Math.sin(rot);
        A = { x: A.x, y: A.y * c - A.z * s, z: A.y * s + A.z * c };
        G = { x: G.x, y: G.y * c - G.z * s, z: G.y * s + G.z * c };
      }
      var out = w.step(A, G, { fwd: 1, yaw: 0 });   // no tilt angles: runGait passes none
      return [Math.round(out.l), Math.round(out.r)];
    } };
  };
}

function escapeDriver(X, p, ccw) {
  return function () {
    var w = new X.runner.Walker(p, Object.assign({}, X.cal)), ref = null;
    w.cal.gain = 0.99;                                             // runSpinPolicy's default gain
    var sel = X.wire.select({ flag: '', swap: false, body: X.bodyId });
    X.wire.apply(w, sel, ccw);                                     // this spin's signs, mirror and leg swap (spin-wire.js)
    if (w.reset) w.reset();
    return { phone: true, tick: function (g, a, ph) {
      var o = ph.ori;
      if (!ref) {   // spinFlatReference(): level now, or (nothing saved on this phone) flat = beta 0, gamma 0
        var level = Math.cos(o.b * D2R) * Math.cos(o.g * D2R) > Math.cos(20 * D2R);
        ref = { a: o.a, b: level ? o.b : 0, g: level ? o.g : 0 };
      }
      var E = { roll: wrap((o.g - ref.g) * D2R), pitch: wrap((o.b - ref.b) * D2R), yaw: wrap((o.a - ref.a) * D2R) };
      var out = w.step(ph.accel, X.wire.gyro(sel, ph.rate, D2R), { fwd: 1, yaw: 0, mode: 1 }, E);
      return [Math.round(out.l), Math.round(out.r)];
    } };
  };
}

// Resolves to makeDriver() for a move.
function driverFor(key) {
  var w = K.B.json.wiring;
  if (key === 'mine') { var walk = mine.walk; return Promise.resolve(function () { return residualDriver(walk, w); }); }
  if (key === 'forward') return Promise.resolve(function () { return residualDriver(K.forward, w); });
  var mv = MOVES[key];
  return Promise.all([loadExtras(), policy(mv.role)]).then(function (r) {
    var X = r[0], p = r[1].json;
    if (key === 'backward') return backwardDriver(X, p);
    if (mv.legacy) return escapeDriver(X, p, mv.ccw);
    if (key === 'forward-no-gyro') {
      return function () {
        var P = new X.noGyro.Policy(p, forcedCal(w));
        return { tick: function (g, a) { return P.tickBody(g, a, [0, 0, 0]).servo; } };   // no gyro: the mask says so
      };
    }
    return function () {
      var P = new X.spin.Policy(p, { L_OFF: 0, R_OFF: 0 }, mv.dir);   // signs and gain: forward-walk.js calibration()
      return { tick: function (g, a) { return P.tickBody(g, a).servo; } };
    };
  });
}

// ---------------------------------------------------------------- watching

var BASE_ID = 1;   // base_body: the first body after the world (checked against the model in startWatch)

function watchKey() { return mode === 'build' ? 'mine' : $('move').value; }
function setPlay(running) { $('play').textContent = running ? 'Stop' : 'Start'; }
function toggleWatch() {
  if (watch && !watch.stopped) { watch.stopped = true; setPlay(false); }   // stays where it is; Start runs it again
  else startWatch();
}

function stopWatch() {
  if (!watch) return;
  if (view) view.setRobots([]);   // the view must never draw a freed MjData
  watch.eps.forEach(function (e) { e.free(); });
  watch = null;
}

var watchToken = 0;
var watchLater = false;
function startWatch() {
  if (scoring) { watchLater = true; return; }
  var key = watchKey(), floor = $('floor').value, token = ++watchToken;
  stopWatch();
  say('watchmsg', '', '');
  var ghost = key === 'mine';
  var ds = [driverFor(key)];
  if (ghost) ds.push(driverFor('forward'));
  $('legend').hidden = !ghost;
  return Promise.all(ds).then(function (mk) {
    if (token !== watchToken || scoring) return;   // a newer choice, or a score, came first
    stopWatch();
    var eps = mk.map(function (m) { return new Episode(K.sim, watchEp, m, null, floor); });
    BASE_ID = eps[0].base;
    var sd = eps[0].side;
    view.setRobots(eps.map(function (e, i) {   // stock beside yours: drawn 15 cm to the side, same floor and start
      return { m: e.m, d: e.d, ghost: i === 1, offset: i === 1 ? [sd[0] * 0.15, sd[1] * 0.15] : [0, 0] };
    }));
    view.az = Math.atan2(-sd[1], -sd[0]) - 0.6;   // camera from the side and a little behind: the walk goes left to right
    watch = { key: key, floor: floor, eps: eps, t0: performance.now(), ticks: 0, ghost: ghost, stopped: false };
    if (MOVES[key].note) say('watchmsg', MOVES[key].note, '');
    setPlay(true);
  }).catch(function (e) { say('watchmsg', 'Cannot show this move: ' + e.message, 'bad'); });
}

function frame(now) {
  requestAnimationFrame(frame);
  try {
    if (watch && !watch.stopped && !scoring) {
      var want = Math.floor((now - watch.t0) / 40);   // 25 ticks per second, real time
      while (watch.ticks < want && watch.ticks < 250) {
        watch.eps.forEach(function (e) { e.tick(); });
        watch.ticks++;
      }
      hud();
      if (watch.ticks >= 250) { watch.stopped = true; setPlay(false); }   // the 10 s run is over
    }
    if (view) view.draw(BASE_ID);
  } catch (e) {
    stopWatch();
    say('watchmsg', 'Cannot show this move: ' + e.message, 'bad');
  }
}

// Zero reads as zero: "backward" and "left" or "right" only once the rounded number is more than 0.
function cm(e) { var v = e.result().forward_cm, s = Math.abs(v).toFixed(1); return s + ' cm' + (v < 0 && s !== '0.0' ? ' backward' : ''); }
function turned(deg) { var n = Math.round(Math.abs(deg)); return 'Turned ' + n + ' degrees' + (n ? (deg > 0 ? ' left' : ' right') : ''); }
function hud() {
  var e = watch.eps[0], r = e.result(), mv = MOVES[watch.key], line;
  if (mv.walk) {
    line = (watch.ghost ? 'Yours ' + cm(e) + (e.fell ? ', fell' : '') + ' · Stock ' + cm(watch.eps[1]) + (watch.eps[1].fell ? ', fell' : '')
      : cm(e) + (e.fell ? ', fell over' : ''));
  } else {
    line = turned(r.yaw_deg) + (e.fell ? ', fell over' : '');
  }
  $('hud').textContent = r.seconds.toFixed(1) + ' s · ' + line;
}

// ---------------------------------------------------------------- your walk: knobs, load, save

function fmt(v, d) { return (Math.round(v * Math.pow(10, d)) / Math.pow(10, d)).toFixed(d); }

function showKnobs() {
  var s = mine.walk.contract.seed, st = K.stockSeed;
  $('tempo').value = s.hz / st.hz; $('stride').value = s.amplitude / st.amplitude; $('stance').value = s.height / st.height;
  labelKnobs(s);
}
// The knobs of a walk: its rhythm as multiples of the stock rhythm, push time included. A loaded walk starts here,
// so nudging one slider leaves its other numbers as they were.
function knobsOf(walk) {
  var s = walk.contract.seed, st = K.stockSeed;
  return { tempo: s.hz / st.hz, stride: s.amplitude / st.amplitude, stance: s.height / st.height, duty: s.duty / st.duty };
}
function labelKnobs(s) {
  var st = K.stockSeed;
  $('tempov').textContent = fmt(s.hz / st.hz, 2) + '× · ' + fmt(s.hz, 2) + ' steps per second';
  $('stridev').textContent = fmt(s.amplitude / st.amplitude, 2) + '× · ' + fmt(s.amplitude, 1) + ' degrees';
  $('stancev').textContent = fmt(s.height / st.height, 2) + '× · ' + fmt(s.height, 1) + ' degrees';
}

// The knobs as they stand on the sliders: a rhythm-only walk, exactly what gb.py tune writes for them.
var knobToken = 0;
function setKnobs(k, from) {
  knobs = k;
  var token = ++knobToken;
  return tunedWalk(K.B, K.stockSeed, k).then(function (walk) {
    if (token !== knobToken) return false;   // a newer knob move came first
    var probs = doorProblems(walk.contract.seed);
    if (probs.length) {
      labelKnobs(walk.contract.seed); say('knobmsg', probs.join(' '), 'bad');
      say('wlabel', 'Your walk stays as it was until the sliders are in range.', '');
      $('save').disabled = true; $('linkbox').hidden = true; $('nolink').hidden = true;
      paintSend();
      return false;
    }
    var bytes = new TextEncoder().encode(walkText(walk));
    return sha(bytes).then(function (h) {
      if (token !== knobToken) return false;
      setMine({ walk: walk, sha: h, bytes: bytes, from: from });
      say('knobmsg', '', '');
      return true;
    });
  });
}

function setMine(m) {
  mine = m;
  showKnobs();
  var c = mine.walk.contract.seed, link = seedLink(mine.walk), trained = !rhythmOnly(mine.walk);
  if (mine.from !== 'knobs') knobs = knobsOf(mine.walk);
  $('wlabel').textContent = mine.from === 'knobs'
    ? (isStock(knobs) ? 'Starting from the stock rhythm. Move a slider to change it.' : 'Your walk: the stock rhythm times your sliders.')
    : 'Loaded a walk for ' + K.B.json.name + (trained ? ', with a learned part.' : ', rhythm only.');
  $('trainednote').hidden = !trained;
  $('nolink').textContent = trained
    ? 'This walk has a learned part, so it has no link. Send the file to the robot\'s phone and pick it on the Try my walk page.'
    : 'This walk has no link (a link only carries a forward rhythm). Send the file to the robot\'s phone and pick it on the Try my walk page.';
  $('save').disabled = false;
  $('linkbox').hidden = !link;
  $('nolink').hidden = !!link;
  if (link) { $('link').href = link; $('link').textContent = link; $('link').hidden = true; qr(link); }   // shown only if Copy fails
  scoreStale();
  say('sendmsg', '', ''); paintSend();
  if (mode === 'build' && K.sim && view) startWatch();
  return c;
}
function isStock(k) { return k.tempo === 1 && k.stride === 1 && k.stance === 1 && k.duty === 1; }

// A knob move counts at once: a second knob moved inside the 250 ms builds on it, and a walk still being made from
// an older move is dropped before it can put the sliders back.
var knobTimer = 0;
function onKnob(e) {
  var k = Object.assign({}, knobs);
  k[e.target.id] = Number(e.target.value);   // only the moved knob changes
  knobs = k; knobToken++;
  var st = K.stockSeed;
  labelKnobs({ hz: st.hz * k.tempo, amplitude: st.amplitude * k.stride, height: st.height * k.stance });
  say('loadmsg', '', '');
  clearTimeout(knobTimer);
  knobTimer = setTimeout(function () { setKnobs(k, 'knobs'); }, 250);
}
// Letting go of a slider (its change event): the walk is made at once, without the 250 ms wait, and setMine starts
// the sim over on it, so there is no need to scroll back up to Start. Build part only (the sliders live there).
function onKnobDone(e) {
  var k = Object.assign({}, knobs);
  k[e.target.id] = Number(e.target.value);
  clearTimeout(knobTimer);
  setKnobs(k, 'knobs');
}

// A link's door-bound refusals say which number is wrong; anything else means the link was cut or changed.
function linkProblem(e) {
  var m = e.message.replace(/^seed link refused: /, '');
  return /^(tempo|stance|stride|duty)/.test(m) ? m.replace(/, got .*$/, '') : 'the link is damaged. Copy it again';
}

function loadText(t, bytes) {
  clearTimeout(knobTimer); knobToken++;
  t = t.trim();
  if (!t) return;
  if (bytes && bytes.length > 524288) return say('loadmsg', 'Not loaded: the file is bigger than 512 KB, the most the Try my walk page takes.', 'bad');
  if (/(^|[#&?])seed=/.test(t)) {
    var pay;
    try { pay = readSeedLink(t); } catch (e) { return say('loadmsg', 'Not loaded: ' + linkProblem(e) + '.', 'bad'); }
    if (K.B.sha256.indexOf(pay.body_sha) !== 0) return say('loadmsg', 'Not loaded: this link is for another body, and the web sim only has the stock body.', 'bad');
    return seedWalk(pay, K.B).then(function (walk) {
      var b = new TextEncoder().encode(walkText(walk));
      return sha(b).then(function (h) { setMine({ walk: walk, sha: h, bytes: b, from: 'link' }); say('loadmsg', 'Loaded the link onto the sliders.', ''); });
    });
  }
  var walk;
  try { walk = JSON.parse(t); } catch (e) { return say('loadmsg', 'Not loaded: this is not a walk file or a Try my walk link.', 'bad'); }
  var b = bytes || new TextEncoder().encode(t);
  if (b.length > 524288) return say('loadmsg', 'Not loaded: the walk is bigger than 512 KB, the most the Try my walk page takes.', 'bad');
  return sha(b).then(function (h) {
    var probs = checkWalk(walk, h, K.B);
    if (probs.length) return say('loadmsg', 'Not loaded: ' + probs.slice(0, 3).join('; ') + '.', 'bad');
    setMine({ walk: walk, sha: h, bytes: b, from: 'file' });
    say('loadmsg', '', '');
  });
}

function download() {
  var a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([mine.bytes], { type: 'application/json' }));
  a.download = 'my-walk.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
}

function qr(url) {
  var q = window.qrcode(0, 'M');
  q.addData(url); q.make();
  var n = q.getModuleCount(), d = '';
  for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (q.isDark(r, c)) d += 'M' + (c + 2) + ' ' + (r + 2) + 'h1v1h-1z';
  $('qr').innerHTML = '<svg viewBox="0 0 ' + (n + 4) + ' ' + (n + 4) + '" shape-rendering="crispEdges" role="img" aria-label="QR code of the link">' +
    '<rect width="100%" height="100%" fill="#fff"/><path d="' + d + '" fill="#000"/></svg>';
}

// ---------------------------------------------------------------- copy to the clipboard

// Resolves once the text is on the clipboard, rejects when the browser would not take it (the caller then shows the
// text to copy by hand). Without navigator.clipboard (an http page, an older browser) it tries the old copy command,
// still inside the click.
function copyText(t) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(t).catch(function () { return execCopy(t); });
  }
  return execCopy(t);
}
function execCopy(t) {
  var ta = document.createElement('textarea'), ok = false;
  ta.value = t; ta.readOnly = true;
  ta.style.cssText = 'position:fixed;top:0;left:-9999px;font-size:16px';
  document.body.appendChild(ta);
  try { ta.select(); ta.setSelectionRange(0, t.length); ok = document.execCommand('copy'); } catch (e) { ok = false; }
  ta.remove();
  return ok ? Promise.resolve() : Promise.reject(Error('copy refused'));
}

// Copy instructions for your AI helper: the button says Copied for a moment. If the browser will not copy, the
// text shows, selected, to copy by hand.
var copyAiTimer = 0, copyAiLabel = '';
function copyAi() {
  var b = $('copyai'), t = $('aitext');
  if (!copyAiLabel) copyAiLabel = b.textContent;
  copyText(t.value).then(function () {
    say('copyaimsg', '', '');
    b.textContent = 'Copied'; b.classList.add('done');
    clearTimeout(copyAiTimer);
    copyAiTimer = setTimeout(function () { b.textContent = copyAiLabel; b.classList.remove('done'); }, 1600);
  }, function () {
    t.hidden = false;
    try { t.focus(); t.select(); t.setSelectionRange(0, t.value.length); } catch (e) { /* the text is shown either way */ }
    say('copyaimsg', 'Could not copy. Select the text above and copy it.', 'bad');
  });
}

// ---------------------------------------------------------------- Send to GrowBot
// Only where the GrowBot app shares this page's storage: this origin serves the app (/v3/next.html) and its
// residual-v1 runtime (/residual-v1.js, the URL next.html and Try my walk load), for this page's body. Anywhere else
// (a localhost preview without the app, file://, another site) the button never shows; the file and link stay.
var APP_PAGE = '/v3/next.html', APP_RUNTIME = '/residual-v1.js?v=1129';
function findApp() {
  if (!store || !/^https?:$/.test(location.protocol)) return Promise.resolve(null);
  return fetch(APP_PAGE, { method: 'HEAD', cache: 'no-store' }).then(function (r) {
    if (!r.ok) return null;
    return window.GBResidualV1 || new Promise(function (ok) {
      var s = document.createElement('script'), t = setTimeout(function () { ok(null); }, 6000);   // next.html CW_LOAD_MS
      s.onload = function () { clearTimeout(t); ok(window.GBResidualV1 || null); };
      s.onerror = function () { clearTimeout(t); ok(null); };
      s.src = APP_RUNTIME; document.head.appendChild(s);
    });
  }).then(function (R) {
    var fit = R && typeof R.validate === 'function' && typeof R.storageKey === 'function' && R.KEY_PREFIX === 'gb_custom_policy_v1:' &&
      R.STOCK && R.STOCK.sha256 === K.B.sha256;
    return fit ? R : null;
  }, function () { return null; });
}
// The walk must pass the app's own validate (checked once per walk), and the knobs must not be past the door.
function canSend() {
  if (!app || !mine || $('save').disabled) return false;
  if (mine.appOk === undefined) { var r = app.validate(mine.bytes); mine.appOk = !!(r.ok && !r.body.custom); }
  return mine.appOk;
}
function paintSend() {
  $('sendbox').hidden = !app;
  if (!app) return;
  var s = appSaved(app, store);
  $('send').hidden = !canSend();
  $('unsend').hidden = !s.any;
  $('sendnow').textContent = s.text;
}
function sendWalk() {
  if (!canSend()) return;
  var r = sendToApp(app, store, mine.bytes);
  if (r.ok) say('sendmsg', 'Sent. Your GrowBot will use this walk the next time it walks forward.', '');
  else if (r.why === 'storage') say('sendmsg', 'This browser could not save the walk. Check that it allows site storage and is not in private browsing.', 'bad');
  else say('sendmsg', 'This walk could not be saved.', 'bad');
  paintSend();
}
function unsend() {
  if (!app) return;
  resetApp(app, store);
  say('sendmsg', 'Your GrowBot uses the stock walk again.', '');
  paintSend();
}

// ---------------------------------------------------------------- score

function scoreStale() {
  if ($('scoretable').hidden) return;
  $('scoretable').classList.add('stale');
  say('scoremsg', 'Your walk changed. Score again to see the new numbers.', '');
}

function runAsync(i, mk) {
  return new Promise(function (resolve, reject) {
    var e = new Episode(K.sim, i, mk);
    (function slice() {
      try {
        for (var k = 0; k < 50 && e.tick(); k++) { /* 2 s of sim per slice */ }
        if (!e.done) return setTimeout(slice, 0);
        var r = e.result(); e.free(); resolve(r);
      } catch (err) { if (e.m) e.free(); reject(err); }
    })();
  });
}

function score() {
  if (scoring) return;
  scoring = true;
  $('score').disabled = true;
  var mk = { mine: null, stock: null }, rows = [], walkAtStart = mine;
  Promise.all([driverFor('mine'), driverFor('forward')]).then(function (d) {
    mk.mine = d[0]; mk.stock = d[1];
    var i = 0;
    function next() {
      if (i >= SCORE_N) return done();
      say('scoremsg', 'Try ' + (i + 1) + ' of ' + SCORE_N, 'wait');
      var p = stockRows[i] ? Promise.resolve(stockRows[i]) : runAsync(i, mk.stock).then(function (r) { stockRows[i] = r; return r; });
      return p.then(function () { return runAsync(i, mk.mine); }).then(function (r) { rows.push(r); i++; table(rows, mine === walkAtStart); return next(); });
    }
    return next();
  }).catch(function (e) { say('scoremsg', 'Score stopped: ' + e.message, 'bad'); }).then(function () {
    scoring = false; $('score').disabled = false;
    if (watchLater || !watch || watch.key !== watchKey() || watch.floor !== $('floor').value) { watchLater = false; startWatch(); }
    else watch.t0 = performance.now() - watch.ticks * 40;
  });
  function done() {
    var c = clearDifference(rows, stockRows.slice(0, rows.length)), p = c.p, words = [];
    if (c.distance) words.push(p.median > 0 ? 'Your walk goes clearly farther than stock.' : 'Your walk goes clearly less far than stock.');
    if (c.falls) words.push(c.fallsA > c.fallsB ? 'It falls clearly more often than stock.' : 'It falls clearly less often than stock.');
    if (!words.length) words.push('No clear difference from stock.');
    words.push('Yours minus stock: ' + sign(p.mean) + ' cm per 10 s (95% sure it is between ' + sign(p.lo) + ' and ' + sign(p.hi) + ').');
    say('scoremsg', mine === walkAtStart ? words.join(' ') : 'Your walk changed while scoring. Score again.', '');
  }
}
function sign(v) { return (v >= 0 ? '+' : '') + v.toFixed(1); }

function table(rows, fresh) {
  var n = rows.length, s = summary(stockRows.slice(0, n)), y = summary(rows);
  function row(name, x) { return '<tr><th>' + name + '</th><td>' + x.mean.toFixed(1) + '</td><td>' + x.falls + ' of ' + x.n + '</td><td>' + x.drift.toFixed(1) + '</td></tr>'; }
  $('scorebody').innerHTML = row('Stock walk', s) + row('Your walk', y);
  $('scoretable').hidden = false;
  $('scoretable').classList.toggle('stale', !fresh);
}

// ---------------------------------------------------------------- page

function say(id, msg, kind) { var el = $(id); el.textContent = msg; el.className = 'say' + (kind ? ' ' + kind : ''); }

function setMode(m) {
  mode = m;
  document.body.classList.toggle('build', m === 'build');
  $('tabmotions').setAttribute('aria-pressed', String(m !== 'build'));
  $('tabbuild').setAttribute('aria-pressed', String(m === 'build'));
  try { history.replaceState(null, '', m === 'build' ? '#build' : location.pathname + location.search); } catch (e) { /* file or sandbox */ }
}
function pickMode(m) {
  if (m === mode) return;
  setMode(m);
  if (K.sim && view) startWatch();
}

function wire() {
  setMode(location.hash === '#build' ? 'build' : 'motions');
  $('tabmotions').addEventListener('click', function () { pickMode('motions'); });
  $('tabbuild').addEventListener('click', function () { pickMode('build'); });
  ['tempo', 'stride', 'stance'].forEach(function (k) { $(k).addEventListener('input', onKnob); $(k).addEventListener('change', onKnobDone); });
  $('reset').addEventListener('click', function () {
    clearTimeout(knobTimer);
    ['tempo', 'stride', 'stance'].forEach(function (k) { $(k).value = 1; });
    setKnobs({ tempo: 1, stride: 1, stance: 1, duty: 1 }, 'knobs');
  });
  $('move').addEventListener('change', startWatch);
  $('play').addEventListener('click', toggleWatch);
  $('floor').addEventListener('change', function () { $('floornote').hidden = $('floor').value !== 'carpet'; startWatch(); });
  $('score').addEventListener('click', score);
  $('file').addEventListener('change', function () {
    var f = $('file').files[0];
    if (!f) return;
    f.arrayBuffer().then(function (b) { loadText(text(b), new Uint8Array(b)); });
    $('file').value = '';
  });
  $('pastego').addEventListener('click', function () { loadText($('paste').value); });
  $('paste').addEventListener('keydown', function (e) {   // one line: Enter loads (Shift+Enter still makes a new line)
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); loadText($('paste').value); }
  });
  $('copyai').addEventListener('click', copyAi);
  $('save').addEventListener('click', download);
  $('send').addEventListener('click', sendWalk);
  $('unsend').addEventListener('click', unsend);
  window.addEventListener('storage', function () { if (app) paintSend(); });   // Try my walk or another tab changed it
  $('copy').addEventListener('click', function () {
    copyText($('link').href).then(function () { say('copymsg', 'Link copied.', ''); }, function () {
      $('link').hidden = false;   // the link text is hidden until it is needed
      say('copymsg', 'Could not copy. Press and hold the link instead.', 'bad');
    });
  });
}

wire();
boot();
