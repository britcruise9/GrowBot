# The Try my walk seed link

`python train/gb.py qr` turns a rhythm-only walk (no trained correction) into a link and QR code:

```
https://growbot.dev/tester/mywalk.html#seed=PAYLOAD
```

This file says exactly what PAYLOAD holds and what the page builds from it. A walk with a trained correction has no link: the builder picks or pastes the file instead.

## Writing (gb.py qr)

PAYLOAD is base64url (RFC 4648 section 5: `-` and `_` instead of `+` and `/`) of the UTF-8 bytes of one JSON object, with the trailing `=` padding removed.

The object has these five keys, always, and a sixth, `name`, only for a body that is not stock:

| key | value | taken from |
|---|---|---|
| `body_sha` | 16 lowercase hex digits: the first 16 of the body hash | my-walk.json `body.sha256` |
| `duty` | number, 0.3 to 0.7 (push time) | `contract.seed.duty` |
| `name` | only for a changed body (made with `gb.py body new`): the body's name, 1 to 32 characters. Stock links never carry it | the body's `body.json` `name` |
| `stance` | number, degrees | `contract.seed.height` |
| `stride` | number, degrees | `contract.seed.amplitude` |
| `tempo` | number, 0.3 to 3 steps per second | `contract.seed.hz` |

The body hash is the sha256 of the canonical bytes of the body's `body.json` (64 hex digits). 16 hex digits keep the QR code small and are still 64 bits, so two bodies never share them in practice.

`name` is the only key added since the first links: a link without it (every stock link, and every link gb.py made before 11-29) means the same as before. `gb.py body new` names are 1 to 32 lowercase letters, digits or dashes, so the link carries the name as it is. If a body.json name was edited by hand, `qr` drops control characters, cuts it to 32 characters (as JavaScript counts them, UTF-16), trims spaces at either end and prints a NOTE.

gb.py writes the object as canonical JSON (`train/canon.py`): keys sorted, so always in the order `body_sha`, `duty`, `name`, `stance`, `stride`, `tempo`; no spaces; numbers written like JavaScript's `String(number)`; strings as UTF-8 with only quote, backslash and control characters escaped. So the same walk always gives the same link. `qr` prints the exact JSON on its `it carries` line and what the page will show on its `the page shows` line.

Example, the stock rhythm on the stock body:

```
{"body_sha":"b7f7b6e7d8621d67","duty":0.5,"stance":55,"stride":14,"tempo":1.80969723562966}
https://growbot.dev/tester/mywalk.html#seed=eyJib2R5X3NoYSI6ImI3ZjdiNmU3ZDg2MjFkNjciLCJkdXR5IjowLjUsInN0YW5jZSI6NTUsInN0cmlkZSI6MTQsInRlbXBvIjoxLjgwOTY5NzIzNTYyOTY2fQ
```

Example, the stock rhythm on the body `python train/gb.py body new heavy-phone --phone-g 260` makes (body hash `2c8f0be910748276a2e9dd0c05d7e2ca0f8d773d4a09d97303b999861dece8ed`):

```
{"body_sha":"2c8f0be910748276","duty":0.5,"name":"heavy-phone","stance":55,"stride":14,"tempo":1.80969723562966}
https://growbot.dev/tester/mywalk.html#seed=eyJib2R5X3NoYSI6IjJjOGYwYmU5MTA3NDgyNzYiLCJkdXR5IjowLjUsIm5hbWUiOiJoZWF2eS1waG9uZSIsInN0YW5jZSI6NTUsInN0cmlkZSI6MTQsInRlbXBvIjoxLjgwOTY5NzIzNTYyOTY2fQ
```

## Reading (the page)

`tester/mywalk.html` reads links with `parseSeed` in `vercel-app/residual-v1.js`. `train/seed-link.mjs` is the kit's copy of the same rules (ES2018, imports only `canon.mjs`): `readSeedLink(text)` checks the link and returns the payload, `seedWalk(payload, stock)` builds the walk. `gb.py check` proves on every run (its `seed link` line) that it turns gb.py's stock link and a custom-body link into the walk `gb.py tune` writes, and that `parity.mjs walk` accepts both walks: the stock one on `body/stock`, the custom one on that body's folder by its 16-hex stamp (see the end of rule 7). The rules:

1. Find `seed=` at the start of the text or right after `#`, `&` or `?`; the payload runs to the next `&` or `#`. Refuse text longer than 2048 characters.
2. Percent-decode the payload (`decodeURIComponent`). Accept `-` and `_` or `+` and `/`, with or without `=` padding. Refuse any other character, and a length that leaves 1 when divided by 4. Base64-decode to bytes, then decode them as strict UTF-8 (refuse bad UTF-8; drop a leading byte order mark).
3. `JSON.parse` it. It must be one object. Do not depend on key order or spacing: nothing in the link is hashed.
4. Refuse a key that is not one of the six above, and a link that lacks any of the five. `tempo`, `stride`, `stance` and `duty` must be finite numbers. `body_sha` must be a string of 16 or 64 hex digits (lowercase it first; links from gb.py before 11-29 carry all 64). `name`, if there, must be a non-empty string of at most 32 characters (JavaScript length) with no control characters (U+0000 to U+001F, U+007F).
5. The door bounds: tempo 0.3 to 3, `stance` and `stride` each more than 0 and `|stance| + |stride|` at most 80, duty 0.3 to 0.7.
6. The body (BODY below):
   - Stock, when the stock hash starts with `body_sha`: `{ id: "growbot-85mm-2leg", name: "two-leg desk walker (85mm)", sha256: the full stock hash b7f7b6e7d8621d673936b6ee11838c7ad2156dbc18ce6ec01e60058d4506e2ea }`. A name in a stock link is ignored.
   - Otherwise a custom body, in this key order, leaving out what is missing: `{ id: "growbot-85mm-2leg-" + name, name: name, sha256: body_sha }`. `sha256` is `body_sha` as the link has it (16 hex from `gb.py qr`): the page does not know the full hash of a custom body, and has no `body.json` to check the walk against. `name` is there when the link has one. `id` is there only when the name is 1 to 40 lowercase letters, digits or dashes, starting with a letter or digit (a `gb.py body new` name, whose id is exactly this).
7. Build this walk, keys in this order:

```
id:         "my-walk-" + the first 8 hex digits of sha256(canonical JSON of {"body": BODY.sha256, "seed": SEED})
task:       "walk_fwd"
activation: "tanh"
final:      "clip[-1,1]"
layers:     [ { W: [30 zeros, 30 zeros], b: [0, 0] } ]      (zero correction: only the rhythm moves the legs)
contract:   { version: "residual-v1", control_hz: 25, hist: 3, res_deg: 1, seed: SEED }
body:       BODY
train:      { how: "seed link" }

SEED =      { mode: "stroke", hz: tempo, amplitude: stride, height: stance, duty: duty, dir: 1 }
```

`control_hz` and `hist` are 25 and 3 for every body today (`check` refuses a body whose wiring differs from stock). Apart from `train`, which says how the file was made, this is the walk `gb.py tune` writes for the same rhythm: on the stock body exactly, and on a custom body exactly too when the link carries the full 64 hex and a `gb.py body new` name. From a 16-hex custom link, `body.sha256` and so the `id` come from the 16 hex, so the id differs from the tune file's; the contract and layers are the same.

Back in the kit, `node train/parity.mjs walk FILE --body body/NAME` and `gb.py eval`, `qr` and `train --rhythm` accept such a walk for its body: a `body.sha256` of 16 hex passes when it is the start of the body folder's hash and `train.how` is `"seed link"` (parity.mjs prints a NOTE line saying so). Every other walk must carry the full 64-hex hash.

8. What the page shows for the walk:
   - stock: `Trained for two-leg desk walker (85mm)`
   - custom with a name: `Trained for <name> (custom body)`, for example `Trained for heavy-phone (custom body)`
   - custom without a name: `Trained for a custom body (<the 16 hex>)`

   Before "Use this walk in my GrowBot" saves a custom-body walk, the page asks for one more tap: `Only enable if this phone is mounted on <name>` (without a name: `the custom body <the 16 hex>`).
