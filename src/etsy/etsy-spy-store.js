import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDataDirectory, ensurePrivateDataRoot } from "../settings/secure-settings-store.js";
import { evaluateEtsyListing } from '../../extension/etsy-listing-policy.js';

export const HARD_EXCLUDED_ETSY_PRODUCT_TERMS = Object.freeze(["embroidery", "embroidered"]);

export const DEFAULT_ETSY_FILTERS = Object.freeze({
  autoRemoveEmptyShops: true,
  excludeCopyrightRisk: true,
  excludeUnrelatedProducts: true,
  requireApparelProduct: true,
  copyrightTerms: [
    "disney", "disneyland", "wdw", "mickey", "minnie", "goofy", "pooh", "winnie the pooh", "toy story", "hungry caterpillar", "haunted mansion",
    "universal kids resort", "shrek", "minion", "trolls", "spongebob", "star wars", "marvel", "grinch", "home alone", "christmas movie",
    "kpop demon hunters", "demon hunters", "huntrix", "saja girls", "camp rock", "jonas brothers", "hal jordan", "jon bernthal", "keegan michael key",
    "josh dun", "patrick mahomes", "travis kelce", "xavier worthy", "pinhead", "hellraiser", "chun li", "terrifier", "art the clown", "diet coke",
    "magic school bus", "miss frizzle", "beatles", "ice age", "sleeping beauty", "merida", "lord of the rings", "lotr", "hobbit", "mordor",
    "spaceballs", "the office", "audrey hepburn", "griswold", "project hail mary", "pac man", "sandlot", "sally o malley", "wkrp", "mike ditka",
    "chicago bears", "arsenal", "kansas city football", "buffalo football", "detroit football lion", "georgia football", "oklahoma football", "texas football",
    "florida football", "saints shirt", "music band", "rock band", "band tee", "band t-shirt", "concert tour", "world tour", "tour", "tours",
    "movie", "movie quote", "tv show", "bootleg", "fan merch", "celebrity", "album", "song lyrics",
  ],
  unrelatedProductTerms: [
    "personalized", "personalised", "customized", "customised", "custom", "beanie", "cap", "ornament", "resin lamp", "epoxy wood", "dish", "hawaiian shirt",
    "bag", "rug", "carpet", "mug", "wall art", "wall art print", "art print", "newspaper art", "poster", "poster print", "digital download", "pdf download",
    "printable", "pin button", "button badge", "sticker", "decal", "tumbler", "candle", "blanket", "phone case", "pillow", "keychain", "necklace",
    "bracelet", "earrings", "canvas print", "wall decor", "digital file", "svg file", "png file", "instant download", "onesie", "bodysuit", "matching set",
    ...HARD_EXCLUDED_ETSY_PRODUCT_TERMS,
  ],
  allowedProductTerms: ["shirt", "t-shirt", "tshirt", "tee", "sweatshirt", "hoodie", "crewneck", "long sleeve", "crop top", "boxy tee", "tank top"],
});

export class EtsySpyStore {
  constructor({ baseDirectory = defaultDataDirectory() } = {}) {
    this.baseDirectory = resolve(baseDirectory);
    this.directory = join(this.baseDirectory, "etsy-spy");
    this.dataPath = join(this.directory, "library.json");
  }

  snapshot() {
    const data = this.#read();
    const active=data.listings.filter(item=>!['ARCHIVED','IGNORED'].includes(item.workflowStatus));
    return {
      shops: [...data.shops].sort((a, b) => String(b.lastScannedAt ?? b.lastDiscoveredAt ?? "").localeCompare(String(a.lastScannedAt ?? a.lastDiscoveredAt ?? ""))),
      listings: [...active].sort((a, b) => interestScore(b) - interestScore(a) || String(b.lastSeenAt ?? "").localeCompare(String(a.lastSeenAt ?? ""))),
      archivedListings:data.listings.filter(item=>['ARCHIVED','IGNORED'].includes(item.workflowStatus)),
      stats: {
        shops: data.shops.length,
        listings: active.length, archived:data.listings.filter(x=>x.workflowStatus==='ARCHIVED').length,ignored:data.listings.filter(x=>x.workflowStatus==='IGNORED').length,
        withViews: active.filter((item) => Number(item.views24h) > 0).length,
        withCarts: active.filter((item) => Number(item.carts) > 0).length,
        withSales24h: active.filter((item) => Number(item.sales24h) > 0).length,
      },
      filters: structuredClone(data.filters),
      lastFilterCleanup: data.lastFilterCleanup ?? null,
    };
  }

  filters() {
    return structuredClone(this.#read().filters);
  }

  updateFilters(value = {}) {
    const data = this.#read();
    data.filters = normalizeFilters(value);
    const before = data.listings.filter(x=>!['ARCHIVED','IGNORED'].includes(x.workflowStatus)).length;
    const shopsBefore = data.shops.length;
    data.listings = data.listings.map(item=>{
      const decision=isEtsyListingAllowed(item,data.filters);
      return !decision.allowed && !['ARCHIVED','IGNORED'].includes(item.workflowStatus)
        ? {...item,workflowStatus:'ARCHIVED',archiveReason:'FILTER',filterDecision:decision} : item;
    });
    if (data.filters.autoRemoveEmptyShops) {
      const shopsWithCandidates = new Set(data.listings.filter(x=>!['ARCHIVED','IGNORED'].includes(x.workflowStatus)).map((item) => normalizeShopName(item.shopName)).filter(Boolean));
      data.shops = data.shops.filter((shop) => shop.pinned || !shop.lastScannedAt || (Number(shop.lastCandidateCount) > 0 && shopsWithCandidates.has(normalizeShopName(shop.shopName))));
    }
    data.lastFilterCleanup = {
      at: new Date().toISOString(),
      removedListings: before - data.listings.filter(x=>!['ARCHIVED','IGNORED'].includes(x.workflowStatus)).length,
      removedShops: shopsBefore - data.shops.length,
    };
    this.#write(data);
    return this.snapshot();
  }

  trackedShops() {
    return this.#read().shops;
  }

  upsertShops(values = []) {
    const data = this.#read();
    const byName = new Map(data.shops.map((item) => [normalizeShopName(item.shopName), item]));
    const now = new Date().toISOString();
    for (const raw of values) {
      const shopName = clean(raw?.shopName, 120);
      if (!shopName) continue;
      const key = normalizeShopName(shopName);
      const previous = byName.get(key);
      byName.set(key, {
        ...previous,
        ...sanitizeShop(raw),
        shopName: previous?.shopName || shopName,
        shopUrl: `https://www.etsy.com/shop/${encodeURIComponent(previous?.shopName || shopName)}`,
        firstSeenAt: previous?.firstSeenAt || now,
        lastDiscoveredAt: now,
      });
    }
    data.shops = [...byName.values()];
    this.#write(data);
    return this.snapshot();
  }

  importShops(input) {
    const entries = (Array.isArray(input) ? input : String(input ?? "").split(/\r?\n/)).map((value) => String(value).trim()).filter(Boolean);
    if (!entries.length) throw new Error("Hãy nhập tên hoặc link shop Etsy, mỗi dòng một shop.");
    if (entries.length > 200) throw new Error("Mỗi lần nhập tối đa 200 shop.");
    const existing = new Set(this.trackedShops().map((shop) => normalizeShopName(shop.shopName)));
    const seen = new Set();
    const shops = [], invalidEntries = [];
    let duplicates = 0;
    for (const entry of entries) {
      const shopName = parseEtsyShopReference(entry);
      if (!shopName) { invalidEntries.push(entry.slice(0, 200)); continue; }
      const key = normalizeShopName(shopName);
      if (existing.has(key) || seen.has(key)) { duplicates += 1; continue; }
      seen.add(key);
      shops.push({ shopName, sourceQuery: "", importedManuallyAt: new Date().toISOString() });
    }
    if (shops.length) this.upsertShops(shops);
    return { library: this.snapshot(), added: shops.length, duplicates, invalidEntries };
  }

  markShopScanned(shopName, { listingCount = 0, status = "OK" } = {}) {
    const data = this.#read();
    const key = normalizeShopName(shopName);
    const now = new Date().toISOString();
    data.shops = data.shops.map((item) => normalizeShopName(item.shopName) === key
      ? { ...item, lastScannedAt: now, lastScanStatus: clean(status, 80), lastCandidateCount: Math.max(0, Number(listingCount) || 0) }
      : item);
    this.#write(data);
  }

  completeShopScan(shopName, { listingCount = 0, status = "OK" } = {}) {
    const normalizedStatus = clean(status, 80).toUpperCase() || "ERROR";
    const count = Math.max(0, Number(listingCount) || 0);
    const data = this.#read();
    const key = normalizeShopName(shopName);
    const now = new Date().toISOString();
    data.shops = data.shops.map((item) => normalizeShopName(item.shopName) === key
      ? { ...item, lastScannedAt: now, lastScanStatus: normalizedStatus, lastCandidateCount: count }
      : item);
    const removed = Boolean(data.filters.autoRemoveEmptyShops && normalizedStatus === "OK" && count === 0 && !data.shops.find(x=>normalizeShopName(x.shopName)===key)?.pinned);
    if (removed) data.shops = data.shops.filter((item) => normalizeShopName(item.shopName) !== key);
    this.#write(data);
    return { removed, snapshot: this.snapshot() };
  }

  upsertListings(values = []) {
    const data = this.#read();
    const byId = new Map(data.listings.map((item) => [String(item.listingId), item]));
    const now = new Date().toISOString();
    for (const raw of values) {
      const listing = sanitizeListing(raw);
      const previous = byId.get(listing.listingId);
      if(previous?.workflowStatus === 'IGNORED') continue;
      if(!listing.imageUrl && previous) listing.imageUrl=previous.imageUrl;
      if(!listing.originalImageUrl && previous) listing.originalImageUrl=previous.originalImageUrl;
      if (!listing.listingId || !listing.productUrl || !listing.imageUrl) continue;
      if (!isEtsyListingAllowed(listing, data.filters).allowed) continue;
      const viewsObserved = raw.viewsObserved !== false && listing.views24h !== null;
      const cartsObserved = raw.cartsObserved !== false && listing.carts !== null;
      const salesObserved = raw.salesObserved !== false && listing.sales24h !== null;
      byId.set(listing.listingId, {
        ...previous,
        ...listing,
        interestSignals:mergeObservedSignals(previous?.interestSignals,listing.interestSignals,{viewsObserved,cartsObserved,salesObserved}),
        workflowStatus:previous?.workflowStatus || 'NEW',
        sourceQueries:[...new Set([...(previous?.sourceQueries||[]),previous?.sourceQuery,listing.sourceQuery].filter(Boolean))],
        views24h:viewsObserved?listing.views24h:previous?.views24h ?? null,
        carts:cartsObserved?listing.carts:previous?.carts ?? null,
        sales24h:salesObserved?listing.sales24h:previous?.sales24h ?? null,
        firstSeenAt: previous?.firstSeenAt || now,
        lastSeenAt: now,
        lastUpdatedAt: now,
        interestObservedThisRefresh: viewsObserved || cartsObserved || salesObserved,
        lastInterestCheckedAt: now,
        lastViewsObservedAt: viewsObserved ? now : previous?.lastViewsObservedAt ?? null,
        lastCartsObservedAt: cartsObserved ? now : previous?.lastCartsObservedAt ?? null,
        lastSalesObservedAt: salesObserved ? now : previous?.lastSalesObservedAt ?? null,
      });
    }
    data.listings = [...byId.values()];
    this.#write(data);
    return this.snapshot();
  }

  refreshListing(id, value = {}, { status = "OK" } = {}) {
    const data = this.#read();
    const listingId = clean(id, 40);
    const index = data.listings.findIndex((item) => String(item.listingId) === listingId);
    if (index < 0) return { found: false, removed: false, snapshot: this.snapshot() };
    const now = new Date().toISOString();
    const normalizedStatus = clean(status, 80).toUpperCase() || "ERROR";
    const previous = data.listings[index];
    if (normalizedStatus !== "OK") {
      data.listings[index] = { ...previous, lastRefreshAttemptAt: now, lastRefreshStatus: normalizedStatus };
      this.#write(data);
      return { found: true, removed: false, snapshot: this.snapshot() };
    }
    const incomingImage = clean(value.imageUrl, 1500);
    const incomingOriginal = clean(value.originalImageUrl || value.imageUrl, 1500);
    const viewsObserved = value.viewsObserved === true || (value.viewsObserved !== false && value.views24h !== null && value.views24h !== undefined && value.views24h !== "");
    const cartsObserved = value.cartsObserved === true || (value.cartsObserved !== false && value.carts !== null && value.carts !== undefined && value.carts !== "");
    const salesObserved = value.salesObserved === true || (value.salesObserved !== false && value.sales24h !== null && value.sales24h !== undefined && value.sales24h !== "");
    const safeValue = {
      ...value,
      imageUrl: isEtsyProductImageUrl(incomingImage) ? incomingImage : previous.imageUrl,
      originalImageUrl: isEtsyProductImageUrl(incomingOriginal) ? incomingOriginal : previous.originalImageUrl,
      views24h: viewsObserved ? value.views24h : previous.views24h,
      carts: cartsObserved ? value.carts : previous.carts,
      sales24h: salesObserved ? value.sales24h : previous.sales24h,
      interestSignals: viewsObserved || cartsObserved || salesObserved ? mergeObservedSignals(previous.interestSignals, value.interestSignals, { viewsObserved, cartsObserved, salesObserved }) : previous.interestSignals,
      interestObservedThisRefresh: viewsObserved || cartsObserved || salesObserved,
      lastInterestCheckedAt: now,
      lastViewsObservedAt: viewsObserved ? now : previous.lastViewsObservedAt,
      lastCartsObservedAt: cartsObserved ? now : previous.lastCartsObservedAt,
      lastSalesObservedAt: salesObserved ? now : previous.lastSalesObservedAt,
    };
    const listing = sanitizeListing({ ...previous, ...safeValue, listingId });
    const merged = {
      ...previous,
      ...listing,
      firstSeenAt: previous.firstSeenAt || now,
      lastSeenAt: now,
      lastUpdatedAt: now,
      lastRefreshAttemptAt: now,
      lastRefreshStatus: "OK",
    };
    const decision = isEtsyListingAllowed(merged, data.filters);
    if (!decision.allowed) data.listings[index]={...merged,workflowStatus:'ARCHIVED',archiveReason:'FILTER',filterDecision:decision};
    else data.listings[index] = merged;
    this.#write(data);
    return { found: true, removed: !decision.allowed, filterDecision: decision, snapshot: this.snapshot() };
  }

  selectedListings(ids = []) {
    const selected = new Set(ids.map(String));
    return this.#read().listings.filter((item) => selected.has(String(item.listingId)) && !['ARCHIVED','IGNORED'].includes(item.workflowStatus));
  }

  deleteListings(ids = []) {
    const selected = new Set(ids.map(String));
    if (!selected.size) return this.snapshot();
    const data = this.#read();
    data.listings = data.listings.map(item=>selected.has(String(item.listingId))?{...item,workflowStatus:'IGNORED',workflowUpdatedAt:new Date().toISOString()}:item);
    this.#write(data);
    return this.snapshot();
  }

  deleteShops(names = []) {
    const selected = new Set(names.map(normalizeShopName));
    if (!selected.size) return this.snapshot();
    const data = this.#read();
    data.shops = data.shops.filter((item) => !selected.has(normalizeShopName(item.shopName)));
    this.#write(data);
    return this.snapshot();
  }

  updateListings(ids=[],patch={}) {
    const data=this.#read(),selected=new Set(ids.map(String));
    const allowed=['NEW','WORTH_DOING','QUEUED','ARCHIVED','IGNORED'];
    if(patch.workflowStatus && !allowed.includes(patch.workflowStatus)) throw new Error('Trạng thái ứng viên không hợp lệ');
    data.listings=data.listings.map(item=>{
      if(!selected.has(String(item.listingId))) return item;
      if(patch.workflowStatus && !['ARCHIVED','IGNORED'].includes(patch.workflowStatus)) {
        const decision=isEtsyListingAllowed(item,data.filters);
        if(!decision.allowed) throw new Error(`Mẫu ${item.listingId} chưa qua bộ lọc: ${decision.term}`);
      }
      return {...item,...(patch.workflowStatus?{workflowStatus:patch.workflowStatus}:{}),
        ...(patch.notes!==undefined?{notes:clean(patch.notes,2000)}:{}),workflowUpdatedAt:new Date().toISOString()};
    });
    this.#write(data);return this.snapshot();
  }

  pinShop(name,pinned) {
    const data=this.#read();data.shops=data.shops.map(shop=>normalizeShopName(shop.shopName)===normalizeShopName(name)?{...shop,pinned:pinned===true}:shop);
    this.#write(data);return this.snapshot();
  }

  #read() {
    if (!existsSync(this.dataPath)) return { version: 2, shops: [], listings: [], filters: normalizeFilters() };
    try {
      const value = JSON.parse(readFileSync(this.dataPath, "utf8"));
      const filters = normalizeFilters(value.filters);
      return {
        ...value,
        version: 3,
        shops: Array.isArray(value.shops) ? value.shops : [],
        listings: Array.isArray(value.listings) ? value.listings : [],
        filters,
        lastFilterCleanup: value.lastFilterCleanup ?? null,
      };
    } catch (error) {
      throw new Error(`Không đọc được thư viện Etsy; đã chặn ghi để bảo vệ dữ liệu: ${error.message}`);
    }
  }

  #write(value) {
    ensurePrivateDataRoot(this.baseDirectory);
    mkdirSync(this.directory, { recursive: true });
    const temporaryPath = `${this.dataPath}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify({ ...value, version: 3, shops: value.shops, listings: value.listings, filters: normalizeFilters(value.filters), lastFilterCleanup: value.lastFilterCleanup ?? null, updatedAt: new Date().toISOString() }, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, this.dataPath);
  }
}

export function normalizeFilters(value = {}) {
  return {
    autoRemoveEmptyShops: value.autoRemoveEmptyShops !== false,
    excludeCopyrightRisk: value.excludeCopyrightRisk !== false,
    excludeUnrelatedProducts: value.excludeUnrelatedProducts !== false,
    requireApparelProduct: value.requireApparelProduct !== false,
    copyrightTerms: normalizeTerms(value.copyrightTerms, DEFAULT_ETSY_FILTERS.copyrightTerms),
    unrelatedProductTerms: normalizeTerms([
      ...normalizeTerms(value.unrelatedProductTerms, DEFAULT_ETSY_FILTERS.unrelatedProductTerms),
      ...HARD_EXCLUDED_ETSY_PRODUCT_TERMS,
    ], DEFAULT_ETSY_FILTERS.unrelatedProductTerms),
    allowedProductTerms: normalizeTerms(value.allowedProductTerms, DEFAULT_ETSY_FILTERS.allowedProductTerms),
  };
}

export function isEtsyListingAllowed(value = {}, filters = DEFAULT_ETSY_FILTERS) {
  return evaluateEtsyListing(value, normalizeFilters(filters));
}

export function interestScore(item = {}) {
  return Math.min(100, (Number(item.views24h) || 0) + (Math.min(100, Number(item.carts) || 0) * 3) + (Math.min(100, Number(item.sales24h) || 0) * 10));
}

function sanitizeShop(value = {}) {
  const shop = {
    shopName: clean(value.shopName, 120),
    shopUrl: clean(value.shopUrl, 500),
  };
  if (value.sourceQuery !== undefined) shop.sourceQuery = clean(value.sourceQuery, 200);
  if (value.discoveredFrom !== undefined) shop.discoveredFrom = clean(value.discoveredFrom, 1000);
  if (value.searchPage !== undefined) shop.searchPage = boundedNumber(value.searchPage, 1, 3);
  if (value.importedManuallyAt) shop.importedManuallyAt = clean(value.importedManuallyAt, 40);
  if (value.totalSales !== null && value.totalSales !== undefined && value.totalSales !== "" && Number.isFinite(Number(value.totalSales)) && Number(value.totalSales) >= 0) {
    shop.totalSales = Math.trunc(Number(value.totalSales));
    shop.totalSalesApproximate = value.totalSalesApproximate === true;
    shop.totalSalesText = clean(value.totalSalesText, 100);
    shop.totalSalesObservedAt = new Date().toISOString();
  }
  return shop;
}

export function parseEtsyShopReference(value) {
  let name = String(value ?? "").trim();
  if (/^(?:https?:\/\/|(?:www\.)?etsy\.com\/|[^/]+\.etsy\.com)/i.test(name)) {
    try {
      const url = new URL(/^https?:\/\//i.test(name) ? name : `https://${name}`);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return null;
      if (["etsy.com", "www.etsy.com"].includes(url.hostname.toLowerCase())) {
        const match = url.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?shop\/([^/]+)\/?$/i);
        if (!match) return null;
        name = decodeURIComponent(match[1]);
      } else if (/^[a-z0-9_-]+\.etsy\.com$/i.test(url.hostname) && url.pathname === "/") {
        name = url.hostname.split(".")[0];
        if (["help", "community", "www", "seller"].includes(name.toLowerCase())) return null;
      } else return null;
    } catch { return null; }
  }
  return /^[A-Za-z0-9][A-Za-z0-9_-]{1,79}$/.test(name) ? name : null;
}

function sanitizeListing(value = {}) {
  const imageUrl = clean(value.imageUrl, 1500);
  const originalImageUrl = clean(value.originalImageUrl || value.imageUrl, 1500);
  return {
    listingId: clean(value.listingId, 40),
    productId: clean(value.listingId, 40),
    productUrl: clean(value.productUrl, 1000),
    sourceUrl: clean(value.sourceUrl || value.productUrl, 1000),
    imageUrl: isEtsyProductImageUrl(imageUrl) ? imageUrl : "",
    originalImageUrl: isEtsyProductImageUrl(originalImageUrl) ? originalImageUrl : (isEtsyProductImageUrl(imageUrl) ? imageUrl : ""),
    title: clean(value.title, 500),
    imageAlt: clean(value.imageAlt, 1000),
    primaryCategory:clean(value.primaryCategory,300), interestScope:clean(value.interestScope,80),
    discoveryMode:clean(value.discoveryMode,80),
    shopName: clean(value.shopName, 120),
    shopUrl: clean(value.shopUrl, 500),
    sourceQuery: clean(value.sourceQuery, 200),
    shopPage: boundedNumber(value.shopPage, 1, 3),
    shopRank: boundedNumber(value.shopRank, 1, 1000),
    rank: boundedNumber(value.rank || value.shopRank, 1, 1000),
    saleOff: Boolean(value.saleOff),
    views24h: optionalNumber(value.views24h),
    carts: optionalNumber(value.carts),
    sales24h: optionalNumber(value.sales24h),
    rating: optionalNumber(value.rating),
    reviewCount: optionalNumber(value.reviewCount),
    interestSignals: Array.isArray(value.interestSignals) ? value.interestSignals.map((item) => clean(item, 160)).filter(Boolean).slice(0, 5) : [],
    interestObservedThisRefresh: value.interestObservedThisRefresh !== false && (value.interestObservedThisRefresh === true || optionalNumber(value.views24h) !== null || optionalNumber(value.carts) !== null || optionalNumber(value.sales24h) !== null),
    lastInterestCheckedAt: clean(value.lastInterestCheckedAt, 40) || null,
    lastViewsObservedAt: clean(value.lastViewsObservedAt, 40) || null,
    lastCartsObservedAt: clean(value.lastCartsObservedAt, 40) || null,
    lastSalesObservedAt: clean(value.lastSalesObservedAt, 40) || null,
    marketplace: "etsy",
  };
}

function mergeObservedSignals(previous = [], current = [], { viewsObserved = false, cartsObserved = false, salesObserved = false } = {}) {
  const live = Array.isArray(current) ? current : [];
  const old = Array.isArray(previous) ? previous : [];
  const retained = old.filter((item) => {
    const text = String(item || "");
    if (/views?\s+in\s+(?:the\s+)?last\s+24\s+hours/i.test(text)) return !viewsObserved;
    if (/people\s+have\s+this\s+in\s+their\s+cart|\bin\s+[\d,.]+\+?\s+carts?\b/i.test(text)) return !cartsObserved;
    if (/(?:people|person)\s+(?:bought|purchased)\s+(?:this|this\s+item)\s+in\s+(?:the\s+)?last\s+24\s+hours/i.test(text)) return !salesObserved;
    return true;
  });
  return [...new Set([...live, ...retained])].slice(0, 5);
}

export function isEtsyProductImageUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && url.hostname === "i.etsystatic.com"
      && !/\/(?:iusa|site-assets\/images\/avatars)\//i.test(url.pathname)
      && !/(?:default[_-]?avatar|placeholder|silhouette)/i.test(url.pathname);
  } catch { return false; }
}

function clean(value, maximum) {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, maximum);
}

function normalizeShopName(value) {
  return clean(value, 120).toLowerCase();
}

function normalizeTerms(value, fallback) {
  const source = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\n,;]+/) : fallback;
  const unique = new Set(source.map((item) => normalizeMatchText(item)).filter(Boolean));
  return [...unique].slice(0, 250);
}

function normalizeMatchText(value) {
  return clean(value, 5000).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function containsTerm(corpus, term) {
  const needle = normalizeMatchText(term);
  if (!needle) return false;
  const padded = ` ${corpus} `;
  if (padded.includes(` ${needle} `)) return true;
  const words = needle.split(" ");
  const last = words.pop();
  const plural = last.endsWith("y") && !/[aeiou]y$/.test(last)
    ? `${last.slice(0, -1)}ies`
    : /(?:s|x|z|ch|sh)$/.test(last) ? `${last}es` : `${last}s`;
  return padded.includes(` ${[...words, plural].join(" ")} `);
}

function optionalNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function boundedNumber(value, minimum, maximum) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(maximum, Math.max(minimum, Math.round(number))) : minimum;
}
