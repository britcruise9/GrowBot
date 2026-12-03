"""sim/make_episodes.py: the bench-floor episodes of gb.py eval, written down for the web sim.

gb.py eval runs every walk on the same episodes: train/env.py draws each one (body masses and positions, floor
friction, servo strength and speed, delays, start heading, lost packets) from its seed. The web sim cannot run
numpy's random draws, so this file runs env.py itself and writes down what it drew, per seed, in sim/episodes.json.
The page builds each episode from those numbers, so it walks the very episodes gb.py eval walks.

  python sim/make_episodes.py                 writes sim/episodes.json (the 50 seeds gb.py eval uses by default)
  python sim/make_episodes.py --check         fails if sim/episodes.json differs from what env.py draws now
  python sim/make_episodes.py --reference OUT.json [--nudge 1e-14] WALK.json [WALK.json ...]
        per-episode results of gb.py's own episodes() for each walk (the numbers gb.py eval averages), and the
        compiled model of the first 3 episodes, for node sim/check.mjs. 'stock-rhythm' as a WALK means the stock
        rhythm with no file. --nudge runs the same with every friction times (1 + NUDGE): chaos alone.

Only the bench floor ('bench' profile at 25 Hz, as gb.py eval). The rough floor is not in the web sim.
Run with the kit's venv (mujoco 4.0.1, the version the page vendors).
"""
import argparse
import copy
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
KIT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(KIT, 'train'))
import env as E  # noqa: E402
import gb  # noqa: E402

OUT = os.path.join(HERE, 'episodes.json')
N = 50          # gb.py eval --episodes default
TICKS = 250     # 10 s at 25 Hz


class _Rec:
    """Forwards to the real mujoco module; remembers every MjSpec env.py builds, so the values it set are read back."""
    def __init__(self, real):
        self._real, self.specs = real, []
        rec = self

        class Spec:
            @staticmethod
            def from_string(xml):
                s = real.MjSpec.from_string(xml)
                rec.specs.append(s)
                return s
        self.MjSpec = Spec

    def __getattr__(self, n):
        return getattr(self._real, n)


class _RngRec:
    """Forwards to a numpy Generator; keeps every random() value (in step(), random() is only the lost-packet draw)."""
    def __init__(self, g):
        self._g, self.u = g, []

    def random(self, *a, **k):
        v = self._g.random(*a, **k)
        self.u.append(float(v))
        return v

    def __getattr__(self, n):
        return getattr(self._g, n)


class RecEnv(E.GrowBotEnv):
    """GrowBotEnv that writes down what reset() drew. Physics and draws are untouched."""
    def reset(self, seed=None, options=None):
        self._q0 = None
        out = super().reset(seed=seed, options=options)
        self.rng_after_reset = copy.deepcopy(self.rng)
        self.rng = _RngRec(self.rng)
        return out

    def _apply(self, q):
        if self._q0 is None:   # reset() calls _apply once, right after setting the start pose, before settling
            self._q0 = [float(v) for v in self.d.qpos]
        super()._apply(q)


def drops(env):
    """The ticks whose command is lost: step() draws random() for the packet, then 3 + 3 sensor noises."""
    g, p = copy.deepcopy(env.rng_after_reset), env._noise('drop_prob')
    out = []
    for k in range(TICKS):
        if g.random() < p:
            out.append(k)
        g.normal(0, env._noise('gyro_noise'), 3)
        g.normal(0, env._noise('acc_noise'), 3)
    return out


def record(env, rec, seed):
    env.reset(seed=seed)
    prof = env.prof
    if prof['foot_half_mm'] or prof['rolling'] or prof['surface'] != 'original' or prof['rates']:
        raise SystemExit('make_episodes.py writes the bench floor only')
    spec, m = rec.specs[-1], env.m
    geom = lambda n: spec.geom(n)  # noqa: E731
    mu, tor = float(m.geom_friction[0, 0]), float(m.geom_friction[0, 1])
    if not ((m.geom_friction[:, 0] == mu).all() and (m.geom_friction[:, 1] == tor).all()):
        raise SystemExit('friction is not the same on every geom')
    acts = []
    for name in env.leg_act:
        a = m.actuator(name)
        acts.append([float(a.gainprm[0]), float(a.biasprm[1]), float(a.biasprm[2]), float(a.forcerange[0]), float(a.forcerange[1])])
    return {
        'seed': int(seed),
        'geoms': {n: [float(geom(n).pos[0]), float(geom(n).mass)] for n in (E.BATTERY, E.PHONE)},
        'friction': [mu, tor],
        'actuators': acts,
        'slew': float(env.slew), 'trim_err': [float(v) for v in env.trim_err],
        'act_delay': int(env.act_delay), 'obs_delay': int(env.obs_delay),
        'imu_R': [float(v) for v in env.imu_R.reshape(-1)],
        'qpos0': env._q0, 'drops': drops(env),
        'start': [float(v) for v in env.start_pos],
    }


def make(n):
    body = E.load_body(E.STOCK)
    rec = _Rec(E.mujoco)
    E.mujoco = rec
    try:
        cfg = {'rhythm': body['seeds']['forward'], 'res_deg': 1, 'actual_hz': 25}
        env = RecEnv('walk_fwd', body=body, profile='bench', dr=True, seed=0, config=cfg)
        eps = [record(env, rec, s) for s in gb.bench_seeds(n)]
        # drops() replays step()'s draw order; prove it on real runs: the lost packets step() drew are the ones written.
        p = env._noise('drop_prob')
        for ep in eps[:8]:
            E.run_episode(env, None, seed=ep['seed'])
            got = [k for k, u in enumerate(env.rng.u) if u < p]
            if got != [k for k in ep['drops'] if k < len(env.rng.u)] or len(env.rng.u) < 1:
                raise SystemExit('lost-packet draws differ from step() on seed %d' % ep['seed'])
    finally:
        E.mujoco = rec._real
    return {
        'format': 'growbot-sim-episodes/1',
        'what': 'the bench-floor episodes of gb.py eval (bench profile, 25 Hz, 10 s), drawn by train/env.py',
        'made_by': 'python sim/make_episodes.py',
        'mujoco': E.mujoco.__version__,
        'body_sha256': body['sha256'], 'xml_sha256': body['wiring']['sim_xml']['sha256'],
        'seeds': 'gb.py bench_seeds(n)',
        'kv': E.KV, 'start_settle_s': 1.5, 'seconds': E.EP_SECONDS, 'hz': 25,
        'noise': {'gyro': E.BENCH['gyro_noise'], 'acc': E.BENCH['acc_noise']},
        'episodes': eps,
    }


def dump(obj):
    return (json.dumps(obj, separators=(',', ':')) + '\n').encode('utf-8')


MODEL_FIELDS = ['body_mass', 'body_ipos', 'body_iquat', 'body_inertia', 'body_pos', 'geom_size', 'geom_pos', 'geom_quat',
                'geom_friction', 'actuator_gainprm', 'actuator_biasprm', 'actuator_forcerange', 'dof_damping',
                'sensor_type', 'sensor_objid', 'sensor_adr']


class _PopLog(list):
    """env.py's command queue; remembers every command step() pops (the one the servo takes this tick)."""
    def __init__(self, items, log):
        super().__init__(items)
        self.log = log

    def pop(self, *a):
        v = super().pop(*a)
        self.log.append([int(x) for x in v])
        return v


class RefEnv(E.GrowBotEnv):
    """GrowBotEnv that logs each episode's popped commands (RefEnv.logs), and with NUDGE != 0 multiplies every
    friction by (1 + NUDGE): how far chaos alone moves an episode. Physics and draws are otherwise untouched."""
    NUDGE = 0.0
    logs = []

    def _build(self):
        super()._build()
        if self.NUDGE:
            self.m.geom_friction[:, 0] *= (1 + self.NUDGE)

    def reset(self, seed=None, options=None):
        out = super().reset(seed=seed, options=options)
        log = []
        RefEnv.logs.append(log)
        self.cmd_q = _PopLog(self.cmd_q, log)
        return out


def reference(out, walks, n, nudge=0.0):
    body = E.load_body(E.STOCK)
    res = {'format': 'growbot-sim-reference/1', 'mujoco': E.mujoco.__version__, 'n': n, 'nudge': nudge, 'walks': {}, 'models': []}
    env = E.GrowBotEnv('walk_fwd', body=body, profile='bench', dr=True, seed=0,
                       config={'rhythm': body['seeds']['forward'], 'res_deg': 1, 'actual_hz': 25})
    for s in gb.bench_seeds(3):   # the compiled model of the first 3 episodes, for sim/check.mjs to compare
        env.reset(seed=s)
        res['models'].append({f: [float(v) for v in getattr(env.m, f).reshape(-1)] for f in MODEL_FIELDS})
    real = E.GrowBotEnv
    RefEnv.NUDGE = nudge
    E.GrowBotEnv = RefEnv   # gb.episodes builds E.GrowBotEnv
    try:
        _walks(res, body, walks, n)
    finally:
        E.GrowBotEnv = real
    with open(out, 'w') as f:
        json.dump(res, f)


def _walks(res, body, walks, n):
    for w in walks:
        RefEnv.logs = []
        if w == 'stock-rhythm':
            rows = gb.episodes(body, None, n, 'bench', rhythm=body['seeds']['forward'])
        else:
            walk, _ = gb.read_walk(w)
            rows = gb.episodes(body, walk, n, 'bench')
        logs = RefEnv.logs[1:] if len(RefEnv.logs) == n + 1 else RefEnv.logs   # GrowBotEnv() itself does not reset
        if len(logs) != n:
            raise SystemExit('expected %d command logs, got %d' % (n, len(logs)))
        for r, lg in zip(rows, logs):
            r['cmds'] = lg
        res['walks'][w] = {'summary': gb.summary(rows), 'episodes': rows}
        s = res['walks'][w]['summary']
        print('%s: %.2f cm per 10 s (median %.2f), %d/%d falls, drift %.2f cm' % (w, s['mean'], s['median'], s['falls'], s['n'], s['drift']))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--n', type=int, default=N)
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--reference', metavar='OUT')
    ap.add_argument('--nudge', type=float, default=0.0, help='with --reference: friction times (1 + NUDGE), to measure chaos')
    ap.add_argument('walks', nargs='*')
    a = ap.parse_args()
    if a.reference:
        reference(a.reference, a.walks or ['stock-rhythm'], a.n, a.nudge)
        return 0
    new = dump(make(a.n))
    if a.check:
        with open(OUT, 'rb') as f:
            same = f.read() == new
        print(('PASS' if same else 'FAIL') + ' sim/episodes.json is what env.py draws now (%d episodes)' % a.n)
        return 0 if same else 1
    with open(OUT, 'wb') as f:
        f.write(new)
    print('wrote %s (%d episodes, %d bytes)' % (os.path.relpath(OUT, KIT), a.n, len(new)))
    return 0


if __name__ == '__main__':
    sys.exit(main())
