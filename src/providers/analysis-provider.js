import { emptyAnalysis, mergeAnalysis } from "../domain/candidate.js";

export class InlineAnalysisProvider {
  async analyze(sourceCandidate) {
    return mergeAnalysis(emptyAnalysis(), sourceCandidate.metadata.analysis ?? {});
  }
}

export class CompositeAnalysisProvider {
  constructor(providers = []) {
    this.providers = providers;
  }

  async analyze(sourceCandidate) {
    let analysis = emptyAnalysis();
    for (const provider of this.providers) {
      analysis = mergeAnalysis(analysis, await provider.analyze(sourceCandidate, analysis));
    }
    return analysis;
  }
}
