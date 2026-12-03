# AGENTS.md: change how a GrowBot walks

> **Human reading this?** Paste this into any AI helper (Claude Code, Codex, Cursor, ChatGPT, or Gemini): "Read AGENTS.md in github.com/britcruise9/GrowBot and help me train a new GrowBot walk. If you have terminal access on my computer, clone the repo and run the steps for me. If you are a normal chat window, act as my guide and walk me through running each command on my computer one step at a time."
>
> **Note for chat AIs without terminal access:** guide the human through each step below one command at a time instead of trying to run commands yourself.

You are an AI agent helping a builder change their GrowBot's walk. Work through the steps in order. Each step says what must be true before you go on.

Everything runs on the builder's computer, from the root of this repo. Nothing is uploaded. The result is one file, `my-walk.json`, which the builder tries on their robot.

## 1. Set up (once)

Needs Node 18 or newer and Python 3.11 or 3.12.

Make the venv. With uv (it fetches Python 3.11 if needed; `--seed` puts pip in the venv):

```
uv venv --seed --python 3.11 .venv
```

Without uv, with a Python 3.11 or 3.12 already installed: `python3.11 -m venv .venv` (Windows: `py -3.11 -m venv .venv`).

Then install, the same way for both:

```
.venv/bin/python -m pip install -r train/requirements.txt
```

Linux: before that line, run `.venv/bin/python -m pip install torch==2.8.0 --index-url https://download.pytorch.org/whl/cpu` (skips about 3 GB of GPU files).
Windows: write `.venv\Scripts\python` wherever this file says `.venv/bin/python`.

Below, `python` means `.venv/bin/python` (Windows: `.venv\Scripts\python`). If Node is not on PATH, set `GB_NODE` to the node command.

## 2. Check the kit

```
python train/gb.py check
```

Pass: every line starts with PASS and the last line says `check: all N PASS` (about 10 seconds). If a line says FAIL, stop, show the builder that line and fix the cause (usually the venv or Node). Never edit the check to make it pass.

## 3. Ask the builder two things

1. Is the robot stock, or did they change the body (longer legs, a heavier phone)? If changed, do step 6 first, and also ask what it does now: falls, slow, turns, or legs stall. On a changed body the sim tables add a `your old robot` row: that is the number to beat.
2. What should change about the walk? Turn the answer into a goal for `seed`: a percent of the stock walk's distance (`--target-pct 120` for "a bit further", `--target-pct 60` for "slower"), or on a changed body `--beat-old` for "walk like before" or "walk well again". Agree a time budget before any training. Tuning takes a few minutes; for training, the smoke test in step 5 prints the time.

Rule: try the rhythm knobs first (step 4). Train (step 5) only if the knobs cannot reach the goal. If the builder asks to train, do step 4, then step 5, and compare both in 5.3.

## 4. Beginner path: change the rhythm, no training

Start with a search for the goal from step 3, here 60 (about 2 minutes; add `--body body/NAME` for a changed body):

```
python train/gb.py seed --target-pct 60
```

It tries 27 rhythms with 10 episodes each, runs its best 3 again with 30 episodes per floor, and prints the `tune` line for the best of those. Run that line. The knobs multiply the stock rhythm (1 = stock):

- `--tempo`: steps per second
- `--stride`: how far the legs swing
- `--stance`: how far the legs lean
- `--duty`: push time (leave it at 1 unless needed)

```
python train/gb.py tune --tempo 0.8 --stride 0.8 --stance 1.0
```

Pass: `PASS file shape, door bounds and body stamp`, then a table of the new walk beside the stock walk in sim on two floors: the bench floor (smooth) and the rough floor (the training floors). It shows distance per 10 s (minus means backward), falls and drift (sideways cm). Show the builder the table. Change the knobs and run again until it fits the goal with no more falls than the stock walk on either floor. Each run moves a different old `my-walk.json` to `my-walk-prev.json`. Limits: tempo 0.3 to 3 steps per second, stance and stride each more than 0 and combined at most 80 degrees, duty 0.3 to 0.7. Tune refuses anything outside them.

Then go to step 7.

## 5. Expert path: search, train, compare

`train` keeps the base rhythm and trains a small neural network on top of it that corrects each leg by up to `--res-deg` degrees (4 by default).

1. Search rhythms (about 2 minutes): `python train/gb.py seed` for the farthest, `--target-pct 120` for 120% of the stock walk, `--target-cm 20` for 20 cm per 10 s, or `--beat-old` on a changed body. Each knob takes a list and every combination runs, so `seed --tempo 1.1,1.2 --stride 1,1.2 --stance 1` is a sweep (no shell loops). It ranks by falls on both floors first, then by the goal: `--target-pct` by the gap to that percent of the stock walk on each floor (bench and rough); `--beat-old` by how many ways it is worse than your old robot (shorter, or more sideways drift per cm forward, on either floor), then by its weaker floor; `--target-cm` and the farthest search on the bench floor. Then it runs its best 3 again with 30 episodes per floor and prints the `tune` command for the best. Run it. That writes `my-walk.json`.
2. Smoke test first: `python train/gb.py train --rhythm my-walk.json --steps 20000`. It prints how long 2,000,000 steps (the live walk) would take on this computer now. Then train: `python train/gb.py train --rhythm my-walk.json`. It writes `my-walk-trained.json` and prints progress with the time left about once a minute. It stops before training if the rhythm goes backward. Pass: `PASS robot runtime replay (parity.mjs sim): ... 0 servo mismatches`.
3. Compare in one run: `python train/gb.py eval my-walk-trained.json my-walk.json`. Every file walks the same episodes (same seeds), so eval shows the difference episode by episode: its mean, paired 95% CI and median, and the falls of each file, per floor. Pass: no more falls than stock and closer to the goal than stock. Follow its last line. It says clear difference only when, on either floor, the paired 95% CI excludes 0 and the median difference is at least 2.0 cm, or the falls differ by 2 or more; otherwise it says `no clear difference: hand back the smaller file (NAME)`, and that is the file to hand back. With three or more files and only some pairs clear, its last lines give one answer per pair: the clear pairs say to hand back the one with fewer falls, then closer to the goal; the others name the smaller of the two.

## 6. A changed body

For a heavier phone, other batteries or longer legs, one command makes the body and stamps it (use any of the three flags together):

```
python train/gb.py body new longlegs --leg-mm 84
python train/gb.py check
```

Each flag is the new value, not a change: `--phone-g` is the phone alone in grams (stock 199), `--battery-g` is the 4 cells alone in grams, without the 12 g holder (stock about 85; gb.py adds the holder), and `--leg-mm` is the total leg length, pivot to foot, in mm (stock 74, so 10 mm longer legs are `--leg-mm 84`; mass scales with length). gb.py refuses a value that makes no sense and says why. For any other change, run `python train/gb.py body new longlegs` without flags, edit the numbers in `body/longlegs/body.xml` with the builder's measurements (masses in kg, sizes and positions in meters), keep every name and the order of everything, then run `python train/gb.py body stamp longlegs` and `check`.

Pass: a `PASS body longlegs` line, including `leg check PASS`, then a table of the stock walk on the new body beside your old robot (`body stamp` prints the same). Tell the builder what it shows. The sim has a smooth bench floor and a rough floor, no wood, tile or carpet: if the table does not show their problem (for example sliding on a wooden floor), say so, and aim to beat the old robot anyway with `seed --beat-old`. Then add `--body body/longlegs` to `tune`, `seed` and `train` (without `--rhythm`). `eval`, `qr` and `train --rhythm` find the body from the walk file. `eval --body body/longlegs` also works, and stops if the walk was made for another body. Walks are stamped with the body: after editing `body.xml` again, run `body stamp` again and make the walks again. A changed body can make the stock rhythm walk very differently, even backward.

If `seed` says no rhythm goes forward, stop and tell the builder the sim body may not match the robot: check the `body.xml` numbers against the real robot.

## 7. Hand back

Run `python train/gb.py qr my-walk.json`. If it prints a NOTE that the Try my walk page is not live, tell the builder the walk cannot be tried on the robot yet and keep the file. Otherwise give the builder `my-walk.json` (or the file that won in step 5) and these steps:

1. Close the GrowBot tab on the robot's phone.
2. Open https://growbot.dev/tester/mywalk.html, connect and do the one-tap leg check.
3. Load the walk one of three ways: pick the file (send it to the phone by email or chat to yourself), paste its text (rhythm-only files are under 1 KB), or open the link from `gb.py qr` (rhythm-only walks; the format is in `train/SEED-LINK.md`).
4. The page shows "Trained for <body name>"; for a changed body, "Trained for <name> (custom body)" (`gb.py qr` prints the line on `the page shows`). Run it on the usual floor, 3 runs of 5 seconds, beside the stock walk.

For a stock-body walk, https://growbot.dev/walk is the other way: pick `my-walk.json` there to watch it in 3D, score it beside the stock walk and, on the robot's own phone, send it straight to the GrowBot app with Send to GrowBot.

Nothing is uploaded, and a test run saves nothing. Keeping the walk is opt-in: after a run that ends upright, the builder may tap "Use this walk in my GrowBot", which saves it on that phone only. For a changed body the page first asks "Only enable if this phone is mounted on <name>". "Reset to stock walk" on the same page undoes it. Sim does not know the floor: carpet and rugs can tip a walk that never falls in sim.

## What you may change

- The rhythm: the `tune` knobs and the `seed` search lists.
- `train --res-deg` from 1 to 12: how many degrees the learned correction may add (the live walk uses 4).
- Reward weights in `GrowBotEnv.step` and the `TRAIN` ranges in `train/env.py`. Leave `BENCH` alone: check and eval measure with it.
- Numbers in `body.xml` of a body made with `body new`.

## What you must not change

- Anything in `body/stock/` (`body.json`, `body.xml`, `seeds.json`, `golden.json`) or `policies/`.
- `train/parity.mjs`, `train/policy-residual.mjs`, `train/canon.py`, `train/canon.mjs`, `train/seed-link.mjs`, `train/ref/`, `train/tools/golden_replay.py`, `train/tools/make_golden.mjs`, `train/tools/canon_cli.mjs`, `train/tools/seed_link_cli.mjs`.
- `gb.py check` and the hashes it pins.
- The `wiring` block of any `body.json`. New wiring (other servos, another phone mount) is not supported yet.

If `check` fails after you edited `train/env.py`, undo the edit.
