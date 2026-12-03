"""gb.py: one command for the GrowBot walk kit. Run it from the repo root, inside the kit's venv.

  python train/gb.py check                  every line must say PASS before anything else
  python train/gb.py tune --tempo 0.8 --stride 0.8 --stance 1.0 [--duty 1.0]
                                            a new rhythm, no training: writes my-walk.json (a different old one
                                            moves to my-walk-prev.json), shows it beside stock
  python train/gb.py qr [my-walk.json]      the Try my walk link and QR code for a rhythm-only walk
  python train/gb.py seed [--target-pct 120 | --target-cm 20 | --beat-old] [--tempo 1.1,1.2 --stride 1,1.2 ...]
                                            rhythm search in sim: every combination of the lists, then the best 3
                                            again with 30 episodes; prints the tune line for the best
  python train/gb.py train [--steps 2000000] [--rhythm my-walk.json]
                                            learns a correction on top of a rhythm, writes my-walk-trained.json,
                                            then proves the robot's runtime replays it exactly
  python train/gb.py eval [my-walk-trained.json my-walk.json ...] [--body body/NAME]
                                            walks beside stock in sim: distance per 10 s, falls, drift
  python train/gb.py body new NAME [--phone-g 260] [--battery-g 85] [--leg-mm 84]
                                            copy body/stock to body/NAME for a changed body; the flags edit
                                            body.xml, stamp it and show the stock walk on it beside your old robot.
                                            Each flag is the new value, not a change: --phone-g the phone alone
                                            (stock 199), --battery-g the 4 cells alone without the 12 g holder (stock
                                            about 85), --leg-mm the total leg, pivot to foot (stock 74)
  python train/gb.py body stamp NAME        after editing body/NAME/body.xml by hand: record its new sha256 (and
                                            show the same table)

Every sim table runs two floors: the bench floor (smooth, the one check uses) and the rough floor (the training
floors). Tune multipliers apply to the stock rhythm in seeds.json: tempo = steps per second (hz), stride = how far
the legs swing (amplitude), stance = how far the legs lean (height), duty = push time.
Node 18 or newer must be on PATH, or set GB_NODE to the node command (for example GB_NODE="node --no-sparkplug").
"""
import argparse
import base64
import hashlib
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import canon  # noqa: E402

try:
    import numpy as np
    import mujoco
    import env as E
except ImportError as e:  # pragma: no cover
    sys.exit('gb.py needs the kit venv (%s). See AGENTS.md step 1.' % e)

BODY_DIR = os.path.join(ROOT, 'body')
STOCK_DIR = os.path.join(BODY_DIR, 'stock')
PARITY = os.path.join(HERE, 'parity.mjs')
CANON_CLI = os.path.join(HERE, 'tools', 'canon_cli.mjs')
SEED_CLI = os.path.join(HERE, 'tools', 'seed_link_cli.mjs')
GOLDEN_PY = os.path.join(HERE, 'tools', 'golden_replay.py')
MAKE_GOLDEN = os.path.join(HERE, 'tools', 'make_golden.mjs')
RUNTIME = os.path.join(HERE, 'policy-residual.mjs')
LIVE_FORWARD = os.path.join(ROOT, 'policies', 'forward.json')
LIVE_FORWARD_SHA = '1ad9c42e06a064f1169b4a779c7d94e24ace4adbc64d73da68740dc1e27d5685'
DEFAULT_OUT = os.path.join(ROOT, 'my-walk.json')
TRAINED_OUT = os.path.join(ROOT, 'my-walk-trained.json')
TESTER_URL = 'https://growbot.dev/tester/mywalk.html'
TESTER_LIVE = True    # the page is live and loads custom-body links (checked 12-02)
LEGACY_ROLES = ('backward', 'escape-spin')   # index.json rows with body_sha256 null: legacy-80, from older bodies
SEED_SHA_HEX = 16     # #seed= links carry this many hex digits of the body hash (train/SEED-LINK.md)
SEED_NAME_MAX = 32    # and a custom body's name, at most this many characters
SEED_LINK_HOW = 'seed link'   # train.how of a walk built from a link: its body stamp may be those 16 hex

# Door bounds every my-walk.json must keep (the same in parity.mjs, seed-link.mjs and the Try my walk page): stance and
# stride each more than 0 (Brit 11-29) and |stance| + |stride| at most reach.
DOOR = dict(hz=(0.3, 3.0), reach=80.0, duty=(0.3, 0.7), res=(1, 12))

# Truth files: check fails if any of these bytes change. Change them only in the kit itself, with a review.
TRUTH = {
    'body/stock/body.json': '8e233b2ce83f0c23d837e2e6e304a90cdce485d67b84c6124acb0b918e5b8d37',
    'body/stock/body.xml': 'be78eac1774075c30558dcb611b18fc1be57bb14624046cd43de871b4e53dd82',
    'body/stock/seeds.json': '28070ea188dd454de723de739d093ad4c7675a0b5b4924486089a7df484aee63',
    'body/stock/golden.json': 'ed7d5bca5c8720d883054e347a2ea587f07ce677d2b317accbcc54cc70307891',
    'policies/index.json': '14c4123d84f53a00b24e90c5aa0671907147ba7d9dfaac0937b867c5e250ca7e',
    'policies/forward.json': '1ad9c42e06a064f1169b4a779c7d94e24ace4adbc64d73da68740dc1e27d5685',
    'policies/forward-no-gyro.json': 'aa136d27272e63452068883cb9578026fd167e4ee472054a672863ead14b3b45',
    'policies/spin-right.json': 'ca510c4eeba5cee6fc6213a0537931e5e087901e9fc06a37c791321cf64fa337',
    'policies/spin-left.json': 'ac6a19eb1b7be0b77aa97225029d8697519f5eb46c3be9b6a5f57492ada60441',
    'policies/backward.json': 'ed76c0afafc26b3df2b3b028ad11a0cae7c82a70aab3154c90caa378fef63d57',
    'policies/escape-spin.json': '566d7e6fc9e97e58fe993e9ac80c9da5919cb1bc0d3752a54062a39cf72bba9a',
    'train/policy-residual.mjs': '1c60aceff0ddeaab8a4bb3804a3b0d7550f5c7a1fb24bd04467b0011494cf029',
    'train/parity.mjs': 'f1f093b6d1055a9e15a9da33b4f064a2b7f52581ff6d6827a689d32d1d180739',
    'train/canon.py': 'e1c39cff0be9449a1b1b66f2366d9f25395e7246ffc745097518fe2ecae3a67b',
    'train/canon.mjs': 'f0b713acf0397732616670a86a4ae6564fab7424c927bea0b1c3ca45befceee6',
    'train/ref/forward-walk.js': 'faaf5085a28e925e9a74c69f26eb12a0f15204f27f479ca9d2b7f324fa6a2a59',
    'train/ref/walk_fwd.json': '1ad9c42e06a064f1169b4a779c7d94e24ace4adbc64d73da68740dc1e27d5685',
    'train/tools/golden_replay.py': '945015f72c9935ee187d8f224156798a86f238cc57820c7054442a77f8451431',
    'train/tools/canon_cli.mjs': '58cdaefe062ecc7020bfc6606172da0fe042ff7aea9348baf64792c8edb48476',
    'train/tools/make_golden.mjs': '299221504f79e6892901535741f4844a72f679e1b034e58890daf47b1aaff4aa',
    'train/seed-link.mjs': '8cd9e79cda33e0a6078d496898e52adc1c9f8057fe8c0b7402a1d55f89652911',
    'train/tools/seed_link_cli.mjs': '5a815e751f9521af6c7ce697b1e753589661814e926b8215c96f4f7f8ed8d107',
}

# The stock body.xml compiled by MuJoCo: a hash of its numbers (the model proven equal to the source XML
# f1285fde apart from names). Same in mujoco 3.3.7 and 4.0.1.
MODEL_FP = '65eab67debe03be3dcdf2bb68ea957e79f5f6ef60f1644f4ff00f20f3eb7070a'
FP_FIELDS = ['nq', 'nv', 'nu', 'nbody', 'njnt', 'ngeom', 'nsite', 'opt.timestep', 'opt.gravity', 'opt.integrator',
             'opt.iterations', 'body_parentid', 'body_pos', 'body_quat', 'body_ipos', 'body_iquat', 'body_mass',
             'body_inertia', 'jnt_type', 'jnt_bodyid', 'jnt_pos', 'jnt_axis', 'jnt_range', 'jnt_limited',
             'dof_damping', 'dof_armature', 'geom_type', 'geom_bodyid', 'geom_size', 'geom_pos', 'geom_quat',
             'geom_friction', 'geom_solref', 'geom_solimp', 'geom_condim', 'geom_contype', 'geom_conaffinity',
             'site_pos', 'site_bodyid', 'actuator_trnid', 'actuator_gainprm', 'actuator_biasprm',
             'actuator_forcerange', 'actuator_ctrlrange', 'mesh_vert']
STRUCTURE = ['nq', 'nv', 'nu', 'nbody', 'njnt', 'ngeom', 'nsite', 'body_parentid', 'jnt_type', 'jnt_bodyid',
             'jnt_axis', 'geom_type', 'geom_bodyid', 'site_bodyid', 'actuator_trnid']

# The rhythm-only stock walk in sim: Codex's 'original' benchmark (bench profile, 25 Hz, 10 s episodes),
# the first 50 of its 200 seeds, recorded on this kit. 200 seeds: 29.62 cm (3.3.7), 29.65 cm (4.0.1), 0 falls.
BASELINE = dict(episodes=50, tol_cm=2.0, mean_cm={'4.0.1': 30.17, '3.3.7': 30.05})
TESTED_MUJOCO = ('4.0.1', '3.3.7')


def bench_seeds(n):
    return [9570000 + (i // 50) * 10000 + i % 50 for i in range(n)]


def rel(p):
    p = os.path.abspath(p)
    try:
        r = os.path.relpath(p, ROOT)
    except ValueError:   # Windows: the path is on another drive than the kit (C: temp folder, D: repo)
        return p
    return p if r.startswith('..') else r


def sha_file(p):
    with open(p, 'rb') as f:
        return hashlib.sha256(f.read()).hexdigest()


def load_json(p):
    with open(p, 'rb') as f:
        return canon.loads(f.read().decode('utf-8-sig'))


def write_json(p, obj):
    with open(p, 'wb') as f:
        f.write(json_bytes(obj))


# ---------------------------------------------------------------- node

def node_cmd():
    v = os.environ.get('GB_NODE')
    if v:
        return shlex.split(v, posix=os.name != 'nt')
    p = shutil.which('node')
    return [p] if p else None


def node_version():
    cmd = node_cmd()
    if not cmd:
        return None, 'no node on PATH (install Node 18 or newer, or set GB_NODE)'
    try:
        out = subprocess.run(cmd + ['--version'], capture_output=True, text=True, timeout=30).stdout.strip()
    except (OSError, subprocess.TimeoutExpired) as e:
        return None, 'node did not run: %s' % e
    m = re.match(r'v(\d+)\.', out)
    return (int(m.group(1)), out) if m else (None, 'node said %r' % out)


def run_node(args, timeout=300):
    """(exit code, stdout lines) of node with these args, from the repo root."""
    cmd = node_cmd()
    if not cmd:
        return 127, ['FAIL no node on PATH (install Node 18 or newer, or set GB_NODE)']
    try:
        r = subprocess.run(cmd + args, capture_output=True, text=True, cwd=ROOT, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return 127, ['FAIL node did not run: %s' % e]
    return r.returncode, (r.stdout + r.stderr).splitlines()


# ---------------------------------------------------------------- walks and bodies

def body_folders():
    out = []
    for n in sorted(os.listdir(BODY_DIR)):
        d = os.path.join(BODY_DIR, n)
        if os.path.isfile(os.path.join(d, 'body.json')):
            out.append(d)
    return out


def body_stamp(walk):
    """The walk's body.sha256, or None."""
    b = walk.get('body') if isinstance(walk, dict) else None
    return b.get('sha256') if isinstance(b, dict) else None


def stamp_matches(walk, body_sha):
    """True when the walk is stamped for this body hash: the full hash, or for a walk built from a Try my walk link
    (train.how "seed link") its first SEED_SHA_HEX hex, all a custom-body link carries (train/SEED-LINK.md).
    The same rule as parity.mjs walk."""
    stamp = body_stamp(walk)
    if not isinstance(stamp, str):
        return False
    if stamp == body_sha:
        return True
    train = walk.get('train')
    return (isinstance(train, dict) and train.get('how') == SEED_LINK_HOW
            and re.fullmatch('[0-9a-f]{%d}' % SEED_SHA_HEX, stamp) is not None and body_sha.startswith(stamp))


def body_for_walk(walk, raw_sha, folders=None):
    """The body folder a walk is stamped for (the live forward file runs on stock), from body/ or the folders given.
    A full-hash stamp names the first folder with that hash; a 16-hex seed-link stamp must name exactly one."""
    if raw_sha == LIVE_FORWARD_SHA:
        return STOCK_DIR
    found = []
    for d in (body_folders() if folders is None else folders):
        try:
            h = canon.file_sha256(os.path.join(d, 'body.json'))
        except (OSError, ValueError):
            continue
        if h == body_stamp(walk):
            return d
        if stamp_matches(walk, h):
            found.append(d)
    return found[0] if len(found) == 1 else None


def body_arg_problem(folder):
    """The FAIL text for a --body that is not a usable body folder, or None."""
    if not os.path.isfile(os.path.join(folder, 'body.json')):
        named = os.path.join(BODY_DIR, folder)
        hint = ('use --body %s' % rel(named) if os.path.isfile(os.path.join(named, 'body.json'))
                else 'give a body folder, for example body/heavy-phone')
        return '--body %s has no body.json (%s)' % (folder, hint)
    try:
        E.load_body(folder)
    except Exception as e:  # noqa: BLE001
        return '--body %s: %s' % (folder, str(e).replace(ROOT + os.sep, ''))
    return None


def read_walk(path):
    with open(path, 'rb') as f:
        raw = f.read()
    return canon.loads(raw.decode('utf-8-sig')), hashlib.sha256(raw).hexdigest()


def rhythm_only(walk):
    """True when the last layer is all zeros, so the correction is always 0 and only the rhythm moves the legs."""
    last = walk['layers'][-1]
    return all(v == 0 for row in last['W'] for v in row) and all(v == 0 for v in last['b'])


def door_problems(seed, res_deg=None):
    out = []
    if seed.get('mode') != 'stroke':
        out.append('the rhythm must be a stroke rhythm (mode "stroke")')
    hz, a, h, d = seed.get('hz'), seed.get('amplitude'), seed.get('height'), seed.get('duty')
    nums = all(isinstance(v, (int, float)) and math.isfinite(v) for v in (hz, a, h, d))
    if not nums:
        return out + ['tempo, stride, stance and duty must be finite numbers']
    if not DOOR['hz'][0] <= hz <= DOOR['hz'][1]:
        out.append('tempo %.3f steps per second is outside %g to %g' % (hz, DOOR['hz'][0], DOOR['hz'][1]))
    if not h > 0:
        out.append('stance %g degrees must be more than 0' % h)
    if not a > 0:
        out.append('stride %g degrees must be more than 0' % a)
    if abs(h) + abs(a) > DOOR['reach']:
        out.append('stance and stride combined = %.1f degrees, more than %g' % (abs(h) + abs(a), DOOR['reach']))
    if not DOOR['duty'][0] <= d <= DOOR['duty'][1]:
        out.append('duty %.3f is outside %g to %g' % (d, DOOR['duty'][0], DOOR['duty'][1]))
    if seed.get('dir') not in (1, -1):
        out.append('dir must be 1 or -1')
    if res_deg is not None and not (isinstance(res_deg, (int, float)) and DOOR['res'][0] <= res_deg <= DOOR['res'][1]):
        out.append('res_deg must be 1 to 12')
    return out


def scaled_seed(stock, tempo, stride, stance, duty):
    def mul(v, m):
        return v if m == 1 else round(v * m, 6)
    return {'mode': 'stroke', 'hz': mul(stock['hz'], tempo), 'amplitude': mul(stock['amplitude'], stride),
            'height': mul(stock['height'], stance), 'duty': mul(stock['duty'], duty), 'dir': stock['dir']}


def rhythm_walk(body, seed, how):
    """A residual-v1 walk with a zero correction: one 30 -> 2 layer of zeros, res_deg 1."""
    tag = canon.sha256_hex({'seed': seed, 'body': body['sha256']})[:8]
    return {'id': 'my-walk-' + tag, 'task': 'walk_fwd', 'activation': 'tanh', 'final': 'clip[-1,1]',
            'layers': [{'W': [[0] * 30, [0] * 30], 'b': [0, 0]}],
            'contract': {'version': 'residual-v1', 'control_hz': body['wiring']['control_hz'],
                         'hist': body['wiring']['hist'], 'res_deg': 1, 'seed': seed},
            'body': {'id': body['json']['id'], 'name': body['json']['name'], 'sha256': body['sha256']},
            'train': how}


# ---------------------------------------------------------------- sim runs

def episodes(body, walk, n, profile='bench', rhythm=None):
    """n paired 10 s episodes of a walk (or a bare rhythm). Same seeds for every walk."""
    seed = rhythm or walk['contract']['seed']
    res = walk['contract']['res_deg'] if walk else 1
    pol = None if (walk is None or rhythm_only(walk)) else E.JsonPolicy(walk)
    cfg = {'rhythm': seed, 'res_deg': res}
    if profile == 'bench':
        cfg['actual_hz'] = 25
    e = E.GrowBotEnv('walk_fwd', body=body, profile=profile, dr=True, seed=0, config=cfg)
    return [E.run_episode(e, pol, seed=s) for s in bench_seeds(n)]


def summary(rows):
    f = np.array([r['forward_cm'] for r in rows])
    return dict(n=len(rows), mean=float(f.mean()), median=float(np.median(f)), falls=int(sum(r['fell'] for r in rows)),
                drift=float(np.mean([abs(r['lateral_cm']) for r in rows])),
                turn=float(np.median([abs(r['yaw_deg']) for r in rows])))


# Two floors. bench = the smooth floor check measures on. rough = the training floors (grippy and soft floors,
# slower phones, more noise): a rhythm that never falls on the bench can fall here.
FLOOR = {'bench': 'bench', 'train': 'rough'}
FLOOR_TEXT = {'bench': 'bench floor (smooth, the one check uses)',
              'train': 'rough floor (the training floors: grippy and soft, slower phones, more noise)'}


def floor_list(profile):
    return ['bench', 'train'] if profile == 'both' else [profile]


T95 = (12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.160, 2.145, 2.131,
       2.120, 2.110, 2.101, 2.093, 2.086, 2.080, 2.074, 2.069, 2.064, 2.060, 2.056, 2.052, 2.048, 2.045, 2.042)


def t95(df):
    """The two-sided 95% Student t value: the table to 30 degrees of freedom, then its series (within 1e-4)."""
    if df <= len(T95):
        return T95[df - 1]
    z = 1.959964
    return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df ** 2)


def paired(a, b, key='forward_cm'):
    """a minus b, episode by episode. Both ran the same seeds (checked here), so each pair shares its floor, body
    randomization, start pose and sensor noise, and only the walk differs. Returns the mean, the paired 95% CI
    (Student t) and the median of the per-episode differences."""
    if [x['seed'] for x in a] != [y['seed'] for y in b]:
        raise ValueError('paired rows ran different episode seeds')
    d = np.array([float(x[key]) - float(y[key]) for x, y in zip(a, b)])
    m = float(d.mean())
    half = t95(len(d) - 1) * float(d.std(ddof=1)) / math.sqrt(len(d)) if len(d) > 1 else float('inf')
    return dict(n=len(d), mean=m, lo=m - half, hi=m + half, median=float(np.median(d)))


def compare(rows, n, floors, pairs=None):
    """rows: (label, body, walk). Every row runs the same n episode seeds on each floor. Prints one table and an
    'A minus B' line for each (i, j) in pairs (default: every row minus row 0). Returns one {floor: episodes} per row."""
    t0 = time.time()
    res = [{f: episodes(b, w, n, f) for f in floors} for _, b, w in rows]
    wl = max(len(r[0]) for r in rows)
    print('sim, the same %d episodes of 10 s for every row, on the %s:' % (n, ' and the '.join(FLOOR_TEXT[f] for f in floors)))
    print('  %-*s' % (wl, '') + ''.join('  ' + (FLOOR[f] + ' floor').center(28) for f in floors))
    print('  %-*s' % (wl, '') + ''.join('  %14s %7s %5s' % ('cm/10 s', 'falls', 'drift') for _ in floors))
    for (label, _, _), r in zip(rows, res):
        cells = ''
        for f in floors:
            s = summary(r[f])
            cells += '  %14s %7s %5.1f' % ('%.1f (%.1f)' % (s['mean'], s['median']), '%d/%d' % (s['falls'], s['n']), s['drift'])
        print('  %-*s%s' % (wl, label, cells))
    print('  (cm/10 s = mean (median), minus = backward; drift = sideways cm)')
    if any(r[0].startswith('stock walk') for r in rows):
        print('  (stock walk = policies/forward.json, the walk every robot runs now: the stock rhythm plus its trained correction)')
    for i, j in (pairs if pairs is not None else [(i, 0) for i in range(1, len(rows))]):
        parts = []
        for f in floors:
            p = paired(res[i][f], res[j][f])
            parts.append('%s %+.1f cm per 10 s (paired 95%% CI %+.1f to %+.1f)' % (FLOOR[f], p['mean'], p['lo'], p['hi']))
        print('  %s minus %s: %s' % (rows[i][0], rows[j][0], '; '.join(parts)))
    print('  (%.0f s)' % (time.time() - t0))
    return res


def is_stock(body):
    return body['sha256'] == E.load_body(STOCK_DIR)['sha256']


def stock_rows(body):
    """The reference rows: the live forward file on this body, and on a changed body also on the stock body."""
    live = read_walk(LIVE_FORWARD)[0]
    ref = ('stock walk (live file) on %s' % os.path.basename(body['folder']), body, live)
    old = None if is_stock(body) else ('stock walk on stock body (your old robot)', E.load_body(STOCK_DIR), live)
    return ref, old


def set_aside(path, new_bytes):
    """Before writing path: if a different file is there, move it to NAME-prev.json and say so."""
    if not os.path.isfile(path):
        return
    with open(path, 'rb') as f:
        if f.read() == new_bytes:
            return
    stem, ext = os.path.splitext(path)
    prev = stem + '-prev' + ext
    os.replace(path, prev)
    print('moved the old %s to %s (the new walk is different)' % (rel(path), rel(prev)))


def json_bytes(obj):
    return (json.dumps(obj, separators=(',', ':')) + '\n').encode('utf-8')


# ---------------------------------------------------------------- check

class Report:
    def __init__(self):
        self.n, self.fails = 0, []

    def line(self, ok, name, text):
        self.n += 1
        if not ok:
            self.fails.append(name)
        print('%s  %-16s %s' % ('PASS' if ok else 'FAIL', name, text), flush=True)
        return ok


def _get(m, path):
    o = m
    for p in path.split('.'):
        o = getattr(o, p)
    return np.asarray(o)


def model_fingerprint(m, fields=FP_FIELDS):
    h = hashlib.sha256()
    for f in fields:
        a = _get(m, f)
        a = (np.round(a.astype(np.float64), 12) + 0.0) if a.dtype.kind == 'f' else a.astype(np.int64)
        h.update(f.encode())
        h.update(str(a.shape).encode())
        h.update(a.tobytes())
    return h.hexdigest()


def names(m):
    kinds = [('body', mujoco.mjtObj.mjOBJ_BODY, m.nbody), ('joint', mujoco.mjtObj.mjOBJ_JOINT, m.njnt),
             ('geom', mujoco.mjtObj.mjOBJ_GEOM, m.ngeom), ('site', mujoco.mjtObj.mjOBJ_SITE, m.nsite),
             ('actuator', mujoco.mjtObj.mjOBJ_ACTUATOR, m.nu)]
    return {k: [mujoco.mj_id2name(m, o, i) for i in range(n)] for k, o, n in kinds}


def leg_tips(m, d, feet):
    """Body-frame x, y (mm) of each foot's far end (the paddle box end along its local -Z)."""
    out = []
    base = d.xpos[1]
    Rb = d.xmat[1].reshape(3, 3)
    for g in feet:
        gid = m.geom(g).id
        R = d.geom_xmat[gid].reshape(3, 3)
        tip = d.geom_xpos[gid] + R @ np.array([0, 0, -m.geom_size[gid][2]])
        out.append(1000 * (Rb.T @ (tip - base)))
    return out


def leg_check(b):
    """Servo l=130, r=50 (the robot's leg check) must swing both leg tips toward +X, away from the batteries.
    Output 0 (left) must be on -Y. Returns (ok, text)."""
    w = b['wiring']
    m = mujoco.MjModel.from_xml_string(b['xml'])
    d = mujoco.MjData(m)
    probs = []
    joints, feet, sides = [], [], []
    for k, leg in enumerate(sorted(w['legs'], key=lambda x: x['output'])):
        a = m.actuator(leg['sim_actuator'])
        j = m.joint(leg['sim_joint'])
        if a.id != k or a.trnid[0] != j.id:
            probs.append('%s is not actuator %d driving %s' % (leg['sim_actuator'], k, leg['sim_joint']))
        bid = m.jnt_bodyid[j.id]
        y = m.body_pos[bid][1]
        side = '-Y' if y < 0 else '+Y'
        sides.append('%s %s' % (leg['channel'], side))
        if side != leg['side']:
            probs.append('%s leg is on %s, body.json says %s' % (leg['channel'], side, leg['side']))
        joints.append(j.id)
        feet.append([mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_GEOM, g) for g in range(m.ngeom) if m.geom_bodyid[g] == bid][0])
    q = E.servo_to_q(w['leg_check']['lr'], [0, 0], w)
    qdeg = [round(math.degrees(v), 9) for v in q]
    if qdeg != [float(v) for v in w['leg_check']['joint_deg']]:
        probs.append('servo %s gives joints %s deg, body.json says %s' % (w['leg_check']['lr'], qdeg, w['leg_check']['joint_deg']))

    def pose(qs):
        mujoco.mj_resetData(m, d)
        for jid, v in zip(joints, qs):
            d.qpos[m.jnt_qposadr[jid]] = v
        mujoco.mj_kinematics(m, d)
        return leg_tips(m, d, feet)
    t0, t1 = pose([0.0, 0.0]), pose(q)
    tplus = pose([math.radians(30)] * 2)
    batt = m.geom(E.BATTERY).pos[0] * 1000
    for k in range(2):
        if not t1[k][0] > t0[k][0]:
            probs.append('leg %d tip does not move toward +X at the leg check' % k)
        if not abs(t1[k][0] - batt) > abs(t0[k][0] - batt):
            probs.append('leg %d tip does not move away from the batteries' % k)
        if not tplus[k][0] < t0[k][0]:
            probs.append('a positive joint angle does not move leg %d toward the battery end' % k)
    text = ('servo l,r %s -> joints %s deg; tips x %+.1f, %+.1f mm (from %+.1f, %+.1f), batteries at x %+.1f mm; %s'
            % (','.join(str(v) for v in w['leg_check']['lr']), ','.join('%g' % v for v in qdeg), t1[0][0], t1[1][0],
               t0[0][0], t0[1][0], batt, ', '.join(sides)))
    return not probs, text + ('' if not probs else '; ' + '; '.join(probs))


AXIS = {'+X': (1, 0, 0), '-X': (-1, 0, 0), '+Y': (0, 1, 0), '-Y': (0, -1, 0), '+Z': (0, 0, 1), '-Z': (0, 0, -1)}
# How the reference Android phone names rotationRate (alpha about phone x, beta about y, gamma about z).
# The iPhone naming is not measured yet.
RATE_AXIS = {'alpha': 0, 'beta': 1, 'gamma': 2}
PHONE_AXIS = {'x': 0, 'y': 1, 'z': 2}


def phone_to_body(w, v, kind):
    """A body-frame vector seen by the phone (via phone_mount), then mapped back by body.json phone_to_body."""
    mount = w['phone_mount']
    raw = [float(np.dot(v, AXIS[mount['phone_' + c]])) for c in 'xyz']
    spec = w['phone_to_body'][kind]
    idx = RATE_AXIS if kind == 'gyro' else PHONE_AXIS
    out = []
    for name in spec['axes']:
        s = -1.0 if name.startswith('-') else 1.0
        out.append(s * raw[idx[name.lstrip('-')]])
    return np.array(out)


def rest_frame(b):
    """The sim's IMU at rest reads like the phone: +g up, screen-up = +Z, battery end down = +X up, and
    body.json's phone mount and phone_to_body map a phone reading back to the same body vector."""
    w = b['wiring']
    e = E.GrowBotEnv('walk_fwd', body=b, profile='bench', dr=False, seed=0, config={'actual_hz': 25})
    e.reset(seed=0)
    g, a = (np.array(v) for v in e.sensed[0])
    mag = float(np.linalg.norm(a))
    R = e.d.xmat[e.base].reshape(3, 3)
    up = R.T @ np.array([0, 0, 1.0])
    cosv = float(a @ up) / mag
    tilt_acc = math.degrees(math.acos(max(-1, min(1, a[2] / mag))))
    tilt_sim = math.degrees(math.acos(max(-1, min(1, R[2, 2]))))
    side = abs(a[1]) / mag
    guards = w['guards']['tip']
    probs, agree = [], True
    if not (abs(mag - 9.81) < 0.2 and cosv > 0.999):
        probs.append('acc does not read +g up (|acc| %.2f, cos %.4f)' % (mag, cosv))
    if abs(tilt_acc - tilt_sim) > 1.0:
        probs.append('tilt from acc %.1f differs from the body tilt %.1f' % (tilt_acc, tilt_sim))
    if not (guards['tilt_under_if_start'] <= tilt_acc <= guards['tilt_over'] and side < math.sin(math.radians(guards['side_over_deg']))):
        probs.append('the start pose would trip the tip guard')
    if float(np.max(np.abs(g))) > 0.05:
        probs.append('gyro is not still at rest')
    # sim gyro axes = body axes: spin the free body about each body axis
    d = e.d
    for k in range(3):
        d.qvel[:] = 0
        d.qvel[3 + k] = 1.0
        mujoco.mj_forward(e.m, d)
        if not np.allclose(d.sensor('gyro').data, np.eye(3)[k], atol=1e-9):
            probs.append('sim gyro axis %d is not body axis %d' % (k, k))
    # phone mount and phone_to_body agree (gravity sign +1)
    rng = np.random.default_rng(3)
    for _ in range(5):
        v = rng.normal(size=3)
        for kind in ('acc', 'gyro'):
            if not np.allclose(phone_to_body(w, v, kind), v):
                if agree:
                    probs.append('phone_mount and phone_to_body %s disagree' % kind)
                agree = False
                break
    text = ('start pose acc %+.2f, %+.2f, %+.2f m/s2 (body frame): tilt %.1f deg by the phone\'s formula (body %.1f), '
            '%s, sideways %.2f; gyro at rest %.0e%s'
            % (a[0], a[1], a[2], tilt_acc, tilt_sim, 'battery end down reads +X up' if a[0] > 0 else 'battery end down does not read +X up',
               side, float(np.max(np.abs(g))), '; phone mount and phone_to_body agree' if agree else ''))
    return not probs and a[0] > 0, text + ('' if not probs else '; ' + '; '.join(probs))


def requirements():
    pins = {}
    with open(os.path.join(HERE, 'requirements.txt')) as f:
        for s in f:
            s = s.split('#')[0].strip()
            if '==' in s:
                k, v = s.split('==')
                pins[k.strip()] = v.strip()
    return pins


def installed(pkg):
    try:
        from importlib.metadata import version
        return version(pkg)
    except Exception:
        return None


OPTIONAL = {'qrcode'}   # only draws the QR code; gb.py qr prints the link without it


def check_packages(rep):
    pins, bad, got = requirements(), [], []
    for k, v in pins.items():
        have = installed(k)
        if k in OPTIONAL:
            got.append('%s %s' % (k, have or 'not installed (only for the QR code)'))
            continue
        got.append('%s %s' % (k, have))
        # A local label such as torch 2.8.0+cpu (the Linux CPU-only build) is the same release as the pin.
        if k == 'mujoco':
            if have not in TESTED_MUJOCO:
                bad.append('mujoco %s is not a tested version (%s)' % (have, ', '.join(TESTED_MUJOCO)))
        elif (have or '').split('+')[0] != v:
            bad.append('%s %s, requirements.txt pins %s' % (k, have, v))
    py = sys.version_info
    if py < (3, 11):
        bad.append('Python %d.%d, need 3.11 or 3.12' % (py[0], py[1]))
    note = '' if installed('mujoco') == pins.get('mujoco') else ' (requirements.txt pins mujoco %s; %s was also tested)' % (pins.get('mujoco'), installed('mujoco'))
    rep.line(not bad, 'packages', 'Python %d.%d.%d, %s%s%s' % (py[0], py[1], py[2], ', '.join(got), note, '' if not bad else '; ' + '; '.join(bad)))


def check_truth(rep):
    bad = []
    for p, want in sorted(TRUTH.items()):
        f = os.path.join(ROOT, p)
        if not os.path.isfile(f):
            bad.append(p + ' is missing')
        elif sha_file(f) != want:
            bad.append(p + ' was edited (sha256 %s, expected %s)' % (sha_file(f)[:8], want[:8]))
    rep.line(not bad, 'truth files', ('%d of %d match their pinned sha256' % (len(TRUTH), len(TRUTH))) if not bad else
             '; '.join(bad) + '. Put the original back (git checkout -- FILE).')
    return not bad


def check_hashes(rep, stock):
    """Each part of the line says what was found, so a FAIL line never claims a match it did not find."""
    sha = stock['sha256']
    w = stock['wiring']
    code, out = run_node([CANON_CLI, os.path.join('body', 'stock', 'body.json')])
    try:
        js = json.loads(out[0])['sha256'] if code == 0 and out else None
    except (ValueError, KeyError):
        js = None
    idx = load_json(os.path.join(ROOT, 'policies', 'index.json'))
    gold = load_json(os.path.join(STOCK_DIR, 'golden.json'))
    items, ok = [], True
    if js == sha:
        items.append('canonical body.json %s (Python and Node agree)' % sha[:8])
    else:
        ok = False
        items.append('canonical body.json %s in Python but %s in Node (canon.mjs)' % (sha[:8], str(js)[:8] if js else 'no answer'))
    xml_sha = sha_file(os.path.join(STOCK_DIR, w['sim_xml']['file']))
    if xml_sha == w['sim_xml']['sha256']:
        items.append('body.xml %s matches body.json' % xml_sha[:8])
    else:
        ok = False
        items.append('body.xml sha256 %s is not the one in body.json (%s)' % (xml_sha[:8], w['sim_xml']['sha256'][:8]))
    # index.json body_sha256 means trained or verified for this body (developer decision 4, 11-29). The legacy-80
    # rows (Harsh's backward walk and escape spin, trained on older bodies) carry null and a note instead.
    rows, good, stamps, files, legacy = idx['policies'], 0, [], [], []
    if gold.get('body_sha256') != sha:
        stamps.append('golden.json is stamped %s' % str(gold.get('body_sha256'))[:8])
    for r in rows:
        f = os.path.join(ROOT, 'policies', r['file'])
        stamp, note = r.get('body_sha256'), r.get('note')
        if 'body_sha256' not in r:
            stamps.append('index.json %s has no body_sha256 key' % r['role'])
        elif r.get('contract') == 'legacy-80':
            if stamp is not None or not (isinstance(note, str) and note.strip()):
                stamps.append('index.json %s is a legacy-80 row: it needs body_sha256 null and a note (has %s%s)'
                              % (r['role'], str(stamp)[:8] if stamp else 'null', ', a note' if isinstance(note, str) and note.strip() else ', no note'))
            else:
                legacy.append(r['role'])
        elif stamp != sha:
            stamps.append('index.json %s is stamped %s' % (r['role'], str(stamp)[:8] if stamp else 'with nothing (null)'))
        if not os.path.isfile(f) or sha_file(f) != r['sha256']:
            files.append('policies/%s does not match its sha256 in index.json' % r['file'])
        else:
            good += 1
    if sorted(legacy) != sorted(LEGACY_ROLES) and not stamps:
        stamps.append('the legacy-80 rows must be %s, found %s' % (' and '.join(LEGACY_ROLES), ', '.join(legacy) or 'none'))
    if stamps:
        ok = False
        items.append('not as expected for %s: %s' % (sha[:8], '; '.join(stamps)))
    else:
        items.append('golden.json and the %d index.json rows trained or verified on this body are stamped with it; '
                     '%d legacy-80 rows (%s) have no body stamp (null, with a note)' % (len(rows) - len(legacy), len(legacy), ', '.join(legacy)))
    if files:
        ok = False
        items.append('%d of %d policy files match their sha256 (%s)' % (good, len(rows), ', '.join(files)))
    else:
        items.append('%d of %d policy files match their sha256' % (good, len(rows)))
    if idx.get('body_id') != stock['json']['id']:
        ok = False
        items.append('index.json is for body %s, not %s' % (idx.get('body_id'), stock['json']['id']))
    rep.line(ok, 'body hash', '; '.join(items))

    seeds = load_json(os.path.join(STOCK_DIR, 'seeds.json'))
    s = seeds['seeds']['forward']
    rhythm = 'forward %.5f Hz, stride %g, stance %g, duty %g' % (s['hz'], s['amplitude'], s['height'], s['duty'])
    by_sha = {r['sha256']: r for r in rows}
    src_bad, live_same = [], None
    for k, src in seeds['from'].items():
        r = by_sha.get(src['sha256'])
        f = os.path.join(ROOT, src['file'])
        if not r or not os.path.isfile(f) or sha_file(f) != src['sha256']:
            src_bad.append('seeds.json %s points at %s, which does not match its pinned sha256' % (k, src['file']))
            continue
        if k == 'forward':
            live_same = load_json(f)['contract']['seed'] == seeds['seeds'][k]
    if live_same:
        items = [rhythm + ' = the live forward file']
    elif live_same is False:
        items = [rhythm + ', which is not the live forward rhythm']
    else:
        items = [rhythm + ', not compared with the live forward file (its source does not match)']
    if src_bad:
        items += src_bad
    else:
        items.append('%d seeds, each from a pinned policy file' % len(seeds['seeds']))
    if seeds.get('body_id') != stock['json']['id']:
        items.append('seeds.json is for body %s, not %s' % (seeds.get('body_id'), stock['json']['id']))
    rep.line(bool(live_same) and not src_bad and seeds.get('body_id') == stock['json']['id'], 'seeds', '; '.join(items))


# SEED-LINK.md's custom-body example: the body python train/gb.py body new heavy-phone --phone-g 260 makes.
SEED_EXAMPLE = ('heavy-phone', {'phone_g': 260})


def made_body(stock, name, flags):
    """The body gb.py body new NAME (with these flags) writes, built in memory: what E.load_body would return."""
    a = argparse.Namespace(**dict(dict.fromkeys(BODY_FLAGS), **flags))
    xml, _ = body_edits(stock['xml'], stock['wiring'], a)
    j = json.loads(json.dumps(stock['json']))
    j['id'], j['name'] = '%s-%s' % (stock['json']['id'], name), name
    j['wiring']['sim_xml']['sha256'] = hashlib.sha256(xml.encode('utf-8')).hexdigest()
    return dict(stock, folder=None, json=j, wiring=j['wiring'], xml=xml, sha256=canon.sha256_hex(j))


def check_seed_link(rep, stock):
    """train/seed-link.mjs reads links by the page's rules (residual-v1.js parseSeed, SEED-LINK.md). It must turn
    gb.py qr's links into the walk tune writes (train {how: seed link} aside), for the stock body and for a custom body
    with its name; parity.mjs walk must accept both walks (seed_walk_accepted). SEED-LINK.md's example links must be
    today's links."""
    seed = stock['seeds']['forward']
    how = {'how': 'seed link'}
    want = rhythm_walk(stock, seed, how)
    url, pay = seed_link(seed, stock['sha256'], name=link_name(stock))
    full, _ = seed_link(seed, stock['sha256'], 64)
    pad = url + '=' * (-len(url.split('#seed=')[1]) % 4)
    custom = made_body(stock, SEED_EXAMPLE[0], SEED_EXAMPLE[1])
    cname = link_name(custom)
    curl, cpay = seed_link(seed, custom['sha256'], name=cname)
    cfull, _ = seed_link(seed, custom['sha256'], 64, name=cname)
    cwant = rhythm_walk(dict(custom, sha256=custom['sha256'][:SEED_SHA_HEX]), seed, how)   # the page has only the 16 hex
    cfull_want = rhythm_walk(custom, seed, how)                                              # the tune walk on that body

    def link(obj):
        return TESTER_URL + '#seed=' + base64.urlsafe_b64encode(canon.canonical_bytes(obj)).rstrip(b'=').decode('ascii')
    edges = door_edges(pay)
    code, out = run_node([SEED_CLI, url, pad, full, curl, cfull, link(dict(pay, res_deg=4)), link(dict(cpay, name='a' * 33))] +
                         [link(e[1]) for e in edges])
    got = []
    for s in out:
        try:
            got.append(json.loads(s))
        except ValueError:
            pass
    if code != 0 or len(got) != 7 + len(edges):
        rep.line(False, 'seed link', 'train/tools/seed_link_cli.mjs did not run: ' + ' | '.join(out[-3:]))
        return
    probs = []
    if 'name' in pay:
        probs.append('the stock link carries a name')
    if cname != SEED_EXAMPLE[0] or not canon.canonical_string(cpay).startswith('{"body_sha":"%s","duty":' % custom['sha256'][:16]) \
            or '"name":"%s","stance":' % cname not in canon.canonical_string(cpay):
        probs.append('the custom link does not carry the body name in canonical key order: %s' % canon.canonical_string(cpay))
    for what, g, w in (('the stock link', got[0], want), ('the stock link with = padding', got[1], want),
                       ('a 64-hex stock link', got[2], want), ('the custom-body link', got[3], cwant),
                       ('a 64-hex custom-body link', got[4], cfull_want)):
        if g.get('walk') != w:
            probs.append('%s does not give the walk tune writes (%s)' % (what, g.get('error') or 'other fields'))
    if 'walk' in got[5]:
        probs.append('a link with an unknown sixth key was not refused')
    if 'walk' in got[6]:
        probs.append('a link with a 33-character name was not refused')
    for (what, _, inside), g in zip(edges, got[7:]):
        if ('walk' in g) != inside or (not inside and 'more than 0' not in g.get('error', '')):
            probs.append('seed-link.mjs %s a link with %s (%s)' % ('refuses' if inside else 'does not refuse', what, g.get('error') or 'read'))
    if not probs:
        with tempfile.TemporaryDirectory() as td:
            probs += seed_walk_accepted(td, got[0]['walk'], custom, got[3]['walk'])
            probs += door_edges_agree(td, stock, seed, edges)
    with open(os.path.join(HERE, 'SEED-LINK.md'), encoding='utf-8') as f:
        doc = [ln.strip() for ln in f if ln.startswith(TESTER_URL + '#seed=') and 'PAYLOAD' not in ln]
    if doc != [url, curl]:
        probs.append('the example links in train/SEED-LINK.md are not gb.py qr\'s links for the stock rhythm on the stock body '
                     'and on %s' % SEED_EXAMPLE[0])
    rep.line(not probs, 'seed link', '; '.join(probs) if probs else
             'train/seed-link.mjs (the page\'s rules) reads gb.py qr\'s links into the walk tune writes (with train {how: seed link}): '
             'the stock link carries no name (= padding and the full hash give the same walk), the %s link carries its name '
             '(16-hex body stamp; with the full hash, exactly the tune walk on that body); parity.mjs walk accepts both walks '
             '(the %s one on that body by its 16-hex stamp, refused without train.how "seed link") and eval finds that body '
             'from the stamp; an unknown sixth key and a 33-character name are refused; stance or stride of 0 or -1 is refused '
             'and 0.1 is read, alike by seed-link.mjs, parity.mjs walk and gb.py\'s door; the SEED-LINK.md examples are these links'
             % (SEED_EXAMPLE[0], SEED_EXAMPLE[0]))


def door_edges(pay):
    """Brit 11-29: stance and stride must each be more than 0 (and |stance| + |stride| at most 80). The edge links:
    (what, payload, inside the door)."""
    return [('stance 0', dict(pay, stance=0), False), ('stance -1', dict(pay, stance=-1), False),
            ('stride 0', dict(pay, stride=0), False), ('stride -1', dict(pay, stride=-1), False),
            ('stance 0.1', dict(pay, stance=0.1), True), ('stride 0.1', dict(pay, stride=0.1), True)]


def door_edges_agree(td, stock, seed, edges):
    """The same edges through gb.py's door (tune, qr, seed, train) and parity.mjs walk: the same answer as seed-link.mjs."""
    probs = []
    for what, p, inside in edges:
        s = dict(seed, height=p['stance'], amplitude=p['stride'])
        door = door_problems(s)
        if (not door) != inside or (not inside and not any('more than 0' in x for x in door)):
            probs.append('gb.py\'s door %s %s (%s)' % ('refuses' if inside else 'does not refuse', what, '; '.join(door) or 'inside'))
        f = os.path.join(td, 'edge.json')
        write_json(f, rhythm_walk(stock, s, {'how': 'tune'}))
        code, out = run_node([PARITY, 'walk', f, '--body', STOCK_DIR])
        if (code == 0) != inside or (not inside and not any(x.startswith('FAIL') and 'more than 0' in x for x in out)):
            probs.append('parity.mjs walk %s %s (%s)' % ('refuses' if inside else 'does not refuse', what,
                                                          ' | '.join(x for x in out if x.startswith('FAIL')) or 'exit %d' % code))
    return probs


def seed_walk_accepted(td, walk, custom, cwalk):
    """The walks the stock link and the custom-body link give must pass parity.mjs walk: the stock one on body/stock,
    the custom one (16-hex body stamp) on a folder in td holding the custom body. eval's body lookup must find that
    folder from the 16-hex stamp, and both must refuse the 16 hex when train.how is not "seed link". Returns problems."""
    probs = []

    def parity(w, folder):
        f = os.path.join(td, 'walk.json')
        write_json(f, w)
        code, out = run_node([PARITY, 'walk', f, '--body', folder])
        return code, out, ' | '.join(s for s in out if s.startswith('FAIL')) or 'exit %d' % code

    code, out, why = parity(walk, STOCK_DIR)
    if code != 0:
        probs.append('parity.mjs walk refuses the walk the stock link gives: ' + why)
    folder = os.path.join(td, SEED_EXAMPLE[0])
    os.makedirs(folder)
    write_json(os.path.join(folder, 'body.json'), custom['json'])
    with open(os.path.join(folder, custom['wiring']['sim_xml']['file']), 'wb') as f:
        f.write(custom['xml'].encode('utf-8'))
    with open(os.path.join(STOCK_DIR, 'seeds.json'), encoding='utf-8') as f:
        seeds = json.load(f)
    write_json(os.path.join(folder, 'seeds.json'), dict(seeds, body_id=custom['json']['id']))
    code, out, why = parity(cwalk, folder)
    if code != 0 or not any(s.startswith('NOTE') and 'first 16 hex' in s for s in out):
        probs.append('parity.mjs walk does not accept the walk the %s link gives on that body by its 16-hex stamp: %s'
                     % (SEED_EXAMPLE[0], why))
    cfile = os.path.join(td, 'custom-walk.json')
    write_json(cfile, cwalk)
    raw = read_walk(cfile)[1]
    found, err = eval_folder(cfile, cwalk, raw, folder)
    if body_for_walk(cwalk, raw, [STOCK_DIR, folder]) != folder or err or os.path.abspath(found) != os.path.abspath(folder):
        probs.append('eval\'s body lookup does not find the %s body from the 16-hex stamp%s' % (SEED_EXAMPLE[0], ': ' + err if err else ''))
    tuned = dict(cwalk, train={'how': 'tune'})
    code = parity(tuned, folder)[0]
    if code == 0 or body_for_walk(tuned, None, [STOCK_DIR, folder]) is not None or eval_folder(cfile, tuned, raw, folder)[0]:
        probs.append('a 16-hex body stamp is accepted on a walk that is not from a seed link')
    return probs


def check_golden(rep):
    code, out = run_node([PARITY, 'golden'])
    runs = [s for s in out if 'golden run' in s]
    rest = [s for s in out if (s.startswith('PASS') or s.startswith('FAIL')) and 'golden run' not in s]
    bad = [s[5:] for s in rest if s.startswith('FAIL')]
    if len(runs) != 3:
        rep.line(False, 'golden (node)', 'the golden replay did not run: ' + ' | '.join(bad or out[-3:]))
        return
    for s in runs:
        m = re.search(r'golden run (\w+) \((\w+)\), trims ([-\d,]+), gravity sign (-?\d+): (\d+) ticks, (\d+) servo mismatches, '
                      r'(\d+) output mismatches \(over (\S+)\), (\d+) input mismatches \(over (\S+)\), max output diff (\S+), '
                      r'max input diff (\S+), (\d+ of \d+) ticks bit for bit', s)
        if m:
            g = m.group
            rep.line(s.startswith('PASS'), 'golden (node)', 'run %s trims %s sign %s: %s ticks from the live forward-walk.js through the served '
                     'policy-residual.mjs: %s servo mismatches; %s inputs over %s (max diff %s), %s outputs over %s (max diff %s); %s ticks bit for bit'
                     % (g(1), g(3), g(4), g(5), g(6), g(9), g(10), g(12), g(7), g(8), g(11), g(13)))
        else:
            rep.line(False, 'golden (node)', s)
    hu = next((s for s in rest if s[5:].startswith('half up')), None)
    cl = next((s for s in rest if s[5:].startswith('clamp')), None)
    other = [s for s in rest if s is not hu and s is not cl]
    items, ok = [], True
    m1 = re.search(r'(\d+) hand-built', hu or '')
    if hu and hu.startswith('PASS') and m1:
        items.append('half up: %s hand-built .5 ticks go up' % m1.group(1))
    else:
        ok = False
        items.append('parity.mjs says: ' + hu if hu else 'parity.mjs printed no half up line')
    m2 = re.search(r'(\d+) ticks, (\d+) past.*?(\d+) mismatches', cl or '')
    if cl and cl.startswith('PASS') and m2:
        items.append('clamp: %s ticks, %s mismatches' % (m2.group(1), m2.group(3)))
    else:
        ok = False
        items.append('parity.mjs says: ' + cl if cl else 'parity.mjs printed no clamp line')
    obad = [s for s in other if s.startswith('FAIL')]
    if obad:
        ok = False
        items.append('%d of %d other checks FAIL, parity.mjs says: %s' % (len(obad), len(other), ' | '.join(obad)))
    else:
        items.append('runtime sha, body hash and phone-to-body step: %d other checks PASS' % len(other))
    if code != 0 and ok:
        ok = False
        items.append('parity.mjs golden exit %d' % code)
    rep.line(ok, 'golden (node)', '; '.join(items))


def check_golden_build(rep):
    """golden.json is rebuilt from the live forward-walk.js every check (make_golden.mjs --check), and the fresh
    ticks are replayed through the served policy-residual.mjs (--cross). Byte for byte on the chip that recorded it
    (Apple arm64); on another chip the tick floats may differ in the last bits, within make_golden.mjs FLOAT_TOL,
    while shas, counts, servo integers, half up and clamp must still be equal."""
    t0 = time.time()
    code, out = run_node([MAKE_GOLDEN, '--check', '--cross', rel(RUNTIME)], timeout=120)
    head = next((s for s in out if s.startswith('golden.json: ')), '')
    same = head.startswith('golden.json: same as a fresh build')
    diff = head.startswith('golden.json: DIFFERENT from a fresh build')
    cross = next((s for s in out if s.startswith('cross-check')), '')
    m = re.search(r'(\d+) ticks, servo mismatches (\d+), max output diff (\S+)', cross)
    ok = code == 0 and same and m is not None and m.group(2) == '0'
    t = re.search(r'(\d+) tick floats within tolerance \((\d+) bit for bit\); (max diff .*)$', head)
    if 'byte for byte' in head:
        built = 'a fresh build from the live train/ref/forward-walk.js gives golden.json byte for byte (max diff 0)'
    elif t:
        built = ('a fresh build from the live train/ref/forward-walk.js matches golden.json: shas, counts, servo integers, half up and '
                 'clamp equal; tick floats within tolerance (%s of %s bit for bit), %s' % (t.group(2), t.group(1), t.group(3)))
    else:
        built = head
    if ok:
        rep.line(True, 'golden build', '%s; its %s ticks through the served policy-residual.mjs: %s servo mismatches, max output diff %s (%.1f s)'
                 % (built, m.group(1), m.group(2), m.group(3), time.time() - t0))
        return
    items = []
    if same:
        items.append(built)
    elif diff:
        items.append('golden.json is not what make_golden.mjs builds from train/ref/forward-walk.js now (%s); '
                     'one of them was edited (the truth files line names it)' % head[len('golden.json: DIFFERENT from a fresh build: '):])
    else:
        err = next((s.strip() for s in out if 'Error' in s), None) or ' | '.join(s.strip() for s in out[-3:])
        err = err[5:] if err.startswith('FAIL ') else err
        items.append('make_golden.mjs stopped before comparing (exit %d): %s' % (code, err))
    if m and m.group(2) != '0':
        items.append('its %s ticks through the served policy-residual.mjs: %s servo mismatches' % (m.group(1), m.group(2)))
    elif same and not m:
        items.append('the replay through policy-residual.mjs did not run (exit %d)' % code)
    rep.line(False, 'golden build', '; '.join(items) or 'make_golden.mjs exit %d' % code)


def check_golden_py(rep):
    r = subprocess.run([sys.executable, '-B', GOLDEN_PY], capture_output=True, text=True, cwd=ROOT, timeout=300)
    lines = r.stdout.splitlines()
    runs = [s for s in lines if s.startswith('run ')]
    mis = [int(x) for s in runs for x in re.findall(r'servo mismatches (\d+)', s)]
    shifts = [int(x) for s in runs for x in re.findall(r'servo shift mismatches (\d+)', s)]
    change = [float(x) for s in runs for x in re.findall(r'inputs/outputs change (\S+),', s)]
    din = [(float(x), y) for s in runs for x, y in re.findall(r'inputs max diff (\S+) \(allowed (\S+)\)', s)]
    dout = [(float(x), y) for s in runs for x, y in re.findall(r'outputs max diff (\S+) \(allowed (\S+)\)', s)]
    extra = [s for s in lines if s.startswith('half up') or s.startswith('clamp')]
    ok = r.returncode == 0 and 'GOLDEN PASS' in r.stdout
    trims = ('zero trims change no input or output' if change and max(change) == 0 else
             'zero trims change an input or output by up to %s' % (max(change) if change else '?'))
    tail = ('half up and clamp PASS' if extra and all(s.endswith('PASS') for s in extra) else
            'half up and clamp: %d of %d PASS' % (sum(s.endswith('PASS') for s in extra), len(extra)))
    diffs = ('inputs max diff %.1e (allowed %s), outputs %.1e (allowed %s)' % (max(din)[0], din[0][1], max(dout)[0], dout[0][1])
             if din and dout else 'no max diff printed')
    rep.line(ok, 'golden (env.py)', 'the trainer\'s own frame and servo code on the same %d runs: %d servo mismatches; %s; %s, servo shift mismatches %d; %s'
             % (len(runs), sum(mis), diffs, trims, sum(shifts), tail) + ('' if ok else '. golden_replay.py says:\n' + r.stdout + r.stderr))


def check_model(rep, stock):
    m = mujoco.MjModel.from_xml_string(stock['xml'])
    fp = model_fingerprint(m)
    rep.line(fp == MODEL_FP, 'model', 'body.xml compiles in mujoco %s to %s (fingerprint %s of %d fields, expected %s); %d bodies, %d joints, %d actuators, %.1f g'
             % (mujoco.__version__, 'the proven stock model' if fp == MODEL_FP else 'a model that is not the proven stock model',
                fp[:8], len(FP_FIELDS), MODEL_FP[:8], m.nbody, m.njnt, m.nu, 1000 * m.body_subtreemass[1]))
    return m


def check_knobs(rep, stock):
    rows = []
    E.selftest(stock, verbose=False, rows=rows)
    model = [r for r in rows if r[2] not in ('inputs', '-')]
    noise = [r for r in rows if r[2] == 'inputs']
    servo = [r for r in rows if r[2] == '-']
    mbad = ['%s %s' % (r[0], r[1]) for r in model if not r[3]]
    nbad = [r[1] for r in noise if not r[3]]
    sbad = [r[1] for r in servo if not r[3]]
    text = '%d of %d knobs change their model or env field (both profiles)%s, %d of %d noise knobs change the inputs%s; ' % (
        sum(r[3] for r in model), len(model), ' (not: %s)' % ', '.join(mbad) if mbad else '',
        sum(r[3] for r in noise), len(noise), ' (not: %s)' % ', '.join(nbad) if nbad else '')
    text += ('servo path: A1 formula, half up, trims change no input' if servo and not sbad else
             'servo path: %d of %d PASS (FAIL: %s)' % (len(servo) - len(sbad), len(servo), ', '.join(sbad) or 'no servo rows'))
    rep.line(not (mbad or nbad or sbad) and bool(servo), 'randomization', text)
    return servo


def check_baseline(rep, stock):
    t0 = time.time()
    s = summary(episodes(stock, None, BASELINE['episodes'], 'bench', rhythm=stock['seeds']['forward']))
    ver = mujoco.__version__
    want = BASELINE['mean_cm'].get(ver, BASELINE['mean_cm']['4.0.1'])
    ok = s['falls'] == 0 and abs(s['mean'] - want) <= BASELINE['tol_cm']
    rep.line(ok, 'stock rhythm sim', 'rhythm only, %d episodes of 10 s (bench floor): %.2f cm per 10 s (median %.2f), %d falls, drift %.1f cm; '
             'recorded %.2f (mujoco %s), allowed +-%.1f, 0 falls (%.0f s)'
             % (s['n'], s['mean'], s['median'], s['falls'], s['drift'], want, ver if ver in BASELINE['mean_cm'] else '4.0.1',
                BASELINE['tol_cm'], time.time() - t0))


def check_other_body(rep, folder, stock, stock_model):
    name = os.path.basename(folder)
    probs, facts = [], []
    try:
        b = E.load_body(folder)
    except Exception as e:  # noqa: BLE001
        msg = str(e).replace(ROOT + os.sep, '')
        if 'does not match the sha256' in msg:
            msg += '; after editing body.xml run: python train/gb.py body stamp ' + name
        rep.line(False, 'body ' + name, msg)
        return
    facts.append('"%s", body hash %s' % (b['json']['name'], b['sha256'][:8]))
    wa, ws = dict(b['wiring']), dict(stock['wiring'])
    wa.pop('sim_xml')
    ws.pop('sim_xml')
    if canon.canonical_string(wa) != canon.canonical_string(ws):
        probs.append('wiring differs from stock (only sim_xml may change; new wiring is not supported yet)')
    else:
        facts.append('wiring = stock')
    if canon.canonical_string(b['json'].get('capabilities')) != canon.canonical_string(stock['json'].get('capabilities')):
        probs.append('capabilities differ from stock')
    if b['json']['id'] == stock['json']['id']:
        probs.append('id is the stock id; use gb.py body new')
    try:
        m = mujoco.MjModel.from_xml_string(b['xml'])
    except Exception as e:  # noqa: BLE001
        rep.line(False, 'body ' + name, 'body.xml does not compile: %s' % e)
        return
    diff = [f for f in STRUCTURE if _get(m, f).shape != _get(stock_model, f).shape or not np.array_equal(_get(m, f), _get(stock_model, f))]
    if names(m) != names(stock_model):
        diff.insert(0, 'names')
    if diff:
        probs.append('body.xml must keep the stock structure (same bodies, joints, axes, geoms, sites and actuators, in order); '
                     'differs in: ' + ', '.join(diff))
    else:
        changed = [f for f in FP_FIELDS if f not in STRUCTURE and
                   (_get(m, f).shape != _get(stock_model, f).shape or not np.array_equal(_get(m, f), _get(stock_model, f)))]
        facts.append('numbers changed: %s; %.1f g' % (', '.join(changed) or 'none', 1000 * m.body_subtreemass[1]))
        ok_leg, leg = leg_check(b)
        facts.append('leg check ' + ('PASS' if ok_leg else 'FAIL'))
        if not ok_leg:
            probs.append(leg)
    rep.line(not probs, 'body ' + name, ', '.join(facts) + ('' if not probs else '; ' + '; '.join(probs)))


def cmd_check(a):
    rep = Report()
    print('gb.py check (offline)')
    check_packages(rep)
    major, txt = node_version()
    rep.line(major is not None and major >= 18, 'node', '%s (Node 18 or newer needed)' % txt)
    truth_ok = check_truth(rep)
    try:
        stock = E.load_body(STOCK_DIR)
    except Exception as e:  # noqa: BLE001
        rep.line(False, 'stock body', str(e).replace(ROOT + os.sep, ''))
        return finish(rep)
    check_hashes(rep, stock)
    check_seed_link(rep, stock)
    check_golden(rep)
    check_golden_build(rep)
    check_golden_py(rep)
    stock_model = check_model(rep, stock)
    ok, txt = leg_check(stock)
    rep.line(ok, 'leg check (sim)', txt)
    ok, txt = rest_frame(stock)
    rep.line(ok, 'rest frame', txt)
    check_knobs(rep, stock)
    check_baseline(rep, stock)
    for d in body_folders():
        if os.path.abspath(d) != os.path.abspath(STOCK_DIR):
            check_other_body(rep, d, stock, stock_model)
    if not truth_ok:
        print('NOTE truth files were edited: the results above may not mean what they say.')
    return finish(rep)


def finish(rep):
    if rep.fails:
        print('check: %d of %d FAIL (%s)' % (len(rep.fails), rep.n, ', '.join(rep.fails)))
        return 1
    print('check: all %d PASS' % rep.n)
    return 0


# ---------------------------------------------------------------- tune, qr, seed

def parity_walk(path, body_dir, quiet=False):
    code, out = run_node([PARITY, 'walk', path, '--body', body_dir])
    for s in out:
        if not quiet or s.startswith('FAIL'):
            print('  ' + (s if s.startswith('parity:') else 'parity: ' + s))
    return code == 0


def cmd_tune(a):
    body = E.load_body(a.body)
    seed = scaled_seed(body['seeds']['forward'], a.tempo, a.stride, a.stance, a.duty)
    probs = door_problems(seed)
    if probs:
        for p in probs:
            print('FAIL ' + p)
        return 1
    walk = rhythm_walk(body, seed, {'how': 'tune', 'tempo': a.tempo, 'stride': a.stride, 'stance': a.stance,
                                    'duty': a.duty, 'from': 'seeds.json forward'})
    set_aside(a.out, json_bytes(walk))
    write_json(a.out, walk)
    st = body['seeds']['forward']
    print('wrote %s (%d bytes): tempo %.3f Hz (stock %.3f), stride %g deg (stock %g), stance %g deg (stock %g), duty %g (stock %g), zero correction'
          % (rel(a.out), os.path.getsize(a.out), seed['hz'], st['hz'], seed['amplitude'], st['amplitude'],
             seed['height'], st['height'], seed['duty'], st['duty']))
    ok = parity_walk(a.out, body['folder'], quiet=True)
    print('PASS file shape, door bounds and body stamp (parity.mjs walk)' if ok else 'FAIL parity.mjs walk refused the file')
    ref, old = stock_rows(body)
    rows = [ref, ('your walk', body, walk)] + ([old] if old else [])
    compare(rows, a.episodes, floor_list(a.profile), [(1, 0)] + ([(1, 2)] if old else []))
    print('next: python train/gb.py qr   (link for the phone), or python train/gb.py eval for more episodes')
    return 0 if ok else 1


def seed_link(seed, body_sha, sha_hex=SEED_SHA_HEX, name=None):
    """The Try my walk link for a rhythm (train/SEED-LINK.md): body_sha is the first 16 hex of the body hash; name
    (a custom body's, from link_name) is the only optional key."""
    payload = {'tempo': seed['hz'], 'stride': seed['amplitude'], 'stance': seed['height'], 'duty': seed['duty'],
               'body_sha': body_sha[:sha_hex]}
    if name is not None:
        payload['name'] = name
    return TESTER_URL + '#seed=' + base64.urlsafe_b64encode(canon.canonical_bytes(payload)).rstrip(b'=').decode('ascii'), payload


def link_name(body):
    """The name a link carries: None for the stock body (stock links stay minimal); for any other body its body.json
    name, without control characters, cut to SEED_NAME_MAX characters as JavaScript counts them (UTF-16) and trimmed."""
    if is_stock(body):
        return None
    name = re.sub(r'[\x00-\x1f\x7f]', '', str(body['json'].get('name') or ''))
    while len(name.encode('utf-16-le')) // 2 > SEED_NAME_MAX:
        name = name[:-1]
    return name.strip() or None


def page_label(body, name):
    """What the Try my walk page shows for a link (residual-v1.js label)."""
    if is_stock(body):
        return 'Trained for ' + body['json']['name']
    return 'Trained for %s (custom body)' % name if name else 'Trained for a custom body (%s)' % body['sha256'][:SEED_SHA_HEX]


def tester_note():
    if not TESTER_LIVE:
        print('NOTE the Try my walk page %s is not live yet, so the builder cannot load this walk on the robot. '
              'Keep the file and tell the builder that; do not give them the phone steps.' % TESTER_URL)


def cmd_qr(a):
    if not os.path.isfile(a.file):
        print('FAIL no file %s (python train/gb.py tune writes my-walk.json)' % a.file)
        return 1
    walk, raw = read_walk(a.file)
    folder = body_for_walk(walk, raw)
    if not folder:
        print('FAIL the walk is not stamped for any body folder in body/')
        return 1
    if not rhythm_only(walk):
        print('FAIL this walk has a trained correction; a link only carries a rhythm. Send the file itself and pick or paste it on %s' % TESTER_URL)
        tester_note()
        return 1
    s = walk['contract']['seed']
    probs = door_problems(s, walk['contract'].get('res_deg'))
    if s.get('dir') != 1:
        probs.append('the link only carries forward rhythms (dir 1)')
    if probs:
        for p in probs:
            print('FAIL ' + p)
        return 1
    body = E.load_body(folder)
    name = link_name(body)
    url, payload = seed_link(s, body['sha256'], name=name)
    print('Try my walk link for %s (body "%s", body hash %s):' % (rel(a.file), body['json']['name'], body['sha256']))
    print(url)
    print('it carries %s' % canon.canonical_string(payload))
    if name is not None and name != body['json']['name']:
        print('NOTE the link carries the body name as "%s": at most %d characters, no control characters' % (name, SEED_NAME_MAX))
    print('the page shows: %s' % page_label(body, name))
    try:
        import qrcode
    except ImportError:
        print('(no QR code: qrcode is not in this venv. Run the pip install line of AGENTS.md step 1 again.)')
        tester_note()
        return 0
    q = qrcode.QRCode(border=1)
    q.add_data(url)
    q.make(fit=True)
    try:
        if hasattr(sys.stdout, 'reconfigure') and (sys.stdout.encoding or '').lower().replace('-', '') != 'utf8':
            sys.stdout.reconfigure(encoding='utf-8')   # Windows consoles default to cp1252, which has no block characters
        q.print_ascii(invert=True)
    except (UnicodeEncodeError, ValueError, OSError):
        svg = os.path.join(ROOT, 'my-walk-qr.svg')
        import qrcode.image.svg
        qrcode.make(url, image_factory=qrcode.image.svg.SvgPathImage).save(svg)
        print('(this terminal cannot draw the QR code; it is saved as %s: open it and scan it with the robot\'s phone)' % rel(svg))
    tester_note()
    return 0


def floats(s):
    return [float(v) for v in s.split(',') if v.strip()]


def seed_goal(a, floors, ref, old):
    """(goal text, dist) for ranking rhythms; dist(sm) is a tuple, smaller is better. ref = the stock walk on this
    body, old = the stock walk on the stock body (None on the stock body), both {floor: summary}.
    (None, FAIL text) when the goal cannot work on this body."""
    rank = floors[0]
    if a.beat_old:
        if old is None:
            return None, '--beat-old is for a changed body (add --body body/NAME); on the stock body use --target-pct'
        goal = ('beating your old robot (%s): fewest ways it is worse (shorter, or more sideways drift per cm forward, '
                'on either floor), then the farthest against it on its weaker floor'
                % ', '.join('%s %.1f cm per 10 s' % (FLOOR[f], old[f]['mean']) for f in floors))

        def sideways(sm, f):
            return sm[f]['drift'] / sm[f]['mean'] if sm[f]['mean'] > 0 else float('inf')

        def dist(sm):
            worse = sum(sm[f]['mean'] < old[f]['mean'] for f in floors) + sum(sideways(sm, f) > sideways(old, f) for f in floors)
            return (worse, -min(sm[f]['mean'] / old[f]['mean'] for f in floors))
        return goal, dist
    if a.target_pct is not None:
        # A percent of the stock walk on each floor, so the rough floor counts as much as the bench floor.
        low = [f for f in floors if ref[f]['mean'] <= 0]
        if low:
            return None, ('the stock walk goes %s on this body, so a percent of it means nothing. Use --target-cm%s.'
                          % (' and '.join('%.1f cm per 10 s on the %s floor' % (ref[f]['mean'], FLOOR[f]) for f in low),
                             ' or --beat-old' if old else ''))
        target = {f: ref[f]['mean'] * a.target_pct / 100 for f in floors}
        goal = 'closest to %g%% of the stock walk on %s (%s cm per 10 s%s)' % (
            a.target_pct, 'each floor' if len(floors) > 1 else 'the %s floor' % FLOOR[rank],
            ', '.join('%s %.1f' % (FLOOR[f], target[f]) for f in floors), '; the gaps on the two floors added' if len(floors) > 1 else '')

        def dist(sm):
            return (sum(abs(sm[f]['mean'] - target[f]) for f in floors),)
        return goal, dist
    if a.target_cm is not None:
        def dist(sm):
            return (abs(sm[rank]['mean'] - a.target_cm),)
        return 'closest to %g cm per 10 s on the %s floor' % (a.target_cm, FLOOR[rank]), dist

    def dist(sm):
        return (-sm[rank]['mean'],)
    return 'farthest on the %s floor' % FLOOR[rank], dist


def seed_key(dist, floors):
    """Fewest falls on all floors, then the goal, then the least drift."""
    return lambda sm: (sum(sm[f]['falls'] for f in floors),) + dist(sm) + (sum(sm[f]['drift'] for f in floors),)


def knobs_text(k):
    t, s, h, d = k
    return 'tempo %g stride %g stance %g%s' % (t, s, h, '' if d == 1 else ' duty %g' % d)


CONFIRM_TOP = 3


def cmd_seed(a):
    body = E.load_body(a.body)
    st = body['seeds']['forward']
    floors = floor_list(a.profile)
    combos = [(t, s, h, d) for t in floats(a.tempo) for s in floats(a.stride) for h in floats(a.stance) for d in floats(a.duty)]
    ref_row, old_row = stock_rows(body)
    if a.beat_old and not old_row:
        print('FAIL ' + seed_goal(a, floors, None, None)[1])
        return 1
    rows, outside, t0 = [], 0, time.time()
    print('searching %d rhythms x %d episodes on each of: %s...' % (len(combos), a.episodes, ', '.join(FLOOR_TEXT[f] for f in floors)), flush=True)
    ref = {f: summary(episodes(body, ref_row[2], a.episodes, f)) for f in floors}
    old = {f: summary(episodes(old_row[1], old_row[2], a.episodes, f)) for f in floors} if old_row else None
    for k in combos:
        seed = scaled_seed(st, *k)
        if door_problems(seed):
            outside += 1
            continue
        rows.append((k, seed, {f: summary(episodes(body, None, a.episodes, f, rhythm=seed)) for f in floors}))
    for label, sm in [(ref_row[0], ref)] + ([(old_row[0], old)] if old else []):
        print('%s: %s' % (label, '; '.join('%s floor %.1f cm per 10 s, %d/%d falls, drift %.1f'
                                            % (FLOOR[f], sm[f]['mean'], sm[f]['falls'], sm[f]['n'], sm[f]['drift']) for f in floors)))
    if not rows:
        print('FAIL none of the %d rhythms is inside the door bounds (tempo 0.3 to 3 Hz, stance and stride each more than 0 '
              'and combined at most 80 degrees, duty 0.3 to 0.7)' % len(combos))
        return 1
    goal, dist = seed_goal(a, floors, ref, old)
    if goal is None:
        print('FAIL ' + dist)
        return 1
    key = seed_key(dist, floors)
    rows.sort(key=lambda r: key(r[2]))
    print('best %d of %d (%.0f s%s): fewest falls on %s first, then %s'
          % (min(a.top, len(rows)), len(rows), time.time() - t0, '' if not outside else ', %d outside the door bounds skipped' % outside,
             'both floors' if len(floors) > 1 else 'the ' + FLOOR[floors[0]] + ' floor', goal))
    print('  %5s %6s %6s %5s %6s' % ('tempo', 'stride', 'stance', 'duty', 'Hz') +
          ''.join('  %8s %6s %5s' % (FLOOR[f] + ' cm', 'falls', 'drift') for f in floors))
    for (t, s, h, d), seed, sm in rows[:a.top]:
        print('  %5g %6g %6g %5g %6.3f' % (t, s, h, d, seed['hz']) +
              ''.join('  %8.1f %3d/%-2d %5.1f' % (sm[f]['mean'], sm[f]['falls'], sm[f]['n'], sm[f]['drift']) for f in floors))
    print('  (cm per 10 s: mean, minus = backward; drift = sideways cm on that floor. Stock rhythm is tempo 1 stride 1 stance 1 duty 1.)')
    best = max(r[2][floors[0]]['mean'] for r in rows)
    if best <= 0:
        print('no forward rhythm for this body in sim (the best goes %.1f cm per 10 s): check body.xml against the real robot '
              'before training; do not hand back a walk.' % best)
        return 1
    pick = rows[0][0]
    if a.confirm > 0:
        # Neighbouring rhythms can differ a lot after 10 episodes: run the best few again with more episodes and pick from those.
        top = rows[:CONFIRM_TOP]
        print('the best %d again, %d episodes per floor:' % (len(top), a.confirm))
        crow = [ref_row] + [(knobs_text(k), body, rhythm_walk(body, seed, {})) for k, seed, _ in top] + ([old_row] if old_row else [])
        last = len(crow) - 1
        res = compare(crow, a.confirm, floors, [(i, last if old_row else 0) for i in range(1, len(top) + 1)])
        sums = [{f: summary(r[f]) for f in floors} for r in res]
        goal, dist = seed_goal(a, floors, sums[0], sums[last] if old_row else None)
        if goal is not None:   # else keep the sweep's goal
            key = seed_key(dist, floors)
        pick = min(range(len(top)), key=lambda i: key(sums[i + 1]))
        print('best of these by the same goal: %s' % knobs_text(top[pick][0]))
        pick = top[pick][0]
    t, s, h, d = pick
    print('to write it:')
    print('  python train/gb.py tune --tempo %g --stride %g --stance %g%s%s' % (
        t, s, h, '' if d == 1 else ' --duty %g' % d, '' if is_stock(body) else ' --body ' + rel(a.body)))
    return 0


# ---------------------------------------------------------------- train, eval

def write_ticks(path, walk, raw_sha, body, trims, seeds=(11, 22, 33, 44), ticks=250):
    """growbot-simticks/1 lines from env.py (train profile, randomization on) for parity.mjs sim."""
    pol = E.JsonPolicy(walk)
    n = 0
    with open(path, 'w', encoding='utf-8', newline='\n') as out:
        out.write(json.dumps({'format': 'growbot-simticks/1', 'policy_sha256': raw_sha, 'body_sha256': body['sha256'],
                              'trims': trims}) + '\n')
        for ep, sd in enumerate(seeds):
            e = E.GrowBotEnv('walk_fwd', body=body, profile='train', dr=True, seed=sd,
                             config={'rhythm': walk['contract']['seed'], 'res_deg': walk['contract']['res_deg'], 'trims': trims})
            o, _ = e.reset(seed=sd)
            for k in range(ticks):
                g, acc = e.sensed[0]
                act = np.clip(pol(o), -1, 1)
                o2, r, term, trunc, info = e.step(act)
                out.write(json.dumps({'ep': ep, 'k': k, 'gyro': [float(v) for v in g], 'acc': [float(v) for v in acc],
                                      'obs': [float(v) for v in o], 'action': [float(v) for v in act],
                                      'servo': [int(v) for v in info['servo']]}) + '\n')
                n += 1
                o = o2
                if term or trunc:
                    break
    return n


def sim_parity(walk_path, body, ticks, trims=(5, -7)):
    """Replay env.py ticks of this walk through the robot's runtime (parity.mjs sim). 0 mismatches needed."""
    walk, raw = read_walk(walk_path)
    n = write_ticks(ticks, walk, raw, body, list(trims))
    code, out = run_node([PARITY, 'sim', ticks, '--walk', walk_path, '--body', body['folder'], '--tol', '1e-9'])
    tot = next((s for s in out if 'sim total' in s), '')
    m = re.search(r'(\d+) episodes, (\d+) ticks, (\d+) servo mismatches, (\d+) one-degree flips', tot)
    bad = [s for s in out if s.startswith('FAIL')]
    ok = code == 0 and m is not None and m.group(3) == '0' and not bad
    print('%s robot runtime replay (parity.mjs sim): %s episodes, %s ticks from env.py at trims %d,%d, %s servo mismatches, %s one-degree flips'
          % ('PASS' if ok else 'FAIL', m.group(1) if m else '?', m.group(2) if m else n, trims[0], trims[1],
             m.group(3) if m else '?', m.group(4) if m else '?'))
    for s in bad[:5]:
        print('  ' + s)
    return ok


FULL_STEPS = 2000000   # the live walk trained 2,007,040 steps


def mins(s):
    return 'under a minute' if s < 60 else 'about 1 min' if s < 90 else 'about %d min' % round(s / 60)


def full_estimate(run, total_s, steps):
    """How long FULL_STEPS would take on this computer now, from a short run's train.json."""
    try:
        info = load_json(os.path.join(run, 'train.json'))
    except (OSError, ValueError):
        return None
    sp = info.get('speed') or {}
    rate = sp.get('steps_per_s') or steps / max(info.get('wall_s', total_s), 1e-9)
    start = sp.get('first_rollout_s', 0.0) - sp.get('first_rollout_steps', 0) / rate   # starting the workers
    extra = max(0.0, total_s - info.get('wall_s', total_s))                              # this script's own checks
    return max(0.0, start) + FULL_STEPS / rate + extra, rate


def cmd_train(a):
    rhythm_file = None
    if a.rhythm:
        if not os.path.isfile(a.rhythm):
            print('FAIL no file %s (python train/gb.py tune writes my-walk.json)' % a.rhythm)
            return 1
        w, raw = read_walk(a.rhythm)
        folder = body_for_walk(w, raw)
        if not folder:
            print('FAIL %s is not stamped for any body folder in body/' % a.rhythm)
            return 1
        probs = door_problems(w['contract']['seed'])
        if probs:
            print('FAIL ' + '; '.join(probs))
            return 1
        rhythm_file = os.path.abspath(a.rhythm)
        if a.body and os.path.abspath(a.body) != os.path.abspath(folder):
            print('FAIL %s is stamped for %s, not %s' % (a.rhythm, rel(folder), rel(a.body)))
            return 1
    else:
        folder = a.body or STOCK_DIR
    body = E.load_body(folder)
    if not DOOR['res'][0] <= a.res_deg <= DOOR['res'][1]:
        print('FAIL --res-deg must be 1 to 12')
        return 1
    # Training adds at most res_deg degrees to the rhythm: it cannot turn a backward rhythm into a forward walk.
    rhythm = w['contract']['seed'] if a.rhythm else body['seeds']['forward']
    rs = summary(episodes(body, None, 10, 'bench', rhythm=rhythm))
    print('the rhythm alone on the bench floor: %.1f cm per 10 s, %d/%d falls (10 episodes)' % (rs['mean'], rs['falls'], rs['n']))
    if rs['mean'] <= 0 and not a.force:
        print('FAIL the rhythm goes backward on this body, and training cannot fix that. Run python train/gb.py seed%s for a forward '
              'rhythm; if none goes forward, check body.xml against the real robot. --force trains anyway.'
              % ('' if is_stock(body) else ' --body ' + rel(body['folder'])))
        return 1
    run = os.path.join(ROOT, 'runs', 'train-' + time.strftime('%Y%m%d-%H%M%S'))
    tag = canon.sha256_hex({'run': os.path.basename(run), 'body': body['sha256']})[:8]
    cmd = [sys.executable, '-B', os.path.join(HERE, 'ppo.py'), run, '--steps', str(a.steps), '--envs', str(a.envs),
           '--body', body['folder'], '--res-deg', '%g' % a.res_deg, '--id', 'my-walk-' + tag,
           '--chunk', str(min(a.steps, 250000))]
    if rhythm_file:
        cmd += ['--rhythm', rhythm_file]
    print('training %d steps on body "%s" (%s), rhythm from %s, res_deg %g, %d envs; output in %s'
          % (a.steps, body['json']['name'], body['sha256'][:8], rel(rhythm_file) if rhythm_file else 'seeds.json forward',
             a.res_deg, a.envs, rel(run)), flush=True)
    t0 = time.time()
    r = subprocess.run(cmd, cwd=ROOT)
    src = os.path.join(run, 'walk.json')
    if r.returncode != 0 or not os.path.isfile(src):
        print('FAIL training stopped (exit %d)' % r.returncode)
        return 1
    with open(src, 'rb') as f:
        set_aside(a.out, f.read())
    shutil.copyfile(src, a.out)
    walk = read_walk(a.out)[0]
    print('wrote %s (%d bytes) after %.0f s: residual-v1, layers %s, res_deg %g, body stamp %s'
          % (rel(a.out), os.path.getsize(a.out), time.time() - t0, ','.join('%dx%d' % (len(L['W']), len(L['W'][0])) for L in walk['layers']),
             walk['contract']['res_deg'], walk['body']['sha256'][:8]))
    ok = parity_walk(a.out, body['folder'], quiet=True)
    print('PASS file shape, door bounds and body stamp (parity.mjs walk)' if ok else 'FAIL parity.mjs walk refused the file')
    ok = sim_parity(a.out, body, os.path.join(run, 'ticks.jsonl')) and ok
    if a.steps < FULL_STEPS:
        est = full_estimate(run, time.time() - t0, a.steps)
        if est:
            print('%s steps would take %s on this computer now (%s steps per s; longer if other programs get busy)'
                  % ('{:,}'.format(FULL_STEPS), mins(est[0]), '{:,.0f}'.format(est[1])))
    print('next: python train/gb.py eval %s' % ' '.join([rel(a.out)] + ([rel(a.rhythm)] if a.rhythm else [])))
    return 0 if ok else 1


def eval_folder(path, walk, raw, body_arg):
    """(body folder, None) for one walk file, or (None, the FAIL text)."""
    stamp = body_stamp(walk)
    folder = body_for_walk(walk, raw)
    if body_arg:
        bad = body_arg_problem(body_arg)
        if bad:
            return None, bad
        given = E.load_body(body_arg)
        want = canon.file_sha256(os.path.join(folder, 'body.json')) if folder else stamp
        if not (given['sha256'] == want if folder else stamp_matches(walk, given['sha256'])):
            if isinstance(stamp, str) and len(stamp) == SEED_SHA_HEX and given['sha256'].startswith(stamp):
                return None, ('%s is stamped with only the first %d hex of --body %s\'s hash (%s); only a walk built from a '
                              'Try my walk link (train.how "%s") may carry just those. Make the walk again with --body %s.'
                              % (rel(path), SEED_SHA_HEX, rel(body_arg), stamp, SEED_LINK_HOW, rel(body_arg)))
            made = ('is stamped for body hash %s%s' % (str(want)[:8], ' (%s)' % rel(folder) if folder else '')) if want else 'has no body stamp'
            return None, ('%s %s, but --body %s has body hash %s. Make the walk again with --body %s, '
                          'or leave out --body to use the body the walk was made for.'
                          % (rel(path), made, rel(body_arg), given['sha256'][:8], rel(body_arg)))
        folder = given['folder']
    if not folder:
        return None, '%s is not stamped for any body folder in body/ (body.sha256 %s)' % (path, stamp)
    return folder, None


# eval: two files differ clearly only when, on either floor, the paired 95% CI of the distance difference excludes 0
# and the median difference is at least CLEAR_CM, or the falls differ by CLEAR_FALLS or more. Otherwise the smaller
# file wins: a tiny gain is not worth a bigger file.
CLEAR_CM, CLEAR_FALLS = 2.0, 2


def pair_table(la, lb, ra, rb, floors):
    """Prints la minus lb episode by episode (the same seeds), per floor. Returns what clearly differs."""
    n = len(ra[floors[0]])
    print('%s minus %s, the same %d episodes per floor, paired by seed:' % (la, lb, n))
    print('  %-6s %9s   %-19s %9s   %-8s %s' % ('floor', 'mean', 'paired 95% CI', 'median', 'falls', 'clear difference?'))
    clear = []
    for f in floors:
        p = paired(ra[f], rb[f])
        fa, fb = (sum(r['fell'] for r in x[f]) for x in (ra, rb))
        dist = (p['lo'] > 0 or p['hi'] < 0) and abs(p['median']) >= CLEAR_CM
        falls = abs(fa - fb) >= CLEAR_FALLS
        if dist or falls:
            said = 'yes: ' + ' and '.join(w for w, on in (('distance', dist), ('falls differ by %d' % abs(fa - fb), falls)) if on)
        else:
            said = 'no: ' + ('the CI includes 0' if p['lo'] <= 0 <= p['hi'] else '|median| under %.1f cm' % CLEAR_CM)
        clear += ['%s on the %s floor' % (w, FLOOR[f]) for w, on in (('distance', dist), ('falls', falls)) if on]
        print('  %-6s %+6.1f cm   %+6.1f to %+6.1f cm %+6.1f cm   %-8s %s'
              % (FLOOR[f], p['mean'], p['lo'], p['hi'], p['median'], '%d vs %d' % (fa, fb), said))
    print('  (clear = the paired 95%% CI excludes 0 and |median| is at least %.1f cm, or the falls differ by %d or more, on either floor)'
          % (CLEAR_CM, CLEAR_FALLS))
    return clear


def cmd_eval(a):
    files = a.files or [DEFAULT_OUT]
    walks, folder = [], None
    for p in files:
        if not os.path.isfile(p):
            print('FAIL no file %s' % rel(p))
            return 1
        walk, raw = read_walk(p)
        fd, err = eval_folder(p, walk, raw, a.body)
        if err:
            print('FAIL ' + err)
            return 1
        if folder and os.path.abspath(fd) != os.path.abspath(folder):
            print('FAIL eval compares walks for one body at a time: %s is for %s, %s is for %s'
                  % (rel(files[0]), rel(folder), rel(p), rel(fd)))
            return 1
        folder = fd
        walks.append((p, walk))
    body = E.load_body(folder)
    for p, _ in walks:
        print('checking %s with parity.mjs walk:' % rel(p))
        if not parity_walk(p, folder):
            print('FAIL the Try my walk page would refuse %s' % rel(p))
            return 1
    ref, old = stock_rows(body)
    k = len(walks)
    rows = [ref] + [('your walk' if k == 1 else rel(p), body, w) for p, w in walks] + ([old] if old else [])
    pairs = [(i, 0) for i in range(1, k + 1)] + ([(i, k + 1) for i in range(1, k + 1)] if old else [])
    floors = floor_list(a.profile)
    # compare() runs every row on the same episode seeds (bench_seeds), so the files pair episode by episode.
    res = compare(rows, a.episodes, floors, pairs)
    if k > 1:
        diffs = []
        for i in range(1, k + 1):
            for j in range(i + 1, k + 1):
                diffs.append((i, j, pair_table(rows[i][0], rows[j][0], res[i], res[j], floors)))
        if not any(what for _, _, what in diffs):
            small = min(walks, key=lambda x: os.path.getsize(x[0]))[0]
            print('no clear difference: hand back the smaller file (%s)' % rel(small))
        else:
            for i, j, what in diffs:
                if what:
                    print('clear difference between %s and %s (%s): hand back the one with fewer falls, then closer to the goal'
                          % (rows[i][0], rows[j][0], ', '.join(what)))
                else:
                    small = min((walks[i - 1][0], walks[j - 1][0]), key=os.path.getsize)
                    print('no clear difference between %s and %s: of these two, hand back the smaller file (%s)'
                          % (rows[i][0], rows[j][0], rel(small)))
    return 0


# ---------------------------------------------------------------- body new / stamp

NAME_RE = re.compile(r'^[a-z0-9][a-z0-9-]{0,31}$')   # 1 to 32: a #seed= link carries the name (train/SEED-LINK.md)
BATTERY_HOLDER_G = 12.0   # the stock 4xAA holder, inside the body.xml batteries mass
# body new flags. Each one is the new value itself, never a change: (what it is, stock value, the range accepted).
BODY_FLAGS = {'phone_g': ('the phone alone, in grams', 199, 'stock 199', (50, 600)),
              'battery_g': ('the 4 AA cells alone, in grams, without the 12 g holder', 85, 'stock about 85', (0, 300)),
              'leg_mm': ('the total leg length, pivot to foot, in mm', 74, 'stock 74', (34, 154))}


def flag_problem(k, v):
    """The FAIL text for a body new flag value that makes no sense, or None."""
    what, stock, said, (lo, hi) = BODY_FLAGS[k]
    if math.isfinite(v) and lo <= v <= hi:
        return None
    flag = '--' + k.replace('_', '-')
    text = '%s %g is outside %g to %g: %s is %s (%s)' % (flag, v, lo, hi, flag, what, said)
    # The old --leg-mm was a change (+10 = 10 mm longer). Guess that only for a value well below the limit, not for
    # a short leg just under it (33.9 is a leg that is too short, not 33.9 mm longer).
    if k == 'leg_mm' and math.isfinite(v) and v and v < lo - 5 and lo <= stock + v <= hi:
        text += '. For legs %g mm %s than stock, use --leg-mm %g' % (abs(v), 'longer' if v > 0 else 'shorter', stock + v)
    return text


def num(v):
    return ('%.6f' % v).rstrip('0').rstrip('.') or '0'


def geom_line(xml, name):
    """The one line of body.xml that holds <geom name="NAME" .../> (and maybe a comment after it)."""
    found = list(re.finditer(r'^([ \t]*)(<geom name="%s"[^>]*/>)(.*)$' % re.escape(name), xml, re.M))
    if len(found) != 1:
        raise ValueError('body.xml has %d lines for geom %s; edit it by hand' % (len(found), name))
    return found[0]


def geom_attr(tag, k):
    m = re.search(r'\s%s="([^"]*)"' % k, tag)
    if not m:
        raise ValueError('%s has no %s="..."; edit body.xml by hand' % (tag, k))
    return m.group(1)


def edit_geom(xml, name, values, note):
    """Set attributes of one geom and replace the comment on its line with note."""
    m = geom_line(xml, name)
    tag = m.group(2)
    for k, v in values.items():
        tag, n = re.subn(r'(\s%s=")[^"]*(")' % k, lambda g, v=v: g.group(1) + v + g.group(2), tag)
        if n != 1:
            raise ValueError('geom %s has no single %s="..."; edit body.xml by hand' % (name, k))
    return xml[:m.start()] + m.group(1) + tag + '  <!-- %s -->' % note + xml[m.end():]


def body_edits(xml, wiring, a):
    """--phone-g, --battery-g and --leg-mm applied to body.xml text. Returns (xml, what changed)."""
    said = []
    if a.phone_g is not None:
        was = 1000 * float(geom_attr(geom_line(xml, E.PHONE).group(2), 'mass'))
        xml = edit_geom(xml, E.PHONE, {'mass': num(a.phone_g / 1000)},
                        'phone %g g (gb.py body new --phone-g; stock %g g); size 160x74x8 EST' % (a.phone_g, was))
        said.append('phone %g g (was %g g)' % (a.phone_g, was))
    if a.battery_g is not None:
        was = 1000 * float(geom_attr(geom_line(xml, E.BATTERY).group(2), 'mass'))
        total = a.battery_g + BATTERY_HOLDER_G
        xml = edit_geom(xml, E.BATTERY, {'mass': num(total / 1000)},
                        '4xAA cells %g g + %g g holder = %g g (gb.py body new --battery-g; stock %g g); position as stock; '
                        'training randomizes the cells +-14.5 g' % (a.battery_g, BATTERY_HOLDER_G, total, was))
        said.append('batteries %g g = cells %g g + holder %g g (was %g g)' % (total, a.battery_g, BATTERY_HOLDER_G, was))
    if a.leg_mm is not None:
        m = mujoco.MjModel.from_xml_string(xml)
        for leg in sorted(wiring['legs'], key=lambda x: x['output']):
            bid = m.jnt_bodyid[m.joint(leg['sim_joint']).id]
            name = [mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_GEOM, g) for g in range(m.ngeom) if m.geom_bodyid[g] == bid][0]
            tag = geom_line(xml, name).group(2)
            size = [float(v) for v in geom_attr(tag, 'size').split()]
            pos = [float(v) for v in geom_attr(tag, 'pos').split()]
            mass = float(geom_attr(tag, 'mass'))
            if len(size) != 3 or len(pos) != 3 or abs(pos[2] + size[2]) > 1e-9:
                raise ValueError('leg geom %s does not hang from its hinge as in stock; edit body.xml by hand' % name)
            half = a.leg_mm / 2000   # --leg-mm is the whole leg, pivot to foot; the geom is a box of half that length
            new_mass = round(mass * half / size[2], 4)
            xml = edit_geom(xml, name, {'size': ' '.join(num(v) for v in size[:2] + [half]),
                                        'pos': ' '.join(num(v) for v in pos[:2] + [-half]), 'mass': num(new_mass)},
                            'leg %g mm, pivot to foot (gb.py body new --leg-mm %g; stock %g mm); mass scaled by length'
                            % (2000 * half, a.leg_mm, 2000 * size[2]))
            said.append('%s %g mm (was %g mm), %g g (was %g g)' % (name, 2000 * half, 2000 * size[2], 1000 * new_mass, 1000 * mass))
    return xml, said


def stamp_body(dst):
    """Record body.xml's sha256 in body.json. Returns (old sha, new sha, body hash)."""
    p = os.path.join(dst, 'body.json')
    b = load_json(p)
    old = b['wiring']['sim_xml']['sha256']
    new = sha_file(os.path.join(dst, b['wiring']['sim_xml']['file']))
    with open(p, encoding='utf-8') as f:
        text = f.read()
    with open(p, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text.replace(old, new))
    return old, new, canon.sha256_hex(load_json(p))


def cmd_body(a):
    if not NAME_RE.match(a.name) or a.name == 'stock':
        print('FAIL the name must be 1 to 32 lowercase letters, digits or dashes, starting with a letter or digit, not "stock"')
        return 1
    flags = {k: getattr(a, k) for k in BODY_FLAGS if getattr(a, k) is not None}
    if flags and a.action != 'new':
        print('FAIL --phone-g, --battery-g and --leg-mm only work with body new')
        return 1
    for k, v in flags.items():
        bad = flag_problem(k, v)
        if bad:
            print('FAIL ' + bad)
            return 1
    dst = os.path.join(BODY_DIR, a.name)
    stock = load_json(os.path.join(STOCK_DIR, 'body.json'))
    if a.action == 'new':
        if os.path.exists(dst):
            print('FAIL %s already exists' % rel(dst))
            return 1
        if flags:
            with open(os.path.join(STOCK_DIR, 'body.xml'), encoding='utf-8') as f:
                try:
                    xml, said = body_edits(f.read(), stock['wiring'], a)
                except ValueError as e:
                    print('FAIL %s' % e)
                    return 1
        os.makedirs(dst)
        new_id = '%s-%s' % (stock['id'], a.name)
        with open(os.path.join(STOCK_DIR, 'body.json'), encoding='utf-8') as f:
            text = f.read()
        text = text.replace('"id": "%s"' % stock['id'], '"id": "%s"' % new_id, 1)
        text = text.replace('"name": "%s"' % stock['name'], '"name": "%s"' % a.name, 1)
        with open(os.path.join(dst, 'body.json'), 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
        shutil.copyfile(os.path.join(STOCK_DIR, 'body.xml'), os.path.join(dst, 'body.xml'))
        with open(os.path.join(STOCK_DIR, 'seeds.json'), encoding='utf-8') as f:
            text = f.read()
        with open(os.path.join(dst, 'seeds.json'), 'w', encoding='utf-8', newline='\n') as f:
            f.write(text.replace('"body_id": "%s"' % stock['id'], '"body_id": "%s"' % new_id, 1))
        b = load_json(os.path.join(dst, 'body.json'))
        if b['id'] != new_id or b['name'] != a.name or b['wiring'] != stock['wiring']:
            print('FAIL could not write the new body.json')
            return 1
        if not flags:
            print('made %s: id %s, name "%s", body hash %s' % (rel(dst), new_id, a.name, canon.sha256_hex(b)[:8]))
            print('next: edit numbers in %s (masses, sizes, positions; keep every name), then python train/gb.py body stamp %s'
                  % (rel(os.path.join(dst, 'body.xml')), a.name))
            return 0
        with open(os.path.join(dst, 'body.xml'), 'w', encoding='utf-8', newline='\n') as f:
            f.write(xml)
        _, new, h = stamp_body(dst)
        print('made %s: id %s, name "%s"; %s; body.xml sha256 %s stamped, body hash %s'
              % (rel(dst), new_id, a.name, '; '.join(said), new[:8], h[:8]))
        return body_done(dst)
    # stamp
    p = os.path.join(dst, 'body.json')
    if not os.path.isfile(p):
        print('FAIL %s does not exist; run python train/gb.py body new %s first' % (rel(p), a.name))
        return 1
    old, new, h = stamp_body(dst)
    print('%s: body.xml sha256 %s (was %s), body hash now %s. Walks made for the old hash must be made again.'
          % (rel(dst), new[:8], old[:8], h[:8]))
    return body_done(dst)


def body_done(folder):
    """After body new (with flags) or body stamp: the body's check line, then what the change does in sim."""
    rep = Report()
    st = E.load_body(STOCK_DIR)
    check_other_body(rep, folder, st, mujoco.MjModel.from_xml_string(st['xml']))
    if rep.fails:
        return 1
    ref, old = stock_rows(E.load_body(folder))
    print('what the change does in sim: the stock walk on %s beside your old robot' % os.path.basename(folder))
    compare([ref, old], 30, floor_list('both'), [(0, 1)])
    print('next: python train/gb.py check, then add --body %s to seed, tune and train (seed --beat-old aims at your old robot)'
          % rel(folder))
    return 0


# ---------------------------------------------------------------- command line

def main(argv=None):
    ap = argparse.ArgumentParser(prog='gb.py', description='GrowBot walk kit. See AGENTS.md.')
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('check', help='offline checks; every line must say PASS')
    p = sub.add_parser('tune', help='a new rhythm from multipliers on the stock rhythm, no training')
    for k in ('tempo', 'stride', 'stance', 'duty'):
        p.add_argument('--' + k, type=float, default=1.0)
    floors = dict(default='both', choices=['both', 'bench', 'train'],
                  help='both (default) = the bench floor and the rough floor (train); or only one of them')
    p.add_argument('--body', default=STOCK_DIR)
    p.add_argument('--out', default=DEFAULT_OUT, help='default my-walk.json; a different old file there moves to my-walk-prev.json')
    p.add_argument('--episodes', type=int, default=30, help='per floor')
    p.add_argument('--profile', **floors)
    p = sub.add_parser('qr', help='the Try my walk link for a rhythm-only walk')
    p.add_argument('file', nargs='?', default=DEFAULT_OUT)
    p = sub.add_parser('seed', help='rhythm search in sim: each knob takes a list, every combination runs')
    p.add_argument('--tempo', default='0.8,1,1.2')
    p.add_argument('--stride', default='0.8,1,1.2')
    p.add_argument('--stance', default='0.9,1,1.1')
    p.add_argument('--duty', default='1')
    g = p.add_mutually_exclusive_group()
    g.add_argument('--target-cm', type=float, default=None, help='rank by closeness to this distance per 10 s')
    g.add_argument('--target-pct', type=float, default=None,
                   help='rank by closeness to this percent of the stock walk on the same body, on each floor '
                        '(120 = a bit further, 60 = slower)')
    g.add_argument('--beat-old', action='store_true',
                   help='changed body: rank by beating your old robot (the stock walk on the stock body) on both floors: '
                        'farther, and no more sideways drift per cm forward')
    p.add_argument('--episodes', type=int, default=10, help='per floor')
    p.add_argument('--top', type=int, default=5)
    p.add_argument('--confirm', type=int, default=30,
                   help='run the best %d again with this many episodes per floor and pick from those (0 = skip)' % CONFIRM_TOP)
    p.add_argument('--body', default=STOCK_DIR)
    p.add_argument('--profile', **floors)
    p = sub.add_parser('train', help='PPO: learn a correction on top of a rhythm')
    p.add_argument('--steps', type=int, default=FULL_STEPS, help='2000000 = the live walk; 20000 = the smoke test, which prints the time for 2000000')
    p.add_argument('--rhythm', default=None, help='a walk file (from tune) whose rhythm to train on; default the stock rhythm')
    p.add_argument('--res-deg', type=float, default=4)
    p.add_argument('--envs', type=int, default=8)
    p.add_argument('--body', default=None)
    p.add_argument('--out', default=TRAINED_OUT, help='default my-walk-trained.json; a different old file there moves to NAME-prev.json')
    p.add_argument('--force', action='store_true', help='train even if the rhythm goes backward')
    p = sub.add_parser('eval', help='walks beside the stock walk in sim, on both floors')
    p.add_argument('files', nargs='*', help='one or more walk files for the same body (default my-walk.json)')
    p.add_argument('--body', default=None, help='the body folder the walk was made for; must match the walk\'s body stamp')
    p.add_argument('--episodes', type=int, default=50, help='per floor')
    p.add_argument('--profile', **floors)
    p = sub.add_parser('body', help='body new NAME [--phone-g G] [--battery-g G] [--leg-mm MM] | body stamp NAME')
    p.add_argument('action', choices=['new', 'stamp'])
    p.add_argument('name')
    p.add_argument('--phone-g', type=float, default=None, help='the phone alone, in grams (stock 199)')
    p.add_argument('--battery-g', type=float, default=None,
                   help='the 4 AA cells alone, in grams, without the 12 g holder (stock about 85; gb.py adds the holder)')
    p.add_argument('--leg-mm', type=float, default=None,
                   help='total leg length, pivot to foot, in mm (stock 74; 10 mm longer = --leg-mm 84); both legs; '
                        'mass scales with length')
    a = ap.parse_args(argv)
    if a.cmd in ('tune', 'seed', 'train') and a.body:
        bad = body_arg_problem(a.body)
        if bad:
            print('FAIL ' + bad)
            return 1
    return {'check': cmd_check, 'tune': cmd_tune, 'qr': cmd_qr, 'seed': cmd_seed, 'train': cmd_train,
            'eval': cmd_eval, 'body': cmd_body}[a.cmd](a)


if __name__ == '__main__':
    sys.exit(main())
