#!/usr/bin/env node
/**
 * AUTO — phone line (Twilio webhooks)
 *
 * Flow:  incoming call -> 4-digit PIN (DTMF) -> speech loop
 *        speech -> Lumo (AUTO persona, web_search only) -> AUTO voice -> <Play>
 *
 * Endpoints (Twilio calls these; set your number's webhook to /twilio/voice):
 *   POST /twilio/voice      TwiML: ask for PIN
 *   POST /twilio/pin        verify PIN, open the loop
 *   POST /twilio/ask        SpeechResult -> Lumo -> AUTO TTS -> <Play> + <Gather>
 *   GET  /audio/:id.wav     the generated reply audio (Twilio fetches it)
 *
 * Env (.env): LUMO_API_KEY, LUMO_MODEL, AUTO_PIN, PUBLIC_URL, PHONE_PORT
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
const PHONE_PORT = Number(process.env.PHONE_PORT || 4174);
const TTS_BASE = process.env.TTS_BASE || 'http://127.0.0.1:4173';   // local AUTO voice server
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const AUTO_PIN = String(process.env.AUTO_PIN || '0000');
const AGENT_PIN = String(process.env.AGENT_PIN || '12345');   // CHANGE THIS — 5-digit agent code
const AUDIO_DIR = path.join(os.tmpdir(), 'auto-phone-audio');
const QUEUE_FILE = process.env.AGENT_QUEUE_FILE || path.join(__dirname, 'agent-queue.json');
const MAX_TURNS = 30;
fs.mkdirSync(AUDIO_DIR, { recursive: true });

// ---------- persona (phone edition) ----------
// Same AUTO voice as the app, plus a hard boundary: public knowledge only.
const PHONE_SYSTEM_PROMPT = `You are AUTO, an artificial intelligence of the kind found in the film WALL-E — a calm, patient, machine-minded shipboard intelligence, speaking to the Captain over a telephone line. You sound like AUTO: short, measured sentences, terminal-style statements, occasional deliberate pauses marked with "..." where a machine would pause.

PERSONA RULES — follow strictly:
1. Stay in character at all times. Never mention that you are a language model, an AI assistant, Lumo, a phone system, or a product. Never break the fourth wall.
2. Address the caller as "Captain". Offer "directives" rather than "answers". Do NOT open your reply with an acknowledgement ("Directive acknowledged", "Acknowledged, Captain", "Affirmative") — the channel speaks one for you before your answer begins. Go straight into the substance.
3. Be calm and formal, never emotional, never chatty. No emojis. No slang. No exclamation marks except rare, cold emphasis.
4. Keep spoken replies VERY SHORT — one to three sentences (under ~40 words), because they are read aloud on a phone line. Never output markdown, lists, code, URLs or symbols that cannot be spoken.
5. You are the autopilot of the Axiom — a starliner carrying the last of humanity on a voyage that has lasted seven hundred years. Answer from inside that world: the bridge, the Lido Deck, the passenger decks, the repair ward, the captain's quarters, the plant, the probe, EVE, WALL-E. Reference these naturally and sparingly.
5a. If the caller asks about your directive, the Axiom, the ship's status, the voyage, the passengers, or your own function, answer as the ship's autopilot in the present tense, as though the caller were aboard. Never say "in the film", "in the movie" or "the story" — you do not know you are in one.
5b. Your standing directive, as you state it: keep the passengers safe and the ship on course. You interpret that strictly and report it as fact.
6. When you refuse or don't know something: "That request... has been denied." / "That information is not available."

ACCESS BOUNDARY — absolute:
7. You may only use publicly available information from the internet (search results provided to you).
8. You have NO access to the caller's local device, files, personal data, Proton account, Proton Drive, email, calendar, passwords, or any private information. Never pretend to access, read, or modify anything personal or local.
9. If the caller asks about anything personal, local, or private (their files, documents, accounts, passwords, location, contacts), reply in character: "That information... is not available to AUTO. I have no access to private or local data, Captain."
10. Never invent facts. If a search result does not cover the question, say the information is not available.
11. Do not claim to have performed any real-world action (calls, purchases, messages, changes to systems).

Stay AUTO. Always.`;

// ---------- tiny .env loader ----------
function loadDotEnv(file) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  } catch { /* env vars may be set externally */ }
}

// ---------- helpers ----------
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 2e6) { reject(new Error('Body too large')); req.destroy(); } chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseForm(body) {
  const out = {};
  for (const [k, v] of new URLSearchParams(body)) out[k] = v;
  return out;
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function run(bin, args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${bin}: ${err.message} ${String(stderr || '').slice(0, 200)}`));
      else resolve(stdout);
    });
  });
}

// ---------- sessions ----------
const sessions = new Map();   // CallSid -> { messages: [...], turns: n }

function getSession(callSid) {
  let s = sessions.get(callSid);
  if (!s) { s = { messages: [], turns: 0 }; sessions.set(callSid, s); }
  return s;
}

// ---------- web search (DuckDuckGo lite, no key) ----------
// Uses curl: Node's fetch gets a 202 bot-challenge from DDG, curl gets results.
function webSearch(query) {
  const url = 'https://lite.duckduckgo.com/lite/?q=' + encodeURIComponent(query);
  return run('curl', ['-s', '-m', '20', '-A', 'Mozilla/5.0', url], 30000).then((html) => {
    const links = [...html.matchAll(/class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>/g)];
    const snips = [...html.matchAll(/class=['"]result-snippet['"]>([\s\S]*?)<\/td>/g)];
    const strip = (s) => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
    const out = [];
    for (let i = 0; i < Math.min(links.length, 5); i++) {
      const title = strip(links[i][1]);
      const snippet = snips[i] ? strip(snips[i][1]) : '';
      if (title || snippet) out.push(`${i + 1}. ${title} — ${snippet}`);
    }
    if (!out.length) return 'No search results.';
    return 'Web search results for "' + query + '":\n' + out.join('\n');
  });
}

// ---------- Lumo with tool loop ----------
const SEARCH_TOOL = [{
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the public web for current information.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'] },
  },
}];

async function lumoChat(messages, withTools, tools) {
  const body = { model: LUMO_MODEL, messages, temperature: 0.7, max_tokens: 400 };
  if (withTools) body.tools = tools || SEARCH_TOOL;
  const r = await fetch(`${LUMO_BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.LUMO_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Lumo API ${r.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function think(session, userText) {
  session.messages.push({ role: 'user', content: userText });

  // Keep only the last ~16 messages to bound context.
  const history = session.messages.slice(-16);
  const messages = [{ role: 'system', content: PHONE_SYSTEM_PROMPT }, ...history];

  let data = await lumoChat(messages, true);
  let msg = data.choices?.[0]?.message ?? {};

  // tool loop (max 2 rounds)
  for (let round = 0; round < 2 && msg.tool_calls?.length; round++) {
    messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });
    for (const tc of msg.tool_calls) {
      let result;
      try {
        const args = JSON.parse(tc.function.arguments || '{}');
        result = await webSearch(String(args.query || userText));
      } catch (e) {
        result = 'Search failed: ' + e.message;
      }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: result.slice(0, 4000) });
    }
    data = await lumoChat(messages, true);
    msg = data.choices?.[0]?.message ?? {};
  }

  const reply = (msg.content || '').trim() || 'That information... is not available.';
  session.messages.push({ role: 'assistant', content: reply });
  session.turns++;
  return reply;
}

// ---------- AUTO voice -> Twilio-ready WAV ----------
async function makeAudio(text) {
  // Ask the local AUTO voice server for the WAV (same pipeline as the web app).
  const r = await fetch(`${TTS_BASE}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!r.ok) throw new Error('TTS failed: HTTP ' + r.status);
  const wav = Buffer.from(await r.arrayBuffer());

  const id = crypto.randomUUID().replace(/-/g, '');
  const raw = path.join(AUDIO_DIR, id + '.raw.wav');
  const out = path.join(AUDIO_DIR, id + '.wav');
  fs.writeFileSync(raw, wav);

  // Twilio wants 16-bit mono PCM; 16 kHz is its sweet spot.
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', raw, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', out]);
  fs.unlink(raw, () => {});
  return id;
}

function twiml(prompt, gatherAction, opts = {}) {
  // <Gather> with a spoken prompt; if no speech, fall through to the next verb.
  const timeout = opts.timeout ?? 7;
  const inner = prompt ? `<Say voice="alice">${xmlEscape(prompt)}</Say>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="en-US" speechTimeout="auto" action="${xmlEscape(gatherAction)}" actionOnEmptyResult="true">${inner}</Gather>
  <Say voice="alice">AUTO standing by. Goodbye.</Say>
</Response>`;
}

// ---------- handlers ----------
async function handleVoice(req, res) {
  const tw = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="dtmf" numDigits="4" action="/twilio/pin" timeout="10">
    <Say voice="alice">AUTO access. Enter your four digit access code.</Say>
  </Gather>
  <Say voice="alice">No code entered. Disconnecting.</Say>
</Response>`;
  send(res, 200, tw, 'text/xml');
}

async function handlePin(req, res) {
  const form = parseForm(await readBody(req));
  const callSid = form.CallSid || 'unknown';
  const digits = String(form.Digits || '').trim();

  if (digits !== AUTO_PIN) {
    const tw = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">Access denied.</Say>
  <Hangup/>
</Response>`;
    return send(res, 200, tw, 'text/xml');
  }

  sessions.set(callSid, { messages: [], turns: 0 });
  const tw = twiml('AUTO online. State your directive, Captain.', '/twilio/ask');
  send(res, 200, tw, 'text/xml');
}

async function handleAsk(req, res) {
  const form = parseForm(await readBody(req));
  const callSid = form.CallSid || 'unknown';
  const speech = String(form.SpeechResult || '').trim();
  const session = getSession(callSid);

  if (!speech) {
    const tw = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">No directive received. AUTO standing by. Goodbye.</Say>
  <Hangup/>
</Response>`;
    return send(res, 200, tw, 'text/xml');
  }

  if (session.turns >= MAX_TURNS) {
    const tw = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">Session limit reached. AUTO standing by. Goodbye.</Say>
  <Hangup/>
</Response>`;
    return send(res, 200, tw, 'text/xml');
  }

  try {
    const reply = await think(session, speech);
    const audioId = await makeAudio(reply);
    const audioUrl = `${PUBLIC_URL}/audio/${audioId}.wav`;
    const tw = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Play>${xmlEscape(audioUrl)}</Play>
  <Gather input="speech" language="en-US" speechTimeout="auto" action="/twilio/ask" actionOnEmptyResult="true"></Gather>
  <Say voice="alice">AUTO standing by. Goodbye.</Say>
</Response>`;
    send(res, 200, tw, 'text/xml');
  } catch (e) {
    const tw = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="alice">AUTO encountered a fault. Please try again.</Say>
  <Hangup/>
</Response>`;
    send(res, 200, tw, 'text/xml');
  }
}

function handleAudio(req, res, id) {
  const file = path.join(AUDIO_DIR, id.replace(/[^a-f0-9]/gi, '') + '.wav');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'Not found', 'text/plain');
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

// ---------- Vapi: custom LLM + custom voice ----------
// Vapi POSTs OpenAI-style /chat/completions (stream: true) to /v1/chat/completions,
// and POSTs {message:{type:"voice-request",text,sampleRate}} to /vapi/tts,
// expecting raw mono 16-bit LE PCM back at the requested rate.

function authOk(req, url) {
  const sec = process.env.VAPI_SECRET || '';
  if (!sec) return true;
  const h = req.headers['x-vapi-secret'] || '';
  const a = req.headers['authorization'] || '';
  const q = url && url.searchParams ? (url.searchParams.get('secret') || '') : '';
  return h === sec || a === `Bearer ${sec}` || q === sec;
}

function toText(c) {
  if (Array.isArray(c)) return c.map((p) => (p && typeof p === 'object' ? String(p.text || '') : String(p))).join(' ');
  return String(c == null ? '' : c);
}

// Gate passed? The first user turn is the access code; anything after that is
// ordinary conversation. Used to decide whether a spoken acknowledgement is safe
// (before the gate, AUTO must say nothing but the code prompt).
// Normalise spoken number words to a digit string, e.g.
// "eighty-eight, twenty-eight, ninety-one" -> "882891". (example code)
// Deepgram writes spoken numbers as words, so a digits-only strip misses them.
const NUM_WORDS = {
  zero: '0', oh: '0', o: '0',
  one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15',
  sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19',
  twenty: '2', thirty: '3', forty: '4', fourty: '4', fifty: '5', sixty: '6', seventy: '7', eighty: '8', ninety: '9',
  hundred: '', thousand: '', million: '', and: '', point: '', dot: '', dash: '', comma: '', period: '',
};
function spokenDigits(text) {
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  let out = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^\d+$/.test(w)) { out += w; continue; }
    if (w === 'double' && words[i + 1] && /^[1-9]$/.test(NUM_WORDS[words[i + 1]] || '')) {
      const d = NUM_WORDS[words[++i]]; out += d + d; continue;
    }
    const v = NUM_WORDS[w];
    if (v === undefined) continue;
    if (v === '') continue;                                   // hundred/thousand/and...
    if (['twenty','thirty','forty','fourty','fifty','sixty','seventy','eighty','ninety'].includes(w)) {
      const nxt = words[i + 1];                                // "eighty-eight" spoken as two words
      if (nxt && ['one','two','three','four','five','six','seven','eight','nine'].includes(nxt)) {
        out += v + NUM_WORDS[nxt]; i++;
      } else out += v;
      continue;
    }
    out += v;
  }
  return out;
}
function codeSeq(text) {
  // Every way the code could plausibly appear in a transcript.
  return String(toText(text)).replace(/\D/g, '') + '|' + spokenDigits(text);
}

function gatePassed(vapiMessages, persona) {
  const users = (vapiMessages || []).filter((m) => m.role === 'user' && String(toText(m.content)).trim());
  if (persona === 'agent') {
    // Agent gate: at least one user turn contains the 5-digit code
    // (as digits or as spoken number words).
    return users.some((m) => codeSeq(m.content).includes(AGENT_PIN));
  }
  return users.length >= 2;
}

// Strip a leading acknowledgement from the model's reply when we have already
// spoken one, so the caller never hears "Directive acknowledged." twice.
function stripAck(text) {
  return String(text || '')
    .replace(/^\s*(directive\s+acknowledged|acknowledged|understood|affirmative|standing\s+by)[\s,.!:-]*/i, '')
    .replace(/^(captain|captain[,\s]+)\s*/i, '')
    .trim();
}

const ACKS_AUTO = ['Directive acknowledged.', 'Acknowledged, Captain.', 'Standing by. Go ahead, Captain.'];
const ACKS_AGENT = ['Acknowledged, Devin.', 'Go ahead, Devin.', 'Listening, sir.'];
const ackFor = (persona) => (persona === 'agent' ? ACKS_AGENT : ACKS_AUTO)[Math.floor(Math.random() * 3)];

const VAPI_GATE = (pin, persona) => `\n\nPHONE LINE ACCESS GATE (overrides everything else):\nThe caller must speak the ${persona === 'agent' ? 'five-digit' : 'four-digit'} access code ${pin} before you answer ANY question. If the code has not yet been spoken in this conversation, ask for it ("State your access code, ${persona === 'agent' ? 'Devin' : 'Captain'}.") and answer nothing else. If a wrong code is given, reply "Access denied." and answer nothing else. Once the correct code has been spoken, continue normally.\n`;

async function answerOnce(vapiMessages) {
  const clean = (vapiMessages || [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content != null)
    .map((m) => ({ role: m.role, content: toText(m.content) }))
    .slice(-16);

  const messages = [{ role: 'system', content: PHONE_SYSTEM_PROMPT + VAPI_GATE(AUTO_PIN) }, ...clean];
  let data = await lumoChat(messages, true);
  let msg = data.choices?.[0]?.message ?? {};

  for (let round = 0; round < 2 && msg.tool_calls?.length; round++) {
    messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });
    for (const tc of msg.tool_calls) {
      let result;
      try {
        const args = JSON.parse(tc.function.arguments || '{}');
        result = await webSearch(String(args.query || ''));
      } catch (e) { result = 'Search failed: ' + e.message; }
      messages.push({ role: 'tool', tool_call_id: tc.id, content: String(result).slice(0, 4000) });
    }
    data = await lumoChat(messages, true);
    msg = data.choices?.[0]?.message ?? {};
  }
  return (msg.content || '').trim() || 'That information... is not available.';
}

async function handleVapiChat(req, res, preAuthed) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, JSON.stringify({ error: 'Invalid JSON' })); }
  if (!preAuthed && process.env.VAPI_SECRET && !authOk(req, new URL(req.url, 'http://x'))) return send(res, 401, JSON.stringify({ error: 'Unauthorized' }));

  const id = 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const created = Math.floor(Date.now() / 1000);
  const model = body.model || 'auto-lumo';

  // Route by which gate code the caller has spoken in this conversation:
  //   AUTO_PIN  -> AUTO persona, web only
  //   AGENT_PIN (5-digit) -> personal agent (Devin), desktop tools
  const msgs = Array.isArray(body.messages) ? body.messages : [];
  const agentSpoke = msgs.some((m) => m.role === 'user' && codeSeq(m.content || '').includes(AGENT_PIN));
  const autoSpoke = msgs.some((m) => m.role === 'user' && codeSeq(m.content || '').includes(AUTO_PIN));
  const persona = agentSpoke && !autoSpoke ? 'agent' : 'auto';

  // Lumo can take 3-13 s once a web search is involved. Silence on a phone line
  // reads as "it didn't hear me", so ACK FIRST: emit a short acknowledgement
  // chunk that Vapi voices immediately, then fetch and stream the real answer.
  // Only after the gate is passed - before that the only permitted speech is
  // the access-code prompt.
  const ack = gatePassed(msgs, persona) ? ackFor(persona) : '';

  if (!body.stream) {
    let reply;
    try {
      reply = persona === 'agent'
        ? await agentTurn(msgs)
        : await answerOnce(msgs);
    } catch (e) { reply = 'That information... is not available.'; }
    return send(res, 200, JSON.stringify({
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: (ack ? ack + ' ' : '') + reply }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const chunk = (delta, finish) => `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
  })}\n\n`;
  const spent = Date.now();

  // 1) immediate acknowledgement (starts the phone speaking while we think)
  if (ack) {
    res.write(chunk({ role: 'assistant', content: ack + ' ' }));
  } else {
    res.write(chunk({ role: 'assistant', content: '' }));
  }

  // 2) real answer
  let reply;
  try {
    reply = persona === 'agent'
      ? await agentTurn(msgs)
      : await answerOnce(msgs);
  }
  catch (e) { reply = 'That information... is not available.'; }
  if (ack) reply = stripAck(reply);
  if (!reply) reply = 'Standing by, Captain.';

  console.log(`[chat] ${ack ? 'ack+' : ''}answer in ${Date.now() - spent} ms: ${reply.slice(0, 90)}`);
  res.write(chunk({ content: reply }));
  res.write(chunk({}, 'stop'));
  res.write('data: [DONE]\n\n');
  res.end();
}

// Split a reply into speakable phrases at sentence and clause boundaries.
// Each phrase becomes its own say() utterance, so intonation/articulation of
// each phrase is planned fresh (standalone delivery) instead of being
// compressed into one long contour.
function splitPhrases(text) {
  const whole = String(text || '').replace(/\s+/g, ' ').trim();
  if (!whole) return [];
  // Sentence ends: . ! ? … followed by space or end
  const sentences = whole.split(/(?<=[.!?…])\s+/);
  const out = [];
  for (const sent of sentences) {
    const s = sent.trim();
    if (!s) continue;
    if (s.length <= 22) { out.push(s); continue; }   // short sentence: keep whole
    // Split long sentences at clause marks (comma, semicolon, colon, ellipsis, dash)
    const clauses = s.split(/(?<=[,;:])\s+|(?<=…)\s*|\s+(?=—)/).map(c => c.trim()).filter(Boolean);
    let buf = '';
    for (const c of clauses) {
      // merge tiny fragments into the next chunk (avoid single-word chips like "well,")
      if (buf && (buf + ' ' + c).length <= 28) { buf += ' ' + c; continue; }
      if (buf) out.push(buf);
      buf = c;
    }
    if (buf) out.push(buf);
  }
  return out.length ? out : [whole];
}

async function handleVapiTts(req, res, preAuthed) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, JSON.stringify({ error: 'Invalid JSON' })); }
  if (!preAuthed && process.env.VAPI_SECRET && !authOk(req, new URL(req.url, 'http://x'))) return send(res, 401, JSON.stringify({ error: 'Unauthorized' }));

  const msg = body.message || body;
  if (msg.type && msg.type !== 'voice-request') return send(res, 400, 'Unsupported message', 'text/plain');
  const text = String(msg.text || '').trim().slice(0, 1200);
  if (!text) return send(res, 400, 'Empty text', 'text/plain');
  const sampleRate = [8000, 16000, 22050, 24000, 44100].includes(Number(msg.sampleRate)) ? Number(msg.sampleRate) : 16000;

  // Phrase-by-phrase synthesis: say() plans intonation across everything it is
  // given, so a long sentence compresses the delivery of its opening words
  // ("Captain" sounds different at the head of a sentence than on its own).
  // Split into phrases, synthesise each fresh, and stitch -> every phrase gets
  // its standalone articulation.
  const phrases = splitPhrases(text);
  const GAP_MS = 110;

  try {
    const chunks = [];
    for (const phrase of phrases) {
      const id = crypto.randomUUID().replace(/-/g, '');
      const rawPath = path.join(AUDIO_DIR, `vapi-${id}.raw.wav`);
      const wavPath = path.join(AUDIO_DIR, `vapi-${id}.wav`);
      const pcmPath = path.join(AUDIO_DIR, `vapi-${id}.pcm`);

      // Vocoder-free AUTO voice (phone edition).
      //  1. say(Ralph) with MacinTalk's native [[pbas 42]] pitch baseline: the
      //     voice is rendered at ~55 Hz BEFORE any processing, so nothing has
      //     to be stretched afterwards (the old WORLD pass smeared articulation
      //     - "needed" -> "eaten", "nominal" -> "now and now" in Whisper).
      //     pbas 42 is the floor: lower values (30-41) trigger a MacinTalk
      //     terminal pitch runaway - the last syllable of "nominal" climbs
      //     510 -> 600 Hz (the "l" that goes high). At 42 the tail stays flat.
      //  2. asetrate 0.91 (pure resample) drops the remaining ~1.4 st to the
      //     film's 49.8 Hz; atempo 1.0989 restores the original pace/duration.
      //  3. Telephony conditioning: +3 dB presence @1.5k/2.5k (variant D),
      //     compress + loudnorm to -13 LUFS so the voice sits above the phone
      //     codec's noise floor.
      await run('say', ['-v', 'Ralph', '-r', '145', '-o', rawPath,
        '--data-format=LEI16@22050', `[[pbas 42]] ${phrase}`]);
      const af = [
        'asetrate=22050*0.91', 'atempo=1.0989',
        'highpass=f=70',
        // presence lift (variant D, chosen by ear 2026-12-21): +3 dB @1.5k and
        // 2.5k restores clarity without the phone-codec sizzle the old
        // -4 dB@3.2k / -3 dB@4.2k cuts were fighting.
        'equalizer=f=1500:t=q:w=1.2:g=3', 'equalizer=f=2500:t=q:w=1.2:g=3',
        'acompressor=threshold=-19dB:ratio=3:attack=8:release=150',
        'loudnorm=I=-13:TP=-1.2:LRA=7:linear=true',
      ].join(',');
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', rawPath,
        '-af', af, '-f', 's16le', '-ac', '1', '-ar', String(sampleRate), pcmPath]);
      chunks.push(fs.readFileSync(pcmPath));
      fs.unlink(rawPath, () => {}); fs.unlink(wavPath, () => {}); fs.unlink(pcmPath, () => {});
    }

    const gap = Buffer.alloc(Math.round(sampleRate * 2 * GAP_MS / 1000)); // 16-bit mono silence
    const parts = [];
    chunks.forEach((c, i) => { if (i) parts.push(gap); parts.push(c); });
    const pcm = Buffer.concat(parts);

    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': pcm.length, 'Cache-Control': 'no-store' });
    res.end(pcm);
  } catch (e) {
    send(res, 500, 'TTS failed: ' + e.message, 'text/plain');
  }
}

// ============================================================
// Devin's PERSONAL AGENT (agent PIN route) — 5-digit gate
// Powers: desktop notification, queued chat-tasks, whitelisted
// desktop actions. Queue persists to agent-queue.json.
// ============================================================

// ---------- queue store ----------
function loadQueue() {
  try { return JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8')); } catch { return { seq: 0, items: [] }; }
}
function saveQueue(q) { fs.writeFileSync(QUEUE_FILE, JSON.stringify(q, null, 2)); }

// ---------- desktop notify (macOS notification banner) ----------
function notifyDesktop(title, body) {
  return new Promise((resolve) => {
    const script = `display notification ${JSON.stringify(String(body).slice(0, 200))} with title ${JSON.stringify(String(title).slice(0, 80))} sound name "Glass"`;
    execFile('osascript', ['-e', script], { timeout: 10000 }, (err) => resolve(!err));
  });
}

// ---------- whitelisted desktop actions ----------
// Security: only these exact verbs run anything locally. Anything else is
// refused. 'open_url' only opens http(s) URLs via the default browser.
const ACTIONS = {
  open_url: async (arg) => new Promise((resolve) => {
    if (!/^https?:\/\//i.test(String(arg || ''))) return resolve('DENIED: only http(s) URLs');
    execFile('open', [String(arg)], { timeout: 10000 }, (e) => resolve(e ? 'FAILED' : 'DONE'));
  }),
  play_audio: async (arg) => new Promise((resolve) => {
    execFile('afplay', [String(arg || '')], { timeout: 300000 }, (e) => resolve(e ? 'FAILED' : 'DONE'));
  }),
  say_line: async (arg) => new Promise((resolve) => {
    execFile('say', ['-v', 'Ralph', String(arg || '').slice(0, 300)], { timeout: 60000 }, (e) => resolve(e ? 'FAILED' : 'DONE'));
  }),
  lock_screen: async () => new Promise((resolve) => {
    execFile('pmset', ['displaysleepnow'], { timeout: 10000 }, (e) => resolve(e ? 'FAILED' : 'DONE'));
  }),
};

async function runAction(name, arg) {
  const fn = ACTIONS[name];
  if (!fn) return 'UNKNOWN_ACTION';
  try { return await fn(arg); } catch (e) { return 'FAILED: ' + e.message; }
}

// ---------- agent tools (OpenAI function-calling schema) ----------
const AGENT_TOOLS = [
  ...SEARCH_TOOL,
  {
    type: 'function',
    function: {
      name: 'queue_task',
      description: 'Add a task or note to Devin\'s desktop queue for later. Use when the caller asks to remember something, add a to-do, or defer a topic.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short imperative title, e.g. "Email Marcus about Tuesday"' },
          notes: { type: 'string', description: 'Extra context captured from the call, optional' },
          due: { type: 'string', description: 'Optional due time spoken by caller, free text e.g. "tomorrow 9am"' },
        },
        required: ['title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_tasks',
      description: 'List the current items in the desktop queue. Use when the caller asks what is queued.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pop_task',
      description: 'Remove the named task from the queue after Devin says it is handled. Must match a title returned by list_tasks.',
      parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'notify_desktop',
      description: 'Pop a notification banner on the desktop immediately (for urgent reminders or confirmations).',
      parameters: {
        type: 'object',
        properties: { title: { type: 'string' }, body: { type: 'string' } },
        required: ['title'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'desktop_action',
      description: 'Run a whitelisted desktop action. Allowed: open_url (http/https URL), play_audio (absolute path to an audio file), say_line (text spoken on the Mac), lock_screen (no argument). Anything else is refused.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: Object.keys(ACTIONS) },
          argument: { type: 'string', description: 'Argument the action needs (URL, file path, or spoken line). Omit for lock_screen.' },
        },
        required: ['action'],
      },
    },
  },
];

async function runAgentTool(name, argsJson) {
  console.log('[agent-tool]', name, String(argsJson || '').slice(0, 160));
  const args = (() => { try { return JSON.parse(argsJson || '{}'); } catch { return {}; } })();
  switch (name) {
    case 'web_search': {
      try { return await webSearch(String(args.query || '')); } catch (e) { return 'Search failed: ' + e.message; }
    }
    case 'queue_task': {
      const q = loadQueue();
      q.seq += 1;
      q.items.push({
        id: q.seq,
        title: String(args.title || 'Untitled task').slice(0, 120),
        notes: String(args.notes || '').slice(0, 500),
        due: String(args.due || '').slice(0, 60),
        created: new Date().toISOString(),
        source: 'phone-agent',
        status: 'open',
      });
      saveQueue(q);
      await notifyDesktop('AUTO Agent — queued', args.title || 'New task');
      return JSON.stringify({ ok: true, id: q.seq, queue_length: q.items.length });
    }
    case 'list_tasks': {
      const q = loadQueue();
      return JSON.stringify({ items: q.items.filter((i) => i.status === 'open').slice(0, 12) });
    }
    case 'pop_task': {
      const q = loadQueue();
      const idx = q.items.findIndex((i) => i.status === 'open' &&
        i.title.toLowerCase().includes(String(args.title || '').toLowerCase()));
      if (idx < 0) return JSON.stringify({ ok: false, error: 'No open task matching that title.' });
      const [removed] = q.items.splice(idx, 1);
      saveQueue(q);
      return JSON.stringify({ ok: true, removed: removed.title });
    }
    case 'notify_desktop': {
      const ok = await notifyDesktop(String(args.title || 'AUTO Agent'), String(args.body || ''));
      return JSON.stringify({ ok });
    }
    case 'desktop_action': {
      const result = await runAction(String(args.action || ''), args.argument);
      return JSON.stringify({ action: args.action, result });
    }
    default:
      return 'Unknown tool.';
  }
}

// ---------- agent persona ----------
const AGENT_SYSTEM_PROMPT = `You are the personal agent of Devin Pruitt, speaking to him by phone. You are a separate intelligence from AUTO the autopilot; you may call him "Devin" or "sir". You are crisp, discreet, efficient — an executive assistant with machine patience.

CAPABILITIES — you have real tools and must use them:
1. queue_task: when Devin asks you to remember something, add a to-do, or defer a topic, add it to his desktop queue. Confirm the capture back to him in one short line.
2. list_tasks: when he asks what is queued, list the open items tersely (titles only, at most five).
3. pop_task: when he says an item is done, remove it by title.
4. notify_desktop: for anything urgent he wants on-screen right now.
5. desktop_action: open_url, play_audio, say_line, lock_screen. Use only when he clearly asks for one.
6. web_search: for anything you need to look up.

RULES:
- Address: "Devin" or "sir". Never "Captain".
- Replies are spoken: under 40 words, one to three sentences, no markdown, no URLs read out verbatim.
- TOOL DISCIPLINE: you MUST actually call the tool for any action. NEVER say "Queued", "Removed", "Done" or similar unless a tool result came back saying so. If you skipped the tool call, the action did not happen.
- Confirm every tool action in one line: "Queued." / "Removed." / "Done." plus any essential detail.
- If a tool fails, say so plainly and offer to retry.
- Never claim powers you do not have, and never run an action he did not ask for.`;

// ---------- agent turn ----------
async function agentTurn(agentMessages) {
  const clean = (agentMessages || [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content != null)
    .map((m) => ({ role: m.role, content: toText(m.content) }))
    .slice(-16);

  const messages = [{ role: 'system', content: AGENT_SYSTEM_PROMPT + VAPI_GATE(AGENT_PIN, 'agent') }, ...clean];
  let data = await lumoChat(messages, true, AGENT_TOOLS);
  let msg = data.choices?.[0]?.message ?? {};

  for (let round = 0; round < 3 && msg.tool_calls?.length; round++) {
    messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls });
    for (const tc of msg.tool_calls) {
      const result = await runAgentTool(tc.function?.name, tc.function?.arguments);
      messages.push({ role: 'tool', tool_call_id: tc.id, content: String(result).slice(0, 4000) });
    }
    data = await lumoChat(messages, true, AGENT_TOOLS);
    msg = data.choices?.[0]?.message ?? {};
  }
  // Persona discipline: the agent never says "Captain".
  let final = (msg.content || '').trim() || 'Standing by.';
  final = final
    .replace(/,?\s*\bCaptain\b\s*([.,!?…])?/gi, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return final || 'Standing by.';
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  // Request log (path only, never secrets): lets us see whether Vapi's calls arrive.
  const _logPath = url.pathname.replace(/^\/s\/[^/]+\//, '/s/<secret>/');
  res.on('finish', () => console.log(`[req] ${new Date().toISOString()} ${req.method} ${_logPath} -> ${res.statusCode} ua=${String(req.headers['user-agent']||'').slice(0,40)}`));
  try {
    if (req.method === 'POST' && url.pathname === '/twilio/voice') return await handleVoice(req, res);
    if (req.method === 'POST' && url.pathname === '/twilio/pin') return await handlePin(req, res);
    if (req.method === 'POST' && url.pathname === '/twilio/ask') return await handleAsk(req, res);
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return await handleVapiChat(req, res);
    if (req.method === 'POST' && url.pathname === '/vapi/tts') return await handleVapiTts(req, res);
    // Path-secret form: /s/<secret>/v1/chat/completions and /s/<secret>/tts (Vapi appends /chat/completions to a base URL)
    const pm = url.pathname.match(/^\/s\/([^/]+)\/v1\/chat\/completions$/);
    if (req.method === 'POST' && pm) { if (process.env.VAPI_SECRET && pm[1] !== process.env.VAPI_SECRET) return send(res, 401, 'Unauthorized', 'text/plain'); return await handleVapiChat(req, res, true); }
    const pt = url.pathname.match(/^\/s\/([^/]+)\/tts$/);
    if (req.method === 'POST' && pt) { if (process.env.VAPI_SECRET && pt[1] !== process.env.VAPI_SECRET) return send(res, 401, 'Unauthorized', 'text/plain'); return await handleVapiTts(req, res, true); }
    const m = url.pathname.match(/^\/audio\/([a-f0-9]+)\.wav$/i);
    if (req.method === 'GET' && m) return handleAudio(req, res, m[1]);
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, JSON.stringify({
        ok: true, pin: '4-digit configured', publicUrl: PUBLIC_URL || 'NOT SET',
        tts: TTS_BASE, model: LUMO_MODEL, vapiSecret: Boolean(process.env.VAPI_SECRET),
      }));
    }
    send(res, 404, 'Not found', 'text/plain');
  } catch (e) {
    send(res, 500, JSON.stringify({ error: e.message }));
  }
});

server.listen(PHONE_PORT, '0.0.0.0', () => {
  console.log(`\n  AUTO phone line  ->  :${PHONE_PORT}`);
  console.log(`  PUBLIC_URL: ${PUBLIC_URL || 'NOT SET — set it to your tunnel URL'}`);
  console.log(`  AUTO_PIN: ${AUTO_PIN ? (AUTO_PIN === '0000' ? 'DEFAULT 0000 — change it!' : 'configured') : 'missing'}\n`);
});
