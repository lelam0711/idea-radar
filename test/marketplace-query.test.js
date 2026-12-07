import test from "node:test";
import assert from "node:assert/strict";
import { buildMarketplaceQuery, isStandardTShirtTitle } from "../src/marketplace/query-builder.js";
import { portablePotentialProfiles } from "../src/marketplace/candidate-filter-profiles.js";
import { readFileSync } from "node:fs";

test("uses Amazon's six sort orders in core, facet and fallback URLs", () => {
  const sorts = {
    featured: "relevanceblender", price_low: "price-asc-rank", price_high: "price-desc-rank",
    reviews: "review-rank", newest: "date-desc-rank", best_sellers: "exact-aware-popularity-rank",
  };
  for (const [sort, amazonValue] of Object.entries(sorts)) {
    const plan = buildMarketplaceQuery({ keyword: "funny cat", sort, style: "retro" });
    assert.equal(plan.sort, sort);
    for (const item of plan.variations) assert.equal(new URL(item.url).searchParams.get("s"), amazonValue);
    assert.equal(new URL(plan.connectorProfile.fallbackUrl).searchParams.get("s"), amazonValue);
  }
  for (const sort of [undefined, "relevance", "unknown"]) {
    const plan = buildMarketplaceQuery({ keyword: "funny cat", sort });
    assert.equal(plan.sort, "featured");
    assert.equal(new URL(plan.variations[0].url).searchParams.get("s"), "relevanceblender");
  }
});

test("Merch Spy presents the six Amazon sort labels with Featured selected", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const select = html.match(/<select id="sort">(.*?)<\/select>/s)[1];
  assert.deepEqual([...select.matchAll(/<option[^>]*>(.*?)<\/option>/g)].map((match) => match[1]), [
    "Featured", "Price: Low to High", "Price: High to Low", "Avg. Customer Review", "Newest Arrivals", "Best Sellers",
  ]);
  assert.match(select, /value="featured" selected/);
});

test("builds an Amazon reference query with positive and negative terms", () => {
  const plan = buildMarketplaceQuery({
    marketplace: "amazon-us",
    keyword: "funny teacher shirt",
    productType: "t-shirt",
    includeTerms: "retro, western",
    excludeTerms: "kids, hoodie",
    style: "groovy 70s",
    sort: "newest",
    pages: 4,
    limit: 75,
  });

  assert.equal(plan.pages, 4);
  assert.equal(plan.targetCandidates, 75);
  assert.match(plan.queryText, /retro western -kids -hoodie/);
  assert.equal(plan.variations.length, 2);
  const url = new URL(plan.variations[0].url);
  assert.equal(url.hostname, "www.amazon.com");
  assert.equal(url.searchParams.get("s"), "date-desc-rank");
  assert.equal(url.searchParams.get("i"), "fashion-novelty");
  assert.equal(url.searchParams.get("bbn"), "12035955011");
  assert.equal(url.searchParams.get("rh"), "p_6:ATVPDKIKX0DER");
  assert.equal(url.searchParams.get("hidden-keywords"), plan.queryText);
  assert.equal(url.searchParams.has("k"), false);
  assert.equal(plan.connectorProfile.referenceZip, "10001");
  assert.equal(plan.connectorProfile.candidateFilterProfile.id, "balanced");
});

test("selects a candidate filter profile for the collector", () => {
  const plan = buildMarketplaceQuery({ marketplace: "amazon-us", keyword: "silly goose", filterProfile: "focused" });
  assert.equal(plan.connectorProfile.candidateFilterProfile.id, "focused");
  assert.equal(plan.connectorProfile.candidateFilterProfile.minCoverage, 0.67);
});

test("preserves the portable Potential B and C marketplace rules", () => {
  const profileB = buildMarketplaceQuery({ marketplace: "amazon-us", keyword: "silly goose", filterProfile: "potential_standard" }).connectorProfile.candidateFilterProfile;
  const profileC = buildMarketplaceQuery({ marketplace: "amazon-us", keyword: "silly goose", filterProfile: "potential_strict" }).connectorProfile.candidateFilterProfile;
  assert.deepEqual({
    id: profileB.id, is_merch_required: profileB.is_merch_required, price_min_exclusive: profileB.price_min_exclusive,
    review_count_max_exclusive: profileB.review_count_max_exclusive, sales_30d_required: profileB.sales_30d_required,
    sales_30d_min: profileB.sales_30d_min, direct_competitor_count_max_inclusive: profileB.direct_competitor_count_max_inclusive,
    rating_min: profileB.rating_min,
  }, {
    id: "potential_standard", is_merch_required: true, price_min_exclusive: 15,
    review_count_max_exclusive: null, sales_30d_required: true, sales_30d_min: 50,
    direct_competitor_count_max_inclusive: 1000, rating_min: null,
  });
  assert.equal(profileC.sales_30d_min, 50);
  assert.equal(profileC.rating_min, null);
  assert.equal(profileC.review_count_max_exclusive, null);
  assert.equal(profileC.direct_competitor_count_max_inclusive, null);
  assert.equal(profileC.direct_competitor_count_min_inclusive, 1000);
  assert.deepEqual(Object.keys(portablePotentialProfiles()), ["profile_b", "profile_c"]);
  assert.deepEqual(Object.keys(portablePotentialProfiles().profile_b), [
    "id", "is_merch_required", "price_min_exclusive", "review_count_max_exclusive",
    "sales_30d_required", "sales_30d_min", "direct_competitor_count_max_inclusive", "direct_competitor_count_min_inclusive", "rating_min",
  ]);
});

test("50+ requires price above 15 and at least 50 monthly sales without B/C restrictions", () => {
  const profile = buildMarketplaceQuery({ marketplace: "amazon-us", keyword: "funny cat", filterProfile: "potential_50_plus" }).connectorProfile.candidateFilterProfile;
  assert.equal(profile.id, "potential_50_plus");
  assert.equal(profile.label, "50+");
  assert.equal(profile.is_merch_required, true);
  assert.equal(profile.price_min_exclusive, 15);
  assert.equal(profile.sales_30d_required, true);
  assert.equal(profile.sales_30d_min, 50);
  assert.equal(profile.review_count_max_exclusive, null);
  assert.equal(profile.direct_competitor_count_max_inclusive, null);
  assert.equal(profile.rating_min, null);
});

test("recognizes the Standard T-Shirt title profile", () => {
  assert.equal(isStandardTShirtTitle("Funny Teacher Apple Retro T-Shirt"), true);
  assert.equal(isStandardTShirtTitle("Funny Teacher Long Sleeve T-Shirt"), false);
  assert.equal(isStandardTShirtTitle("Funny Teacher V-Neck T-Shirt"), false);
  assert.equal(isStandardTShirtTitle("Funny Teacher Pullover Hoodie"), false);
});

test("rejects unsupported marketplaces", () => {
  assert.throws(() => buildMarketplaceQuery({ marketplace: "unknown", keyword: "cats" }), /Unsupported marketplace/);
});
