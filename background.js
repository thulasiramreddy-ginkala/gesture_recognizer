async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });

  if (existingContexts.length > 0) return;

  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["DOM_PARSER"],
    justification: "Run MediaPipe WebAssembly gesture recognition on webcam frames.",
  });
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "MEET_CLOAK_INIT" || message.type === "MEET_CLOAK_FRAME") {
    ensureOffscreenDocument();
  }
});
