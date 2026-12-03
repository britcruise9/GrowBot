"""Replay body/stock/golden.json (ticks recorded from the live forward-walk.js) through train/env.py.

For each golden run, the env's own frame and servo functions (LiveWalk) must give the recorded servo
integers exactly at the run's trims, and the recorded inputs and outputs within TOL_IN and TOL_OUT; at zero
trims the same inputs and outputs (exactly) with the servo moved by exactly the trims. The half-up and clamp
cases must send exactly what the phone sent.
Exit 0 = PASS.   python train/tools/golden_replay.py [--body body/stock]
"""
import argparse
import copy
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import numpy as np  # noqa: E402
import env as E  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(HERE))
# golden.json was recorded with Node on an Apple arm64 chip; numpy (and Node on other chips) may differ in the last
# bits of sin, cos and tanh. The same tolerance as parity.mjs GOLDEN_TOL. Servo integers must match exactly.
# Evidence (11-29): numpy here 1.1e-16 inputs, 8.3e-17 outputs; numpy on x86 CI within 1e-12.
TOL_IN, TOL_OUT = 1e-12, 1e-12


def far(a, b):
    """Largest absolute difference; a shape difference or a NaN counts as infinity (max() would skip a NaN)."""
    a, b = np.asarray(a, dtype=float), np.asarray(b, dtype=float)
    if a.shape != b.shape:
        return float('inf')
    d = np.abs(a - b)
    return float('inf') if not np.all(np.isfinite(d)) else float(np.max(d, initial=0.0))


def zero_net(p, bias):
    q = copy.deepcopy(p)
    q['layers'] = [{'W': [[0.0] * 30, [0.0] * 30], 'b': bias}]
    return q


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--body', default=E.STOCK)
    a = ap.parse_args()
    body = E.load_body(a.body)
    gold = json.load(open(os.path.join(a.body, 'golden.json')))
    live = json.load(open(os.path.join(ROOT, gold['source']['policy']['file'])))
    w, ok, lines = body['wiring'], True, []
    if gold['body_sha256'] != body['sha256']:
        lines.append('golden.json was made for body %s, this body is %s' % (gold['body_sha256'][:8], body['sha256'][:8]))
        ok = False
    for run in gold['runs']:
        at = E.LiveWalk(live, run['trims'], w)
        z = E.LiveWalk(live, [0, 0], w)
        din = dout = dzero = 0.0
        bad = badz = 0
        for t in run['ticks']:
            r, rz = at.tick(t['gyro'], t['acc']), z.tick(t['gyro'], t['acc'])
            din = max(din, far(r['obs'], t['obs']))
            dout = max(dout, far(r['out'], t['out']))
            dzero = max(dzero, far(r['obs'], rz['obs']), far(r['out'], rz['out']))
            bad += r['servo'] != t['lr']
            badz += [rz['servo'][0] + run['trims'][0], rz['servo'][1] + run['trims'][1]] != t['lr']
        good = din <= TOL_IN and dout <= TOL_OUT and bad == 0 and dzero == 0 and badz == 0
        ok &= good
        lines.append('run %s trims %s: %d ticks, inputs max diff %.1e (allowed %.0e), outputs max diff %.1e (allowed %.0e), '
                     'servo mismatches %d; zero trims: inputs/outputs change %.1e, servo shift mismatches %d  %s'
                     % (run['name'], run['trims'], len(run['ticks']), din, TOL_IN, dout, TOL_OUT, bad, dzero, badz,
                        'PASS' if good else 'FAIL'))
    for c in gold['half_up']:
        lw = E.LiveWalk(zero_net(live, c['layers'][0]['b']), c['trims'], w)
        s = lw.tick([0.0, 0.0, 0.0], [0.0, 0.0, 9.81])['servo']
        good = s == c['lr']
        ok &= good
        lines.append('half up trims %s: sends %s, phone sent %s  %s' % (c['trims'], s, c['lr'], 'PASS' if good else 'FAIL'))
    c = gold['clamp']
    lw = E.LiveWalk(zero_net(live, c['layers'][0]['b']), c['trims'], w)
    bad = sum(lw.tick([0.0, 0.0, 0.0], [0.0, 0.0, 9.81])['servo'] != t['lr'] for t in c['ticks'])
    ok &= bad == 0
    lines.append('clamp trims %s: %d ticks, mismatches %d  %s' % (c['trims'], len(c['ticks']), bad, 'PASS' if bad == 0 else 'FAIL'))
    print('\n'.join(lines))
    print('GOLDEN', 'PASS' if ok else 'FAIL')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
