// A stalled local request (including reading its body) must not permanently
// hold a poll lock. Race also covers fetch implementations that ignore abort.
export async function fetchWithDeadline(path, options = {}, { timeoutMs = 15000, fetchImpl = globalThis.fetch, read = response => response } = {}) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fetchImpl(path, { ...options, signal: controller.signal })).then(read),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          const error = new Error("Local request timed out"); error.name = "TimeoutError"; reject(error);
        }, timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

export function localRequestTimeout(path, options = {}) {
  if (path === '/v1/output-downloads/browse') return 15000;
  if (path === "/v1/output-downloads/folder" && options.method === "POST") return 330000;
  if (!options.method || options.method === "GET") return 15000;
  if (!/collect|discover/.test(path)) return 120000;
  let body;
  try { body = JSON.parse(options.body || "{}"); } catch { body = {}; }
  if (body.collectionMode !== "related_products") return 1_800_000;
  const sources = Math.min(100, Math.max(1, Math.floor(Number(body.limit) || 30)));
  const pages = Math.min(10, Math.max(1, Number(body.pages) || 2));
  return Math.max(1_800_000, sources * 8 * 45_000 + pages * 75_000) + 30000;
}

export function reviewPage(items, requestedPage = 0, size = 24) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(pages - 1, Math.max(0, requestedPage || 0));
  return { page, pages, start: page * size, items: items.slice(page * size, (page + 1) * size) };
}

// Candidate-wide legacy QA numbering is not a generation retry count. Reusing
// one reference for Clone, Redesign or independent styles starts a fresh job.
export function outputAttemptNumber(job, row, attempt) {
  if (job.platform === 'aidesign-v1' || row.variantSeriesMode === 'redesign_style'
    || (row.variantSeriesMode === 'redesign_auto' && row.bodongOptions?.similarity == null)) {
    return Math.max(Number(row.attemptNumberHint) || 1, (Number(job.interruptionRecovery?.attempts) || 0) + 1);
  }
  return Number(attempt.attemptNumber) || 1;
}

// Independent recovery polling can overlap the regular checkpoint poll. Do not
// replace a newer job/output snapshot with a late older HTTP response.
export function newerReviewJobs(previous, incoming) {
  const byId = new Map((previous ?? []).map(job => [job.jobId, job]));
  return incoming.map(job => {
    const old = byId.get(job.jobId);
    if (!old || old.runId !== job.runId) return job;
    const before = Date.parse(old.updatedAt) || 0, after = Date.parse(job.updatedAt) || 0;
    return before > after || (before === after && (old.attempts?.length ?? 0) > (job.attempts?.length ?? 0)) ? old : job;
  });
}

// Retain unchanged card/image nodes across checkpoints and checkbox changes.
// In particular, never reload every full-resolution PNG once per second.
export function patchReviewPanel(panel, html) {
  if (panel._reviewHtml === html) return false;
  const template = panel.ownerDocument.createElement("template");
  template.innerHTML = html;
  const oldCards = new Map([...panel.querySelectorAll("[data-output-card]")].map(card => [card.dataset.outputCard, card]));
  for (const card of template.content.querySelectorAll("[data-output-card]")) {
    const previous = oldCards.get(card.dataset.outputCard);
    if (!previous) continue;
    if (previous.outerHTML === card.outerHTML) { card.replaceWith(previous); continue; }
    const oldImage = previous.querySelector("img"), newImage = card.querySelector("img");
    if (oldImage && newImage && oldImage.getAttribute("src") === newImage.getAttribute("src")) newImage.replaceWith(oldImage);
  }
  panel.replaceChildren(template.content);
  panel._reviewHtml = html;
  return true;
}
