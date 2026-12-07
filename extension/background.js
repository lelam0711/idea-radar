import {
  BODONG_SUPABASE_ANON_KEY,
  BODONG_SUPABASE_URL,
  mapRemoteScheduledJob,
  scheduledModeFor,
  scheduledParamsFor,
  validateScheduledAt,
} from "./bodong-scheduled-api.js";
import { mapRemoteDirectJob, matchRemoteDirectRows } from "./bodong-direct-api.js";
import { startEtsyBrowserJob } from "./etsy-browser-agent.js";
import { startAmazonBrowserJob, stopAmazonBrowserJob } from "./amazon-browser-agent.js";
import { browserWorkers } from "./browser-worker.js";
import { AIDESIGN_ORIGIN, AIDESIGN_URL, AIDESIGN_PLATFORM, AIDESIGN_FUNCTIONS, aidesignMode, aidesignValues } from './aidesign-contract.js';
import { aidesignPageCommand } from './aidesign-page-api.js';

const BRIDGE = "http://127.0.0.1:8787";
const VERSION = chrome.runtime.getManifest?.().version ?? "unknown";
const workers = browserWorkers();
let browserSettingsCache = null;
let scheduledSyncInFlight = null;
let directSyncInFlight = null;
const directHeartbeatAt = new Map();
let analyticsSyncInFlight = null;
let analyticsLastSync = 0;
const ETSY_SCHEDULE_ALARM = "idea-radar-etsy-schedule-poll";
let etsySchedulePollInFlight = null;

chrome.runtime.onInstalled?.addListener(() => ensureEtsyScheduleAlarm());
chrome.runtime.onStartup?.addListener(() => ensureEtsyScheduleAlarm());
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === ETSY_SCHEDULE_ALARM) {
    void pollScheduledEtsyJob();
    void pollAmazonJob();
    void tickBodongWorker().catch(() => {});
  }
});
void ensureEtsyScheduleAlarm();
void pollScheduledEtsyJob();
void pollAmazonJob();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(sendResponse).catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});

async function handleMessage(message, sender) {
  if (message?.type === 'AIDESIGN_SYNC_METADATA') {
    if (new URL(sender?.tab?.url || sender?.url || 'about:blank').origin !== AIDESIGN_ORIGIN || !(await bodongWorkerContext(sender)).allowed) throw new Error('Chỉ đồng bộ trong worker domain mới');
    const pending = await bridgeFetch('/v1/bodong/extension/analytics');
    const jobs = (pending.jobs || []).filter(job => job.executionPlatform === AIDESIGN_PLATFORM && job.attempts?.some(a => a.remoteAssetId && a.analyticsStatus !== 'READY')).slice(0, 5);
    for (const job of jobs) {
      const ids = job.attempts.filter(a => a.remoteAssetId && a.analyticsStatus !== 'READY').map(a => a.remoteAssetId);
      const responses = await chrome.scripting.executeScript({ target: { tabId: sender.tab.id }, world: 'MAIN', func: aidesignPageCommand, args: [{ action: 'assets', assetIds: ids, functions: AIDESIGN_FUNCTIONS }] });
      const result = responses[0]?.result;
      if (!result?.ok) continue;
      const records = (result.assets || []).filter(asset => asset.analytics && asset.platform).map(asset => ({ id: asset.id, image_url: asset.imageUrl, platform: asset.platform, analysis: asset.analytics }));
      if (records.length) await bridgeFetch(`/v1/bodong/extension/analytics/${job.jobId}`, { method: 'POST', body: { records } });
    }
    return { ok: true };
  }
  if (message?.type === 'AIDESIGN_PAGE_API') {
    if (new URL(sender?.tab?.url || sender?.url || 'about:blank').origin !== AIDESIGN_ORIGIN || !(await bodongWorkerContext(sender)).allowed) throw new Error('API chỉ dành cho worker domain mới');
    if (!['describe', 'create', 'poll', 'assets', 'recover'].includes(message.action)) throw new Error('Lệnh API không hợp lệ');
    if (message.action === 'create') {
      try {
        const job = await bridgeFetch(`/v1/bodong/jobs/${encodeURIComponent(message.localId)}`);
        if (job.platform !== AIDESIGN_PLATFORM || job.status !== 'SUBMITTED' || !job.autoRun || job.options?.formOnlyProbe) throw new Error('Job đã dừng hoặc chưa được phép tạo ảnh');
        if (job.rows?.length !== 1 || job.rows[0].imageUrl !== message.values?.image_urls?.[0]) throw new Error('Ảnh gửi không khớp job');
        const route = message.page === 'design-2d-vip' ? 'vip' : message.page === 'design-2d' ? 'standard' : null;
        if (!route || aidesignMode(job.mode, route) !== message.mode) throw new Error('Mode/trang gửi không khớp job');
        if (JSON.stringify(aidesignValues(message.mode, job.rows[0], job.options)) !== JSON.stringify(message.values)) throw new Error('Cấu hình gửi không khớp job');
      } catch (error) { return { ok: false, error: error.message, notSubmitted: true }; }
    }
    const results = await chrome.scripting.executeScript({ target: { tabId: sender.tab.id }, world: 'MAIN', func: aidesignPageCommand, args: [{ ...message, functions: AIDESIGN_FUNCTIONS }] });
    return results[0]?.result || { ok: false, error: 'Site không phản hồi API' };
  }
  if (message?.type === "BODONG_BACKGROUND_DELAY") {
    assertBodongSender(sender);
    const ms = Math.max(0, Math.min(3000, Number(message.milliseconds) || 0));
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { ok: true };
  }
  if (message?.type === "SAVE_TOKEN") {
    const token = String(message.token ?? "").trim();
    await chrome.storage.local.set({ pairingToken: token });
    return bridgeFetch("/v1/bodong/extension/ping");
  }
  if (message?.type === "GET_WORKER_CONTEXT") return bodongWorkerContext(sender);
  if (message?.type === "PING") {
    if (sender?.tab && !(await bodongWorkerContext(sender)).allowed && !message.checkpoint?.jobId) {
      return { ok: true, ignored: true };
    }
    return bridgeFetch("/v1/bodong/extension/ping", { method: "POST", body: { checkpoint: message.checkpoint ?? null } });
  }
  if (message?.type === "CLAIM_NEXT") {
    if (!(await bodongWorkerContext(sender)).allowed) return { ok: true, job: null, workerOnly: true };
    if (new URL(sender?.tab?.url || sender?.url || 'about:blank').origin !== AIDESIGN_ORIGIN) throw new Error('Domain cũ đã ngừng nhận job');
    const result = await bridgeFetch("/v1/bodong/extension/next", { workerId: String(sender?.tab?.id || ""), workerPool: (await workers.getAll('bodong')).map(tab => String(tab.id)) });
    if (result.job?.sequence?.concurrency > 1) await workers.ensurePool("bodong", result.job.sequence.concurrency);
    return result;
  }
  if (message?.type === "TRACKED_JOB_STATE") {
    assertBodongSender(sender);
    if (!/^[0-9a-f-]{36}$/i.test(String(message.jobId || ""))) throw new Error("Invalid job ID");
    return { ok: true, job: await bridgeFetch(`/v1/bodong/jobs/${message.jobId}`) };
  }
  if (message?.type === "SYNC_ASSET_INVENTORY") return bridgeFetch("/v1/bodong/extension/assets", { method: "POST", body: { outputs: message.outputs ?? [] } });
  if (message?.type === "UPDATE_JOB") return bridgeFetch(`/v1/bodong/extension/jobs/${encodeURIComponent(message.jobId)}`, { method: "POST", body: message.payload });
  if (message?.type === "CREATE_SCHEDULED_JOB") return createScheduledJob(message.job, message.auth, sender);
  if (message?.type === "SYNC_SCHEDULED_JOBS") return syncScheduledJobs(message.auth, sender);
  if (message?.type === "SYNC_DIRECT_JOBS") return syncDirectJobs(message.auth, sender);
  if (message?.type === "SYNC_ANALYTICS") return syncAnalytics(message.auth, sender);
  if (message?.type === "DOWNLOAD_OUTPUTS") return downloadOutputs(message.items, message.folder);
  if (message?.type === "START_ETSY_SCAN") {
    const jobId = String(message.jobId || "").trim();
    if (!jobId) throw new Error("Thiếu Etsy Spy job ID");
    void startEtsyBrowserJob(jobId, bridgeFetch).catch(() => {});
    return { ok: true, accepted: true, jobId };
  }
  if (message?.type === 'START_AMAZON_SCAN') {
    if (new URL(sender?.tab?.url || sender?.url || 'about:blank').origin !== BRIDGE) throw new Error('Chỉ khởi chạy Merch Spy từ Idea Radar');
    const jobId = String(message.jobId || '');
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error('Thiếu Amazon Chrome job ID');
    void startAmazonBrowserJob(jobId, bridgeFetch, sender.tab?.windowId).catch(() => {});
    return { ok: true, accepted: true, jobId };
  }
  if (message?.type === 'STOP_AMAZON_SCAN') {
    if (new URL(sender?.tab?.url || sender?.url || 'about:blank').origin !== BRIDGE) throw new Error('Chỉ dừng Merch Spy từ Idea Radar');
    return stopAmazonBrowserJob(String(message.jobId || ''));
  }
  if (message?.type === "OPEN_LOCAL") { await chrome.tabs.create({ url: `${BRIDGE}/` }); return { ok: true }; }
  if (message?.type === "OPEN_WORKER") {
    if (!["etsy", "bodong", "amazon"].includes(message.kind)) throw new Error("Loại cửa sổ worker không hợp lệ");
    if (message.kind === 'bodong') await workers.ensure('bodong');
    return workers.show(message.kind);
  }
  if (message?.type === "OPEN_BODONG") {
    const tab = await workers.ensure("bodong");
    await workers.show("bodong");
    return { ok: true, tabId: tab.id, created: tab.workerCreated };
  }
  if (message?.type === "OPEN_OR_FOCUS_BODONG") return openOrFocusBodong();
  throw new Error("Unsupported companion action");
}

async function browserSettings({ fresh = false } = {}) {
  if (!fresh && browserSettingsCache && Date.now() - browserSettingsCache.at < 5_000) return browserSettingsCache.value;
  try {
    const value = await bridgeFetch("/v1/workflow/settings");
    browserSettingsCache = { at: Date.now(), value };
    return value;
  } catch { return browserSettingsCache?.value ?? { backgroundBrowserWorkers: true }; }
}

async function bodongWorkerContext(sender) {
  const background = (await browserSettings()).backgroundBrowserWorkers !== false;
  const isWorker = Number.isInteger(sender?.tab?.id) && await workers.owns("bodong", sender.tab.id);
  return { ok: true, background, isWorker, allowed: !background || isWorker };
}

async function ensureEtsyScheduleAlarm() {
  if (!chrome.alarms?.get || !chrome.alarms?.create) return;
  const current = await chrome.alarms.get(ETSY_SCHEDULE_ALARM);
  if (!current) chrome.alarms.create(ETSY_SCHEDULE_ALARM, { delayInMinutes: 0.1, periodInMinutes: 0.5 });
}

async function tickBodongWorker() {
  const existing = await workers.getAll("bodong");
  let concurrency = 1;
  let active = false;
  try {
    const bridge = await bridgeFetch("/v1/bodong/bridge");
    concurrency = bridge.workerConcurrency || 1;
    active = bridge.hasActiveWork === true;
  } catch { /* keep existing tabs awake */ }
  if (!existing.length && !active) return;
  const tabs = await workers.ensurePool("bodong", concurrency);
  // An extension message wakes tracking even if Chrome throttles the page's
  // interval timers while its window is occluded. It never activates the tab.
  await Promise.all(tabs.map((worker) => chrome.tabs.sendMessage(worker.id, { type: "IDEA_RADAR_WORKER_TICK" }).catch(() => {})));
}

async function pollScheduledEtsyJob() {
  if (etsySchedulePollInFlight) return etsySchedulePollInFlight;
  etsySchedulePollInFlight = (async () => {
    try {
      const result = await bridgeFetch("/v1/etsy/extension/next");
      const jobId = String(result.job?.jobId || "").trim();
      if (!jobId) return { ok: true, claimed: false };
      void startEtsyBrowserJob(jobId, bridgeFetch).catch(() => {});
      return { ok: true, claimed: true, jobId };
    } catch {
      // Server, token hoặc Chrome có thể chưa sẵn sàng. Alarm kế tiếp sẽ thử lại
      // mà không đánh dấu job thất bại hay tạo tab mới ngoài profile hiện tại.
      return { ok: false, claimed: false };
    }
  })().finally(() => { etsySchedulePollInFlight = null; });
  return etsySchedulePollInFlight;
}

async function pollAmazonJob() {
  try {
    const result = await bridgeFetch('/v1/marketplace/chrome/extension/next');
    if (result.job?.jobId) void startAmazonBrowserJob(result.job.jobId, bridgeFetch).catch(() => {});
  } catch { /* Local server/permissions can be unavailable; never fall back to Edge silently. */ }
}

async function createScheduledJob(job, auth, sender) {
  assertBodongSender(sender);
  const session = cleanAuth(auth);
  const rows = Array.isArray(job?.rows) ? job.rows : [];
  if (!job?.jobId || !rows.length) throw new Error("Scheduled job thiếu dữ liệu queue");
  if (rows.length > 50) throw new Error("Bodong chỉ cho tối đa 50 ảnh trong một lịch");
  const scheduledAt = validateScheduledAt(job?.options?.scheduledAt);
  const mode = scheduledModeFor(job.mode, rows.length);
  const params = scheduledParamsFor(job);
  const groupId = crypto.randomUUID();
  const inputPaths = [];
  try {
    for (let index = 0; index < rows.length; index += 1) {
      const input = await fetchScheduledInput(job.jobId, index);
      const extension = extensionForContentType(input.contentType);
      const path = `${session.userId}/${groupId}/${String(index).padStart(3, "0")}.${extension}`;
      await supabaseRequest(`/storage/v1/object/scheduled-job-inputs/${path}`, session, {
        method: "POST",
        headers: { "content-type": input.contentType, "x-upsert": "false" },
        body: input.bytes,
      });
      inputPaths.push(path);
    }
    const result = await supabaseRequest("/rest/v1/rpc/create_scheduled_job", session, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        p_mode: mode,
        p_scheduled_at: scheduledAt,
        p_input_paths: inputPaths,
        p_params: params,
        p_credit_per_item: 1,
        p_total_items: rows.length,
      }),
    });
    const payload = Array.isArray(result) ? result[0] : result;
    if (!payload?.success || !payload?.job_id) throw new Error(payload?.error || "Bodong không trả về mã lịch");
    const remoteSchedule = {
        id: payload.job_id,
        status: "scheduled",
        scheduledAt,
        mode,
        totalItems: rows.length,
        processedItems: 0,
        successItems: 0,
        failedItems: 0,
        inputPaths,
        params,
        createdAt: new Date().toISOString(),
    };
    let localUpdated = false;
    let localUpdateError = null;
    try {
      await bridgeFetch(`/v1/bodong/extension/jobs/${encodeURIComponent(job.jobId)}`, {
        method: "POST",
        body: {
          status: "SCHEDULED",
          message: `Đã đặt lịch Bodong lúc ${new Date(scheduledAt).toLocaleString("vi-VN")} · credit chỉ trừ khi chạy`,
          progress: { completed: 0 },
          remoteSchedule,
        },
      });
      localUpdated = true;
    } catch (error) { localUpdateError = error.message; }
    return { ok: true, remoteSchedule, localUpdated, localUpdateError };
  } catch (error) {
    if (inputPaths.length) await removeScheduledInputs(inputPaths, session).catch(() => {});
    throw error;
  }
}

async function syncScheduledJobs(auth, sender) {
  assertBodongSender(sender);
  if (scheduledSyncInFlight) return scheduledSyncInFlight;
  scheduledSyncInFlight = (async () => {
    const session = cleanAuth(auth);
    const local = await bridgeFetch("/v1/bodong/extension/scheduled");
    const jobs = Array.isArray(local.jobs) ? local.jobs : [];
    if (!jobs.length) return { ok: true, checked: 0, updated: 0 };
    const ids = jobs.map((job) => job.remoteSchedule?.id).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id)));
    if (!ids.length) return { ok: true, checked: 0, updated: 0 };
    const select = "id,status,scheduled_at,started_at,finished_at,total_items,processed_items,success_items,failed_items,credit_per_item,result_urls,retry_count,last_error";
    const remoteRows = await supabaseRequest(`/rest/v1/scheduled_jobs?select=${encodeURIComponent(select)}&id=in.(${ids.join(",")})`, session);
    const byId = new Map((Array.isArray(remoteRows) ? remoteRows : []).map((row) => [row.id, row]));
    let updated = 0;
    for (const job of jobs) {
      const remote = byId.get(job.remoteSchedule?.id);
      if (!remote) continue;
      const update = mapRemoteScheduledJob(job, remote);
      if (!update) continue;
      if (job.remoteSchedule?.fingerprint && job.remoteSchedule.fingerprint === update.remoteSchedule?.fingerprint) continue;
      await bridgeFetch(`/v1/bodong/extension/jobs/${encodeURIComponent(job.jobId)}`, { method: "POST", body: update });
      updated += 1;
    }
    return { ok: true, checked: jobs.length, updated };
  })().finally(() => { scheduledSyncInFlight = null; });
  return scheduledSyncInFlight;
}

async function syncDirectJobs(auth, sender) {
  assertBodongSender(sender);
  if (directSyncInFlight) return directSyncInFlight;
  directSyncInFlight = (async () => {
    const session = cleanAuth(auth);
    const local = await bridgeFetch("/v1/bodong/extension/direct");
    const jobs = Array.isArray(local.jobs) ? local.jobs : [];
    if (!jobs.length) return { ok: true, checked: 0, updated: 0, updates: [], unresolvedJobIds: [] };
    const select = "id,status,images,title,created_at,source_image,prompt,user_id";
    const boundIds = jobs.map((job) => job.remoteRequest?.id).filter((id) => /^[0-9a-f-]{36}$/i.test(String(id)));
    const rowsById = boundIds.length
      ? await supabaseRequest(`/rest/v1/image_generations?select=${encodeURIComponent(select)}&user_id=eq.${session.userId}&id=in.(${boundIds.join(",")})`, session)
      : [];
    const unbound = jobs.filter((job) => !job.remoteRequest?.id);
    let recentRows = [];
    if (unbound.length) {
      const submittedTimes = unbound.map((job) => Date.parse(job.activeSubmission?.submittedAt || job.updatedAt)).filter(Number.isFinite);
      const earliestSubmission = submittedTimes.length ? Math.min(...submittedTimes) : Date.now() - 5 * 60_000;
      const earliest = new Date(Math.max(Date.now() - 24 * 60 * 60 * 1000, earliestSubmission - 30_000)).toISOString();
      recentRows = await supabaseRequest(`/rest/v1/image_generations?select=${encodeURIComponent(select)}&user_id=eq.${session.userId}&created_at=gte.${encodeURIComponent(earliest)}&order=created_at.asc&limit=200`, session);
    }
    const remoteRows = [...new Map([...(Array.isArray(rowsById) ? rowsById : []), ...(Array.isArray(recentRows) ? recentRows : [])]
      .map((row) => [row.id, row])).values()];
    const matches = matchRemoteDirectRows(jobs, remoteRows);
    const updates = [];
    const unresolvedJobIds = [];
    for (const job of jobs) {
      const remote = matches.get(job.jobId);
      if (!remote) { unresolvedJobIds.push(job.jobId); continue; }
      const mapped = mapRemoteDirectJob(job, remote, {
        source: job.remoteRequest?.id ? (job.remoteRequest?.source || "NETWORK_OBSERVER") : "SUPABASE_RECONCILIATION",
      });
      if (!mapped) { unresolvedJobIds.push(job.jobId); continue; }
      if (job.remoteRequest?.fingerprint && job.remoteRequest.fingerprint === mapped.remoteRequest?.fingerprint) {
        const lastHeartbeat = directHeartbeatAt.get(job.jobId) || 0;
        if (mapped.status !== "REMOTE_RUNNING" || Date.now() - lastHeartbeat < 30_000) {
          updates.push({ jobId: job.jobId, status: job.status, remoteRequestId: remote.id, fallbackRequired: Boolean(mapped.fallbackRequired) });
          continue;
        }
      }
      try {
        const updated = await bridgeFetch(`/v1/bodong/extension/jobs/${encodeURIComponent(job.jobId)}`, { method: "POST", body: { ...mapped, submissionAt: job.activeSubmission?.submittedAt } });
        directHeartbeatAt.set(job.jobId, Date.now());
        if (["COMPLETED", "SKIPPED", "FAILED"].includes(updated.status) && Number.isInteger(Number(job.executionWorkerId))) {
          // Wake the exact owning tab. This is an extension message, not a
          // tab activation or a keyboard/mouse event on the user's desktop.
          void chrome.tabs.sendMessage(Number(job.executionWorkerId), { type: "IDEA_RADAR_WORKER_TICK" }).catch(() => {});
        }
        updates.push({
          jobId: job.jobId,
          status: updated.status,
          remoteRequestId: remote.id,
          fallbackRequired: Boolean(mapped.fallbackRequired),
          interruptionRecovery: updated.interruptionRecovery ?? null,
        });
      } catch {
        unresolvedJobIds.push(job.jobId);
      }
    }
    return { ok: true, checked: jobs.length, updated: updates.length, updates, unresolvedJobIds };
  })().finally(() => { directSyncInFlight = null; });
  return directSyncInFlight;
}

async function syncAnalytics(auth, sender) {
  assertBodongSender(sender);
  if (analyticsSyncInFlight) return analyticsSyncInFlight;
  if (Date.now() - analyticsLastSync < 15_000) return { ok: true, throttled: true };
  analyticsSyncInFlight = (async () => {
    const session = cleanAuth(auth);
    const { jobs = [] } = await bridgeFetch("/v1/bodong/extension/analytics");
    analyticsLastSync = Date.now();
    let checked = 0;
    // Query exact output URLs in bounded chunks, not all of the user's library.
    const urls = [...new Set(jobs.flatMap(j => j.attempts.map(a => a.imageUrl)))];
    const records = [];
    let error = null;
    try {
      for (let offset = 0; offset < urls.length; offset += 20) {
        const values = urls.slice(offset, offset + 20).map(url => `"${url.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",");
        const result = await supabaseRequest(`/rest/v1/design_analytics?select=id,image_url,platform,analysis,created_at,updated_at&user_id=eq.${session.userId}&image_url=in.(${encodeURIComponent(values)})&order=updated_at.desc&limit=100`, session);
        if (Array.isArray(result)) records.push(...result);
      }
    } catch (failure) { error = failure.message; }
    for (const job of jobs) {
      const owned = new Set(job.attempts.map(a => a.imageUrl));
      try {
        await bridgeFetch(`/v1/bodong/extension/analytics/${job.jobId}`, { method: "POST", body: { records: records.filter(r => owned.has(r.image_url)), error } });
        checked += job.attempts.length;
      } catch (failure) {
        // A deleted session or one invalid record must not starve every later
        // job's metadata. Failed targets remain persisted for a later sync.
        error ||= failure.message;
      }
    }
    return { ok: !error, checked, error };
  })().finally(() => { analyticsSyncInFlight = null; });
  return analyticsSyncInFlight;
}

async function fetchScheduledInput(jobId, index) {
  const { pairingToken } = await chrome.storage.local.get("pairingToken");
  if (!pairingToken) throw new Error("Chưa nhập mã ghép nối từ Idea Radar");
  const response = await fetch(`${BRIDGE}/v1/bodong/extension/jobs/${encodeURIComponent(jobId)}/inputs/${index}`, {
    headers: { "x-idea-radar-token": pairingToken, "x-idea-radar-version": VERSION },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `Không tải được ảnh đầu vào ${index + 1}`);
  }
  const contentType = String(response.headers.get("content-type") || "image/png").split(";")[0].trim().toLowerCase();
  if (!/^image\/(?:png|jpeg|webp)$/i.test(contentType)) throw new Error(`Ảnh ${index + 1} có định dạng không được Bodong hỗ trợ`);
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024) throw new Error(`Ảnh ${index + 1} rỗng hoặc vượt 20 MB`);
  return { bytes, contentType };
}

async function supabaseRequest(path, session, { method = "GET", headers = {}, body } = {}) {
  const response = await fetch(`${BODONG_SUPABASE_URL}${path}`, {
    method,
    headers: {
      apikey: BODONG_SUPABASE_ANON_KEY,
      authorization: `Bearer ${session.accessToken}`,
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(20_000),
  });
  const contentType = response.headers.get("content-type") || "";
  const data = contentType.includes("json") ? await response.json().catch(() => ({})) : await response.text();
  if (!response.ok) throw new Error(data?.message || data?.error || data?.msg || `Bodong API ${response.status}`);
  return data;
}

async function removeScheduledInputs(paths, session) {
  return supabaseRequest("/storage/v1/object/scheduled-job-inputs", session, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prefixes: paths }),
  });
}

function cleanAuth(value) {
  const accessToken = String(value?.accessToken || "").trim();
  const userId = String(value?.userId || "").trim();
  if (accessToken.length < 20 || !/^[0-9a-f-]{36}$/i.test(userId)) {
    throw new Error("Phiên đăng nhập Bodong không hợp lệ; hãy reload trang Bodong và thử lại");
  }
  return { accessToken, userId };
}

function assertBodongSender(sender) {
  if (![AIDESIGN_ORIGIN, 'https://bodongsocial.com'].includes(new URL(sender?.url || sender?.tab?.url || 'about:blank').origin)) {
    throw new Error("Chỉ trang Bodong đã đăng nhập mới được phép tạo hoặc đồng bộ lịch");
  }
}

function extensionForContentType(contentType) {
  return contentType === "image/jpeg" ? "jpg" : contentType === "image/webp" ? "webp" : "png";
}

async function openOrFocusBodong() {
  if ((await browserSettings({ fresh: true })).backgroundBrowserWorkers !== false) {
    const tab = await workers.ensure("bodong", { background: true });
    return { ok: true, created: tab.workerCreated, tabId: tab.id, background: true };
  }
  const tabs = await chrome.tabs.query({ url: `${AIDESIGN_URL}*` });
  const existing = tabs.find((tab) => tab.active) ?? tabs[0];
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    return { ok: true, created: false, tabId: existing.id };
  }
  const created = await chrome.tabs.create({ url: AIDESIGN_URL, active: true });
  return { ok: true, created: true, tabId: created?.id ?? null };
}

async function downloadOutputs(items, folder) {
  if (!Array.isArray(items) || !items.length) throw new Error("Chưa chọn output để tải");
  if (items.length > 50) throw new Error("Chỉ có thể tải tối đa 50 output mỗi lượt");
  const safeFolder = sanitizeRelativeFolder(folder);
  const downloadIds = [];
  for (const item of items) {
    const url = new URL(String(item?.url ?? ""));
    if (url.protocol !== "https:") throw new Error("Output phải dùng link HTTPS");
    const filename = sanitizeFilename(item?.filename || filenameFromUrl(url, item?.attemptId));
    const relativePath = safeFolder ? `${safeFolder}/${filename}` : filename;
    const downloadId = await chrome.downloads.download({
      url: url.href,
      filename: relativePath,
      conflictAction: "uniquify",
      saveAs: false,
    });
    downloadIds.push(downloadId);
  }
  return { ok: true, started: downloadIds.length, folder: safeFolder || "Downloads" };
}

function filenameFromUrl(url, attemptId) {
  let filename = "";
  try { filename = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() || ""); } catch { /* use fallback */ }
  if (!/\.(png|jpe?g|webp|gif|avif)$/i.test(filename)) filename = `${filename || `bodong-output-${attemptId || Date.now()}`}.png`;
  return filename;
}

function sanitizeFilename(value) {
  const safe = String(value ?? "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").trim();
  return (safe || `bodong-output-${Date.now()}.png`).slice(0, 180);
}

function sanitizeRelativeFolder(value) {
  return String(value ?? "").split(/[\\/]+/).map((part) => sanitizeFilename(part))
    .filter((part) => part && part !== "." && part !== "..").slice(0, 8).join("/");
}

async function bridgeFetch(path, { method = "GET", body, workerId = null, workerPool = null } = {}) {
  const { pairingToken } = await chrome.storage.local.get("pairingToken");
  if (!pairingToken) throw new Error("Chưa nhập mã ghép nối từ Idea Radar");
  const response = await fetch(`${BRIDGE}${path}`, {
    method,
    signal: AbortSignal.timeout(20_000),
    headers: { "content-type": "application/json", "x-idea-radar-token": pairingToken, "x-idea-radar-version": VERSION, "x-idea-radar-platform": AIDESIGN_PLATFORM, ...(workerId ? { 'x-idea-radar-worker': workerId } : {}), ...(workerPool ? { 'x-idea-radar-worker-pool': workerPool.join(',') } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Bridge ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return { ok: true, ...data };
}
