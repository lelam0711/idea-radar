import { createSourceCandidate, INPUT_TYPES } from "../domain/candidate.js";

function requireValue(input) {
  if (!input?.value || typeof input.value !== "string") {
    throw new Error("input.value must be a non-empty string");
  }
}

function sourcesFromItems(input, context) {
  if (!Array.isArray(input.items) || input.items.length === 0) return [];
  return input.items.map((item) => createSourceCandidate({
    inputType: input.type,
    source: item,
    context,
    metadata: {
      analysis: item.analysis ?? null,
      rank: item.rank ?? null,
      brand: item.brand ?? null,
      query: item.query ?? context.query ?? null,
      page: item.page ?? null,
      isMerch: item.isMerch ?? null,
      price: item.price ?? null,
      reviewCount: item.reviewCount ?? null,
      sales30d: item.sales30d ?? null,
      rating: item.rating ?? null,
      directCompetitorCount: item.directCompetitorCount ?? null,
      directCompetitorCountRelation: item.directCompetitorCountRelation ?? "eq",
      shopName: item.shopName ?? null,
      shopUrl: item.shopUrl ?? null,
      views24h: item.views24h ?? null,
      carts: item.carts ?? null,
      sales24h: item.sales24h ?? null,
      saleOff: item.saleOff ?? null,
      interestSignals: Array.isArray(item.interestSignals) ? item.interestSignals : [],
      filterProfile: item.filterProfile ?? null,
      passesFilter: item.passesFilter ?? null,
      filterFailures: item.filterFailures ?? [],
      relatedSourceProductIds: item.relatedSourceProductIds ?? [],
      relatedPosition: item.relatedPosition ?? null,
      relatedSponsored: item.relatedSponsored ?? false,
    },
  }));
}

export class InputRouter {
  constructor({ searchProvider = null, pageExtractor = null } = {}) {
    this.searchProvider = searchProvider;
    this.pageExtractor = pageExtractor;
  }

  async route(input, context = {}) {
    if (!INPUT_TYPES.includes(input?.type)) throw new Error(`Unsupported input type: ${input?.type}`);
    requireValue(input);

    if (input.type === "keyword") return this.#keyword(input, context);
    if (input.type === "search_result_url") return this.#searchResult(input, context);
    if (input.type === "product_url") {
      return [createSourceCandidate({
        inputType: input.type,
        source: { productUrl: input.value, sourceUrl: input.value, ...(input.source ?? {}) },
        context,
        metadata: { analysis: input.analysis ?? null },
      })];
    }
    if (input.type === "image_url") {
      return [createSourceCandidate({
        inputType: input.type,
        source: { imageUrl: input.value, sourceUrl: input.value, ...(input.source ?? {}) },
        context,
        metadata: { analysis: input.analysis ?? null },
      })];
    }
    return [createSourceCandidate({
      inputType: input.type,
      source: { filePath: input.value, ...(input.source ?? {}) },
      context,
      metadata: { analysis: input.analysis ?? null },
    })];
  }

  async #keyword(input, context) {
    const inline = sourcesFromItems(input, { ...context, query: input.value });
    if (inline.length) return inline;
    if (!this.searchProvider) throw new Error("Keyword discovery requires input.items or a searchProvider");
    const items = await this.searchProvider.search(input.value, context);
    return sourcesFromItems({ ...input, items }, { ...context, query: input.value });
  }

  async #searchResult(input, context) {
    const inline = sourcesFromItems(input, context);
    if (inline.length) return inline;
    if (!this.pageExtractor) throw new Error("Search-result discovery requires input.items or a pageExtractor");
    const items = await this.pageExtractor.extract(input.value, context);
    return sourcesFromItems({ ...input, items }, context);
  }
}
