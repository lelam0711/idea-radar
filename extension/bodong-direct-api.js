const TERMINAL_FAILURES = new Set(["failed", "error", "gemini_rejected", "cancelled"]);
const ACTIVE_STATUSES = new Set(["pending", "queued", "processing", "running"]);

export function mapRemoteDirectJob(localJob, remote, { source = "BODONG_API" } = {}) {
  const id = cleanId(remote?.id ?? localJob?.remoteRequest?.id);
  if (!id) return null;
  const status = String(remote?.status ?? "pending").trim().toLowerCase();
  const images = cleanUrls(remote?.images);
  const rows = Array.isArray(localJob?.rows) ? localJob.rows : [];
  const remoteRequest = {
    id,
    endpoint: cleanText(localJob?.remoteRequest?.endpoint, 160) || null,
    source: cleanText(localJob?.remoteRequest?.source, 80) || source,
    status,
    createdAt: cleanIso(remote?.created_at) || cleanIso(localJob?.remoteRequest?.createdAt),
    lastSyncedAt: new Date().toISOString(),
    mappingStatus: null,
    lastError: remoteError(remote),
    fingerprint: JSON.stringify([status, images, remote?.created_at ?? null, remote?.title ?? null, remote?.prompt ?? null]),
  };

  if (TERMINAL_FAILURES.has(status)) {
    return {
      status: "FAILED",
      message: `Bodong API báo job ${shortId(id)} thất bại${remoteRequest.lastError ? ` · ${remoteRequest.lastError}` : ""}`,
      error: remoteRequest.lastError || `Bodong ${status}`,
      progress: { completed: 0 },
      remoteRequest,
    };
  }

  if (status === "completed" && images.length) {
    let outputs = [];
    if (rows.length === 1) {
      outputs = images.map((imageUrl) => ({ imageUrl, rowId: rows[0]?.rowId, source: "BODONG_API" }));
      remoteRequest.mappingStatus = "SINGLE_ROW";
    } else if (rows.length === images.length) {
      outputs = images.map((imageUrl, index) => ({ imageUrl, rowId: rows[index]?.rowId, source: "BODONG_API" }));
      remoteRequest.mappingStatus = "POSITIONAL";
    } else {
      remoteRequest.mappingStatus = "UNRESOLVED_OUTPUTS";
    }
    if (!outputs.length) {
      return {
        status: "SUBMITTED",
        message: `Bodong API đã trả ${images.length} output nhưng không đủ dữ liệu để gán đúng ${rows.length} seed · chuyển sang đối soát Tài Nguyên`,
        progress: { completed: 0 },
        remoteRequest,
        fallbackRequired: true,
      };
    }
    return {
      status: "COMPLETED",
      message: `Đã thu ${outputs.length} output trực tiếp từ Bodong API · ${shortId(id)}`,
      progress: { completed: Math.max(1, rows.length) },
      outputs,
      remoteRequest,
    };
  }

  if (status === "completed") {
    remoteRequest.mappingStatus = "OUTPUT_URL_MISSING";
    return {
      status: "SUBMITTED",
      message: `Bodong API báo hoàn tất nhưng chưa trả URL output · chuyển sang đối soát Tài Nguyên`,
      progress: { completed: 0 },
      remoteRequest,
      fallbackRequired: true,
    };
  }

  if (ACTIVE_STATUSES.has(status) || !status) {
    return {
      status: "REMOTE_RUNNING",
      message: `Đang theo dõi Bodong bằng job ID ${shortId(id)} · ${status || "processing"}`,
      progress: { completed: 0 },
      remoteRequest,
    };
  }
  return null;
}

export function matchRemoteDirectRows(localJobs, remoteRows) {
  const jobs = Array.isArray(localJobs) ? localJobs : [];
  const rows = Array.isArray(remoteRows) ? remoteRows : [];
  const used = new Set();
  const matches = new Map();

  for (const job of jobs) {
    const id = cleanId(job?.remoteRequest?.id);
    const remote = id ? rows.find((row) => cleanId(row?.id) === id) : null;
    if (!remote) continue;
    matches.set(job.jobId, remote);
    used.add(id);
  }

  const unbound = jobs.filter((job) => !matches.has(job.jobId));
  for (const job of unbound) {
    if (Number(job.sequence?.concurrency) > 1) continue; // Parallel variants require an exact observed request ID.
    const candidates = rows
      .filter((row) => !used.has(cleanId(row?.id)))
      .map((row) => ({ row, ...remoteMatchScore(job, row, unbound.length) }))
      .filter((item) => item.accepted)
      .sort((left, right) => right.score - left.score || left.timeDelta - right.timeDelta);
    const best = candidates[0];
    if (!best) continue;
    matches.set(job.jobId, best.row);
    used.add(cleanId(best.row?.id));
  }
  return matches;
}

export function remoteInputUrls(remote) {
  const values = [remote?.source_image];
  let prompt = remote?.prompt;
  if (typeof prompt === "string") {
    try { prompt = JSON.parse(prompt); } catch { prompt = null; }
  }
  if (prompt && typeof prompt === "object") {
    for (const key of ["input_urls", "image_urls", "image_url", "source_url"]) {
      const value = prompt[key];
      if (Array.isArray(value)) values.push(...value);
      else values.push(value);
    }
  }
  return cleanUrls(values).map(canonicalUrl);
}

function remoteMatchScore(job, remote, unboundCount) {
  const localUrls = (job?.rows ?? []).flatMap((row) => [row?.retryImageUrl, row?.originalImageUrl, row?.imageUrl])
    .filter(Boolean).map(canonicalUrl);
  const remoteUrls = remoteInputUrls(remote);
  const exactInput = localUrls.some((url) => remoteUrls.includes(url));
  const submittedAt = Date.parse(job?.activeSubmission?.submittedAt || lastSubmittedAt(job) || job?.updatedAt || "");
  const createdAt = Date.parse(remote?.created_at || "");
  const timeDelta = Number.isFinite(submittedAt) && Number.isFinite(createdAt)
    ? Math.abs(createdAt - submittedAt)
    : Number.POSITIVE_INFINITY;
  const modeMatch = remoteModeMatches(job, remote);
  const score = (exactInput ? 100 : 0) + (modeMatch ? 20 : 0)
    + (timeDelta <= 30_000 ? 35 : timeDelta <= 120_000 ? 15 : 0);
  return {
    score,
    timeDelta,
    accepted: exactInput && timeDelta <= 15 * 60_000
      || (unboundCount === 1 && modeMatch && timeDelta <= 30_000),
  };
}

function remoteModeMatches(job, remote) {
  let prompt = remote?.prompt;
  if (typeof prompt === "string") {
    try { prompt = JSON.parse(prompt); } catch { prompt = {}; }
  }
  const observed = `${remote?.title ?? ""} ${prompt?.mode ?? ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const expected = `${job?.mode ?? ""} ${job?.modeProfile?.label ?? ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  if (!observed.trim() || !expected.trim()) return false;
  if (expected.includes("style")) return observed.includes("style");
  if (expected.includes("auto")) return observed.includes("auto");
  if (expected.includes("bootleg")) return observed.includes("bootleg");
  if (expected.includes("custom")) return observed.includes("custom");
  if (expected.includes("sll")) return observed.includes("sll");
  if (expected.includes("redesign")) return observed.includes("redesign");
  if (expected.includes("cloner")) return observed.includes("cloner");
  return false;
}

function remoteError(remote) {
  let prompt = remote?.prompt;
  if (typeof prompt === "string") {
    try { prompt = JSON.parse(prompt); } catch { prompt = null; }
  }
  return cleanText(remote?.error || remote?.last_error || prompt?.error, 1000) || null;
}

function lastSubmittedAt(job) {
  return [...(job?.history ?? [])].reverse().find((entry) => entry?.status === "SUBMITTED")?.at || null;
}

function canonicalUrl(value) {
  try {
    const url = new URL(String(value ?? "").replace(/\\([_*])/g, "$1"));
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:width|height|quality|resize)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.href.replace(/\?$/, "");
  } catch { return String(value ?? "").trim(); }
}

function cleanUrls(value) {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.map((item) => String(item ?? "").trim()).filter((item) => /^https?:\/\//i.test(item)))];
}

function cleanId(value) {
  const id = String(value ?? "").trim();
  return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

function cleanIso(value) {
  const timestamp = Date.parse(String(value ?? ""));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function cleanText(value, maximum) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maximum);
}

function shortId(value) { return String(value ?? "").slice(0, 8); }
