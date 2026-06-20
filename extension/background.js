// Service worker: owns recording state + offscreen lifecycle, the toolbar badge,
// completion notifications, the meeting nudges (online + physical), one-click
// record-from-notification, and tab-close safety.

const BASE = "http://127.0.0.1:8765";
const OFFSCREEN_PATH = "offscreen.html";

let recordingTabId = null; // tab being captured, for close detection
let starting = false; // synchronous guard against two recordings starting at once

// --- offscreen helpers ------------------------------------------------------

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ["USER_MEDIA"],
    justification: "Mix tab audio with microphone and record the meeting.",
  });
}

async function setState(state) {
  await chrome.storage.local.set({ recState: state });
}

// --- badge + notifications --------------------------------------------------

function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

function notify(id, title, message) {
  chrome.notifications.create(id, {
    type: "basic",
    iconUrl: "icon.png",
    title,
    message,
    priority: 1,
  });
}

// An actionable nudge: clicking the body OR the "Optag møde" button starts a
// recording. We remember what each notification id should do (record a given
// tab, or record mic-only for a physical meeting) in session storage so the
// click handlers know what to do even after the worker restarted.
function notifyAction(id, title, message) {
  chrome.notifications.create(id, {
    type: "basic",
    iconUrl: "icon.png",
    title,
    message,
    priority: 2,
    requireInteraction: true,
    buttons: [{ title: "Optag møde" }, { title: "Ignorér" }],
  });
}

async function getActions() {
  return (await chrome.storage.session.get("notifAction")).notifAction || {};
}
async function setAction(id, action) {
  const actions = await getActions();
  actions[id] = action;
  await chrome.storage.session.set({ notifAction: actions });
}
async function takeAction(id) {
  const actions = await getActions();
  const action = actions[id];
  if (action) {
    delete actions[id];
    await chrome.storage.session.set({ notifAction: actions });
  }
  return action || null;
}

// --- recording entry points -------------------------------------------------

// Begin a recording. streamId set => mix tab audio + mic; streamId null =>
// mic-only (physical meeting). tabId is only used for tab-close safety.
// Returns false (without starting) if a recording is already starting/running,
// so two near-simultaneous triggers (a notification click + the popup) can't
// spin up two recorders. `starting` is set synchronously before any await.
async function beginRecording({ streamId, meta, tabId }) {
  if (starting) return false;
  starting = true;
  try {
    const { recState } = await chrome.storage.local.get("recState");
    if (recState?.recording) {
      starting = false;
      return false;
    }
    recordingTabId = tabId ?? null;
    await ensureOffscreen();
    await new Promise((r) => setTimeout(r, 100));
    chrome.runtime.sendMessage({
      type: "OFFSCREEN_START",
      streamId: streamId || null,
      meta: meta || {},
    });
    await setState({
      recording: true,
      title: meta?.title || "Meeting",
      micOnly: !streamId,
      startedAt: Date.now(),
    });
    setBadge("REC", "#dc2626");
    return true;
  } catch (err) {
    starting = false;
    throw err;
  }
}

// Scrape meeting metadata from a tab's content script, falling back to the tab
// title (Zoom and non-Meet/Teams tabs have no content script).
async function metaForTab(tab) {
  let scraped = { title: (tab.title || "Meeting").trim(), attendees: [] };
  try {
    const m = await chrome.tabs.sendMessage(tab.id, { type: "GET_META" });
    if (m && m.title) scraped = m;
  } catch (_) {}
  const { lang } = await chrome.storage.local.get("lang");
  return {
    title: scraped.title || "Meeting",
    attendees: scraped.attendees || [],
    url: tab.url,
    lang: lang ?? "da",
  };
}

// One-click record of an online meeting tab (tab audio + mic).
async function startTabRecording(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    notify("err-" + tabId, "Kunne ikke optage", "Møde-fanen er lukket.");
    return;
  }
  if (!/^https?:/.test(tab.url || "")) {
    notify("err-" + tabId, "Kunne ikke optage", "Åbn møde-fanen og prøv igen.");
    return;
  }
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (err) {
    notify("err-" + tabId, "Kunne ikke optage fanen", String(err));
    return;
  }
  const meta = await metaForTab(tab);
  await beginRecording({ streamId, meta, tabId });
}

// One-click record of a physical meeting (mic-only, no tab).
async function startMicRecording(title) {
  const { lang } = await chrome.storage.local.get("lang");
  await beginRecording({
    streamId: null,
    meta: { title: title || "Fysisk møde", attendees: [], lang: lang ?? "da" },
    tabId: null,
  });
}

// --- messages ---------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "START") {
      // From the popup: tab recording (streamId set) or mic-only (streamId null).
      try {
        const ok = await beginRecording({ streamId: msg.streamId, meta: msg.meta, tabId: msg.tabId });
        if (ok) sendResponse({ ok: true });
        else sendResponse({ ok: false, error: "already recording" });
      } catch (err) {
        await setState({ recording: false, error: String(err) });
        setBadge("");
        sendResponse({ ok: false, error: String(err) });
      }
      return;
    }

    if (msg.type === "STOP") {
      chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP" });
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "RESULT") {
      recordingTabId = null;
      starting = false;
      await setState({
        recording: false,
        lastUpload: {
          ok: !!msg.ok,
          fallback: !!msg.fallback,
          folder: msg.folder || null,
          error: msg.error || null,
          at: Date.now(),
        },
      });
      // A capture that never produced audio (e.g. one-click tab capture was
      // rejected by Chrome) — guide the user to the reliable popup Start.
      if (!msg.ok && !msg.fallback) {
        notify("capfail", "Kunne ikke optage automatisk",
          "Klik på Meeting Notes-ikonet og tryk Start for at optage dette møde.");
      }
      if (msg.ok && msg.folder) {
        // Transcription continues on the server — poll for completion so we can
        // notify even if the popup is closed.
        setBadge("…", "#d97706");
        const folderName = msg.folder.split("/").pop();
        await chrome.storage.local.set({ job: { folder: folderName, title: msg.title || folderName, tries: 0 } });
        chrome.alarms.create("checkJob", { periodInMinutes: 0.5 });
      } else {
        setBadge("");
      }
      if (await hasOffscreen()) {
        try {
          await chrome.offscreen.closeDocument();
        } catch (_) {}
      }
      chrome.runtime.sendMessage({ type: "RESULT_UI", ...msg }).catch(() => {});
      return;
    }
  })();
  return true;
});

// --- notification clicks -> start recording ---------------------------------

async function runNotifAction(action) {
  if (!action) return;
  // Don't double-start if a recording is already going.
  const { recState } = await chrome.storage.local.get("recState");
  if (recState?.recording) return;
  if (action.kind === "tab") await startTabRecording(action.tabId);
  else if (action.kind === "mic") await startMicRecording(action.title);
}

chrome.notifications.onClicked.addListener(async (id) => {
  const action = await takeAction(id);
  chrome.notifications.clear(id);
  await runNotifAction(action);
});

chrome.notifications.onButtonClicked.addListener(async (id, buttonIndex) => {
  const action = await takeAction(id);
  chrome.notifications.clear(id);
  if (buttonIndex === 0) await runNotifAction(action); // "Optag møde"
  // buttonIndex 1 = "Ignorér" -> just dismiss
});

// --- background alarms ------------------------------------------------------

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "checkJob") return checkJob();
  if (alarm.name === "checkCalendar") return checkCalendar();
});

// --- completion poll --------------------------------------------------------

async function checkJob() {
  const { job } = await chrome.storage.local.get("job");
  if (!job?.folder) {
    chrome.alarms.clear("checkJob");
    return;
  }
  try {
    const res = await fetch(`${BASE}/status`, { cache: "no-store" });
    const s = await res.json();
    if (!s.transcribing && s.last === job.folder) {
      chrome.alarms.clear("checkJob");
      await chrome.storage.local.remove("job");
      setBadge("");
      if (s.last_ok) {
        notify("done-" + job.folder, "Transcription done", `${job.title} is ready. Run /meeting-notes for notes.`);
      } else {
        notify("fail-" + job.folder, "Transcription failed", s.last_error || job.title);
      }
    }
  } catch (_) {
    // server unreachable — give up after ~10 minutes of trying
    job.tries = (job.tries || 0) + 1;
    if (job.tries > 20) {
      chrome.alarms.clear("checkJob");
      await chrome.storage.local.remove("job");
      setBadge("");
    } else {
      await chrome.storage.local.set({ job });
    }
  }
}

// --- tab-close safety (backup to offscreen track 'ended') -------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === recordingTabId) {
    chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP" }).catch(() => {});
  }
});

// --- online meeting nudge ---------------------------------------------------

function isMeetingUrl(url) {
  if (!url) return false;
  if (/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[/?#]|$)/i.test(url)) return true;
  if (/^https:\/\/teams\.microsoft\.com\/.*(meetup-join|\/meet\/|meeting)/i.test(url)) return true;
  // Zoom web client (joined a call in the browser).
  if (/^https:\/\/[^/]*\.zoom\.us\/(wc\/|j\/|s\/)/i.test(url)) return true;
  return false;
}

// nudged maps tabId -> the meeting URL we last nudged for, so we nudge once per
// meeting but re-arm when the tab leaves the meeting (or a new meeting starts).
async function getNudged() {
  return (await chrome.storage.session.get("nudged")).nudged || {};
}

async function maybeNudge(tab) {
  if (!tab || tab.id == null) return;
  if (await autoOff()) return; // user disabled automatic prompts
  const nudged = await getNudged();

  // Not in a meeting: re-arm this tab so the next meeting nudges again.
  if (!isMeetingUrl(tab.url)) {
    if (nudged[tab.id] !== undefined) {
      delete nudged[tab.id];
      await chrome.storage.session.set({ nudged });
    }
    return;
  }

  const { recState } = await chrome.storage.local.get("recState");
  if (recState?.recording) return; // already recording
  if (nudged[tab.id] === tab.url) return; // already nudged for this meeting

  nudged[tab.id] = tab.url;
  await chrome.storage.session.set({ nudged });
  const id = "nudge-" + tab.id;
  await setAction(id, { kind: "tab", tabId: tab.id });
  notifyAction(id, "Du er i et møde", "Skal jeg optage dette møde?");
}

// Catch meeting tabs that were already open when the worker (re)starts.
async function scanOpenTabs() {
  try {
    for (const tab of await chrome.tabs.query({})) maybeNudge(tab);
  } catch (_) {}
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" || changeInfo.url) maybeNudge(tab);
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    maybeNudge(await chrome.tabs.get(tabId));
  } catch (_) {}
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const nudged = await getNudged();
  if (nudged[tabId] !== undefined) {
    delete nudged[tabId];
    await chrome.storage.session.set({ nudged });
  }
});

// --- physical meeting nudge (calendar) --------------------------------------

// Whether the user turned automatic prompts off (popup toggle).
async function autoOff() {
  const { autoPrompt } = await chrome.storage.local.get("autoPrompt");
  return autoPrompt === false;
}

// Poll the local server for a calendar event happening right now and, if there
// is one, prompt to record it (mic-only — a physical meeting has no tab). The
// server returns null when no calendar is configured, so this is a cheap no-op
// until the user adds a calendar feed.
async function checkCalendar() {
  if (await autoOff()) return;
  const { recState } = await chrome.storage.local.get("recState");
  if (recState?.recording) return;
  let ev;
  try {
    const res = await fetch(`${BASE}/calendar/now`, { cache: "no-store" });
    ev = (await res.json()).event;
  } catch (_) {
    return; // server offline or no calendar configured
  }
  if (!ev || !ev.id) return;

  // Prompt once per event id. Keep a bounded map of prompted ids so adjacent or
  // overlapping meetings each get exactly one prompt (a single scalar would lose
  // the earlier meeting the moment a different event id appears).
  const calNudged = (await chrome.storage.session.get("calNudged")).calNudged || {};
  if (calNudged[ev.id]) return; // already prompted for this event
  calNudged[ev.id] = Date.now();
  // Keep only the 20 most recent ids so this can't grow unbounded.
  const entries = Object.entries(calNudged).sort((a, b) => b[1] - a[1]).slice(0, 20);
  await chrome.storage.session.set({ calNudged: Object.fromEntries(entries) });

  const id = "cal-" + ev.id;
  await setAction(id, { kind: "mic", title: ev.title || "Fysisk møde" });
  notifyAction(id, "Møde nu: " + (ev.title || "Møde"), "Skal jeg optage dette møde? (kun mikrofon)");
}

function startCalendarPolling() {
  chrome.alarms.create("checkCalendar", { periodInMinutes: 1 });
  checkCalendar();
}

chrome.runtime.onStartup.addListener(() => {
  scanOpenTabs();
  startCalendarPolling();
});
chrome.runtime.onInstalled.addListener(() => {
  scanOpenTabs();
  startCalendarPolling();
});
