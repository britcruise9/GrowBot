// vercel-app/v3/dream-stage.js
// Standalone Track E visual stage:
// - Exact v3/next.html PW=96 pixel buffer + DPR resize + Android Firefox transform reset
// - Joint 8-color Median-Cut + K-Means palette across all panels + 4x4 Bayer dithering
// - Integer-snapped gentle motion + Bayer pixel dissolves (zero vector polygons)
// - Exact v3/next.html eye placement (PW/2 ± 15, cyE = round(PH * 0.20)) thinned to
//   calm vertical capsule slits over a 4x4 Bayer-dithered dark halo (no arcs, no zzz)
// - Real Fish Audio (/api/fish-tts + iOS WebAudio decode) & meSpeak (/v2/en-us.json)
//   onEnd queue with zero overlap + panel i+1 prefetching

export const GLOW = {
  calm: '#5ee6ff',
  curious: '#5ee6ff',
  happy: '#74ffb4',
  alert: '#ffc24d',
  scared: '#8fb4ff',
  sleepy: '#9a86ff',
  tired: '#3d5a66',
};

const BAYER_4X4 = new Float32Array([
   0,  8,  2, 10,
  12,  4, 14,  6,
   3, 11,  1,  9,
  15,  7, 13,  5,
]);

// Gentle integer-snapped drift vectors (in 96-wide buffer pixels, within OVERSCAN=4)
const DRIFT_VECTORS = [
  { sx: -3, sy: -2, ex:  3, ey:  2 },
  { sx:  3, sy: -2, ex: -3, ey:  2 },
  { sx: -2, sy:  2, ex:  2, ey: -2 },
  { sx:  2, sy:  2, ex: -2, ey: -2 },
  { sx:  0, sy: -3, ex:  0, ey:  3 },
  { sx: -3, sy:  0, ex:  3, ey:  0 },
];

const OVERSCAN = 4;
const DRIFT_MS = 6500; // one panel's slow drift, start to settled
const V_OVERSCAN = 3; // panorama rows kept above and below the visible buffer, for the dream bob
const PAN_MIN_EXTRA = 48; // a panorama is always at least this many buffer pixels wider than the screen
const SILENT_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

// ES2018 only in this file (no optional chaining, no nullish coalescing): it is a static import, and one
// newer token stops the whole module from parsing on iOS < 13.4. orDefault(v, d) is the nullish default.
function orDefault(v, d) {
  return v === undefined || v === null ? d : v;
}

// meSpeak's raw audio arrives as an ArrayBuffer, a typed array or a plain array, depending on the build and mode.
// decodeAudioData detaches what it is given, so this always returns a copy.
function toArrayBuffer(data) {
  if (!data) return null;
  if (data instanceof ArrayBuffer) return data.slice(0);
  if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  if (Array.isArray(data)) return new Uint8Array(data).buffer;
  return null;
}

// ---- Panorama camera (pure, so the harness can drive it with a fake clock) ----
// Sentence i of n glides the camera to the end of its own stretch of the strip: 0 starts at x = 0, n - 1 ends at
// maxScrollX. The first stretch starts from rest, the last one comes to rest, the middle ones move at a steady
// speed, and each one meets the next at the same speed, so the glide is one continuous move.
export function panSegmentEnd(i, n, maxScrollX) {
  if (n <= 0) return maxScrollX;
  return Math.round((maxScrollX * Math.min(n, i + 1)) / n);
}

export function panEase(kind, t) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (kind === 'in') return 2 * t * t - t * t * t; // starts at rest, leaves at the steady speed
  if (kind === 'out') { const u = 1 - t; return 1 - (2 * u * u - u * u * u); } // arrives at the steady speed, ends at rest
  if (kind === 'inout') return t * t * (3 - 2 * t);
  return t;
}

export function panEaseKind(i, n) {
  if (n <= 1) return 'inout';
  if (i === 0) return 'in';
  if (i === n - 1) return 'out';
  return 'linear';
}

// cam = {from, to, t0, dur, ease}; returns an integer x in [0, maxScrollX]
export function panCameraX(cam, nowMs, maxScrollX) {
  if (!cam) return 0;
  const t = cam.dur > 0 ? (nowMs - cam.t0) / cam.dur : 1;
  const x = cam.from + (cam.to - cam.from) * panEase(cam.ease, t);
  return Math.max(0, Math.min(maxScrollX, Math.round(x)));
}

// How long a line will take before its audio length is known: about half a second a word, plus the pause.
export function panEstimateMs(text, pauseMs) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length;
  return Math.max(2500, words * 480 + 900) + (pauseMs || 0);
}

// ---- Panorama transitions (pure) ----
// 'ripple' is the default (Brit 11-29). 'scroll' glides the camera across the strip. The other kinds hold the camera on one beat at a time
// (the window centred on that beat's stretch, drifting a few pixels while its line is spoken) and change scenes as
// each new line starts. Every effect only CHOOSES which scene's pixel to show (or the palette's brightest colour for
// a glint), so frames stay inside the shared 8-colour palette and stay crisp.
export const PAN_TRANSITIONS = ['scroll', 'dissolve', 'ripple', 'mosaic', 'melt', 'iris', 'sparkle'];
export const TRANSITION_MS = 1100;
export const BEAT_DRIFT_PX = 10;

// The window that shows beat i of n: centred on the beat's stretch of the strip, clamped to the strip.
export function beatWindowX(i, n, scrollW, PW) {
  const max = Math.max(0, scrollW - PW);
  if (n <= 0) return 0;
  const centre = ((i + 0.5) / n) * scrollW;
  return Math.max(0, Math.min(max, Math.round(centre - PW / 2)));
}

function hash2(x, y) {
  let h = (x * 374761393 + y * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// For pixel (x, y) at transition progress t (0..1): which scene to sample ('next' true/false), from which pixel
// (sx, sy), and whether to paint a glint instead. Exported so the harness can check each effect ends on the next
// scene and never reads outside the window. Pass `into` to reuse one object (no allocation per pixel).
export function transitionSample(kind, x, y, t, PW, PH, into) {
  const out = into || {};
  out.next = t >= 1;
  out.sx = x;
  out.sy = y;
  out.glint = false;
  if (t <= 0) { out.next = false; return out; }
  if (t >= 1) return out;
  const bayer = (BAYER_4X4[((y & 3) << 2) + (x & 3)] + 0.5) / 16;
  if (kind === 'dissolve') {
    out.next = bayer < t;
  } else if (kind === 'ripple') {
    // rows sway sideways, strongest mid-way, while the scenes dissolve into each other
    const amp = 7 * Math.sin(Math.PI * t);
    out.sx = Math.max(0, Math.min(PW - 1, x + Math.round(amp * Math.sin(y * 0.19 + t * 11))));
    out.next = bayer < t;
  } else if (kind === 'mosaic') {
    // pixels grow into blocks up to 8 wide, the scene swaps at the peak, then the blocks shrink back
    const b = 1 + Math.round(7 * Math.sin(Math.PI * t));
    out.sx = Math.min(PW - 1, x - (x % b));
    out.sy = Math.min(PH - 1, y - (y % b));
    out.next = t >= 0.5;
  } else if (kind === 'melt') {
    // each column of the old scene slides down at its own moment, revealing the new one behind it
    const delay = hash2(x, 7) * 0.45;
    const k = Math.max(0, Math.min(1, (t - delay) / 0.55));
    const drop = Math.round(k * k * PH);
    if (y - drop >= 0 && k < 1) { out.next = false; out.sy = y - drop; } else out.next = true;
  } else if (kind === 'iris') {
    // a dream bubble opens from GrowBot's eyes, with a dithered rim
    const cx = PW / 2;
    const cy = Math.round(PH * 0.2);
    const far = Math.sqrt(Math.max(cx, PW - cx) ** 2 + Math.max(cy, PH - cy) ** 2);
    const r = t * (far + 6);
    const d = Math.sqrt((x - cx) * (x - cx) + (y - cy) * (y - cy));
    out.next = d + (bayer - 0.5) * 6 < r;
  } else if (kind === 'sparkle') {
    // pixels swap in a scattered order; the ones swapping right now flash the brightest colour, like fireflies
    const h = hash2(x, y);
    out.next = h < t;
    out.glint = Math.abs(h - t) < 0.035;
  } else {
    out.next = bayer < t;
  }
  return out;
}

export function isDreamTestFlagEnabled(search = window.location.search) {
  return new URLSearchParams(search).get('dreamtest') === '1';
}

export function larynxSafe(text) {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, ', ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function readSavedVoiceSettings() {
  try {
    const raw = localStorage.getItem('pb2_voicetest');
    if (!raw) return { engine: 'auto', uri: '', fish: { key: '', voice: '', model: 's2.1-pro-free' } };
    const parsed = JSON.parse(raw);
    return {
      engine: parsed.engine || 'auto',
      uri: parsed.uri || '',
      fish: {
        key: (parsed.fish && parsed.fish.key) || '',
        voice: (parsed.fish && parsed.fish.voice) || '',
        model: (parsed.fish && parsed.fish.model) || 's2.1-pro-free',
      },
    };
  } catch (_) {
    return { engine: 'auto', uri: '', fish: { key: '', voice: '', model: 's2.1-pro-free' } };
  }
}

function redmeanDistSq(r1, g1, b1, r2, g2, b2) {
  const rMean = (r1 + r2) * 0.5;
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return (((512 + rMean) * dr * dr) >> 8) + 4 * dg * dg + (((767 - rMean) * db * db) >> 8);
}

function luma(c) {
  return 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode panel image'));
    img.src = src;
  });
}

async function extractNormalizedBuffers(payload, pw, ph) {
  const bw = pw + OVERSCAN * 2;
  const bh = ph + OVERSCAN * 2;
  const scratch = document.createElement('canvas');
  scratch.width = bw;
  scratch.height = bh;
  const sctx = scratch.getContext('2d', { willReadFrequently: true });
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = 'high';

  const drawCover = (img, sx, sy, sw, sh) => {
    const srcAspect = sw / sh;
    const dstAspect = bw / bh;
    let cx = sx, cy = sy, cw = sw, ch = sh;
    if (srcAspect > dstAspect) {
      cw = sh * dstAspect;
      cx = sx + (sw - cw) * 0.5;
    } else {
      ch = sw / dstAspect;
      cy = sy + (sh - ch) * 0.5;
    }
    sctx.clearRect(0, 0, bw, bh);
    sctx.drawImage(img, cx, cy, cw, ch, 0, 0, bw, bh);
    return sctx.getImageData(0, 0, bw, bh);
  };

  if (payload.mode === 'sheet' && payload.sheetDataUrl) {
    const img = await loadImage(payload.sheetDataUrl);
    const cols = (payload.grid && payload.grid.cols) || 2;
    const rows = (payload.grid && payload.grid.rows) || 2;
    const cellW = img.width / cols;
    const cellH = img.height / rows;
    const padX = cellW * 0.025;
    const padY = cellH * 0.025;

    const buffers = [];
    const count = Math.min(payload.panels.length, cols * rows);
    for (let i = 0; i < count; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      buffers.push(
        drawCover(img, col * cellW + padX, row * cellH + padY, cellW - padX * 2, cellH - padY * 2)
      );
    }
    return buffers;
  }

  const imgs = await Promise.all(payload.panels.map((p) => loadImage(p.imageDataUrl)));
  return imgs.map((img) => drawCover(img, 0, 0, img.width, img.height));
}

export function buildSharedPalette(imageDataList, colorCount = 8) {
  const samples = [];
  const stride = 2;

  for (const imgData of imageDataList) {
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4 * stride) {
      samples.push([d[i], d[i + 1], d[i + 2]]);
    }
  }

  if (!samples.length) {
    return Array.from({ length: colorCount }, (_, i) => [i * 32, i * 32, i * 32]);
  }

  const boxes = [samples];
  while (boxes.length < colorCount) {
    let bestIdx = 0;
    let bestScore = -1;
    let bestCh = 0;

    for (let b = 0; b < boxes.length; b++) {
      const box = boxes[b];
      if (box.length < 2) continue;
      let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
      for (let i = 0; i < box.length; i++) {
        const p = box[i];
        if (p[0] < minR) minR = p[0]; if (p[0] > maxR) maxR = p[0];
        if (p[1] < minG) minG = p[1]; if (p[1] > maxG) maxG = p[1];
        if (p[2] < minB) minB = p[2]; if (p[2] > maxB) maxB = p[2];
      }
      const rR = maxR - minR;
      const gR = maxG - minG;
      const bR = maxB - minB;
      const score = Math.max(rR, gR, bR) * Math.sqrt(box.length);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = b;
        bestCh = rR >= gR && rR >= bR ? 0 : gR >= bR ? 1 : 2;
      }
    }

    const box = boxes.splice(bestIdx, 1)[0];
    if (!box || box.length < 2) break;
    box.sort((a, b) => a[bestCh] - b[bestCh]);
    const mid = box.length >> 1;
    boxes.push(box.slice(0, mid), box.slice(mid));
  }

  const palette = boxes.map((box) => {
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < box.length; i++) {
      r += box[i][0]; g += box[i][1]; b += box[i][2];
    }
    const n = box.length || 1;
    return [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
  });

  const kStep = Math.max(1, Math.floor(samples.length / 6000));
  for (let iter = 0; iter < 5; iter++) {
    const sums = palette.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < samples.length; i += kStep) {
      const p = samples[i];
      let best = 0;
      let bestDist = Infinity;
      for (let c = 0; c < palette.length; c++) {
        const pal = palette[c];
        const dist = redmeanDistSq(p[0], p[1], p[2], pal[0], pal[1], pal[2]);
        if (dist < bestDist) {
          bestDist = dist;
          best = c;
        }
      }
      sums[best][0] += p[0];
      sums[best][1] += p[1];
      sums[best][2] += p[2];
      sums[best][3] += 1;
    }
    for (let c = 0; c < palette.length; c++) {
      if (sums[c][3] > 0) {
        palette[c] = [
          Math.round(sums[c][0] / sums[c][3]),
          Math.round(sums[c][1] / sums[c][3]),
          Math.round(sums[c][2] / sums[c][3]),
        ];
      }
    }
  }

  palette.sort((a, b) => luma(a) - luma(b));
  return palette;
}

export function quantizeWithBayer4x4(srcImageData, palette, ditherStrength = 34) {
  const { width, height, data } = srcImageData;
  const out = new Uint8ClampedArray(width * height * 4);
  const pLen = palette.length;

  for (let y = 0; y < height; y++) {
    const bRow = (y & 3) << 2;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) << 2;
      const threshold = (BAYER_4X4[bRow + (x & 3)] / 16 - 0.5) * ditherStrength;

      const r = Math.max(0, Math.min(255, data[idx] + threshold));
      const g = Math.max(0, Math.min(255, data[idx + 1] + threshold));
      const b = Math.max(0, Math.min(255, data[idx + 2] + threshold));

      let best = 0;
      let bestDist = Infinity;
      for (let c = 0; c < pLen; c++) {
        const pal = palette[c];
        const dist = redmeanDistSq(r, g, b, pal[0], pal[1], pal[2]);
        if (dist < bestDist) {
          bestDist = dist;
          best = c;
        }
      }

      const chosen = palette[best];
      out[idx] = chosen[0];
      out[idx + 1] = chosen[1];
      out[idx + 2] = chosen[2];
      out[idx + 3] = 255;
    }
  }

  return { width, height, rgba: out };
}

export function drawDreamCapsuleEyes(pg, PW, PH, options = {}) {
  const col = options.color || GLOW[options.emotion || 'calm'] || GLOW.calm;
  const cyE = Math.round(PH * 0.20);
  const gap = 15; // exact v3/next.html eye center offset (30 buffer-px apart)
  const slitW = 4;
  const slitH = 12;
  const topY = cyE - Math.round(slitH / 2);

  const prevFill = pg.fillStyle; // the page's own buffer: leave its fill as we found it
  pg.fillStyle = col;
  for (let side = -1; side <= 1; side += 2) {
    const cx = Math.round(PW / 2 + side * gap);
    const x = cx - Math.floor(slitW / 2);
    // Crisp 4x12 integer vertical capsule slit, flat GLOW color, no arcs, no zzz
    pg.fillRect(x + 1, topY, slitW - 2, 1);
    pg.fillRect(x, topY + 1, slitW, slitH - 2);
    pg.fillRect(x + 1, topY + slitH - 1, slitW - 2, 1);
  }
  pg.fillStyle = prevFill;
}

// A dithered dark ellipse behind the eyes (1 = halo pixel), so the slits read on any painting.
export function buildEyeHaloMask(PW, PH) {
  const mask = new Uint8Array(PW * PH);
  const cx = PW * 0.5;
  const cy = Math.round(PH * 0.20);
  const rx = 31;
  const ry = 17;

  for (let y = 0; y < PH; y++) {
    const bRow = (y & 3) << 2;
    const dy = (y - cy) / ry;
    if (Math.abs(dy) >= 1.0) continue;
    for (let x = 0; x < PW; x++) {
      const dx = (x - cx) / rx;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist >= 1.0) continue;
      const strength = Math.pow(1 - dist, 1.5) * 0.86;
      const bayer = (BAYER_4X4[bRow + (x & 3)] + 0.5) / 16;
      if (strength > bayer) {
        mask[y * PW + x] = 1;
      }
    }
  }
  return mask;
}

export class DreamVoiceQueue {
  constructor(options = {}) {
    const saved = readSavedVoiceSettings();
    this.engine = options.engine || 'auto'; // 'auto' | 'fish' | 'mespeak' | 'browser' | 'silent'
    this.fish = { ...saved.fish, ...(options.fish || {}) };
    this.fishSpeed = orDefault(options.fishSpeed, 0.9);
    this.fishWebAudio = orDefault(options.fishWebAudio, true); // mirrors FISH_WA on by default
    this.vSpeed = orDefault(options.vSpeed, 0.92);
    this.interPanelPauseMs = orDefault(options.interPanelPauseMs, 700);
    this.onStatus = options.onStatus || (() => {});

    this._voiceGen = 0;
    this._fishFails = 0;
    this._fishDead = false;
    this._cache = new Map();
    this._fishAud = new Audio();
    this._fishAud.playsInline = true;
    this._audioCtx = null;
    this._activeSrc = null;
    this._timer = null;
    this._robotReady = false;
    this._meSpeakLoading = false;
    this._speakingIndex = -1;
  }

  prime() {
    try {
      this._fishAud.src = SILENT_WAV;
      this._fishAud.play().catch(() => {});
    } catch (_) {}
    this._ensureAudioCtx();
  }

  initMeSpeak() {
    if (this._robotReady || this._meSpeakLoading) return Promise.resolve(this._robotReady);
    if (!window.meSpeak || typeof window.meSpeak.loadVoice !== 'function') {
      return Promise.resolve(false);
    }
    this._meSpeakLoading = true;
    return new Promise((resolve) => {
      try {
        window.meSpeak.loadVoice('/v2/en-us.json', (ok) => {
          this._robotReady = Boolean(ok);
          this._meSpeakLoading = false;
          resolve(this._robotReady);
        });
      } catch (_) {
        this._meSpeakLoading = false;
        resolve(false);
      }
    });
  }

  _ensureAudioCtx() {
    if (!this._audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) this._audioCtx = new Ctx();
    }
    if (this._audioCtx && this._audioCtx.state === 'suspended') {
      this._audioCtx.resume().catch(() => {});
    }
    return this._audioCtx;
  }

  _resolveEngine() {
    if (this.engine === 'silent') return 'silent';
    if (this.engine === 'fish') return this.fish.key && !this._fishDead ? 'fish' : 'mespeak';
    if (this.engine === 'mespeak') return this._canMeSpeak() ? 'mespeak' : 'browser';
    if (this.engine === 'browser') return 'browser';

    if (this.fish.key && !this._fishDead) return 'fish';
    if (this._canMeSpeak()) return 'mespeak';
    if ('speechSynthesis' in window) return 'browser';
    return 'silent';
  }

  _canMeSpeak() {
    return Boolean(this._robotReady && window.meSpeak && typeof window.meSpeak.canPlay === 'function' && window.meSpeak.canPlay());
  }

  stop() {
    // CRITICAL: bump _voiceGen BEFORE meSpeak.stop(), since meSpeak.stop() fires its callback synchronously.
    this._voiceGen += 1;

    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }

    this._fishAud.onended = null;
    this._fishAud.onerror = null;
    try { this._fishAud.pause(); } catch (_) {}

    if (this._activeSrc) {
      try {
        this._activeSrc.onended = null;
        this._activeSrc.stop();
      } catch (_) {}
      this._activeSrc = null;
    }

    if (window.meSpeak && typeof window.meSpeak.stop === 'function') {
      try { window.meSpeak.stop(); } catch (_) {}
    }

    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }

    for (const entry of this._cache.values()) {
      if (entry && entry.promise && typeof entry.promise.then === 'function') {
        entry.promise.then((asset) => {
          if (asset && asset.objectUrl) URL.revokeObjectURL(asset.objectUrl);
        });
      }
    }
    this._cache.clear();
  }

  prefetch(index, text) {
    if (!text || this._cache.has(index)) return;
    const gen = this._voiceGen;
    const activeEngine = this._resolveEngine();

    if (activeEngine === 'fish') {
      this.onStatus({ type: 'prefetching', engine: 'fish', index });
      const promise = this._fetchFish(text, gen);
      this._cache.set(index, { engine: 'fish', promise });
      return;
    }

    if (activeEngine === 'mespeak') {
      this.onStatus({ type: 'prefetching', engine: 'mespeak', index });
      const promise = this._prefetchMeSpeak(text, gen);
      this._cache.set(index, { engine: 'mespeak', promise });
      return;
    }

    this._cache.set(index, { engine: activeEngine, promise: Promise.resolve({ ready: true }) });
  }

  async _fetchFish(text, gen) {
    try {
      const res = await fetch('/api/fish-tts', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fish-key': this.fish.key,
        },
        body: JSON.stringify({
          text: String(text).slice(0, 600),
          voice: this.fish.voice || '',
          model: this.fish.model || 's2.1-pro-free',
          speed: Math.max(0.5, Math.min(2.0, Number(this.fishSpeed) || 0.9)),
        }),
      });

      if (gen !== this._voiceGen) return null;

      if (res.status !== 200) this.onStatus({ type: 'fish_error', status: res.status });
      if (res.status === 401 || res.status === 402) {
        this._fishDead = true;
        return null;
      }
      if (res.status !== 200) {
        this._fishFails += 1;
        if (this._fishFails >= 3) this._fishDead = true;
        return null;
      }

      this._fishFails = 0;
      const blob = await res.blob();
      if (gen !== this._voiceGen) return null;

      const arrayBuffer = this.fishWebAudio ? await blob.arrayBuffer() : null;
      const objectUrl = URL.createObjectURL(blob);
      return { type: 'fish', objectUrl, arrayBuffer };
    } catch (_) {
      this.onStatus({ type: 'fish_error', status: 'throw' });
      this._fishFails += 1;
      if (this._fishFails >= 3) this._fishDead = true;
      return null;
    }
  }

  _prefetchMeSpeak(text, gen) {
    // This meSpeak build hands raw audio back only through speak()'s callback, (ok, id, data): at once when it
    // synthesizes in the page (phones), later when it synthesizes in its Web Worker (desktop). speak() itself
    // always returns a job id, so reading its return value never got audio and every line fell to mespeak-live.
    return new Promise((resolve) => {
      if (!this._canMeSpeak() || gen !== this._voiceGen) return resolve(null);
      let settled = false;
      let guard = 0;
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        resolve(v);
      };
      guard = setTimeout(() => done({ type: 'mespeak-live' }), 8000); // a worker that never answers
      const decode = (data) => {
        const ab = toArrayBuffer(data);
        const ctx = ab ? this._ensureAudioCtx() : null;
        if (!ctx) return done({ type: 'mespeak-live' });
        try {
          const p = ctx.decodeAudioData(
            ab,
            (audioBuffer) => done(gen === this._voiceGen ? { type: 'webaudio', audioBuffer } : null),
            () => done({ type: 'mespeak-live' })
          );
          if (p && typeof p.catch === 'function') p.catch(() => done({ type: 'mespeak-live' }));
        } catch (_) {
          done({ type: 'mespeak-live' });
        }
      };
      try {
        const safe = larynxSafe(text);
        if (!safe) return done({ type: 'mespeak-live' });
        window.meSpeak.speak(
          safe,
          {
            amplitude: 110,
            pitch: 80,
            speed: Math.round(142 * this.vSpeed),
            variant: 'm7',
            wordgap: 1,
            rawdata: 'arraybuffer',
          },
          (ok, id, data) => {
            if (gen !== this._voiceGen) return done(null);
            if (!ok) return done({ type: 'mespeak-live' });
            decode(data);
          }
        );
      } catch (_) {
        done({ type: 'mespeak-live' });
      }
    });
  }

  async playPanel(index, text, nextIndex, nextText) {
    const gen = this._voiceGen;

    if (!this._cache.has(index)) this.prefetch(index, text);
    if (nextText) this.prefetch(nextIndex, nextText);

    const entry = this._cache.get(index);
    const engine = (entry && entry.engine) || this._resolveEngine();
    this.onStatus({
      type: 'playing',
      engine,
      index,
      prefetchedNext: nextText ? nextIndex : null,
    });

    const askedAt = performance.now();
    const asset = entry ? await entry.promise : undefined;
    if (gen !== this._voiceGen) return false;

    const startMs = performance.now();
    this._speakingIndex = index;
    const path = await this._speakResolved(text, asset, gen);
    if (gen !== this._voiceGen) return false;
    // 'spoken': waitMs = time this line waited for its (pre)fetched audio; startMs/endMs = performance.now()
    // around playback, from this queue's own end signals (onended, meSpeak callback, utterance end).
    this.onStatus({ type: 'spoken', index, engine, path, waitMs: startMs - askedAt, startMs, endMs: performance.now() });

    await new Promise((resolve) => {
      this._timer = setTimeout(resolve, this.interPanelPauseMs);
    });
    return gen === this._voiceGen;
  }

  async _speakResolved(text, asset, gen) {
    if (asset && asset.type === 'fish') {
      const playedViaWA = asset.arrayBuffer ? await this._playFishWebAudio(asset.arrayBuffer, gen) : false;
      if (!playedViaWA && gen === this._voiceGen) {
        await this._playAudioUrl(asset.objectUrl);
      }
      if (asset.objectUrl) {
        URL.revokeObjectURL(asset.objectUrl);
        asset.objectUrl = null;
      }
      return playedViaWA ? 'fish-webaudio' : 'fish-element';
    }

    if (asset && asset.type === 'webaudio' && asset.audioBuffer) {
      await this._playDecodedBuffer(asset.audioBuffer);
      return 'mespeak-webaudio';
    }

    if (this._canMeSpeak() && (this.engine === 'auto' || this.engine === 'mespeak' || this.engine === 'fish')) {
      await this._playMeSpeakLive(text);
      return 'mespeak-live';
    }

    if (this.engine !== 'silent' && 'speechSynthesis' in window && text) {
      await this._playBrowserSpeech(text);
      return 'browser';
    }

    const words = Math.max(8, String(text || '').trim().split(/\s+/).length);
    const ms = Math.round(words * 340 + 900);
    await new Promise((resolve) => {
      this._timer = setTimeout(resolve, ms);
    });
    return 'timer';
  }

  _playFishWebAudio(arrayBuffer, gen) {
    const ctx = this._ensureAudioCtx();
    if (!ctx) return Promise.resolve(false);

    return new Promise((resolve) => {
      let settled = false;
      const decodeTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, 3000);

      ctx.decodeAudioData(
        arrayBuffer.slice(0),
        (audioBuffer) => {
          clearTimeout(decodeTimeout);
          if (settled) return;
          settled = true;
          if (gen !== this._voiceGen) return resolve(true);
          this._playDecodedBuffer(audioBuffer).then(() => resolve(true));
        },
        () => {
          clearTimeout(decodeTimeout);
          if (!settled) {
            settled = true;
            resolve(false);
          }
        }
      );
    });
  }

  _playDecodedBuffer(audioBuffer) {
    const ctx = this._ensureAudioCtx();
    if (!ctx) return Promise.resolve();

    return new Promise((resolve) => {
      let calledDone = false;
      const finish = () => {
        if (calledDone) return;
        calledDone = true;
        clearTimeout(backupTimer);
        if (this._activeSrc === src) this._activeSrc = null;
        resolve();
      };

      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(ctx.destination);
      this._activeSrc = src;

      const backupMs = Math.ceil((audioBuffer.duration || 4) * 1000) + 1500;
      const backupTimer = setTimeout(finish, backupMs);

      src.onended = finish;
      try {
        src.start(0);
        this.onStatus({ type: 'audio_start', index: this._speakingIndex, durationMs: Math.round((audioBuffer.duration || 0) * 1000) });
      } catch (_) {
        finish();
      }
    });
  }

  _playAudioUrl(url) {
    return new Promise((resolve) => {
      let calledDone = false;
      const finish = () => {
        if (calledDone) return;
        calledDone = true;
        this._fishAud.onended = null;
        this._fishAud.onerror = null;
        resolve();
      };

      this._fishAud.src = url;
      this._fishAud.onended = finish;
      this._fishAud.onerror = finish;
      const p = this._fishAud.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          const d = this._fishAud.duration;
          this.onStatus({ type: 'audio_start', index: this._speakingIndex, durationMs: isFinite(d) && d > 0 ? Math.round(d * 1000) : null });
        }, finish);
      }
    });
  }

  _playMeSpeakLive(text) {
    return new Promise((resolve) => {
      let calledDone = false;
      const finish = () => {
        if (calledDone) return;
        calledDone = true;
        resolve();
      };

      const safe = larynxSafe(text);
      if (!safe) return finish();

      try {
        window.meSpeak.speak(
          safe,
          {
            amplitude: 110,
            pitch: 80,
            speed: Math.round(142 * this.vSpeed),
            variant: 'm7',
            wordgap: 1,
          },
          finish
        );
      } catch (_) {
        finish();
      }
    });
  }

  _playBrowserSpeech(text) {
    return new Promise((resolve) => {
      try { window.speechSynthesis.cancel(); } catch (_) {}
      const utter = new SpeechSynthesisUtterance(larynxSafe(text));
      utter.rate = 0.86;
      utter.pitch = 0.92;

      let calledDone = false;
      const finish = () => {
        if (calledDone) return;
        calledDone = true;
        clearTimeout(safety);
        resolve();
      };

      const estMs = Math.max(3200, text.split(/\s+/).length * 520 + 1800);
      const safety = setTimeout(finish, estMs);

      utter.onend = finish;
      utter.onerror = finish;
      window.speechSynthesis.speak(utter);
    });
  }
}

export class DreamStage {
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.cx = canvas.getContext('2d');
    this.W = 0;
    this.H = 0;
    this.DPR = 1;
    this.PW = 96;
    this.PH = 160;

    this.px = document.createElement('canvas');
    this.pg = this.px.getContext('2d');

    this.emotion = options.emotion || 'calm';
    this.ditherStrength = orDefault(options.ditherStrength, 34);
    this.dissolveMs = orDefault(options.dissolveMs, 900);
    this.lowPower = Boolean(options.lowPower);
    this.drawEyes = options.drawEyes || drawDreamCapsuleEyes;

    this.onPanelChange = options.onPanelChange || (() => {});
    this.onDreamEnd = options.onDreamEnd || (() => {});

    this.voiceQueue = new DreamVoiceQueue({
      engine: options.voiceEngine || 'auto',
      fish: options.fish,
      fishSpeed: orDefault(options.fishSpeed, 0.9),
      interPanelPauseMs: orDefault(options.interPanelPauseMs, 700),
      onStatus: (evt) => {
        this._onVoiceEvent(evt);
        if (options.onVoiceStatus) options.onVoiceStatus(evt);
      },
    });

    this.palette = [];
    this.panels = [];
    this.currentIdx = 0;
    this.prevIdx = -1;
    this.panelStartMs = 0;
    this.dissolveStartMs = 0;
    this.running = false;
    this._raf = null;
    this._runId = 0;
    this._lastRenderMs = 0;
    this._frameImageData = null;
    this._haloMask = null;
    this.pano = null; // {quantized, scrollW, bh, maxScrollX, srcW, srcH} in panorama mode
    // ripple by default (Brit 11-29: "ripple reads really good"); 'scroll' keeps the one continuous glide
    this.transition = PAN_TRANSITIONS.indexOf(options.transition) >= 0 ? options.transition : 'ripple';
    this._beat = null; // hold modes: {i, t0, dur, fromX}
    this._cam = null;
    this._panX = 0;
    this._finishTimer = 0;

    this.resize(true);
  }

  resize(recomputeBuffer = false) {
    const rect = this.canvas.getBoundingClientRect();
    this.W = Math.max(1, Math.round(rect.width || this.canvas.clientWidth || 390));
    this.H = Math.max(1, Math.round(rect.height || this.canvas.clientHeight || 844));
    this.DPR = Math.min(window.devicePixelRatio || 1, 2.5);

    this.canvas.width = Math.round(this.W * this.DPR);
    this.canvas.height = Math.round(this.H * this.DPR);

    // Only change the internal PW x PH buffer when loading a dream or when empty
    // so mid-playback window resizes never read out of bounds on quantized panels.
    if (recomputeBuffer || !this.panels.length) {
      this.PW = 96;
      this.PH = Math.max(72, Math.round((96 * this.H) / this.W));
      this.px.width = this.PW;
      this.px.height = this.PH;
      this._frameImageData = this.pg.createImageData(this.PW, this.PH);
      this._buildEyeHaloMask();
    } else if (!this.running && this.panels.length) {
      this._renderFrame(performance.now());
    }
  }

  _buildEyeHaloMask() {
    this._haloMask = buildEyeHaloMask(this.PW, this.PH);
  }

  async loadDream(payload) {
    this.stop();
    this.resize(true);
    this.pano = null;
    if (payload.mode === 'panorama' && payload.panoramaDataUrl) return this._loadPanorama(payload);

    const rawBuffers = await extractNormalizedBuffers(payload, this.PW, this.PH);
    this.palette = buildSharedPalette(rawBuffers, 8);
    this.panels = rawBuffers.map((imgData, idx) => ({
      index: idx,
      narration: (payload.panels[idx] && payload.panels[idx].narration) || '',
      visualPrompt: (payload.panels[idx] && payload.panels[idx].visualPrompt) || '',
      quantized: quantizeWithBayer4x4(imgData, this.palette, this.ditherStrength),
      drift: DRIFT_VECTORS[idx % DRIFT_VECTORS.length],
    }));

    this.currentIdx = 0;
    this.prevIdx = -1;
    this._renderFrame(performance.now());
    return { palette: this.palette, panelCount: this.panels.length, PW: this.PW, PH: this.PH };
  }

  // One wide painting, scaled so its height is the screen buffer's plus V_OVERSCAN rows above and below, and
  // quantized once (same 8-colour median cut + k-means + 4x4 Bayer) across its whole width.
  async _loadPanorama(payload) {
    const img = await loadImage(payload.panoramaDataUrl);
    const bh = this.PH + 2 * V_OVERSCAN;
    const scrollW = Math.max(this.PW + PAN_MIN_EXTRA, Math.round(bh * (img.width / img.height)));
    const c = document.createElement('canvas');
    c.width = scrollW;
    c.height = bh;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, img.width, img.height, 0, 0, scrollW, bh);
    const data = g.getImageData(0, 0, scrollW, bh);
    this.palette = buildSharedPalette([data], 8);
    this.pano = {
      quantized: quantizeWithBayer4x4(data, this.palette, this.ditherStrength),
      scrollW,
      bh,
      maxScrollX: scrollW - this.PW,
      srcW: img.width,
      srcH: img.height,
    };
    this.panels = payload.panels.map((p, idx) => ({
      index: idx,
      narration: (p && p.narration) || '',
      visualPrompt: (p && p.visualPrompt) || '',
    }));
    this.currentIdx = 0;
    this.prevIdx = -1;
    this._cam = { from: 0, to: 0, t0: 0, dur: 1, ease: 'linear' };
    this._panX = 0;
    this._renderFrame(performance.now());
    return { palette: this.palette, panelCount: this.panels.length, PW: this.PW, PH: this.PH, scrollW, maxScrollX: this.pano.maxScrollX };
  }

  // Aim the camera at the end of sentence i's stretch, from wherever it is now, over durMs.
  _planPan(i, nowMs, durMs) {
    const n = this.panels.length;
    this._cam = {
      from: this._panX,
      to: Math.max(this._panX, panSegmentEnd(i, n, this.pano.maxScrollX)),
      t0: nowMs,
      dur: Math.max(1, durMs),
      ease: panEaseKind(i, n),
    };
  }

  // The voice queue says how long a line really is once its audio starts; re-aim so the glide lands as it ends.
  _onVoiceEvent(evt) {
    if (!evt || evt.type !== 'audio_start' || !this.pano || !this.running) return;
    if (evt.index !== this.currentIdx || !(evt.durationMs > 0)) return;
    if (this.transition === 'scroll') this._planPan(evt.index, performance.now(), evt.durationMs + this.voiceQueue.interPanelPauseMs);
    else if (this._beat && this._beat.i === evt.index) this._beat = { ...this._beat, dur: Math.max(this._beat.dur, (performance.now() - this._beat.t0) + evt.durationMs + this.voiceQueue.interPanelPauseMs) };
  }

  // Hold modes: beat i starts now; the scene change from beat i - 1 plays over TRANSITION_MS, then the window drifts
  // BEAT_DRIFT_PX to the right for the rest of the line.
  _planBeat(i, nowMs, durMs) {
    const prev = this._beat;
    this._beat = { i, t0: nowMs, dur: Math.max(TRANSITION_MS + 1, durMs), fromX: prev ? this._beatX(prev, nowMs) : null, settled: false };
  }

  _beatX(beat, nowMs) {
    const n = this.panels.length;
    const base = beatWindowX(beat.i, n, this.pano.scrollW, this.PW);
    const k = beat.settled ? 1 : Math.max(0, Math.min(1, (nowMs - beat.t0) / beat.dur));
    const e = k * k * (3 - 2 * k);
    return Math.max(0, Math.min(this.pano.maxScrollX, base + Math.round(BEAT_DRIFT_PX * e)));
  }

  async play() {
    if (!this.panels.length) return;
    this.stop();
    this.running = true;
    this.currentIdx = 0;
    this.prevIdx = -1;
    this.panelStartMs = performance.now();
    this.dissolveStartMs = this.panelStartMs;
    this._lastRenderMs = 0;
    const run = ++this._runId;
    if (this.pano) {
      this._panX = 0; // a replay starts back at the far left
      this._cam = { from: 0, to: 0, t0: 0, dur: 1, ease: 'linear' };
      this._beat = null;
    }

    const loop = (now) => {
      if (!this.running) return;
      if (!this.lowPower || now - this._lastRenderMs >= 66) {
        this._lastRenderMs = now;
        this._renderFrame(now);
      }
      this._raf = requestAnimationFrame(loop);
    };
    this._raf = requestAnimationFrame(loop);

    for (let i = 0; i < this.panels.length; i++) {
      if (!this.running) return;
      this.prevIdx = i === 0 ? -1 : i - 1;
      this.currentIdx = i;
      this.panelStartMs = performance.now();
      this.dissolveStartMs = this.panelStartMs;

      this.onPanelChange(i, this.panels[i]);
      if (this.pano && this.transition === 'scroll') this._planPan(i, this.panelStartMs, panEstimateMs(this.panels[i].narration, this.voiceQueue.interPanelPauseMs));
      if (this.pano && this.transition !== 'scroll') this._planBeat(i, this.panelStartMs, panEstimateMs(this.panels[i].narration, this.voiceQueue.interPanelPauseMs));

      const next = this.panels[i + 1];
      const ok = await this.voiceQueue.playPanel(
        i,
        this.panels[i].narration,
        next ? i + 1 : null,
        next ? next.narration : null
      );
      if (!ok || !this.running) return;
    }

    if (run !== this._runId || !this.running) return;
    if (this.pano && this.transition === 'scroll' && this._panX < this.pano.maxScrollX) {
      // The last line ended before the camera reached the far right (its length was only estimated): finish
      // the glide briefly instead of jumping.
      const left = this.pano.maxScrollX - this._panX;
      const dur = Math.min(1200, Math.max(300, left * 25));
      this._cam = { from: this._panX, to: this.pano.maxScrollX, t0: performance.now(), dur, ease: 'out' };
      await new Promise((resolve) => {
        this._finishTimer = setTimeout(resolve, dur);
      });
      if (run !== this._runId || !this.running) return;
    }
    if (this.pano && this.transition === 'scroll') this._cam = { from: this.pano.maxScrollX, to: this.pano.maxScrollX, t0: 0, dur: 1, ease: 'linear' };
    if (this.pano && this.transition !== 'scroll' && this._beat) this._beat = { ...this._beat, settled: true };
    // Dream over: paint the last panel once at its settled drift and finished dissolve (a panorama at the far
    // right), then let the animation loop go, so a finished dream costs no frames.
    this._renderFrame(Math.max(performance.now(), this.panelStartMs + DRIFT_MS, this.dissolveStartMs + this.dissolveMs));
    this.running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = null;
    this.onDreamEnd();
  }

  stop() {
    this.running = false;
    this.voiceQueue.stop();
    if (this._finishTimer) {
      clearTimeout(this._finishTimer);
      this._finishTimer = 0;
    }
    if (this._raf) {
      cancelAnimationFrame(this._raf);
      this._raf = null;
    }
  }

  _sampleOffset(panel, elapsedMs) {
    const t = Math.min(1, Math.max(0, elapsedMs / DRIFT_MS));
    const ease = 0.5 - 0.5 * Math.cos(t * Math.PI);
    return {
      ox: Math.round(OVERSCAN + panel.drift.sx + (panel.drift.ex - panel.drift.sx) * ease),
      oy: Math.round(OVERSCAN + panel.drift.sy + (panel.drift.ey - panel.drift.sy) * ease),
    };
  }

  // Panorama frame: the camera window over the quantized strip, a small integer bob inside V_OVERSCAN, then the
  // same dark halo and slit eyes as the panel modes. The camera never moves left.
  _renderPanorama(nowMs) {
    if (this.transition !== 'scroll') return this._renderBeats(nowMs);
    const { PW, PH } = this;
    const pano = this.pano;
    const camX = Math.max(this._panX, panCameraX(this._cam, nowMs, pano.maxScrollX));
    this._panX = camX;
    const bob = Math.max(-V_OVERSCAN, Math.min(V_OVERSCAN, Math.round(Math.sin(nowMs * 0.0009) * 2)));
    const oy = V_OVERSCAN + bob;
    const src = pano.quantized.rgba;
    const srcW = pano.quantized.width;
    const dst = this._frameImageData.data;
    const halo = this._haloMask;
    const baseDark = this.palette[0] || [8, 10, 18];
    const haloR = Math.min(18, Math.round(baseDark[0] * 0.25));
    const haloG = Math.min(20, Math.round(baseDark[1] * 0.25));
    const haloB = Math.min(28, Math.round(baseDark[2] * 0.32));
    for (let y = 0; y < PH; y++) {
      const dstRow = y * PW;
      const srcRow = (y + oy) * srcW + camX;
      for (let x = 0; x < PW; x++) {
        const pIdx = dstRow + x;
        const dIdx = pIdx << 2;
        if (halo[pIdx] === 1) {
          dst[dIdx] = haloR;
          dst[dIdx + 1] = haloG;
          dst[dIdx + 2] = haloB;
        } else {
          const sIdx = (srcRow + x) << 2;
          dst[dIdx] = src[sIdx];
          dst[dIdx + 1] = src[sIdx + 1];
          dst[dIdx + 2] = src[sIdx + 2];
        }
        dst[dIdx + 3] = 255;
      }
    }
    this.pg.putImageData(this._frameImageData, 0, 0);
    this.drawEyes(this.pg, PW, PH, { emotion: this.emotion, nowMs });
    this.cx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
    this.cx.clearRect(0, 0, this.W, this.H);
    this.cx.imageSmoothingEnabled = false;
    this.cx.drawImage(this.px, 0, 0, PW, PH, 0, 0, this.W, this.H);
  }

  // Hold modes: the current beat's window, mixed with the previous beat's window by the transition effect for
  // the first TRANSITION_MS of each line. Same bob, halo and eyes as the scroll.
  _renderBeats(nowMs) {
    const { PW, PH } = this;
    const pano = this.pano;
    const beat = this._beat || { i: 0, t0: nowMs, dur: 1, fromX: null, settled: false };
    const curX = this._beatX(beat, nowMs);
    const t = beat.fromX == null || beat.settled ? 1 : Math.max(0, Math.min(1, (nowMs - beat.t0) / TRANSITION_MS));
    const prevX = beat.fromX == null ? curX : beat.fromX;
    this._panX = curX;
    const bob = Math.max(-V_OVERSCAN, Math.min(V_OVERSCAN, Math.round(Math.sin(nowMs * 0.0009) * 2)));
    const oy = V_OVERSCAN + bob;
    const src = pano.quantized.rgba;
    const srcW = pano.quantized.width;
    const dst = this._frameImageData.data;
    const halo = this._haloMask;
    const glint = this.palette[this.palette.length - 1] || [255, 255, 255];
    const baseDark = this.palette[0] || [8, 10, 18];
    const haloR = Math.min(18, Math.round(baseDark[0] * 0.25));
    const haloG = Math.min(20, Math.round(baseDark[1] * 0.25));
    const haloB = Math.min(28, Math.round(baseDark[2] * 0.32));
    for (let y = 0; y < PH; y++) {
      for (let x = 0; x < PW; x++) {
        const pIdx = y * PW + x;
        const dIdx = pIdx << 2;
        if (halo[pIdx] === 1) {
          dst[dIdx] = haloR;
          dst[dIdx + 1] = haloG;
          dst[dIdx + 2] = haloB;
          dst[dIdx + 3] = 255;
          continue;
        }
        const m = t >= 1 ? null : transitionSample(this.transition, x, y, t, PW, PH);
        if (m && m.glint) {
          dst[dIdx] = glint[0];
          dst[dIdx + 1] = glint[1];
          dst[dIdx + 2] = glint[2];
        } else {
          const useNext = !m || m.next;
          const sx = (useNext ? curX : prevX) + (m ? m.sx : x);
          const sy = (m ? m.sy : y) + oy;
          const sIdx = (sy * srcW + sx) << 2;
          dst[dIdx] = src[sIdx];
          dst[dIdx + 1] = src[sIdx + 1];
          dst[dIdx + 2] = src[sIdx + 2];
        }
        dst[dIdx + 3] = 255;
      }
    }
    this.pg.putImageData(this._frameImageData, 0, 0);
    this.drawEyes(this.pg, PW, PH, { emotion: this.emotion, nowMs });
    this.cx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
    this.cx.clearRect(0, 0, this.W, this.H);
    this.cx.imageSmoothingEnabled = false;
    this.cx.drawImage(this.px, 0, 0, PW, PH, 0, 0, this.W, this.H);
  }

  _renderFrame(nowMs) {
    if (this.pano) return this._renderPanorama(nowMs);
    const { PW, PH } = this;
    const cur = this.panels[this.currentIdx];
    if (!cur) return;

    const prev = this.prevIdx >= 0 ? this.panels[this.prevIdx] : null;
    const dissolveT = prev ? Math.min(1, (nowMs - this.dissolveStartMs) / this.dissolveMs) : 1;

    const curOff = this._sampleOffset(cur, nowMs - this.panelStartMs);
    const prevOff = prev ? this._sampleOffset(prev, DRIFT_MS) : null;

    const dst = this._frameImageData.data;
    const curBuf = cur.quantized.rgba;
    const curW = cur.quantized.width;
    const prevBuf = prev ? prev.quantized.rgba : undefined;
    const prevW = (prev && prev.quantized.width) || curW;

    const baseDark = this.palette[0] || [8, 10, 18];
    const haloR = Math.min(18, Math.round(baseDark[0] * 0.25));
    const haloG = Math.min(20, Math.round(baseDark[1] * 0.25));
    const haloB = Math.min(28, Math.round(baseDark[2] * 0.32));

    const halo = this._haloMask;

    for (let y = 0; y < PH; y++) {
      const bRow = (y & 3) << 2;
      const dstRow = y * PW;
      const curSrcRow = (y + curOff.oy) * curW + curOff.ox;
      const prevSrcRow = prev ? (y + prevOff.oy) * prevW + prevOff.ox : 0;

      for (let x = 0; x < PW; x++) {
        const pIdx = dstRow + x;
        const dIdx = pIdx << 2;

        if (halo[pIdx] === 1) {
          dst[dIdx] = haloR;
          dst[dIdx + 1] = haloG;
          dst[dIdx + 2] = haloB;
          dst[dIdx + 3] = 255;
          continue;
        }

        const useCur = dissolveT >= 1 || (BAYER_4X4[bRow + (x & 3)] / 16) < dissolveT;
        const srcBuf = useCur ? curBuf : prevBuf;
        const sIdx = (useCur ? curSrcRow + x : prevSrcRow + x) << 2;

        dst[dIdx] = srcBuf[sIdx];
        dst[dIdx + 1] = srcBuf[sIdx + 1];
        dst[dIdx + 2] = srcBuf[sIdx + 2];
        dst[dIdx + 3] = 255;
      }
    }

    this.pg.putImageData(this._frameImageData, 0, 0);
    this.drawEyes(this.pg, PW, PH, { emotion: this.emotion, nowMs });

    this.cx.setTransform(this.DPR, 0, 0, this.DPR, 0, 0);
    this.cx.clearRect(0, 0, this.W, this.H);
    this.cx.imageSmoothingEnabled = false;
    this.cx.drawImage(this.px, 0, 0, PW, PH, 0, 0, this.W, this.H);
  }
}

// ================= Follow-the-app mode (Spec B3, live on main 8b4335cc) =================
// v3/next.html, under ?dreamtest=1, imports this module and calls attachDreamHooks(). From then on the PAGE owns the
// dream: its own voice says each line, its own frame loop calls draw(), and it copies its own buffer to the screen.
// This side only paints: no voice queue, no frame loop, no canvas of its own, no audio.
//   onDreamPrepare(lines, {PW, PH, scene})  at landing: 1-6 sentences and the dream's picture words. Starts the one
//                                           painting at once and resolves true when it is quantized at PW x PH;
//                                           false at once when there is no key (the storybook carries the dream).
//   onDreamLineStart(i, estMs)              line i is going to the voice now: beat i, a ripple from beat i - 1.
//   onDreamEnd(why)                         exactly once per prepare: drop everything; a late painting is ignored.
//                                           Hands back {hp, hs, hm, hc, cost} for the page's row and meter (below).
//   draw(pg, PW, PH, t)                     paint the page's whole buffer and say true; false = the storybook
//                                           paints this frame. The buffer is NOT cleared first, so the first frame
//                                           ripples in from the storybook's last one.
// The painting fits the phone: an aspect is picked so each sentence gets about one screen of it (1 line → about 9:16
// on a phone, 2 → 1:1), on FLUX.2 Klein 4B (speed first, Brit 11-29), on the tester's own OpenRouter key
// (gb_dream_orkey from /tester/dream.html, else the key their GrowBot already uses, pb_byok).
// HOUSE PICTURES (dream pictures for everyone, charged to the balance; Brit 11-30): with no own key, and only when the
// page hands over its device token (opts.dev: a paid lane, the Settings row on, see v3/next.html _dsDev), one request
// asks the house: x-pb-device, no x-openrouter-key, no imageModel (the server pins the model and charges the picture).
// No own key and no dev: false at once, nothing fetched. An own key always wins and never touches the breaker below.
// The breaker: the server charges once it answers, so a phone that keeps missing its pictures stops asking. Two counts
// for the UTC day in gb_dpmiss = "<UTC day>:<n>:<c>" (numbers only): n = house dreams in a row that ended with no
// painted frame (done, gone, new, error), c = cut or yielded before one showed (charged by design, Brit 11-30). A shown
// picture zeroes both; neither resets the other. n >= 3 or c >= 5: no house request for the rest of that UTC day.
// Storage that throws reads as 0:0 (the server's caps still hold). onDreamEnd hands back {hp: 1 = the house was
// asked, hs: its HTTP status (0 = none arrived), hm, hc: n and c after this dream (-1 = not read), cost: the answer's
// usage.cost (compute dollars, what the ledger was charged) or null}: counts and codes only, never a word.
export const DREAM_ART_ASPECTS = [['21:9', 21 / 9], ['16:9', 16 / 9], ['3:2', 3 / 2], ['4:3', 4 / 3], ['1:1', 1], ['3:4', 3 / 4], ['2:3', 2 / 3], ['9:16', 9 / 16]];
export const DREAM_ART_MODEL = 'black-forest-labs/flux.2-klein-4b';
const BEAT_SCREEN = 1.15; // each sentence's share of the painting, in screen widths (room for the drift)

// The listed aspect closest (in ratio) to n sentences of about one screen each, on this buffer.
export function pickArtAspect(n, PW, PH) {
  const target = (Math.max(1, n) * PW * BEAT_SCREEN) / (PH + 2 * V_OVERSCAN);
  let best = DREAM_ART_ASPECTS[0];
  let bestD = Infinity;
  for (let i = 0; i < DREAM_ART_ASPECTS.length; i++) {
    const dist = Math.abs(Math.log(DREAM_ART_ASPECTS[i][1] / target));
    if (dist < bestD) {
      bestD = dist;
      best = DREAM_ART_ASPECTS[i];
    }
  }
  return best[0];
}

// Where an imgW x imgH painting lands in the strip: as tall as the buffer plus the bob rows, its own aspect kept.
// A painting too narrow to drift across is widened by cropping its top and bottom equally, never stretched.
export function stripGeometry(imgW, imgH, PW, PH) {
  const bh = PH + 2 * V_OVERSCAN;
  const minW = PW + BEAT_DRIFT_PX + 2;
  const natW = Math.round((bh * imgW) / imgH);
  if (natW >= minW) return { scrollW: natW, bh, sx: 0, sy: 0, sw: imgW, sh: imgH };
  const sh = (imgW * bh) / minW;
  return { scrollW: minW, bh, sx: 0, sy: (imgH - sh) / 2, sw: imgW, sh };
}

// The window for beat i of n in follow-the-app mode: the window and its whole drift centred on the beat's own
// stretch of the strip. When the stretch is wide enough that keeps them inside it, so a seam the model paints
// between two parts (or a thin frame at the painting's edge) is never on screen.
export function zoneWindowX(i, n, scrollW, PW) {
  if (n <= 0) return 0;
  const x = ((i + 0.5) * scrollW) / n - (PW + BEAT_DRIFT_PX) / 2;
  return Math.max(0, Math.min(Math.max(0, scrollW - PW), Math.round(x)));
}

export const DREAM_PIX_SLOT = 'gb_dpmiss';
export const PIX_MISS_MAX = 3; // house dreams in a row with no painted frame (done, gone, new, error)
export const PIX_CUT_MAX = 5; // house dreams in a row cut or yielded before a painted frame
const utcDay = () => new Date().toISOString().slice(0, 10);
// The breaker's two counts for this UTC day; anything else (another day, junk, storage that throws) is 0:0.
export function readPixMiss(store, day) {
  let v = '';
  try {
    v = String((store && store.getItem(DREAM_PIX_SLOT)) || '');
  } catch (_) {
    v = '';
  }
  const m = /^(\d{4}-\d\d-\d\d):(\d{1,3}):(\d{1,3})$/.exec(v);
  if (!m || m[1] !== day) return { n: 0, c: 0 };
  return { n: Number(m[2]), c: Number(m[3]) };
}
function writePixMiss(store, day, n, c) {
  try {
    if (store) store.setItem(DREAM_PIX_SLOT, day + ':' + n + ':' + c);
  } catch (_) {
    // unwritable: the server's caps still hold
  }
}

// The tester's own OpenRouter key: the dream tester's slot first, else the key the page itself uses. '' = none.
export function readDreamArtKey(storage) {
  const slots = ['gb_dream_orkey', 'pb_byok'];
  for (let i = 0; i < slots.length; i++) {
    let v = '';
    try {
      v = String((storage && storage.getItem(slots[i])) || '').trim();
    } catch (_) {
      v = '';
    }
    if (/^sk-or-/.test(v)) return v;
  }
  return '';
}

async function rasterizeStrip(dataUrl, PW, PH) {
  const img = await loadImage(dataUrl);
  if (typeof img.decode === 'function') {
    try {
      await img.decode(); // decode off the frame, so drawImage below does not stall the face loop
    } catch (_) {
      // drawImage decodes it then
    }
  }
  const g = stripGeometry(img.naturalWidth || img.width, img.naturalHeight || img.height, PW, PH);
  const c = document.createElement('canvas');
  c.width = g.scrollW;
  c.height = g.bh;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingEnabled = true;
  x.imageSmoothingQuality = 'high';
  x.drawImage(img, g.sx, g.sy, g.sw, g.sh, 0, 0, g.scrollW, g.bh);
  return x.getImageData(0, 0, g.scrollW, g.bh);
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));

export class DreamHooks {
  constructor(options = {}) {
    this.fetch = options.fetch || ((u, o) => window.fetch(u, o));
    this.readKey = options.readKey || (() => readDreamArtKey(window.localStorage));
    this.rasterize = options.rasterize || rasterizeStrip;
    this.now = options.now || (() => performance.now());
    this.endpoint = options.endpoint || '/api/dream-art';
    this.imageModel = options.imageModel || DREAM_ART_MODEL;
    // ripple by default (Brit 11-29); 'scroll' is the tester's continuous glide and has no beats to hold
    this.transition = PAN_TRANSITIONS.indexOf(options.transition) > 0 ? options.transition : 'ripple';
    this.timeoutMs = orDefault(options.timeoutMs, 30000);
    this.drawEyes = options.drawEyes || drawDreamCapsuleEyes;
    this.storeOpt = options.store; // the breaker's storage (default: the page's localStorage)
    this.day = options.day || utcDay;
    this.gen = 0;
    this.d = null; // one dream, from prepare to end
    this.rec = null; // that dream's house record, from prepare to end: {hp, hs, hm, hc, cost}
    this.last = null; // the last painting request: {status, ms, aspect, model, cost} or {error}; never any words
  }

  _store() {
    if (this.storeOpt !== undefined) return this.storeOpt;
    try {
      return window.localStorage;
    } catch (_) {
      return null;
    }
  }

  prepare(lines, opts) {
    this._settle('new'); // a prepare with no end before it: the last dream ends as "new"
    const gen = ++this.gen;
    this._drop();
    const o = opts || {};
    const rec = { hp: 0, hs: 0, hm: -1, hc: -1, cost: null, d: null };
    this.rec = rec;
    const PW = o.PW;
    const PH = o.PH;
    const L = Array.isArray(lines) ? lines.map((l) => String(l == null ? '' : l).trim()).filter(Boolean).slice(0, 6) : [];
    if (!L.length || !Number.isInteger(PW) || PW < 16 || PW > 512 || !Number.isInteger(PH) || PH < 16 || PH > 2048) return false;
    let key = '';
    try {
      key = String(this.readKey() || '');
    } catch (_) {
      key = '';
    }
    let dev = '';
    if (!/^sk-or-/.test(key)) {
      // no own key: the house, only with the page's device token, and not while the breaker has paused it today
      key = '';
      dev = typeof o.dev === 'string' ? o.dev.trim() : '';
      if (!dev) return false;
      const m = readPixMiss(this._store(), this.day());
      rec.hm = m.n;
      rec.hc = m.c;
      if (m.n >= PIX_MISS_MAX || m.c >= PIX_CUT_MAX) {
        this.last = { error: 'paused_today' };
        return false;
      }
      rec.hp = 1;
    }
    const scene = Array.isArray(o.scene) ? o.scene.filter((w) => typeof w === 'string' && w).slice(0, 4) : [];
    const d = { gen, n: L.length, PW, PH, aspect: pickArtAspect(L.length, PW, PH), ready: false, shown: false, bad: false, dead: false, pano: null, palette: null, halo: null, frame: null, beat: null, enter: null, line: -1, ctrl: null, halt: null, tmp: {} };
    this.d = d;
    rec.d = d;
    // A hard stop: prepare settles false at timeoutMs, or at once when the dream ends, even if an abort or an image
    // load never fires (old iOS has a stub AbortController). The painting is dead from then on, so a late one is
    // never shown, and end() clears the timer so nothing is left waiting.
    let timer = 0;
    const halted = new Promise((resolve) => {
      d.halt = (why) => {
        clearTimeout(timer);
        d.dead = true;
        if (why && this.d === d) this.last = { ms: this.timeoutMs, aspect: d.aspect, error: why };
        if (d.ctrl) {
          try {
            d.ctrl.abort();
          } catch (_) {
            // nothing to stop
          }
        }
        resolve(false);
      };
      timer = setTimeout(() => d.halt('timeout'), this.timeoutMs);
    });
    return Promise.race([this._paint(d, key, L, scene, dev, rec), halted]).then(
      (done) => {
        clearTimeout(timer);
        return done === true && this.d === d && !d.dead;
      },
      () => {
        clearTimeout(timer);
        return false;
      }
    );
  }

  async _paint(d, key, L, scene, dev, rec) {
    const t0 = this.now();
    const stale = () => this.d !== d || d.dead === true;
    const house = !key;
    const mine = () => this.rec === rec; // this dream has not ended: its record still counts
    try {
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      d.ctrl = ctrl; // end() and the timeout abort it: a dream cut at 3 s does not download a painting nobody sees
      const ask = { part: 'image', panorama: true };
      if (!house) ask.imageModel = this.imageModel; // the house pins its own model
      ask.aspectRatio = d.aspect;
      ask.script = { panels: L.map((narration) => ({ narration })), scene };
      const res = await this.fetch(this.endpoint, {
        method: 'POST',
        headers: house ? { 'content-type': 'application/json', 'x-pb-device': dev } : { 'content-type': 'application/json', 'x-openrouter-key': key },
        body: JSON.stringify(ask),
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (house && mine()) rec.hs = res.status; // the house answered: from a 200 on, the picture is charged
      if (stale()) return false;
      let j = null;
      try {
        j = await res.json();
      } catch (_) {
        j = null;
      }
      // its cost as soon as the answer is in, before the rasterize (which can still fail): what the ledger was charged
      if (house && mine() && res.ok && j && j.usage && typeof j.usage.cost === 'number' && isFinite(j.usage.cost) && j.usage.cost >= 0) rec.cost = j.usage.cost;
      if (stale()) return false;
      if (!res.ok || !j || typeof j.dataUrl !== 'string' || !/^data:image\//.test(j.dataUrl)) {
        // the status and a short code only: an upstream message can echo the prompt, which is the dream's words
        const code = j && typeof j.error === 'string' && /^[a-z_]{1,40}$/.test(j.error) ? j.error : 'no_picture';
        this.last = { status: res.status, ms: Math.round(this.now() - t0), aspect: d.aspect, error: code };
        return false;
      }
      const strip = await this.rasterize(j.dataUrl, d.PW, d.PH);
      if (stale()) return false;
      const palette = buildSharedPalette([strip], 8);
      d.pano = { quantized: quantizeWithBayer4x4(strip, palette, 34), scrollW: strip.width, bh: strip.height, maxScrollX: Math.max(0, strip.width - d.PW) };
      d.palette = palette; // sorted dark to bright
      d.halo = buildEyeHaloMask(d.PW, d.PH);
      d.ready = true;
      this.last = { status: res.status, ms: Math.round(this.now() - t0), aspect: d.aspect, model: j.model, cost: j.usage && typeof j.usage.cost === 'number' ? j.usage.cost : null };
      return true;
    } catch (e) {
      if (!stale()) this.last = { ms: Math.round(this.now() - t0), aspect: d.aspect, error: 'failed' };
      return false;
    } finally {
      d.ctrl = null;
    }
  }

  lineStart(i, estMs) {
    const d = this.d;
    if (!d || !Number.isInteger(i) || i < 0) return;
    d.line = i;
    const now = this.now();
    const bi = Math.min(i, d.n - 1);
    const dur = Math.max(TRANSITION_MS + 1, Number(estMs) > 0 ? Number(estMs) : 4000); // an estimate: the drift settles and holds if the line runs longer
    const prev = d.beat;
    if (prev && prev.i === bi && prev.dur !== Infinity) return; // already on this beat and drifting: keep going
    // A new beat ripples from wherever the last one is now. Not before the first painted frame (nothing to ripple
    // from), and not while the entry ripple runs: that one already shows the new beat, so a second ripple would
    // flick part of the frame back to the old beat when the entry ends (Fable review 11-30).
    const entering = d.enter && now - d.enter.t0 < TRANSITION_MS;
    const fromX = d.shown && !entering && prev && prev.i !== bi ? this._beatX(d, prev, now) : null;
    d.beat = { i: bi, t0: now, dur, fromX };
  }

  end(why) {
    this.gen++;
    const out = this._settle(why);
    this._drop();
    return out;
  }

  // The dream's house record, once: the breaker moves only for a dream that asked the house (hp 1).
  _settle(why) {
    const rec = this.rec;
    if (!rec) return null;
    this.rec = null;
    if (rec.hp === 1) {
      const store = this._store();
      const day = this.day();
      const m = readPixMiss(store, day); // read again: a new UTC day starts at 0:0
      let n = m.n;
      let c = m.c;
      if (rec.d && rec.d.shown) {
        n = 0;
        c = 0;
      } else if (why === 'cut' || why === 'yield') c = Math.min(999, c + 1);
      else n = Math.min(999, n + 1);
      writePixMiss(store, day, n, c);
      rec.hm = n;
      rec.hc = c;
    }
    return { hp: rec.hp, hs: rec.hs, hm: rec.hm, hc: rec.hc, cost: rec.cost };
  }

  _drop() {
    const d = this.d;
    this.d = null;
    if (d && d.halt) d.halt(null);
  }

  // The window for a beat: inside its stretch of the strip (zoneWindowX), drifting BEAT_DRIFT_PX right over its line.
  _beatX(d, beat, now) {
    const base = zoneWindowX(beat.i, d.n, d.pano.scrollW, d.PW);
    const k = clamp01((now - beat.t0) / beat.dur);
    const e = k * k * (3 - 2 * k);
    return Math.max(0, Math.min(d.pano.maxScrollX, base + Math.round(BEAT_DRIFT_PX * e)));
  }

  draw(pg, PW, PH) {
    const d = this.d;
    if (!d || !d.ready || d.bad || !pg || PW !== d.PW || PH !== d.PH) return false;
    try {
      return this._draw(d, pg);
    } catch (_) {
      d.bad = true; // the storybook carries the rest of this dream
      return false;
    }
  }

  _draw(d, pg) {
    const now = this.now();
    const PW = d.PW;
    const PH = d.PH;
    if (!d.frame) d.frame = pg.createImageData(PW, PH);
    if (!d.shown) {
      // The first painted frame ripples in from whatever the page's buffer holds now: the storybook's last frame.
      let from = null;
      try {
        from = pg.getImageData(0, 0, PW, PH);
      } catch (_) {
        from = null;
      }
      d.enter = from && from.data && from.data.length === PW * PH * 4 ? { t0: now, rgba: from.data } : null;
      if (!d.beat) d.beat = { i: Math.max(0, Math.min(d.line, d.n - 1)), t0: now, dur: Infinity, fromX: null }; // before line 0: hold still
      d.shown = true;
    }
    const kind = this.transition;
    const beat = d.beat;
    const curX = this._beatX(d, beat, now);
    const tb = beat.fromX == null ? 1 : clamp01((now - beat.t0) / TRANSITION_MS);
    const prevX = beat.fromX == null ? curX : beat.fromX;
    const te = d.enter ? clamp01((now - d.enter.t0) / TRANSITION_MS) : 1;
    const snap = te < 1 ? d.enter.rgba : null;
    if (te >= 1) d.enter = null;
    const bob = Math.max(-V_OVERSCAN, Math.min(V_OVERSCAN, Math.round(Math.sin(now * 0.0009) * 2)));
    const oy = V_OVERSCAN + bob;
    const src = d.pano.quantized.rgba;
    const srcW = d.pano.quantized.width;
    const dst = d.frame.data;
    const halo = d.halo;
    const tmp = d.tmp;
    const glint = d.palette[d.palette.length - 1] || [255, 255, 255];
    const base = d.palette[0] || [8, 10, 18];
    const haloR = Math.min(18, Math.round(base[0] * 0.25));
    const haloG = Math.min(20, Math.round(base[1] * 0.25));
    const haloB = Math.min(28, Math.round(base[2] * 0.32));
    for (let y = 0; y < PH; y++) {
      for (let x = 0; x < PW; x++) {
        const pIdx = y * PW + x;
        const dIdx = pIdx << 2;
        dst[dIdx + 3] = 255;
        if (snap) {
          const e = transitionSample(kind, x, y, te, PW, PH, tmp);
          if (!e.next) {
            const sIdx = (e.sy * PW + e.sx) << 2;
            dst[dIdx] = snap[sIdx];
            dst[dIdx + 1] = snap[sIdx + 1];
            dst[dIdx + 2] = snap[sIdx + 2];
            continue;
          }
        }
        if (halo[pIdx] === 1) {
          dst[dIdx] = haloR;
          dst[dIdx + 1] = haloG;
          dst[dIdx + 2] = haloB;
          continue;
        }
        const m = snap || tb >= 1 ? null : transitionSample(kind, x, y, tb, PW, PH, tmp);
        if (m && m.glint) {
          dst[dIdx] = glint[0];
          dst[dIdx + 1] = glint[1];
          dst[dIdx + 2] = glint[2];
          continue;
        }
        const sx = (!m || m.next ? curX : prevX) + (m ? m.sx : x);
        const sy = (m ? m.sy : y) + oy;
        const sIdx = (sy * srcW + sx) << 2;
        dst[dIdx] = src[sIdx];
        dst[dIdx + 1] = src[sIdx + 1];
        dst[dIdx + 2] = src[sIdx + 2];
      }
    }
    pg.putImageData(d.frame, 0, 0);
    const ga = pg.globalAlpha;
    pg.globalAlpha = 1;
    this.drawEyes(pg, PW, PH, { emotion: 'calm', nowMs: now });
    pg.globalAlpha = ga;
    return true;
  }
}

// What v3/next.html imports (?dreamtest=1): the four calls, plus the stage itself for a console or a harness.
export function attachDreamHooks(options) {
  const h = new DreamHooks(options || {});
  return {
    onDreamPrepare: (lines, opts) => h.prepare(lines, opts),
    onDreamLineStart: (i, estMs) => h.lineStart(i, estMs),
    onDreamEnd: (why) => h.end(why),
    draw: (pg, PW, PH, t) => h.draw(pg, PW, PH, t),
    stage: h,
  };
}

export function buildLocalMockDream(panelCount = 4, opts = {}) {
  if (opts.panorama) return buildLocalMockPanorama(panelCount);
  const w = 216;
  const h = 448;

  const presets = [
    {
      narration: 'Silver mist drifts quietly across the sleeping glass greenhouse tonight.',
      sky: ['#0b1329', '#1c3159', '#3d5e85'],
      accent: '#f5d487',
      orb: [0.78, 0.56, 0.14],
      hill: '#101d30',
    },
    {
      narration: 'Lantern ferns sway slowly as glowing pollen rises into indigo clouds.',
      sky: ['#091526', '#173859', '#2f6b80'],
      accent: '#8cf0d2',
      orb: [0.22, 0.62, 0.13],
      hill: '#0d212b',
    },
    {
      // Intentionally bright upper sky to stress-test the Bayer-dithered dark eye halo
      narration: 'Bright moonlit clouds shimmer softly above paper boats on quiet water.',
      sky: ['#9ed6e8', '#c6e8f2', '#4c6d91'],
      accent: '#ffe299',
      orb: [0.5, 0.2, 0.24],
      hill: '#1a2742',
    },
    {
      narration: 'Warm starlight settles over mossy stones until morning softly returns.',
      sky: ['#080e1f', '#1c2b4f', '#3d587d'],
      accent: '#ffe3a8',
      orb: [0.76, 0.7, 0.13],
      hill: '#0e1726',
    },
    {
      narration: 'Gentle rain taps softly on curled leaves beneath a quiet sky.',
      sky: ['#0a1626', '#1b3852', '#356078'],
      accent: '#b4e7ff',
      orb: [0.24, 0.58, 0.12],
      hill: '#0c1f2e',
    },
    {
      narration: 'Drifting fireflies gather around old roots and whisper slow lullabies.',
      sky: ['#0d1022', '#262447', '#4a3f6b'],
      accent: '#ffd875',
      orb: [0.74, 0.52, 0.12],
      hill: '#121226',
    },
  ];

  const panels = presets.slice(0, panelCount).map((cfg, index) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, cfg.sky[0]);
    grad.addColorStop(0.55, cfg.sky[1]);
    grad.addColorStop(1, cfg.sky[2]);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    const ox = w * cfg.orb[0];
    const oy = h * cfg.orb[1];
    const or = Math.min(w, h) * cfg.orb[2];
    const glow = ctx.createRadialGradient(ox, oy, or * 0.2, ox, oy, or * 3.0);
    glow.addColorStop(0, cfg.accent);
    glow.addColorStop(0.4, cfg.accent + '66');
    glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = cfg.hill;
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(0, h * 0.68);
    ctx.quadraticCurveTo(w * 0.3, h * 0.6, w * 0.55, h * 0.74);
    ctx.quadraticCurveTo(w * 0.78, h * 0.84, w, h * 0.66);
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = cfg.accent;
    for (let m = 0; m < 16; m++) {
      const px = w * (0.1 + ((m * 37 + index * 19) % 80) / 100);
      const py = h * (0.42 + ((m * 29 + index * 13) % 48) / 100);
      ctx.beginPath();
      ctx.arc(px, py, 2 + (m % 3), 0, Math.PI * 2);
      ctx.fill();
    }

    return {
      index,
      narration: cfg.narration,
      visualPrompt: 'Local procedural mock scene',
      imageDataUrl: c.toDataURL('image/png'),
    };
  });

  return {
    title: 'Greenhouse Moon Drift (Mock)',
    mood: 'nocturnal calm',
    mode: 'parallel',
    panels,
  };
}

// A wide 21:9 night strip for Run Mock in panorama mode: dark open sky on top, one tinted glow per beat from
// left to right over rolling hills, so the pan and the beat timing can be checked for $0.
function buildLocalMockPanorama(panelCount) {
  const n = Math.max(3, Math.min(6, panelCount || 4));
  const w = 1344;
  const h = 576;
  const lines = [
    'Silver mist drifts quietly across the sleeping glass greenhouse tonight.',
    'Lantern ferns sway slowly as glowing pollen rises into indigo clouds.',
    'Bright moonlit clouds shimmer softly above paper boats on quiet water.',
    'Warm starlight settles over mossy stones until morning softly returns.',
    'Gentle rain taps softly on curled leaves beneath a quiet sky.',
    'Drifting fireflies gather around old roots and whisper slow lullabies.',
  ];
  const tints = ['#f5d487', '#8cf0d2', '#b4e7ff', '#ffe3a8', '#c9a7ff', '#ffd875'];
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, '#060a18');
  sky.addColorStop(0.3, '#0b1530');
  sky.addColorStop(0.65, '#1c3159');
  sky.addColorStop(1, '#2a4a6e');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#e8eefc';
  for (let k = 0; k < 90; k++) {
    const sx = (k * 151) % w;
    const sy = ((k * 37) % Math.round(h * 0.26)) + 4;
    ctx.fillRect(sx, sy, 2, 2);
  }
  for (let i = 0; i < n; i++) {
    const cx = ((i + 0.5) / n) * w;
    const cy = h * (0.52 + 0.08 * Math.sin(i * 1.7));
    const r = h * 0.11;
    const glow = ctx.createRadialGradient(cx, cy, r * 0.15, cx, cy, r * 2.6);
    glow.addColorStop(0, tints[i % tints.length]);
    glow.addColorStop(0.45, tints[i % tints.length] + '55');
    glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow;
    ctx.fillRect(cx - r * 3, cy - r * 3, r * 6, r * 6);
  }
  ctx.fillStyle = '#0e1726';
  ctx.beginPath();
  ctx.moveTo(0, h);
  for (let x = 0; x <= w; x += 16) ctx.lineTo(x, h * (0.74 + 0.07 * Math.sin(x / 140) + 0.04 * Math.sin(x / 47)));
  ctx.lineTo(w, h);
  ctx.closePath();
  ctx.fill();
  return {
    title: 'Greenhouse Moon Drift (Mock Panorama)',
    mood: 'nocturnal calm',
    mode: 'panorama',
    panoramaDataUrl: c.toDataURL('image/png'),
    panels: lines.slice(0, n).map((narration, index) => ({ index, narration, visualPrompt: 'Local procedural mock scene' })),
  };
}
