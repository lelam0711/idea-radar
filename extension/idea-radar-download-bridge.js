(() => {
  if (globalThis.__ideaRadarDownloadBridge) return;
  globalThis.__ideaRadarDownloadBridge = true;

  window.addEventListener("message", async (event) => {
    if (event.source !== window || event.origin !== location.origin) return;
    const message = event.data;
    if (message?.source !== "IDEA_RADAR" || !message.requestId) return;
    if (!["DOWNLOAD_OUTPUTS", "OPEN_OR_FOCUS_BODONG", "START_ETSY_SCAN", "START_AMAZON_SCAN", "STOP_AMAZON_SCAN", "OPEN_WORKER"].includes(message.type)) return;
    let result;
    try {
      result = await chrome.runtime.sendMessage(message.type === "DOWNLOAD_OUTPUTS"
        ? { type: "DOWNLOAD_OUTPUTS", items: message.items, folder: message.folder }
        : message.type === "OPEN_WORKER"
          ? { type: "OPEN_WORKER", kind: message.kind }
        : ["START_ETSY_SCAN", "START_AMAZON_SCAN", "STOP_AMAZON_SCAN"].includes(message.type)
          ? { type: message.type, jobId: message.jobId }
          : { type: "OPEN_OR_FOCUS_BODONG" });
    } catch (error) {
      result = { ok: false, error: error.message };
    }
    window.postMessage({
      source: "IDEA_RADAR_COMPANION",
      type: `${message.type}_RESULT`,
      requestId: message.requestId,
      result,
    }, location.origin);
  });
})();
