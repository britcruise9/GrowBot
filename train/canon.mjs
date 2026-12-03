// Canonical JSON bytes and the body hash. Twin of train/canon.py: both must give the same bytes.
// ES2018-safe (no ?. or ??, no dynamic import), so a browser page can import it as is.
//
// Rules (the same in both files):
// - objects: keys sorted by Unicode code point, recursively; arrays keep their order
// - separators "," and ":", no spaces, no newline at the end, UTF-8
// - strings: escape only quote, backslash and control characters below 0x20
//   (\b \f \n \r \t, the rest as \u00xx); everything else is written as is
// - numbers: String(number); -0 is 0; NaN and Infinity are refused;
//   a whole number must be within +-(2**53 - 1)
// - lone surrogates are refused
//
// body sha256 = sha256 of the canonical bytes of body.json (body.json names body.xml by its sha256,
// so the body hash covers the physics too).

var SHORT = { '"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
var LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function str(s) {
  if (LONE.test(s)) throw Error('lone surrogate in string');
  var out = '"';
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i), c = s.charCodeAt(i);
    if (Object.prototype.hasOwnProperty.call(SHORT, ch)) out += SHORT[ch];
    else if (c < 0x20) out += '\\u' + ('000' + c.toString(16)).slice(-4);
    else out += ch;
  }
  return out + '"';
}

function num(x) {
  if (!isFinite(x)) throw Error('NaN or Infinity');
  if (Number.isInteger(x) && Math.abs(x) > Number.MAX_SAFE_INTEGER) throw Error('whole number outside +-(2**53 - 1)');
  if (x === 0) return '0';
  return String(x);
}

function byCodePoint(a, b) {
  var i = 0, j = 0;
  while (i < a.length && j < b.length) {
    var ca = a.codePointAt(i), cb = b.codePointAt(j);
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return i < a.length ? 1 : (j < b.length ? -1 : 0);
}

function write(v) {
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'number') return num(v);
  if (typeof v === 'string') return str(v);
  if (Array.isArray(v)) return '[' + v.map(write).join(',') + ']';
  if (typeof v === 'object') {
    var keys = Object.keys(v).sort(byCodePoint), parts = [];
    for (var k = 0; k < keys.length; k++) parts.push(str(keys[k]) + ':' + write(v[keys[k]]));
    return '{' + parts.join(',') + '}';
  }
  throw Error('not a JSON value: ' + typeof v);
}

export function canonicalString(obj) { return write(obj); }

export function canonicalBytes(obj) { return new TextEncoder().encode(write(obj)); }

// subtle: a SubtleCrypto (window.crypto.subtle in a page; require('crypto').webcrypto.subtle in old Node).
export function sha256Hex(bytes, subtle) {
  var s = subtle || (typeof crypto !== 'undefined' && crypto.subtle);
  if (!s) return Promise.reject(Error('no SubtleCrypto: pass one'));
  return s.digest('SHA-256', bytes).then(function (d) {
    return Array.prototype.map.call(new Uint8Array(d), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  });
}

// Canonical hash of a parsed JSON value (body.sha256 for a parsed body.json).
export function canonicalSha256(obj, subtle) { return sha256Hex(canonicalBytes(obj), subtle); }
