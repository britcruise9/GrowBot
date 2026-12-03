"""Gate: train/canon.py and train/canon.mjs give identical canonical bytes.

Checks body/stock/body.json, 20 random nested objects and a sweep of 20000 random numbers,
and that body.json holds only whole numbers and short decimals.
Usage: python train/tools/canon_test.py [--node "node"]   (exit 0 = PASS)
"""
import json
import math
import os
import random
import re
import shlex
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(ROOT, 'train'))
import canon  # noqa: E402

BODY = os.path.join(ROOT, 'body', 'stock', 'body.json')
CHARS = ['a', 'Z', '0', ' ', '"', '\\', '/', '\n', '\t', '\b', '\f', '\r', '\x00', '\x1f', '\x7f',
         'é', ' ', ' ', '￿', '\U0001f600', '\U00010000', '中', '_', '-', 'k']


def rnd_str(r):
    return ''.join(r.choice(CHARS) for _ in range(r.randint(0, 6)))


def rnd_num(r):
    kind = r.randint(0, 7)
    if kind == 0:
        return r.randint(-2 ** 53 + 1, 2 ** 53 - 1)
    if kind == 1:
        return r.randint(-1000, 1000)
    if kind == 2:
        return float(r.randint(-10 ** 6, 10 ** 6))  # whole floats: "3.0" in Python, 3 in JS
    if kind == 3:
        return r.choice([0.0, -0.0, 0.5, 0.1, 1e-7, 1.5e-7, 1e-6, 123e-20, 1e21 / 1e6, 0.000001, 1e15 + 0.5])
    if kind == 4:
        return round(r.uniform(-200, 200), r.randint(0, 6))
    x = r.uniform(1, 10) * 10 ** r.uniform(-12, 15)
    return -x if r.random() < 0.5 else x


def rnd_value(r, depth):
    t = r.randint(0, 9 if depth < 4 else 5)
    if t == 0:
        return None
    if t == 1:
        return r.random() < 0.5
    if t in (2, 3):
        return rnd_num(r)
    if t in (4, 5):
        return rnd_str(r)
    if t in (6, 7):
        return [rnd_value(r, depth + 1) for _ in range(r.randint(0, 5))]
    return {rnd_str(r): rnd_value(r, depth + 1) for _ in range(r.randint(0, 6))}


def body_numbers_short(path):
    """Every number written in body.json is a whole number or a decimal with at most 4 places."""
    text = open(path, encoding='utf-8').read()
    bad = []
    stripped = re.sub(r'"(?:[^"\\]|\\.)*"', '""', text)
    for tok in re.findall(r'-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?', stripped):
        if 'e' in tok.lower() or ('.' in tok and len(tok.split('.')[1]) > 4):
            bad.append(tok)
    return bad


def main():
    node = 'node'
    if '--node' in sys.argv:
        node = sys.argv[sys.argv.index('--node') + 1]
    r = random.Random(1129)
    objs = [rnd_value(r, 0) for _ in range(5)] + [{rnd_str(r): rnd_value(r, 1) for _ in range(8)} for _ in range(15)]
    sweep = [rnd_num(r) for _ in range(20000)]
    with tempfile.TemporaryDirectory() as d:
        files = []
        for i, o in enumerate(objs + [sweep]):
            p = os.path.join(d, 'obj%02d.json' % i)
            with open(p, 'w', encoding='ascii') as f:
                json.dump(o, f, ensure_ascii=True)
            files.append(p)
        files.append(BODY)
        out = subprocess.run(shlex.split(node) + [os.path.join(HERE, 'canon_cli.mjs')] + files,
                             capture_output=True, text=True, check=True).stdout.splitlines()
        js = {}
        for line in out:
            row = json.loads(line)
            js[row['file']] = row
        fails = 0
        for p in files:
            py = canon.canonical_bytes(canon.load(p))
            if py.hex() != js[p]['hex']:
                fails += 1
                print('DIFFERENT:', os.path.basename(p))
        body_py = canon.file_sha256(BODY)
    bad = body_numbers_short(BODY)
    print(f'objects compared: {len(objs)} random + 1 sweep of {len(sweep)} numbers + body.json; different: {fails}')
    print(f'body.json numbers that are not short: {bad or "none"}')
    print(f'body sha256 python {body_py}')
    print(f'body sha256 node   {js[BODY]["sha256"]}')
    ok = fails == 0 and not bad and body_py == js[BODY]['sha256']
    print('PASS' if ok else 'FAIL')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
