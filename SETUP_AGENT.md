# SETUP_AGENT.md — install runbook for coding agents

You are an agent (Claude Code or Codex) installing **open-meeting-notes** on the
user's Mac. Follow these steps in order. Run commands from the repo root. Stop and
report if a preflight check fails. Never write API keys into any file in this repo;
keys go into the LaunchAgent plist (outside the repo) or the user's shell only.

## 1. Preflight

- Confirm the OS: `uname -s` must be `Darwin` and `uname -m` must be `arm64`
  (Apple Silicon). If not, stop: this tool requires macOS on Apple Silicon.
- Ensure `uv` and `ffmpeg` are installed:
  ```bash
  command -v uv || brew install uv
  command -v ffmpeg || brew install ffmpeg
  ```
  If Homebrew is absent, point the user to https://brew.sh and stop.
- Confirm Google Chrome is installed:
  `ls -d "/Applications/Google Chrome.app" 2>/dev/null` (warn if missing; the
  extension needs Chrome).

## 2. Ask the user (collect all answers before running anything)

1. **Notes backend** — `claude-code`, `codex`, `ollama`, `anthropic`, or `openai`?
   (See the table in README. `ollama` is fully local; `anthropic`/`openai` need an
   API key; `claude-code`/`codex` write notes via a command you run afterward.)
2. **Language** — default transcription language code (e.g. `en`, `da`), or empty for
   auto-detect.
3. **Whisper model** — `large-v3` (most accurate) or `turbo` (faster, lighter).
4. **Always-on service** — install the `launchd` service so the server is always
   running (`yes`), or run it manually (`no`)?
5. If the backend is `ollama`/`anthropic`/`openai`, also ask for the **notes model id**
   (offer the provider default: `llama3.1` / `claude-sonnet-4-5` / `gpt-4o-mini`) and,
   for `openai`, an optional **base URL** for OpenAI-compatible endpoints.

## 3. Backend extras (before running setup.sh)

- **ollama**: ensure Ollama is installed (`command -v ollama || brew install ollama`),
  the server is reachable (`curl -s http://localhost:11434/api/tags` — if it fails,
  start it: `ollama serve &`), and the chosen model is pulled
  (`ollama pull <model>`).
- **anthropic / openai**: ask the user for the API key. Export it in the shell you will
  run `setup.sh` from, so the installer can place it into the LaunchAgent plist:
  ```bash
  export ANTHROPIC_API_KEY=...     # or: export OPENAI_API_KEY=...
  ```
  Do **not** write the key into any file in this repo. Do not echo it back. If the user
  chose "manual run" (no service), tell them they must export the key in whatever shell
  starts the server.

## 4. Run the installer

```bash
scripts/setup.sh \
  --provider <backend> \
  --lang <code> \
  --whisper <large-v3|turbo> \
  --service <yes|no> \
  [--notes-model <id>] [--notes-base-url <url>]
```

The script: checks Apple Silicon + tools, resolves the real `uv`/`ffmpeg` paths, writes
a gitignored `config/.env` (non-secret), and either renders + loads the LaunchAgent
plist (filling in the provider env, plus the API key from your environment if present)
or prints the manual `uv run` command. It is idempotent — safe to re-run.

If `--service yes`, confirm the server is up:
```bash
curl -s http://127.0.0.1:<port>/status
```
If `--service no`, run the printed `uv run ...` command (with the key exported for
cloud providers) in a background shell, then curl `/status`.

## 5. Notes command (claude-code / codex only)

Skip this for `ollama`/`anthropic`/`openai` (notes are automatic).

Resolve the absolute paths first:
- `TRANSCRIPTS_DIR` = `<repo>/transcripts`
- `LOG_PATH` = `<repo>/server.log`
- `NOTES_PROMPT_FILE` = `<repo>/server/notes-prompt.md`

**claude-code**: copy the command into the user's command dir with those paths injected:
```bash
mkdir -p ~/.claude/commands
sed -e "s|{{TRANSCRIPTS_DIR}}|<repo>/transcripts|g" \
    -e "s|{{LOG_PATH}}|<repo>/server.log|g" \
    -e "s|{{NOTES_PROMPT_FILE}}|<repo>/server/notes-prompt.md|g" \
    .claude/commands/meeting-notes.md > ~/.claude/commands/meeting-notes.md
```
Tell the user they can now run `/meeting-notes` in Claude Code after a meeting.

**codex**: the repo's `AGENTS.md` already documents the notes workflow. Tell the user
that after a meeting they ask Codex to "write meeting notes for the latest recording
following AGENTS.md". If they want a reusable Codex prompt, save the notes section of
`AGENTS.md` as a prompt in their Codex prompts directory with the same path injected.

## 6. Load the extension (manual — print these steps for the user)

An agent cannot drive Chrome's native file picker or the mic-permission dialog. Print:

1. Open `chrome://extensions`.
2. Toggle **Developer mode** (top right).
3. Click **Load unpacked** and select: `<repo>/extension`
4. Pin the extension (puzzle-piece icon → pin).
5. Click the extension icon. Use the in-popup button to **grant microphone access**
   (a one-time native permission prompt). This is required to capture your voice
   alongside the meeting tab audio.

## 7. Verify end to end

```bash
# 1. server is healthy
curl -s http://127.0.0.1:<port>/status

# 2. make a short spoken clip and convert to webm (what the extension uploads)
say "This is a test meeting for open meeting notes. Action item: ship the release." -o /tmp/omn_test.aiff
ffmpeg -y -i /tmp/omn_test.aiff -ar 16000 -ac 1 /tmp/omn_test.webm

# 3. ingest it
curl -s -F "audio=@/tmp/omn_test.webm" \
     -F 'meta={"title":"omn-setup-test","lang":"en"}' \
     http://127.0.0.1:<port>/ingest

# 4. poll until transcribing=false, then list meetings
curl -s "http://127.0.0.1:<port>/status"
curl -s "http://127.0.0.1:<port>/meetings"
```

Confirm a transcript folder appears under `<repo>/transcripts/` with a non-empty
`transcript.txt`. For `ollama`/`anthropic`/`openai`, also confirm `notes.md` exists in
that folder (`/meetings` shows `has_notes: true`). For `claude-code`/`codex`, the
transcript is enough; notes come from the command.

Report the result to the user: server status, the transcript folder, whether notes
were generated, and the manual extension steps they still need to do.
