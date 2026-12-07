import { InputRouter } from "../adapters/input-router.js";
import { emptyAnalysis, mergeAnalysis } from "../domain/candidate.js";
import { InlineAnalysisProvider } from "../providers/analysis-provider.js";
import { deduplicate } from "./deduplicate.js";
import { applyHardFilters } from "./hard-filter.js";
import { scoreCandidate } from "./scoring.js";

export class CandidateEngine {
  constructor({ inputRouter = new InputRouter(), analysisProvider = new InlineAnalysisProvider() } = {}) {
    this.inputRouter = inputRouter;
    this.analysisProvider = analysisProvider;
  }

  async discover(request) {
    const startedAt = new Date().toISOString();
    const routed = await this.inputRouter.route(request.input, request.context ?? {});
    const unique = deduplicate(routed);
    const candidates = [];

    for (const sourceCandidate of unique) {
      const analysis = mergeAnalysis(emptyAnalysis(), await this.analysisProvider.analyze(sourceCandidate));
      const hardFilter = applyHardFilters(analysis);
      const redesignability = scoreCandidate(analysis, hardFilter);
      candidates.push({ ...sourceCandidate, analysis, hardFilter, redesignability });
    }

    candidates.sort((a, b) => b.redesignability.score - a.redesignability.score);
    return {
      run: {
        startedAt,
        completedAt: new Date().toISOString(),
        inputType: request.input.type,
        totalDiscovered: routed.length,
        uniqueCandidates: unique.length,
      },
      summary: summarize(candidates),
      candidates,
    };
  }
}

function summarize(candidates) {
  const byDecision = {};
  for (const candidate of candidates) {
    const decision = candidate.redesignability.decision;
    byDecision[decision] = (byDecision[decision] ?? 0) + 1;
  }
  return {
    byDecision,
    shortlistIds: candidates
      .filter((item) => ["PRIORITY", "SHORTLIST"].includes(item.redesignability.decision))
      .map((item) => item.candidateId),
  };
}
