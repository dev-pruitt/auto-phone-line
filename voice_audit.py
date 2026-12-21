#!/usr/bin/env python3
"""AUTO phone-voice listening test.

Hits the SAME endpoint Vapi uses (phone-server.js /vapi/tts) for a battery of
lines chosen to expose the known failure modes, stitches them into one WAV
with gaps, and prints a timed index + f0 audit.

Output:
  /tmp/auto_voice_test.wav        clean 16 kHz (what the server emits)
  /tmp/auto_voice_test_phone.wav  8 kHz mu-law round-trip (what the phone leg does)
  /tmp/auto_voice_test.txt        index: timestamp  line  f0 med/max  flag
"""
import json, os, subprocess, sys, urllib.request, wave
import numpy as np

APP = os.path.dirname(os.path.abspath(__file__))
SR = 16000
GAP = 0.85  # seconds of silence between lines

LINES = [
    # --- the fixed bug: word-final "l" runaway -------------------------------
    ("nominal final-l",        "All systems nominal."),
    ("nominal mid-sentence",   "All systems nominal, Captain."),
    ("nominal twice",          "Systems nominal. Nominal, repeat, nominal."),
    # --- words that broke under the vocoder --------------------------------
    ("needed vs eaten",        "Captain, you were needed on the bridge."),
    ("needed clean",           "You were needed. You are needed. You will be needed."),
    # --- other final-l / final-n words (runaway watch) --------------------
    ("final-l words",          "The Axiom is still in control."),
    ("final-n words",          "Systems online. Scan complete. Threat is gone."),
    ("-al / -el words",        "Access denied. Protocol level nominal."),
    # --- clause splitting / gaps ------------------------------------------
    ("long multi-clause",      "Captain, the Axiom has altered course, and all systems remain nominal."),
    ("three short sentences",  "Systems online. Course locked. All systems nominal."),
    # --- question rise -----------------------------------------------------
    ("question",               "Captain, are you ready to proceed?"),
    # --- short commands ----------------------------------------------------
    ("commands",               "Access denied. Access granted. AUTO online."),
    ("digits",                 "Access code four, eight, two, six. Confirmed."),
    # --- the Pacer block ---------------------------------------------------
    ("pacer block",            "The FitnessGram Pacer Test is a multistage aerobic capacity test that progressively gets more difficult as it continues. The twenty meter pacer test will begin in thirty seconds. Line up at the start. The running speed starts slowly, but gets faster each minute after you hear this signal. A single lap should be completed each time you hear this sound. Remember to run in a straight line, and run as long as possible. The second time you fail to complete a lap before the sound, your test is over. The test will begin on the word start. On your mark. Get ready. Start."),
]


def secret():
    env = os.path.join(APP, ".env")
    if os.path.exists(env):
        for ln in open(env):
            if ln.startswith("VAPI_SECRET="):
                return ln.split("=", 1)[1].strip()
    return ""


def tts(text):
    raw = json.dumps({"message": {"type": "voice-request", "text": text, "sampleRate": SR}}).encode()
    req = urllib.request.Request(
        "http://127.0.0.1:4174/vapi/tts", data=raw,
        headers={"Content-Type": "application/json", "x-vapi-secret": secret()})
    with urllib.request.urlopen(req, timeout=180) as r:
        return np.frombuffer(r.read(), dtype=np.int16).astype(np.float32) / 32768.0


def f0_of(x, sr=SR):
    """Pitch of genuinely voiced frames only.

    Two filters, both needed:
      - drop the first 120 ms: MacInTalk's vowel onset reads ~110-120 Hz for
        ~80 ms (detector artifact, not audible pitch) and flags every line;
      - drop fricatives/sibilants: "s" in "systems" has no pitch, but harvest
        still returns a number for it (jumps to 100-200 Hz). Keep only frames
        with low aperiodicity in the 0-1500 Hz band, i.e. real phonation.
    """
    import pyworld as pw
    xd = x.astype(np.float64)
    f0, t = pw.harvest(xd, sr, f0_floor=35.0, f0_ceil=900.0, frame_period=5.0)
    ap = pw.d4c(xd, f0, t, sr, threshold=0.85)
    # mean aperiodicity below 1500 Hz = how periodic the voice is
    freqs = np.linspace(0, sr / 2, ap.shape[1])
    lo = freqs <= 1500
    aper = ap[:, lo].mean(axis=1)
    keep = (f0 > 0) & (aper < 0.45)
    v, tv = f0[keep], t[keep]
    if len(v):
        cut = tv[0] + 0.12
        v = v[tv >= cut]
    return v


def tail_ratio(v):
    """Runaway signature: the utterance END sits high relative to its median.

    The pbas bug showed up specifically on the final syllable ("nomina-L"),
    climbing 510->600 Hz in the last ~200 ms. A mid-sentence rise (question
    intonation, a stressed word) is normal and should NOT flag, so look only
    at the tail.
    """
    if len(v) < 10:
        return 0.0
    med = float(np.median(v))
    tail = v[-6:]          # last ~30 ms of voicing
    return float(np.max(tail)) / med if med else 0.0


def write_wav(path, x, sr=SR):
    w = wave.open(path, "wb")
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
    w.writeframes((np.clip(x, -1, 1) * 32767).astype(np.int16).tobytes())
    w.close()


def main():
    parts, index, t = [], [], 0.0
    gap = np.zeros(int(SR * GAP), dtype=np.float32)
    print(f"{'start':>7}  {'med':>6} {'max':>6}  {'flag':<8} line")
    for label, text in LINES:
        x = tts(text)
        v = f0_of(x)
        med = float(np.median(v)) if len(v) else 0.0
        mx = float(v.max()) if len(v) else 0.0
        ratio = tail_ratio(v)
        if label == "question":
            flag = "rise=OK"      # terminal rise is correct prosody for "?"
        elif ratio > 1.45:
            flag = "RUNAWAY"
        elif ratio > 1.25:
            flag = "hot"
        else:
            flag = ""
        index.append((t, label, med, mx, flag, text))
        print(f"{t:7.2f}  {med:6.1f} {mx:6.0f}  {flag:<8} {label}")
        if parts:
            parts.append(gap); t += GAP
        parts.append(x.astype(np.float32)); t += len(x) / SR

    full = np.concatenate(parts)
    write_wav("/tmp/auto_voice_test.wav", full)

    # phone-leg simulation: 8 kHz mu-law round trip
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", "/tmp/auto_voice_test.wav",
                    "-af", "aresample=8000,acompressor=threshold=-18dB:ratio=4:attack=5:release=80,"
                           "aresample=16000", "-ar", "16000", "-ac", "1", "/tmp/auto_voice_test_phone.wav"], check=True)

    with open("/tmp/auto_voice_test.txt", "w") as f:
        f.write("AUTO phone voice audit — index of /tmp/auto_voice_test.wav\n")
        f.write(f"total {len(full)/SR:.1f}s, {len(LINES)} lines, {GAP}s gaps\n\n")
        for (ts, label, med, mx, flag, text) in index:
            f.write(f"[{ts:6.2f}s] {label:<24} f0 med {med:5.1f} p95 {mx:5.0f}  {flag}\n")
            f.write(f"          \"{text}\"\n\n")
    print(f"\nwrote /tmp/auto_voice_test.wav ({len(full)/SR:.1f}s)")
    print("wrote /tmp/auto_voice_test_phone.wav (8 kHz phone-leg simulation)")
    print("wrote /tmp/auto_voice_test.txt (timed index)")


if __name__ == "__main__":
    main()
