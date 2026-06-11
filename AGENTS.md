# AGENTS.md — Codex guidance for open-meeting-notes

This file orients coding agents (Codex in particular) working in this repo. For a
fresh install, follow `SETUP_AGENT.md` step by step.

## What this repo is

A local meeting-notes pipeline for macOS / Apple Silicon:

- `extension/` — Chrome MV3 extension. Records the meeting tab + mic, mixes them in an
  offscreen document, and POSTs the audio to the local server.
- `server/transcribe_server.py` — a `uv` inline-script FastAPI server. Converts to
  16 kHz mono wav with ffmpeg, transcribes with MLX-Whisper, writes a per-meeting
  folder under `transcripts/`, and (for auto providers) writes `notes.md`.
- `.claude/commands/meeting-notes.md` — a Claude Code command that writes notes from a
  transcript. The Codex equivalent is the "Writing notes" section below.
- `scripts/setup.sh` — parameterized, idempotent installer.

## Conventions

- **Apple Silicon only.** Transcription is MLX. Keep the `ENGINE` seam in the server
  intact so a cross-platform backend can be added later; don't hardwire MLX into the
  routes.
- **No secrets in the repo.** API keys are read from `os.environ` only. The installer
  puts them in the LaunchAgent plist (under `~/Library/LaunchAgents`) or the user's
  shell. Never write a key into a tracked file, and never echo one back.
- **No new server dependencies for notes.** `generate_notes()` uses stdlib `urllib`
  only. Keep it that way.
- **Paths are derived or injected.** The server derives `OUT_DIR` / `GLOSSARY_FILE` /
  `NOTES_PROMPT_FILE` from its own location. The plist and the notes command get
  absolute paths injected at install time. Don't hardcode user-specific paths.

## Setting up (summary)

Run `SETUP_AGENT.md`. In short: preflight (Apple Silicon, `uv`, `ffmpeg`, Chrome) →
ask the user (notes backend, language, whisper model, service yes/no) → backend extras
(Ollama model pull, or API key exported into the environment) → `scripts/setup.sh
--provider ... --lang ... --whisper ... --service ...` → install the notes command for
claude-code → print manual Chrome "Load unpacked" + mic-permission steps → verify with
a `say`-generated clip through `/ingest`.

## Writing notes (Codex notes workflow)

When the notes backend is `codex`, you write `notes.md` yourself after a meeting:

1. Find the target meeting folder under the transcripts dir (default
   `<repo>/transcripts/`, or `MEETING_NOTES_OUT`). Default to the most recently
   modified folder, or match a slug the user gives you. Confirm which one in one line.
2. Read `transcript.txt` and `meta.json` (`title`, `date`, `attendees`, `duration_sec`,
   `lang`, `url`). If `transcript.txt` is missing/empty, stop and say so (check
   `server.log` and that the service is running:
   `launchctl list | grep open-meeting-notes`).
3. The transcript is auto-generated and noisy (mis-heard names, homophones, run-on
   segments). Read for intent; don't invent anything unsupported.
4. **Follow the notes prompt** for language, style, and structure: read
   `server/notes-prompt.md` if it exists, else `server/notes-prompt.default.md`. It is
   user-editable, so re-read it each time rather than assuming a fixed structure.
5. Optional: if you have a calendar tool connected, resolve real attendee names from the
   calendar event whose meeting link matches the code in `meta.url`, and prefer those
   over the mis-heard spoken names.
6. Write `notes.md` into the **same folder**. Do not overwrite the transcript files.
   Then print a short summary: the folder, the action-item count, and any spots too
   garbled to interpret confidently.

## Server endpoints (for reference)

`GET /status` · `GET /health` · `POST /wake` · `POST /sleep` ·
`GET|POST /glossary` (+ `POST /glossary/delete`) · `GET /meetings` ·
`GET|DELETE /meeting/{folder}` · `GET|PUT /notes-prompt` (+ `POST /notes-prompt/reset`) ·
`POST /ingest`.
