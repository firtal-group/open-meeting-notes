// Runs on a real extension page (a tab), so the mic prompt can actually appear.
// Granting here persists the permission for the whole extension origin, which is
// what lets the offscreen recorder use the mic later (offscreen docs can't prompt).

const statusEl = document.getElementById("status");
const btn = document.getElementById("enableBtn");

function show(ok, msg) {
  statusEl.style.display = "block";
  statusEl.className = "status " + (ok ? "ok" : "err");
  statusEl.textContent = msg;
}

async function requestMic() {
  btn.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    await chrome.storage.local.set({ micGranted: true });
    show(true, "Microphone enabled. You can close this tab and start recording.");
  } catch (err) {
    await chrome.storage.local.set({ micGranted: false });
    show(
      false,
      "Microphone was not granted (" + (err.name || err) +
        "). Click the lock icon next to the address bar, set Microphone to Allow, then reload this page."
    );
    btn.disabled = false;
  }
}

btn.addEventListener("click", requestMic);
// Try immediately on load too; the click handler is the reliable gesture fallback.
window.addEventListener("load", requestMic);
