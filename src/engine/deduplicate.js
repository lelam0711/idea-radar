import { normalizeText, stableHash } from "../domain/candidate.js";

function keyFor(candidate) {
  const source = candidate.source;
  if (source.productId) return `product:${normalizeText(source.productId).toLowerCase()}`;
  if (source.imageHash) return `image:${source.imageHash}`;
  if (source.imageUrl) return `url:${stableHash(source.imageUrl)}`;
  if (source.sourceUrl) return `url:${stableHash(source.sourceUrl)}`;
  if (source.filePath) return `file:${stableHash(source.filePath)}`;
  return candidate.candidateId;
}

export function deduplicate(candidates) {
  const seen = new Map();
  for (const candidate of candidates) {
    const key = keyFor(candidate);
    if (!seen.has(key)) {
      seen.set(key, { ...candidate, duplicateCount: 1 });
      continue;
    }
    const existing = seen.get(key);
    existing.duplicateCount += 1;
    if (!existing.metadata.analysis && candidate.metadata.analysis) existing.metadata.analysis = candidate.metadata.analysis;
  }
  return [...seen.values()];
}
