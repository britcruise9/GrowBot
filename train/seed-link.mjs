// Reads a Try my walk link (mywalk.html#seed=..., see train/SEED-LINK.md) into the walk the page builds.
// Twin of gb.py qr (writing) and of the page's own reader (parseSeed in vercel-app/residual-v1.js): the same rules
// and the same walk. gb.py check proves on every run that gb.py's links read back into the walk gb.py tune writes.
// ES2018-safe (no ?. or ??, no dynamic import), next to canon.mjs.
//
//   var payload = readSeedLink(location.hash);        // throws an Error saying why a link is refused
//   seedWalk(payload, stock).then(function (walk) { ... });
//   // stock: { json: parsed body/stock/body.json, sha256: its body hash }. Any other body_sha is a custom body.

import { canonicalSha256 } from './canon.mjs';

var KEYS = ['body_sha', 'duty', 'stance', 'stride', 'tempo'];   // always all five
var NAME_MAX = 32;                                                // name: optional, only custom-body links carry it
var BODY_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;                      // a gb.py body new name: its id is the stock id + '-' + name
var CTRL = /[\u0000-\u001f\u007f]/;
var DOOR = { hz: [0.3, 3], reach: 80, duty: [0.3, 0.7] };
var MAX_TEXT = 2048;

function refuse(msg) { return Error('seed link refused: ' + msg); }

function isNum(v) { return typeof v === 'number' && isFinite(v); }

// text: a whole link or a location.hash. Returns the payload (body_sha in lowercase, name only when the link has one).
export function readSeedLink(text) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) throw refuse('no seed link');
  var m = /(?:^|[#&?])seed=([^&#]*)/.exec(text);
  if (!m) throw refuse('no seed link');
  var s;
  try { s = decodeURIComponent(m[1]); } catch (e) { throw refuse('damaged (bad % escape)'); }
  s = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+\/]*$/.test(s) || s.length % 4 === 1) throw refuse('not base64url');
  var bin = atob(s + '===='.slice(0, (4 - s.length % 4) % 4)), pct = '';
  for (var i = 0; i < bin.length; i++) pct += '%' + (bin.charCodeAt(i) < 16 ? '0' : '') + bin.charCodeAt(i).toString(16);
  var json, p;
  try { json = decodeURIComponent(pct); } catch (e) { throw refuse('not UTF-8'); }   // refuses bad UTF-8, like TextDecoder fatal
  if (json.charCodeAt(0) === 0xfeff) json = json.slice(1);
  try { p = JSON.parse(json); } catch (e) { throw refuse('not base64url of JSON'); }
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw refuse('not one JSON object');
  var keys = Object.keys(p), k;
  for (k = 0; k < keys.length; k++) if (KEYS.indexOf(keys[k]) < 0 && keys[k] !== 'name') throw refuse('unknown key ' + keys[k]);
  for (k = 0; k < KEYS.length; k++) if (!Object.prototype.hasOwnProperty.call(p, KEYS[k])) throw refuse('no ' + KEYS[k]);
  for (k = 1; k < KEYS.length; k++) if (!isNum(p[KEYS[k]])) throw refuse(KEYS[k] + ' must be a finite number');
  var h = typeof p.body_sha === 'string' ? p.body_sha.toLowerCase() : '';
  if (!/^([0-9a-f]{16}|[0-9a-f]{64})$/.test(h)) throw refuse('body_sha must be 16 or 64 hex digits');
  var has = Object.prototype.hasOwnProperty.call(p, 'name');
  if (has && !(typeof p.name === 'string' && p.name.length && p.name.length <= NAME_MAX && !CTRL.test(p.name))) {
    throw refuse('name must be 1 to ' + NAME_MAX + ' characters, no control characters');
  }
  if (!(p.tempo >= DOOR.hz[0] && p.tempo <= DOOR.hz[1])) throw refuse('tempo must be 0.3 to 3, got ' + p.tempo);
  if (!(p.stance > 0)) throw refuse('stance must be more than 0, got ' + p.stance);   // Brit 11-29: both positive, as the page
  if (!(p.stride > 0)) throw refuse('stride must be more than 0, got ' + p.stride);
  if (Math.abs(p.stance) + Math.abs(p.stride) > DOOR.reach) throw refuse('stance and stride combined (|stance| + |stride|) must be at most 80');
  if (!(p.duty >= DOOR.duty[0] && p.duty <= DOOR.duty[1])) throw refuse('duty must be 0.3 to 0.7, got ' + p.duty);
  var out = { body_sha: h, duty: p.duty, stance: p.stance, stride: p.stride, tempo: p.tempo };
  if (has) out.name = p.name;
  return out;
}

function zeros(n) { var a = []; for (var i = 0; i < n; i++) a.push(0); return a; }

// The walk the page builds: the one gb.py tune writes for this rhythm, with train {how: 'seed link'}.
// The stock body when its hash starts with body_sha (a name is then ignored); otherwise a custom body stamped with
// body_sha as the link has it, and the link's name. subtle: a SubtleCrypto (default crypto.subtle).
export function seedWalk(payload, stock, subtle) {
  var body;
  if (stock.sha256.indexOf(payload.body_sha) === 0) body = { id: stock.json.id, name: stock.json.name, sha256: stock.sha256 };
  else {
    body = {};
    if (payload.name !== undefined) {
      if (BODY_NAME.test(payload.name)) body.id = stock.json.id + '-' + payload.name;
      body.name = payload.name;
    }
    body.sha256 = payload.body_sha;
  }
  var seed = { mode: 'stroke', hz: payload.tempo, amplitude: payload.stride, height: payload.stance, duty: payload.duty, dir: 1 };
  return canonicalSha256({ seed: seed, body: body.sha256 }, subtle).then(function (tag) {
    return {
      id: 'my-walk-' + tag.slice(0, 8), task: 'walk_fwd', activation: 'tanh', final: 'clip[-1,1]',
      layers: [{ W: [zeros(30), zeros(30)], b: [0, 0] }],
      contract: { version: 'residual-v1', control_hz: 25, hist: 3, res_deg: 1, seed: seed },
      body: body, train: { how: 'seed link' }
    };
  });
}
