#!/usr/bin/env python3
"""
voicefx.py <in.wav> <out.wav> [target_f0] [question]

Flatten the pitch contour of a MacInTalk utterance to a single note (AUTO is
monotone: the film reference holds ~49.7 Hz with a ~0.2-semitone span), using
the WORLD vocoder so formants/timbre are preserved.  With the 4th arg "1"
(text ends in '?') the final word gets the film's only expressive move: a
terminal rise.
"""
import sys, wave
import numpy as np
import pyworld as pw


def read_wav(path):
    w = wave.open(path, 'rb')
    n, sr, ch = w.getnframes(), w.getframerate(), w.getnchannels()
    a = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float64) / 32768.0
    if ch == 2:
        a = a.reshape(-1, 2).mean(axis=1)
    w.close()
    return a, sr


def write_wav(path, x, sr):
    y = np.clip(x, -1.0, 1.0)
    w = wave.open(path, 'wb')
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
    w.writeframes((y * 32767.0).astype(np.int16).tobytes())
    w.close()


def main():
    src, dst = sys.argv[1], sys.argv[2]
    target = float(sys.argv[3]) if len(sys.argv) > 3 else 0.0
    question = len(sys.argv) > 4 and sys.argv[4] == '1'

    x, sr = read_wav(src)
    x = np.ascontiguousarray(x, dtype=np.float64)

    f0, t = pw.harvest(x, sr, f0_floor=40.0, f0_ceil=400.0, frame_period=5.0)
    sp = pw.cheaptrick(x, f0, t, sr)
    ap = pw.d4c(x, f0, t, sr)

    voiced = f0 > 0
    if voiced.any():
        base = target if target > 0 else float(np.median(f0[voiced]))
        f0[voiced] = base

        if question:
            idx = np.where(voiced)[0]
            last = int(idx[-1])
            start = int(idx[np.searchsorted(t[idx], t[last] - 0.55)])
            n = last - start + 1
            f0[start:last + 1] = base * np.linspace(1.20, 1.60, n)

    y = pw.synthesize(f0, sp, ap, sr, frame_period=5.0)

    # WORLD synthesis comes out hot and can clip -> normalise to -1 dBFS
    peak = float(np.max(np.abs(y))) or 1.0
    y = y * (0.891 / peak)
    write_wav(dst, y, sr)


if __name__ == '__main__':
    main()
