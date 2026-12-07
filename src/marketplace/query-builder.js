import { resolveCandidateFilterProfile } from "./candidate-filter-profiles.js";
import { resolveProductProfile, matchesProductTitle } from "./product-profiles.js";

const MARKETPLACES = Object.freeze({
  "amazon-us": { label: "Amazon US", origin: "https://www.amazon.com", locale: "en-US" },
  "amazon-uk": { label: "Amazon UK", origin: "https://www.amazon.co.uk", locale: "en-GB" },
  "amazon-de": { label: "Amazon DE", origin: "https://www.amazon.de", locale: "de-DE" },
});

const SORTS = Object.freeze({
  featured: "relevanceblender",
  price_low: "price-asc-rank",
  price_high: "price-desc-rank",
  reviews: "review-rank",
  newest: "date-desc-rank",
  best_sellers: "exact-aware-popularity-rank",
});

export function normalizeAmazonSort(value) {
  return Object.hasOwn(SORTS, value) ? value : "featured";
}

const AMAZON_MERCH_US_FILTERS = Object.freeze({
  index: "fashion-novelty",
  browseNode: "12035955011",
  amazonSeller: "p_6:ATVPDKIKX0DER",
  referenceZip: "10001",
  productProfile: "standard-t-shirt",
});

function clean(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function terms(value) {
  if (Array.isArray(value)) return value.map(clean).filter(Boolean);
  return clean(value).split(",").map(clean).filter(Boolean);
}

export function buildMarketplaceQuery(payload = {}) {
  const marketplaceId = payload.marketplace ?? "amazon-us";
  const marketplace = MARKETPLACES[marketplaceId];
  if (!marketplace) throw new Error(`Unsupported marketplace: ${marketplaceId}`);

  const keyword = clean(payload.keyword);
  if (!keyword) throw new Error("keyword is required");
  const candidateFilterProfile = resolveCandidateFilterProfile(payload.filterProfile);
  const sort = normalizeAmazonSort(payload.sort);
  const productProfile = resolveProductProfile(payload.productType);

  const isAmazonMerchUs = marketplaceId === "amazon-us";
  const productTerm = isAmazonMerchUs ? "" : clean(payload.productType);
  const positive = [keyword, productTerm, ...terms(payload.includeTerms)].filter(Boolean);
  const negative = terms(payload.excludeTerms).map((term) => `-${term.includes(" ") ? `\"${term}\"` : term}`);
  let queryText = [...positive, ...negative].join(" ");
  if (isAmazonMerchUs && !new RegExp(productProfile.queryPattern, "i").test(positive.join(" "))) queryText += ` ${productProfile.searchTerm}`;
  const url = isAmazonMerchUs
    ? buildAmazonMerchUsSearchUrl(queryText, true, productProfile.id)
    : new URL("/s", marketplace.origin);
  if (!isAmazonMerchUs) {
    url.searchParams.set("k", queryText);
    url.searchParams.set("i", "fashion-novelty");
  }
  url.searchParams.set("s", SORTS[sort]);
  const fallbackUrl = buildAmazonMerchUsSearchUrl(queryText, false, productProfile.id);
  fallbackUrl.searchParams.set("s", SORTS[sort]);

  const facets = [
    ["Audience", payload.audience],
    ["Style", payload.style],
    ["Occasion", payload.occasion],
  ].filter(([, value]) => clean(value));

  const variations = [
    { label: "Core query", query: queryText, url: url.toString() },
    ...facets.map(([label, value]) => {
      const variation = `${queryText} ${clean(value)}`;
      const variationUrl = new URL(url);
      variationUrl.searchParams.set(isAmazonMerchUs ? "hidden-keywords" : "k", variation);
      return { label, query: variation, url: variationUrl.toString() };
    }),
  ];

  return {
    marketplace: { id: marketplaceId, ...marketplace },
    queryText,
    pages: Math.min(10, Math.max(1, Number(payload.pages) || 3)),
    targetCandidates: Math.min(100, Math.max(1, Number(payload.limit) || 30)),
    sort,
    connectorProfile: isAmazonMerchUs ? {
      id: `amazon-merch-us-${productProfile.id}`,
      ...AMAZON_MERCH_US_FILTERS,
      index: productProfile.index,
      browseNode: productProfile.browseNode,
      productProfile: productProfile.id,
      productLabel: productProfile.label,
      candidateFilterProfile,
      fallbackUrl: fallbackUrl.toString(),
      titleRule: `Only accept ${productProfile.label} titles matching the selected product profile.`,
    } : null,
    variations,
    strategy: facets.length
      ? "Scan core results first, then compare facet variations to find repeatable visual clusters."
      : "Scan the core query and add audience, style, or occasion facets to widen reference discovery.",
  };
}

export function buildAmazonMerchUsSearchUrl(query, hiddenKeywords = true, productType = "standard-t-shirt") {
  const productProfile = resolveProductProfile(productType);
  const url = new URL("/s", MARKETPLACES["amazon-us"].origin);
  url.searchParams.set("i", productProfile.index);
  if (productProfile.browseNode) url.searchParams.set("bbn", productProfile.browseNode);
  url.searchParams.set("rh", AMAZON_MERCH_US_FILTERS.amazonSeller);
  url.searchParams.set("ref", "sr_pg_1");
  url.searchParams.set(hiddenKeywords ? "hidden-keywords" : "k", clean(query));
  return url;
}

export function isStandardTShirtTitle(title) {
  return matchesProductTitle(title, "standard-t-shirt");
}

export { AMAZON_MERCH_US_FILTERS, MARKETPLACES, SORTS };
