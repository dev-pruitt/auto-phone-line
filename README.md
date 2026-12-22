# AUTO — Call the autopilot from WALL-E

A callable **AUTO phone line** and desktop app that recreates the autopilot's voice from Pixar's *WALL-E* — using only macOS's built-in MacinTalk (Ralph) voice, the [Lumo API](https://lumo.proton.me) as the brain, and Vapi (or Twilio) for telephony. Plus a second, secret route that turns the same phone number into a **personal voice agent** that can queue tasks on your Mac, fire desktop notifications, and trigger whitelisted desktop actions while you're away.

No movie audio is used. The voice is synthesized: `say -v Ralph` + a pitch resample + light EQ. Articulation was verified with Whisper transcription against a reference clip.

![AUTO phone call in progress](assets/demo-call.gif)

## What you get

```
Phone call ──▶ Vapi (free inbound number) ──▶ tunnel ──▶ phone-server.js
                                                        ├── /s/<secret>/v1/chat/completions   (LLM: Lumo + persona + tools)
                                                        └── /s/<secret>/tts                   (voice: MacinTalk chain, per-phrase)
```

Two personas on one number, selected by which spoken access code you say:

| Code | Persona | Can do |
|---|---|---|
| `AUTO_PIN` (4 digits) | **AUTO**, autopilot of the Axiom | Talk in-character (ship lore, "Captain"), answer internet-knowledge questions via web search. No access to your local data. |
| `AGENT_PIN` (5 digits) | **Your personal agent** | Queue tasks to a persistent `agent-queue.json`, pop desktop notifications, run whitelisted desktop actions (open URL, play audio, speak on the Mac, lock screen), web search. |

A local web app (`server.js`, port 4173) also exposes the same voice for browser use and a Voice Lab test page.

## Requirements

- **macOS** (uses `say` with the Ralph voice, `osascript`, `afplay`)
- Node.js ≥ 18
- Python 3 with `pyworld` (`pip install pyworld` — only needed for `voice_audit.py` and the legacy `voicefx.py`)
- ffmpeg (`brew install ffmpeg`)
- A **Lumo API key** (Lumo Ultra / Business, or Proton plans that include API access)
- A [Vapi](https://vapi.ai) account with its free inbound number, or a Twilio number
- A public HTTPS endpoint to your Mac — a [cloudflared quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/) works (free, ephemeral); a named tunnel is strongly recommended for reliability

## Setup

### 1. Configure

```bash
git clone https://github.com/YOUR_USERNAME/auto-phone-line.git
cd auto-phone-line
cp .env.example .env    # then edit .env
```

`.env` keys:

| Key | Purpose |
|---|---|
| `LUMO_API_KEY` | Your Lumo API key |
| `LUMO_MODEL` | `lumo-lite` (fast) or `lumo-max` (smart) |
| `AUTO_PIN` | 4-digit spoken code for the AUTO persona |
| `AGENT_PIN` | 5-digit spoken code for the personal agent |
| `PUBLIC_URL` | Your public tunnel URL (used by Twilio webhook mode) |
| `VAPI_SECRET` | Long random string embedded in Vapi's endpoint paths |
| `VAPI_API_KEY` | Your Vapi API key (for provisioning) |

Generate a secret: `openssl rand -hex 24`

### 2. Run

```bash
npm run web      # voice server + web app on :4173
npm run phone    # phone line on :4174
```

### 3. Expose it

```bash
cloudflared tunnel --url http://localhost:4174
```

Note the printed `https://….trycloudflare.com` URL. Quick tunnels change on restart — if yours rotates, update the URLs (see step 5). A named tunnel (`cloudflared tunnel create`) gives you a stable hostname and is the recommended production setup.

### 4. Point Vapi at it

Create a Vapi assistant with:

- **Model → Custom LLM**: `https://YOUR_TUNNEL/s/VAPI_SECRET/v1` (Vapi appends `/chat/completions`)
- **Voice → Custom Voice**: server `https://YOUR_TUNNEL/s/VAPI_SECRET/tts`, secret = `VAPI_SECRET`
- **Transcriber**: Deepgram nova-2 (spoken digits transcribe reliably)
- **First message**: *"AUTO online. State your access code, Captain."*

Or provision with the API using `VAPI_API_KEY`:

```bash
curl -X POST https://api.vapi.ai/phone-number \
  -H "Authorization: Bearer $VAPI_API_KEY" -H "Content-Type: application/json" \
  -d '{"provider":"vapi","numberDesiredAreaCode":"505","name":"AUTO line"}'
```

Then PATCH your assistant's `model.url` and `voice.server.url` to the tunnel URLs above.

### 5. When the tunnel hostname changes

Re-run the tunnel, then PATCH the assistant (model `url`, voice `server.url`) and update `PUBLIC_URL` in `.env`. This is the one moving part of the stack.

## The voice chain (the interesting part)

The film's AUTO is MacinTalk's **Ralph** voice, audio-puppeteered by Ben Burtt. This project reconstructs the sound without any film audio:

1. **`say -v Ralph -r 145 "[[pbas 42]] <phrase>"`** — MacinTalk's native pitch-baseline tag lowers the voice to ~55 Hz before any processing. `pbas 42` is empirically the lowest safe value: 30–41 trigger a terminal pitch runaway (the final syllable of "nominal" climbs 510→600 Hz).
2. **`asetrate=22050*0.91, atempo=1.0989`** — pure resample drops the remaining ~1.4 semitones to the film's ~50 Hz median f0, with duration restored. No vocoder.
3. **Presence EQ** — +3 dB at 1.5 k and 2.5 kHz (chosen by ear against a film reference), highpass 70 Hz.
4. **Telephony conditioning** — compressor (−19 dB, 3:1) + loudnorm to −13 LUFS so the voice sits above the phone codec's noise floor.
5. **Phrase-by-phrase synthesis** — replies split at sentence/clause marks; each phrase synthesized fresh and stitched with 110 ms gaps, so "Captain" sounds identical mid-sentence and standalone.

**Lessons that cost us time — don't repeat them:**

- ❌ **WORLD vocoder flattening** (any setting) garbles consonants — Whisper hears "you were eaten on the bridge". Even a straight WORLD resynthesis with unchanged pitch does.
- ❌ **`pbas` 30–41** cause the terminal pitch runaway described above.
- ❌ Synthetic overlays (clock tick, hum, "?"-rise injection) read as static on a phone codec.
- ✅ Let MacinTalk do the pitch work natively; resample only the remainder; keep every other effect out of the path.

## The personal agent

Say your 5-digit `AGENT_PIN` on the same line. The router detects which code was spoken and switches brains. The agent has real tool calls:

| Tool | Effect |
|---|---|
| `queue_task` | Append `{id, title, notes, due, status}` to `agent-queue.json` + macOS notification |
| `list_tasks` / `pop_task` | Read the queue / remove items by fuzzy title |
| `notify_desktop` | Immediate banner notification (osascript) |
| `desktop_action` | **Whitelist only**: `open_url` (http/https), `play_audio`, `say_line` (Mac speaks), `lock_screen` |
| `web_search` | Same internet knowledge as AUTO |

Security properties: desktop actions are an exact-verb whitelist (no arbitrary command execution), `open_url` accepts only http(s), the spoken code gates everything, and every tool invocation is logged (`[agent-tool]` lines in the server log). The prompt hard-forbids the model claiming an action happened without a tool result.

## Voice quality auditing

```bash
npm run audit
```

`voice_audit.py` renders 14 probe lines (word-final "l" words, fricatives, questions, digits, and the FitnessGram Pacer passage as a stamina test) through the **same TTS endpoint the phone uses**, measures f0 stability (ignoring vowel-onset and fricative artifacts), flags pitch runaways, and writes `auto_voice_test.wav` plus an 8 kHz phone-leg simulation for critical listening.

## Architecture notes

- **Ack-first streaming**: the LLM can take seconds (web search). The server emits a short spoken acknowledgement as the first SSE chunk (TTFB ~2 ms) so callers aren't left wondering, then streams the real answer.
- **OpenAI-compatible**: `/v1/chat/completions` (with path-secret variants) means any OpenAI-tools-format client can use the line.
- **Spoken-code parsing**: the gate normalizes spoken number words ("eighty-eight, twenty-eight, ninety-one" → `882891`) as well as digits, so either pronunciation works.
- **Twilio mode**: `phone-server.js` also retains TwiML webhook endpoints (`/twilio/voice`, `/twilio/pin`, `/twilio/ask`) if you prefer Twilio over Vapi.

## License

MIT. *WALL-E* is © Disney/Pixar — this project uses none of the film's audio; AUTO's characterization references the film's public depiction.

### Tunnel incident 3 — 2026-12-22 (trycloudflare DNS outage)
Quick tunnels broke a third time: Cloudflare stopped publishing new
trycloudflare.com hostnames to DNS (NXDOMAIN for new names; existing name
also went "Tunnel not found"). Cloudflared itself was healthy — DNS was not.
Swapped to a localhost.run ssh tunnel: https://90cc98488863bc.app.lhr.life
Vapi assistant + .env repointed; LLM + TTS verified 200.
localhost.run free tier: hostname rotates + slight delay. NOT permanent either.
PERMANENT FIX (needs browser auth once): cloudflared login -> named tunnel ->
CNAME auto.t64.org -> service http://localhost:4174. Then the URL never changes.

### Permanent tunnel deployed — auto.t64.org (2026-12-22)
Named tunnel `auto-line` (id c549f7e7-…) replaces all ephemeral tunnels.
  - DNS: auto.t64.org CNAME -> tunnel (created via `cloudflared tunnel route dns`)
  - Config: ~/.cloudflared/config.yml
  - Vapi assistant + .env point at https://auto.t64.org (never changes)
  - Both phone-server and cloudflared run under launchd
    (~/Library/LaunchAgents/org.t64.auto-line.plist / org.t64.auto-tunnel.plist,
     KeepAlive + RunAtLoad) — they survive reboots and crashes.
Note: launchd needs an EnvironmentVariables/PATH block or ffmpeg/say aren't
found (spawn ENOENT). Already fixed in the plists.

### Hygiene applied 2026-12-22
- VAPI_SECRET rotated off dev-test-secret to a 48-char random value
  (openssl rand -hex 24). Old secret verified rejected (401), new secret
  verified on both /v1 and /tts through https://auto.t64.org.
- Vapi assistant URLs + voice.server.secret updated to match.
Remaining (user-side, not in repo): rotate the exposed Lumo API key in the
Proton dashboard if it was ever shared outside this machine.

### 2026-12-22 — Vapi calls blocked at Cloudflare edge (resolved)
Symptom: every call died in ~110 ms with pipeline-error-custom-voice-failed.
Root cause: Cloudflare bot protection (Bot Fight Mode + managed challenge) on
t64.org answered Vapi's datacenter IPs with 403 `cf-mitigated: challenge`
before requests reached this Mac. Home curl always passed.
Fix: (1) WAF custom skip rule on the t64.org zone:
    http.host eq "auto.t64.org" and starts_with(http.request.uri.path, "/s/")
    action skip, phases managed/sbfm/ratelimit, products securityLevel,uaBlock,bic
(2) Bot Fight Mode toggled OFF (free plan: cannot be skipped by WAF rules).
Verified from a GitHub Actions datacenter runner: health 200, tts 200.
Zone token stored in .env as CLOUDFLARE_API_TOKEN; skill at
~/.agents/skills/cloudflare-waf-acl/SKILL.md.
