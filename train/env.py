"""GrowBot walk trainer env: the body's rhythm (seed) plus a small learned correction (residual-v1).

Reads one body folder (default body/stock): body.json (wiring), body.xml (sim body), seeds.json (rhythms).
Every number the phone computes is done here the same way as the live walk (train/ref/forward-walk.js):

  inputs  30 numbers = 3 frames, newest first. A frame = gyro/5 clipped to +-3 (3), acc/9.81 (3),
          the last 2 outputs, sin and cos of the phase taken BEFORE this tick's advance.
          Sensor delay delays only gyro and acc, as on the phone; phase and last outputs are always current.
  servo   s = round_half_up(90 + trim + sign*gain*joint), clamped to 0..180  (body.json wiring.servo)
  sim leg joint = servo_to_joint_sign * (s - 90 - trim) degrees               (wiring.servo_to_joint_sign)

Trims belong to the phone. In the sim they default to 0 and change nothing: the sim servo horn sits where
the trim says, so any whole-degree trims give the same physics, the same inputs and the same outputs.
Calibration error is a separate random knob (trim_err_deg) added at the joint.

Randomization sets named fields: MjSpec elements by name before compiling (masses, positions, foot size)
and compiled-model rows by name after (friction, servo strength, damping). No XML text is edited.

Started from Codex's seed-first env (09-30), which trained the live forward walk. The random draws keep its
order, so an episode with the same seed replays the 09-30 env exactly (checked 11-29 against an unchanged copy:
same compiled model and the same positions on every tick, in mujoco 3.3.7 and 4.0.1).

  python train/env.py --selftest [--body body/stock]
"""
import hashlib
import math
import os
import sys

import gymnasium as gym
import mujoco
import numpy as np
from gymnasium import spaces

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import canon  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STOCK = os.path.join(ROOT, 'body', 'stock')
EP_SECONDS = 10.0

# Names inside body.xml that the randomization and sensors use. A changed body keeps these names.
PHONE, BATTERY, IMU, FLOOR, BASE = 'phone', 'batteries', 'imu', 'floor', 'base_body'

# Task -> (seed name in seeds.json, reward). walk_back has no proven seed yet: pass rhythm=.
TASKS = {'walk_fwd': 'forward', 'walk_back': None, 'spin_cw': 'spin_right', 'spin_ccw': 'spin_left'}

# Masses and positions are changes from body.xml's own numbers (grams, mm). The rest are absolute.
# 'train' = the ranges the live forward walk was trained with (Codex training-config.json, 09-30:
#           the env defaults with its dr_overrides, expanded contact knobs, mixed floors, slower phones).
# 'bench' = Codex's 'original' benchmark, where the stock rhythm walks about 29.7 cm per 10 s with 0 falls.
TRAIN = dict(
    battery_cells_g=(-14.5, 14.5), battery_holder_g=(-3.0, 3.0), phone_g=(-29.0, 31.0),
    phone_dx_mm=(-5.0, 5.0), battery_dx_mm=(-4.0, 4.0), foot_half_mm=(-4.5, 0.0),
    friction=(0.2, 2.2), torsion=(0.002, 0.05), rolling=(0.02, 0.12), joint_damping=(0.02, 0.06),
    kp=(1.5, 10.0), force=(0.11, 0.30), leg_force_asym=(0.8, 1.2), slew_dps=(450.0, 700.0),
    trim_err_deg=(-5.0, 5.0), act_delay_s=(0.02, 0.16), obs_delay_s=(0.0, 0.12), start_tilt_deg=(-70.0, -45.0),
    drop_prob=0.1, imu_tilt_rad=0.12, gyro_noise=0.08, acc_noise=0.5,
    surface='mixed', rates=(25.0, 25.0, 25.0, 23.4, 22.0))
BENCH = dict(
    battery_cells_g=(-14.5, 14.5), battery_holder_g=(-3.0, 3.0), phone_g=(-29.0, 31.0),
    phone_dx_mm=(-5.0, 5.0), battery_dx_mm=(-4.0, 4.0), foot_half_mm=None,
    friction=(0.4, 1.4), torsion=(0.002, 0.05), rolling=None, joint_damping=None,
    kp=(1.5, 10.0), force=(0.13, 0.30), leg_force_asym=(0.85, 1.15), slew_dps=(450.0, 700.0),
    trim_err_deg=(-4.0, 4.0), act_delay_s=(0.02, 0.12), obs_delay_s=(0.0, 0.08), start_tilt_deg=None,
    drop_prob=0.05, imu_tilt_rad=0.08, gyro_noise=0.05, acc_noise=0.3,
    surface='original', rates=None)
PROFILES = {'train': TRAIN, 'bench': BENCH}
START_TILT_DEG = -60.0      # placed battery end down when start_tilt_deg is None
KV = 0.02                   # servo damping used in training (overrides body.xml kv)
GRID = 4                    # masses and offsets snap to 0.1 g / 0.1 mm, as the 09-30 env did


# ---------------------------------------------------------------- body folder

def load_body(folder=STOCK):
    """body.json + body.xml + seeds.json of one body folder, checked against each other."""
    folder = os.path.abspath(folder)
    body = canon.load(os.path.join(folder, 'body.json'))
    w = body.get('wiring')
    if not w or w.get('contract') != 'residual-v1':
        raise ValueError('body.json has no residual-v1 wiring block')
    xml_path = os.path.join(folder, w['sim_xml']['file'])
    with open(xml_path, 'rb') as f:
        xml = f.read()
    if hashlib.sha256(xml).hexdigest() != w['sim_xml']['sha256']:
        raise ValueError(xml_path + ' does not match the sha256 in body.json (edit both together)')
    seeds = canon.load(os.path.join(folder, 'seeds.json'))
    if seeds.get('body_id') != body['id']:
        raise ValueError('seeds.json is for another body')
    legs = sorted(w['legs'], key=lambda leg: leg['output'])
    if [leg['output'] for leg in legs] != [0, 1]:
        raise ValueError('residual-v1 needs exactly outputs 0 and 1')
    return dict(folder=folder, json=body, sha256=canon.sha256_hex(body), wiring=w, xml=xml.decode('utf-8'),
                seeds=seeds['seeds'], legs=legs)


# ---------------------------------------------------------------- the phone's arithmetic (forward-walk.js)

def round_half_up(x):
    """JavaScript Math.round: halves go up (90.5 -> 91, -0.5 -> 0). Python round() would give 90."""
    r = math.floor(x)
    return r + 1 if x - r >= 0.5 else r


def smooth(t):
    t = max(0.0, min(1.0, t))
    return t * t * (3 - 2 * t)


def frac(x):
    """((x % 1) + 1) % 1 with JavaScript's %, used for the seed and the phase."""
    return math.fmod(math.fmod(x, 1.0) + 1.0, 1.0)


def seed_joints(p, cycle):
    """The rhythm's two joint angles (deg) at this cycle. stroke = the live forward walk."""
    q = frac(cycle)
    if p['mode'] == 'stroke':
        d = p['duty']
        w = -1 + 2 * smooth(q / d) if q < d else 1 - 2 * smooth((q - d) / (1 - d))
        return [p['height'] + p['amplitude'] * w, -p['height'] - p['amplitude'] * w]
    if p['mode'] == 'rhythm':
        s = lambda x: math.sin(2 * math.pi * x)  # noqa: E731
        return [p['height'] + p['amplitude'] * s(q), -p['height'] + p['amplitude'] * s(q + p['phase'] / 360)]
    raise ValueError('unknown seed mode ' + str(p['mode']))


def live_frame(gyro, acc, prev, cycle):
    """One 10-number frame, exactly as Policy.tickBody builds it (phase = cycle before this tick's advance)."""
    ph = 2 * math.pi * frac(cycle)
    c = lambda v: max(-3.0, min(3.0, v))  # noqa: E731
    return [c(gyro[0] / 5), c(gyro[1] / 5), c(gyro[2] / 5), acc[0] / 9.81, acc[1] / 9.81, acc[2] / 9.81,
            float(prev[0]), float(prev[1]), math.sin(ph), math.cos(ph)]


def stack(frames):
    """frames oldest..newest -> the 30 inputs, newest frame first."""
    return np.array([v for f in reversed(frames) for v in f], dtype=np.float64)


def servo_command(joints, trims, wiring):
    """Joint degrees -> the integer servo degrees the phone sends (half up, clamped)."""
    sv = wiring['servo']
    lo, hi = sv['clamp']
    return [min(hi, max(lo, round_half_up(sv['neutral'] + trims[k] + sv['sign'][k] * joints[k] * sv['gain'])))
            for k in range(2)]


def servo_to_q(s, trims, wiring):
    """Servo degrees -> sim joint radians (+ = leg tip toward the battery end). DEV-REVIEW A1:
    with trims 0 this is [radians(90 - s[0]), radians(s[1] - 90)] on the stock body."""
    n, sg = wiring['servo']['neutral'], wiring['servo_to_joint_sign']
    return [sg[k] * math.radians(s[k] - n - trims[k]) for k in range(2)]


def walk_joints(rhythm, cycle, t, out, res_deg, ramp_s):
    """Seed (faded in over ramp_s) plus the correction, after the cycle has advanced. Mirrors tickBody."""
    j, ramp = seed_joints(rhythm, cycle), smooth(t / ramp_s)
    return [j[0] * ramp + res_deg * out[0], j[1] * ramp + res_deg * out[1]]


def mlp(layers, x):
    """The policy file's network, summed in the same order as the phone (bias first, then each input)."""
    x = np.asarray(x, dtype=np.float64)
    for i, (W, b) in enumerate(layers):
        s = b.copy()
        for k in range(W.shape[1]):
            s += W[:, k] * x[k]
        if not np.isfinite(s).all():
            raise ValueError('policy output is not finite')
        x = np.tanh(s) if i < len(layers) - 1 else np.clip(s, -1.0, 1.0)
    return x


class JsonPolicy:
    """obs -> 2 outputs for a residual-v1 walk file (or the live forward walk)."""
    def __init__(self, p):
        self.p = p
        self.layers = [(np.asarray(L['W'], dtype=np.float64), np.asarray(L['b'], dtype=np.float64)) for L in p['layers']]
        if self.layers[0][0].shape[1] != 30 or self.layers[-1][0].shape[0] != 2:
            raise ValueError('residual-v1 needs 30 inputs and 2 outputs')

    def __call__(self, obs):
        return mlp(self.layers, obs)


class LiveWalk:
    """Python twin of forward-walk.js Policy.tickBody for any residual-v1 file, using the env's functions.
    tick(gyro, acc) takes frame() outputs (body frame) and returns servo, outputs, inputs and joints."""
    def __init__(self, p, trims, wiring, hz=25):
        self.net, self.p, self.trims, self.w, self.hz = JsonPolicy(p), p, trims, wiring, hz
        self.rhythm, self.res = p['contract']['seed'], p['contract']['res_deg']
        self.t, self.cycle, self.prev, self.frames = 0.0, 0.0, [0.0, 0.0], None

    def tick(self, gyro, acc):
        f = live_frame(gyro, acc, self.prev, self.cycle)
        self.frames = [f, f, f] if self.frames is None else self.frames[1:] + [f]
        obs = stack(self.frames)
        out = self.net(obs)
        self.cycle += (1 / self.hz) * self.rhythm['hz'] * self.rhythm['dir']
        joints = walk_joints(self.rhythm, self.cycle, self.t, out, self.res, self.w['timing']['ramp_s'])
        servo = servo_command(joints, self.trims, self.w)
        self.prev, self.t = [float(out[0]), float(out[1])], self.t + 1 / self.hz
        return dict(servo=servo, out=out, obs=obs, joints=joints)


# ---------------------------------------------------------------- the sim

class GrowBotEnv(gym.Env):
    """task: walk_fwd | walk_back | spin_cw | spin_ccw.  profile: 'train' | 'bench' | a dict like TRAIN.
    dr=False puts every knob at the middle of its range with no noise.
    config: rhythm (seed dict), res_deg (1..12, default 4), trims ([0, 0]), fixed ({knob: value}),
            actual_hz (fixed control rate), seed_first_reward (default True)."""
    metadata = {'render_modes': []}

    def __init__(self, task='walk_fwd', body=STOCK, profile='train', dr=True, seed=None, config=None):
        self.body = body if isinstance(body, dict) else load_body(body)
        self.w = self.body['wiring']
        self.prof = dict(PROFILES[profile]) if isinstance(profile, str) else dict(profile)
        self.config = dict(config or {})
        if task not in TASKS:
            raise ValueError('unknown task ' + task)
        rhythm = self.config.get('rhythm') or (TASKS[task] and self.body['seeds'][TASKS[task]])
        if not rhythm:
            raise ValueError(task + ' needs a rhythm (no proven seed in seeds.json)')
        self.task, self.dr, self.rhythm = task, dr, dict(rhythm)
        self.hz, self.hist = self.w['control_hz'], self.w['hist']
        self.res = float(self.config.get('res_deg', 4))
        if not 1 <= self.res <= 12:
            raise ValueError('res_deg must be 1..12')
        self.trims = [float(v) for v in self.config.get('trims', [0, 0])]
        if any(not math.isfinite(v) or abs(v) > self.w['servo']['trim_max'] for v in self.trims):
            raise ValueError('trims must be finite and within trim_max')
        self.seed_first = self.config.get('seed_first_reward', True)
        self.fixed = dict(self.config.get('fixed', {}))
        self.actual_hz = float(self.config.get('actual_hz', self.hz))
        self.rng = np.random.default_rng(seed)
        self.observation_space = spaces.Box(-10, 10, (10 * self.hist,), np.float64)
        self.action_space = spaces.Box(-1, 1, (2,), np.float32)
        self.params, self.m = {}, None
        self._base_spec_values()

    def _base_spec_values(self):
        spec = mujoco.MjSpec.from_string(self.body['xml'])
        m = spec.compile()
        self.leg_act = [leg['sim_actuator'] for leg in self.body['legs']]
        self.leg_joint = [leg['sim_joint'] for leg in self.body['legs']]
        if [m.actuator(n).id for n in self.leg_act] != [0, 1]:
            raise ValueError('sim actuators must be in output order (output 0 = actuator 0)')
        for a, j in zip(self.leg_act, self.leg_joint):
            if m.actuator(a).trnid[0] != m.joint(j).id:
                raise ValueError(a + ' does not drive ' + j)
        # the paddle (foot) geoms are the box geoms on each leg's body
        self.feet = [mujoco.mj_id2name(m, mujoco.mjtObj.mjOBJ_GEOM, g) for j in self.leg_joint
                     for g in range(m.ngeom) if m.geom_bodyid[g] == m.jnt_bodyid[m.joint(j).id]]
        self.base0 = dict(phone_x=float(spec.geom(PHONE).pos[0]), phone_m=float(spec.geom(PHONE).mass),
                          batt_x=float(spec.geom(BATTERY).pos[0]), batt_m=float(spec.geom(BATTERY).mass),
                          feet=[float(spec.geom(n).size[0]) for n in self.feet])

    # ---------- random knobs ----------
    def _u(self, k):
        lo, hi = self.prof[k]
        v = self.rng.uniform(lo, hi) if self.dr else 0.5 * (lo + hi)
        if k in self.fixed:
            v = self.fixed[k]
        self.params[k] = float(v)
        return v

    def _build(self):
        P, b0 = self.prof, self.base0
        dm = self._u('battery_cells_g') + self._u('battery_holder_g')
        dphone = self._u('phone_g')
        pdx, bdx = self._u('phone_dx_mm') / 1000, self._u('battery_dx_mm') / 1000
        if not self.dr:
            pdx = self.fixed.get('phone_dx_mm', 0.0) / 1000
            bdx = self.fixed.get('battery_dx_mm', 0.0) / 1000
        spec = mujoco.MjSpec.from_string(self.body['xml'])
        g = spec.geom(BATTERY)
        g.pos[0], g.mass = round(b0['batt_x'] + bdx, GRID), round(b0['batt_m'] + dm / 1000, GRID)
        g = spec.geom(PHONE)
        g.pos[0], g.mass = round(b0['phone_x'] + pdx, GRID), round(b0['phone_m'] + dphone / 1000, GRID)
        if P['foot_half_mm']:
            dfoot = self._u('foot_half_mm') / 1000
            for n, size0 in zip(self.feet, b0['feet']):
                spec.geom(n).size[0] = round(size0 + dfoot, GRID)
        spec.add_sensor(name='gyro', type=mujoco.mjtSensor.mjSENS_GYRO, objtype=mujoco.mjtObj.mjOBJ_SITE, objname=IMU)
        spec.add_sensor(name='acc', type=mujoco.mjtSensor.mjSENS_ACCELEROMETER, objtype=mujoco.mjtObj.mjOBJ_SITE, objname=IMU)
        m = spec.compile()
        mu, tor = self._u('friction'), self._u('torsion')
        m.geom_friction[:, 0] = mu
        m.geom_friction[:, 1] = tor
        kp, f = self._u('kp'), self._u('force')
        for name in self.leg_act:
            asym = self._u('leg_force_asym')
            a = m.actuator(name)
            a.gainprm[0], a.biasprm[1], a.biasprm[2] = kp, -kp, -KV
            a.forcerange[:] = [-f * asym, f * asym]
        if P['rolling']:
            m.geom_friction[:, 2] = self._u('rolling')
            damp = self._u('joint_damping')
            for j in self.leg_joint:
                m.dof_damping[m.jnt_dofadr[m.joint(j).id]] = damp
        self.m, self.d = m, mujoco.MjData(m)
        self.slew = math.radians(self._u('slew_dps'))
        self.trim_err = [math.radians(self._u('trim_err_deg')) for _ in range(2)] if self.dr else \
            [math.radians(self.fixed.get('trim_err_deg', 0.0))] * 2
        self.act_delay = int(round(self._u('act_delay_s') * self.actual_hz))
        self.obs_delay = int(round(self._u('obs_delay_s') * self.actual_hz))
        tilt = self.rng.normal(0, self._noise('imu_tilt_rad'), 3) if self.dr else np.zeros(3)
        self.imu_R = _rot(tilt)
        self.base = m.body(BASE).id

    def _noise(self, k):
        return self.fixed.get(k, self.prof[k])

    def _surface(self, seed):
        """Floor stress tests (uncalibrated contact proxies, not a carpet model). Own random stream."""
        profile = self.fixed.get('surface', self.prof['surface'])
        if profile == 'original':
            return
        rng = np.random.default_rng((int(seed) if seed is not None else int(self.rng.integers(2 ** 31))) ^ 930672)
        if profile == 'mixed':
            profile = rng.choice(['original', 'grippy', 'compliant'], p=[.4, .3, .3])
        self.params['surface_profile'] = str(profile)
        if profile == 'original':
            return
        ranges = {'grippy': [(1.2, 3.), (.02, .12), (.005, .005), (.99, .99)],
                  'compliant': [(1.2, 3.), (.02, .12), (.015, .04), (.7, .95)]}
        mu, tor, tau, imp = [rng.uniform(*r) for r in ranges[profile]]
        fl = self.m.geom(FLOOR)
        fl.priority[0] = 1
        fl.friction[:2] = [mu, tor]
        fl.solref[:] = [tau, 1.]
        fl.solimp[:] = [imp, imp, .01, .5, 2.]
        self.params.update(surface_mu=float(mu), surface_torsion=float(tor), surface_timeconst=float(tau),
                           surface_impedance=float(imp))

    # ---------- episode ----------
    def reset(self, seed=None, options=None):
        if seed is not None:
            self.rng = np.random.default_rng(seed)
        self.params = {}
        if self.prof['rates'] and 'actual_hz' not in self.config:
            # the phone sometimes runs slower than 25 Hz while its clock still counts 1/25 per tick
            self.actual_hz = float(np.random.default_rng(int(seed or self.rng.integers(2 ** 31)) ^ 9503).choice(list(self.prof['rates'])))
        self._build()
        self._surface(seed)
        m, d = self.m, self.d
        self.params['actual_hz'] = float(self.actual_hz)
        yaw = self.rng.uniform(-math.pi, math.pi)
        a = math.radians(START_TILT_DEG if not self.prof['start_tilt_deg'] else
                         (self.rng.uniform(*self.prof['start_tilt_deg']) if self.dr else sum(self.prof['start_tilt_deg']) / 2))
        self.requested_start_tilt = abs(math.degrees(a))
        qa = np.array([math.cos(a / 2), 0, math.sin(a / 2), 0])
        qy = np.array([math.cos(yaw / 2), 0, 0, math.sin(yaw / 2)])
        d.qpos[3:7] = _qmul(qy, qa)
        d.qpos[2] = 0.14
        self.neutral = servo_command([0.0, 0.0], self.trims, self.w)
        self.q_int = servo_to_q(self.neutral, self.trims, self.w)
        self._apply(self.q_int)
        for _ in range(int(1.5 / m.opt.timestep)):
            mujoco.mj_step(m, d)
        self.logic_t, self.physics_steps, self.control_ticks = 0.0, 0, 0
        self.t, self.prev_a = 0.0, np.zeros(2)
        self.cycle = self.rng.uniform(0, 1) * 0  # always 0; the draw keeps the 09-30 env's random order
        self.cmd_q = [list(self.neutral)] * (self.act_delay + 1)
        self.sensed = [self._sense()] * (self.obs_delay + 1)
        f = live_frame(*self.sensed[0], self.prev_a, self.cycle)
        self.frames = [f] * self.hist
        self.start_pos = d.xpos[self.base].copy()
        return self._obs(), {'requested_start_tilt': self.requested_start_tilt}

    def _apply(self, q):
        for k in range(2):
            self.d.ctrl[k] = q[k] + self.trim_err[k]

    def _sense(self):
        """gyro (rad/s) and gravity-including acc (m/s2) in the body frame, as frame() gives them."""
        d = self.d
        g = self.imu_R @ d.sensor('gyro').data
        acc = self.imu_R @ d.sensor('acc').data
        if self.dr:
            g = g + self.rng.normal(0, self._noise('gyro_noise'), 3)
            acc = acc + self.rng.normal(0, self._noise('acc_noise'), 3)
        return [float(v) for v in g], [float(v) for v in acc]

    def _obs(self):
        return stack(self.frames)

    def command(self, a):
        """Advance the rhythm one tick and return (joints, servo) for outputs a. Mirrors tickBody."""
        self.cycle += (1 / self.hz) * self.rhythm['hz'] * self.rhythm['dir']
        j = walk_joints(self.rhythm, self.cycle, self.logic_t, a, self.res, self.w['timing']['ramp_s'])
        return j, servo_command(j, self.trims, self.w)

    def step(self, action):
        a = np.clip(np.asarray(action, dtype=np.float64), -1, 1)
        m, d = self.m, self.d
        self.control_ticks += 1
        target_steps = round(self.control_ticks / self.actual_hz / m.opt.timestep)
        nsub = target_steps - self.physics_steps
        self.physics_steps = target_steps
        dt = nsub * m.opt.timestep
        joints, s = self.command(a)
        if not (self.dr and self.rng.random() < self._noise('drop_prob')):
            self.cmd_q.append(s)
        else:
            self.cmd_q.append(self.cmd_q[-1])   # a lost packet: the servo keeps the last pose
        cmd = self.cmd_q.pop(0)
        target = servo_to_q(cmd, self.trims, self.w)
        p0 = d.xpos[self.base].copy()
        step = self.slew * m.opt.timestep
        for _ in range(nsub):   # the servo's own setpoint moves at its top speed
            for k in range(2):
                self.q_int[k] += max(-step, min(step, target[k] - self.q_int[k]))
            self._apply(self.q_int)
            mujoco.mj_step(m, d)
        self.t += dt
        self.logic_t += 1 / self.hz
        R = d.xmat[self.base].reshape(3, 3)
        fwd = R[:, 2].copy()
        fwd[2] = 0
        n = np.linalg.norm(fwd)
        fwd = fwd / n if n > 1e-6 else np.array([1.0, 0, 0])
        v = (d.xpos[self.base] - p0) / dt
        v[2] = 0
        v_fwd, v_lat = float(v @ fwd), float(abs(v @ np.cross([0, 0, 1], fwd)))
        yaw_rate = float(d.cvel[self.base][2])   # + = counterclockwise seen from above
        tilt = math.degrees(math.acos(max(-1, min(1, R[2, 2]))))
        fell = tilt < 15 or tilt > 115
        da = a - self.prev_a
        if self.task.startswith('walk'):
            sgn = 1 if self.task == 'walk_fwd' else -1
            r = min(2.0, sgn * v_fwd / 0.05) - 0.5 * abs(yaw_rate) - 0.5 * v_lat / 0.05
        else:
            sgn = 1 if self.task == 'spin_ccw' else -1
            r = 2.0 * max(-1.0, min(1.5, sgn * yaw_rate / 0.3)) - 0.3 * max(0.0, math.hypot(*v[:2]) - 0.01) / 0.05
        r += 0.2 - 0.05 * float(da @ da) - 0.02 * float(a @ a)
        if self.seed_first:
            # stay close to the rhythm; a correction must earn its cost (09-30 seed-first reward)
            r -= .20 * float(a @ a) + .08 * float(da @ da)
            r -= .12 * max(0., self.res * float(a[0] - a[1]) / 2) / 4.
            r -= 1.5 * max(0., 30. - tilt) / 15. + .5 * max(0., tilt - 85.) / 15.
            if self.logic_t <= .7:
                r -= .3 * float(a @ a)
            if fell:
                r -= 50
        if fell:
            r -= 30
        self.prev_a = a
        self.sensed = self.sensed[1:] + [self._sense()]
        self.frames = self.frames[1:] + [live_frame(*self.sensed[0], self.prev_a, self.cycle)]
        trunc = self.t >= EP_SECONDS - 1e-8
        info = dict(v_fwd=v_fwd, yaw_rate=yaw_rate, tilt=tilt, fell=fell, z=float(d.xpos[self.base][2]), dt=dt,
                    servo=s, joints=joints)
        return self._obs(), float(r), bool(fell), bool(trunc and not fell), info


def _qmul(a, b):
    w1, x1, y1, z1 = a
    w2, x2, y2, z2 = b
    return np.array([w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2, w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
                     w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2, w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2])


def _rot(a):
    cx, cy, cz = np.cos(a)
    sx, sy, sz = np.sin(a)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    return Rz @ Ry @ Rx


# ---------------------------------------------------------------- scoring one episode

def run_episode(env, policy=None, seed=None):
    """policy(obs) -> 2 outputs (None = rhythm only). Returns distance along the start heading (cm),
    sideways drift (cm), turn (deg), fell, sim seconds and control steps."""
    obs, _ = env.reset(seed=seed)
    R0 = env.d.xmat[env.base].reshape(3, 3).copy()
    h = R0[:, 2].copy()
    h[2] = 0
    if np.linalg.norm(h) < 1e-5:
        h = R0[:, 0].copy()
        h[2] = 0
    h /= np.linalg.norm(h)
    side = np.cross([0, 0, 1], h)
    yaw, steps, zero = 0.0, 0, np.zeros(2)
    while True:
        obs, r, term, trunc, info = env.step(policy(obs) if policy else zero)
        yaw += info['yaw_rate'] * info['dt']
        steps += 1
        if term or trunc:
            break
    disp = env.d.xpos[env.base] - env.start_pos
    return dict(seed=seed, forward_cm=float(100 * disp @ h), lateral_cm=float(100 * disp @ side),
                yaw_deg=math.degrees(yaw), fell=bool(term), seconds=env.t, steps=steps)


# ---------------------------------------------------------------- self-test

MODEL_KNOBS = {   # knob -> the compiled-model field it must change
    'battery_cells_g': 'body_mass', 'battery_holder_g': 'body_mass', 'phone_g': 'body_mass',
    'phone_dx_mm': 'body_ipos', 'battery_dx_mm': 'body_ipos', 'foot_half_mm': 'geom_size',
    'friction': 'geom_friction', 'torsion': 'geom_friction', 'rolling': 'geom_friction',
    'joint_damping': 'dof_damping', 'kp': 'actuator_gainprm', 'force': 'actuator_forcerange',
    'leg_force_asym': 'actuator_forcerange'}
STATE_KNOBS = {'slew_dps': 'slew', 'trim_err_deg': 'trim_err', 'act_delay_s': 'act_delay', 'obs_delay_s': 'obs_delay'}


def selftest(body=STOCK, verbose=True, rows=None):
    """Every knob of both profiles changes the model (or the env state) when moved from its low to its high end;
    the env's servo path gives the A1 formula; trims change no input. rows: a list that receives
    (profile, knob, field, ok) for each check."""
    b = load_body(body) if not isinstance(body, dict) else body
    out = rows if rows is not None else []
    bad = []
    for pname, prof in PROFILES.items():
        for k, field in list(MODEL_KNOBS.items()) + list(STATE_KNOBS.items()):
            if not prof.get(k):
                continue
            lo, hi = prof[k]
            envs = []
            for v in (lo, hi):
                e = GrowBotEnv('walk_fwd', body=b, profile=pname, dr=False, seed=0, config={'fixed': {k: v}})
                e.reset(seed=0)
                envs.append(e)
            if k in MODEL_KNOBS:
                A, B = getattr(envs[0].m, field), getattr(envs[1].m, field)
            else:
                A, B = np.asarray(getattr(envs[0], field), dtype=float), np.asarray(getattr(envs[1], field), dtype=float)
            ok = A.shape == B.shape and not np.array_equal(A, B)
            out.append((pname, k, field, ok))
            if not ok:
                bad.append((pname, k))
    for k, hi in (('gyro_noise', 0.16), ('acc_noise', 1.0), ('imu_tilt_rad', 0.24), ('drop_prob', 1.0)):
        runs = []
        for v in (0.0, hi):
            e = GrowBotEnv('walk_fwd', body=b, profile='train', dr=True, seed=5,
                           config={'fixed': {k: v, 'surface': 'original'}, 'actual_hz': 25})
            o, _ = e.reset(seed=5)
            for _ in range(25):
                o, *_ = e.step(np.zeros(2))
            runs.append(o)
        ok = not np.array_equal(runs[0], runs[1])
        out.append(('train', k, 'inputs', ok))
        if not ok:
            bad.append(('train', k))
    # floor stress test and slow phones
    sol = []
    for v in ('original', 'compliant'):
        e = GrowBotEnv('walk_fwd', body=b, profile='train', dr=False, seed=0, config={'fixed': {'surface': v}})
        e.reset(seed=0)
        sol.append(e.m.geom_solref.copy())
    ok = not np.array_equal(sol[0], sol[1])
    out.append(('train', 'surface', 'geom_solref', ok))
    rates = set()
    for sd in range(12):
        e = GrowBotEnv('walk_fwd', body=b, profile='train', dr=True, seed=sd)
        e.reset(seed=sd)
        rates.add(e.actual_hz)
    ok2 = len(rates) > 1
    out.append(('train', 'rates', 'actual_hz', ok2))
    if not (ok and ok2):
        bad.append(('train', 'surface/rates'))
    # servo path: A1 formula and half up
    w = b['wiring']
    a1 = servo_to_q([100, 80], [0, 0], w) == [math.radians(90 - 100), math.radians(80 - 90)]
    hu = [round_half_up(x) for x in (90.5, 88.5, -0.5, 0.49999999999999994, 179.5)] == [91, 89, 0, 0, 180]
    # trims: same inputs every tick (physics unchanged) and the servo moved by exactly the trims
    ref, trim_ok = None, True
    for trims in ([0, 0], [5, -7], [-12, 10]):
        e = GrowBotEnv('walk_fwd', body=b, profile='bench', dr=True, seed=7, config={'trims': trims})
        o, _ = e.reset(seed=7)
        obs, srv = [o], []
        for k in range(60):
            o, r, term, trunc, info = e.step(np.array([math.sin(k / 3), math.cos(k / 5)]))
            obs.append(o)
            srv.append([info['servo'][0] - trims[0], info['servo'][1] - trims[1]])
        rows = (np.array(obs), np.array(srv))
        if ref is None:
            ref = rows
        elif not (np.array_equal(rows[0], ref[0]) and np.array_equal(rows[1], ref[1])):
            trim_ok = False
    out += [('-', 'servo_to_q A1 formula', '-', a1), ('-', 'round half up', '-', hu), ('-', 'trims change no input', '-', trim_ok)]
    if not (a1 and hu and trim_ok):
        bad.append('servo path')
    if verbose:
        for row in out:
            print('%-6s %-24s %-20s %s' % (row[0], row[1], row[2], 'PASS' if row[3] else 'FAIL'))
        print('body', b['sha256'], 'mujoco', mujoco.__version__)
        print('SELFTEST', 'PASS' if not bad else 'FAIL %s' % bad)
    return not bad


if __name__ == '__main__':
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument('--selftest', action='store_true')
    ap.add_argument('--body', default=STOCK)
    args = ap.parse_args()
    if args.selftest:
        sys.exit(0 if selftest(args.body) else 1)
    ap.print_help()
