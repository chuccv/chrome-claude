// Background service worker: owns all network calls to the local bridge server
// and screen capture, to avoid CORS / mixed-content issues in content scripts.

const SERVER_URL = 'http://127.0.0.1:8787/run';

// Call the local bridge server with the given payload.
async function callServer(payload) {
  const res = await fetch(SERVER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Server error ${res.status}`);
  }
  if (data.error) {
    throw new Error(data.error);
  }
  return data.result;
}

// Capture the visible tab as a PNG and strip the data-URL prefix so the
// server receives raw base64.
async function captureScreenshot(windowId) {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
  return dataUrl.replace(/^data:image\/png;base64,/, '');
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'RUN_ACTION') {
    (async () => {
      try {
        let imageBase64;
        if (message.action === 'ask') {
          imageBase64 = await captureScreenshot(sender.tab.windowId);
        }
        const result = await callServer({
          action: message.action,
          text: message.text,
          url: message.url,
          title: message.title,
          imageBase64
        });
        sendResponse({ ok: true, result });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true; // keep the message channel open for the async response
  }
});
