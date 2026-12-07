export function buildPromptlessCandidateRows(candidates, mode) {
  if (!["redesign_auto", "redesign_style"].includes(mode)) throw new Error("Promptless candidate mode is not supported");
  const label = mode === "redesign_style" ? "Redesign Style" : "Redesign Auto";
  const rows = [];
  const seen = new Set();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const candidateId = String(candidate?.candidateId ?? "").trim();
    const imageUrl = originalAmazonImageUrl(candidate?.source?.originalImageUrl ?? candidate?.source?.imageUrl);
    if (!candidateId || seen.has(candidateId) || !/^https?:\/\//i.test(imageUrl)) continue;
    seen.add(candidateId);
    rows.push({
      rowId: `promptless:${mode}:${candidateId}`,
      candidateId,
      directionId: null,
      routeType: "PROMPTLESS_CANDIDATE",
      title: candidate?.source?.title ?? "Candidate không prompt",
      name: `${label} · ${candidate?.source?.title ?? candidateId}`,
      imageUrl,
      productUrl: candidate?.source?.productUrl ?? candidate?.source?.sourceUrl ?? null,
      productId: candidate?.source?.productId ?? null,
      changeInstruction: "",
      expectedQuote: null,
      semanticCore: null,
      semanticLocks: [],
      batchKey: `promptless:${mode}`,
      promptless: true,
    });
  }
  return rows;
}

export function buildCandidateVariantRows(candidate, config = {}) {
  const mode = config.mode;
  if (!['redesign_auto', 'redesign_style'].includes(mode)) throw new Error('Variant mode is not supported');
  const [base] = buildPromptlessCandidateRows([candidate], mode);
  if (!base) throw new Error('Candidate chưa có link ảnh hợp lệ');
  const rows = [];
  if (mode === 'redesign_auto') {
    if (config.minSimilarity != null || config.maxSimilarity != null) throw new Error('Auto không còn hỗ trợ %. Hãy chọn số bản Auto mỗi mẫu.');
    const copies = Number(config.copies ?? 3);
    if (!Number.isInteger(copies) || copies < 1 || copies > 100) throw new Error('Số bản Auto phải là số nguyên từ 1 đến 100');
    for (let index = 1; index <= copies; index++) rows.push(variantRow(base, mode, String(index), `copy-${index}`, {}));
  } else {
    const styles = [...new Set((Array.isArray(config.styles) ? config.styles : [])
      .map((value) => String(value ?? '').trim()).filter(Boolean))];
    if (!styles.length) throw new Error('Hãy chọn ít nhất một phong cách');
    for (const style of styles) {
      rows.push(variantRow(base, mode, style, `style-${slug(style)}`, { studioType: 'Phong cách', studioValue: style }));
    }
  }
  return rows;
}

export function mergeCandidateVariantQueue(queue, candidates, mode, rows) {
  if (!["redesign_auto", "redesign_style"].includes(mode)) throw new Error("Variant mode is not supported");
  const candidateIds = new Set((Array.isArray(candidates) ? candidates : [])
    .map((candidate) => String(candidate?.candidateId ?? "").trim()).filter(Boolean));
  const kept = (Array.isArray(queue) ? queue : []).filter((row) => !(
    candidateIds.has(String(row?.candidateId ?? ""))
    && (row?.variantSeriesMode === mode || (row?.promptless && !row?.variantSeriesMode))
  ));
  const merged = [];
  const seen = new Set();
  for (const row of [...kept, ...(Array.isArray(rows) ? rows : [])]) {
    const rowId = String(row?.rowId ?? "").trim();
    if (!rowId || seen.has(rowId)) continue;
    seen.add(rowId);
    merged.push(row);
  }
  return merged;
}

export function convertLegacyAutoQueue(queue) {
  return (Array.isArray(queue) ? queue : []).map((row, index) => {
    if (row.bodongOptions?.similarity == null) return row;
    const {similarity, ...bodongOptions} = row.bodongOptions;
    return {...row, bodongOptions, legacyAutoSimilarity: similarity,
      variantValue: String(index + 1), variantLabel: `Bản Auto ${index + 1}`,
      name: `Auto · bản ${index + 1} · ${row.title || row.candidateId || ''}`};
  });
}

function variantRow(base, mode, label, key, bodongOptions) {
  return {
    ...base,
    rowId: `variant:${mode}:${base.candidateId}:${key}`,
    routeType: 'PROMPTLESS_VARIANT_SERIES',
    name: `${mode === 'redesign_auto' ? 'Auto' : 'Style'} · ${label} · ${base.title}`,
    batchKey: `variant:${mode}:${base.candidateId}`,
    variantSeriesMode: mode,
    variantValue: label,
    variantLabel: mode === 'redesign_auto' ? `Bản Auto ${label}` : `Phong cách · ${label}`,
    bodongOptions,
  };
}

function slug(value) {
  return String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'style';
}

export function pruneCandidateWorkspace({ result, collectedItems = [], queue = [] } = {}, candidateIds = []) {
  const removedIds = new Set((Array.isArray(candidateIds) ? candidateIds : []).map(String).filter(Boolean));
  const existingCandidates = Array.isArray(result?.candidates) ? result.candidates : [];
  const removedCandidates = existingCandidates.filter((candidate) => removedIds.has(candidate.candidateId));
  const keptCandidates = existingCandidates.filter((candidate) => !removedIds.has(candidate.candidateId));
  const removedProductIds = new Set(removedCandidates.map((candidate) => candidate?.source?.productId).filter(Boolean));
  const removedUrls = new Set(removedCandidates.flatMap((candidate) => [
    candidate?.source?.sourceUrl,
    candidate?.source?.productUrl,
    candidate?.source?.imageUrl,
    candidate?.source?.originalImageUrl,
  ]).filter(Boolean));
  const byDecision = {};
  for (const candidate of keptCandidates) {
    const decision = candidate?.redesignability?.decision ?? "NEEDS_ANALYSIS";
    byDecision[decision] = (byDecision[decision] ?? 0) + 1;
  }
  const nextResult = result ? {
    ...result,
    run: { ...(result.run ?? {}), uniqueCandidates: keptCandidates.length },
    candidates: keptCandidates,
    summary: {
      ...(result.summary ?? {}),
      byDecision,
      shortlistIds: keptCandidates.filter((candidate) => ["PRIORITY", "SHORTLIST"].includes(candidate?.redesignability?.decision)).map((candidate) => candidate.candidateId),
    },
  } : result;
  return {
    result: nextResult,
    collectedItems: (Array.isArray(collectedItems) ? collectedItems : []).filter((item) =>
      !(item?.productId && removedProductIds.has(item.productId))
      && ![item?.productUrl, item?.sourceUrl, item?.imageUrl, item?.originalImageUrl].some((url) => url && removedUrls.has(url))),
    queue: (Array.isArray(queue) ? queue : []).filter((row) => !removedIds.has(row?.candidateId)),
    removedCandidates,
    removedUrls,
  };
}

export function reconcileQueueWithBodongJobs(queue, jobs = []) {
  const jobByRowId = new Map();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    for (const row of Array.isArray(job?.rows) ? job.rows : []) {
      const rowId = queueRowId(row);
      if (rowId) jobByRowId.set(rowId, job);
    }
  }

  const remaining = [];
  const completed = [];
  const failed = [];
  const pending = [];
  const uncertain = [];
  for (const row of Array.isArray(queue) ? queue : []) {
    const job = jobByRowId.get(queueRowId(row));
    if (!job) {
      remaining.push(row);
      uncertain.push(row);
      continue;
    }
    const hasCapturedOutput = (Array.isArray(job.attempts) ? job.attempts : [])
      .some((attempt) => Boolean(attempt?.imageUrl || attempt?.outputUrl));
    if (hasCapturedOutput) {
      completed.push(row);
      continue;
    }
    remaining.push(row);
    if (["FAILED", "CANCELLED"].includes(job.status)) failed.push(row);
    else if (["QUEUED", "PENDING"].includes(job.status)) pending.push(row);
    else uncertain.push(row);
  }
  return { queue: remaining, completed, failed, pending, uncertain };
}

function queueRowId(row) {
  if (row?.rowId) return row.rowId;
  if (row?.candidateId && row?.directionId) return `${row.candidateId}:${row.directionId}`;
  return null;
}

function originalAmazonImageUrl(value) {
  let url = String(value ?? "").trim().replace(/\\([_*])/g, "$1");
  if (!/(?:amazon\.[^/]+|media-amazon\.com)\/images\/I\//i.test(url)) return url;
  if (/CLa%7C/i.test(url)) {
    url = url.replace(/\.\*CLa/i, "._CLa");
    url = url.replace(/(?:\*)?\._AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, "._AC_SX1000_.$1");
    url = url.replace(/_AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, "_AC_SX1000_.$1");
    url = url.replace(/\*\.(jpe?g|png|webp)(?:\?.*)?$/i, "._AC_SX1000_.$1");
    return url;
  }
  return url.replace(/\._[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, ".$1");
}
