#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "fastapi",
#   "uvicorn",
#   "python-multipart",
#   "mlx-whisper",
#   "icalendar",
#   "recurring-ical-events",
# ]
# ///
"""
Local meeting transcription server.

Receives an audio recording (+ metadata) from the Chrome extension, converts it
to 16 kHz mono wav with ffmpeg, transcribes it locally with MLX-Whisper (Apple
Silicon), and writes a per-meeting folder under transcripts/:

    transcripts/<YYYYMMDD-HHMM>-<slug>/
        audio.webm        the original recording
        audio.wav         16 kHz mono (intermediate, kept for re-runs)
        meta.json         title, attendees, date, duration
        transcript.txt    plain text + timestamped lines
        transcript.json   full segment list with timestamps

The server is cheap when idle (~80 MB, no GPU). The heavy part is the Whisper
model (~2-3 GB RAM, GPU only during inference). It loads on demand and is freed
again on /sleep or after MEETING_NOTES_IDLE seconds of inactivity, so nothing
sits on the GPU/RAM between meetings.

Run:   uv run server/transcribe_server.py
Then:  the extension POSTs to http://127.0.0.1:8765/ingest

Endpoints:
    GET  /status   engine, model, whether the model is loaded, memory, idle time
    GET  /health   alias of /status
    POST /wake     preload the model so the first recording transcribes fast
    POST /sleep    free the model from RAM now
    POST /ingest   accept a recording, transcribe, write the transcript folder

Env overrides:
    MEETING_NOTES_MODEL   HF repo for the MLX model (default whisper-large-v3).
                          For better Danish, point this at a Danish-finetuned
                          MLX Whisper model (see scripts/convert-danish-model.sh).
    MEETING_NOTES_LANG    default language code (default "da"); per-request
                          override via the "lang" field in the meta JSON
    MEETING_NOTES_ENGINE  transcription backend (default "mlx")
    MEETING_NOTES_PORT    port (default 8765)
    MEETING_NOTES_OUT     transcripts dir (default ../transcripts next to this)
    MEETING_NOTES_IDLE    seconds idle before the model auto-unloads (default 600)
    MEETING_NOTES_CALENDAR_ICS  comma-separated iCal/ICS feed URL(s). When set,
                          GET /calendar/now reports the meeting happening right
                          now so the extension can prompt to record physical
                          meetings. Empty = calendar prompting disabled.
    MEETING_NOTES_CALENDAR_LEAD  seconds before an event's start that it already
                          counts as "now" (default 120).

Notes generation (optional, server-side):
    MEETING_NOTES_NOTES_PROVIDER  claude-code | codex | ollama | anthropic | openai
                                  (default "claude-code": notes come from the agent
                                  command, not the server)
    MEETING_NOTES_NOTES_MODEL     model id for the notes provider
    MEETING_NOTES_NOTES_BASE_URL  base URL for an OpenAI-compatible endpoint
    ANTHROPIC_API_KEY / OPENAI_API_KEY  read from the environment only
"""

import asyncio
import gc
import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from fastapi import BackgroundTasks, Body, FastAPI, File, Form, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
import uvicorn

# --- config -----------------------------------------------------------------

MODEL = os.environ.get("MEETING_NOTES_MODEL", "mlx-community/whisper-large-v3-mlx")
DEFAULT_LANG = os.environ.get("MEETING_NOTES_LANG", "da")
ENGINE = os.environ.get("MEETING_NOTES_ENGINE", "mlx")
PORT = int(os.environ.get("MEETING_NOTES_PORT", "8765"))
IDLE_TIMEOUT = int(os.environ.get("MEETING_NOTES_IDLE", "600"))

# Calendar feeds (iCal/ICS URLs) for prompting on physical meetings.
CALENDAR_ICS = [
    u.strip()
    for u in os.environ.get("MEETING_NOTES_CALENDAR_ICS", "").split(",")
    if u.strip()
]
CALENDAR_LEAD = int(os.environ.get("MEETING_NOTES_CALENDAR_LEAD", "120"))

_DEFAULT_OUT = Path(__file__).resolve().parent.parent / "transcripts"
OUT_DIR = Path(os.environ.get("MEETING_NOTES_OUT", str(_DEFAULT_OUT)))

# Serializes GPU work so /sleep can't free the model mid-transcription.
_gpu_lock = threading.Lock()
# Serializes glossary.txt read-modify-write from the API.
_glossary_lock = threading.Lock()
_prompt_lock = threading.Lock()
_last_used = time.time()

# Notes generation. Today notes are written by the /meeting-notes Claude Code
# command, which reads the prompt below. The provider seam lets a future build
# generate notes server-side instead (see generate_notes()).
_SERVER_DIR = Path(__file__).resolve().parent
NOTES_PROMPT_FILE = _SERVER_DIR / "notes-prompt.md"
NOTES_PROMPT_DEFAULT_FILE = _SERVER_DIR / "notes-prompt.default.md"
NOTES_PROVIDER = os.environ.get("MEETING_NOTES_NOTES_PROVIDER", "claude-code")
NOTES_MODEL = os.environ.get("MEETING_NOTES_NOTES_MODEL", "")
NOTES_BASE_URL = os.environ.get("MEETING_NOTES_NOTES_BASE_URL", "")

# Tracks the in-flight / last transcription so the extension can poll progress
# instead of holding a multi-minute HTTP request open for long meetings.
_job = {
    "transcribing": False,   # a transcription is running right now
    "current": None,         # folder name being transcribed
    "last": None,            # last completed folder name
    "last_ok": None,         # did the last job succeed
    "last_error": None,      # error string if it failed
    "started_at": None,      # epoch when current job started
}


# --- model lifecycle (MLX) --------------------------------------------------


def model_loaded() -> bool:
    if ENGINE != "mlx":
        return False
    try:
        from mlx_whisper.transcribe import ModelHolder

        return ModelHolder.model is not None
    except Exception:
        return False


def mlx_memory_mb():
    try:
        import mlx.core as mx

        for fn in ("get_active_memory",):
            if hasattr(mx, fn):
                return round(getattr(mx, fn)() / 1e6)
        if hasattr(mx, "metal") and hasattr(mx.metal, "get_active_memory"):
            return round(mx.metal.get_active_memory() / 1e6)
    except Exception:
        pass
    return None


def load_model_now():
    """Warm the model so the next recording transcribes without load latency."""
    if ENGINE != "mlx":
        return
    import mlx.core as mx
    from mlx_whisper.transcribe import ModelHolder

    with _gpu_lock:
        # float16 matches transcribe()'s default (fp16=True) so it's the same
        # cached instance, not a second copy.
        ModelHolder.get_model(MODEL, mx.float16)


def unload_model():
    """Drop the model and return its RAM to the system."""
    if ENGINE != "mlx":
        return
    with _gpu_lock:
        try:
            from mlx_whisper.transcribe import ModelHolder

            ModelHolder.model = None
            ModelHolder.model_path = None
        except Exception:
            pass
        try:
            import mlx.core as mx

            if hasattr(mx, "clear_cache"):
                mx.clear_cache()
            elif hasattr(mx, "metal") and hasattr(mx.metal, "clear_cache"):
                mx.metal.clear_cache()
        except Exception:
            pass
        gc.collect()


async def idle_monitor():
    """Background loop: unload the model after IDLE_TIMEOUT of no transcriptions."""
    while True:
        await asyncio.sleep(30)
        if IDLE_TIMEOUT <= 0:
            continue
        if _job["transcribing"]:
            continue  # never unload while a transcription is in flight
        if model_loaded() and (time.time() - _last_used) > IDLE_TIMEOUT:
            print(f"[idle] no activity for {IDLE_TIMEOUT}s, unloading model", flush=True)
            await run_in_threadpool(unload_model)


@asynccontextmanager
async def lifespan(app: FastAPI):
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    task = asyncio.create_task(idle_monitor())
    yield
    task.cancel()


app = FastAPI(title="meeting-notes transcription server", lifespan=lifespan)

# The extension's offscreen document posts from a chrome-extension:// origin.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


# --- helpers ----------------------------------------------------------------


def slugify(text: str) -> str:
    text = (text or "meeting").lower()
    text = re.sub(r"[^\w\s-]", "", text, flags=re.UNICODE)
    text = re.sub(r"[\s_-]+", "-", text).strip("-")
    return text[:60] or "meeting"


def fmt_ts(seconds: float) -> str:
    seconds = max(0, int(seconds or 0))
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def convert_to_wav(src: Path, dst: Path) -> None:
    """webm/opus (or anything ffmpeg reads) -> 16 kHz mono wav."""
    subprocess.run(
        ["ffmpeg", "-y", "-i", str(src), "-ar", "16000", "-ac", "1", str(dst)],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


def audio_duration(path: Path) -> float:
    try:
        out = subprocess.run(
            [
                "ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1", str(path),
            ],
            check=True, capture_output=True, text=True,
        )
        return round(float(out.stdout.strip()), 1)
    except Exception:
        return 0.0


# --- transcription engine (swappable) ---------------------------------------


GLOSSARY_FILE = Path(__file__).resolve().parent / "glossary.txt"


def glossary_terms() -> list[str]:
    """Term lines from glossary.txt (one per line, # comments and blanks ignored).
    Re-read each call so edits take effect without restarting the server."""
    try:
        if GLOSSARY_FILE.exists():
            return [
                ln.strip()
                for ln in GLOSSARY_FILE.read_text(encoding="utf-8").splitlines()
                if ln.strip() and not ln.strip().startswith("#")
            ]
    except Exception:
        pass
    return []


def load_glossary() -> str:
    """Comma-joined glossary terms, used to bias transcription."""
    return ", ".join(glossary_terms())


def glossary_add(term: str) -> list[str]:
    """Append a term to glossary.txt if not already present (case-insensitive).
    Preserves existing comments/sections; creates the file if missing."""
    term = term.strip()
    if not term:
        return glossary_terms()
    with _glossary_lock:
        existing = {t.lower() for t in glossary_terms()}
        if term.lower() in existing:
            return glossary_terms()
        if GLOSSARY_FILE.exists():
            current = GLOSSARY_FILE.read_text(encoding="utf-8").rstrip("\n")
            text = current + "\n" + term + "\n"
        else:
            text = "# Glossary (terms added from the extension)\n" + term + "\n"
        GLOSSARY_FILE.write_text(text, encoding="utf-8")
    return glossary_terms()


def glossary_remove(term: str) -> list[str]:
    """Drop lines whose stripped value equals term (case-insensitive).
    Comment and blank lines are left untouched."""
    term = term.strip().lower()
    with _glossary_lock:
        if not term or not GLOSSARY_FILE.exists():
            return glossary_terms()
        kept = [
            ln
            for ln in GLOSSARY_FILE.read_text(encoding="utf-8").splitlines()
            if ln.strip().lower() != term
        ]
        GLOSSARY_FILE.write_text("\n".join(kept) + "\n", encoding="utf-8")
    return glossary_terms()


def build_prompt(meta_obj: dict) -> str | None:
    """Whisper initial_prompt to bias proper nouns: persistent glossary +
    this meeting's title + any known attendees. Capped (~224-token limit)."""
    parts = []
    # A short Danish seed nudges Whisper toward Danish spelling/punctuation,
    # which noticeably improves output for Danish meetings.
    if (meta_obj.get("lang") or DEFAULT_LANG).strip().lower() == "da":
        parts.append("Dette er et møde på dansk.")
    glossary = load_glossary()
    if glossary:
        parts.append(f"Names and terms: {glossary}.")
    title = (meta_obj.get("title") or "").strip()
    if title and title.lower() != "meeting":
        parts.append(f"Meeting: {title}.")
    attendees = meta_obj.get("attendees") or []
    if attendees:
        parts.append(f"Attendees: {', '.join(attendees)}.")
    prompt = " ".join(parts).strip()
    return prompt[:700] if prompt else None


# --- calendar (physical meeting detection) ----------------------------------

# Cache the fetched ICS text per URL so we don't re-download every minute when
# the extension polls /calendar/now.
_cal_lock = threading.Lock()
_cal_cache: dict[str, tuple[float, str]] = {}  # url -> (fetched_at, ics_text)
_CAL_TTL = 300  # seconds


def _fetch_ics(url: str) -> str | None:
    now = time.time()
    with _cal_lock:
        cached = _cal_cache.get(url)
        if cached and (now - cached[0]) < _CAL_TTL:
            return cached[1]
    try:
        # Google/Outlook ICS feeds are https webcal-style URLs.
        req = urllib.request.Request(url, headers={"User-Agent": "open-meeting-notes"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            text = resp.read().decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001
        print(f"[calendar] fetch failed for {url[:60]}...: {exc}", flush=True)
        return None
    with _cal_lock:
        _cal_cache[url] = (now, text)
    return text


def _to_utc(dt):
    """Normalize a DTSTART/DTEND value to an aware UTC datetime, or None for
    all-day (date-only) events, which we don't prompt on."""
    if isinstance(dt, datetime):
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.now().astimezone().tzinfo)
        return dt.astimezone(timezone.utc)
    return None  # date-only (all-day) — ignore


def current_calendar_event() -> dict | None:
    """The timed calendar event happening right now (within CALENDAR_LEAD of its
    start), across every configured ICS feed. Returns {id, title, start, end} or
    None. Recurring events (standups etc.) are expanded correctly."""
    if not CALENDAR_ICS:
        return None
    try:
        import recurring_ical_events
        from icalendar import Calendar
    except Exception as exc:  # noqa: BLE001
        print(f"[calendar] libraries unavailable: {exc}", flush=True)
        return None

    now = datetime.now(timezone.utc)
    window_start = now - timedelta(hours=8)  # cover long meetings already running
    window_end = now + timedelta(minutes=5)
    best = None
    for url in CALENDAR_ICS:
        text = _fetch_ics(url)
        if not text:
            continue
        try:
            cal = Calendar.from_ical(text)
            occurrences = recurring_ical_events.of(cal).between(window_start, window_end)
        except Exception as exc:  # noqa: BLE001
            print(f"[calendar] parse failed: {exc}", flush=True)
            continue
        for ev in occurrences:
            start = _to_utc(ev.get("DTSTART").dt if ev.get("DTSTART") else None)
            end_field = ev.get("DTEND")
            end = _to_utc(end_field.dt) if end_field else None
            if start is None:
                continue
            if end is None:
                end = start + timedelta(hours=1)
            # "happening now": within LEAD seconds before start, until it ends.
            if (start - timedelta(seconds=CALENDAR_LEAD)) <= now <= end:
                uid = str(ev.get("UID") or ev.get("SUMMARY") or "event")
                title = str(ev.get("SUMMARY") or "Møde").strip()
                cand = {
                    "id": f"{uid}@{start.isoformat()}",
                    "title": title,
                    "start": start.isoformat(),
                    "end": end.isoformat(),
                }
                # Prefer the most recently started active meeting.
                if best is None or start > datetime.fromisoformat(best["start"]):
                    best = cand
    return best


# --- notes prompt + provider seam -------------------------------------------


def load_notes_prompt() -> tuple[str, bool]:
    """Return (prompt_text, is_default). User edits live in notes-prompt.md;
    otherwise fall back to the committed notes-prompt.default.md."""
    try:
        if NOTES_PROMPT_FILE.exists():
            return NOTES_PROMPT_FILE.read_text(encoding="utf-8"), False
        return NOTES_PROMPT_DEFAULT_FILE.read_text(encoding="utf-8"), True
    except Exception:
        return "", True


def _http_post_json(url: str, headers: dict, payload: dict, timeout: int = 180) -> dict:
    """Minimal JSON POST using stdlib urllib (no extra dependencies)."""
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"content-type": "application/json", **headers},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _notes_input(meta_obj: dict, result: dict) -> str:
    """Transcript text prefixed with a short header so the model has the title,
    date, attendees and duration even though they're not spoken in the audio."""
    header = [f"Title: {(meta_obj.get('title') or 'Meeting').strip()}"]
    if meta_obj.get("date"):
        header.append(f"Date: {meta_obj['date']}")
    attendees = meta_obj.get("attendees") or []
    if attendees:
        header.append(f"Attendees: {', '.join(attendees)}")
    if meta_obj.get("duration_sec"):
        header.append(f"Duration: {round(meta_obj['duration_sec'] / 60)} min")
    return "\n".join(header) + "\n\nTranscript:\n" + (result.get("text") or "")


def generate_notes(folder: Path, meta_obj: dict, result: dict) -> bool:
    """Write notes.md from the transcript using MEETING_NOTES_NOTES_PROVIDER.

    'claude-code'/'codex' are no-ops: notes are produced by the agent command,
    which reads load_notes_prompt(). 'ollama'/'anthropic'/'openai' call that
    provider here with the notes prompt as the system message and the transcript
    as the user message, then write notes.md and return True. On any error we log
    and return False; the transcript is always preserved. API keys are read from
    os.environ only, never from the repo."""
    provider = NOTES_PROVIDER
    if provider in ("claude-code", "codex"):
        return False

    system_prompt = load_notes_prompt()[0]
    user_content = _notes_input(meta_obj, result)
    notes = ""
    try:
        if provider == "ollama":
            base = (NOTES_BASE_URL or "http://localhost:11434").rstrip("/")
            data = _http_post_json(
                f"{base}/api/chat",
                {},
                {
                    "model": NOTES_MODEL or "llama3.1",
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_content},
                    ],
                    "stream": False,
                },
            )
            notes = (data.get("message") or {}).get("content", "").strip()
        elif provider == "anthropic":
            key = os.environ.get("ANTHROPIC_API_KEY", "")
            if not key:
                print("[notes] ANTHROPIC_API_KEY not set; skipping notes", flush=True)
                return False
            data = _http_post_json(
                "https://api.anthropic.com/v1/messages",
                {"x-api-key": key, "anthropic-version": "2023-06-01"},
                {
                    "model": NOTES_MODEL or "claude-sonnet-4-5",
                    "max_tokens": 4096,
                    "system": system_prompt,
                    "messages": [{"role": "user", "content": user_content}],
                },
            )
            notes = "".join(
                b.get("text", "")
                for b in (data.get("content") or [])
                if b.get("type") == "text"
            ).strip()
        elif provider == "openai":
            key = os.environ.get("OPENAI_API_KEY", "")
            if not key:
                print("[notes] OPENAI_API_KEY not set; skipping notes", flush=True)
                return False
            base = (NOTES_BASE_URL or "https://api.openai.com").rstrip("/")
            data = _http_post_json(
                f"{base}/v1/chat/completions",
                {"authorization": f"Bearer {key}"},
                {
                    "model": NOTES_MODEL or "gpt-4o-mini",
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_content},
                    ],
                },
            )
            notes = (data["choices"][0]["message"]["content"] or "").strip()
        else:
            print(f"[notes] unknown provider {provider!r}; skipping notes", flush=True)
            return False
    except Exception as exc:  # noqa: BLE001
        print(f"[notes] provider {provider!r} failed: {exc}", flush=True)
        return False

    if not notes:
        print(f"[notes] provider {provider!r} returned empty notes; skipping", flush=True)
        return False
    (folder / "notes.md").write_text(notes + "\n", encoding="utf-8")
    print(f"[notes] wrote notes.md via provider {provider!r}", flush=True)
    return True


def transcribe(wav_path: Path, lang: str, prompt: str | None = None) -> dict:
    """Return {"text": str, "segments": [{"start","end","text"}, ...]}.

    Engine-agnostic boundary. Today: MLX-Whisper running locally on Apple
    Silicon. A future "hviske_remote" backend (POST wav to a remote vLLM GPU
    serving syvai/hviske-v5.3) can be added here without touching the routes.
    """
    if ENGINE == "mlx":
        return _transcribe_mlx(wav_path, lang, prompt)
    raise ValueError(f"Unknown MEETING_NOTES_ENGINE: {ENGINE!r}")


def _transcribe_mlx(wav_path: Path, lang: str, prompt: str | None) -> dict:
    import mlx_whisper  # imported lazily so /status etc. don't load it

    with _gpu_lock:
        result = mlx_whisper.transcribe(
            str(wav_path),
            path_or_hf_repo=MODEL,
            language=lang,
            initial_prompt=prompt,
            word_timestamps=False,
        )
    segments = [
        {
            "start": round(seg.get("start", 0.0), 2),
            "end": round(seg.get("end", 0.0), 2),
            "text": seg.get("text", "").strip(),
        }
        for seg in result.get("segments", [])
    ]
    return {"text": (result.get("text") or "").strip(), "segments": segments}


# --- routes -----------------------------------------------------------------


def status_payload():
    loaded = model_loaded()
    return {
        "ok": True,
        "engine": ENGINE,
        "model": MODEL,
        "lang": DEFAULT_LANG,
        "model_loaded": loaded,
        "state": "ready" if loaded else "sleeping",
        "memory_mb": mlx_memory_mb() if loaded else 0,
        "idle_sec": round(time.time() - _last_used),
        "idle_timeout": IDLE_TIMEOUT,
        "transcribing": _job["transcribing"],
        "current": _job["current"],
        "last": _job["last"],
        "last_ok": _job["last_ok"],
        "last_error": _job["last_error"],
        "elapsed_sec": round(time.time() - _job["started_at"]) if _job["started_at"] else 0,
    }


@app.get("/status")
def status():
    return status_payload()


@app.get("/health")
def health():
    return status_payload()


@app.post("/wake")
async def wake():
    await run_in_threadpool(load_model_now)
    global _last_used
    _last_used = time.time()
    return status_payload()


@app.post("/sleep")
async def sleep():
    await run_in_threadpool(unload_model)
    return status_payload()


@app.get("/calendar/now")
def calendar_now():
    """The meeting happening right now per the configured ICS feed(s), or null.
    The extension polls this to prompt recording of physical meetings."""
    try:
        return {"ok": True, "configured": bool(CALENDAR_ICS), "event": current_calendar_event()}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "configured": bool(CALENDAR_ICS), "event": None, "error": str(exc)}


@app.get("/glossary")
def glossary_get():
    terms = glossary_terms()
    return {"ok": True, "terms": terms, "count": len(terms)}


@app.post("/glossary")
def glossary_post(payload: dict = Body(...)):
    terms = glossary_add(str(payload.get("term", "")))
    return {"ok": True, "terms": terms, "count": len(terms)}


@app.post("/glossary/delete")
def glossary_delete(payload: dict = Body(...)):
    terms = glossary_remove(str(payload.get("term", "")))
    return {"ok": True, "terms": terms, "count": len(terms)}


@app.get("/meetings")
def meetings(limit: int = 50):
    items = []
    if OUT_DIR.exists():
        folders = sorted(
            (p for p in OUT_DIR.iterdir() if p.is_dir()),
            key=lambda p: p.name,
            reverse=True,
        )[:limit]
        for folder in folders:
            meta = {}
            try:
                meta = json.loads((folder / "meta.json").read_text(encoding="utf-8"))
            except Exception:
                pass
            has_transcript = (folder / "transcript.txt").exists()
            if _job["transcribing"] and _job["current"] == folder.name:
                status = "transcribing"
            elif has_transcript:
                status = "done"
            elif _job["last"] == folder.name and _job["last_ok"] is False:
                status = "failed"
            else:
                status = "pending"
            items.append({
                "folder": folder.name,
                "title": meta.get("title") or folder.name,
                "date": meta.get("date"),
                "duration_sec": meta.get("duration_sec"),
                "lang": meta.get("lang"),
                "status": status,
                "has_notes": (folder / "notes.md").exists(),
            })
    return {"ok": True, "meetings": items}


def _safe_meeting_dir(folder: str) -> Path | None:
    """Resolve a meeting folder name to a path strictly inside OUT_DIR."""
    if not folder or "/" in folder or "\\" in folder or ".." in folder:
        return None
    p = (OUT_DIR / folder).resolve()
    try:
        p.relative_to(OUT_DIR.resolve())
    except ValueError:
        return None
    return p if p.is_dir() else None


@app.get("/notes-prompt")
def notes_prompt_get():
    text, is_default = load_notes_prompt()
    return {"ok": True, "prompt": text, "is_default": is_default}


@app.put("/notes-prompt")
def notes_prompt_put(payload: dict = Body(...)):
    with _prompt_lock:
        NOTES_PROMPT_FILE.write_text(str(payload.get("prompt", "")), encoding="utf-8")
    return {"ok": True, "is_default": False}


@app.post("/notes-prompt/reset")
def notes_prompt_reset():
    with _prompt_lock:
        NOTES_PROMPT_FILE.unlink(missing_ok=True)
    text, is_default = load_notes_prompt()
    return {"ok": True, "prompt": text, "is_default": is_default}


@app.get("/meeting/{folder}")
def meeting_detail(folder: str):
    d = _safe_meeting_dir(folder)
    if not d:
        return JSONResponse(status_code=404, content={"ok": False, "error": "not found"})

    def read(name):
        p = d / name
        return p.read_text(encoding="utf-8") if p.exists() else None

    meta = {}
    try:
        meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    except Exception:
        pass
    return {
        "ok": True,
        "folder": folder,
        "meta": meta,
        "transcript": read("transcript.txt"),
        "notes": read("notes.md"),
        "has_notes": (d / "notes.md").exists(),
    }


@app.delete("/meeting/{folder}")
def meeting_delete(folder: str):
    d = _safe_meeting_dir(folder)
    if not d:
        return JSONResponse(status_code=404, content={"ok": False, "error": "not found"})
    shutil.rmtree(d, ignore_errors=True)
    return {"ok": True, "deleted": folder}


def _write_transcript_outputs(folder: Path, meta_obj: dict, result: dict) -> None:
    (folder / "transcript.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    lines = [f"# {meta_obj.get('title', 'Meeting')}", f"Date: {meta_obj['date']}"]
    attendees = meta_obj.get("attendees") or []
    if attendees:
        lines.append(f"Attendees: {', '.join(attendees)}")
    lines += ["", result["text"], "", "---", ""]
    for seg in result["segments"]:
        lines.append(f"[{fmt_ts(seg['start'])}] {seg['text']}")
    (folder / "transcript.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")


async def _run_transcription(folder: Path, wav_path: Path, meta_obj: dict, lang: str):
    """Runs after the HTTP response is sent, so long meetings don't block the
    extension. Progress is exposed via /status (transcribing / last / last_ok)."""
    global _last_used
    _job.update(transcribing=True, current=folder.name, started_at=time.time(),
                last_error=None)
    prompt = build_prompt(meta_obj)
    print(f"[ingest] transcribing {folder.name} "
          f"({meta_obj.get('duration_sec')}s, lang={lang}, "
          f"prompt={'yes' if prompt else 'no'}) ...", flush=True)
    try:
        _last_used = time.time()
        result = await run_in_threadpool(transcribe, wav_path, lang, prompt)
        _last_used = time.time()
        _write_transcript_outputs(folder, meta_obj, result)
        # Server-side notes (ollama/anthropic/openai). No-op for claude-code/codex,
        # where notes come from the agent command. Never fail the transcription if
        # notes generation errors out.
        try:
            await run_in_threadpool(generate_notes, folder, meta_obj, result)
        except Exception as exc:  # noqa: BLE001
            print(f"[notes] generation error: {exc}", flush=True)
        # The wav is just a transcription intermediate (~2x the webm). Drop it to
        # save disk; it can be re-derived from audio.webm with ffmpeg if needed.
        try:
            (folder / "audio.wav").unlink(missing_ok=True)
        except Exception:
            pass
        _job.update(last=folder.name, last_ok=True)
        print(f"[ingest] done -> {folder} ({len(result['text'])} chars)", flush=True)
    except Exception as exc:  # noqa: BLE001
        _job.update(last=folder.name, last_ok=False, last_error=str(exc))
        print(f"[ingest] FAILED {folder.name}: {exc}", flush=True)
    finally:
        _job.update(transcribing=False, current=None, started_at=None)


@app.post("/ingest")
async def ingest(
    background: BackgroundTasks,
    audio: UploadFile = File(...),
    meta: str = Form("{}"),
):
    """Save + convert the recording quickly, then kick transcription into the
    background and return right away. The extension polls /status for progress."""
    try:
        meta_obj = json.loads(meta or "{}")
    except json.JSONDecodeError:
        meta_obj = {}

    lang = (meta_obj.get("lang") or DEFAULT_LANG).strip() or DEFAULT_LANG
    now = datetime.now()
    title = meta_obj.get("title") or "meeting"
    folder = OUT_DIR / f"{now:%Y%m%d-%H%M}-{slugify(title)}"
    folder.mkdir(parents=True, exist_ok=True)

    # 1. save the original recording
    webm_path = folder / "audio.webm"
    webm_path.write_bytes(await audio.read())

    # 2. convert to wav for the model
    wav_path = folder / "audio.wav"
    try:
        await run_in_threadpool(convert_to_wav, webm_path, wav_path)
    except subprocess.CalledProcessError as exc:
        return JSONResponse(
            status_code=500,
            content={"ok": False, "error": f"ffmpeg failed: {exc}"},
        )

    # 3. persist metadata (enrich with what we can compute)
    meta_obj.setdefault("title", title)
    meta_obj["lang"] = lang
    meta_obj["date"] = now.isoformat(timespec="seconds")
    meta_obj["duration_sec"] = await run_in_threadpool(audio_duration, wav_path)
    (folder / "meta.json").write_text(
        json.dumps(meta_obj, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # 4. transcribe in the background; respond immediately
    background.add_task(_run_transcription, folder, wav_path, meta_obj, lang)
    return {
        "ok": True,
        "folder": str(folder),
        "status": "transcribing",
        "duration_sec": meta_obj["duration_sec"],
    }


if __name__ == "__main__":
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    print(f"meeting-notes server: engine={ENGINE} model={MODEL} lang={DEFAULT_LANG}")
    print(f"calendar feeds: {len(CALENDAR_ICS)} configured (physical-meeting prompts)")
    print(f"output dir: {OUT_DIR}  | idle unload: {IDLE_TIMEOUT}s")
    print(f"listening on http://127.0.0.1:{PORT}  (POST /ingest, GET /status)")
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
