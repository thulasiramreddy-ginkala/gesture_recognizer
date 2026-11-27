// Wake up the background service worker so it prepares the offscreen detector
chrome.runtime.sendMessage({ type: "MEET_CLOAK_INIT" }).catch(() => {});

window.addEventListener("message", (event) => {
  if (event.source !== window || event.data?.type !== "MEET_CLOAK_FRAME") {
    return;
  }

  chrome.runtime.sendMessage(
    { type: "MEET_CLOAK_FRAME", dataUrl: event.data.dataUrl },
    (response) => {
      if (chrome.runtime.lastError || !response) {
        window.postMessage({ type: "MEET_CLOAK_STATE", failed: true }, "*");
        return;
      }
      if (typeof response.isHidden === "boolean") {
        window.postMessage(
          {
            type: "MEET_CLOAK_STATE",
            isHidden: response.isHidden,
            mask: response.mask || null,
            maskW: response.maskW,
            maskH: response.maskH,
          },
          "*"
        );
      }
    }
  );
});
