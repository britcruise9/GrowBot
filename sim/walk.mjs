// sim/walk.mjs: the walk files of the web sim. ES2018 (no ?. or ??), browser and Node.
//
//   tunedWalk(body, stockSeed, knobs)  the my-walk.json gb.py tune writes for the same knobs (train.how "web sim")
//   seedLink(walk)                     the Try my walk link gb.py qr prints for a rhythm-only walk (train/SEED-LINK.md)
//   checkWalk(walk, sha, B)            the rules of train/parity.mjs walk (shape, door bounds, body stamp), plus
//                                      the live Try my walk page's size limits and task rule
//
// sim/check.mjs proves in Node that tunedWalk equals gb.py tune's file, that seedLink reads back (through
// train/seed-link.mjs) into the same walk, and that checkWalk refuses what parity.mjs walk or the live page refuses.

import { canonicalBytes, canonicalSha256 } from '../train/canon.mjs';

export var TESTER_URL = 'https://growbot.dev/tester/mywalk.html';   // gb.py TESTER_URL
export var LIVE_FORWARD_SHA = '1ad9c42e06a064f1169b4a779c7d94e24ace4adbc64d73da68740dc1e27d5685';   // parity.mjs
var LIVE_FORWARD_ID = 'growbot-seed-first4-0930-walk_fwd';
var DOOR = { hz: [0.3, 3], reach: 80, duty: [0.3, 0.7], res: [1, 12] };   // gb.py DOOR, parity.mjs DOOR
var SEED_HEX = 16, SEED_LINK_HOW = 'seed link', IN = 30, OUT = 2;
// The live Try my walk page's limits (vercel-app/residual-v1.js LIMITS and its task rule). parity.mjs has no such
// limits; the page applies both, so it never accepts a walk the robot's page would refuse. Bytes: checked in app.mjs.
var LIVE_LIMITS = { layers: 4, width: 128, id: 100 };
var CTRL = /[\u0000-\u001f\u007f]/;

function isNum(v) { return typeof v === 'number' && isFinite(v); }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function zeros(n) { var a = []; for (var i = 0; i < n; i++) a.push(0); return a; }

function plusOne(d) {   // a string of decimal digits, plus one
  var a = d.split(''), i = a.length - 1;
  while (i >= 0 && a[i] === '9') { a[i] = '0'; i--; }
  if (i < 0) a.unshift('1'); else a[i] = String(Number(a[i]) + 1);
  return a.join('');
}

// Python's round(x, nd): the exact value of x rounded to nd decimals, ties to even, then the nearest double.
// toFixed(100) gives the exact decimal digits of x (every double from 1e-48 up has at most 100 of them after the point).
export function pyRound(x, nd) {
  if (!isNum(x)) return x;
  var neg = x < 0, s = Math.abs(x).toFixed(100), dot = s.indexOf('.');
  var keep = s.slice(0, dot) + s.slice(dot + 1, dot + 1 + nd), rest = s.slice(dot + 1 + nd);
  var up = rest[0] > '5' || (rest[0] === '5' && (/[1-9]/.test(rest.slice(1)) || Number(keep[keep.length - 1]) % 2 === 1));
  var digits = up ? plusOne(keep) : keep;
  while (digits.length <= nd) digits = '0' + digits;
  var v = Number(digits.slice(0, digits.length - nd) + '.' + digits.slice(digits.length - nd));
  return neg ? -v : v;
}

// gb.py scaled_seed: each knob multiplies the stock rhythm; 1 keeps the stock number as it is.
export function scaledSeed(stock, k) {
  function mul(v, m) { return m === 1 ? v : pyRound(v * m, 6); }
  return { mode: 'stroke', hz: mul(stock.hz, k.tempo), amplitude: mul(stock.amplitude, k.stride),
           height: mul(stock.height, k.stance), duty: mul(stock.duty, k.duty), dir: stock.dir };
}

// gb.py door_problems, in the page's words.
export function doorProblems(seed) {
  var out = [];
  if (!(seed.hz >= DOOR.hz[0] && seed.hz <= DOOR.hz[1])) out.push('Tempo must be 0.3 to 3 steps per second.');
  if (!(seed.height > 0)) out.push('Stance must be more than 0.');
  if (!(seed.amplitude > 0)) out.push('Stride must be more than 0.');
  if (Math.abs(seed.height) + Math.abs(seed.amplitude) > DOOR.reach) out.push('Stance and stride together must be 80 degrees or less.');
  if (!(seed.duty >= DOOR.duty[0] && seed.duty <= DOOR.duty[1])) out.push('Push time must be 0.3 to 0.7.');
  return out;
}

// gb.py rhythm_walk for these knobs. body = {json: parsed body.json, sha256: its body hash}. Resolves to the walk.
export function tunedWalk(body, stockSeed, k, subtle) {
  var seed = scaledSeed(stockSeed, k), w = body.json.wiring;
  return canonicalSha256({ seed: seed, body: body.sha256 }, subtle).then(function (tag) {
    return {
      id: 'my-walk-' + tag.slice(0, 8), task: 'walk_fwd', activation: 'tanh', final: 'clip[-1,1]',
      layers: [{ W: [zeros(IN), zeros(IN)], b: [0, 0] }],
      contract: { version: 'residual-v1', control_hz: w.control_hz, hist: w.hist, res_deg: 1, seed: seed },
      body: { id: body.json.id, name: body.json.name, sha256: body.sha256 },
      train: { how: 'web sim', tempo: k.tempo, stride: k.stride, stance: k.stance, duty: k.duty, from: 'seeds.json forward' }
    };
  });
}

// The file bytes, as gb.py json_bytes writes them (no spaces, one newline).
export function walkText(walk) { return JSON.stringify(walk) + '\n'; }

// gb.py rhythm_only: the last layer is all zeros, so only the rhythm moves the legs.
export function rhythmOnly(walk) {
  var last = walk.layers[walk.layers.length - 1], i, j;
  for (i = 0; i < last.W.length; i++) for (j = 0; j < last.W[i].length; j++) if (last.W[i][j] !== 0) return false;
  for (i = 0; i < last.b.length; i++) if (last.b[i] !== 0) return false;
  return true;
}

function base64url(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// gb.py seed_link for a stock-body walk: five keys, canonical JSON, base64url without padding. Null when the walk
// has a learned correction or is not a forward stroke rhythm on a full body stamp (gb.py qr refuses those too).
export function seedLink(walk) {
  var s = walk.contract.seed;
  if (!rhythmOnly(walk) || s.dir !== 1 || doorProblems(s).length) return null;
  var payload = { tempo: s.hz, stride: s.amplitude, stance: s.height, duty: s.duty, body_sha: walk.body.sha256.slice(0, SEED_HEX) };
  return TESTER_URL + '#seed=' + base64url(canonicalBytes(payload));
}

// ---------------------------------------------------------------- the rules of train/parity.mjs walk

function firstNonFinite(v, where) {
  if (typeof v === 'number') return isFinite(v) ? '' : where || '(top)';
  var r, i, k;
  if (Array.isArray(v)) { for (i = 0; i < v.length; i++) { r = firstNonFinite(v[i], where + '[' + i + ']'); if (r) return r; } }
  else if (isObj(v)) { k = Object.keys(v); for (i = 0; i < k.length; i++) { r = firstNonFinite(v[k[i]], where ? where + '.' + k[i] : k[i]); if (r) return r; } }
  return '';
}

function layerProblems(L) {
  if (!Array.isArray(L) || L.length < 1) return ['layers must be a list of at least one {W, b} layer'];
  if (L.length > LIVE_LIMITS.layers) return ['at most ' + LIVE_LIMITS.layers + ' layers'];
  var width = IN;
  for (var k = 0; k < L.length; k++) {
    var l = L[k];
    if (!isObj(l) || !Array.isArray(l.W) || !Array.isArray(l.b)) return ['layers[' + k + '] must be {W, b}'];
    if (l.W.length < 1 || l.W.length !== l.b.length) return ['layers[' + k + ']: W and b do not match'];
    if (l.W.length > LIVE_LIMITS.width) return ['layers[' + k + '] is wider than ' + LIVE_LIMITS.width];
    for (var i = 0; i < l.W.length; i++) {
      var row = l.W[i];
      if (!Array.isArray(row) || row.length !== width) return ['layers[' + k + '].W[' + i + '] must have ' + width + ' numbers'];
      for (var j = 0; j < row.length; j++) if (typeof row[j] !== 'number') return ['layers[' + k + '].W[' + i + '] must hold only numbers'];
    }
    for (i = 0; i < l.b.length; i++) if (typeof l.b[i] !== 'number') return ['layers[' + k + '].b must hold only numbers'];
    width = l.W.length;
  }
  return width === OUT ? [] : ['the last layer must have 2 outputs'];
}

function seedProblems(s) {
  if (!isObj(s)) return ['contract.seed is missing'];
  var out = [];
  if (s.mode !== 'stroke') out.push('contract.seed.mode must be "stroke"');
  if (!(isNum(s.hz) && s.hz >= DOOR.hz[0] && s.hz <= DOOR.hz[1])) out.push('tempo must be 0.3 to 3 steps per second');
  if (!isNum(s.amplitude) || !isNum(s.height)) out.push('stride and stance must be numbers');
  else {
    if (!(s.height > 0)) out.push('stance must be more than 0');
    if (!(s.amplitude > 0)) out.push('stride must be more than 0');
    if (Math.abs(s.height) + Math.abs(s.amplitude) > DOOR.reach) out.push('stance and stride together must be 80 degrees or less');
  }
  if (!(isNum(s.duty) && s.duty >= DOOR.duty[0] && s.duty <= DOOR.duty[1])) out.push('push time (duty) must be 0.3 to 0.7');
  if (s.dir !== 1 && s.dir !== -1) out.push('contract.seed.dir must be 1 or -1');
  return out;
}

// walk: the parsed file. sha: sha256 hex of its bytes. B = {json: body.json, sha256: body hash}. [] = accepted.
// The rules of parity.mjs walk, plus the live page's limits above.
export function checkWalk(p, sha, B) {
  if (!isObj(p)) return ['the file is not a JSON object'];
  var pinned = sha === LIVE_FORWARD_SHA, out = [], bad = firstNonFinite(p, '');
  if (bad) out.push('a number is not finite at ' + bad);
  if (typeof p.id !== 'string' || !p.id) out.push('id must be a non-empty string');
  else if (p.id.length > LIVE_LIMITS.id || CTRL.test(p.id)) out.push('id must be at most ' + LIVE_LIMITS.id + ' characters, with no control characters');
  else if (!pinned && p.id === LIVE_FORWARD_ID) out.push('id is the stock walk\'s id but the file is not the stock walk');
  if (p.task !== undefined && p.task !== 'walk_fwd') out.push('task must be "walk_fwd" (a forward walk)');
  if (p.activation !== 'tanh') out.push('activation must be "tanh"');
  if (p.final !== 'clip[-1,1]') out.push('final must be "clip[-1,1]"');
  layerProblems(p.layers).forEach(function (x) { out.push(x); });
  var c = p.contract;
  if (!isObj(c)) { out.push('contract is missing'); return out; }
  if (!pinned && c.version !== 'residual-v1') out.push('contract.version must be "residual-v1"');
  if (c.control_hz !== 25) out.push('contract.control_hz must be 25');
  if (c.hist !== 3) out.push('contract.hist must be 3');
  if (!(isNum(c.res_deg) && c.res_deg >= DOOR.res[0] && c.res_deg <= DOOR.res[1])) out.push('contract.res_deg must be a number from 1 to 12');
  seedProblems(c.seed).forEach(function (x) { out.push(x); });
  if (!pinned) {
    var b = p.body;
    if (!isObj(b)) out.push('the body stamp is missing');
    else {
      var link = isObj(p.train) && p.train.how === SEED_LINK_HOW && typeof b.sha256 === 'string' &&
        /^[0-9a-f]{16}$/.test(b.sha256) && B.sha256.indexOf(b.sha256) === 0;
      if (b.sha256 !== B.sha256 && !link) out.push('this walk was made for another body, and the web sim only has the stock body');
      if (b.id !== B.json.id) out.push('body.id is not the stock body\'s id');
      if (b.name !== B.json.name) out.push('body.name is not the stock body\'s name');
    }
  }
  return out;
}

// ---------------------------------------------------------------- Send to GrowBot (app storage)
// What tester/mywalk.html's "Use this walk in my GrowBot" (its save(), STATE.md) writes, so v3/next.html's MYWALK
// (_cwSaved, _cwEngine) runs the walk on its next forward walk. R is growbot.dev's own residual-v1 runtime
// (window.GBResidualV1 from /residual-v1.js): its validate, storageKey and KEY_PREFIX are used as they are, never
// copied. store is localStorage (or anything with getItem, setItem, removeItem, key and length).
// The web sim has only the stock body, so a send writes the stock key and removes the custom-body marker, as save()
// does for a stock walk; a custom-body walk is refused here (Try my walk asks "Only enable if this phone is mounted
// on ..." first). The value is the walk file's text, exactly what Download gives.
export var APP_MARKER = 'gb_custom_body_v1';   // mywalk.html MARKER, next.html CW_BODY
export function appWalkKeys(R, store) {
  var out = [], i, k;
  try { for (i = 0; i < store.length; i++) { k = store.key(i); if (k && k.indexOf(R.KEY_PREFIX) === 0 && /:walk_fwd$/.test(k)) out.push(k); } } catch (e) { /* no storage */ }
  return out;
}
// {ok, key, text} or {ok: false, why: 'refused' | 'storage'}. bytes: the walk file (Uint8Array).
export function sendToApp(R, store, bytes) {
  var text = new TextDecoder('utf-8').decode(bytes);   // mywalk.html decode(): UTF-8, a leading BOM dropped
  var first = R.validate(bytes), again = R.validate(text), key, old, i, wrote = false;
  if (!first.ok || !again.ok || again.body.sha !== first.body.sha || again.body.custom) return { ok: false, why: 'refused' };
  key = R.storageKey(again.body); old = appWalkKeys(R, store);
  try {
    store.setItem(key, text); wrote = true;
    store.removeItem(APP_MARKER);
    for (i = 0; i < old.length; i++) if (old[i] !== key) store.removeItem(old[i]);
  } catch (e) {
    if (wrote && old.indexOf(key) < 0) { try { store.removeItem(key); } catch (x) { /* nothing more to undo */ } }
    return { ok: false, why: 'storage' };
  }
  return { ok: true, key: key, text: text };
}
// mywalk.html reset(): every saved walk and the marker go, so the app walks the stock walk again.
export function resetApp(R, store) {
  var keys = appWalkKeys(R, store), i;
  try { for (i = 0; i < keys.length; i++) store.removeItem(keys[i]); store.removeItem(APP_MARKER); } catch (e) { /* no storage */ }
}
// mywalk.html savedNow(): what the app will run, by v3/next.html _cwSaved's own rules, in Try my walk's words.
export function appSaved(R, store) {
  var keys = appWalkKeys(R, store), raw = null, m = null, sha = R.STOCK.sha256, text = null, r;
  try { raw = store.getItem(APP_MARKER); } catch (e) { raw = null; }
  var stock = { any: keys.length > 0 || raw !== null, text: 'Your GrowBot uses the stock walk.' };
  var bad = { any: true, text: 'The saved walk could not be read, so your GrowBot uses the stock walk.' };
  if (raw !== null) {
    try { m = JSON.parse(raw); } catch (e) { m = null; }
    if (!m || typeof m !== 'object' || typeof m.sha !== 'string' || !/^(?:[0-9a-f]{16}|[0-9a-f]{64})$/.test(m.sha)) return bad;
    if (R.STOCK.sha256.indexOf(m.sha) === 0) m = null; else sha = m.sha;
  }
  try { text = store.getItem(R.storageKey(sha)); } catch (e) { text = null; }
  if (text === null) return m ? bad : stock;
  r = R.validate(text);
  if (!r.ok || r.body.sha !== sha) return bad;
  return { any: true, text: 'Your GrowBot uses ' + r.walk.id + '. ' + R.label(r.body) + '. Saved on this phone only.', id: r.walk.id };
}
