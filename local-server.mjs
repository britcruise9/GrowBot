#!/usr/bin/env node
/**
 * GrowBot localhost runner (zero dependencies, Node 18+).
 *
 * Serves GrowBot's static app on http://localhost:8080, stubs /api/* routes so
 * the page boots without GrowBot's cloud backend, and reverse-proxies
 * /local-llm/v1/* to your local OpenAI-compatible server (Ollama, LM Studio,
 * llama.cpp, vLLM) with streaming intact.
 *
 * Only this page may use it: every request must name a localhost Host
 * (localhost, 127.0.0.1 or [::1] on PORT), and a request that carries an
 * Origin header must come from that same host. Other websites get 403.
 *
 * Usage:
 *   node local-server.mjs
 *   PORT=8080 UPSTREAM_LLM=http://127.0.0.1:11434 node local-server.mjs
 *   WHISPER_URL=http://127.0.0.1:8178/inference node local-server.mjs
 */

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';
const UPSTREAM_LLM = (process.env.UPSTREAM_LLM || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const WHISPER_URL = (process.env.WHISPER_URL || '').trim();

// The app/ folder next to this file (GROWBOT_APP_DIR overrides)
const APP_DIR = path.resolve(process.env.GROWBOT_APP_DIR || path.join(__dirname, 'app'));

// Host names this page may be opened under. A wildcard bind address is not a name a browser uses.
const HOST_NAMES = ['localhost', '127.0.0.1', '[::1]'];
const hostEnv = HOST.toLowerCase();
if (hostEnv && hostEnv !== '0.0.0.0' && hostEnv !== '::') {
  HOST_NAMES.push(hostEnv.includes(':') && !hostEnv.startsWith('[') ? '[' + hostEnv + ']' : hostEnv);
}
const ALLOWED_HOSTS = new Set(HOST_NAMES.map((h) => h + ':' + PORT));
if (PORT === 80) HOST_NAMES.forEach((h) => ALLOWED_HOSTS.add(h));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico':  'image/x-icon',
  '.woff2':'font/woff2',
  '.woff': 'font/woff',
  '.mp4':  'video/mp4',
  '.wav':  'audio/wav',
  '.mp3':  'audio/mpeg',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
};

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function proxyRequest(req, res, targetUrlStr, { stream = false } = {}) {
  let target;
  try {
    target = new URL(targetUrlStr);
  } catch {
    return sendJson(res, 500, { error: 'Invalid upstream URL', target: targetUrlStr });
  }

  const transport = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: target.host };
  // Drop origin/referer so local servers (Ollama/LM Studio) treat this as a direct local call
  delete headers.origin;
  delete headers.referer;
  delete headers['accept-encoding']; // avoid compressed SSE buffering issues

  const upstreamReq = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers };
      // Strip upstream CORS headers so other sites cannot read replies. The Host and
      // Origin checks at the top of the request handler stop them sending at all.
      for (const k of Object.keys(outHeaders)) {
        if (k.toLowerCase().startsWith('access-control-')) delete outHeaders[k];
      }

      if (stream) {
        outHeaders['Cache-Control'] = 'no-cache, no-transform';
        outHeaders['X-Accel-Buffering'] = 'no';
      }

      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      if (stream && typeof res.flushHeaders === 'function') res.flushHeaders();
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      sendJson(res, 502, {
        error: 'Could not reach local server',
        detail: err.code || err.message,
        upstream: targetUrlStr,
      });
    } else {
      res.end();
    }
  });

  req.on('aborted', () => upstreamReq.destroy());
  res.on('close', () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });

  req.pipe(upstreamReq);
}

function handleApi(req, res, urlObj) {
  const p = urlObj.pathname;

  // `fast` is required at boot or next.html waits through 3 failed retries before booting
  if (p === '/api/config') {
    return sendJson(res, 200, {
      ok: true,
      local: true,
      mode: 'localhost',
      fast: 'local',
      fe: 0,
    });
  }

  if (p === '/api/device') {
    return sendJson(res, 200, {
      ok: true,
      local: true,
      id: 'local-dev',
      credits: 0,
      freeLane: false,
      note: 'Localhost stub: configure DIY server at http://localhost:' + PORT + '/local-llm/v1',
    });
  }

  // Ears call /api/llm?target=groq-audio
  if (p === '/api/llm') {
    const target = urlObj.searchParams.get('target') || '';
    if (target === 'groq-audio') {
      if (WHISPER_URL) {
        return proxyRequest(req, res, WHISPER_URL);
      }
      return sendJson(res, 501, {
        error: 'Local speech-to-text is not configured.',
        hint: 'Type in chat, or restart local-server.mjs with WHISPER_URL pointing at a local whisper.cpp server.',
      });
    }
    return sendJson(res, 501, {
      error: 'Cloud LLM endpoint is unavailable on localhost.',
      hint: 'Set your DIY server URL to http://localhost:' + PORT + '/local-llm/v1',
    });
  }

  // Swallow optional telemetry/journal posts cleanly so the browser console stays quiet
  if (p === '/api/journal' || p === '/api/log' || p === '/api/events') {
    req.resume();
    res.writeHead(204);
    return res.end();
  }

  return sendJson(res, 501, {
    error: 'Cloud-only endpoint unavailable on localhost',
    path: p,
  });
}

function serveStatic(req, res, urlObj) {
  let reqPath;
  try {
    reqPath = decodeURIComponent(urlObj.pathname);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  if (reqPath.includes('\0')) return sendText(res, 400, 'Bad Request');
  if (reqPath === '/' || reqPath === '/index.html') {
    reqPath = '/v3/next.html';
  }

  const resolved = path.resolve(APP_DIR, '.' + reqPath);
  if (resolved !== APP_DIR && !resolved.startsWith(APP_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }

  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found: ' + reqPath);
    }

    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(resolved).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  // Before any routing: a localhost Host only (stops DNS rebinding), and an
  // Origin, when sent, must be this same page (stops other sites' form posts).
  const host = String(req.headers.host || '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) return sendText(res, 403, 'Forbidden host');
  const origin = req.headers.origin;
  if (origin !== undefined && String(origin).toLowerCase() !== 'http://' + host) {
    return sendText(res, 403, 'Forbidden origin');
  }

  let urlObj;
  try {
    urlObj = new URL(req.url || '/', 'http://localhost');
  } catch {
    return sendText(res, 400, 'Bad Request');
  }

  // Local LLM proxy: only the OpenAI-style /v1/ routes (no model pulls or deletes).
  // No CORS headers and no preflight handler.
  if (urlObj.pathname === '/local-llm' || urlObj.pathname.startsWith('/local-llm/')) {
    const suffix = urlObj.pathname.slice('/local-llm'.length);
    if (!suffix.startsWith('/v1/') || /%2f|%5c/i.test(suffix)) return sendText(res, 404, 'Not found');
    return proxyRequest(req, res, UPSTREAM_LLM + suffix + urlObj.search, { stream: true });
  }

  if (urlObj.pathname.startsWith('/api/')) {
    return handleApi(req, res, urlObj);
  }

  return serveStatic(req, res, urlObj);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('GrowBot localhost server running');
  console.log(`  App dir:      ${APP_DIR}`);
  console.log(`  Open in PC:   http://localhost:${PORT}`);
  console.log(`  DIY LLM URL:  http://localhost:${PORT}/local-llm/v1`);
  console.log(`  Proxying to:  ${UPSTREAM_LLM}`);
  console.log(`  Local STT:    ${WHISPER_URL || 'not set (type to chat, or set WHISPER_URL)'}`);
  console.log('');
  if (!fs.existsSync(path.join(APP_DIR, 'v3', 'next.html'))) {
    console.warn('  WARNING: v3/next.html not found in APP_DIR. Set GROWBOT_APP_DIR to your app folder.');
  }
});
