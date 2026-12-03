# Vendored files

The web sim loads only files from this site. These three libraries are copied here, byte for byte, from their npm
packages. `pins.json` holds the sha256 of each file, and `node sim/check.mjs` fails if one changes.

| folder | package | version | licence | from |
|---|---|---|---|---|
| `mujoco-4.0.1/` | `@mujoco/mujoco` (Google DeepMind, the official MuJoCo WebAssembly build) | 4.0.1, published 2026-11-11 | Apache 2.0 (`LICENSE`, from the MuJoCo repo at tag 4.0.1) | `mujoco.js` and `mujoco.wasm` from the package root (the single-threaded build) |
| `three-0.170.0/` | `three` | 0.170.0 (r170), published 2024-10-31 | MIT (`LICENSE`, from the package) | `build/three.module.min.js` |
| `qrcode-generator-1.4.4/` | `qrcode-generator` (Kazuhiko Arase) | 1.4.4, published 2019-09-18 | MIT (the licence notice is in the file's header; the package ships no separate licence file) | `qrcode.js` |

npm tarball integrity (sha512, checked when the files were copied on 12-01):

- `@mujoco/mujoco@4.0.1`: `sha512-vLuwD6biiyo2D2LG1fwpwJUfWSDZhBIr6aUd3AuPJR8P7FAIeSHgofGC+0XgIpZ0vYi0EOyju+Kv7zPJepX7wA==`
- `three@0.170.0`: `sha512-FQK+LEpYc0fBD+J8g6oSEyyNzjp+Q7Ks1C568WWaoMRLW+TkNNWmenWeGgJjV105Gd+p/2ql1ZcjYvNiPZBhuQ==`
- `qrcode-generator@1.4.4`: `sha512-HM7yY8O2ilqhmULxGMpcHSF1EhJJ9yBj8gvDEuZ6M+KGJ0YY2hKpnXvRD+hZPLrDVck3ExIGhmPtSdcjC+guuw==`

MuJoCo here must stay the version the kit's Python uses (`train/requirements.txt`, 4.0.1): the parity check compares
the two. To move both, change the venv and this folder together, then run `python sim/make_episodes.py` and
`node sim/check.mjs`.
