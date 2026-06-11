// Best-effort metadata scraper for Google Meet / Teams tabs.
// Runs in the page; the popup asks for metadata right before recording starts.
// DOM structure changes often, so this is intentionally lenient and always
// falls back to the document title. The popup also lets the user edit the name.

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "GET_META") {
    sendResponse(scrapeMeta());
  }
  return true;
});

function cleanTitle(t) {
  return (t || "")
    .replace(/^Meet\s*[–—-]\s*/i, "")
    .replace(/\s*[–—-]\s*Microsoft Teams.*$/i, "")
    .replace(/\(\d+\)\s*/g, "") // strip unread counters like "(3)"
    .trim();
}

function scrapeMeta() {
  const attendees = new Set();

  // Google Meet: participant tiles carry data-participant-id; the visible name
  // tends to live in a small overlay element inside the tile.
  document.querySelectorAll("[data-participant-id]").forEach((tile) => {
    const txt = (tile.textContent || "").trim();
    addName(attendees, txt);
  });

  // Generic fallback: aria-labels that look like "<Name> ..." in the people panel.
  document
    .querySelectorAll('[role="listitem"], [data-self-name], [data-tooltip]')
    .forEach((el) => {
      addName(attendees, (el.getAttribute("data-self-name") || "").trim());
      addName(attendees, (el.textContent || "").trim());
    });

  return {
    title: cleanTitle(document.title) || "Meeting",
    attendees: [...attendees].slice(0, 30),
  };
}

function addName(set, raw) {
  if (!raw) return;
  // Names are short, single-line, and free of obvious UI noise.
  const name = raw.split("\n")[0].trim();
  if (
    name &&
    name.length >= 2 &&
    name.length <= 40 &&
    !/[:/@\d]{2,}/.test(name) &&
    !/(microphone|camera|present|pin|more|you$)/i.test(name)
  ) {
    set.add(name);
  }
}
