import { browserWorkers } from "./browser-worker.js";
import { EtsyNavigationPacer } from "./etsy-pacing.js";
import { parseShopTotalSales } from "./etsy-shop-sales.js";
import { evaluateEtsyListing } from './etsy-listing-policy.js';
import {extractEtsyRelatedSearches} from './etsy-keyword-reader.js';

const ETSY_ORIGIN = "https://www.etsy.com";
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"]);
const DEFAULT_DISCOVERY_TARGET_SHOPS = 8;
const MIN_NAVIGATION_INTERVAL_MS = 3500;
const NAVIGATION_COMPLETE_TIMEOUT_MS = 45_000;
const activeJobs = new Map();
const navigationPacers = new Map();
let lastNavigationStartedAt = 0;

export function isEtsyTransportError(error) {
  return ["TypeError", "TimeoutError", "AbortError"].includes(error?.name) || Number(error?.status) >= 500
    || /failed to fetch|network error|networkerror|fetch failed|connection refused/i.test(error?.message || "");
}

export async function sendEtsyEvent(bridgeFetch, jobId, event, sleep = delay) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await bridgeFetch(`/v1/etsy/extension/jobs/${encodeURIComponent(jobId)}/events`, { method: "POST", body: event }); }
    catch (error) {
      if (!isEtsyTransportError(error) || attempt >= 2) throw error;
      await sleep((attempt + 1) * 1000);
    }
  }
}

export function startEtsyBrowserJob(jobId, bridgeFetch) {
  const id = String(jobId || "").trim();
  if (!id) throw new Error("Thiếu Etsy Spy job ID");
  if (activeJobs.has(id)) return activeJobs.get(id);
  const task = runEtsyBrowserJob(id, bridgeFetch)
    .finally(() => activeJobs.delete(id));
  activeJobs.set(id, task);
  return task;
}

async function runEtsyBrowserJob(jobId, bridgeFetch) {
  const config = await bridgeFetch(`/v1/etsy/extension/jobs/${encodeURIComponent(jobId)}/config`);
  let scanProgress = { stage: "STARTING", message: "Đang chuẩn bị quét Etsy" };
  const send = async (event) => {
    if (event.type === "progress" && event.stage && event.stage !== "PACING_WAIT") scanProgress = { ...event };
    const job = await sendEtsyEvent(bridgeFetch, jobId, event);
    if (TERMINAL.has(job.status) && event.type !== "complete") throw new Error(`Etsy Spy job đã ${String(job.status).toLowerCase()}`);
    return job;
  };
  const statuses = [];
  const collected = new Map((config.collectedListings ?? []).map((item) => [String(item.listingId), item]));
  let workerTabId = null;
  const pacer = new EtsyNavigationPacer({
    storage: chrome.storage.local,
    settings: config.etsyPacing,
    onCheck: () => send({ type: "keepalive" }),
    onWait: (pacing) => send({ type: "progress", stage: "PACING_WAIT", pacing,
      message: pacing.reason === "BATCH_BREAK"
        ? `Đang nghỉ sau ${pacing.pagesSinceBreak} trang Etsy · còn ${pacing.remainingSeconds} giây · tiếp tục lúc ${new Date(pacing.resumeAt).toLocaleTimeString("vi-VN")}`
        : `Giãn cách trước trang Etsy tiếp theo · còn ${pacing.remainingSeconds} giây`,
    }),
    onResume: () => send({ ...scanProgress, type: "progress", pacing: null }),
  });
  try {
    if (!(await browserWorkers().get("etsy"))) await pacer.beforeNavigation();
    const tab = await browserWorkers().ensure("etsy", { background: config.backgroundBrowserWorkers !== false });
    workerTabId = tab.id;
    navigationPacers.set(tab.id, pacer);
    await send({ type: "progress", workerTabId: tab.id, workerWindowId: tab.windowId,
      backgroundBrowserWorkers: config.backgroundBrowserWorkers !== false });
    if(config.scanScope==='KEYWORD_DISCOVERY') {
      const seeds=config.keywordSeeds||[];
      for(let i=config.resumeCheckpoint?.keywordIndex||0;i<seeds.length;i++) {
        await send({type:'progress',stage:'KEYWORD_DISCOVERY',message:`Khám phá related search ${i+1}/${seeds.length}: ${seeds[i]}`});
        const url=new URL('/search',ETSY_ORIGIN);url.searchParams.set('q',seeds[i]);
        const snapshot=await navigateAndRead(tab.id,url.href);assertReadable(snapshot);
        const results=await chrome.scripting.executeScript({target:{tabId:tab.id},func:extractEtsyRelatedSearches});
        await send({type:'keywords',seed:seeds[i],keywords:results[0]?.result||[]});
        await saveScanCheckpoint(config,send,{keywordIndex:i+1});
      }
    } else if (config.scanScope === "EXISTING_LISTINGS") {
      await refreshExisting(tab.id, config, send, statuses);
    } else if (config.scanScope === "SEARCH_RESULTS") {
      await scanSearchResults(tab.id, config, send, statuses, collected);
    } else {
      let shops = Array.isArray(config.trackedShops) ? config.trackedShops : [];
      if (config.scanScope === "DISCOVERED") shops = await discoverShops(tab.id, config, send, statuses);
      await scanShops(tab.id, shops, config, send, statuses, collected);
    }
    await send({ type: "complete", result: {
      status: "OK",
      listings: [...collected.values()],
      requestedListings: config.existingListings?.length ?? 0,
      trackedShopCount: config.trackedShops?.length ?? 0,
      statuses,
    } });
    await closeEtsyTab(tab.id);
    return { ok: true, jobId, tabId: tab.id };
  } catch (error) {
    // Keep the durable server job RUNNING on temporary bridge failure. The
    // 30-second alarm can reattach to its checkpoint, including manual scans.
    if (isEtsyTransportError(error)) throw error;
    const blocked = ["ETSY_VERIFICATION_REQUIRED", "ETSY_PAGE_NEEDS_REVIEW"].includes(error?.code);
    const needsReview = error?.code === "ETSY_PAGE_NEEDS_REVIEW";
    await send({ type: "complete", result: {
      status: blocked ? "BLOCKED" : "FAILED",
      pauseReason: needsReview ? "EMPTY_PAGE" : blocked ? "VERIFICATION" : null,
      verification: error?.verification ?? null,
      error: needsReview ? "Trang Etsy vẫn trống hoặc chưa đọc được. Lượt quét đã tạm dừng; hãy mở cửa sổ Etsy kiểm tra việc tải trang hoặc yêu cầu xác minh rồi tiếp tục."
        : blocked
        ? "Etsy yêu cầu xác minh trong tab Chrome. Hoàn tất xác minh rồi chạy lại; dữ liệu cũ vẫn được giữ nguyên."
        : String(error?.message || error),
      listings: [...collected.values()],
      requestedListings: config.existingListings?.length ?? 0,
      statuses: [...statuses, { stage: "COMPANION", status: blocked ? "CAPTCHA" : "ERROR" }],
    } }).catch(() => {});
    throw error;
  } finally {
    if (workerTabId !== null && navigationPacers.get(workerTabId) === pacer) navigationPacers.delete(workerTabId);
  }
}

async function saveScanCheckpoint(config, send, patch) {
  config.resumeCheckpoint = { ...(config.resumeCheckpoint ?? {}), ...patch };
  await send({ type: "checkpoint", checkpoint: config.resumeCheckpoint });
}

async function scanSearchResults(tabId, config, send, statuses, collected) {
  const pages = Math.max(1, Math.min(3, Number(config.searchPages) || 3));
  const target = Math.max(1, Math.min(100, Math.trunc(Number(config.listingTarget) || 30)));
  const saved = config.resumeCheckpoint?.searchResults ?? {};
  const searchCards = new Map(saved.cards ?? []);
  const seenSearchIds = new Set(saved.seenIds ?? []);
  const save = (page, detailIndex = 0) => saveScanCheckpoint(config, send, { searchResults: { page, cards: [...searchCards], seenIds: [...seenSearchIds], detailIndex } });
  for (let page = (saved.page ?? 0) + 1; page <= pages && searchCards.size < target; page += 1) {
    await send({ type: "progress", stage: "SEARCH_RESULTS", page, pages, listingTotal: target,
      message: `Đang lấy listing từ trang tìm kiếm Etsy ${page}/${pages} · ${searchCards.size}/${target}` });
    const url = new URL("/search", ETSY_ORIGIN);
    url.searchParams.set("q", config.keyword);
    if (page > 1) url.searchParams.set("page", String(page));
    const snapshot = await navigateAndRead(tabId, url.href);
    assertReadable(snapshot);
    let rank = 0;
    for (const card of snapshot.cards) {
      const id = listingId(card.href);
      if (!id || seenSearchIds.has(id)) continue;
      seenSearchIds.add(id);
      rank += 1;
      const candidate = { ...card, searchPage: page, searchRank: rank };
      const preview = listingFromCard(candidate, {
        name: shopNameFromCard(candidate), sourceQuery: config.keyword, page, rank, interest: parseInterest(candidate.text),
      });
      const decision = listingFilterDecision(preview, config.filters);
      if (!decision.allowed) {
        await send({ type: "filtered", decision, listing: preview });
        continue;
      }
      searchCards.set(id, candidate);
      if (searchCards.size >= target) break;
    }
    statuses.push({ stage: "SEARCH_RESULTS", page, status: "OK", cards: snapshot.cards.length, uniqueListings: searchCards.size });
    await save(page);
  }

  const cards = [...searchCards.values()].slice(0, target);
  for (let index = saved.detailIndex ?? 0; index < cards.length; index += 1) {
    const card = cards[index];
    await send({ type: "progress", stage: "SEARCH_RESULT_DETAIL", listingIndex: index + 1, listingTotal: cards.length,
      inspectedListings: index, message: `Đang kiểm tra listing tìm kiếm ${index + 1}/${cards.length}` });
    const detail = await navigateAndRead(tabId, card.href);
    assertReadable(detail);
    const name = validShopName(detail.detail?.shopName) ? clean(detail.detail.shopName) : shopNameFromCard(card);
    const base = listingFromCard(card, {
      name,
      sourceQuery: config.keyword,
      page: card.searchPage,
      rank: card.searchRank,
      interest: parseInterest(card.text),
    });
    const merged = { ...mergeDetail(base, detail, true), discoveryMode: "SEARCH_RESULTS" };
    if (hasInterest(merged)) {
      collected.set(merged.listingId, merged);
      await send({ type: "candidate", listing: merged });
    } else await send({ type: "no_interest", listing: merged, evidence: interestEvidence(`${card.text} ${detail.body}`) });
    await send({ type: "progress", stage: "SEARCH_RESULT_DETAIL", listingIndex: index + 1, listingTotal: cards.length,
      inspectedListings: index + 1, message: `Đã kiểm tra listing tìm kiếm ${index + 1}/${cards.length}` });
    await save(config.resumeCheckpoint.searchResults?.page ?? pages, index + 1);
  }
  statuses.push({ stage: "SEARCH_RESULT_DETAIL", status: "OK", inspected: cards.length, matchedInterest: collected.size });
}

async function discoverShops(tabId, config, send, statuses) {
  const saved = config.resumeCheckpoint?.discovery ?? {};
  const shops = new Map(saved.shops ?? []);
  const unresolved = new Map(saved.unresolved ?? []);
  const save = (page, detailIndex = 0) => saveScanCheckpoint(config, send, { discovery: { page, shops: [...shops], unresolved: [...unresolved], detailIndex } });
  const targetShops = Math.max(1, Math.min(30, Math.trunc(Number(config.shopTarget) || DEFAULT_DISCOVERY_TARGET_SHOPS)));
  const detailProbeLimit = Math.min(60, Math.max(targetShops, targetShops * 2));
  const pages = Math.max(1, Math.min(3, Number(config.searchPages) || 3));
  for (let page = (saved.page ?? 0) + 1; page <= pages && shops.size < targetShops; page += 1) {
    await send({ type: "progress", stage: "SEARCH", page, pages, message: `Đang đọc trang tìm kiếm Etsy ${page}/${pages} trong Chrome` });
    const url = new URL("/search", ETSY_ORIGIN);
    url.searchParams.set("q", config.keyword);
    if (page > 1) url.searchParams.set("page", String(page));
    const snapshot = await navigateAndRead(tabId, url.href);
    assertReadable(snapshot);
    const pageShops = [];
    for (const card of snapshot.cards) {
      if (shops.size >= targetShops) break;
      const name = shopNameFromCard(card);
      if (!name) {
        const id = listingId(card.href);
        if (id && !unresolved.has(id)) unresolved.set(id, card);
        continue;
      }
      const key = name.toLowerCase();
      const item = {
        shopName: name,
        shopUrl: `${ETSY_ORIGIN}/shop/${encodeURIComponent(name)}`,
        sourceQuery: config.keyword,
        discoveredFrom: canonicalListingUrl(card.href),
        searchPage: page,
      };
      if (!shops.has(key)) shops.set(key, item);
      pageShops.push(item);
    }
    await send({ type: "shops", shops: pageShops });
    statuses.push({ stage: "SEARCH", page, status: "OK", cards: snapshot.cards.length, uniqueShops: shops.size });
    await save(page);
    if (shops.size >= targetShops) break;
  }
  if (shops.size < targetShops && unresolved.size) {
    let inspected = 0;
    for (const card of unresolved.values()) {
      if (shops.size >= targetShops || inspected >= detailProbeLimit) break;
      inspected += 1;
      if (inspected <= (saved.detailIndex ?? 0)) continue;
      await send({ type: "progress", stage: "SEARCH_SHOP_DETAIL", listingIndex: inspected,
        listingTotal: Math.min(unresolved.size, detailProbeLimit),
        message: `Đang nhận diện seller từ listing đại diện ${inspected}/${Math.min(unresolved.size, detailProbeLimit)} · mục tiêu ${shops.size}/${targetShops} shop` });
      const detail = await navigateAndRead(tabId, card.href);
      assertReadable(detail);
      const name = validShopName(detail.detail?.shopName) ? clean(detail.detail.shopName) : "";
      if (!name) { await save(config.resumeCheckpoint.discovery?.page ?? pages, inspected); continue; }
      const key = name.toLowerCase();
      const item = {
        shopName: name,
        shopUrl: detail.detail?.shopUrl || `${ETSY_ORIGIN}/shop/${encodeURIComponent(name)}`,
        sourceQuery: config.keyword,
        discoveredFrom: canonicalListingUrl(card.href),
        searchPage: null,
      };
      if (!shops.has(key)) {
        shops.set(key, item);
        await send({ type: "shops", shops: [item] });
      }
      await save(config.resumeCheckpoint.discovery?.page ?? pages, inspected);
    }
    statuses.push({ stage: "SEARCH_SHOP_DETAIL", status: "OK", inspected, targetShops, uniqueShops: shops.size });
  }
  return [...shops.values()];
}

async function scanShops(tabId, shops, config, send, statuses, collected) {
  const pages = Math.max(1, Math.min(3, Number(config.shopPages) || 3));
  const shopSort = normalizeShopSort(config.shopSort);
  const completedShops = new Set(config.resumeCheckpoint?.completedShops ?? []);
  for (let shopIndex = 0; shopIndex < shops.length; shopIndex += 1) {
    const shop = shops[shopIndex];
    const name = clean(shop.shopName);
    if (completedShops.has(name.toLowerCase())) continue;
    let listingCount = 0;
    let uninspected=0;
    for (let page = 1; page <= pages; page += 1) {
      await send({ type: "progress", stage: "SHOP", shopName: name, shopIndex: shopIndex + 1, shopTotal: shops.length, page, pages,
        message: `Đang quét ${name} · trang ${page}/${pages} · shop ${shopIndex + 1}/${shops.length}` });
      const snapshot = await navigateAndRead(tabId, shopPageUrl(name, page, shopSort));
      assertReadable(snapshot);
      if (page === 1) {
        const sales = parseShopTotalSales(snapshot.shop?.totalSalesText);
        if (sales && clean(snapshot.shop?.shopName).toLowerCase() === name.toLowerCase()) {
          await send({ type: "shop_metadata", shop: { shopName: name, ...sales } });
        }
      }
      const details = [];
      for (let rank = 0; rank < snapshot.cards.length; rank += 1) {
        const card = snapshot.cards[rank];
        const id = listingId(card.href);
        if (!id || collected.has(id)) continue;
        const interest = parseInterest(card.text);
        const item = listingFromCard(card, { name, sourceQuery: shop.sourceQuery, page, rank: rank + 1, interest });
        const decision = listingFilterDecision(item, config.filters);
        if (!decision.allowed) {
          await send({ type: "filtered", decision, listing: item });
          continue;
        }
        if (hasInterest(interest)) {
          collected.set(id, item);
          listingCount += 1;
          await send({ type: "candidate", listing: item });
        } else if (details.length < (config.detailProbeLimit ?? 10)) details.push(item);
        else uninspected++;
      }
      for (let detailIndex = 0; detailIndex < details.length; detailIndex += 1) {
        const item = details[detailIndex];
        await send({ type: "progress", stage: "LISTING", shopName: name, shopIndex: shopIndex + 1, shopTotal: shops.length,
          listingIndex: detailIndex + 1, listingTotal: details.length, message: `Đang kiểm tra tín hiệu listing ${detailIndex + 1}/${details.length} của ${name}` });
        const detail = await navigateAndRead(tabId, item.referralUrl || item.productUrl);
        assertReadable(detail);
        const merged = mergeDetail(item, detail);
        if (hasInterest(merged)) {
          collected.set(item.listingId, merged);
          listingCount += 1;
          await send({ type: "candidate", listing: merged });
        } else await send({type:'no_interest',listing:merged,evidence:interestEvidence(detail.interestText || '')});
      }
      statuses.push({ stage: "SHOP", shopName: name, page, status: "OK", cards: snapshot.cards.length });
    }
    await send({ type: "shop_complete", shopName: name, listings: listingCount, uninspected, status:uninspected?'DETAIL_LIMIT':'OK', shopIndex: shopIndex + 1, shopTotal: shops.length });
    completedShops.add(name.toLowerCase());
    await saveScanCheckpoint(config, send, { completedShops: [...completedShops] });
  }
}

async function refreshExisting(tabId, config, send, statuses) {
  const existing = Array.isArray(config.existingListings) ? config.existingListings : [];
  const groups = new Map();
  for (const item of existing) {
    const name = clean(item.shopName);
    if (!name) continue;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(item);
  }
  const processed = new Set(config.refreshedListingIds ?? []);
  const shopSort = normalizeShopSort(config.shopSort);
  let index = processed.size;
  const entries = [...groups.entries()];
  for (let shopIndex = 0; shopIndex < entries.length; shopIndex += 1) {
    const [name, items] = entries[shopIndex];
    const targets = new Map(items.map((item) => [String(item.listingId || listingId(item.productUrl)), item]));
    if ([...targets.keys()].every((id) => processed.has(id))) continue;
    for (let page = 1; page <= 3; page += 1) {
      await send({ type: "progress", stage: "EXISTING_STOREFRONT", shopName: name, shopIndex: shopIndex + 1, shopTotal: entries.length,
        page, pages: 3, listingIndex: index, listingTotal: existing.length, message: `Đang đối chiếu storefront ${name} · trang ${page}/3` });
      const snapshot = await navigateAndRead(tabId, shopPageUrl(name, page, shopSort));
      assertReadable(snapshot);
      for (let rank = 0; rank < snapshot.cards.length; rank += 1) {
        const card = snapshot.cards[rank];
        const id = listingId(card.href);
        if (!targets.has(id) || processed.has(id)) continue;
        const original = targets.get(id);
        let detail = { ...listingFromCard(card, { name, sourceQuery: original.sourceQuery, page, rank: rank + 1, interest: parseInterest(card.text) }) };
        if (!hasInterest(detail)) {
          const pageDetail = await navigateAndRead(tabId, card.href);
          assertReadable(pageDetail);
          detail = mergeDetail(detail, pageDetail);
        }
        index += 1;
        processed.add(id);
        await send({ type: "listing_refresh", listingId: id, status: "OK", source: "STOREFRONT", listing: mergeExisting(original, detail) });
      }
      statuses.push({ stage: "EXISTING_STOREFRONT", shopName: name, page, status: "OK", cards: snapshot.cards.length });
      if ([...targets.keys()].every((id) => processed.has(id))) break;
    }
  }
  for (const original of existing) {
    const id = String(original.listingId || listingId(original.productUrl));
    if (!id || processed.has(id)) continue;
    index += 1;
    await send({ type: "progress", stage: "EXISTING_LISTING", listingIndex: index, listingTotal: existing.length,
      message: `Đang đọc tín hiệu qua storefront ref ${index}/${existing.length}` });
    const url = storefrontReferralUrl(original);
    const detail = await navigateAndRead(tabId, url);
    assertReadable(detail);
    const merged = mergeDetail(original, detail, true);
    await send({ type: "listing_refresh", listingId: id, status: "OK", source: "STOREFRONT_REF", listing: mergeExisting(original, merged, true) });
    processed.add(id);
  }
}

async function closeEtsyTab(tabId) {
  await browserWorkers().close("etsy", tabId).catch(() => {});
}

async function navigateAndRead(tabId, url) {
  await checkVisibleVerification(tabId);
  await navigationPacers.get(tabId)?.beforeNavigation();
  await checkVisibleVerification(tabId);
  const wait = Math.max(0, MIN_NAVIGATION_INTERVAL_MS - (Date.now() - lastNavigationStartedAt));
  if (wait) await delay(wait);
  lastNavigationStartedAt = Date.now();
  // Register the navigation waiter before updating the tab. Otherwise a very
  // fast tabs.get() can observe the previous page as complete and read Etsy's
  // transient blank document before the requested URL starts rendering.
  const navigation = waitForTabComplete(tabId, url, NAVIGATION_COMPLETE_TIMEOUT_MS);
  await chrome.tabs.update(tabId, { url });
  const navigationResult = await navigation;
  // Etsy can keep the tab status at "loading" long after the useful document
  // is visible (late analytics/images, service workers, or a verification
  // document). A completion timeout is therefore only a signal to inspect the
  // live page, not grounds for failing the whole scan.
  await delay(navigationResult.timedOut ? 500 : 1800);
  let latest = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try { latest = await executeSnapshot(tabId); }
    catch {
      await delay(900);
      continue;
    }
    if (["CAPTCHA", "BOT_CHALLENGE"].includes(latest.state)) latest = await confirmEtsyVerification(latest, () => executeSnapshot(tabId));
    if (["CAPTCHA", "BOT_CHALLENGE", "UNEXPECTED_PAGE"].includes(latest.state)) return latest;
    if (latest.state === "OK") {
      if (latest.isListing && latest.body.length > 100) {
        // A useful listing can render before its urgency badge. Re-read the
        // same document twice before concluding that no badge is observable.
        // Do not reload or scroll away from the primary buybox in this wait.
        if(hasInterest(parseInterest(latest.interestText||'')) || attempt>=2)return latest;
        await delay(900);continue;
      }
      if (latest.cards.length) return latest;
      // A shop may genuinely have no recent listings. Wait through several
      // hydration cycles before accepting its non-empty page as cardless.
      if (attempt >= 4 && latest.body.length > 100) return latest;
    }
    await chrome.scripting.executeScript({ target: { tabId }, func: () => window.scrollTo(0, document.body?.scrollHeight || 0) }).catch(() => {});
    await delay(1100);
  }
  return latest || executeSnapshot(tabId);
}

async function checkVisibleVerification(tabId) {
  let snapshot = await executeSnapshot(tabId).catch(() => null);
  if (["CAPTCHA", "BOT_CHALLENGE"].includes(snapshot?.state)) snapshot = await confirmEtsyVerification(snapshot, () => executeSnapshot(tabId));
  if (["CAPTCHA", "BOT_CHALLENGE"].includes(snapshot?.state)) assertReadable(snapshot);
}

// Read the same document again. Never reload/navigate through a genuine challenge.
export async function confirmEtsyVerification(initial, read, sleep = delay) {
  let snapshot = initial;
  for (let index = 0; index < 2; index += 1) {
    await sleep(900);
    try { snapshot = await read(); }
    catch {
      return { state: "EMPTY_PAGE", cards: [], body: "", verification: { reason: "CONFIRMATION_UNREADABLE", url: initial.url } };
    }
    if (!["CAPTCHA", "BOT_CHALLENGE"].includes(snapshot?.state)) return snapshot;
  }
  return { ...snapshot, verification: { ...snapshot.verification, confirmed: true, samples: 3 } };
}

async function executeSnapshot(tabId) {
  const values = await chrome.scripting.executeScript({ target: { tabId }, func: extractEtsyPageSnapshot });
  return values?.[0]?.result || { state: "PARSE_ERROR", cards: [], body: "" };
}

export function extractEtsyPageSnapshot() {
  const squash = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const productImage = (value) => {
    try {
      const parsed = new URL(String(value || ""), location.href);
      return parsed.hostname === "i.etsystatic.com"
        && !/\/(?:iusa|site-assets\/images\/avatars)\//i.test(parsed.pathname)
        && /(?:\/il\/|\/il_[^/]+\.)/i.test(parsed.pathname)
        ? parsed.href : "";
    } catch { return ""; }
  };
  const body = squash(document.body?.innerText || "");
  const url = location.href;
  let state = "OK";
  const visible = (element) => {
    if (!element?.getBoundingClientRect) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 20) return false;
    if (Number.isFinite(rect.left) && (rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth || rect.top >= innerHeight)) return false;
    for (let node = element; node; node = node.parentElement) {
      if (node.hidden || node.getAttribute?.("aria-hidden") === "true") return false;
      const style = getComputedStyle(node);
      if (style.display === "none" || ["hidden", "collapse"].includes(style.visibility) || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const prompt = /^(?:verification required|are you a human\??|robot check|verify (?:that )?you are human|security check)[.!?]?$/i;
  const unusual = /we detected unusual activity|automated \(bot\) activity|rapid taps or clicks/i;
  const verificationFrames = [...document.querySelectorAll('iframe[src*="captcha-delivery.com"], iframe[src*="hcaptcha.com"][title*="challenge" i], iframe[title*="verification" i], iframe[title*="security check" i]')];
  const activeFrame = verificationFrames.find(visible);
  // Do not interpret product names, descriptions, reviews or query parameters
  // containing "captcha/security check" as a browser verification page.
  const commercePage = Boolean(document.querySelector('h1') && document.querySelector('meta[property="og:image"], [data-buy-box-listing-title], button[type="submit"][name="submit"]'));
  const challengeHeading = [...document.querySelectorAll('h1, h2, [role="heading"], [role="dialog"]')]
    .find((node) => visible(node) && (!commercePage || node.closest?.('[role="dialog"]'))
      && (prompt.test(squash(node.innerText)) || (node.getAttribute?.("role") === "dialog" && unusual.test(node.innerText || ""))));
  const challengeHost = /^(?:[a-z0-9-]+\.)?captcha-delivery\.com$/i.test(location.hostname);
  const reason = challengeHost ? "CHALLENGE_HOST" : activeFrame ? "VISIBLE_CHALLENGE_FRAME"
    : challengeHeading ? "VISIBLE_CHALLENGE_HEADING" : !commercePage && prompt.test(squash(document.title)) ? "CHALLENGE_TITLE"
      : !commercePage && unusual.test(body) ? "UNUSUAL_ACTIVITY_PAGE" : null;
  const verification = { reason, url, title: squash(document.title).slice(0, 220), hiddenFrameCount: verificationFrames.length - Number(Boolean(activeFrame)), checkedAt: new Date().toISOString() };
  if (reason) state = "CAPTCHA";
  else if (!/(^|\.)etsy\.com$/i.test(location.hostname)) state = "UNEXPECTED_PAGE";
  else if (!body) state = "EMPTY_PAGE";
  const byId = new Map();
  const listingAnchors = [...document.querySelectorAll('a[href*="/listing/"]')];
  for (const anchor of listingAnchors) {
    const id = (anchor.href.match(/\/listing\/(\d+)/) || [])[1];
    if (!id || byId.has(id)) continue;
    const siblingAnchors = listingAnchors.filter((candidate) => (candidate.href.match(/\/listing\/(\d+)/) || [])[1] === id);
    const imageAnchor = siblingAnchors.find((candidate) => productImage(candidate.querySelector("img")?.currentSrc || candidate.querySelector("img")?.src));
    const primaryAnchor = imageAnchor || anchor;
    const belongsToOneListing = node => {
      const ids=new Set([...node.querySelectorAll('a[href*="/listing/"]')].map(a=>(a.href.match(/\/listing\/(\d+)/)||[])[1]).filter(Boolean));
      return ids.size === 1 && ids.has(id);
    };
    let card = primaryAnchor.closest('.v2-listing-card, [data-listing-id], article');
    if(card && !belongsToOneListing(card)) card=null;
    if (!card) {
      let node = primaryAnchor;
      let best = primaryAnchor;
      for (let depth = 0; depth < 6 && node?.parentElement; depth += 1) {
        node = node.parentElement;
        const text = squash(node.innerText);
        if (!belongsToOneListing(node)) break;
        if (node.querySelector('a[href*="/listing/"] img') && text.length > 10 && text.length < 1800) best = node;
      }
      card = best;
    }
    const image = primaryAnchor.querySelector("img")
      || siblingAnchors.map((candidate) => candidate.querySelector("img")).find((candidate) => productImage(candidate?.currentSrc || candidate?.src))
      || [...card.querySelectorAll("img")].find((candidate) => productImage(candidate.currentSrc || candidate.src));
    const shop = card.querySelector('a[href*="/shop/"]');
    const shopNode = card.querySelector('[data-shop-name], .v2-listing-card__shop, [class*="shop-name"], [aria-label*="shop" i]');
    byId.set(id, {
      href: anchor.href || "",
      text: squash(card.innerText),
      title: squash(anchor.getAttribute("title") || anchor.getAttribute("aria-label") || card.querySelector("h3")?.innerText || image?.alt || ""),
      imageUrl: productImage(image?.currentSrc || image?.src),
      imageAlt: image?.alt || "",
      shopHref: shop?.href || shopNode?.closest?.("a")?.href || "",
      shopLabel: squash(shopNode?.getAttribute?.("data-shop-name") || shop?.innerText || shop?.getAttribute("aria-label") || shopNode?.innerText || shopNode?.getAttribute?.("aria-label") || ""),
    });
  }
  let product = null;
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const parsed = JSON.parse(script.textContent || "null");
      const values = (Array.isArray(parsed) ? parsed : [parsed]).flatMap(item=>item?.['@graph'] || [item]);
      const currentId=(location.pathname.match(/\/listing\/(\d+)/)||[])[1];
      product = values.find(item=>item && [].concat(item['@type']||[]).includes('Product') && (!item.url || !currentId || String(item.url).includes(`/listing/${currentId}`))) || product;
    } catch {}
  }
  const image = Array.isArray(product?.image) ? product.image[0] : product?.image;
  const structuredImage = image?.contentURL || image?.url || (typeof image === "string" ? image : "");
  const metaImage = document.querySelector('meta[property="og:image"]')?.content || "";
  const visibleListingImage = [...document.querySelectorAll('[data-component="listing-page-image-carousel"] img, [data-listing-gallery] img, .image-carousel-container img')]
    .map((candidate) => candidate.currentSrc || candidate.src)
    .find(productImage) || "";
  const primaryTitle=document.querySelector('[data-buy-box-listing-title],h1');
  const primaryRegion=document.querySelector('.alp-primary__area--buybox,#listing-page-cart,[data-selector="listing-page-cart"],.listing-page-cart,[data-listing-page-buy-box]');
  // Never fall back to document.body: recommendations/reviews are other products.
  const primaryBadges=[...document.querySelectorAll('#urgency_signal_accordion,[data-buy-box-region="urgency"],[data-buy-box-region="activity"]')];
  const interestText=squash(primaryRegion?.innerText || primaryBadges.map(node=>node.innerText).join(' '));
  const shopRegion=primaryRegion || document.querySelector('#listing-page-cart,.alp-primary,[data-buy-box-region="title"],#meet_your_seller');
  const shopAnchor = [...(shopRegion?.querySelectorAll('a[href*="/shop/"]') || [])]
    .find((candidate) => /\/shop\/[A-Za-z0-9_-]+/i.test(candidate.href || ""));
  const shopFromHref = (shopAnchor?.href.match(/\/shop\/([^/?#]+)/i) || [])[1] || "";
  const storefrontName = (location.pathname.match(/\/shop\/([^/?#]+)/i) || [])[1] || "";
  let shopSalesText = "";
  if (storefrontName) {
    const headerTexts = [...document.querySelectorAll('[data-shop-sales], [data-sales-count], .shop-sales, .shop-info, .shop-home-header, [data-appears-component-name*="shop_home_header"]')].map((node) => squash(node.innerText));
    // The fallback stops before the first listing card: never interpret a
    // listing's 24-hour purchases or review text as the shop's lifetime sales.
    const firstCard = document.querySelector('[data-listing-id]');
    if (firstCard) {
      try {
        const root = document.querySelector('main, [role="main"], #content') || document.body;
        const text = squash(root.innerText);
        const cardText = squash(firstCard.innerText);
        const index = cardText ? text.indexOf(cardText) : -1;
        if (index >= 0) headerTexts.push(text.slice(0, index).slice(0, 8000));
      } catch { /* Missing header leaves sales unknown, not zero. */ }
    }
    shopSalesText = headerTexts.join("\n");
  }
  return {
    state,
    verification,
    url,
    body: body.slice(0, 25000),
    interestText:interestText.slice(0,8000), interestScope:primaryRegion?'PRIMARY_BUY_BOX':primaryBadges.length?'PRIMARY_BADGES':'UNAVAILABLE',
    cards: [...byId.values()],
    isListing: /\/listing\/\d+/.test(location.pathname),
    shop: storefrontName ? { shopName: decodeURIComponent(storefrontName), totalSalesText: shopSalesText } : null,
    detail: {
      title: squash(primaryTitle?.innerText || product?.name || document.title),
      imageUrl: productImage(metaImage) || productImage(structuredImage) || productImage(visibleListingImage),
      shopName: squash(product?.brand?.name || shopAnchor?.innerText || decodeURIComponent(shopFromHref) || ""),
      shopUrl: shopAnchor?.href || "",
      rating: product?.aggregateRating?.ratingValue ?? null,
      reviewCount: product?.aggregateRating?.reviewCount ?? null,
    },
  };
}

export function assertReadable(snapshot) {
  if (["CAPTCHA", "BOT_CHALLENGE"].includes(snapshot?.state)) {
    const error = new Error("Etsy yêu cầu xác minh trong tab Chrome");
    error.code = "ETSY_VERIFICATION_REQUIRED";
    error.verification = snapshot.verification ?? { reason: "LEGACY_CHALLENGE", url: snapshot.url };
    throw error;
  }
  if (snapshot?.state === "EMPTY_PAGE") {
    const error = new Error("Trang Etsy chưa đọc được; cần kiểm tra việc tải trang hoặc xác minh trong Chrome");
    error.code = "ETSY_PAGE_NEEDS_REVIEW";
    throw error;
  }
  if (snapshot?.state !== "OK") throw new Error(`Không đọc được trang Etsy (${snapshot?.state || "UNKNOWN"})`);
}

function waitForTabComplete(tabId, targetUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      chrome.tabs.onUpdated.removeListener(listener);
      error ? reject(error) : resolve(result || { timedOut: false });
    };
    const isTargetComplete = (tab) => tab?.status === "complete" && samePageTarget(tab.url, targetUrl);
    const listener = (updatedId, changeInfo, tab) => {
      if (updatedId === tabId && changeInfo.status === "complete" && isTargetComplete(tab)) finish({ timedOut: false });
    };
    const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs);
    const poller = setInterval(() => chrome.tabs.get(tabId).then((tab) => {
      if (isTargetComplete(tab)) finish({ timedOut: false });
    }).catch((error) => finish(null, error)), 350);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function samePageTarget(currentUrl, targetUrl) {
  try {
    const current = new URL(String(currentUrl || ""));
    const target = new URL(String(targetUrl || ""));
    return current.hostname === target.hostname && current.pathname.replace(/\/$/, "") === target.pathname.replace(/\/$/, "");
  } catch { return false; }
}

function listingFromCard(card, { name, sourceQuery, page, rank, interest }) {
  const productUrl = canonicalListingUrl(card.href);
  return {
    listingId: listingId(productUrl), productUrl, sourceUrl: productUrl, referralUrl: card.href,
    title: clean(card.title || card.text), imageUrl: fullSizeImage(card.imageUrl), originalImageUrl: fullSizeImage(card.imageUrl), imageAlt: clean(card.imageAlt),
    shopName: name, shopUrl: `${ETSY_ORIGIN}/shop/${encodeURIComponent(name)}`, sourceQuery: clean(sourceQuery), shopPage: page, shopRank: rank, rank,
    saleOff: isSaleCard(card.text), ...interest,
    viewsObserved: interest.views24h !== null,
    cartsObserved: interest.carts !== null,
    salesObserved: interest.sales24h !== null,
  };
}

export function mergeDetail(item, snapshot, preserveMissing = false) {
  const interest = parseInterest(snapshot.interestText || '');
  const viewsObserved = interest.views24h !== null || item.viewsObserved === true;
  const cartsObserved = interest.carts !== null || item.cartsObserved === true;
  const salesObserved = interest.sales24h !== null || item.salesObserved === true;
  return {
    ...item,
    interestScope:snapshot.interestScope || 'UNAVAILABLE',
    title: clean(snapshot.detail?.title) || item.title,
    imageUrl: fullSizeImage(snapshot.detail?.imageUrl) || item.imageUrl,
    originalImageUrl: fullSizeImage(snapshot.detail?.imageUrl) || item.originalImageUrl,
    shopName: clean(snapshot.detail?.shopName) || item.shopName,
    rating: numberOrNull(snapshot.detail?.rating), reviewCount: integerOrNull(snapshot.detail?.reviewCount),
    views24h: interest.views24h ?? (preserveMissing ? item.views24h : null),
    carts: interest.carts ?? (preserveMissing ? item.carts : null),
    sales24h: interest.sales24h ?? (preserveMissing ? item.sales24h : null),
    interestSignals: interest.interestSignals.length ? interest.interestSignals : (preserveMissing ? item.interestSignals || [] : []),
    viewsObserved,
    cartsObserved,
    salesObserved,
  };
}

function mergeExisting(original, live, preserveMissing = true) {
  const checkedAt = new Date().toISOString();
  const viewsObserved = live.viewsObserved === true || (live.viewsObserved !== false && live.views24h !== null && live.views24h !== undefined);
  const cartsObserved = live.cartsObserved === true || (live.cartsObserved !== false && live.carts !== null && live.carts !== undefined);
  const salesObserved = live.salesObserved === true || (live.salesObserved !== false && live.sales24h !== null && live.sales24h !== undefined);
  return {
    ...original, ...live,
    productUrl: canonicalListingUrl(original.productUrl), sourceUrl: canonicalListingUrl(original.productUrl),
    views24h: live.views24h ?? (preserveMissing ? original.views24h : null),
    carts: live.carts ?? (preserveMissing ? original.carts : null),
    sales24h: live.sales24h ?? (preserveMissing ? original.sales24h : null),
    interestSignals: live.interestSignals?.length ? live.interestSignals : (preserveMissing ? original.interestSignals || [] : []),
    viewsObserved,
    cartsObserved,
    salesObserved,
    interestObservedThisRefresh: viewsObserved || cartsObserved || salesObserved,
    lastInterestCheckedAt: checkedAt,
    lastViewsObservedAt: viewsObserved ? checkedAt : original.lastViewsObservedAt,
    lastCartsObservedAt: cartsObserved ? checkedAt : original.lastCartsObservedAt,
    lastSalesObservedAt: salesObserved ? checkedAt : original.lastSalesObservedAt,
  };
}

function parseInterest(value) {
  const text = clean(value);
  const views = text.match(/(?:over\s+)?([\d,.]+)\+?\s+views?\s+in\s+(?:the\s+)?last\s+24\s+hours/i);
  const carts = text.match(/(?:over\s+)?([\d,.]+)\+?\s+people\s+have\s+this\s+in\s+their\s+cart/i) || text.match(/\bin\s+([\d,.]+)\+?\s+carts?\b/i);
  const sales = text.match(/(?:in\s+demand[.!]?\s*)?(?:over\s+)?([\d,.]+)\+?\s+(?:people|person)\s+(?:bought|purchased)\s+this(?:\s+item)?\s+in\s+(?:the\s+)?last\s+24\s+hours/i);
  return {
    views24h: views ? Number(views[1].replace(/,/g, "")) : null,
    carts: carts ? Number(carts[1].replace(/,/g, "")) : null,
    sales24h: sales ? Number(sales[1].replace(/,/g, "")) : null,
    interestSignals: [views?.[0], carts?.[0], sales?.[0]].filter(Boolean),
  };
}

function shopNameFromCard(card) {
  const href = String(card.shopHref || "").match(/\/shop\/([^/?#]+)/i);
  if (href) return decodeURIComponent(href[1]);
  const text = clean(card.shopLabel || card.text);
  for (const pattern of [/\bFrom shop\s+([A-Za-z0-9_-]+)/i, /\b(?:Ad|Designed|Sold) by\s+([A-Za-z0-9_-]+)/i, /\bBy\s+([A-Za-z0-9_-]+)(?:\s+(?:Sale Price|Price|\d))/i]) {
    const match = text.match(pattern);
    if (match && validShopName(match[1])) return match[1];
  }
  return "";
}

function validShopName(value) { return /^[A-Za-z0-9_-]{2,120}$/.test(clean(value)); }

function normalizeShopSort(value) {
  return value === "custom" ? "custom" : "date_desc";
}

function shopPageUrl(name, page, sortOrder = "date_desc") {
  const url = new URL(`/shop/${encodeURIComponent(name)}`, ETSY_ORIGIN);
  url.searchParams.set("sort_order", normalizeShopSort(sortOrder));
  url.searchParams.set("page", String(page));
  return url.href;
}

function storefrontReferralUrl(item) {
  const url = new URL(canonicalListingUrl(item.productUrl));
  url.searchParams.set("pf_from", "shop_home");
  url.searchParams.set("ref", `shop_home_active_${Math.max(1, Number(item.shopRank) || 1)}`);
  return url.href;
}

function canonicalListingUrl(value) {
  const match = String(value || "").match(/https?:\/\/(?:www\.)?etsy\.com\/listing\/(\d+)(?:\/([^?#]+))?/i);
  return match ? `${ETSY_ORIGIN}/listing/${match[1]}${match[2] ? `/${match[2].replace(/^\/+|\/+$/g, "")}` : ""}` : "";
}

function listingId(value) { return (String(value || "").match(/\/listing\/(\d+)/i) || [])[1] || ""; }
function fullSizeImage(value) {
  const source = String(value || "").trim();
  if (!isProductImageUrl(source)) return "";
  return source.replace(/\/il_[^/.]+(\.[^/?#]+\.jpg)(?:\?.*)?$/i, "/il_fullxfull$1");
}
function isProductImageUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && url.hostname === "i.etsystatic.com"
      && !/\/(?:iusa|site-assets\/images\/avatars)\//i.test(url.pathname)
      && /(?:\/il\/|\/il_[^/]+\.)/i.test(url.pathname);
  } catch { return false; }
}
function isSaleCard(value) { return /\bSale Price\b|\(\d+% off\)|\bsale ends\b/i.test(clean(value)); }
function hasInterest(value) { return Number(value?.views24h) > 0 || Number(value?.carts) > 0 || Number(value?.sales24h) > 0; }

function listingFilterDecision(value = {}, filters = {}) {
  return evaluateEtsyListing(value,filters);
}

function normalizeFilterText(value) {
  return clean(value).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function containsFilterTerm(corpus, value) {
  const needle = normalizeFilterText(value);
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

function interestEvidence(value) {
  const text = clean(value);
  const matches = text.match(/[^.!?]{0,100}(?:views?|carts?|bought|purchased|in\s+demand)[^.!?]{0,140}/gi) ?? [];
  return [...new Set(matches.map(clean).filter(Boolean))].slice(0, 3).join(" · ").slice(0, 600);
}

function clean(value) { return String(value || "").replace(/\s+/g, " ").trim(); }
function numberOrNull(value) { const number = Number(value); return Number.isFinite(number) ? number : null; }
function integerOrNull(value) { const number = Number(value); return Number.isFinite(number) ? Math.trunc(number) : null; }
function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
