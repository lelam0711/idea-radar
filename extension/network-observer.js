(() => {
  const FLAG = "__ideaRadarBodongNetworkObserverV1";
  if (globalThis[FLAG]) return;
  globalThis[FLAG] = true;
  const SOURCE = "IDEA_RADAR_BODONG_NETWORK_V1";
  const FUNCTION_PATH = /https:\/\/cuakvmboxspbessxzwff\.supabase\.co\/functions\/v1\/([a-z0-9_-]+)/i;
  const REQUEST_ID = /^[0-9a-f-]{36}$/i;
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async function ideaRadarObservedFetch(...args) {
    const response = await originalFetch.apply(this, args);
    observeFetch(args[0], response);
    return response;
  };

  function observeFetch(input, response) {
    const url = requestUrl(input);
    const endpoint = FUNCTION_PATH.exec(url)?.[1];
    if (!endpoint) return;
    response.clone().json().then((payload) => publish(endpoint, response.status, payload)).catch(() => {});
  }

  const OriginalXhr = globalThis.XMLHttpRequest;
  if (OriginalXhr?.prototype) {
    const originalOpen = OriginalXhr.prototype.open;
    OriginalXhr.prototype.open = function ideaRadarObservedOpen(method, url, ...rest) {
      this.__ideaRadarObservedUrl = String(url ?? "");
      return originalOpen.call(this, method, url, ...rest);
    };
    const originalSend = OriginalXhr.prototype.send;
    OriginalXhr.prototype.send = function ideaRadarObservedSend(...args) {
      const endpoint = FUNCTION_PATH.exec(this.__ideaRadarObservedUrl || "")?.[1];
      if (endpoint) {
        this.addEventListener("loadend", () => {
          try { publish(endpoint, this.status, JSON.parse(this.responseText || "{}")); } catch { /* non-JSON response */ }
        }, { once: true });
      }
      return originalSend.apply(this, args);
    };
  }

  function publish(endpoint, status, payload) {
    const requestId = String(payload?.request_id ?? payload?.requestId ?? "").trim();
    if (!REQUEST_ID.test(requestId)) return;
    const images = Array.isArray(payload?.images)
      ? payload.images.filter((value) => /^https?:\/\//i.test(String(value ?? ""))).slice(0, 50)
      : [];
    globalThis.postMessage({
      source: SOURCE,
      type: status >= 200 && status < 300 ? "REQUEST_ACCEPTED" : "REQUEST_FAILED",
      endpoint: String(endpoint).slice(0, 120),
      requestId,
      status: Number(status) || 0,
      images,
      observedAt: Date.now(),
    }, location.origin);
  }

  function requestUrl(input) {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return String(input?.url ?? "");
  }
})();
