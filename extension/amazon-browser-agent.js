import { extractAmazonPage } from './amazon-page-reader.js';
import { amazonRisk, amazonTitleMatches, amazonQueryMatches, amazonMarketFailures } from './amazon-rules.js';
import { browserWorkers } from './browser-worker.js';

const active = new Map();
const cancelled = new Set();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const asin = url => String(url || '').match(/\/(?:dp|gp\/product)\/([a-z0-9]{10})\b/i)?.[1]?.toUpperCase();
const canonical = id => `https://www.amazon.com/dp/${id}`;
let runningId = null;

export async function firstRelatedRows(tabId, block, read, wait = sleep) {
  let lastObserved = block;
  const signature = value => (value?.items || []).map(row=>row.productId).join('|');
  const slotsLoaded = (value, needed) => value?.items?.length > 0 && value.items.slice(0, needed)
    .every(row=>Boolean(row.productId) && (row.title === undefined || Boolean(String(row.title).trim())));
  const incomplete = message => {
    const error = new Error(message); error.code = 'BLOCKED'; error.relatedReadIncomplete = true;
    error.relatedDiagnostic = { page:lastObserved?.page, pageCount:lastObserved?.pageCount, canNext:lastObserved?.canNext,
      initialized:lastObserved?.initialized, configuredItemCount:lastObserved?.configuredItemCount,
      loading:lastObserved?.loading, nextControl:lastObserved?.nextControl, visibleSlots:lastObserved?.items?.length || 0 };
    return error;
  };
  if (block?.apiReady) {
    const response = (await read(tabId,'RELATED_API'))?.relatedApi;
    if (response?.status === 'BLOCKED') throw incomplete(`Amazon tạm dừng đọc related: ${response.reason}. Giữ nguyên checkpoint.`);
    if (response?.status === 'OK') {
      const rows = response.rows;
      if (!Array.isArray(rows) || rows.length !== 8 || rows.some((row,index)=>row.position !== index+1 || !/^[A-Z0-9]{10}$/.test(row.productId) || !row.title)) {
        throw incomplete('API carousel chưa trả đủ đúng 8 vị trí; không lọc hoặc bù vị trí khác.');
      }
      return {rows,advanced:false,pagesRead:response.apiItemsReceived?2:1,complete:true,stopReason:'FIRST_EIGHT_READ',
        heading:block.heading,blockSponsored:block.blockSponsored,readMethod:response.apiItemsReceived?'CAROUSEL_API':'DOM_INITIAL_ROWS',
        paginationEvidence:{initialCount:response.initialCount,offset:response.apiOffset,received:response.apiItemsReceived,path:response.apiPath}};
    }
  }
  // Cards may already exist in the DOM while Amazon has not initialized the
  // off-screen carousel's controls. Always warm it, even when seven cards exist.
  await read(tabId, 'SCROLL_RELATED');
  let current = null, previous = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    if (attempt && attempt % 20 === 0) await read(tabId, 'SCROLL_RELATED');
    await wait(500);
    const candidate = (await read(tabId))?.related;
    lastObserved = candidate;
    if (candidate?.initialized !== false && candidate?.loading !== true && slotsLoaded(candidate, 8) && candidate.inViewport !== false
      && previous && candidate.page === previous.page && signature(candidate) === signature(previous)) {
      current = candidate; break;
    }
    previous = candidate;
  }
  if (!current) {
    if (!previous?.items?.length && ['RELATED_BLOCK_NOT_FOUND','RELATED_BLOCK_EMPTY'].includes(previous?.status || block?.status)) {
      return { rows: [], advanced: false, pagesRead: 0, complete: false, stopReason: 'BLOCK_MISSING_OR_EMPTY' };
    }
    throw incomplete('Carousel related chưa khởi tạo ổn định; đã tạm dừng trước khi lọc, không coi 7 mục là đã đọc đủ.');
  }
  if (current.page !== 1) throw incomplete('Cần bắt đầu từ trang 1 của dãy related để đọc đúng 8 vị trí đầu.');
  const rows = current.items.slice(0,8).map((row,index)=>({ ...row, position: index+1 }));
  let advanced = false, pagesRead = 1;
  while (rows.length < 8) {
    // Missing/temporarily disabled controls are NOT evidence of exhaustion.
    // Amazon initializes ad pagination lazily; even "Page 1 of 1" can be transient.
    if (current.canNext !== true) {
      await read(tabId, 'SCROLL_RELATED');
      let stableEnd = 0, endKey = null;
      for (let attempt = 0; attempt < 12; attempt++) {
        await wait(500);
        const candidate = (await read(tabId))?.related;
        lastObserved = candidate;
        if (candidate?.page !== current.page || signature(candidate) !== signature(current)) {
          throw incomplete('Dãy related thay đổi khi xác nhận trang cuối; đã tạm dừng để không ghép sai 8 vị trí đầu.');
        }
        current = candidate;
        if (candidate.canNext === true) break;
        const explicitEnd = Number.isInteger(candidate.pageCount) && candidate.pageCount > 0
          && candidate.page === candidate.pageCount && candidate.canNext === false
          && candidate.initialized !== false && candidate.loading !== true && candidate.inViewport !== false
          && !(candidate.configuredItemCount > rows.length) && slotsLoaded(candidate, 8-rows.length);
        const key = explicitEnd ? `${candidate.page}:${candidate.pageCount}:${candidate.nextControl || 'UNAVAILABLE'}` : null;
        stableEnd = key && key === endKey ? stableEnd + 1 : key ? 1 : 0;
        endKey = key;
        if (stableEnd >= 6) return { rows, advanced, pagesRead, complete: true, stopReason: 'END_OF_CAROUSEL',
          heading: current.heading, blockSponsored: current.blockSponsored,
          endEvidence: { reason: 'EXPLICIT_LAST_PAGE_STABLE', page: current.page, pageCount: current.pageCount,
            nextControl: current.nextControl || 'UNAVAILABLE', initialized: current.initialized,
            configuredItemCount: current.configuredItemCount, observations: stableEnd, observationIntervalMs: 500 } };
      }
    }
    const before = current;
    let next = null;
    // One bounded re-warm/retry. Never count changed ads on the SAME page as
    // the next source positions, and never skip a page to make the count eight.
    for (let retry = 0; retry < 2 && !next; retry++) {
      if (retry) { await read(tabId, 'SCROLL_RELATED'); await wait(750); }
      await read(tabId, 'NEXT');
      for (let attempt = 0; attempt < 16; attempt++) {
        await wait(500);
        const candidate = (await read(tabId))?.related;
        lastObserved = candidate;
        if (candidate?.page > before.page + 1) throw incomplete('Carousel đã nhảy quá một trang; không thể xác nhận đúng vị trí thứ 8.');
        if (candidate?.page === before.page + 1 && slotsLoaded(candidate, 8-rows.length) && signature(candidate) !== signature(before)) { next = candidate; break; }
      }
    }
    if (!next) throw incomplete(`Chưa đọc được trang related tiếp theo sau ${rows.length}/8 vị trí và chưa xác nhận được hết carousel; đã tạm dừng để tránh bỏ sót.`);
    rows.push(...next.items.slice(0,8-rows.length).map((row,index)=>({ ...row, position: rows.length+index+1 })));
    current = next; advanced = true; pagesRead++;
  }
  return { rows, advanced, pagesRead, complete: true, stopReason: 'FIRST_EIGHT_READ', heading: current.heading, blockSponsored: current.blockSponsored };
}

export function startAmazonBrowserJob(jobId, bridgeFetch, windowId) {
  if (active.has(jobId)) return active.get(jobId);
  if (runningId && runningId !== jobId) return Promise.reject(new Error('Một lượt quét Merch Chrome khác đang chạy'));
  runningId = jobId;
  cancelled.delete(jobId);
  const task = run(jobId, bridgeFetch, windowId).finally(() => { active.delete(jobId); cancelled.delete(jobId); if (runningId === jobId) runningId = null; });
  active.set(jobId, task); return task;
}

export async function stopAmazonBrowserJob(jobId) {
  cancelled.add(jobId);
  if (runningId === jobId) {
    const tab = await browserWorkers().get('amazon');
    if (tab) await browserWorkers().close('amazon', tab.id);
  }
  return { ok: true, stopped: true };
}

async function run(jobId, bridgeFetch, windowId) {
  const path = `/v1/marketplace/chrome/extension/jobs/${encodeURIComponent(jobId)}`;
  let config, cp, workerId = null, lastNavigation = 0, heartbeat;
  const checkCancelled = () => { if (cancelled.has(jobId)) { const error = new Error('Đã dừng quét theo yêu cầu'); error.code = 'CANCELLED'; throw error; } };
  const send = async event => {
    let error;
    for (let attempt = 0; attempt < 3; attempt++) {
      try { return await bridgeFetch(`${path}/events`, { method: 'POST', body: event }); }
      catch (e) { error = e; if (e.status && e.status < 500) throw e; await sleep(1000 * (attempt + 1)); }
    }
    throw error;
  };
  const progress = message => { checkCancelled(); return send({ type: 'checkpoint', checkpoint: cp, message }); };
  const read = async (id, action = 'READ', options = {}) => {
    checkCancelled();
    const [value] = await chrome.scripting.executeScript({ target: { tabId: id }, func: extractAmazonPage, args: [action, options] });
    return value?.result;
  };
  const assertPage = snapshot => {
    if (!snapshot || !snapshot.url?.startsWith('https://www.amazon.com/')) throw new Error('Không đọc được trang Amazon');
    if (['CAPTCHA', 'CONTINUE_SHOPPING', 'PAGE_ERROR'].includes(snapshot.state)) {
      const error = new Error(`Amazon cần kiểm tra: ${snapshot.state}. Hãy kiểm tra tab Chrome rồi tiếp tục lượt quét.`);
      error.code = 'BLOCKED'; throw error;
    }
  };
  const page = async (url, { borrow = true } = {}) => {
    checkCancelled();
    const target = new URL(url);
    if (target.origin !== 'https://www.amazon.com') throw new Error('Chỉ cho phép Amazon US');
    const id = asin(url);
    if (borrow) {
      const tabs = await chrome.tabs.query({ url: 'https://www.amazon.com/*' });
      const existing = tabs.find(tab => tab.id !== workerId && (id ? asin(tab.url) === id : sameSearch(tab.url, url)));
      if (existing) {
        try { const snapshot = await read(existing.id); assertPage(snapshot); if (id ? snapshot.asin === id && snapshot.title : snapshot.cards?.length) return { tabId: existing.id, borrowed: true, snapshot }; }
        catch (error) { if (error.code === 'BLOCKED') throw error; }
      }
    }
    await sleep(Math.max(0, 3000 - (Date.now() - lastNavigation))); lastNavigation = Date.now();
    checkCancelled();
    await chrome.tabs.update(workerId, { url });
    for (let attempt = 0; attempt < 35; attempt++) {
      await sleep(750);
      try {
        const snapshot = await read(workerId); assertPage(snapshot);
        const ready = id ? snapshot.asin === id && snapshot.title : sameSearch(snapshot.url, url) && (snapshot.cards?.length || snapshot.resultCount === 0);
        if (ready) { await sleep(1000); return { tabId: workerId, borrowed: false, snapshot: await read(workerId) }; }
      } catch (error) { if (['BLOCKED','CANCELLED'].includes(error.code)) throw error; }
    }
    const error = new Error('Trang Amazon chưa tải được nội dung; đã tạm dừng, không bỏ qua âm thầm.'); error.code = 'BLOCKED'; throw error;
  };
  const verify = async (raw, query) => {
    const detail = await page(canonical(raw.productId)); assertPage(detail.snapshot);
    const s = detail.snapshot;
    const item = { ...raw, ...s, productId: raw.productId, productUrl: canonical(raw.productId), query,
      originalImageUrl: s.imageUrl, rank: cp.items.length + 1, page: raw.page || 1,
      filterProfile: config.filterProfile.id, passesFilter: true, filterFailures: [] };
    for (const key of ['cards','related','raw','scrollY','state','url','asin','locationText','resultCount','resultCountRelation']) delete item[key];
    let reason = amazonRisk(item, config.relatedRiskTerms) || (!amazonTitleMatches(item.title, config.productRules) ? 'WRONG_PRODUCT_TYPE' : item.isMerch !== true ? 'NOT_MERCH' : !item.imageUrl ? 'MISSING_MAIN_IMAGE' : null);
    if (!reason && config.collectionMode !== 'related_products' && !amazonQueryMatches(query, item, config.filterProfile, config.anchorKeyword)) reason = 'QUERY_PROFILE_MISMATCH';
    if (!reason && ['focused','exact_phrase'].includes(config.filterProfile.id) && !amazonQueryMatches(query, item, config.filterProfile, config.anchorKeyword)) reason = 'QUERY_PROFILE_MISMATCH';
    if (!reason && (config.filterProfile.direct_competitor_count_max_inclusive != null || config.filterProfile.direct_competitor_count_min_inclusive != null)) {
      const countUrl = new URL(config.searchUrls?.[0] || config.variationUrls[0]);
      countUrl.searchParams.delete('hidden-keywords'); countUrl.searchParams.delete('page'); countUrl.searchParams.set('k', `"${item.title}"`);
      const countPage = await page(countUrl.href); assertPage(countPage.snapshot);
      item.directCompetitorCount = countPage.snapshot.resultCount; item.directCompetitorCountRelation = countPage.snapshot.resultCountRelation;
    }
    reason ||= amazonMarketFailures(item, config.filterProfile).join(', ') || null;
    return { item, reason };
  };
  try {
    const job = await bridgeFetch(`${path}/config`); config = job.config;
    cp = job.checkpoint || { sources: [], searchDone: false, sourceIndex: 0, childIndex: 0, items: [], statuses: [], sourceRows: null, relatedReadPolicyVersion: 2 };
    if (!(await chrome.permissions.contains({ origins: ['https://www.amazon.com/*'] }))) throw new Error('Companion chưa có quyền Amazon. Reload bản mới và cho phép truy cập www.amazon.com.');
    checkCancelled();
    const ownWorker = await browserWorkers().ensure('amazon', { background: config.backgroundBrowserWorkers !== false });
    workerId = ownWorker.id;
    heartbeat = setInterval(() => { void send({ type: 'heartbeat' }).catch(() => {}); }, 15_000);
    await progress('Đang quét bằng profile Chrome hiện tại');
    if (!cp.searchDone) {
      const seen = new Set(cp.sources.map(row => row.productId));
      const target = config.collectionMode === 'related_products' ? config.sourceListingLimit : Math.min(200, config.limit * 2);
      for (let queryIndex = 0; queryIndex < config.variationUrls.length && cp.sources.length < target; queryIndex++) {
        for (let p = 1; p <= config.pages && cp.sources.length < target; p++) {
          const key = `${queryIndex}:${p}`;
          if (cp.searchPages?.includes(key)) continue;
          const url = new URL(config.variationUrls[queryIndex]); if (p > 1) url.searchParams.set('page', String(p));
          await progress(`Đọc kết quả tìm kiếm Chrome · trang ${p}/${config.pages}`);
          const tab = await page(url.href); assertPage(tab.snapshot);
          if (!/\b\d{5}\b/.test(tab.snapshot.locationText || '')) {
            const error = new Error('Chrome chưa hiển thị ZIP US. Hãy chọn địa chỉ giao hàng US trong Amazon rồi tiếp tục.'); error.code = 'BLOCKED'; throw error;
          }
          const stats = { stage: 'SEARCH', page: p, status: 'OK', cardsScanned: tab.snapshot.cards.length, found: 0 };
          for (const card of tab.snapshot.cards) {
            if (!/^[A-Z0-9]{10}$/.test(card.productId) || seen.has(card.productId)) continue;
            if (card.sponsored) { stats.sponsoredRejected = (stats.sponsoredRejected || 0) + 1; continue; }
            if (amazonRisk(card, config.relatedRiskTerms)) { stats.riskRejected = (stats.riskRejected || 0) + 1; continue; }
            if (!amazonQueryMatches(config.queries[queryIndex], card, config.filterProfile, config.anchorKeyword)) continue;
            if (!amazonTitleMatches(card.title, config.productRules)) continue;
            cp.sources.push({ ...card, query: config.queries[queryIndex], page: p }); seen.add(card.productId); stats.found++;
            if (cp.sources.length >= target) break;
          }
          cp.statuses.push(stats); (cp.searchPages ||= []).push(key); await progress(`Đã lấy ${cp.sources.length} listing nguồn`);
        }
      }
      cp.searchDone = true; await progress('Đã lấy xong listing nguồn');
    }
    for (; cp.sourceIndex < cp.sources.length; cp.sourceIndex++) {
      const source = cp.sources[cp.sourceIndex];
      // A legacy resume rewinds only for suspect short reads / removed rules.
      // Completed, trusted sources between them are not needlessly rescanned.
      if (config.collectionMode === 'related_products' && cp.sourceIndex < (cp.relatedResumeThrough || 0)
        && !cp.relatedRecheckSourceIds?.includes(source.productId)) continue;
      if (config.collectionMode !== 'related_products') {
        if (cp.items.length >= config.limit) break;
        await progress(`Xác minh áo Merch ${cp.sourceIndex + 1}/${cp.sources.length} · đã giữ ${cp.items.length}/${config.limit}`);
        const { item, reason } = await verify(source, source.query);
        cp.statuses.push({ stage: 'PDP', productId: source.productId, reason, status: reason ? 'REJECTED' : 'ACCEPTED' });
        if (!reason && !cp.items.some(row => row.productId === item.productId)) cp.items.push(item);
        await progress(`Đã kiểm tra ${cp.sourceIndex + 1} listing · giữ ${cp.items.length} áo Merch`);
        continue;
      }
      if (!cp.sourceRows) {
        const tab = await page(canonical(source.productId)); assertPage(tab.snapshot);
        if (amazonRisk(tab.snapshot, config.relatedRiskTerms)) { cp.statuses.push({ stage: 'RELATED_SOURCE', productId: source.productId, status: 'SOURCE_RISK_REJECTED' }); continue; }
        const originalY = tab.snapshot.scrollY;
        let snapshot = tab.snapshot;
        for (let attempt = 0; attempt < 12 && (!snapshot.related?.items?.length); attempt++) {
          snapshot = await read(tab.tabId, 'SCROLL_RELATED'); await sleep(900); snapshot = await read(tab.tabId); assertPage(snapshot);
        }
        const block = snapshot.related;
        if (block?.page > 1) { const error = new Error('Dãy related trong tab nguồn đang ở trang khác trang 1. Hãy về trang 1 rồi tiếp tục.'); error.code = 'BLOCKED'; throw error; }
        let capture;
        try {
          capture = await firstRelatedRows(tab.tabId, block, read);
          const current = await read(tab.tabId);
          if (current.asin !== source.productId) { const error = new Error('Tab nguồn đã đổi sản phẩm khi đang đọc related; đã tạm dừng để tránh gắn nhầm nguồn.'); error.code = 'BLOCKED'; throw error; }
        } finally {
          // Restore borrowed personal tabs even if pagination timed out. Never
          // move a tab the user has meanwhile navigated to another product.
          if (tab.borrowed && !cancelled.has(jobId)) {
            let current = await read(tab.tabId).catch(()=>null);
            if (current?.asin === source.productId) {
              for (let back = 0; back < 7 && current.related?.page > 1; back++) {
                await read(tab.tabId, 'PREVIOUS'); await sleep(750); current = await read(tab.tabId);
              }
              await read(tab.tabId, 'RESTORE_SCROLL', { y: originalY });
            }
          }
        }
        const { rows, pagesRead, complete, stopReason, endEvidence } = capture;
        delete cp.relatedReadIssue;
        for (const prior of cp.statuses.filter(value=>value.stage === 'RELATED_SOURCE' && value.productId === source.productId)) {
          prior.stage = 'RELATED_SOURCE_HISTORY'; prior.supersededReason = 'REVALIDATED_FIRST_EIGHT';
        }
        cp.sourceRows = rows.slice(0, 8);
        cp.statuses.push({ stage: 'RELATED_SOURCE', productId: source.productId, sourceIndex: cp.sourceIndex + 1, sourceTotal: cp.sources.length,
          status: rows.length ? 'OK' : block?.status || 'RELATED_BLOCK_NOT_FOUND', heading: capture.heading || block?.heading, borrowedChromeTab: tab.borrowed,
          relatedReadComplete: complete, relatedStopReason: stopReason, relatedPagesRead: pagesRead,
          relatedReadPolicyVersion: 2, relatedEndEvidence: endEvidence || null,
          relatedReadMethod: capture.readMethod || 'DOM_PAGINATION', relatedPaginationEvidence: capture.paginationEvidence || null,
          relatedSlotsRead: cp.sourceRows.length, relatedSponsoredBlocks: capture.blockSponsored ? 1 : 0, found: 0, items: [] });
        await progress(`Đọc related nguồn ${cp.sourceIndex + 1}/${cp.sources.length} · ${cp.sourceRows.length} vị trí`);
      }
      const audit = cp.statuses.at(-1);
      for (; cp.childIndex < cp.sourceRows.length; cp.childIndex++) {
        const raw = cp.sourceRows[cp.childIndex];
        if (!/^[A-Z0-9]{10}$/.test(raw.productId) || raw.productId === source.productId) { audit.items.push({ productId: raw.productId, position: raw.position, decision: 'REJECTED', reason: 'SELF_OR_INVALID_CARD' }); continue; }
        const prior = cp.items.find(row => row.productId === raw.productId);
        if (prior) { if (!prior.relatedSourceProductIds.includes(source.productId)) prior.relatedSourceProductIds.push(source.productId); audit.items.push({ productId: raw.productId, position: raw.position, decision: 'DUPLICATE' }); continue; }
        await progress(`Nguồn ${cp.sourceIndex + 1}/${cp.sources.length} · related ${cp.childIndex + 1}/${cp.sourceRows.length} · giữ ${cp.items.length} áo Merch`);
        const { item, reason } = await verify(raw, source.query);
        audit.items.push({ productId: raw.productId, title: item.title, brand: item.brand, position: raw.position, decision: reason ? 'REJECTED' : 'ACCEPTED', reason });
        if (!reason) { item.relatedSourceProductIds = [source.productId]; item.relatedPosition = raw.position; item.relatedSponsored = true; cp.items.push(item); audit.found++; }
        await progress(`Đã kiểm tra related ${cp.childIndex + 1}/${cp.sourceRows.length} · giữ ${cp.items.length} áo Merch`);
      }
      cp.sourceRows = null; cp.childIndex = 0;
      cp.relatedRecheckSourceIds = (cp.relatedRecheckSourceIds || []).filter(id=>id !== source.productId);
    }
    await send({ type: 'complete', checkpoint: cp, report: report(config, cp), message: `Đã giữ ${cp.items.length} áo Merch từ Chrome` });
  } catch (error) {
    if (cp && error.relatedReadIncomplete) cp.relatedReadIssue = { sourceProductId:cp.sources[cp.sourceIndex]?.productId,
      ...error.relatedDiagnostic, message:error.message };
    if (error.code === 'CANCELLED') throw error;
    if (error instanceof TypeError || error?.name === 'AbortError' || error?.status >= 500) throw error;
    if (config && cp) await send({ type: error.code === 'BLOCKED' ? 'pause' : 'error', checkpoint: cp,
      report: report(config, cp, error.code === 'BLOCKED'), message: error.message }).catch(() => {});
    throw error;
  } finally {
    clearInterval(heartbeat);
    if (workerId != null) await browserWorkers().close('amazon', workerId).catch(() => {});
  }
}

function sameSearch(a, b) {
  try { const x = new URL(a), y = new URL(b); const q = u => u.searchParams.get('hidden-keywords') || u.searchParams.get('k') || '';
    return x.origin === y.origin && x.pathname === '/s' && q(x) === q(y) && (x.searchParams.get('page') || '1') === (y.searchParams.get('page') || '1')
      && ['i','rh','bbn'].every(key => (x.searchParams.get(key) || '') === (y.searchParams.get(key) || ''))
      && (x.searchParams.get('s') || 'relevanceblender') === (y.searchParams.get('s') || 'relevanceblender'); } catch { return false; }
}
function report(config, cp, blocked = false) {
  return { status: blocked ? 'BLOCKED' : 'OK', blocked, browser: 'chrome', locationReady: true,
    collectionMode: config.collectionMode, filterProfile: config.filterProfile.id, filterProfileLabel: config.filterProfile.label,
    productProfile: config.productProfile, productLabel: config.productRules.label, queries: config.queries, total: cp.items.length, items: cp.items,
    statuses: cp.statuses, funnel: { cardsScanned: cp.statuses.reduce((n,s)=>n+(s.cardsScanned||0),0), serpCandidates: cp.sources.length,
      targetSourceListings: config.sourceListingLimit, targetCandidates: config.limit, qualifiedCandidates: cp.items.length } };
}
