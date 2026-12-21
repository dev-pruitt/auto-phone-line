#!/bin/bash
# Local AUTO voice test — no Lumo API, no credits.
# usage: ./voicetest.sh ["text"] [pitch] [lowpass] [crushbits] [crushmix] [tickvol] [humvol] [tickmixweight] [rate]
TEXT="${1:-Captain, you were needed in the bridge.}"
PITCH="${2:-0.88}"; LP="${3:-7000}"; CB="${4:-12}"; CM="${5:-0.15}"
TV="${6:-0.035}"; HV="${7:-0.03}"; TW="${8:-0.35}"; RATE="${9:-145}"
OUT="/tmp/auto_voicetest.wav"
say -v Ralph -r "$RATE" -o /tmp/_vt_raw.wav --data-format=LEI16@22050 "$TEXT" || exit 1
D=$(ffprobe -v error -show_entries format=duration -of csv=p=0 /tmp/_vt_raw.wav)
ST=$(python3 -c "print(max(0,$D-0.25))")
TEMPO=$(python3 -c "print(round(1/$PITCH,4))")
ffmpeg -hide_banner -loglevel error -y -i /tmp/_vt_raw.wav \
 -f lavfi -i "aevalsrc=${TV}*sin(2*PI*1500*t)*exp(-120*mod(t\,0.42)):s=22050:d=$D" \
 -f lavfi -i "sine=frequency=52:duration=$D:sample_rate=22050" \
 -filter_complex "[0:a]asetrate=22050*${PITCH},atempo=${TEMPO},lowpass=f=${LP},acrusher=bits=${CB}:mix=${CM}[v];[2:a]volume=${HV}[hum];[v][1:a][hum]amix=inputs=3:duration=first:weights=1 ${TW} 1[d];[d]afade=t=out:st=${ST}:d=0.25[o]" \
 -map "[o]" -ar 22050 -ac 1 "$OUT"
echo "$OUT"
