// The actual recorder. Lives in an offscreen document so it survives the
// service worker going idle. Mixes tab audio + mic into one stream, records to
// webm, and on stop POSTs the recording to the local transcription server.

const SERVER_URL = "http://127.0.0.1:8765/ingest";

let recorder = null;
let chunks = [];
let audioCtx = null;
let tabStream = null;
let micStream = null;
let meta = {};

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "OFFSCREEN_START") start(msg.streamId, msg.meta);
  if (msg.type === "OFFSCREEN_STOP") stop();
});

async function start(streamId, m) {
  meta = m || {};
  chunks = [];

  // streamId set  -> online meeting: mix tab audio + mic.
  // streamId null -> physical meeting: record the microphone only (no tab).
  const micOnly = !streamId;

  try {
    audioCtx = new AudioContext();
    const dest = audioCtx.createMediaStreamDestination();

    if (!micOnly) {
      tabStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: "tab",
            chromeMediaSourceId: streamId,
          },
        },
      });

      // If the captured tab closes or navigates, its audio track ends —
      // finalize so the recording up to that point is still saved.
      const tabTrack = tabStream.getAudioTracks()[0];
      if (tabTrack) tabTrack.addEventListener("ended", () => stop());

      const tabSrc = audioCtx.createMediaStreamSource(tabStream);
      tabSrc.connect(dest);
      // tabCapture mutes the tab's own playback; route tab audio back to the
      // speakers so the meeting is still audible while recording.
      tabSrc.connect(audioCtx.destination);
    }

    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true },
    });
    const micSrc = audioCtx.createMediaStreamSource(micStream);
    micSrc.connect(dest);

    recorder = new MediaRecorder(dest.stream, { mimeType: "audio/webm" });
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.onstop = finalize;
    recorder.start(1000); // gather data every second
  } catch (err) {
    cleanup();
    chrome.runtime.sendMessage({
      type: "RESULT",
      ok: false,
      error: "capture failed: " + String(err),
    });
  }
}

function stop() {
  if (recorder && recorder.state !== "inactive") {
    recorder.stop(); // triggers finalize()
  }
}

async function finalize() {
  const blob = new Blob(chunks, { type: "audio/webm" });
  chunks = [];
  cleanup();

  const fd = new FormData();
  fd.append("audio", blob, "audio.webm");
  fd.append("meta", JSON.stringify(meta || {}));

  try {
    const res = await fetch(SERVER_URL, { method: "POST", body: fd });
    const json = await res.json();
    // /ingest now returns as soon as the upload is saved; transcription runs in
    // the background. Report the upload result; the popup polls /status after.
    chrome.runtime.sendMessage({
      type: "RESULT",
      ok: !!json.ok,
      uploaded: !!json.ok,
      folder: json.folder || null,
      error: json.error || null,
    });
  } catch (err) {
    // Server unreachable -> never lose the recording: download it locally.
    downloadBlob(blob);
    chrome.runtime.sendMessage({
      type: "RESULT",
      ok: false,
      fallback: true,
      error: "server unreachable, downloaded locally: " + String(err),
    });
  }
}

function downloadBlob(blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safe = (meta.title || "meeting").replace(/[^\w-]+/g, "-").slice(0, 50);
  a.href = url;
  a.download = `${safe}-${Date.now()}.webm`;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 1000);
}

function cleanup() {
  try {
    if (tabStream) tabStream.getTracks().forEach((t) => t.stop());
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    if (audioCtx && audioCtx.state !== "closed") audioCtx.close();
  } catch (_) {}
  tabStream = null;
  micStream = null;
  audioCtx = null;
  recorder = null;
}
