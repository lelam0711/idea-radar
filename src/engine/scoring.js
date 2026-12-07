import { clamp01, DECISIONS } from "../domain/candidate.js";

export const SCORE_WEIGHTS = Object.freeze({
  readability: 15,
  compositionClarity: 15,
  extractability: 10,
  semanticCoherence: 15,
  extensibility: 20,
  originalityHeadroom: 15,
  redesignHdFit: 10,
});

const LABELS = Object.freeze({
  readability: "quote và typography dễ đọc",
  compositionClarity: "bố cục rõ ràng",
  extractability: "dễ tách artwork khỏi mockup",
  semanticCoherence: "quote và hình ảnh có logic",
  extensibility: "có nhiều hướng tạo biến thể",
  originalityHeadroom: "có khoảng trống để tạo khác biệt",
  redesignHdFit: "phù hợp năng lực Redesign HD",
});

export function scoreCandidate(analysis, hardFilter) {
  if (!hardFilter.passed) {
    return { score: 0, decision: DECISIONS.REJECT, reasons: hardFilter.reasons, breakdown: {} };
  }

  const breakdown = {};
  let score = 0;
  for (const [metric, weight] of Object.entries(SCORE_WEIGHTS)) {
    const value = clamp01(analysis.quality[metric]);
    const points = Number((value * weight).toFixed(2));
    breakdown[metric] = { value, weight, points };
    score += points;
  }
  score = Math.round(score);

  const hasUnderstanding = Boolean(
    (analysis.quote && analysis.quoteConfidence >= 0.55) ||
    analysis.niches.length ||
    analysis.designDna.objects.length,
  );
  if (!hasUnderstanding) {
    return { score, decision: DECISIONS.NEEDS_ANALYSIS, reasons: ["INSUFFICIENT_DESIGN_UNDERSTANDING"], breakdown };
  }

  const decision = score >= 80 ? DECISIONS.PRIORITY
    : score >= 65 ? DECISIONS.SHORTLIST
      : score >= 50 ? DECISIONS.REVIEW
        : DECISIONS.REJECT;

  const rankedMetrics = Object.entries(breakdown).sort((a, b) => b[1].value - a[1].value);
  const strengths = rankedMetrics.filter(([, item]) => item.value >= 0.7).slice(0, 3).map(([key]) => LABELS[key]);
  const weaknesses = rankedMetrics.filter(([, item]) => item.value < 0.5).slice(-3).map(([key]) => `cần cải thiện: ${LABELS[key]}`);
  return { score, decision, reasons: [...strengths, ...weaknesses], breakdown };
}
