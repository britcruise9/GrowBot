# The web sim

One static page: watch the live moves, change the forward rhythm with three knobs, score it beside the stock walk,
save `my-walk.json` and get the Try my walk link. No install and no training. It runs the official MuJoCo WebAssembly
build and three.js, both in `vendor/`.

It cannot grow its own wiring: it loads the kit's own files and checks each one by its hash before using it.

| file | checked against |
|---|---|
| `body/stock/body.json` | its body hash must be the one `episodes.json` was drawn for |
| `body/stock/body.xml` | the sha256 in `body.json` |
| `body/stock/seeds.json` | the body id |
| `policies/index.json` and the policy files | each file's sha256 in `index.json`; the forward walk must be the live file (1ad9c42e) |
| `train/policy-residual.mjs` | the served runtime (1c60acef), the same pin as `train/parity.mjs` |
| `app/forward-walk.js`, `app/normal-spin.js`, `app/optional-gyro-bench/runner.mjs` and `baseline-runner.mjs` | pinned in `app.mjs` (the bytes growbot.dev serves on 12-01); only the spins and the no-gyro walk need them |
| `app/growbot_runner.js`, `app/growbot_policy.js`, `app/spin-wire.js`, `app/v3/body.json` | pinned in `app.mjs` (growbot.dev's bytes on 12-01); only the backward walk and the escape spins need them |
| `sim/episodes.json` | `python sim/make_episodes.py --check` |

The classic scripts (`forward-walk.js`, `normal-spin.js`) run the very bytes that were checked. The modules
(`policy-residual.mjs`, `runner.mjs`) are imported by URL after their check, so for those the check proves what the
server serves, not what a cache might hand the import.

## Open it on this computer

```
node sim/serve.mjs
```

Then open http://localhost:8790/sim/ . A browser blocks modules on a `file://` page, so the page needs a server.
Any static server works if it serves `.mjs` as JavaScript and the kit folder as its root.

## What it does

- **Two parts.** "Current GrowBot motions" shows the built-in moves. "Build your own walk" holds the knobs, Score, Load
  and Save, and shows your walk with the stock walk drawn beside it, see-through. `#build` at the end of the address
  opens that part. One Start / Stop button runs a 10 s watch; Start always begins it again from the start.
- **Watch.** All of GrowBot's built-in moves, each on its own served runtime: the stock (forward) walk, the forward
  walk on a phone with no gyro, spin right and spin left, the backward walk, and the escape spin right and left.
  Watch shows one bench episode: the one with the lowest floor friction (0.42), so "Smooth (low friction)" is just that.
- **Floor.** Smooth is the bench floor itself. Carpet is `env.py`'s own stand-in for carpet on its rough floor (the
  'compliant' surface: the floor wins every contact, friction 2.1, torsion 0.07, a softer contact with time constant
  0.0275 s and impedance 0.825, the middle of each of `env.py`'s ranges), on the same episode. `env.py` calls these
  "uncalibrated contact proxies, not a carpet model", and the page says carpet is a rough guess. Carpet is for watching
  only: Score always runs on the smooth floor, the floor the parity gate checks. On the first 30 episodes the stock
  rhythm goes 30.9 cm per 10 s on smooth and 28.5 cm on carpet; tempo 1.2, stride 1.2, stance 1.1 goes 62.1 cm and
  26.4 cm.
  The backward walk and the escape spins are the older legacy-80 moves. The sim hands them what a phone would report
  (rotation rate, gravity and orientation angles, worked out from `body.json`'s phone wiring) and runs them through
  growbot.dev's own `growbot_runner.js` and `spin-wire.js`, as `v3/next.html` does, with the stock kit's calibration
  from `v3/body.json`. **The backward walk has never been benched on this body**: it was trained on an older 65.8 mm
  body and its wiring is unconfirmed (`policies/index.json`), so the page says so when it is chosen. The escape spin's wiring
  was rewired and bench-checked 09-30, on a robot starting from lying flat; the sim starts it standing (the page says so). Neither is part of the parity gate. Editing, the knobs, scoring and training stay
  forward-walk only.
- **Knobs.** Tempo, stride and stance multiply the stock rhythm exactly like `gb.py tune --tempo --stride --stance`.
  Push time (duty) stays at 1. Moving a knob always makes a rhythm-only walk (a zero correction), as `tune` does.
  Letting go of a slider starts the sim over on the new rhythm (no need to scroll back up to Start).
- **Score.** The first 30 bench-floor episodes of `gb.py eval` (the same 30 `gb.py tune` runs), your walk beside the
  live stock walk, with `gb.py eval`'s paired comparison and its "clear difference" rule.
- **Train or load.** A button copies a short prompt for any AI helper (it points the helper at `AGENTS.md` and works
  for coding agents and chat windows alike), and a link opens the README's "Change the walk". Below a thin line: a
  `my-walk.json` (the rules of `train/parity.mjs walk` plus the live Try my walk page's size limits and task
  rule, stock body only) or a Try my walk link (read by `train/seed-link.mjs`). A loaded walk's numbers are where the
  knobs start, push time included.
- **Save.** `my-walk.json` (the file `gb.py tune` writes, with `train.how` "web sim"), and for a rhythm-only walk the
  Try my walk link and its QR code (what `gb.py qr` prints).
- **Send to GrowBot** (only where the page shares an origin with the GrowBot app, as on growbot.dev/walk). On the
  robot's own phone it puts the walk straight into the app, with no file or link: it writes what Try my walk's "Use
  this walk in my GrowBot" writes (`tester/mywalk.html` save()), and `v3/next.html`'s MYWALK runs it on
  its next forward walk. The page finds the app by `HEAD /v3/next.html` and then loads the app's own runtime,
  `/residual-v1.js?v=1129` (the URL next.html and Try my walk load); the button shows only when that runtime is the
  stock body's and its `validate` accepts the walk. It writes one key and clears the others:
  - `gb_custom_policy_v1:b7f7b6e7d8621d673936b6ee11838c7ad2156dbc18ce6ec01e60058d4506e2ea:walk_fwd` = the walk
    file's text, exactly what Download gives (UTF-8, as Try my walk decodes it);
  - `gb_custom_body_v1` removed (a stock-body walk; the web sim has no custom bodies, so it never writes the marker);
  - every other `gb_custom_policy_v1:<sha>:walk_fwd` key removed. Nothing else is read or written.

  "Reset to stock walk" removes all of those, as on Try my walk, and the status line uses Try my walk's words. One
  difference: Try my walk offers "Use this walk" only after a 5 s run on the robot ended upright; Send has no robot
  run before it (the app's own walk guards still hold on every walk).
  To try it on this computer, serve the site copy and a copy of growbot.dev's `vercel-app` on one port:
  `node sim/serve.mjs 8794 SITE APP` (SITE holds `walk/` from `sim/site.mjs`, APP is the `vercel-app` folder, for
  example from `git archive`), then open http://localhost:8794/walk/sim/#build and, after a send,
  http://localhost:8794/v3/next.html.

Not in it: `gb.py`'s rough floor (carpet is watch-only and not checked against Python; Score uses the bench floor
only), changed bodies, training.

## How the sim matches the kit

`train/env.py` draws each episode from numpy's random numbers. The page cannot run those, so
`sim/make_episodes.py` runs `env.py` and writes down what it drew for each of `gb.py eval`'s 50 bench seeds:
battery and phone mass and position, friction, servo strength and speed, delays, the tilted phone, the start pose and
the lost packets. `sim.mjs` builds each episode from those numbers the way `env.py` does (named fields, no XML text
edits) and steps it the same way.

`node sim/check.mjs --py PYTHON [--live residual-v1.js]` is the gate. It proves the page writes `gb.py tune`'s file and `gb.py qr`'s link,
refuses what `parity.mjs walk` or the live page refuses, takes `env.py`'s servo command on every tick (exact), builds the same compiled model as `env.py` (first 3 episodes, to 1e-16), and
compares distance in 10 s and falls over 50 episodes for the stock rhythm and six knob settings (one of them falls
about 10 times in 50). `PARITY.md` has the table.

One episode cannot match exactly across machines: the robot's foot contacts are chaotic, so a difference in the last
bit of one number grows to about 2 cm within a few steps. Python against itself, with every friction times
(1 + 1e-14), differs that much too. So the gate compares what `gb.py eval` reports, the 50-episode results, and
requires: the mean within 1.0 cm, falls within 1, and no clear difference by `gb.py eval`'s own rule.

The live stock walk (with its learned part) also reads its sensors, and its sensor noise comes from a seeded stream
of the page's own, not numpy's. Its row is close too, but it is not part of the gate.

## Files

- `index.html`, `app.mjs`: the page.
- `sim.mjs`: the sim (a twin of `env.py`'s bench floor). `walk.mjs`: walk files, links and the file rules.
  `view.mjs`: the 3D view.
- `episodes.json`, `make_episodes.py`: the episodes. `check.mjs`: the gate. `serve.mjs`: the local server.
- `site.mjs`: copies exactly the files the page loads into one folder and checks every hash (how growbot.dev/walk is
  built).
- `vendor/`: MuJoCo 4.0.1, three.js r170, qrcode-generator 1.4.4, with licences and pins (`vendor/README.md`).
