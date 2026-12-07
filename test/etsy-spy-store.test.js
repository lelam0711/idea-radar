import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EtsySpyStore, isEtsyListingAllowed, isEtsyProductImageUrl } from "../src/etsy/etsy-spy-store.js";
import { EtsySpyService } from "../src/etsy/etsy-spy-service.js";

function temporaryDirectory() {
  return mkdtempSync(join(tmpdir(), "idea-radar-etsy-test-"));
}

test("deduplicates tracked Etsy shops and persists live-interest listings", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    store.upsertShops([
      { shopName: "PetsInspireCo", sourceQuery: "christmas shirt", searchPage: 1 },
      { shopName: "petsinspireco", sourceQuery: "cat shirt", searchPage: 2 },
    ]);
    store.upsertListings([{
      listingId: "4581429184",
      productUrl: "https://www.etsy.com/listing/4581429184/christmas-cat-shirt",
      imageUrl: "https://i.etsystatic.com/example/il_fullxfull.jpg",
      title: "Christmas Cat Shirt",
      shopName: "PetsInspireCo",
      views24h: 20,
      carts: 8,
      sales24h: 3,
      interestSignals: ["20+ views in the last 24 hours", "8 people have this in their cart", "In demand. 3 people bought this in the last 24 hours"],
    }]);
    const restored = new EtsySpyStore({ baseDirectory: directory }).snapshot();
    assert.equal(restored.stats.shops, 1);
    assert.equal(restored.stats.listings, 1);
    assert.equal(restored.stats.withViews, 1);
    assert.equal(restored.stats.withCarts, 1);
    assert.equal(restored.stats.withSales24h, 1);
    assert.equal(restored.listings[0].sales24h, 3);
    assert.equal(restored.listings[0].originalImageUrl, "https://i.etsystatic.com/example/il_fullxfull.jpg");
    assert.ok(restored.listings[0].lastUpdatedAt);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects Etsy shop avatars and preserves the previous product image during refresh", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    const productImage = "https://i.etsystatic.com/123/r/il/abc/456/il_fullxfull.456_test.jpg";
    const avatar = "https://i.etsystatic.com/site-assets/images/avatars/default_avatar.png?width=75";
    const shopPhoto = "https://i.etsystatic.com/iusa/abc/123/iusa_75x75.123_test.jpg?version=0";
    assert.equal(isEtsyProductImageUrl(productImage), true);
    assert.equal(isEtsyProductImageUrl(avatar), false);
    assert.equal(isEtsyProductImageUrl(shopPhoto), false);
    store.upsertListings([{ listingId: "avatar-guard", productUrl: "https://www.etsy.com/listing/99/cat-shirt", imageUrl: productImage, title: "Cat Shirt" }]);
    store.refreshListing("avatar-guard", { imageUrl: avatar, originalImageUrl: avatar, title: "Updated Cat Shirt" }, { status: "OK" });
    const listing = store.snapshot().listings[0];
    assert.equal(listing.imageUrl, productImage);
    assert.equal(listing.originalImageUrl, productImage);
    assert.equal(listing.title, "Updated Cat Shirt");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("converts selected Etsy library entries into promptless-ready candidates", async () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    store.upsertListings([{
      listingId: "100",
      productUrl: "https://www.etsy.com/listing/100/example",
      imageUrl: "https://i.etsystatic.com/example/il_fullxfull.jpg",
      title: "Example shirt",
      shopName: "ExampleShop",
      views24h: 20,
      carts: 5,
      sales24h: 3,
    }]);
    const service = new EtsySpyService({ store });
    const result = await service.candidates(["100"]);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].context.marketplace, "etsy");
    assert.equal(result.candidates[0].metadata.shopName, "ExampleShop");
    assert.equal(result.candidates[0].metadata.sales24h, 3);
    assert.equal(result.candidates[0].referenceScore.breakdown.sales24h, 0.15);
    assert.equal(result.candidates[0].referenceScore.kind, "ETSY_LIVE_INTEREST");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("starts the fixed three-page Etsy discovery and tracked-shop refresh workflows", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    const configs = [];
    const spawnWorker = (config) => {
      configs.push(config);
      return { cancel() {} };
    };
    const discovery = new EtsySpyService({ store, spawnWorker });
    const discoveryJob = discovery.startScan({ keyword: "christmas shirt", scanScope: "DISCOVERED", shopTarget: 24, shopSort: "custom", executor: "SELENIUM" });
    assert.equal(discoveryJob.status, "RUNNING");
    assert.equal(configs[0].searchPages, 3);
    assert.equal(configs[0].shopPages, 3);
    assert.equal(configs[0].keyword, "christmas shirt");
    assert.equal(configs[0].shopTarget, 24);
    assert.equal(configs[0].shopSort, "custom");
    assert.throws(() => discovery.updateFilters({}), /chờ lượt Etsy Spy/i);
    discovery.cancelJob(discoveryJob.jobId);

    store.upsertShops([{ shopName: "ExampleShop", shopUrl: "https://www.etsy.com/shop/ExampleShop" }]);
    const renewal = new EtsySpyService({ store, spawnWorker });
    const renewalJob = renewal.startScan({ scanScope: "ALL_TRACKED", executor: "SELENIUM" });
    assert.equal(renewalJob.status, "RUNNING");
    assert.equal(configs[1].scanScope, "ALL_TRACKED");
    assert.equal(configs[1].trackedShops.length, 1);
    assert.equal(configs[1].trackedShops[0].shopName, "ExampleShop");
    renewal.cancelJob(renewalJob.jobId);

    store.upsertListings([{ listingId: "200", productUrl: "https://www.etsy.com/listing/200/cat-shirt", imageUrl: "https://i.etsystatic.com/cat.jpg", title: "Cat Shirt" }]);
    const listingRefresh = new EtsySpyService({ store, spawnWorker });
    const refreshJob = listingRefresh.startScan({ scanScope: "EXISTING_LISTINGS", executor: "SELENIUM" });
    assert.equal(refreshJob.status, "RUNNING");
    assert.equal(configs[2].scanScope, "EXISTING_LISTINGS");
    assert.equal(configs[2].existingListings.length, 1);
    listingRefresh.cancelJob(refreshJob.jobId);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("runs Etsy Spy through Companion without spawning WebDriver and accepts incremental browser events", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    let spawned = 0;
    const pacing = { enabled: true, minIntervalSeconds: 15, pagesBeforeBreak: 10, breakMinutes: 7 };
    const service = new EtsySpyService({ store, settingsStore: { load: () => ({ etsyPacing: pacing }) }, spawnWorker: () => { spawned += 1; return { cancel() {} }; } });
    const started = service.startScan({ keyword: "cat shirt", scanScope: "DISCOVERED", shopTarget: 99, shopSort: "custom", executor: "EXTENSION" });
    assert.equal(started.executor, "EXTENSION");
    assert.equal(started.progress.stage, "WAITING_FOR_COMPANION");
    assert.equal(spawned, 0);
    assert.equal(service.extensionJobConfig(started.jobId).searchPages, 3);
    assert.equal(service.extensionJobConfig(started.jobId).shopTarget, 30);
    assert.equal(service.extensionJobConfig(started.jobId).shopSort, "custom");
    assert.deepEqual(service.extensionJobConfig(started.jobId).etsyPacing, pacing);
    service.handleExtensionEvent(started.jobId, { type: "no_interest", listing: { listingId: "556", title: "No badge shirt" }, evidence: "" });
    assert.equal(service.getJob(started.jobId).progress.noInterestListings, 1);
    service.handleExtensionEvent(started.jobId, { type: "shops", shops: [{ shopName: "RealChromeShop", shopUrl: "https://www.etsy.com/shop/RealChromeShop" }] });
    service.handleExtensionEvent(started.jobId, { type: "candidate", listing: {
      listingId: "555", productUrl: "https://www.etsy.com/listing/555/cat-shirt", imageUrl: "https://i.etsystatic.com/cat.jpg",
      title: "Funny Cat Shirt", shopName: "RealChromeShop", views24h: 17,
    } });
    const finished = service.handleExtensionEvent(started.jobId, { type: "complete", result: { status: "OK", listings: [] } });
    assert.equal(finished.status, "COMPLETED");
    assert.equal(service.library().stats.listings, 1);
    assert.equal(service.library().listings[0].views24h, 17);
    const retry = service.startScan({ keyword: "other shirt", executor: "EXTENSION" });
    const blocked = service.handleExtensionEvent(retry.jobId, { type: "complete", result: { status: "BLOCKED", pauseReason: "EMPTY_PAGE", error: "Trang Etsy chưa đọc được; hãy kiểm tra", listings: [] } });
    assert.equal(blocked.status, "BLOCKED");
    assert.match(blocked.message, /hãy kiểm tra/);
    assert.equal(service.library().stats.listings, 1, "a blocked scan never erases existing candidates");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("configures direct keyword-result scanning without following discovered shops", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    const service = new EtsySpyService({ store, spawnWorker: () => { throw new Error("must not spawn"); } });
    const started = service.startScan({ keyword: "funny cat shirt", scanScope: "SEARCH_RESULTS", listingTarget: 250, executor: "EXTENSION" });
    const config = service.extensionJobConfig(started.jobId);
    assert.equal(config.scanScope, "SEARCH_RESULTS");
    assert.equal(config.listingTarget, 100);
    service.handleExtensionEvent(started.jobId, { type: "candidate", listing: {
      listingId: "direct-1", productUrl: "https://www.etsy.com/listing/888/funny-cat-shirt",
      imageUrl: "https://i.etsystatic.com/direct.jpg", title: "Funny Cat Shirt", shopName: "SearchOnlyShop", views24h: 22,
    } });
    const finished = service.handleExtensionEvent(started.jobId, { type: "complete", result: { status: "OK", listings: [] } });
    assert.equal(finished.status, "COMPLETED");
    assert.equal(service.library().stats.listings, 1);
    assert.equal(service.library().stats.shops, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("refreshes only an existing Etsy listing and records refresh failures without erasing old data", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    store.upsertListings([{ listingId: "300", productUrl: "https://www.etsy.com/listing/300/cat-shirt", imageUrl: "https://i.etsystatic.com/old.jpg", title: "Old Cat Shirt", views24h: 12 }]);
    const originalUpdatedAt = store.snapshot().listings[0].lastUpdatedAt;
    const success = store.refreshListing("300", { title: "Updated Cat Shirt", imageUrl: "https://i.etsystatic.com/new.jpg", views24h: 42 }, { status: "OK" });
    assert.equal(success.found, true);
    assert.equal(success.snapshot.listings[0].title, "Updated Cat Shirt");
    assert.equal(success.snapshot.listings[0].views24h, 42);
    assert.equal(success.snapshot.listings[0].lastRefreshStatus, "OK");
    const failed = store.refreshListing("300", {}, { status: "NAVIGATION_ERROR" });
    assert.equal(failed.snapshot.listings[0].title, "Updated Cat Shirt");
    assert.equal(failed.snapshot.listings[0].lastUpdatedAt >= originalUpdatedAt, true);
    assert.equal(failed.snapshot.listings[0].lastRefreshStatus, "NAVIGATION_ERROR");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("does not erase last-known Etsy interest when a refresh page omits the badge", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    store.upsertListings([{
      listingId: "interest-history", productUrl: "https://www.etsy.com/listing/301/cat-shirt",
      imageUrl: "https://i.etsystatic.com/301/r/il/a/301/il_fullxfull.301.jpg", title: "Cat Shirt",
      views24h: 25, carts: 4, interestSignals: ["25 views in the last 24 hours", "in 4 carts"],
    }]);
    store.refreshListing("interest-history", {
      title: "Cat Shirt Updated", views24h: null, carts: null, viewsObserved: false, cartsObserved: false, interestSignals: [],
    }, { status: "OK" });
    let listing = store.snapshot().listings[0];
    assert.equal(listing.views24h, 25);
    assert.equal(listing.carts, 4);
    assert.equal(listing.interestObservedThisRefresh, false);
    assert.ok(listing.lastInterestCheckedAt);
    store.refreshListing("interest-history", {
      views24h: 31, carts: null, viewsObserved: true, cartsObserved: false,
      interestSignals: ["31 views in the last 24 hours"],
    }, { status: "OK" });
    listing = store.snapshot().listings[0];
    assert.equal(listing.views24h, 31);
    assert.equal(listing.carts, 4);
    assert.equal(listing.interestObservedThisRefresh, true);
    assert.ok(listing.lastViewsObservedAt);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("persists shops and candidates incrementally from worker events", async () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    const spawnWorker = (_config, onEvent, onClose) => {
      queueMicrotask(() => {
        onEvent({ type: "shops", shops: [{ shopName: "SignalShop", shopUrl: "https://www.etsy.com/shop/SignalShop" }] });
        onEvent({ type: "candidate", listing: {
          listingId: "321",
          productUrl: "https://www.etsy.com/listing/321/signal-shirt",
          imageUrl: "https://i.etsystatic.com/example/il_fullxfull.321.jpg",
          title: "Signal Shirt",
          shopName: "SignalShop",
          carts: 12,
        } });
        onEvent({ type: "shop_complete", shopName: "SignalShop", listings: 1, shopIndex: 1, shopTotal: 1 });
        onEvent({ type: "complete", result: { status: "OK", trackedShopCount: 1, listings: [] } });
        onClose(null);
      });
      return { cancel() {} };
    };
    const service = new EtsySpyService({ store, spawnWorker });
    const started = service.startScan({ keyword: "signal shirt", scanScope: "DISCOVERED", executor: "SELENIUM" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const finished = service.getJob(started.jobId);
    const library = service.library();
    assert.equal(finished.status, "COMPLETED");
    assert.equal(library.stats.shops, 1);
    assert.equal(library.stats.listings, 1);
    assert.equal(library.shops[0].lastCandidateCount, 1);
    assert.equal(library.listings[0].carts, 12);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("filters copyright-risk and unrelated Etsy products deterministically", () => {
  const allowed = isEtsyListingAllowed({ title: "Funny Cat Graphic Shirt", productUrl: "https://www.etsy.com/listing/1/funny-cat-shirt" });
  const copyright = isEtsyListingAllowed({ title: "Star Wars Music Band World Tour Shirt", productUrl: "https://www.etsy.com/listing/2/star-wars-shirt" });
  const unrelated = isEtsyListingAllowed({ title: "Personalized Resin Lamp", productUrl: "https://www.etsy.com/listing/3/resin-lamp" });
  const nonApparel = isEtsyListingAllowed({ title: "Funny Kitchen Sign", productUrl: "https://www.etsy.com/listing/4/funny-sign" });
  const pluralProduct = isEtsyListingAllowed({ title: "Vintage Hawaiian Shirts", productUrl: "https://www.etsy.com/listing/5/hawaiian-shirts" });
  const embroidered = isEtsyListingAllowed({ title: "Embroidered Cycling Sweatshirt", productUrl: "https://www.etsy.com/listing/6/embroidered-cycling-shirt" });
  assert.equal(allowed.allowed, true);
  const core=({allowed,category,term})=>({allowed,category,term});
  assert.deepEqual(core(copyright), { allowed: false, category: "COPYRIGHT_RISK", term: "star wars" });
  assert.deepEqual(core(unrelated), { allowed: false, category: "UNRELATED_PRODUCT", term: "personalized" });
  assert.deepEqual(core(nonApparel), { allowed: false, category: "NON_APPAREL", term: "missing apparel signal" });
  assert.deepEqual(core(pluralProduct), { allowed: false, category: "UNRELATED_PRODUCT", term: "hawaiian shirt" });
  assert.deepEqual(core(embroidered), { allowed: false, category: "UNRELATED_PRODUCT", term: "embroidered" });
  assert.equal(copyright.matchedField,'title');assert.match(copyright.evidence,/Star Wars/);
});

test("persists editable Etsy filters and cleans the existing listing library", () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    store.updateFilters({ excludeCopyrightRisk: false, excludeUnrelatedProducts: false, requireApparelProduct: false });
    store.upsertListings([
      { listingId: "safe", productUrl: "https://www.etsy.com/listing/11/cat-shirt", imageUrl: "https://i.etsystatic.com/safe.jpg", title: "Cat Shirt" },
      { listingId: "brand", productUrl: "https://www.etsy.com/listing/12/disney-shirt", imageUrl: "https://i.etsystatic.com/brand.jpg", title: "Disney Shirt" },
      { listingId: "rug", productUrl: "https://www.etsy.com/listing/13/cat-rug", imageUrl: "https://i.etsystatic.com/rug.jpg", title: "Funny Cat Rug" },
    ]);
    assert.equal(store.snapshot().stats.listings, 3);
    const cleaned = store.updateFilters({ excludeCopyrightRisk: true, excludeUnrelatedProducts: true, requireApparelProduct: true });
    assert.equal(cleaned.stats.listings, 1);
    assert.equal(cleaned.lastFilterCleanup.removedListings, 2);
    assert.equal(cleaned.listings[0].listingId, "safe");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only follows shops with valid candidates and prunes a tracked empty shop after a complete scan", async () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    store.upsertShops([{ shopName: "PreviouslyTracked" }]);
    const spawnWorker = (_config, onEvent, onClose) => {
      queueMicrotask(() => {
        onEvent({ type: "shops", shops: [{ shopName: "EmptyNewShop" }, { shopName: "GoodNewShop" }] });
        onEvent({ type: "candidate", listing: { listingId: "ok", productUrl: "https://www.etsy.com/listing/99/cat-shirt", imageUrl: "https://i.etsystatic.com/ok.jpg", title: "Cat Shirt", shopName: "GoodNewShop" } });
        onEvent({ type: "shop_complete", shopName: "EmptyNewShop", listings: 0, status: "OK", shopIndex: 1, shopTotal: 3 });
        onEvent({ type: "shop_complete", shopName: "GoodNewShop", listings: 1, status: "OK", shopIndex: 2, shopTotal: 3 });
        onEvent({ type: "shop_complete", shopName: "PreviouslyTracked", listings: 0, status: "OK", shopIndex: 3, shopTotal: 3 });
        onEvent({ type: "complete", result: { status: "OK", listings: [] } });
        onClose(null);
      });
      return { cancel() {} };
    };
    const service = new EtsySpyService({ store, spawnWorker });
    const job = service.startScan({ keyword: "cat shirt", executor: "SELENIUM" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.getJob(job.jobId).status, "COMPLETED");
    assert.deepEqual(service.library().shops.map((item) => item.shopName), ["GoodNewShop"]);
    assert.equal(service.library().stats.listings, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("does not retain a shop whose signaled listings are all rejected by cleanup filters", async () => {
  const directory = temporaryDirectory();
  try {
    const store = new EtsySpyStore({ baseDirectory: directory });
    const spawnWorker = (_config, onEvent, onClose) => {
      queueMicrotask(() => {
        onEvent({ type: "shops", shops: [{ shopName: "FilteredShop" }] });
        onEvent({ type: "candidate", listing: {
          listingId: "brand", productUrl: "https://www.etsy.com/listing/55/disney-shirt",
          imageUrl: "https://i.etsystatic.com/brand.jpg", title: "Disney Shirt", shopName: "FilteredShop", carts: 8,
        } });
        onEvent({ type: "shop_complete", shopName: "FilteredShop", listings: 1, status: "OK", shopIndex: 1, shopTotal: 1 });
        onEvent({ type: "complete", result: { status: "OK", listings: [] } });
        onClose(null);
      });
      return { cancel() {} };
    };
    const service = new EtsySpyService({ store, spawnWorker });
    const job = service.startScan({ keyword: "holiday shirt", executor: "SELENIUM" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(service.getJob(job.jobId).status, "COMPLETED");
    assert.equal(service.getJob(job.jobId).progress.filteredListings, 1);
    assert.equal(service.getJob(job.jobId).progress.filteredByTerm.disney, 1);
    assert.equal(service.library().stats.shops, 0);
    assert.equal(service.library().stats.listings, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
