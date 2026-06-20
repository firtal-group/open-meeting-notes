# open-meeting-notes

Record any meeting — online **or** physical — transcribe it **locally** on your Mac
(Danish-first), and turn the transcript into structured notes. Audio never leaves
your machine for transcription. Notes can be generated fully locally too, or by a
cloud model, or inside your coding agent.

> **This fork (Firtal) adds:**
> - **Automatic pop-up** asking *"Skal jeg optage dette møde?"* when a meeting
>   starts — for **online** meetings (Google Meet / Teams / Zoom web, detected from
>   the tab) and **physical** meetings (detected from your calendar). One click in
>   the notification starts recording.
> - **Manual start of a physical meeting** (microphone-only) from the popup — no
>   meeting tab needed.
> - **Danish first**: default language is `da`, with a Danish biasing prompt and a
>   glossary for company terms. (`large-v3` already transcribes Danish very well;
>   a Danish-finetuned "hviske" model is included as an **experimental** converter
>   but is not yet validated — see below.)
> - A toggle to turn the automatic prompts off.
>
> See **[TESTGUIDE.md](TESTGUIDE.md)** for a 10-minute end-to-end test on a Mac.

It is three small pieces:

- a **Chrome extension** that records the meeting tab + your mic and uploads the
  audio to a local server,
- a **local Python server** (`uv` inline script) that transcribes with
  [MLX-Whisper](https://github.com/ml-explore/mlx-examples/tree/main/whisper),
- a **notes step** that writes `notes.md` from the transcript.

## Easiest install (double-click)

Double-click **`Install.command`**. The first time, macOS Gatekeeper blocks the
unsigned script — click **Done**, then open **System Settings → Privacy & Security**,
scroll to the `Install.command` message and click **Open Anyway**, and run it again.
(On macOS 15+ the old right-click → Open bypass no longer works.) For a signed,
no-prompt installer the package would need Apple notarization.
It installs `uv` + `ffmpeg`, sets up the always-on server
(Danish by default), opens `chrome://extensions`, and shows the 3 remaining clicks
to load the extension. Chrome blocks installing extensions outside the Web Store,
so those 3 clicks (Developer mode → Load unpacked → pick `extension/`) can't be
automated — everything else is done for you.

## Screenshots

| Recorder | Settings | History |
|:---:|:---:|:---:|
| ![The recorder popup with source, mic, meeting name, and a start button](docs/screenshots/main.png) | ![Settings: language, model, engine power, glossary, and the notes prompt editor](docs/screenshots/settings.png) | ![History list of past meetings with status chips](docs/screenshots/history.png) |
| Pick the tab, name the meeting, hit record. | Language, model, glossary, and the notes prompt. | Past meetings with status and notes. |

## Requirements

- **macOS on Apple Silicon (M1 or newer).** Transcription uses MLX, which is
  Apple-Silicon only. There is no Intel/Windows/Linux build today. The transcription
  engine is behind a seam so a cross-platform backend can be added later.
- **Google Chrome** (the extension is Manifest V3).
- [`uv`](https://docs.astral.sh/uv/) and `ffmpeg` (the installer offers to add them
  via Homebrew).

## Quick start: let an agent install it

Clone this repository, open it in **Claude Code** or **Codex**, and paste one of the
prompts below. The agent reads the setup runbook, asks you a few questions, installs
everything, and verifies it.

**Claude Code**

```
Set up open-meeting-notes on this machine following SETUP_AGENT.md. Ask me the
setup choices first, then install and verify end to end.
```

**Codex**

```
Set up open-meeting-notes on this machine. Follow AGENTS.md and SETUP_AGENT.md,
ask me the setup choices first, then install and verify end to end.
```

The one thing an agent cannot do for you is load the extension and grant the
microphone permission (those use native dialogs). The runbook prints the exact
manual steps at the end.

## What you choose at setup

- **Notes backend** — how `notes.md` gets written:
  | Backend | Notes are written by | Needs |
  |---|---|---|
  | `claude-code` | the `/meeting-notes` command in Claude Code | Claude Code |
  | `codex` | the equivalent Codex prompt | Codex |
  | `ollama` | a local Ollama model, automatically | [Ollama](https://ollama.com) + a pulled model |
  | `anthropic` | the Anthropic API, automatically | `ANTHROPIC_API_KEY` |
  | `openai` | an OpenAI-compatible API, automatically | `OPENAI_API_KEY` |
  With `ollama`/`anthropic`/`openai`, notes are written automatically as soon as the
  transcript is ready. With `claude-code`/`codex`, you run a command afterward (this
  also lets the agent enrich attendees from your calendar).
- **Language** — default transcription language (defaults to `da`), or auto-detect.
- **Whisper model** — `large-v3` (most accurate, **recommended for Danish**) or
  `turbo` (faster, lighter). An experimental `hviske` (Danish-finetuned) converter
  exists but its MLX conversion is **not yet validated** — stick with `large-v3`.
- **Calendar feed** (optional) — an iCal/ICS URL so physical meetings trigger the
  record pop-up. Pass `--calendar <ics-url>` to `setup.sh`.
- **Always-on service** — install a `launchd` agent so the server is always running,
  or start it manually when you need it.

## Manual install (fallback)

If you would rather not use an agent:

1. **Install prerequisites**
   ```bash
   brew install uv ffmpeg
   ```
2. **Run the installer** (pick your options; see `scripts/setup.sh --help`)
   ```bash
   scripts/setup.sh --provider claude-code --lang en --whisper large-v3 --service yes
   ```
   For a cloud notes provider, export the key first so it lands only in the
   LaunchAgent plist (never the repo):
   ```bash
   export ANTHROPIC_API_KEY=...        # or OPENAI_API_KEY=...
   scripts/setup.sh --provider anthropic --lang en --service yes
   ```
   For Ollama, install it and pull a model first:
   ```bash
   brew install ollama && ollama serve &   # if not already running
   ollama pull llama3.1
   scripts/setup.sh --provider ollama --notes-model llama3.1 --service yes
   ```
3. **Load the extension**
   - Open `chrome://extensions`, enable **Developer mode** (top right).
   - Click **Load unpacked** and select the `extension/` folder in this repo.
   - Pin the extension. Click it once and use the in-popup prompt to **grant the
     microphone permission** (a one-time native dialog).
4. **Notes command (claude-code/codex only)**
   - Copy `.claude/commands/meeting-notes.md` to `~/.claude/commands/meeting-notes.md`
     and replace `{{TRANSCRIPTS_DIR}}`, `{{LOG_PATH}}`, and `{{NOTES_PROMPT_FILE}}`
     with the real absolute paths under this repo. (`SETUP_AGENT.md` does this for you.)

## Using it

1. Join a meeting in a Chrome tab.
2. Click the extension, name the meeting if you like, and hit **Start**.
3. Hit **Stop** when done. The audio uploads to the local server and transcribes in
   the background. Watch progress in the popup's status pill and History view.
4. The transcript lands in `transcripts/<timestamp>-<slug>/`. For auto backends,
   `notes.md` appears next to it. For `claude-code`/`codex`, run `/meeting-notes` (or
   the Codex prompt) to write the notes.

### Glossary (better name spelling)

Whisper mishears recurring names, companies, and jargon. Seed a glossary so it spells
them right: copy `server/glossary.example.txt` to `server/glossary.txt` and add your
terms (one per line), or edit it from the extension's **Settings → Glossary**. The
real `glossary.txt` is gitignored.

### Notes prompt

The instructions that turn a transcript into notes live in
`server/notes-prompt.default.md`. Edit them from **Settings → Notes prompt** (your
edits are saved to a gitignored `server/notes-prompt.md`). Server-side providers use
this as the system prompt; the agent command reads it too.

## Configuration / environment

All behavior is controlled by environment variables (documented in `config.example`).
The installer writes the non-secret ones into a gitignored `config/.env` and, for the
service, into the LaunchAgent plist.

| Variable | Purpose | Default |
|---|---|---|
| `MEETING_NOTES_MODEL` | MLX Whisper HF repo | `mlx-community/whisper-large-v3-mlx` |
| `MEETING_NOTES_LANG` | default language code (`""` = auto) | `en` |
| `MEETING_NOTES_ENGINE` | transcription backend | `mlx` |
| `MEETING_NOTES_PORT` | server port | `8765` |
| `MEETING_NOTES_OUT` | transcripts dir | `../transcripts` |
| `MEETING_NOTES_IDLE` | seconds idle before model unloads | `600` |
| `MEETING_NOTES_NOTES_PROVIDER` | `claude-code\|codex\|ollama\|anthropic\|openai` | `claude-code` |
| `MEETING_NOTES_NOTES_MODEL` | notes model id | provider default |
| `MEETING_NOTES_NOTES_BASE_URL` | OpenAI-compatible / Ollama base URL | provider default |
| `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` | API keys (env only) | — |

## How transcription stays cheap

The server is light when idle (~80 MB, no GPU). The Whisper model (~2-3 GB) loads on
demand and unloads after `MEETING_NOTES_IDLE` seconds with no activity, or on
`POST /sleep`. Nothing sits on the GPU between meetings.

## Privacy

Audio is transcribed locally and never uploaded anywhere for transcription. With the
`ollama` notes backend, note generation is also fully local. With `anthropic`/`openai`,
the **transcript text** (not the audio) is sent to that provider to generate notes.
Recordings and transcripts are gitignored and stay on your machine.

## Not included

Cross-platform transcription, live/streaming transcription, speaker diarization, and
cloud sync are out of scope.

## License

MIT. See `LICENSE`.
