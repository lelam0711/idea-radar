import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EtsySpyService } from "../src/etsy/etsy-spy-service.js";
import { EtsySpyStore } from "../src/etsy/etsy-spy-store.js";
import { EtsyScheduleService } from "../src/etsy/etsy-schedule-service.js";
import { startEtsyBrowserJob } from "../extension/etsy-browser-agent.js";

function fixture(action) {
  const directory = mkdtempSync(join(tmpdir(), "etsy-recovery-"));
  const store = new EtsySpyStore({ baseDirectory: directory });
  try { action(store); } finally { rmSync(directory, { recursive: true, force: true }); }
}

const listing = { listingId: "123", title: "Funny Cat Shirt", productUrl: "https://www.etsy.com/listing/123/cat-shirt",
  shopName: "CatShop", views24h: 25, carts: 3, imageUrl: "https://i.etsystatic.com/123/r/il/a/123/il_fullxfull.123.jpg" };

test("manual Etsy jobs survive server restart with their input, cursor and incremental data", () => fixture((store) => {
  store.upsertShops([{ shopName: "CatShop" }]);
  let service = new EtsySpyService({ store });
  const { jobId } = service.startScan({ keyword: "cat shirt", scanScope: "ALL_TRACKED" });
  service.handleExtensionEvent(jobId, { type: "candidate", listing });
  service.handleExtensionEvent(jobId, { type: "checkpoint", checkpoint: { completedShops: ["catshop"], discovery: { page: 3, detailIndex: 1 } } });
  store.upsertShops([{ shopName: "NewShop" }]);
  service = new EtsySpyService({ store });
  assert.equal(service.claimableJob().jobId, jobId);
  const config = service.extensionJobConfig(jobId);
  assert.deepEqual(config.resumeCheckpoint.completedShops, ["catshop"]);
  assert.equal(config.resumeCheckpoint.discovery.detailIndex, 1);
  assert.equal(config.trackedShops.length, 1, "recovery must use the original input list");
  assert.equal(config.collectedListings.length, 1);
  service.handleExtensionEvent(jobId, { type: "candidate", listing });
  assert.equal(service.getJob(jobId).progress.candidates, 1, "replayed events must not double count");
  assert.equal(service.library().stats.listings, 1);
}));

test("real verification remains paused across restart until explicit resume, retaining evidence and cursor", () => fixture((store) => {
  let service = new EtsySpyService({ store });
  const { jobId } = service.startScan({ keyword: "cat shirt" });
  service.handleExtensionEvent(jobId, { type: "checkpoint", checkpoint: { discovery: { page: 2 } } });
  service.handleExtensionEvent(jobId, { type: "complete", result: { status: "BLOCKED", pauseReason: "VERIFICATION", verification: { reason: "VISIBLE_CHALLENGE_FRAME", confirmed: true } } });
  service = new EtsySpyService({ store });
  assert.equal(service.claimableJob(), null);
  assert.equal(service.latestJob().recoverable, true);
  assert.equal(service.latestJob().result.verification.confirmed, true);
  service.resumeJob(jobId);
  assert.equal(service.claimableJob().jobId, jobId);
  assert.equal(service.extensionJobConfig(jobId).resumeCheckpoint.discovery.page, 2);
  service.cancelJob(jobId);
  service = new EtsySpyService({ store });
  assert.equal(service.claimableJob(), null);
  assert.throws(() => service.resumeJob(jobId), /chủ động hủy/);
}));

test("resume never hijacks another running Etsy scan and refresh replay preserves counts", () => fixture((store) => {
  store.upsertListings([listing]);
  const service = new EtsySpyService({ store });
  const first = service.startScan({ scanScope: "EXISTING_LISTINGS" });
  const event = { type: "listing_refresh", listingId: "123", listing, status: "OK" };
  service.handleExtensionEvent(first.jobId, event);
  service.handleExtensionEvent(first.jobId, event);
  assert.equal(service.getJob(first.jobId).progress.refreshedListings, 1);
  assert.deepEqual(service.extensionJobConfig(first.jobId).refreshedListingIds, ["123"]);
  service.handleExtensionEvent(first.jobId, { type: "complete", result: { status: "FAILED" } });
  const second = service.startScan({ keyword: "new shirt" });
  assert.throws(() => service.resumeJob(first.jobId), /khác đang chạy/);
  assert.equal(service.claimableJob().jobId, second.jobId);
}));

test("scheduler restart keeps its original durable scan job instead of dispatching a duplicate", () => fixture((store) => {
  let service = new EtsySpyService({ store });
  let scheduler = new EtsyScheduleService({ etsySpy: service, baseDirectory: store.baseDirectory });
  scheduler.create({ name: "cats", keywords: ["cat shirt"], modes: ["SEARCH_RESULTS"], repeatEnabled: false });
  const first = service.latestJob();
  assert.ok(first);
  service.handleExtensionEvent(first.jobId, { type: "checkpoint", checkpoint: { searchResults: { page: 2 } } });
  service = new EtsySpyService({ store });
  scheduler = new EtsyScheduleService({ etsySpy: service, baseDirectory: store.baseDirectory });
  scheduler.tick();
  assert.equal(scheduler.claimableJob().jobId, first.jobId);
  assert.equal(service.extensionJobConfig(first.jobId).resumeCheckpoint.searchResults.page, 2);
}));

test("browser recovery replays an unfinished detail without duplicate candidates or touching Bodong", async () => {
  const directory = mkdtempSync(join(tmpdir(), "etsy-browser-recovery-"));
  const store = new EtsySpyStore({ baseDirectory: directory });
  let service = new EtsySpyService({ store, settingsStore: { load: () => ({ etsyPacing: { enabled: false } }) } });
  const oldChrome = globalThis.chrome;
  const { jobId } = service.startScan({ keyword: "cat shirt", scanScope: "SEARCH_RESULTS", listingTarget: 1 });
  const card = { href: listing.productUrl, title: listing.title, text: "25 views in the last 24 hours", searchPage: 1, searchRank: 1 };
  service.handleExtensionEvent(jobId, { type: "checkpoint", checkpoint: { searchResults: { page: 3, cards: [["123", card]], seenIds: ["123"], detailIndex: 0 } } });
  const data = { ideaRadarBrowserWorkersV1: { etsy: { tabId: 500, windowId: 50 }, bodong: { tabId: 900, windowId: 90 } } };
  const storage = { get: async (key) => ({ [key]: structuredClone(data[key]) }), set: async (value) => Object.assign(data, structuredClone(value)) };
  const tab = { id: 500, windowId: 50, url: listing.productUrl, status: "complete" };
  const listeners = new Set();
  const touched = [];
  globalThis.chrome = {
    storage: { session: storage, local: storage },
    tabs: {
      get: async (id) => { assert.equal(id, 500); return { ...tab }; },
      update: async (id, patch) => { assert.equal(id, 500); touched.push(id); Object.assign(tab, patch); for (const listener of listeners) listener(id, { status: "complete" }, tab); return tab; },
      remove: async (id) => { assert.equal(id, 500); touched.push(id); },
      onUpdated: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
    },
    scripting: { executeScript: async ({ target, func }) => {
      assert.equal(target.tabId, 500);
      return [{ result: func.name === "extractEtsyPageSnapshot" ? { state: "OK", isListing: true, url: listing.productUrl,
        body: `${"Cat shirt ".repeat(15)} 25 views in the last 24 hours`, cards: [], detail: { title: listing.title, shopName: "CatShop", imageUrl: listing.imageUrl } } : null }];
    } },
  };
  let loseCheckpoint = true;
  const bridge = async (url, options) => {
    if (url.endsWith("/config")) return service.extensionJobConfig(jobId);
    const event = options.body;
    if (loseCheckpoint && event.type === "checkpoint") throw new TypeError("Failed to fetch");
    return service.handleExtensionEvent(jobId, event);
  };
  try {
    await assert.rejects(startEtsyBrowserJob(jobId, bridge), /Failed to fetch/);
    assert.equal(service.getJob(jobId).status, "RUNNING");
    assert.equal(service.getJob(jobId).progress.candidates, 1);
    service = new EtsySpyService({ store });
    loseCheckpoint = false;
    const result = await startEtsyBrowserJob(jobId, bridge);
    assert.equal(result.ok, true);
    assert.equal(service.getJob(jobId).status, "COMPLETED");
    assert.equal(service.getJob(jobId).progress.candidates, 1);
    assert.equal(service.library().stats.listings, 1);
    assert.deepEqual(data.ideaRadarBrowserWorkersV1.bodong, { tabId: 900, windowId: 90 });
    assert.ok(touched.every((id) => id === 500));
  } finally {
    globalThis.chrome = oldChrome;
    rmSync(directory, { recursive: true, force: true });
  }
});
