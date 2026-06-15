// Service worker: owns recording state + offscreen lifecycle, the toolbar badge,
// completion notifications, the meeting-link nudge, and tab-close safety.

const BASE = "http://127.0.0.1:8765";
const OFFSCREEN_PATH = "offscreen.html";

let recordingTabId = null; // tab being captured, for close detection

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

// --- messages ---------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "START") {
      try {
        recordingTabId = msg.tabId ?? null;
        await ensureOffscreen();
        await new Promise((r) => setTimeout(r, 100));
        chrome.runtime.sendMessage({
          type: "OFFSCREEN_START",
          streamId: msg.streamId,
          meta: msg.meta || {},
        });
        await setState({
          recording: true,
          title: msg.meta?.title || "Meeting",
          startedAt: Date.now(),
        });
        setBadge("REC", "#dc2626");
        sendResponse({ ok: true });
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

// --- completion poll --------------------------------------------------------

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "checkJob") return;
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
});

// --- tab-close safety (backup to offscreen track 'ended') -------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === recordingTabId) {
    chrome.runtime.sendMessage({ type: "OFFSCREEN_STOP" }).catch(() => {});
  }
});

// --- meeting-link nudge -----------------------------------------------------

function isMeetingUrl(url) {
  if (!url) return false;
  if (/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[/?#]|$)/i.test(url)) return true;
  if (/^https:\/\/teams\.microsoft\.com\/.*(meetup-join|\/meet\/|meeting)/i.test(url)) return true;
  return false;
}

// nudged maps tabId -> the meeting URL we last nudged for, so we nudge once per
// meeting but re-arm when the tab leaves the meeting (or a new meeting starts).
async function getNudged() {
  return (await chrome.storage.session.get("nudged")).nudged || {};
}

async function maybeNudge(tab) {
  if (!tab || tab.id == null) return;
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
  notify("nudge-" + tab.id, "You're in a meeting", "Open Meeting Notes to record this call.");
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
chrome.runtime.onStartup.addListener(scanOpenTabs);
chrome.runtime.onInstalled.addListener(scanOpenTabs);
