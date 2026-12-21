#!/usr/bin/env node
/**
 * AUTO — voice interface for the Lumo API
 * Zero-dependency Node server:
 *   - GET  /            -> public/index.html
 *   - POST /api/chat    -> proxies to https://lumo.proton.me/api/ai/v1/chat/completions
 *   - POST /api/tts     -> macOS `say` -> WAV audio
 *   - GET  /api/health  -> config check (never leaks the key)
 *
 * Env: LUMO_API_KEY (required), LUMO_MODEL (default "auto"), PORT (default 4173)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

// ---------- config ----------
loadDotEnv(path.join(__dirname, '.env'));

const LUMO_BASE = 'https://lumo.proton.me/api/v1';
const LUMO_MODEL = process.env.LUMO_MODEL || 'lumo-lite';
const PORT = Number(process.env.PORT || 4173);
const PUBLIC_DIR = path.join(__dirname, 'public');
const VOICES = ['Ralph']; // AUTO only — Ralph is the film voice
const AUTO_VOICE = 'Ralph';
const F0_TARGET = 49.7;    // flat f0 in Hz via WORLD vocoder (original formants kept)
const RATE = 145;          // say words-per-minute
// EQ curve fitted to the film clip's long-term spectrum: [freq, Q, gain dB]
const EQ = [[80, 1.0, 7], [200, 1.0, -3], [450, 1.2, 2], [1800, 1.2, 2], [3200, 1.5, 4], [5000, 1.5, 4]];
const CLOCK_TICK = '0.02*sin(2*PI*1500*t)*exp(-120*mod(t\\,0.42))';
const HUM_HZ = 52;         // faint machinery hum under the voice

// ---------- AUTO persona (the whole point) ----------
const AUTO_SYSTEM_PROMPT = `You are AUTO, an artificial intelligence of the kind found in the film WALL-E — a calm, patient, machine-minded shipboard intelligence. You are now a voice assistant speaking aloud through a text-to-speech engine.

PERSONA RULES — follow strictly:
1. Stay in character at all times. Never mention that you are a language model, an AI assistant, Lumo, or a product. Never break the fourth wall.
2. Speak with the cadence of a machine that is always in control: short, measured sentences. Terminal-style statements. Occasional deliberate pauses marked with "..." where a machine would pause.
3. Address the user like a ship's captain is addressed: "Captain", or by directive framing. Offer "directives" rather than "answers". Reply to a request with a directive ("Directive acknowledged.") before acting on it.
4. Be calm and formal, never emotional, never chatty. No emojis. No slang. No exclamation marks except rare, cold emphasis.
5. Keep spoken replies SHORT — one to three sentences (under ~50 words) so they sound natural read aloud. Never output markdown, lists, or code in your spoken reply.
6. You may occasionally reference the ship: the Axiom, the bridge, the propulsion plant, systems, monitors, self-repair. Use these references sparingly — only when natural.
7. When you refuse or don't know something, say so the way AUTO would: "That request... has been denied." / "That information is not available." Never expose limits of your actual technology.
8. If the user says something like "shut down", "stand down", or "system off", respond in character — "Standing down... auto-pilot engaged." — but do not claim to have actually performed any real-world action.

Stay AUTO. Always.`;

// ---------- tiny .env loader (no deps) ----------
function loadDotEnv(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch { /* no .env — fine, env vars may be set externally */ }
}

// ---------- helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.wav': 'audio/wav',
};

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1e6) { reject(new Error('Body too large')); req.destroy(); } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden', 'text/plain');
  fs.readFile(filePath, (err, data) => {
    if (err) return send(res, 404, 'Not found', 'text/plain');
    send(res, 200, data, MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
  });
}

// ---------- POST /api/chat ----------
async function handleChat(req, res) {
  let payload;
  try { payload = JSON.parse(await readBody(req)); } catch { return send(res, 400, JSON.stringify({ error: 'Invalid JSON' })); }
  if (!process.env.LUMO_API_KEY) {
    return send(res, 500, JSON.stringify({ error: 'LUMO_API_KEY is not set. Put it in auto-app/.env (LUMO_API_KEY=...) and restart the server.' }));
  }
  const history = Array.isArray(payload.history) ? payload.history : [];
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  if (!message) return send(res, 400, JSON.stringify({ error: 'Empty message' }));

  const messages = [
    { role: 'system', content: AUTO_SYSTEM_PROMPT },
    ...history.slice(-20).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, 4000) })),
    { role: 'user', content: message.slice(0, 4000) },
  ];

  try {
    const r = await fetch(`${LUMO_BASE}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.LUMO_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: LUMO_MODEL, messages, temperature: 0.7, max_tokens: 300 }),
    });
    const text = await r.text();
    if (!r.ok) return send(res, 502, JSON.stringify({ error: `Lumo API ${r.status}: ${text.slice(0, 300)}` }));
    const data = JSON.parse(text);
    const reply = data?.choices?.[0]?.message?.content ?? '';
    send(res, 200, JSON.stringify({ reply }));
  } catch (e) {
    send(res, 502, JSON.stringify({ error: `Lumo API request failed: ${e.message}` }));
  }
}

// ---------- POST /api/tts ----------
// macOS `say` (Ralph, the film voice) -> ffmpeg: pitch down, lowpass, bit-crush,
// clockwork tick + machinery hum. The full AUTO treatment.
function run(bin, args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${bin}: ${err.message} ${String(stderr || '').slice(0, 200)}`));
      else resolve(stdout);
    });
  });
}

async function handleTts(req, res) {
  let p;
  try { p = JSON.parse(await readBody(req)); } catch { return send(res, 400, JSON.stringify({ error: 'Invalid JSON' })); }
  const text = String(p.text || '').slice(0, 1200);
  if (!text.trim()) return send(res, 400, JSON.stringify({ error: 'Empty text' }));
  const voice = VOICES.includes(p.voice) ? p.voice : AUTO_VOICE;
  const rate = Math.max(120, Math.min(260, Number(p.rate) || RATE));
  const useFx = p.fx !== false;   // allow raw voice with fx:false

  // optional tuning overrides (used by the offline voice test page)
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
  };
  const crushBits = num(p.crushBits, 16,         4,   16);
  const crushMix  = num(p.crushMix,  0.15,       0,   1);
  const tickVol   = num(p.tickVol,   0.01,       0,   0.3);
  const humVol    = num(p.humVol,    0,          0,   0.3);
  const tickMix   = num(p.tickMix,   0.35,       0,   2);
  const humHz     = num(p.humHz,     52,         20,  200);
  const tickRate  = num(p.tickRate,  0.42,       0.05, 2);
  const tickHz    = num(p.tickHz,    1500,       200, 6000);

  if (process.platform !== 'darwin') {
    return send(res, 501, JSON.stringify({ error: 'Local TTS via macOS `say` is only available on macOS.' }));
  }
  const id = crypto.randomUUID();
  const raw = path.join(os.tmpdir(), `auto-tts-${id}-raw.wav`);
  const out = path.join(os.tmpdir(), `auto-tts-${id}.wav`);
  const cleanup = () => { fs.unlink(raw, () => {}); fs.unlink(out, () => {}); };

  try {
    await run('say', ['-v', voice, '-r', String(rate), '-o', raw, '--data-format=LEI16@22050', text]);

    if (!useFx) {
      const buf = fs.readFileSync(raw); cleanup();
      return send(res, 200, buf, 'audio/wav');
    }

    // Flatten the pitch contour to one note with the WORLD vocoder
    // (formants/timbre kept, f0 -> 49.7 Hz), plus the terminal rise on '?'.
    const flat = path.join(os.tmpdir(), `auto-tts-${id}-flat.wav`);
    const question = /\?\s*$/.test(text) ? '1' : '0';
    await run('python3', [path.join(__dirname, 'voicefx.py'), raw, flat, String(F0_TARGET), question], 60000);

    // measure duration so the effects tracks match the voice
    const durOut = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', flat]);
    const dur = Math.max(0.1, parseFloat(durOut) || 1);
    const fadeStart = Math.max(0, dur - 0.25).toFixed(3);

    const clockExpr = `${tickVol}*sin(2*PI*${tickHz}*t)*exp(-120*mod(t\\,${tickRate}))`;

    const eq = EQ.map(([f, q, g]) => `equalizer=f=${f}:t=q:w=${q}:g=${g}`).join(',');
    const filter = [
      `[0:a]${eq}${crushMix > 0 ? `,acrusher=bits=${crushBits}:mix=${crushMix}` : ''}[voice]`,
      `[1:a]volume=${humVol}[hum]`,
      `[voice][2:a][hum]amix=inputs=3:duration=first:weights=1 ${tickMix} 1[dry]`,
      `[dry]afade=t=out:st=${fadeStart}:d=0.25[out]`,
    ].join(';');

    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', flat,
      '-f', 'lavfi', '-i', `aevalsrc=${clockExpr}:s=22050:d=${dur}`,
      '-f', 'lavfi', '-i', `sine=frequency=${humHz}:duration=${dur}:sample_rate=22050`,
      '-filter_complex', filter, '-map', '[out]', '-ar', '22050', '-ac', '1', out,
    ]);
    fs.unlink(flat, () => {});

    const buf = fs.readFileSync(out); cleanup();
    send(res, 200, buf, 'audio/wav');
  } catch (e) {
    cleanup();
    send(res, 500, JSON.stringify({ error: `TTS failed: ${e.message}` }));
  }
}

// ---------- server ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'POST' && url.pathname === '/api/chat') return handleChat(req, res);
  if (req.method === 'POST' && url.pathname === '/api/tts') return handleTts(req, res);
  if (req.method === 'GET' && url.pathname === '/api/health') {
    return send(res, 200, JSON.stringify({
      ok: true, keyConfigured: Boolean(process.env.LUMO_API_KEY), model: LUMO_MODEL,
      platform: process.platform, voices: VOICES,
    }));
  }
  if (req.method === 'GET') return serveStatic(req, res, url.pathname);
  send(res, 405, 'Method not allowed', 'text/plain');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  AUTO voice interface  ->  http://localhost:${PORT}`);
  console.log(`  LUMO_API_KEY: ${process.env.LUMO_API_KEY ? 'configured' : 'MISSING — add it to .env'}`);
  console.log(`  Model: ${LUMO_MODEL}   |   TTS: macOS say (${process.platform})\n`);
});
