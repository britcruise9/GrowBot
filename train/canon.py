"""Canonical JSON bytes and the body hash. Twin of train/canon.mjs: both must give the same bytes.

Rules (the same in both files):
- objects: keys sorted by Unicode code point, recursively; arrays keep their order
- separators "," and ":", no spaces, no newline at the end, UTF-8
- strings: escape only quote, backslash and control characters below 0x20
  (\\b \\f \\n \\r \\t, the rest as \\u00xx); everything else is written as is
- numbers: written like JavaScript's String(number); -0 is 0; NaN and Infinity are refused;
  a whole number must be within +-(2**53 - 1)
- lone surrogates are refused

body sha256 = sha256 of the canonical bytes of body.json (body.json names body.xml by its sha256,
so the body hash covers the physics too).

Usage: python train/canon.py FILE.json [--bytes]   prints the sha256 (or writes the canonical bytes)
"""
import hashlib
import json
import math
import sys

MAX_SAFE = 2 ** 53 - 1
_SHORT = {'"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t'}


def _string(s):
    out = ['"']
    for ch in s:
        o = ord(ch)
        if 0xD800 <= o <= 0xDFFF:
            raise ValueError('lone surrogate in string')
        if ch in _SHORT:
            out.append(_SHORT[ch])
        elif o < 0x20:
            out.append('\\u%04x' % o)
        else:
            out.append(ch)
    out.append('"')
    return ''.join(out)


def _js_number(x):
    """String(x) for a finite JavaScript number (ECMAScript Number::toString, radix 10)."""
    if x == 0:
        return '0'
    if x < 0:
        return '-' + _js_number(-x)
    r = repr(float(x))  # shortest round-trip digits, like JavaScript
    mant, _, exp = r.partition('e')
    e = int(exp) if exp else 0
    ip, _, fp = mant.partition('.')
    digits = ip + fp
    n = len(ip) + e  # value = 0.digits * 10**n
    stripped = digits.lstrip('0')
    n -= len(digits) - len(stripped)
    digits = stripped.rstrip('0')
    k = len(digits)
    if k <= n <= 21:
        return digits + '0' * (n - k)
    if 0 < n <= 21:
        return digits[:n] + '.' + digits[n:]
    if -6 < n <= 0:
        return '0.' + '0' * (-n) + digits
    e = n - 1
    sign = '+' if e >= 0 else '-'
    if k == 1:
        return digits + 'e' + sign + str(abs(e))
    return digits[0] + '.' + digits[1:] + 'e' + sign + str(abs(e))


def _number(x):
    if isinstance(x, int):
        if abs(x) > MAX_SAFE:
            raise ValueError('whole number outside +-(2**53 - 1)')
        return str(x)
    if not math.isfinite(x):
        raise ValueError('NaN or Infinity')
    if x.is_integer() and abs(x) > MAX_SAFE:
        raise ValueError('whole number outside +-(2**53 - 1)')
    return _js_number(x)


def _key(s):
    return [ord(c) for c in s]


def _write(v, out):
    if v is None:
        out.append('null')
    elif v is True:
        out.append('true')
    elif v is False:
        out.append('false')
    elif isinstance(v, (int, float)):
        out.append(_number(v))
    elif isinstance(v, str):
        out.append(_string(v))
    elif isinstance(v, (list, tuple)):
        out.append('[')
        for i, item in enumerate(v):
            if i:
                out.append(',')
            _write(item, out)
        out.append(']')
    elif isinstance(v, dict):
        out.append('{')
        for i, k in enumerate(sorted(v, key=_key)):
            if not isinstance(k, str):
                raise ValueError('object keys must be strings')
            if i:
                out.append(',')
            out.append(_string(k))
            out.append(':')
            _write(v[k], out)
        out.append('}')
    else:
        raise ValueError('not a JSON value: %r' % type(v))


def canonical_string(obj):
    out = []
    _write(obj, out)
    return ''.join(out)


def canonical_bytes(obj):
    return canonical_string(obj).encode('utf-8')


def sha256_hex(obj):
    return hashlib.sha256(canonical_bytes(obj)).hexdigest()


def _refuse(name):
    raise ValueError('not JSON: ' + name)


def loads(text):
    """json.loads that refuses NaN and Infinity, like JSON.parse."""
    return json.loads(text, parse_constant=_refuse)


def load(path):
    with open(path, 'rb') as f:
        return loads(f.read().decode('utf-8'))


def file_sha256(path):
    """Canonical hash of a JSON file (body.sha256 for a body.json)."""
    return sha256_hex(load(path))


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    data = load(sys.argv[1])
    if '--bytes' in sys.argv[2:]:
        sys.stdout.buffer.write(canonical_bytes(data))
    else:
        print(sha256_hex(data))
