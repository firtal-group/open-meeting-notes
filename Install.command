#!/bin/bash
# Double-click installer for the Meeting Notes recorder (macOS, Apple Silicon).
# Installs the local transcription server + its always-on service, then opens
# Chrome and guides the one extension step Chrome won't let an installer automate.
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

note() { printf "\n\033[1m%s\033[0m\n" "$1"; }
fail() { osascript -e "display dialog \"$1\" buttons {\"OK\"} with title \"Mødeoptager\" with icon stop" >/dev/null 2>&1; echo "$1" >&2; exit 1; }

clear
note "Installerer Mødeoptager — det tager et par minutter…"

# --- platform check ---------------------------------------------------------
[ "$(uname -s)" = "Darwin" ] && [ "$(uname -m)" = "arm64" ] || \
  fail "Kræver en Mac med Apple Silicon (M1 eller nyere)."

# --- 1. uv (standalone, no admin password needed) ---------------------------
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
if ! command -v uv >/dev/null 2>&1; then
  note "Installerer uv (optage-motoren)…"
  curl -LsSf https://astral.sh/uv/install.sh | sh || fail "Kunne ikke installere uv. Tjek din internetforbindelse og prøv igen."
  export PATH="$HOME/.local/bin:$PATH"
fi

# --- 2. ffmpeg --------------------------------------------------------------
if ! command -v ffmpeg >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    note "Installerer ffmpeg (lyd-værktøj)…"
    brew install ffmpeg || fail "Kunne ikke installere ffmpeg via Homebrew."
  else
    fail "ffmpeg mangler, og Homebrew er ikke installeret. Skriv til Sara, så sætter hun det op — eller installér Homebrew fra brew.sh og kør igen."
  fi
fi

# --- 3. install the server as an always-on background service ---------------
note "Sætter optage-serveren op (kører dansk som standard)…"
chmod +x scripts/*.sh 2>/dev/null || true
scripts/setup.sh --lang da || fail "Server-opsætningen fejlede. Send et screenshot af vinduet til Sara."

# Wait for the server to answer. The very first launch resolves Python deps via
# uv, which can take 1-2 minutes, so poll rather than checking once.
note "Venter på at serveren starter (kan tage 1-2 min første gang)…"
SERVER_UP=""
for _ in $(seq 1 40); do
  if curl -s "http://127.0.0.1:8765/status" >/dev/null 2>&1; then SERVER_UP="yes"; break; fi
  sleep 3
done
if [ -n "$SERVER_UP" ]; then
  note "✅ Serveren kører."
else
  note "⚠️  Serveren er ikke oppe endnu. Den starter måske stadig i baggrunden —"
  note "    åbn udvidelsen igen om et minut. Driller den, så send filen server.log til Sara."
fi

# --- 4. guide the Chrome extension step -------------------------------------
open -R "$HERE/extension" 2>/dev/null || true            # reveal the folder in Finder
open -a "Google Chrome" "chrome://extensions/" 2>/dev/null || true

osascript >/dev/null 2>&1 <<'OSA'
display dialog "Serveren er installeret ✅

Sidste trin — i Chrome (jeg har åbnet siden for dig):

1)  Slå \"Developer mode\" til (kontakten øverst til højre)
2)  Klik \"Load unpacked\"
3)  Vælg mappen \"extension\" (markeret i Finder)
4)  Klik på det nye Meeting Notes-ikon og giv mikrofon-adgang

Så er du klar til at optage dit første møde." buttons {"Færdig"} default button "Færdig" with title "Mødeoptager"
OSA

note "Færdig. Du kan lukke dette vindue."
