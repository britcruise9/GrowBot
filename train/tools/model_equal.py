"""Prove two MuJoCo bodies are the same physics apart from names.

Usage: python train/tools/model_equal.py ORIGINAL.xml RENAMED.xml

Both files are compiled with mujoco. Every numeric array and size of the two models
must be bit-for-bit equal, in index order (qpos0, body masses, inertias and positions,
joint axes and ranges, actuator gains, bias and force ranges, geoms, options, ...).
Only the name tables may differ, and each renamed object must keep its index.
Then both models run the same 4 s of servo commands and must give identical states.

The stock rename (RENAMES below) is checked by default: the original Codex body
(growbot_diy_v1_body.xml, sha256 f1285fde...) against body/stock/body.xml.
Exit code 0 = equal.
"""
import hashlib
import sys

import mujoco
import numpy as np

# original name -> new name, per object type. The robot's LEFT leg is sim -Y (actuator 0).
RENAMES = {
    'body': {'right_leg': 'leg_left', 'left_leg': 'leg_right'},
    'joint': {'joint_1': 'joint_left', 'joint_2': 'joint_right'},
    'geom': {'leg_R': 'paddle_left', 'leg_L': 'paddle_right',
             'servo_R': 'servo_case_left', 'servo_L': 'servo_case_right'},
    'actuator': {'servo_1': 'servo_left', 'servo_2': 'servo_right'},
}

OBJ = {
    'body': (mujoco.mjtObj.mjOBJ_BODY, 'nbody'),
    'joint': (mujoco.mjtObj.mjOBJ_JOINT, 'njnt'),
    'geom': (mujoco.mjtObj.mjOBJ_GEOM, 'ngeom'),
    'site': (mujoco.mjtObj.mjOBJ_SITE, 'nsite'),
    'actuator': (mujoco.mjtObj.mjOBJ_ACTUATOR, 'nu'),
    'mesh': (mujoco.mjtObj.mjOBJ_MESH, 'nmesh'),
    'light': (mujoco.mjtObj.mjOBJ_LIGHT, 'nlight'),
    'sensor': (mujoco.mjtObj.mjOBJ_SENSOR, 'nsensor'),
}

# Fields that hold names (or depend only on name length, like nbuffer) and so may differ.
NAME_FIELDS = {'names', 'names_map', 'nnames', 'nnames_map', 'paths', 'npaths', 'nbuffer'}


def is_name_field(k):
    return k in NAME_FIELDS or k.startswith('name_') or k.endswith('_adr_name')


def same(a, b):
    a, b = np.asarray(a), np.asarray(b)
    if a.shape != b.shape or a.dtype != b.dtype:
        return False
    if a.dtype.kind == 'f':
        return a.tobytes() == b.tobytes()  # bit-for-bit, NaN safe
    return np.array_equal(a, b)


def struct_fields(obj):
    out = {}
    for k in dir(obj):
        if k.startswith('_'):
            continue
        try:
            v = getattr(obj, k)
        except Exception:
            continue
        if callable(v):
            continue
        if isinstance(v, (int, float, np.ndarray, np.integer, np.floating)):
            out[k] = v
    return out


def compare_models(m1, m2):
    bad, checked = [], 0
    keys = sorted(set(dir(m1)) | set(dir(m2)))
    for k in keys:
        if k.startswith('_') or is_name_field(k):
            continue
        try:
            v1, v2 = getattr(m1, k), getattr(m2, k)
        except Exception:
            continue
        if callable(v1):
            continue
        if isinstance(v1, (np.ndarray, int, float, np.integer, np.floating)):
            checked += 1
            if not same(v1, v2):
                bad.append(k)
    for sub in ('opt', 'stat', 'vis'):
        s1, s2 = getattr(m1, sub), getattr(m2, sub)
        groups = [(sub, s1, s2)]
        if sub == 'vis':
            groups = [('vis.' + g, getattr(s1, g), getattr(s2, g))
                      for g in ('global_', 'quality', 'headlight', 'map', 'scale', 'rgba')]
        for name, a, b in groups:
            fa, fb = struct_fields(a), struct_fields(b)
            for k in sorted(set(fa) | set(fb)):
                checked += 1
                if k not in fa or k not in fb or not same(fa[k], fb[k]):
                    bad.append(name + '.' + k)
    return checked, bad


def compare_names(m1, m2, renames):
    bad, rows = [], []
    for kind, (obj, count) in OBJ.items():
        n = getattr(m1, count)
        if n != getattr(m2, count):
            bad.append(f'{kind}: count {n} vs {getattr(m2, count)}')
            continue
        rmap = renames.get(kind, {})
        for i in range(n):
            a = mujoco.mj_id2name(m1, obj, i)
            b = mujoco.mj_id2name(m2, obj, i)
            want = rmap.get(a, a)
            if b != want:
                bad.append(f'{kind} {i}: {a!r} -> {b!r}, expected {want!r}')
            if a != b:
                rows.append(f'{kind} {i}: {a} -> {b}')
    for kind, rmap in renames.items():
        obj = OBJ[kind][0]
        for a in rmap:
            if mujoco.mj_name2id(m1, obj, a) < 0:
                bad.append(f'{kind} {a!r} not found in the original')
    return rows, bad


def rollout(m, seconds=4.0):
    d = mujoco.MjData(m)
    mujoco.mj_resetData(m, d)
    d.qpos[2] = 0.12
    states = []
    steps = int(round(seconds / m.opt.timestep))
    for k in range(steps):
        t = k * m.opt.timestep
        # a stroke-like command on both servos, the same in both models by index
        d.ctrl[0] = 0.9 * np.sin(2 * np.pi * 1.8 * t)
        d.ctrl[1] = -0.9 * np.sin(2 * np.pi * 1.8 * t)
        mujoco.mj_step(m, d)
        if k % 50 == 49:
            states.append(np.concatenate([d.qpos, d.qvel, d.sensordata]).copy())
    return np.array(states)


def summary(m):
    """The fields the kit cares about most, for the record."""
    act = [mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_ACTUATOR, i) for i in range(m.nu)]
    jnt = [mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_JOINT, m.actuator_trnid[i, 0]) for i in range(m.nu)]
    side = []
    for i in range(m.nu):
        body = m.jnt_bodyid[m.actuator_trnid[i, 0]]
        side.append('-Y' if m.body_pos[body, 1] < 0 else '+Y')
    return {'nq': m.nq, 'nv': m.nv, 'nu': m.nu, 'nbody': m.nbody, 'ngeom': m.ngeom,
            'actuators': list(zip(range(m.nu), act, jnt, side)),
            'total_mass_kg': float(m.body_subtreemass[1])}


def main(argv):
    if len(argv) != 3:
        print(__doc__)
        return 2
    p1, p2 = argv[1], argv[2]
    for p in (p1, p2):
        print(f'{p}: sha256 {hashlib.sha256(open(p, "rb").read()).hexdigest()}')
    print(f'mujoco {mujoco.__version__}')
    m1 = mujoco.MjModel.from_xml_path(p1)
    m2 = mujoco.MjModel.from_xml_path(p2)
    checked, bad_fields = compare_models(m1, m2)
    rows, bad_names = compare_names(m1, m2, RENAMES)
    r1, r2 = rollout(m1), rollout(m2)
    roll_ok = r1.shape == r2.shape and r1.tobytes() == r2.tobytes()
    print(f'numeric fields compared: {checked}, different: {len(bad_fields)}')
    for k in bad_fields:
        print(f'  DIFFERENT: {k}')
    print('renamed, same index:')
    for r in rows:
        print(f'  {r}')
    for b in bad_names:
        print(f'  NAME PROBLEM: {b}')
    print(f'4 s rollout, {len(r1)} states compared bit for bit: {"same" if roll_ok else "DIFFERENT"}')
    s = summary(m2)
    print(f'renamed model: {s}')
    ok = not bad_fields and not bad_names and roll_ok
    print('PASS: same physics, only names changed' if ok else 'FAIL')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
