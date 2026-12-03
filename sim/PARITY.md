# Web sim parity (12-01)

`node sim/check.mjs --py <kit venv> --live residual-v1.js`: 42 PASS, 0 FAIL. Here the browser means the page's own
`sim.mjs` on the vendored MuJoCo 4.0.1 WASM build, run in Node 24 on an Apple arm64 Mac. Python means `gb.py`'s
`episodes()` (the function `gb.py eval` averages) on native MuJoCo 4.0.1. `--live` was growbot.dev's
`vercel-app/residual-v1.js` at phone-body origin/main f01ab1b2.

## Distance in 10 s and falls: the first 50 bench-floor episodes of `gb.py eval`

| walk (knobs) | Python cm | falls | drift | browser cm | falls | drift | browser minus Python | paired 95% CI | `gb.py eval` rule | chaos cm | ticks |
|---|---:|---:|---:|---:|---:|---:|---:|---|---|---:|---|
| stock rhythm | 30.17 | 0 | 6.17 | 30.13 | 0 | 6.19 | -0.04 | -0.27 to +0.19 | no clear difference | 0.04 | same |
| tempo 0.8, stride 0.8, stance 1 | 11.56 | 0 | 2.58 | 11.60 | 0 | 2.49 | +0.04 | -0.14 to +0.22 | no clear difference | 0.02 | same |
| tempo 1.2, stride 1.2, stance 1.1 | 58.91 | 1 | 8.55 | 58.95 | 1 | 8.76 | +0.05 | -0.62 to +0.71 | no clear difference | 0.02 | same |
| tempo 0.6, stride 1.5, stance 0.9 | 4.42 | 0 | 1.38 | 4.05 | 0 | 1.34 | -0.37 | -0.71 to -0.04 | no clear difference | 0.18 | same |
| tempo 1.5, stride 2, stance 0.9 | 46.50 | 0 | 15.37 | 46.80 | 0 | 14.65 | +0.31 | -0.64 to +1.26 | no clear difference | 0.00 | same |
| tempo 1.37, stride 0.53, stance 0.71 | -12.46 | 0 | 2.37 | -12.31 | 0 | 2.37 | +0.15 | -0.16 to +0.46 | no clear difference | 0.01 | same |
| tempo 1.65, stride 0.6, stance 1.3 | 18.57 | 10 | 2.30 | 18.60 | 10 | 2.30 | +0.03 | -1.08 to +1.13 | no clear difference | 0.68 | same |
| stock walk (live file, learned part), not gated | 30.33 | 0 | 6.03 | 30.37 | 0 | 6.21 | +0.04 | -0.18 to +0.26 | no clear difference | | |

- **Tolerance, set before the first run.** For each rhythm-only walk:
  - browser minus Python is within 1.0 cm on the 50-episode mean, which is half of the 2.0 cm the kit's own baseline allows between MuJoCo versions;
  - falls differ by at most 1, since `gb.py eval` treats 2 or more as a clear difference;
  - `gb.py eval`'s own rule finds no clear difference (a paired 95% CI that excludes 0 together with a median of 2 cm or more, or falls that differ by 2 or more).

  All 7 walks pass. The seventh setting falls 10 times in 50 and was added to test falls.
- **Ticks** (exact). The servo command the servo takes on each tick, after the delay and the lost packets, equals
  `env.py`'s on all 85,360 ticks of the seven walks × 50 episodes.
- **chaos cm** is how far chaos alone moves the 50-episode mean: Python against Python with every friction × (1 + 1e-14).
  Within Python, that nudge moves one episode by up to about 2 cm, which is the size of the browser's per-episode
  differences. The contacts are chaotic, so no two machines can match one episode exactly, and the gate compares
  50-episode results instead. In the independent review, 8 such nudges moved the slow walk's mean by up to 0.34 cm,
  which covers its -0.37 cm.
- **Model.** The first 3 episodes compile to `env.py`'s model in 48 fields, with the largest difference 1.1e-16.
- **Learned part.** The stock walk with its learned part reads its sensors, and its sensor noise comes from the page's
  own seeded stream rather than numpy's, so its row is close but not gated.

## The page scores the first 30 (what a builder sees)

| walk | Python cm | falls | browser cm | falls |
|---|---:|---:|---:|---:|
| stock rhythm | 30.59 | 0 | 30.63 | 0 |
| tempo 0.8, stride 0.8, stance 1 | 12.17 | 0 | 12.13 | 0 |
| tempo 1.2, stride 1.2, stance 1.1 | 61.83 | 0 | 62.06 | 0 |
| tempo 0.6, stride 1.5, stance 0.9 | 4.28 | 0 | 4.03 | 0 |
| tempo 1.5, stride 2, stance 0.9 | 43.68 | 0 | 44.55 | 0 |
| tempo 1.37, stride 0.53, stance 0.71 | -12.13 | 0 | -12.03 | 0 |
| tempo 1.65, stride 0.6, stance 1.3 | 21.78 | 3 | 21.13 | 4 |

In the page itself (Chromium), the tempo 0.8, stride 0.8 walk scored 12.1 cm with 0 falls in 30 tries, in 13 s.

## Files and links (exact)

- For all seven knob settings, the page's `my-walk.json` equals `gb.py tune`'s file. The only difference is
  `train.how`: "web sim" against "tune".
- The page's Try my walk link equals `gb.py qr`'s link, character for character, and `train/seed-link.mjs` reads it back
  into the same walk.
- 400 more knob settings give `gb.py scaled_seed`'s numbers to the last bit (Python's `round` ties to even, matched).
- On 32 walk files, the page accepts exactly what both `parity.mjs walk` and the live page's `validate` accept.
- The sliders hold exactly the 0.05 stops `gb.py tune` takes with the other two knobs at 1: tempo 0.2 to 1.65, stride
  0.05 to 1.75, stance 0.05 to 1.2. Two knobs moved together can still go past the door (stance and stride together at most 80
  degrees); the page then says so and keeps the last walk.
- Outside the gate, the independent review found that 2,557 slider settings on the first, wider sliders all pass the
  live page's `validate`, and every link parses in its `parseSeed` to the same walk.
