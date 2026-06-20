const BASE = "http://127.0.0.1:8765";

const $ = (id) => document.getElementById(id);
const els = {
  main: $("main"),
  settings: $("settings"),
  history: $("history"),
  gearBtn: $("gearBtn"),
  backBtn: $("backBtn"),
  historyBtn: $("historyBtn"),
  histBackBtn: $("histBackBtn"),
  glossaryInput: $("glossaryInput"),
  glossaryAddBtn: $("glossaryAddBtn"),
  glossaryChips: $("glossaryChips"),
  historyList: $("historyList"),
  notesPrompt: $("notesPrompt"),
  notesPromptSave: $("notesPromptSave"),
  notesPromptReset: $("notesPromptReset"),
  notesPromptStatus: $("notesPromptStatus"),
  detail: $("detail"),
  detailBackBtn: $("detailBackBtn"),
  detailTitle: $("detailTitle"),
  detailMeta: $("detailMeta"),
  detailNotes: $("detailNotes"),
  detailTranscript: $("detailTranscript"),
  copyNotesBtn: $("copyNotesBtn"),
  copyTranscriptBtn: $("copyTranscriptBtn"),
  deleteMeetingBtn: $("deleteMeetingBtn"),
  statusDot: $("statusDot"),
  statusText: $("statusText"),
  sourceSub: $("sourceSub"),
  micLabel: $("micLabel"),
  title: $("title"),
  startBtn: $("startBtn"),
  result: $("result"),
  hint: $("hint"),
  startMicBtn: $("startMicBtn"),
  autoPromptSel: $("autoPromptSel"),
  langSel: $("langSel"),
  langInfo: $("langInfo"),
  modelName: $("modelName"),
  engineState: $("engineState"),
  powerBtn: $("powerBtn"),
  idleNote: $("idleNote"),
};

let activeTab = null;
let srv = null; // last /status payload, or null when offline
let recording = false; // a recording is actively in progress
let uploading = false; // stopped, uploading the file to the server
let seenDone = null; // folder name already shown as "done"
let currentView = "main"; // main | settings | history

document.addEventListener("DOMContentLoaded", async () => {
  const { lang, seenDone: sd, autoPrompt } = await chrome.storage.local.get(["lang", "seenDone", "autoPrompt"]);
  els.langSel.value = lang ?? "da";
  els.autoPromptSel.value = autoPrompt === false ? "off" : "on";
  seenDone = sd || null;
  updateLangInfo();

  await restoreRecordingState();
  refreshStatus();
  setInterval(refreshStatus, 3000); // live phase updates while the popup is open
  showMicLabel();

  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  els.sourceSub.textContent = activeTab?.title || "Current tab";
  const meta = await getMeta(activeTab);
  if (!els.title.value) els.title.value = meta.title || activeTab?.title || "Meeting";
});

// --- navigation -------------------------------------------------------------

function showView(view) {
  currentView = view;
  els.main.classList.toggle("hidden", view !== "main");
  els.settings.classList.toggle("hidden", view !== "settings");
  els.history.classList.toggle("hidden", view !== "history");
  els.detail.classList.toggle("hidden", view !== "detail");
  if (view === "settings") {
    loadGlossary();
    loadNotesPrompt();
  }
  if (view === "history") loadMeetings();
}

els.gearBtn.addEventListener("click", () => showView("settings"));
els.backBtn.addEventListener("click", () => showView("main"));
els.historyBtn.addEventListener("click", () => showView("history"));
els.histBackBtn.addEventListener("click", () => showView("main"));
els.detailBackBtn.addEventListener("click", () => showView("history"));

// --- notes prompt -----------------------------------------------------------

async function loadNotesPrompt() {
  try {
    const res = await fetch(`${BASE}/notes-prompt`, { cache: "no-store" });
    const { prompt, is_default } = await res.json();
    els.notesPrompt.value = prompt || "";
    els.notesPromptStatus.textContent = is_default ? "default" : "customised";
  } catch (_) {
    els.notesPrompt.value = "";
    els.notesPromptStatus.textContent = "server offline";
  }
}

els.notesPromptSave.addEventListener("click", async () => {
  els.notesPromptStatus.textContent = "saving…";
  try {
    await fetch(`${BASE}/notes-prompt`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: els.notesPrompt.value }),
    });
    els.notesPromptStatus.textContent = "saved";
  } catch (_) {
    els.notesPromptStatus.textContent = "save failed";
  }
});

els.notesPromptReset.addEventListener("click", async () => {
  try {
    const res = await fetch(`${BASE}/notes-prompt/reset`, { method: "POST" });
    const { prompt } = await res.json();
    els.notesPrompt.value = prompt || "";
    els.notesPromptStatus.textContent = "default";
  } catch (_) {
    els.notesPromptStatus.textContent = "reset failed";
  }
});

// --- meeting detail ---------------------------------------------------------

let detailFolder = null;

async function openDetail(folder) {
  detailFolder = folder;
  els.detailTitle.textContent = folder;
  els.detailMeta.textContent = "";
  els.detailNotes.textContent = "Loading…";
  els.detailNotes.className = "detailtext scroll muted";
  els.detailTranscript.textContent = "Loading…";
  els.detailTranscript.className = "detailtext scroll muted";
  showView("detail");
  try {
    const res = await fetch(`${BASE}/meeting/${encodeURIComponent(folder)}`, { cache: "no-store" });
    const d = await res.json();
    els.detailTitle.textContent = d.meta?.title || folder;
    els.detailMeta.textContent = meetingSubtitle({
      date: d.meta?.date,
      duration_sec: d.meta?.duration_sec,
      has_notes: d.has_notes,
    });
    if (d.notes) {
      els.detailNotes.textContent = d.notes;
      els.detailNotes.className = "detailtext scroll";
    } else {
      els.detailNotes.textContent = "No notes yet. Run /meeting-notes to generate them.";
      els.detailNotes.className = "detailtext scroll muted";
    }
    els.detailTranscript.textContent = d.transcript || "No transcript.";
    els.detailTranscript.className = "detailtext scroll" + (d.transcript ? "" : " muted");
  } catch (_) {
    els.detailNotes.textContent = "Could not load meeting.";
  }
}

els.copyNotesBtn.addEventListener("click", () => copyText(els.detailNotes.textContent, els.copyNotesBtn));
els.copyTranscriptBtn.addEventListener("click", () => copyText(els.detailTranscript.textContent, els.copyTranscriptBtn));

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text || "");
    const old = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = old), 1200);
  } catch (_) {}
}

els.deleteMeetingBtn.addEventListener("click", async () => {
  if (!detailFolder) return;
  if (!confirm("Delete this meeting and its recording? This cannot be undone.")) return;
  try {
    await fetch(`${BASE}/meeting/${encodeURIComponent(detailFolder)}`, { method: "DELETE" });
  } catch (_) {}
  detailFolder = null;
  showView("history");
});

// --- glossary ---------------------------------------------------------------

els.glossaryAddBtn.addEventListener("click", addGlossaryTerm);
els.glossaryInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addGlossaryTerm();
});

async function loadGlossary() {
  try {
    const res = await fetch(`${BASE}/glossary`, { cache: "no-store" });
    const { terms } = await res.json();
    renderChips(terms || []);
  } catch (_) {
    els.glossaryChips.innerHTML = '<span class="s">Server offline</span>';
  }
}

function renderChips(terms) {
  els.glossaryChips.innerHTML = "";
  terms.forEach((term) => {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = term;
    const x = document.createElement("button");
    x.textContent = "×";
    x.title = "Remove";
    x.addEventListener("click", () => removeGlossaryTerm(term));
    chip.appendChild(x);
    els.glossaryChips.appendChild(chip);
  });
}

async function addGlossaryTerm() {
  const term = els.glossaryInput.value.trim();
  if (!term) return;
  els.glossaryInput.value = "";
  try {
    const res = await fetch(`${BASE}/glossary`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term }),
    });
    const { terms } = await res.json();
    renderChips(terms || []);
  } catch (_) {
    loadGlossary();
  }
}

async function removeGlossaryTerm(term) {
  try {
    const res = await fetch(`${BASE}/glossary/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term }),
    });
    const { terms } = await res.json();
    renderChips(terms || []);
  } catch (_) {
    loadGlossary();
  }
}

// --- meeting history --------------------------------------------------------

const STATUS_LABEL = {
  transcribing: "Transcribing…",
  done: "Done",
  failed: "Failed",
  pending: "Pending",
};

async function loadMeetings() {
  try {
    const res = await fetch(`${BASE}/meetings`, { cache: "no-store" });
    const { meetings } = await res.json();
    renderMeetings(meetings || []);
  } catch (_) {
    els.historyList.innerHTML = '<div class="empty">Server offline — can\'t load history.</div>';
  }
}

function renderMeetings(meetings) {
  if (!meetings.length) {
    els.historyList.innerHTML = '<div class="empty">No meetings recorded yet.</div>';
    return;
  }
  els.historyList.innerHTML = "";
  meetings.forEach((m) => {
    const row = document.createElement("div");
    row.className = "histitem";
    row.style.cursor = "pointer";
    row.addEventListener("click", () => openDetail(m.folder));

    const body = document.createElement("div");
    body.className = "body";
    const t = document.createElement("div");
    t.className = "t";
    t.textContent = m.title || m.folder;
    const s = document.createElement("div");
    s.className = "s";
    s.textContent = meetingSubtitle(m);
    body.appendChild(t);
    body.appendChild(s);

    const chip = document.createElement("span");
    chip.className = "statuschip chip-" + m.status;
    chip.textContent = STATUS_LABEL[m.status] || m.status;

    row.appendChild(body);
    row.appendChild(chip);
    els.historyList.appendChild(row);
  });
}

function meetingSubtitle(m) {
  const parts = [];
  if (m.date) {
    const d = new Date(m.date);
    if (!isNaN(d)) parts.push(d.toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }));
  }
  if (m.duration_sec) parts.push(`${Math.round(m.duration_sec / 60)} min`);
  if (m.has_notes) parts.push("notes ✓");
  return parts.join(" · ");
}

els.langSel.addEventListener("change", () => {
  chrome.storage.local.set({ lang: els.langSel.value });
  updateLangInfo();
});

els.autoPromptSel.addEventListener("change", () => {
  chrome.storage.local.set({ autoPrompt: els.autoPromptSel.value !== "off" });
});

function langLabel(v) {
  return v === "da" ? "Dansk" : v === "" ? "Auto-detect" : "English";
}
function updateLangInfo() {
  els.langInfo.textContent = langLabel(els.langSel.value);
}

els.powerBtn.addEventListener("click", togglePower);
els.startBtn.addEventListener("click", () => (recording ? stopRecording() : startRecording()));
els.startMicBtn.addEventListener("click", () => (recording ? stopRecording() : startMicRecording()));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "RESULT_UI") {
    uploading = false;
    recording = false;
    refreshStatus();
  }
});

// --- server status + phase rendering ----------------------------------------

async function refreshStatus() {
  try {
    const res = await fetch(`${BASE}/status`, { cache: "no-store" });
    srv = await res.json();
    els.modelName.textContent = (srv.model || "").split("/").pop() || srv.engine;
    const idleMin = Math.round((srv.idle_timeout || 0) / 60);
    els.idleNote.textContent = idleMin
      ? `Frees memory after ${idleMin} min idle`
      : "Stays loaded until you sleep it";
    if (srv.state === "ready") {
      els.engineState.textContent = `Ready · ${srv.memory_mb || "?"} MB in use`;
      els.powerBtn.textContent = "Sleep";
    } else {
      els.engineState.textContent = "Sleeping · 0 MB";
      els.powerBtn.textContent = "Wake";
    }
    els.powerBtn.disabled = false;
  } catch (_) {
    srv = null;
    els.engineState.textContent = "Offline";
    els.powerBtn.textContent = "Offline";
    els.powerBtn.disabled = true;
  }
  render();
  if (currentView === "history") loadMeetings();
}

async function render() {
  els.startBtn.classList.toggle("stop", recording);
  els.startBtn.textContent = recording
    ? "Stop & transcribe"
    : uploading
    ? "Stopping…"
    : "Start recording";
  els.startBtn.disabled = uploading;

  // The mic-only button only makes sense when idle; while recording the main
  // button is the single Stop control, so hide the secondary one.
  els.startMicBtn.classList.toggle("hidden", recording || uploading);
  els.startMicBtn.disabled = uploading;

  const { recState } = await chrome.storage.local.get("recState");
  const up = recState?.lastUpload || null;
  const uploaded = up?.ok ? folderName(up.folder) : null;

  // 1. live recording / uploading
  if (recording) return phase("rec", "Recording…", "info",
    "Recording. You can switch tabs freely. Just keep the meeting tab open.");
  if (uploading) return phase("rec", "Uploading recording…", "info",
    "Saving to the server. Safe to switch tabs or close this window, it continues in the background.");

  // 2. server was offline at upload time → fell back to a download
  if (up?.fallback) {
    serverPill();
    return setResult("warn", "Server was offline — recording downloaded as .webm.");
  }

  // 3. a transcription is running on the server
  if (srv?.transcribing) {
    return phase("sleeping", `Transcribing… ${fmtElapsed(srv.elapsed_sec)}`, "info",
      "Transcribing in the background. Safe to switch tabs, close this, or start another meeting.");
  }

  // 4. our just-uploaded recording has finished transcribing
  if (uploaded && srv && srv.last === uploaded) {
    if (srv.last_ok) setResult("ok", `Saved & transcribed → ${uploaded}`);
    else setResult("warn", `Transcription failed: ${srv.last_error || "unknown"}`);
    await markSeen(srv.last);
    await clearUpload();
    return serverPill();
  }

  // 5. uploaded, but the background job hasn't flipped to "transcribing" yet
  if (uploaded) {
    return phase("sleeping", "Transcribing…", "info",
      "Starting transcription. Safe to switch tabs or close this window.");
  }

  // 6. reopened later and a job finished we haven't surfaced yet
  if (srv && !srv.transcribing && srv.last && srv.last !== seenDone) {
    if (srv.last_ok) setResult("ok", `Saved & transcribed → ${srv.last}`);
    else setResult("warn", `Transcription failed (${srv.last})`);
    await markSeen(srv.last);
    return serverPill();
  }

  // 7. idle
  hideResult();
  serverPill();
}

function phase(dotClass, text, resultClass, resultText) {
  els.statusDot.className = "dot " + dotClass;
  els.statusText.textContent = text;
  if (resultClass) setResult(resultClass, resultText);
  else hideResult();
}

function serverPill() {
  if (srv?.state === "ready") phaseDot("ready", "Server ready");
  else if (srv?.state === "sleeping") phaseDot("sleeping", "Server sleeping · wakes on record");
  else phaseDot("offline", "Server offline · will download .webm");
}
function phaseDot(cls, text) {
  els.statusDot.className = "dot " + cls;
  els.statusText.textContent = text;
}

function setResult(cls, text) {
  els.result.style.display = "block";
  els.result.className = "result " + cls;
  els.result.textContent = text;
}
function hideResult() {
  els.result.style.display = "none";
}

function fmtElapsed(s) {
  s = s || 0;
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

async function markSeen(folder) {
  seenDone = folder;
  await chrome.storage.local.set({ seenDone: folder });
}
async function clearUpload() {
  const { recState } = await chrome.storage.local.get("recState");
  if (recState?.lastUpload) {
    const cleared = { ...recState };
    delete cleared.lastUpload;
    await chrome.storage.local.set({ recState: cleared });
  }
}

async function togglePower() {
  const path = srv?.state === "ready" ? "/sleep" : "/wake";
  els.powerBtn.disabled = true;
  els.powerBtn.textContent = path === "/wake" ? "Waking…" : "Sleeping…";
  try {
    await fetch(`${BASE}${path}`, { method: "POST" });
  } catch (_) {}
  refreshStatus();
}

// --- recording --------------------------------------------------------------

async function restoreRecordingState() {
  const { recState } = await chrome.storage.local.get("recState");
  recording = !!recState?.recording;
}

async function micState() {
  // Authoritative + prompt-free, so it never closes the popup.
  try {
    return (await navigator.permissions.query({ name: "microphone" })).state;
  } catch (_) {
    return "prompt";
  }
}

async function startRecording() {
  els.startBtn.disabled = true;
  els.hint.textContent = "";

  // Mic permission must already be granted at the extension origin — the
  // offscreen recorder can't prompt, and prompting from this popup closes it.
  const state = await micState();
  if (state !== "granted") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("permission.html") });
    els.hint.textContent =
      "Opened a tab to enable the microphone (one time). Click Allow there, then reopen this and press Start recording.";
    els.startBtn.disabled = false;
    return;
  }
  showMicLabel();

  if (!activeTab) [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!activeTab || !/^https?:/.test(activeTab.url || "")) {
    els.hint.textContent = "Open the meeting tab (Meet/Teams) and try again.";
    els.startBtn.disabled = false;
    return;
  }

  const scraped = await getMeta(activeTab);
  const meta = {
    title: els.title.value.trim() || scraped.title || "Meeting",
    attendees: scraped.attendees || [],
    url: activeTab.url,
    lang: els.langSel.value,
  };

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: activeTab.id });
  } catch (err) {
    els.hint.textContent = "Could not capture this tab: " + String(err);
    els.startBtn.disabled = false;
    return;
  }

  const resp = await chrome.runtime.sendMessage({ type: "START", streamId, meta, tabId: activeTab.id });
  if (resp?.ok) {
    await clearUpload();
    recording = true;
    uploading = false;
    els.hint.textContent = "";
    render();
  } else {
    els.hint.textContent = "Failed to start: " + (resp?.error || "unknown");
    els.startBtn.disabled = false;
  }
}

// Physical meeting: record the microphone only — no tab to capture.
async function startMicRecording() {
  els.startMicBtn.disabled = true;
  els.hint.textContent = "";

  const state = await micState();
  if (state !== "granted") {
    await chrome.tabs.create({ url: chrome.runtime.getURL("permission.html") });
    els.hint.textContent =
      "Åbnede en fane så du kan give adgang til mikrofonen (én gang). Klik Tillad der, åbn så denne igen og tryk på knappen.";
    els.startMicBtn.disabled = false;
    return;
  }
  showMicLabel();

  const meta = {
    title: els.title.value.trim() || "Fysisk møde",
    attendees: [],
    lang: els.langSel.value,
  };

  // streamId omitted -> the offscreen recorder runs in mic-only mode.
  const resp = await chrome.runtime.sendMessage({ type: "START", streamId: null, meta, tabId: null });
  if (resp?.ok) {
    await clearUpload();
    recording = true;
    uploading = false;
    els.hint.textContent = "";
    render();
  } else {
    els.hint.textContent = "Kunne ikke starte: " + (resp?.error || "ukendt fejl");
    els.startMicBtn.disabled = false;
  }
}

async function stopRecording() {
  recording = false;
  uploading = true;
  render();
  await chrome.runtime.sendMessage({ type: "STOP" });
}

// --- helpers ----------------------------------------------------------------

function folderName(p) {
  return p ? p.split("/").pop() : "transcripts";
}

async function showMicLabel() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mic = devices.find((d) => d.kind === "audioinput" && d.deviceId === "default")
      || devices.find((d) => d.kind === "audioinput");
    if (mic && mic.label) els.micLabel.textContent = mic.label;
  } catch (_) {}
}

async function getMeta(tab) {
  if (!tab?.id) return { title: "Meeting", attendees: [] };
  try {
    const meta = await chrome.tabs.sendMessage(tab.id, { type: "GET_META" });
    if (meta && meta.title) return meta;
  } catch (_) {
    // No content script (not Meet/Teams) — fall back to the tab title.
  }
  return { title: (tab.title || "Meeting").trim(), attendees: [] };
}
