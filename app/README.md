# app: browser code from growbot.dev (read-only)

A copy of browser code that growbot.dev serves, taken on 2026-12-01 from commit `479ddaab` of the private GrowBot repo (build `5JmzhCaJ7ask`), the build deployed and live that day. 62 of the 67 files copied here match growbot.dev byte for byte. The other five are listed under "Edited comments" below. It is here so you can read how the app works and borrow pieces of it. Paths match the site: `app/v3/visual-memory.js` is [growbot.dev/v3/visual-memory.js](https://growbot.dev/v3/visual-memory.js).

Testers' names, session ids, device ids and internal paths were taken out of the comments on the live site itself on 2026-10-13. No code logic changed.

## Edited comments

Newer comments in five files named testers or pointed at internal notes. In this copy I swapped only that comment text for "a tester", "another tester", "a Discord user", "internal notes", "the safety notes" or "the brand reference". No code changed, so these five files differ from growbot.dev in those comment lines only.

| file | sha256 of the growbot.dev original | lines | what was taken out |
|---|---|---|---|
| `v3/next.html` | `f572db4a3caa70f26e2220636d39da8a89706410e0838c2663581ccd5194db80` | 1638, 1786, 1815, 2593, 6922, 7911, 8150, 11219, 13518, 15189 | testers' names |
| | | 2616, 3960, 4490, 4491, 6949, 7514, 7543, 7639, 8014, 8957, 9005, 12502, 12925, 13054, 13716, 15189, 15210 | internal file paths |
| `v3/prompts.js` | `74a7320fe80ce5ca2ad40c66d773badc7830b125caa2eeab0fb407bb6688ad2e` | 236, 406, 556, 557 | internal file paths |
| `v3/soul.js` | `48d6ae3e42583585c869427c2407435f51453f0af1bebaf74ef1763cacf3c79f` | 53 | an internal file path |
| `v3/bodyvoice.js` | `f7736058e7198ac2f6451e09f9d76117bff08d8ae1141b31e65608e953754a12` | 3, 4 | internal file paths |
| `gb-attr.js` | `fe14b45ccc42bee39cc2931807058425efd18171cd25ccd4011358d9e0f69b04` | 17 | an internal file path |

## Changes since the 2026-11-27 copy

- Updated to today's bytes: `tester/custom.html`, `tester/index.html`, `v3/next.html`, `v3/prompts.js`.
- New: `v3/dream-stage.js`.
- Removed: none. Every file in the last copy is still served. On 2026-12-02 two bench files nothing here loads came out (see "What is not here").
- Solo on for everyone: solo mode (the creature's own goal for when nobody is around, kept in its soul so a reload does not lose it) is now on for every phone (`SOLO_ON=1` in `v3/next.html`). Open the app once with `?solo=0` to keep it off on that phone, or with `?solo=1` to turn it back on.

## Remembered images

The creature can remember what you show it: a person, an object, handwriting, a scene or a place.

- [`v3/visual-memory.js`](v3/visual-memory.js) saves, names, recalls, compares and forgets. Saved views stay on the phone, in the browser's IndexedDB. To check or compare, it sends the saved views and the camera image to the AI model the creature is using.
- [`v3/visual-memory-ui.js`](v3/visual-memory-ui.js) is what you see and hear while it looks.

Both lean on the main app page, [`v3/next.html`](v3/next.html), for the camera, brain and voice. It hands them functions such as `llmCfg`, `saveSoul`, `logEv`, `soulLog`, `soulOwned` and `brainChoice`. Search next.html for `visual-memory` to see how they are loaded and wired in.

## What else is here

- `v3/next.html`: the main app page (the creature, its brain loop, camera, voice and body). Since 2026-11-20 growbot.dev opens it for everyone. Only old links with `?stay=1` or `?claim=` still open the first app (`/v2/`).
- `v3/`: the creature's modules: prompts, soul format, expression, the agent kernel, face tracking, imitation, and `body.json` (the stock body).
- `v3/world-eye.js`: an opt-in, log-only experiment that keeps small fingerprints of what the camera sees, on the phone. It does not steer anything.
- `v3/bodyvoice.js`: a tester switch (`?bodyvoice=1`, legs only) that plans a short leg move to go with each sound the creature makes. next.html loads it only when the switch is on.
- `v3/welcome-cue.js`: a new creature's first greeting on growbot.dev's front page. If the camera or mic is off, the creature asks in its own words to turn them on and the eye and ear buttons pulse.
- `v3/dream-stage.js`: paints a picture of the creature's dream while he tells it, line by line. next.html loads it only when the tester switch (`?dreamtest=1`) or growbot.dev's own rollout flag is on. The picture itself comes from growbot.dev's server, which is not in this repo.
- `tester/`: [growbot.dev/tester](https://growbot.dev/tester), the page builders use to pair and test a body (calibrate, move, face, custom agent), plus `tester/arm.html`, a manual remote for a servo arm.
- The root files: the relay client (`relay-transport.js`), walk, spin and get-up wiring, the policy runners, `agent-gateway.js` (the safety layer between your own agent and the robot), per-robot leg trims (`trim-store.js`, `leg-trim.mjs`), extra servos the creature moves by name (`parts.js`), the analytics beacon, `gb-attr.js` (remembers which post or link brought a visitor, and adds it to the store's checkout link) and the feedback widget.
- Trained walks and spins the app loads:
  - `policy_85mm.json` (the walk the app launched with, also kept with its input and output contract at the [archive-pre-cleanup tag](https://github.com/britcruise9/GrowBot/tree/archive-pre-cleanup/policy)) and `policy_drrma.json` (the DR-RMA walk), both trained by Harsh Dadwal.
  - `policies/spin-v4-0911.json`: the stock leg spin, trained by Harsh Dadwal.
  - `policies/diy-v1/`, `policies/forward-0930/`, `policies/normal-spin-1005/` and `optional-gyro-bench/`: newer walks and spins trained in our own sim. Some are still experiments behind test links.

## What is not here

- **The server.** Everything under growbot.dev/api (brain, journal, feedback, credits) is not in this repo. These files call growbot.dev's APIs, so they will not run on their own as-is.
- **The tester's LLM tab**, `tester/llm.html`. You can still open it at growbot.dev.
- **The no-gyro bench page** under `optional-gyro-bench/` and two of its files: `shared.json`, a walk only that page loads, and `provenance.json`, its build record (both taken out of this copy on 2026-12-02). The runner, sensors and no-gyro walk that the app loads are still here.
- **Try my walk**, `tester/mywalk.html`, and `residual-v1.js`, the walk runner it shares with next.html. next.html loads that runner only for a walk you saved on Try my walk. You can still open the page at growbot.dev.
- **Third-party files** growbot.dev serves next to this code. They belong to their authors, under their own licences:

  | what | version | licence | on growbot.dev |
  |---|---|---|---|
  | Google MediaPipe tasks-vision, with the BlazeFace short-range face model | 0.10.18 | Apache 2.0 | `/vendor/mediapipe/` |
  | ONNX Runtime Web | 1.19.2 | MIT | `/ml/ort*` |
  | Silero VAD (voice detection model) | | MIT | `/ml/silero_vad.onnx` |
  | meSpeak, with eSpeak's en-us voice data | 2.0.7 | GPL | `/v2/mespeak*.js`, `/v3/mespeak.js`, `/v2/en-us.json` |

## Read-only

This folder gets replaced each time I take a new copy, so a change made here would be overwritten. Found a bug or want something changed? Open an issue or tell us in the [GrowBot Discord](https://discord.gg/wCnAVaH4zR).

## License

PolyForm Noncommercial 1.0.0, same as the rest of the repo ([LICENSE](../LICENSE)). The licence covers the code. It does not give you rights to the GrowBot name or logo (`assets/brand/`), which are trademarks.
