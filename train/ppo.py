"""Train a residual-v1 walk with PPO on train/env.py and write it as a walk file.

The settings are the ones that trained the live forward walk (Codex train_seed_first.py, 09-30):
8 envs, n_steps 1024, batch 2048, 5 epochs, learning rate 1e-4, 64x64 tanh, log std -2.5, and the
output layer starts at zero, so before training the walk is exactly the rhythm. The live walk ran 2,007,040 steps.

  python train/ppo.py OUT_DIR --steps 2000000 [--envs 8] [--task walk_fwd] [--body body/stock] [--rhythm my-walk.json]

--rhythm takes the rhythm (contract.seed) from a walk file, for example one written by `gb.py tune`.

Writes OUT_DIR/model.zip, OUT_DIR/walk.json (residual-v1, stamped with the body hash) and OUT_DIR/train.json.
Runs on the CPU. Windows needs the 'spawn' start method, which this script picks by itself.
"""
import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import env as E  # noqa: E402


def mins(s):
    return 'under a minute' if s < 60 else 'about 1 min' if s < 90 else 'about %d min' % round(s / 60)


def progress_callback(total, t_start, every_s=60.0):
    """A progress line after the first rollout, then about once a minute: steps, speed and time left."""
    from stable_baselines3.common.callbacks import BaseCallback

    class Progress(BaseCallback):
        def __init__(self):
            super().__init__()
            self.learn_t = None   # when the first learn() call started collecting
            self.first = None     # (steps, seconds since start) at the end of the first rollout
            self.rate = None      # steps per second after the first rollout (collecting and learning)
            self.shown = None     # (steps, time) of the last progress line

        def _on_training_start(self):
            if self.learn_t is None:
                self.learn_t = time.time()

        def _on_step(self):
            return True

        def _on_rollout_end(self):
            import numpy as np
            now = time.time()
            n, el = self.model.num_timesteps, now - t_start
            if self.first is None:
                self.first = (n, el)
                rate = n / max(now - self.learn_t, 1e-9)
            else:
                self.rate = (n - self.first[0]) / max(el - self.first[1], 1e-9)
                if now - self.shown[1] < every_s:
                    return
                rate = (n - self.shown[0]) / (now - self.shown[1])   # the last minute, so a busier computer shows up
            self.shown = (n, now)
            buf = self.model.ep_info_buffer
            score = ', episode score %.1f (higher is better)' % float(np.mean([e['r'] for e in buf])) if buf else ''
            print('progress: %s of %s steps (%d%%), %s steps per s, %s left%s'
                  % ('{:,}'.format(n), '{:,}'.format(total), 100 * n // total, '{:,.0f}'.format(rate), mins(max(0, total - n) / rate), score), flush=True)

    return Progress()


def make(i, task, body, rhythm, res_deg):
    def f():
        cfg = {'res_deg': res_deg}
        if rhythm:
            cfg['rhythm'] = rhythm
        return E.GrowBotEnv(task, body=body, profile='train', dr=True, seed=9520000 + i * 10000, config=cfg)
    return f


def export(model, body, task, rhythm, res_deg, walk_id, train_info):
    sd = model.policy.state_dict()
    layers = [(sd['mlp_extractor.policy_net.%d.weight' % i], sd['mlp_extractor.policy_net.%d.bias' % i]) for i in (0, 2)]
    layers.append((sd['action_net.weight'], sd['action_net.bias']))
    w = body['wiring']
    return {
        'id': walk_id, 'task': task, 'activation': 'tanh', 'final': 'clip[-1,1]',
        'layers': [{'W': W.cpu().numpy().astype(float).round(7).tolist(), 'b': b.cpu().numpy().astype(float).round(7).tolist()}
                   for W, b in layers],
        'contract': {'version': 'residual-v1', 'control_hz': w['control_hz'], 'hist': w['hist'], 'res_deg': res_deg,
                     'seed': rhythm},
        'body': {'id': body['json']['id'], 'name': body['json']['name'], 'sha256': body['sha256']},
        'train': train_info,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('out')
    ap.add_argument('--steps', type=int, default=2000000)
    ap.add_argument('--envs', type=int, default=8)
    ap.add_argument('--task', default='walk_fwd')
    ap.add_argument('--body', default=E.STOCK)
    ap.add_argument('--res-deg', type=float, default=4)
    ap.add_argument('--seed', type=int, default=952)
    ap.add_argument('--chunk', type=int, default=250000, help='steps between checkpoints (a progress line comes about once a minute)')
    ap.add_argument('--id', default=None)
    ap.add_argument('--rhythm', default=None, help='walk file whose contract.seed is the rhythm to train on')
    a = ap.parse_args()
    t_start = time.time()

    import numpy as np
    import torch
    import mujoco
    from stable_baselines3 import PPO
    from stable_baselines3.common.vec_env import SubprocVecEnv, VecMonitor

    torch.set_num_threads(1)
    body = E.load_body(a.body)
    given = None
    if a.rhythm:
        with open(a.rhythm, 'rb') as f:
            given = E.canon.loads(f.read().decode('utf-8'))['contract']['seed']
    rhythm = E.GrowBotEnv(a.task, body=body, config={'rhythm': given} if given else None).rhythm
    res_deg = int(a.res_deg) if float(a.res_deg).is_integer() else a.res_deg
    os.makedirs(a.out, exist_ok=True)
    start_method = 'spawn' if os.name == 'nt' else 'forkserver'
    venv = VecMonitor(SubprocVecEnv([make(i, a.task, a.body, rhythm, res_deg) for i in range(a.envs)], start_method=start_method))
    model = PPO('MlpPolicy', venv, n_steps=1024, batch_size=2048, n_epochs=5, learning_rate=1e-4, gamma=.99, gae_lambda=.95,
                policy_kwargs={'net_arch': [64, 64], 'activation_fn': torch.nn.Tanh, 'log_std_init': -2.5},
                seed=a.seed, device='cpu', verbose=0)
    with torch.no_grad():   # before any training the walk is exactly the rhythm
        model.policy.action_net.weight.zero_()
        model.policy.action_net.bias.zero_()
    history, t0 = [], time.time()
    progress = progress_callback(a.steps, t_start)
    while model.num_timesteps < a.steps:
        model.learn(min(a.chunk, a.steps - model.num_timesteps), reset_num_timesteps=False, callback=progress)
        el = time.time() - t0
        row = {'steps': model.num_timesteps, 'elapsed_s': round(el, 1), 'steps_per_s': round(model.num_timesteps / el, 1),
               'mean_return': float(np.mean([e['r'] for e in model.ep_info_buffer])) if model.ep_info_buffer else None}
        history.append(row)
        model.save(os.path.join(a.out, 'checkpoint.zip'))
    model.save(os.path.join(a.out, 'model.zip'))
    venv.close()
    info = {'how': 'ppo', 'steps': model.num_timesteps, 'seed': a.seed, 'envs': a.envs, 'profile': 'train',
            'rhythm_from': os.path.basename(a.rhythm) if a.rhythm else 'seeds.json ' + E.TASKS[a.task],
            'mujoco': mujoco.__version__, 'algo': 'PPO stable-baselines3', 'wall_s': round(time.time() - t_start, 1), 'history': history,
            'speed': {'first_rollout_steps': progress.first[0] if progress.first else 0,
                      'first_rollout_s': round(progress.first[1], 1) if progress.first else 0.0,
                      'steps_per_s': round(progress.rate, 1) if progress.rate else None}}
    walk = export(model, body, a.task, rhythm, res_deg, a.id or 'my-%s' % a.task, info)
    with open(os.path.join(a.out, 'walk.json'), 'w') as f:
        json.dump(walk, f, separators=(',', ':'))
    with open(os.path.join(a.out, 'train.json'), 'w') as f:
        json.dump(info, f, indent=1)
    # the walk file must act like the trained network (float64 file vs float32 torch)
    e = E.GrowBotEnv(a.task, body=body, profile='bench', dr=True, seed=4141, config={'actual_hz': 25, 'rhythm': rhythm, 'res_deg': res_deg})
    pol, o, worst = E.JsonPolicy(walk), e.reset(seed=4141)[0], 0.0
    for _ in range(250):
        x = model.predict(o, deterministic=True)[0]
        y = pol(o)
        worst = max(worst, float(np.max(np.abs(np.clip(x, -1, 1) - y))))
        o, r, term, trunc, _ = e.step(y)
        if term or trunc:
            break
    print('WALK_FILE', os.path.join(a.out, 'walk.json'), 'max output diff vs network %.2e' % worst, flush=True)
    print('TRAINING_COMPLETE', flush=True)


if __name__ == '__main__':
    main()
