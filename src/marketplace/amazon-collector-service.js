import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CandidateEngine } from "../engine/candidate-engine.js";
import { buildMarketplaceQuery } from "./query-builder.js";
import { originalAmazonImageUrl } from "../media/amazon-image.js";
import { RELATED_RISK_TERMS, relatedRiskReason } from "./amazon-related-policy.js";
import { matchesProductTitle } from "./product-profiles.js";

const workerPath = fileURLToPath(new URL("../../collector/amazon_merch_collector.py", import.meta.url));

export class AmazonCollectorService {
  constructor({ runWorker = runPythonWorker, engine = new CandidateEngine() } = {}) {
    this.runWorker = runWorker;
    this.engine = engine;
  }

  async collect(payload = {}) {
    if ((payload.marketplace ?? "amazon-us") !== "amazon-us") {
      throw new Error("Automatic collection currently supports Amazon US only");
    }
    const directSearch = payload.searchUrl ? parseAmazonSearchResultUrl(payload.searchUrl) : null;
    const plan = buildMarketplaceQuery({
      ...payload,
      keyword: directSearch?.query || payload.keyword || "shirt",
      marketplace: "amazon-us",
    });
    if (directSearch) {
      plan.queryText = directSearch.displayQuery;
      plan.pages = Math.min(10, Math.max(1, Number(payload.pages) || 3));
      plan.targetCandidates = Math.min(100, Math.max(1, Number(payload.limit) || 30));
      plan.variations = [{ label: "URL kết quả gốc", query: directSearch.query, url: directSearch.url }];
      plan.strategy = "Thu thập trực tiếp từ URL kết quả Amazon, giữ nguyên sort và các bộ lọc đang có trong URL.";
    }
    const queries = directSearch
      ? [directSearch.query]
      : [...new Set(plan.variations.map((item) => item.query))].slice(0, 6);
    const potentialProfile = plan.connectorProfile.candidateFilterProfile.id.startsWith("potential_");
    const related = payload.collectionMode === "related_products";
    const sourceListingLimit = Math.min(100, Math.max(1, Math.floor(Number(payload.limit) || 30)));
    plan.collectionMode = related ? "related_products" : "search_results";
    plan.sourceListingLimit = sourceListingLimit;
    if (related) {
      plan.targetSourceListings = sourceListingLimit;
      plan.targetCandidates = sourceListingLimit * 8;
      plan.strategy = `Tìm tối đa ${sourceListingLimit} listing nguồn không Sponsored theo setting, mở từng trang sản phẩm và đọc tối đa 8 vị trí đầu trong Products related to this item (cho phép Sponsored tại riêng khối này). Gom toàn bộ rồi lọc trùng, brand/bản quyền và profile đã chọn trước khi đưa vào board.`;
    }
    const requestedPages = Math.min(10, Math.max(1, Number(payload.pages) || 2));
    const collection = await this.runWorker({
      queries,
      searchUrls: directSearch ? [directSearch.url] : [],
      anchorKeyword: directSearch?.query || payload.keyword,
      filterProfile: plan.connectorProfile.candidateFilterProfile,
      sort: plan.sort,
      productProfile: plan.connectorProfile.productProfile,
      pages: requestedPages,
      limit: related ? sourceListingLimit * 8 : Math.min(100, Math.max(1, Number(payload.limit) || 30)),
      headless: Boolean(payload.headless),
      verificationWaitSeconds: Number(payload.verificationWaitSeconds) || 90,
      collectionMode: plan.collectionMode,
      sourceListingLimit,
      relatedPerListing: 8,
      relatedRiskTerms: [...RELATED_RISK_TERMS],
    }, { timeoutMs: related ? Math.max(1_800_000, sourceListingLimit * 8 * 45_000 + requestedPages * 75_000) : potentialProfile ? 900_000 : Math.max(300_000, requestedPages * 75_000) });
    if (collection.status === "ERROR") throw new Error(collection.error || "Amazon collector failed");

    if (related) {
      const seen = new Set(); let cleanupRejected = 0, duplicatesRejected = 0;
      collection.items = (collection.items ?? []).filter(item => {
        if (item.isMerch !== true || !matchesProductTitle(item.title, plan.connectorProfile.productProfile)
          || !item.relatedSourceProductIds?.length || !Number.isInteger(item.relatedPosition) || item.relatedPosition < 1 || item.relatedPosition > 8) {
          cleanupRejected++; return false;
        }
        if (relatedRiskReason(item, RELATED_RISK_TERMS, { allowRelatedSponsored: true })) { cleanupRejected++; return false; }
        const id = item.productId || item.productUrl;
        if (seen.has(id)) { duplicatesRejected++; return false; } seen.add(id); return true;
      });
      collection.total = collection.items.length;
      collection.relatedCleanup = { cleanupRejected, duplicatesRejected };
    }
    collection.items = (collection.items ?? []).map((item) => ({
      ...item,
      originalImageUrl: item.originalImageUrl ?? originalAmazonImageUrl(item.imageUrl),
      referenceScore: scoreReference(item),
    }));

    const candidateResult = collection.items?.length
      ? await this.engine.discover({
        input: {
          type: directSearch ? "search_result_url" : "keyword",
          value: directSearch?.url || plan.queryText,
          items: collection.items,
        },
        context: { marketplace: "amazon-us", locale: "en-US", query: plan.queryText },
      })
      : { run: { inputType: directSearch ? "search_result_url" : "keyword", totalDiscovered: 0, uniqueCandidates: 0 }, summary: { byDecision: {}, shortlistIds: [] }, candidates: [] };

    const scoreById = new Map(collection.items.map((item) => [item.productId || item.productUrl || item.imageUrl, item.referenceScore]));
    const sourceOrder = new Map(collection.items.map((item, index) => [item.productId || item.productUrl || item.imageUrl, index]));
    candidateResult.candidates = candidateResult.candidates.map((candidate) => ({
      ...candidate,
      referenceScore: scoreById.get(candidate.source.productId || candidate.source.productUrl || candidate.source.imageUrl) ?? null,
    })).sort((a, b) =>
      (sourceOrder.get(a.source.productId || a.source.productUrl || a.source.imageUrl) ?? Number.MAX_SAFE_INTEGER)
      - (sourceOrder.get(b.source.productId || b.source.productUrl || b.source.imageUrl) ?? Number.MAX_SAFE_INTEGER));
    // Persist a bounded audit in the run with the candidates, including rejected
    // positions; a refresh must not erase the only evidence for missing items.
    if (related) candidateResult.run.collectionAudit = {
      collectionMode: "related_products", collectedAt: new Date().toISOString(),
      sourceCount: sourceListingLimit, total: collection.total,
      statuses: collection.statuses ?? [], cleanup: collection.relatedCleanup,
    };

    return { plan, collection, candidateResult };
  }
}

export function parseAmazonSearchResultUrl(value) {
  let url;
  try { url = new URL(String(value ?? "").trim()); }
  catch { throw new Error("Search URL không hợp lệ"); }
  const hostname = url.hostname.toLowerCase().replace(/^www\./, "");
  if (url.protocol !== "https:" || hostname !== "amazon.com" || !/^\/s(?:\/|$)/i.test(url.pathname)) {
    throw new Error("Search URL phải là trang kết quả https://www.amazon.com/s...");
  }
  url.hash = "";
  const rawQuery = String(url.searchParams.get("hidden-keywords") || url.searchParams.get("k") || "").trim();
  const query = rawQuery || "shirt";
  return {
    url: url.toString(),
    query,
    displayQuery: rawQuery || "Amazon search results",
  };
}

export function scoreReference(item) {
  const generic = new Set(["shirt", "shirts", "tee", "tshirt", "gift", "birthday", "party", "funny", "cute", "the", "and", "for", "with", "my", "first"]);
  const tokenize = (value) => String(value ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const positiveQuery = String(item.query ?? "").replace(/-"[^"]+"|-\S+/g, " ");
  const queryTokens = new Set(tokenize(positiveQuery).filter((token) => !generic.has(token)));
  const titleTokens = new Set(tokenize(`${item.title ?? ""} ${item.brand ?? ""}`));
  const overlap = [...queryTokens].filter((token) => titleTokens.has(token)).length;
  const relevance = queryTokens.size ? Math.min(1, overlap / Math.min(3, queryTokens.size)) : 0.5;
  const rank = Math.max(0.35, 1 - ((Math.max(1, Number(item.rank) || 1) - 1) / 80));
  const completeness = [item.productId, item.productUrl, item.imageUrl, item.title].filter(Boolean).length / 4;
  const score = Math.round((relevance * 55) + (rank * 25) + (completeness * 20));
  return {
    score,
    kind: "MARKETPLACE_REFERENCE",
    breakdown: { queryRelevance: relevance, marketRank: rank, sourceCompleteness: completeness },
    label: "REF SCORE — chưa phải điểm redesign",
  };
}

export function runPythonWorker(config, { timeoutMs = 300_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("python", [workerPath], { windowsHide: false, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      terminateWorkerTree(child);
      reject(new Error("Amazon collector timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 10_000_000) terminateWorkerTree(child);
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`Collector returned invalid output${stderr ? `: ${stderr.slice(-500)}` : ""}`));
      }
    });
    child.stdin.end(JSON.stringify(config));
  });
}

function terminateWorkerTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    killer.unref();
    return;
  }
  child.kill("SIGKILL");
}
