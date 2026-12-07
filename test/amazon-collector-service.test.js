import test from "node:test";
import assert from "node:assert/strict";
import { AmazonCollectorService, parseAmazonSearchResultUrl, scoreReference } from "../src/marketplace/amazon-collector-service.js";
import { relatedRiskReason } from "../src/marketplace/amazon-related-policy.js";

test("related mode derives source count from initial setting and permits only scoped related Sponsored", async () => {
  let config;
  const item = { productId: "B000000001", title: "Funny Christmas Cat T-Shirt", isMerch: true, productUrl: "https://www.amazon.com/dp/B000000001", imageUrl: "https://example.com/cat.png", relatedSourceProductIds: ["B000000099"], relatedPosition: 1 };
  const service = new AmazonCollectorService({ runWorker: async value => {
    config = value;
    return { status: "OK", items: [item, item, { ...item, productId: "B000000002", title: "Disney Christmas T-Shirt" }, { ...item, productId: "B000000003", sponsored: true, relatedPosition: null },
      { ...item, productId: "B000000004", productUrl: "https://www.amazon.com/dp/B000000004", imageUrl: "https://example.com/other.png", sponsored: true, relatedPosition: 2 }] };
  } });
  const result = await service.collect({ keyword: "funny christmas", collectionMode: "related_products", limit: 75, sourceListingLimit: 10 });
  assert.equal(config.sourceListingLimit, 75);
  assert.equal(config.limit, 600);
  assert.equal(result.plan.targetSourceListings, 75);
  assert.equal(config.relatedPerListing, 8);
  assert.equal(config.collectionMode, "related_products");
  assert.ok(config.relatedRiskTerms.includes("disney"));
  assert.equal(result.collection.total, 2);
  assert.equal(result.candidateResult.candidates.length, 2);
  assert.deepEqual(result.candidateResult.candidates[0].metadata.relatedSourceProductIds, ["B000000099"]);
  assert.equal(relatedRiskReason({ title: "Tourmaline Santa T-Shirt" }), null);
});

test("related safety net rejects non-Merch, wrong products and observed licensed brands", async () => {
  const base = { productUrl: "https://www.amazon.com/dp/B000000001", imageUrl: "https://example.com/tee.png", isMerch: true,
    title: "Smashing Through The Snow Baseball T-Shirt", relatedSourceProductIds: ["B0CM9VN2RK"], relatedPosition: 1 };
  const service = new AmazonCollectorService({ runWorker: async () => ({ status: "OK", items: [
    { ...base, productId: "B000000001" },
    { ...base, productId: "B000000002", title: "My Little Pony Christmas T-Shirt", brand: "My Little Pony" },
    { ...base, productId: "B000000003", title: "Toyota Engineered to Win T-Shirt", brand: "Toyota" },
    { ...base, productId: "B000000004", isMerch: false },
    { ...base, productId: "B000000005", title: "Baseball Christmas Ornament" },
    { ...base, productId: "B000000006", title: "Baseball Pullover Hoodie" },
    { ...base, productId: "B000000007", relatedSourceProductIds: [] },
  ] }) });
  const result = await service.collect({ keyword: "through the snow", collectionMode: "related_products", limit: 1 });
  assert.deepEqual(result.collection.items.map(item => item.productId), ["B000000001"]);
  assert.equal(result.collection.relatedCleanup.cleanupRejected, 6);
  assert.equal(result.candidateResult.run.collectionAudit.total, 1);
  assert.equal(relatedRiskReason({ title: "Little Pony Christmas T-Shirt" }), "brand/copyright: little pony");
});

test("turns automatically collected Amazon refs into candidates", async () => {
  const service = new AmazonCollectorService({
    runWorker: async (config) => ({
      status: "OK",
      blocked: false,
      queries: config.queries,
      total: 1,
      items: [{
        productId: "B0DEMO1234",
        productUrl: "https://www.amazon.com/dp/B0DEMO1234",
        imageUrl: "https://m.media-amazon.com/images/I/design._AC_UL320_.jpg",
        title: "Funny Teacher Apple Retro T-Shirt",
        brand: "Teacher Apple Apparel",
        rank: 1,
        query: config.queries[0],
        page: 1,
      }],
    }),
  });

  const result = await service.collect({ keyword: "funny teacher shirt", pages: 2 });
  assert.equal(result.collection.total, 1);
  assert.equal(result.candidateResult.run.uniqueCandidates, 1);
  assert.equal(result.candidateResult.candidates[0].source.productId, "B0DEMO1234");
  assert.equal(result.collection.items[0].originalImageUrl, "https://m.media-amazon.com/images/I/design.jpg");
  assert.equal(result.candidateResult.candidates[0].source.originalImageUrl, "https://m.media-amazon.com/images/I/design.jpg");
  assert.equal(result.candidateResult.candidates[0].metadata.brand, "Teacher Apple Apparel");
  assert.equal(result.candidateResult.candidates[0].redesignability.decision, "NEEDS_ANALYSIS");
  assert.ok(result.candidateResult.candidates[0].referenceScore.score > 50);
});

test("reference score varies with relevance, rank, and source completeness", () => {
  const strong = scoreReference({ query: "silly goose first birthday shirt", title: "Silly Goose First Birthday T-Shirt", rank: 1, productId: "A", productUrl: "u", imageUrl: "i" });
  const weak = scoreReference({ query: "silly goose first birthday shirt", title: "Goose Party T-Shirt", rank: 30, productId: "B" });
  assert.ok(strong.score > weak.score);
  assert.equal(strong.kind, "MARKETPLACE_REFERENCE");
});

test("passes the selected candidate filter profile to the worker", async () => {
  let workerConfig;
  const service = new AmazonCollectorService({
    runWorker: async (config) => {
      workerConfig = config;
      return { status: "OK", blocked: false, queries: config.queries, total: 0, items: [] };
    },
  });
  await service.collect({ keyword: "silly goose", filterProfile: "exact_phrase" });
  assert.equal(workerConfig.filterProfile.id, "exact_phrase");
  assert.equal(workerConfig.anchorKeyword, "silly goose");
});

test("passes a requested candidate target and supports up to ten pages", async () => {
  let workerConfig;
  const service = new AmazonCollectorService({
    runWorker: async (config) => {
      workerConfig = config;
      return { status: "OK", blocked: false, queries: config.queries, total: 0, items: [] };
    },
  });
  const result = await service.collect({ keyword: "funny meme shirt", pages: 10, limit: 80 });
  assert.equal(workerConfig.pages, 10);
  assert.equal(workerConfig.limit, 80);
  assert.equal(result.plan.pages, 10);
  assert.equal(result.plan.targetCandidates, 80);
});

test("passes the 50+ market rules for keyword and direct search collection", async () => {
  const configs = [];
  const service = new AmazonCollectorService({
    runWorker: async (config) => {
      configs.push(config);
      return { status: "OK", items: [] };
    },
  });
  await service.collect({ keyword: "funny cat", filterProfile: "potential_50_plus" });
  await service.collect({ searchUrl: "https://www.amazon.com/s?k=funny+cat", filterProfile: "potential_50_plus" });
  for (const { filterProfile } of configs) {
    assert.equal(filterProfile.id, "potential_50_plus");
    assert.equal(filterProfile.price_min_exclusive, 15);
    assert.equal(filterProfile.sales_30d_min, 50);
    assert.equal(filterProfile.direct_competitor_count_max_inclusive, null);
  }
});

test("collects directly from a pasted Amazon search result URL", async () => {
  let workerConfig;
  const service = new AmazonCollectorService({
    runWorker: async (config) => {
      workerConfig = config;
      return { status: "OK", blocked: false, locationReady: true, queries: config.queries, total: 0, items: [] };
    },
  });
  const searchUrl = "https://www.amazon.com/s?k=funny+frog+shirt&i=fashion-novelty&s=date-desc-rank";
  const result = await service.collect({ searchUrl, pages: 4, filterProfile: "broad" });
  assert.deepEqual(workerConfig.searchUrls, [searchUrl]);
  assert.deepEqual(workerConfig.queries, ["funny frog shirt"]);
  assert.equal(workerConfig.pages, 4);
  assert.equal(workerConfig.filterProfile.id, "balanced");
  assert.equal(result.candidateResult.run.inputType, "search_result_url");
  assert.equal(result.plan.variations[0].url, searchUrl);
  assert.match(result.plan.strategy, /giữ nguyên sort/i);
});

test("validates and reads the query from an Amazon result URL", () => {
  const parsed = parseAmazonSearchResultUrl("https://www.amazon.com/s?hidden-keywords=cat+meme+shirt&rh=p_6%3AATVPDKIKX0DER");
  assert.equal(parsed.query, "cat meme shirt");
  assert.throws(() => parseAmazonSearchResultUrl("https://example.com/s?k=shirt"), /amazon\.com\/s/);
});

test("forwards every keyword sort and retains source order instead of re-ranking by score or sales", async () => {
  for (const sort of ["featured", "price_low", "price_high", "reviews", "newest", "best_sellers"]) {
    for (const filterProfile of ["balanced", "potential_50_plus"]) {
      let workerConfig;
      const service = new AmazonCollectorService({ runWorker: async (config) => {
        workerConfig = config;
        return { status: "OK", items: [
          { productId: "FIRST", productUrl: "https://www.amazon.com/dp/FIRST", imageUrl: "https://example.com/first.jpg", title: "Cat T-Shirt", rank: 40, query: "funny cat", sales30d: 50 },
          { productId: "SECOND", productUrl: "https://www.amazon.com/dp/SECOND", imageUrl: "https://example.com/second.jpg", title: "Funny Cat T-Shirt", rank: 1, query: "funny cat", sales30d: 1000 },
        ] };
      } });
      const result = await service.collect({ keyword: "funny cat", sort, filterProfile });
      assert.equal(workerConfig.sort, sort);
      assert.deepEqual(result.candidateResult.candidates.map((candidate) => candidate.source.productId), ["FIRST", "SECOND"]);
    }
  }
});
