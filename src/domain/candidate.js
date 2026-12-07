import { createHash, randomUUID } from "node:crypto";
import { originalAmazonImageUrl } from "../media/amazon-image.js";

export const INPUT_TYPES = Object.freeze([
  "keyword",
  "search_result_url",
  "product_url",
  "image_url",
  "upload",
]);

export const DECISIONS = Object.freeze({
  REJECT: "REJECT",
  NEEDS_ANALYSIS: "NEEDS_ANALYSIS",
  REVIEW: "REVIEW",
  SHORTLIST: "SHORTLIST",
  PRIORITY: "PRIORITY",
});

export function clamp01(value, fallback = 0.5) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

export function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ");
}

export function stableHash(value) {
  return createHash("sha256").update(normalizeText(value).toLowerCase()).digest("hex").slice(0, 20);
}

export function createSourceCandidate({ inputType, source, context = {}, metadata = {} }) {
  if (!INPUT_TYPES.includes(inputType)) throw new Error(`Unsupported input type: ${inputType}`);

  const sourceUrl = source.sourceUrl ?? source.productUrl ?? source.imageUrl ?? null;
  const identity = source.productId ?? source.imageHash ?? source.imageUrl ?? sourceUrl ?? source.filePath ?? randomUUID();

  const originalImageUrl = source.originalImageUrl ?? originalAmazonImageUrl(source.imageUrl);
  return {
    candidateId: `cand_${stableHash(identity)}`,
    inputType,
    source: {
      sourceUrl,
      productUrl: source.productUrl ?? null,
      imageUrl: source.imageUrl ?? null,
      originalImageUrl: originalImageUrl || null,
      filePath: source.filePath ?? null,
      productId: source.productId ?? null,
      imageHash: source.imageHash ?? null,
      title: normalizeText(source.title) || null,
    },
    context: {
      marketplace: context.marketplace ?? null,
      query: normalizeText(context.query) || null,
      locale: context.locale ?? "en-US",
    },
    metadata,
  };
}

export function emptyAnalysis() {
  return {
    quote: null,
    quoteConfidence: 0,
    niches: [],
    audience: [],
    occasion: null,
    designDna: {
      composition: null,
      mainArtwork: null,
      typography: [],
      objects: [],
      supportingElements: [],
      palette: [],
      style: null,
      complexity: "unknown",
    },
    componentAssessment: {
      quoteStrength: 0.5,
      layoutStrength: 0.5,
      styleStrength: 0.5,
      mainArtworkStrength: 0.5,
      elementStrength: 0.5,
      strongestParts: [],
      weakParts: [],
      scaleOpportunities: [],
    },
    ideaSeed: {
      archetype: "OTHER",
      semanticCore: null,
      jokeMechanism: null,
      essentialRelationships: [],
      semanticLocks: [],
      safeMutationAxes: [],
      unsafeMutationAxes: [],
      visualDependency: "medium",
      styleDependency: "medium",
      recommendedMutationDepth: "MODERATE",
    },
    quality: {
      readability: 0.5,
      compositionClarity: 0.5,
      extractability: 0.5,
      semanticCoherence: 0.5,
      extensibility: 0.5,
      originalityHeadroom: 0.5,
      redesignHdFit: 0.5,
      imageQuality: 0.5,
      artworkVisibility: 0.5,
      occlusion: 0,
    },
    marketSignals: {
      queryRelevance: 0.5,
      clusterFrequency: 0,
      visualUniqueness: 0.5,
    },
    riskFlags: {
      trademarkTerms: [],
      trademarkSeverity: "none",
      logoDetected: false,
      copyrightCharacter: false,
      celebrityDetected: false,
    },
    evidence: [],
  };
}

export function mergeAnalysis(base, patch = {}) {
  return {
    ...base,
    ...patch,
    niches: Array.isArray(patch.niches) ? patch.niches : base.niches,
    audience: Array.isArray(patch.audience) ? patch.audience : base.audience,
    designDna: { ...base.designDna, ...(patch.designDna ?? {}) },
    componentAssessment: { ...base.componentAssessment, ...(patch.componentAssessment ?? {}) },
    ideaSeed: { ...base.ideaSeed, ...(patch.ideaSeed ?? {}) },
    quality: { ...base.quality, ...(patch.quality ?? {}) },
    marketSignals: { ...base.marketSignals, ...(patch.marketSignals ?? {}) },
    riskFlags: { ...base.riskFlags, ...(patch.riskFlags ?? {}) },
    evidence: Array.isArray(patch.evidence) ? patch.evidence : base.evidence,
  };
}
