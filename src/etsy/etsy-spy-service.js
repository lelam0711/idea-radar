import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CandidateEngine } from "../engine/candidate-engine.js";
import { EtsySpyStore, interestScore, isEtsyListingAllowed, isEtsyProductImageUrl } from "./etsy-spy-store.js";
import { ETSY_SHOP_SALES_GROUPS, shopSalesGroup } from "../../public/etsy-shop-groups.js";
import {EtsyKeywordStore,keywordSeeds} from './etsy-keyword-store.js';

const workerPath = fileURLToPath(new URL("../../collector/etsy_spy_collector.py", import.meta.url));
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"]);

export class EtsySpyService {
  constructor({ store = new EtsySpyStore(), engine = new CandidateEngine(), spawnWorker = spawnEtsyWorker, settingsStore = null, keywordStore = new EtsyKeywordStore({baseDirectory:store.baseDirectory}) } = {}) {
    this.store = store;
    this.keywordStore=keywordStore;
    // Opening/restarting the app must never destructively re-filter saved data.
    this.engine = engine;
    this.spawnWorker = spawnWorker;
    this.jobs = new Map();
    this.settingsStore = settingsStore;
    this.jobsPath = store.directory ? join(store.directory, "scan-jobs.json") : null;
    this.#restoreJobs();
  }

  startScan(payload = {}) {
    if (this.jobJournalError) throw new Error(this.jobJournalError);
    const running = [...this.jobs.values()].find((job) => !TERMINAL.has(job.status));
    if (running) throw new Error("Một lượt Etsy Spy đang chạy; hãy chờ hoàn tất hoặc dừng lượt hiện tại.");
    const keyword = clean(payload.keyword, 200);
    const scanScope = String(payload.scanScope || "DISCOVERED").toUpperCase();
    const shopTarget = normalizeShopTarget(payload.shopTarget);
    const listingTarget = normalizeListingTarget(payload.listingTarget);
    const shopSort = normalizeShopSort(payload.shopSort);
    const salesGroup = clean(payload.shopSalesGroup, 80) || null;
    if (salesGroup && (scanScope !== "ALL_TRACKED" || !ETSY_SHOP_SALES_GROUPS.some((group) => group.id === salesGroup))) throw new Error("Nhóm sales của shop không hợp lệ.");
    const trackedShops = this.store.trackedShops().filter((shop) => !salesGroup || shopSalesGroup(shop.totalSales).id === salesGroup);
    if (!new Set(["DISCOVERED", "SEARCH_RESULTS", "ALL_TRACKED", "EXISTING_LISTINGS", "KEYWORD_DISCOVERY"]).has(scanScope)) throw new Error("Phạm vi quét Etsy không hợp lệ");
    if (["DISCOVERED", "SEARCH_RESULTS"].includes(scanScope) && !keyword) throw new Error("Hãy nhập keyword Etsy");
    if (scanScope === "ALL_TRACKED" && !this.store.trackedShops().length) throw new Error("Thư viện shop Etsy đang trống");
    if (scanScope === "ALL_TRACKED" && !trackedShops.length) throw new Error("Nhóm này chưa có shop để cập nhật.");
    const existingListings = this.store.snapshot().listings;
    const selectedListings=Array.isArray(payload.listingIds)?existingListings.filter(x=>payload.listingIds.map(String).includes(String(x.listingId))):existingListings;
    if (scanScope === "EXISTING_LISTINGS" && !existingListings.length) throw new Error("Thư viện ứng viên Etsy đang trống");
    if(scanScope==='EXISTING_LISTINGS'&&!selectedListings.length)throw new Error('Không có ứng viên đang theo dõi phù hợp để cập nhật.');
    const seeds=scanScope==='KEYWORD_DISCOVERY'?keywordSeeds(payload.seeds):[];
    const pendingSeeds=seeds.filter(seed=>payload.force===true||!this.keywordStore.cached(seed));
    const jobId = randomUUID();
    const now = new Date().toISOString();
    const executor = String(payload.executor || "EXTENSION").toUpperCase();
    if (!["SELENIUM", "EXTENSION"].includes(executor)) throw new Error("Bộ thực thi Etsy Spy không hợp lệ");
    if(scanScope==='KEYWORD_DISCOVERY'&&executor!=='EXTENSION')throw new Error('Khám phá keyword dùng Companion trong Chrome.');
    const job = {
      jobId, status: "RUNNING", keyword, scanScope, shopTarget, listingTarget, shopSort, shopSalesGroup: salesGroup, executor, createdAt: now, updatedAt: now,
      keywordSeeds:pendingSeeds,cachedSeeds:seeds.length-pendingSeeds.length,
      scheduleId: clean(payload.scheduleId, 80) || null,
      scheduleCycleId: clean(payload.scheduleCycleId, 80) || null,
      scheduleStepId: clean(payload.scheduleStepId, 80) || null,
      message: scanScope === "ALL_TRACKED" ? "Đang cập nhật toàn bộ shop đã theo dõi"
        : scanScope === "EXISTING_LISTINGS" ? "Đang rà soát các ứng viên hiện có"
          : scanScope === "SEARCH_RESULTS" ? `Đang quét trực tiếp kết quả “${keyword}”`
            : `Đang khám phá shop từ “${keyword}”`,
      progress: { stage: "STARTING", discoveredShops: 0, trackedShops: this.store.trackedShops().length, scannedShops: 0, candidates: 0, refreshedListings: 0, notInRecentPages: 0, failedRefreshes: 0 },
      result: null, error: null,
      pendingShops: new Map(),
      acceptedCandidatesByShop: new Map(),
      processedEvents: new Set(),
      collectedListings: new Map(),
      refreshedListingIds: new Set(),
      browserCheckpoint: {},
      detailProbeLimit:Math.max(0,Math.min(60,Math.trunc(Number(payload.detailProbeLimit ?? 10)))),
      scanInput: { trackedShops, existingListings:selectedListings, filters: this.store.filters() },
    };
    this.jobs.set(jobId, job);
    if(scanScope==='KEYWORD_DISCOVERY'&&!pendingSeeds.length){job.status='COMPLETED';job.message=`Đã dùng cache 24 giờ cho ${seeds.length} keyword; không tải trang Etsy.`;this.#saveJobs();return this.publicJob(job);}
    if (executor === "EXTENSION") {
      // Freeze the input list and filters so recovery does not silently switch
      // to a different shop/listing set after incremental library updates.
      job.message = "Đang chờ Companion mở Etsy trong Chrome hiện tại";
      job.progress.stage = "WAITING_FOR_COMPANION";
      this.#saveJobs();
      return this.publicJob(job);
    }
    const worker = this.spawnWorker({
      keyword,
      scanScope,
      searchPages: 3,
      shopPages: 3,
      shopTarget: job.shopTarget,
      listingTarget: job.listingTarget,
      shopSort: job.shopSort,
      detailProbeLimit:job.detailProbeLimit ?? 10,
      trackedShops,
      existingListings:selectedListings,
      filters: this.store.filters(),
      headless: Boolean(payload.headless),
    }, (event) => this.#handleEvent(jobId, event), (error) => this.#finishProcess(jobId, error));
    job.worker = worker;
    return this.publicJob(job);
  }

  extensionJobConfig(jobId) {
    const job = this.jobs.get(String(jobId));
    if (!job) throw new Error("Etsy Spy job not found");
    if (job.executor !== "EXTENSION") throw new Error("Job này không thuộc Companion");
    if (TERMINAL.has(job.status)) throw new Error(`Etsy Spy job đã ${job.status.toLowerCase()}`);
    const existingListings = this.store.snapshot().listings
      .sort((left, right) => Number(isEtsyProductImageUrl(left.imageUrl)) - Number(isEtsyProductImageUrl(right.imageUrl)));
    const settings = this.settingsStore?.load() ?? {};
    return {
      jobId: job.jobId,
      backgroundBrowserWorkers: settings.backgroundBrowserWorkers !== false,
      etsyPacing: settings.etsyPacing,
      keyword: job.keyword,
      scanScope: job.scanScope,
      keywordSeeds:job.keywordSeeds,
      searchPages: 3,
      shopPages: 3,
      shopTarget: job.shopTarget,
      listingTarget: job.listingTarget,
      shopSort: job.shopSort,
      trackedShops: job.scanInput?.trackedShops ?? this.store.trackedShops(),
      existingListings: job.scanInput?.existingListings ?? existingListings,
      detailProbeLimit:job.detailProbeLimit ?? 10,
      filters: job.scanInput?.filters ?? this.store.filters(),
      resumeCheckpoint: structuredClone(job.browserCheckpoint ?? {}),
      collectedListings: [...job.collectedListings.values()],
      refreshedListingIds: [...job.refreshedListingIds],
    };
  }

  handleExtensionEvent(jobId, event = {}) {
    const job = this.jobs.get(String(jobId));
    if (!job) throw new Error("Etsy Spy job not found");
    if (job.executor !== "EXTENSION") throw new Error("Job này không thuộc Companion");
    this.#handleEvent(job.jobId, event);
    return this.publicJob(job);
  }

  getJob(jobId) {
    const job = this.jobs.get(String(jobId));
    if (!job) throw new Error("Etsy Spy job not found");
    return this.publicJob(job);
  }

  latestJob() {
    const job = [...this.jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return job ? this.publicJob(job) : null;
  }

  claimableJob() {
    const job = [...this.jobs.values()].find((item) => item.executor === "EXTENSION" && !TERMINAL.has(item.status));
    return job ? { jobId: job.jobId, scheduleId: job.scheduleId, cycleId: job.scheduleCycleId } : null;
  }

  resumeJob(jobId) {
    const job = this.jobs.get(String(jobId));
    if (!job || job.executor !== "EXTENSION") throw new Error("Không tìm thấy lượt Etsy có thể khôi phục");
    if (["COMPLETED", "CANCELLED"].includes(job.status)) throw new Error("Lượt đã hoàn tất hoặc đã chủ động hủy; hãy tạo lượt quét mới");
    if ([...this.jobs.values()].some((other) => other.jobId !== job.jobId && !TERMINAL.has(other.status))) throw new Error("Một lượt Etsy khác đang chạy");
    job.status = "RUNNING";
    job.message = "Đang khôi phục Etsy từ mốc đã lưu; hãy bảo đảm trang không còn yêu cầu xác minh";
    job.progress.stage = "WAITING_FOR_COMPANION";
    job.error = null;
    job.updatedAt = new Date().toISOString();
    this.#saveJobs();
    return this.publicJob(job);
  }

  cancelJob(jobId) {
    const job = this.jobs.get(String(jobId));
    if (!job) throw new Error("Etsy Spy job not found");
    if (!TERMINAL.has(job.status)) {
      job.worker?.cancel?.();
      job.status = "CANCELLED";
      job.message = "Đã dừng lượt Etsy Spy";
      job.updatedAt = new Date().toISOString();
      this.#saveJobs();
    }
    return this.publicJob(job);
  }

  library() {
    return this.store.snapshot();
  }

  deleteListings(ids) {
    return this.store.deleteListings(ids);
  }

  deleteShops(names) {
    return this.store.deleteShops(names);
  }

  importShops(input) {
    return this.store.importShops(input);
  }

  updateFilters(value) {
    const running = [...this.jobs.values()].some((job) => !TERMINAL.has(job.status));
    if (running) throw new Error("Hãy chờ lượt Etsy Spy hiện tại hoàn tất rồi mới lưu bộ lọc.");
    return this.store.updateFilters(value);
  }

  async candidates(ids = []) {
    const listings = this.store.selectedListings(ids);
    if (!listings.length) return { run: { inputType: "keyword", totalDiscovered: 0, uniqueCandidates: 0 }, summary: { byDecision: {}, shortlistIds: [] }, candidates: [] };
    const result = await this.engine.discover({
      input: { type: "keyword", value: "Etsy Spy library", items: listings },
      context: { marketplace: "etsy", locale: "en-US", query: "Etsy Spy library" },
    });
    const sourceById = new Map(listings.map((item) => [String(item.listingId), item]));
    result.candidates = result.candidates.map((candidate) => {
      const listing = sourceById.get(String(candidate.source.productId));
      return {
        ...candidate,
        referenceScore: {
          score: Math.min(100, Math.max(1, interestScore(listing))),
          kind: "ETSY_LIVE_INTEREST",
          breakdown: {
            views24h: Math.min(1, (Number(listing?.views24h) || 0) / 100),
            carts: Math.min(1, (Number(listing?.carts) || 0) / 50),
            sales24h: Math.min(1, (Number(listing?.sales24h) || 0) / 20),
            sourceCompleteness: [listing?.productUrl, listing?.imageUrl, listing?.title, listing?.shopName].filter(Boolean).length / 4,
          },
          reasons: listing?.interestSignals ?? [],
          label: "ETSY INTEREST — tín hiệu hiện tại",
        },
      };
    });
    return result;
  }

  publicJob(job) {
    const { worker, pendingShops, acceptedCandidatesByShop, processedEvents, collectedListings, refreshedListingIds, scanInput, browserCheckpoint, ...safe } = job;
    return structuredClone({ ...safe, recoverable: job.executor === "EXTENSION" && ["BLOCKED", "FAILED"].includes(job.status), checkpointSavedAt: job.checkpointSavedAt ?? null });
  }

  #handleEvent(jobId, event) {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL.has(job.status)) return;
    const identity = event.listingId || event.listing?.listingId || event.listing?.productUrl || event.shopName || event.seed;
    const key = identity && ["candidate", "filtered", "no_interest", "listing_refresh", "shop_complete", "keywords"].includes(event.type)
      ? `${event.type}:${String(identity).toLowerCase()}` : null;
    if (key && job.processedEvents.has(key)) return;
    this.#applyEvent(jobId, event);
    if (key) job.processedEvents.add(key);
    if (event.type === "candidate") job.collectedListings.set(String(identity), event.listing);
    if (event.type === "listing_refresh") job.refreshedListingIds.add(String(identity));
    if (event.type === "checkpoint") {
      job.browserCheckpoint = structuredClone(event.checkpoint ?? {});
      job.checkpointSavedAt = new Date().toISOString();
    }
    // Heartbeats do not change progress and should not rewrite a large journal.
    if (event.type !== "keepalive") this.#saveJobs();
  }

  #applyEvent(jobId, event) {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL.has(job.status)) return;
    job.updatedAt = new Date().toISOString();
    if(event.type==='keywords'&&job.scanScope==='KEYWORD_DISCOVERY') {
      const seed=clean(event.seed,200).toLowerCase();
      if(!job.keywordSeeds.includes(seed))throw new Error('Keyword không thuộc đầu vào đã lưu');
      const values=(event.keywords||[]).slice(0,20).filter(x=>x.source==='ETSY_RELATED').map(x=>({...x,seed}));
      this.keywordStore.observe(seed,values);
      job.progress.discoveredKeywords=(job.progress.discoveredKeywords||0)+values.length;return;
    }
    if (event.type === "shops") {
      for (const shop of event.shops ?? []) {
        const name = clean(shop?.shopName, 120).toLowerCase();
        if (name) job.pendingShops.set(name, shop);
      }
      job.progress.discoveredShops = job.pendingShops.size;
      job.progress.trackedShops = this.store.snapshot().stats.shops;
      return;
    }
    if (event.type === "shop_metadata") {
      const shopName = clean(event.shop?.shopName, 120);
      const key = shopName.toLowerCase();
      const expected = job.pendingShops.get(key) || job.scanInput?.trackedShops?.find((shop) => shop.shopName.toLowerCase() === key);
      if (!expected) return;
      const merged = { ...expected, ...event.shop, shopName: expected.shopName };
      job.pendingShops.set(key, merged);
      if (this.store.trackedShops().some((shop) => shop.shopName.toLowerCase() === key)) this.store.upsertShops([merged]);
      return;
    }
    if (event.type === "candidate") {
      const decision = isEtsyListingAllowed(event.listing, this.store.filters());
      if (!decision.allowed) {
        recordFilteredListing(job, decision, event.listing);
        return;
      }
      const before=this.store.snapshot(), id=String(event.listing?.listingId);
      if(before.archivedListings?.some(x=>String(x.listingId)===id && x.workflowStatus==='IGNORED')) {
        recordFilteredListing(job,{category:'USER_IGNORED',term:'bỏ qua thủ công',matchedField:'listingId',evidence:id},event.listing); return;
      }
      const existed=[...before.listings,...(before.archivedListings||[])].some(x=>String(x.listingId)===id);
      const after=this.store.upsertListings([event.listing]);
      if(![...after.listings,...after.archivedListings].some(x=>String(x.listingId)===id)) {
        recordFilteredListing(job,{category:'INVALID_LISTING',term:'missing listing URL/image',matchedField:'imageUrl',evidence:event.listing?.imageUrl},event.listing);return;
      }
      job.progress[existed?'updatedCandidates':'newCandidates']=(job.progress[existed?'updatedCandidates':'newCandidates']||0)+1;
      const shopName = clean(event.listing?.shopName, 120);
      if (job.scanScope !== "SEARCH_RESULTS") {
        const pendingShop = job.pendingShops.get(shopName.toLowerCase());
        this.store.upsertShops([pendingShop || { shopName, shopUrl: event.listing?.shopUrl, sourceQuery: event.listing?.sourceQuery }]);
        const shopKey = shopName.toLowerCase();
        job.acceptedCandidatesByShop.set(shopKey, (job.acceptedCandidatesByShop.get(shopKey) ?? 0) + 1);
      }
      job.progress.candidates += 1;
      return;
    }
    if (event.type === "filtered") {
      recordFilteredListing(job, event.decision ?? {}, event.listing ?? {});
      return;
    }
    if (event.type === "no_interest") {
      job.progress.noInterestListings = (Number(job.progress.noInterestListings) || 0) + 1;
      job.progress.noInterestExamples = [...(job.progress.noInterestExamples ?? []), {
        listingId: clean(event.listing?.listingId, 40),
        title: clean(event.listing?.title, 180),
        evidence: clean(event.evidence, 600),
      }].slice(-8);
      return;
    }
    if (event.type === "listing_refresh") {
      const status = clean(event.status, 80).toUpperCase() || "ERROR";
      const refreshed = this.store.refreshListing(event.listingId, event.listing, { status });
      if (status === "OK" && refreshed.found) {
        job.progress.refreshedListings = (Number(job.progress.refreshedListings) || 0) + 1;
        if (refreshed.removed) job.progress.removedListings = (Number(job.progress.removedListings) || 0) + 1;
      } else if (status === "NOT_IN_RECENT_STOREFRONT_PAGES") {
        job.progress.notInRecentPages = (Number(job.progress.notInRecentPages) || 0) + 1;
      } else {
        job.progress.failedRefreshes = (Number(job.progress.failedRefreshes) || 0) + 1;
      }
      return;
    }
    if (event.type === "shop_complete") {
      job.progress.uninspectedListings=(job.progress.uninspectedListings||0)+(Number(event.uninspected)||0);
      const shopName = clean(event.shopName, 120);
      // The browser reports listings with a live-interest signal before the
      // server's trademark/product filters run. Only accepted candidates may
      // keep a shop in the followed list or contribute to its displayed count.
      const listingCount = job.acceptedCandidatesByShop.get(shopName.toLowerCase()) ?? 0;
      const scanStatus = clean(event.status, 80).toUpperCase() || "ERROR";
      const pendingShop = job.pendingShops.get(shopName.toLowerCase());
      if (listingCount > 0 && pendingShop) this.store.upsertShops([pendingShop]);
      const completion = this.store.completeShopScan(shopName, { listingCount, status: scanStatus });
      if (completion.removed) job.progress.removedEmptyShops = (Number(job.progress.removedEmptyShops) || 0) + 1;
      job.progress.scannedShops = Math.max(job.progress.scannedShops, Number(event.shopIndex) || 0);
      job.progress.shopTotal = Number(event.shopTotal) || job.progress.shopTotal;
      job.progress.trackedShops = completion.snapshot.stats.shops;
      return;
    }
    if (event.type === "filtered") {
      job.progress.filteredListings = (Number(job.progress.filteredListings) || 0) + 1;
      const category = clean(event.category, 80);
      job.progress.filteredByCategory = { ...(job.progress.filteredByCategory ?? {}) };
      job.progress.filteredByCategory[category] = (Number(job.progress.filteredByCategory[category]) || 0) + 1;
      return;
    }
    if (event.type === "progress") {
      job.message = clean(event.message, 500) || job.message;
      job.progress = { ...job.progress, ...event };
      delete job.progress.type;
      return;
    }
    if (event.type === "complete") {
      const result = event.result ?? {};
      // Candidate events already persisted incrementally. Only import missing
      // final records (legacy collector), without resetting observation dates.
      if(!['EXISTING_LISTINGS','KEYWORD_DISCOVERY'].includes(job.scanScope)) {
        const ids=new Set(job.collectedListings.keys());this.store.upsertListings((result.listings??[]).filter(x=>!ids.has(String(x.listingId))));
      }
      const snapshot = this.store.snapshot();
      job.result = result;
      job.status = result.status === "OK" ? "COMPLETED" : result.status === "BLOCKED" ? "BLOCKED" : "FAILED";
      const botChallenge = (result.statuses ?? []).some((item) => String(item?.status || "").toUpperCase() === "BOT_CHALLENGE");
      job.message = job.status === "COMPLETED"
        ? job.scanScope === "EXISTING_LISTINGS"
          ? `Hoàn tất rà soát storefront · cập nhật ${job.progress.refreshedListings ?? 0}/${result.requestedListings ?? 0} ứng viên${Number(job.progress.notInRecentPages) ? ` · ${job.progress.notInRecentPages} mẫu ngoài 3 trang gần nhất` : ""}`
          : job.scanScope === "SEARCH_RESULTS"
            ? `Hoàn tất quét kết quả keyword · đã kiểm tra ${job.progress.inspectedListings ?? 0} listing · lưu ${job.progress.candidates ?? 0} candidate hợp lệ`
          : job.scanScope === "ALL_TRACKED"
            ? `Hoàn tất cập nhật shop · đã quét ${job.progress.scannedShops ?? 0}/${result.trackedShopCount ?? job.progress.shopTotal ?? 0} shop · lưu ${job.progress.candidates ?? 0} candidate hợp lệ`
            : Number(job.progress.scannedShops) > 0
              ? `Hoàn tất khám phá · đã quét ${job.progress.scannedShops} shop tìm được · lưu ${job.progress.candidates ?? 0} candidate hợp lệ`
              : `Không tìm được tên shop từ kết quả “${job.keyword}” · ${snapshot.stats.shops} shop đang theo dõi chưa được cập nhật`
        : job.status === "BLOCKED"
          ? result.pauseReason === "EMPTY_PAGE" ? clean(result.error, 500)
          : botChallenge
            ? "Etsy tạm chặn phiên tự động (DataDome); dữ liệu cũ được giữ nguyên, không ghi đè views/carts"
            : "Etsy yêu cầu xác minh; dữ liệu đã thu thập trước đó vẫn được lưu"
          : clean(result.error, 500) || "Etsy Spy thất bại";
      job.error = result.error ?? null;
      if(job.status==='COMPLETED'&&job.scanScope==='KEYWORD_DISCOVERY')job.message=`Hoàn tất khám phá ${job.keywordSeeds.length} keyword · ${job.progress.discoveredKeywords||0} gợi ý Etsy · ${job.cachedSeeds||0} nguồn dùng cache`;
      if(job.status==='COMPLETED'&&['DISCOVERED','SEARCH_RESULTS'].includes(job.scanScope))this.keywordStore.recordScan(job.keyword,job.progress.newCandidates);
      if(job.status==='COMPLETED'&&job.scanScope!=='KEYWORD_DISCOVERY')job.message+=` · mới ${job.progress.newCandidates||0} · cập nhật ${job.progress.updatedCandidates||job.progress.refreshedListings||0} · lọc ${job.progress.filteredListings||0}`;
    }
  }

  #finishProcess(jobId, error) {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL.has(job.status)) return;
    job.status = error ? "FAILED" : "COMPLETED";
    job.error = error?.message ?? null;
    job.message = error ? clean(error.message, 500) : "Hoàn tất Etsy Spy";
    job.updatedAt = new Date().toISOString();
    this.#saveJobs();
  }

  #saveJobs() {
    if (!this.jobsPath) return;
    if (this.jobJournalError) throw new Error(this.jobJournalError);
    mkdirSync(this.store.directory, { recursive: true });
    const jobs = [...this.jobs.values()].slice(-30).map(({ worker, pendingShops, acceptedCandidatesByShop, processedEvents, collectedListings, refreshedListingIds, ...job }) => ({
      ...job, pendingShops: [...pendingShops], acceptedCandidatesByShop: [...acceptedCandidatesByShop],
      processedEvents: [...processedEvents], collectedListings: [...collectedListings], refreshedListingIds: [...refreshedListingIds],
      ...(["COMPLETED", "CANCELLED"].includes(job.status) ? { scanInput: null, browserCheckpoint: {}, collectedListings: [], processedEvents: [], pendingShops: [], acceptedCandidatesByShop: [], refreshedListingIds: [] } : {}),
    }));
    writeFileSync(`${this.jobsPath}.tmp`, JSON.stringify({ version: 1, jobs }), "utf8");
    renameSync(`${this.jobsPath}.tmp`, this.jobsPath);
  }

  #restoreJobs() {
    if (!this.jobsPath || !existsSync(this.jobsPath)) return;
    let data;
    try {
      data = JSON.parse(readFileSync(this.jobsPath, "utf8"));
      if (data.version !== 1 || !Array.isArray(data.jobs)) throw new Error("invalid journal");
    } catch {
      // Preserve the broken file; do not kill the shared Bodong server or
      // overwrite a recovery journal whose contents could still be salvaged.
      this.jobJournalError = `Không đọc được nhật ký Etsy tại ${this.jobsPath}; file được giữ nguyên, cần kiểm tra trước khi tạo lượt mới`;
      console.warn(this.jobJournalError);
      return;
    }
    for (const value of data.jobs) {
      const job = { ...value, pendingShops: new Map(value.pendingShops ?? []), acceptedCandidatesByShop: new Map(value.acceptedCandidatesByShop ?? []),
        processedEvents: new Set(value.processedEvents ?? []), collectedListings: new Map(value.collectedListings ?? []), refreshedListingIds: new Set(value.refreshedListingIds ?? []) };
      if (!TERMINAL.has(job.status)) {
        job.status = job.executor === "EXTENSION" ? "RUNNING" : "FAILED";
        job.message = job.executor === "EXTENSION" ? "Chờ Companion khôi phục lượt Etsy sau gián đoạn" : "Collector bị ngắt khi server khởi động lại";
      }
      this.jobs.set(job.jobId, job);
    }
  }
}

export function spawnEtsyWorker(config, onEvent, onClose) {
  const child = spawn("python", [workerPath], { windowsHide: false, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try { onEvent(JSON.parse(line)); }
      catch { /* Ignore driver noise; final process state still reports errors. */ }
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.on("error", (error) => onClose(error));
  child.on("close", (code) => {
    if (buffer.trim()) {
      try { onEvent(JSON.parse(buffer)); } catch { /* ignore */ }
    }
    onClose(code === 0 ? null : new Error(stderr.trim().slice(-800) || `Etsy collector exited with code ${code}`));
  });
  child.stdin.end(JSON.stringify(config));
  return { cancel: () => terminateWorkerTree(child) };
}

function terminateWorkerTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.unref();
  } else child.kill("SIGKILL");
}

function clean(value, maximum) {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, maximum);
}

function normalizeShopTarget(value) {
  return Math.max(1, Math.min(30, Math.trunc(Number(value) || 8)));
}

function normalizeListingTarget(value) {
  return Math.max(1, Math.min(100, Math.trunc(Number(value) || 30)));
}

function normalizeShopSort(value) {
  return String(value || "").toLowerCase() === "custom" ? "custom" : "date_desc";
}

function recordFilteredListing(job, decision = {}, listing = {}) {
  const category = clean(decision.category || "FILTERED", 80) || "FILTERED";
  const term = clean(decision.term || "khác", 120) || "khác";
  job.progress.filteredListings = (Number(job.progress.filteredListings) || 0) + 1;
  job.progress.filteredByCategory = { ...(job.progress.filteredByCategory ?? {}) };
  job.progress.filteredByCategory[category] = (Number(job.progress.filteredByCategory[category]) || 0) + 1;
  job.progress.filteredByTerm = { ...(job.progress.filteredByTerm ?? {}) };
  job.progress.filteredByTerm[term] = (Number(job.progress.filteredByTerm[term]) || 0) + 1;
  job.progress.filteredExamples = [...(job.progress.filteredExamples ?? []), {
    listingId: clean(listing.listingId, 40),
    title: clean(listing.title, 180),
    category,
    term,
    matchedField:decision.matchedField || null, evidence:decision.evidence || null, policyVersion:decision.policyVersion || null,
  }].slice(-100);
}
