import { buildCandidateVariantRows, buildPromptlessCandidateRows, convertLegacyAutoQueue, reconcileQueueWithBodongJobs } from "./prompt-lab-state.js";
import { buildLinkedNumberYearPairs, buildTemplateSeriesRows, parseSeriesValues, resolveTemplateSeriesAxis } from "./number-series.js";
import { groupTrackedShops } from "./etsy-shop-groups.js";
import {filterEtsyLibrary,etsyPage} from './etsy-library-view.js';
import {setupEtsyWorkspace,workflowSelect} from './etsy-workspace.js';
import {setupKeywordExplorer} from './etsy-keyword-explorer.js';
import { fetchWithDeadline, patchReviewPanel, reviewPage, newerReviewJobs, localRequestTimeout, outputAttemptNumber } from "./review-runtime.js";
import { createOutputDirectoryChooser, directoryPickerError } from "./output-directory.js";
import { chooseOutputFolder } from './output-folder-dialog.js';
import { filterMerchIdeas, mergeIdeaInputs } from './idea-library-state.js';

const $ = (selector) => document.querySelector(selector);
const ETSY_SHOP_TARGET_STORAGE_KEY = "idea-radar.etsy-shop-target";
const ETSY_LIBRARY_SORT_STORAGE_KEY = "idea-radar.etsy-library-sort";
const ETSY_KEYWORD_SCAN_MODE_STORAGE_KEY = "idea-radar.etsy-keyword-scan-mode";
const ETSY_LISTING_TARGET_STORAGE_KEY = "idea-radar.etsy-listing-target";
const ETSY_SHOP_SORT_STORAGE_KEY = "idea-radar.etsy-shop-sort";
const state = { mode: "keyword", view: "discover", result: null, liveResult: null, collectedItems: [], showingDemo: false, selectedIds: new Set(), selectedOutputAttemptIds: new Set(), outputDirectoryHandle: null, outputDirectoryName: null, aiConfigured: false, runEpoch: 0, workflowSettings: { autoRetryQaMaxAttempts: 3, failedJobRetryMaxAttempts: 2, autoResumeInterruptedMaxAttempts: 10, templateSeriesMaxItems: 100 }, activeRunId: null, plan: null, promptLab: { queue: [], numberSeries: defaultTemplateSeriesState(), mode: "single", dispatchStrategy: "auto_bulk", sequenceIntervalSeconds: 30, scheduleDate: defaultBodongScheduleDate(), scheduleTime: "02:00", autoRetryQa: false, autoResumeInterrupted: true, lastJobId: null, lastBatchId: null }, bodongJobId: null, bodongBatchId: null, bodongCompanionReady: false, recoverableBodongJobId: null, cancelableBodongTarget: null, bodongReviewJobs: [], restoringRun: false, saveTimer: null, etsyLibrary: { shops: [], listings: [], stats: {}, filters: null }, etsyFiltersDirty: false, etsySelectedIds: new Set(), etsyJobId: null, etsyJob: null, etsyPollTimer: null, etsySchedules: [] };
const metricLabels = { readability: "Readability", compositionClarity: "Composition", extensibility: "Extensibility", originalityHeadroom: "Originality", redesignHdFit: "HD fit", queryRelevance: "Query match", marketRank: "Market rank", sourceCompleteness: "Source data", views24h: "Views 24h", carts: "In carts", sales24h: "Bought 24h" };
const outputFolderChooser = createOutputDirectoryChooser({
  pick: async (path = null) => {
    if (path === null) return chooseOutputFolder({ api, initialPath: state.outputDirectoryHandle?.path || '' });
    const result = await api("/v1/output-downloads/folder", path === null ? {} : { path });
    if (result.cancelled) throw Object.assign(new Error("Hộp chọn thư mục Windows đã đóng mà chưa chọn nơi lưu."), { name: "AbortError" });
    return result.folder;
  },
  persist: async () => {}, // The Windows service persists before returning a folder.
  read: async () => (await getApi("/v1/output-downloads/folder")).folder,
  selected: handle => {
    state.outputDirectoryHandle = handle;
    state.outputDirectoryName = handle.name;
    renderBodongOutputReview({ force: true });
  },
  busy: value => { state.outputDirectoryPicking = value; renderBodongOutputReview({ force: true }); },
});
const bodongModes = {
  cloner: ["Cloner", "images", "bulk_cloner"], bulk_cloner: ["Bulk Cloner", "images", "cloner"], cloner_hd: ["Cloner HD", "images", "bulk_cloner_hd"], bulk_cloner_hd: ["Bulk Cloner HD", "images", "cloner_hd"], cloner_full_hd: ["Cloner Full HD", "images", "bulk_cloner_full_hd"], bulk_cloner_full_hd: ["Bulk Cloner Full HD", "images", "cloner_full_hd"],
  redesign: ["Redesign", "prompt", "bulk_redesign"], bulk_redesign: ["Bulk Redesign", "bulk-prompt", "redesign"], single_hd: ["Redesign HD", "prompt", "bulk_hd"], bulk_hd: ["Bulk Redesign HD", "bulk-prompt", "single_hd"], redesign_full_hd: ["Redesign Full HD", "prompt", "bulk_redesign_full_hd"], bulk_redesign_full_hd: ["Bulk Redesign Full HD", "bulk-prompt", "redesign_full_hd"],
  redesign_custom: ["Redesign Custom", "prompt"], custom_bootleg: ["Custom Bootleg", "bootleg"], redesign_auto: ["Redesign Auto", "similarity"], redesign_style: ["Redesign Style", "studio"], redesign_sll: ["Redesign SLL", "quantity"], mockup_2d: ["Mockup 2D", "mockup-2d"], change_mockup: ["Change Mockup", "niche"], add_mockup: ["Add Mockup", "dual-images"],
};
const candidateFilterProfileHelp = {
  balanced: "Giữ độ liên quan tốt nhưng vẫn đủ rộng để tìm nhiều cách thể hiện của cùng niche.",
  focused: "Ít nhất 67% từ khóa chính khớp trong title/brand; hữu ích cho query dài. Đây là khớp từ, không đánh giá ngữ nghĩa.",
  exact_phrase: "Title phải chứa nguyên cụm keyword, đúng thứ tự từ; bỏ qua hoa/thường và dấu câu. Phù hợp tìm quote cụ thể.",
  potential_50_plus: "Giá > $15 · sales ≥ 50/30 days. Không giới hạn review, rating hoặc cạnh tranh exact-title.",
  potential_standard: "Giá > $15 · sales ≥ 50/30 days · exact-title ≤ 1000. Không giới hạn review/rating; có truy vấn nguyên văn title để đo cạnh tranh.",
  potential_strict: "Giá > $15 · sales ≥ 50/30 days · exact-title ≥ 1000. Không giới hạn review/rating; có truy vấn nguyên văn title để đo cạnh tranh.",
};

state.merchLibrary = { ideas: [], stats: {} };
state.merchSelectedIds = new Set();
state.promptInputSelection = new Set();
state.merchLibraryPage = 0;
state.merchChromeJobId = null;
const merchChromeWatchers = new Map();
$("#merch-browser").addEventListener('change', scheduleRunSave);
$("#merch-open-worker").addEventListener('click', () => {
  void requestCompanionAction('OPEN_WORKER', { kind: 'amazon' }, 7000).then(result => { if (!result?.ok) toast(result?.error || 'Chưa có cửa sổ quét Amazon', true); }).catch(error=>toast(error.message,true));
});
$("#merch-chrome-cancel").addEventListener('click', async () => {
  if (!state.merchChromeJobId) return;
  try {
    const stopping = requestCompanionAction('STOP_AMAZON_SCAN', { jobId: state.merchChromeJobId }, 7000).catch(()=>null);
    const job = await api(`/v1/marketplace/chrome/jobs/${state.merchChromeJobId}/cancel`, {});
    await stopping; toast(job.message || 'Đã dừng lượt quét Chrome; giữ dữ liệu đã lưu.');
  }
  catch (error) { toast(error.message, true); }
});
$("#merch-chrome-resume").addEventListener('click', async () => {
  const id = state.merchChromeJobId; if (!id) return;
  try { await api(`/v1/marketplace/chrome/jobs/${id}/resume`, {}); attachMerchChromeJob(id, state.activeRunId, state.runEpoch); }
  catch (error) { toast(error.message, true); }
});

async function collectMarketplace(payload, runId, epoch) {
  if ($("#merch-browser").value === 'edge') {
    if (state.merchChromeJobId) {
      const prior = await getApi(`/v1/marketplace/chrome/jobs/${state.merchChromeJobId}`).catch(()=>null);
      if (prior && ['QUEUED','RUNNING','BLOCKED'].includes(prior.status)) throw new Error('Dừng lượt Chrome đang dở trước khi chuyển sang Edge dự phòng.');
    }
    return api('/v1/marketplace/collect', { ...payload, browser: 'edge' });
  }
  const job = await api('/v1/marketplace/chrome/jobs', { ...payload, browser: 'chrome', runId });
  if (runContextIsCurrent(runId, epoch)) { state.merchChromeJobId = job.jobId; $("#merch-chrome-actions").hidden = false; $("#merch-chrome-cancel").hidden = false; await saveCurrentRun(); }
  return waitMerchChromeJob(job.jobId, runId, epoch);
}

function waitMerchChromeJob(id, runId, epoch) {
  const key = `${id}:${epoch}`;
  if (merchChromeWatchers.has(key)) return merchChromeWatchers.get(key);
  const task = (async () => {
    try { const response = await requestCompanionAction('START_AMAZON_SCAN', { jobId: id }, 10000); if (!response?.ok) throw new Error(response?.error || 'Companion chưa sẵn sàng'); }
    catch (error) { if (runContextIsCurrent(runId, epoch)) toast(`Lượt quét đã lưu. Hãy Reload Companion bản mới và cho phép Amazon, rồi bấm Tiếp tục. ${error.message}`, true); }
    let failures = 0;
    while (runContextIsCurrent(runId, epoch) && state.merchChromeJobId === id) {
      const actions = $("#merch-chrome-actions"); actions.hidden = false;
      const status = state.mode === 'search_result_url' ? $("#direct-collector-status") : $("#collector-status");
      status.hidden = false;
      let job;
      try { job = await getApi(`/v1/marketplace/chrome/jobs/${id}`); failures = 0; }
      catch (error) { status.textContent = 'Mất kết nối tạm thời · giữ tiến độ, đang thử lại'; if (++failures > 10) throw error; await new Promise(r=>setTimeout(r,3000)); continue; }
      status.textContent = job.message || 'Chờ Companion Chrome';
      $("#merch-chrome-resume").hidden = !['BLOCKED','FAILED','QUEUED','CANCELLED'].includes(job.status);
      $("#merch-chrome-cancel").hidden = ['COMPLETED','CANCELLED','FAILED'].includes(job.status);
      if (job.status === 'COMPLETED' || (['BLOCKED','CANCELLED'].includes(job.status) && job.result)) return job.result;
      if (['FAILED','CANCELLED'].includes(job.status)) throw new Error(job.message || 'Lượt quét đã dừng');
      if (job.status === 'BLOCKED') throw new Error(job.message);
      await new Promise(resolve=>setTimeout(resolve,1500));
    }
    return null;
  })().finally(()=>merchChromeWatchers.delete(key));
  merchChromeWatchers.set(key, task); return task;
}

function attachMerchChromeJob(id, runId, epoch) {
  void waitMerchChromeJob(id, runId, epoch).then(result => {
    if (!result || !runContextIsCurrent(runId, epoch) || state.merchChromeJobId !== id) return;
    renderPlan(result.plan); state.result = result.candidateResult; state.liveResult = state.result;
    state.collectedItems = result.collection.items; state.showingDemo = false; state.selectedIds.clear();
    renderCandidates(state.result); $("#refs").value = state.collectedItems.map(item=>item.productUrl || item.imageUrl).join('\n');
    const status = $("#collector-status"); status.hidden = false; status.textContent = collectionFunnelText(result); scheduleRunSave();
  }).catch(error => { if (runContextIsCurrent(runId, epoch)) toast(error.message, true); });
}

async function restoreMerchChromeJob(id, runId, epoch) {
  try {
    const job = await getApi(`/v1/marketplace/chrome/jobs/${id}`);
    if (!runContextIsCurrent(runId, epoch) || state.merchChromeJobId !== id) return;
    $("#merch-chrome-actions").hidden = false;
    $("#merch-chrome-resume").hidden = !['BLOCKED','FAILED','QUEUED','CANCELLED'].includes(job.status);
    $("#merch-chrome-cancel").hidden = ['COMPLETED','CANCELLED','FAILED'].includes(job.status);
    // A completed import must not be replayed over manual removals/selections
    // every time the browser refreshes or switches back to this session.
    if (['COMPLETED','CANCELLED','FAILED','BLOCKED'].includes(job.status)
      && state.result?.run?.chromeJobId === id) {
      const status = $("#collector-status"); status.hidden = false; status.textContent = job.message;
      return;
    }
    attachMerchChromeJob(id, runId, epoch);
  } catch (error) { if (runContextIsCurrent(runId, epoch)) toast(error.message,true); }
}

function defaultTemplateSeriesState() {
  return {
    sourceType: "AMAZON_PRODUCT",
    productUrl: "",
    imageUrl: "",
    uploadedImageUrl: "",
    uploadedFilename: "",
    axis: "NUMBER_ARTWORK",
    sourceValue: "2",
    targets: "3-10",
    secondarySourceValue: "",
    secondaryLabel: "EST.",
    relationConstant: "",
    keepParts: "",
    keepAnalysis: null,
    promptTemplate: "",
  };
}

function defaultBodongScheduleDate() {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  return localDateValue(date);
}

function localDateValue(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

document.querySelectorAll(".source-tabs button").forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));
document.querySelectorAll(".topbar nav button[data-view]").forEach((button) => button.addEventListener("click", () => showView(button.dataset.view)));
$("#query-form").addEventListener("submit", createQuery);
$("#collect-auto").addEventListener("click", collectAutomatically);
$("#direct-form").addEventListener("submit", addDirect);
$("#direct-form").addEventListener("input", scheduleRunSave);
$("#analyze").addEventListener("click", analyzeRefs);
$("#demo").addEventListener("click", loadDemo);
$("#save-vision-config").addEventListener("click", saveVisionConfig);
$("#vision-key-list").addEventListener("click", manageVisionKey);
$("#candidate-select-visible").addEventListener("click", selectVisibleCandidates);
$("#vision-clear-selection").addEventListener("click", clearCandidateSelection);
$("#add-selected-promptless").addEventListener("click", addSelectedCandidatesToPromptlessQueue);
$("#remove-selected-candidates").addEventListener("click", removeSelectedCandidates);
$("#create-auto-variants").addEventListener("click", createAutoVariantQueue);
$("#create-style-variants").addEventListener("click", createStyleVariantQueue);
$("#candidate-grid").addEventListener("change", (event) => {
  if (!event.target.matches(".candidate-select")) return;
  const selected = state.showingDemo ? state.selectedIds : state.merchSelectedIds;
  if (event.target.checked) selected.add(event.target.dataset.candidateId);
  else selected.delete(event.target.dataset.candidateId);
  updateCandidateSelectionSummary();
  scheduleRunSave();
});
$("#new-run").addEventListener("click", createNewRun);
$("#delete-run").addEventListener("click", deleteCurrentRun);
$("#run-selector").addEventListener("change", switchRun);
$("#add-number-series-to-queue").addEventListener("click", addNumberSeriesToQueue);
$("#analyze-template-series-keep").addEventListener("click", analyzeTemplateSeriesKeep);
for (const id of ["number-series-product-url", "template-series-image-url", "template-series-source-type", "template-series-axis", "template-series-source-value", "number-series-targets", "template-series-secondary-source", "template-series-secondary-label", "template-series-relation-constant", "template-series-keep-parts", "template-series-prompt-template"]) {
  $(`#${id}`).addEventListener("input", captureNumberSeriesState);
}
$("#template-series-source-type").addEventListener("change", renderTemplateSeriesSourceFields);
$("#template-series-image-file").addEventListener("change", () => {
  const file = $("#template-series-image-file").files?.[0];
  $("#template-series-upload-status").textContent = file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB` : "PNG/JPG/WebP · tối đa 20 MB";
  renderNumberSeriesPreview();
});
$("#clear-execution-queue").addEventListener("click", clearExecutionQueue);
$("#reconcile-interrupted-queue").addEventListener("click", reconcileInterruptedQueue);
document.querySelectorAll("[data-execution-mode]").forEach((button) => button.addEventListener("click", () => setExecutionMode(button.dataset.executionMode)));
$("#single-hd-output").addEventListener("click", handleExecutionAction);
$("#bulk-hd-output").addEventListener("click", handleExecutionAction);
$("#copy-pairing-token").addEventListener("click", copyPairingToken);
$("#send-to-bodong").addEventListener("click", sendToBodong);
$("#recover-bodong-job").addEventListener("click", recoverInterruptedBodongJob);
$("#cancel-bodong-run").addEventListener("click", cancelBodongRun);
$("#bodong-dispatch-strategy").addEventListener("change", changeDispatchStrategy);
$("#bodong-sequence-interval").addEventListener("change", changeDispatchStrategy);
$("#bodong-schedule-date").addEventListener("change", changeDispatchStrategy);
$("#bodong-schedule-time").addEventListener("change", changeDispatchStrategy);
$("#bodong-auto-resume").addEventListener("change", () => { state.promptLab.autoResumeInterrupted = $("#bodong-auto-resume").checked; scheduleRunSave(); });
$("#save-workflow-settings").addEventListener("click", saveWorkflowSettings);
$("#bodong-mode-select").addEventListener("change", changeBodongMode);
$("#bodong-mode-options").addEventListener("input", () => { state.promptLab.bodongOptions = captureBodongOptions(); scheduleRunSave(); });
$("#bodong-mode-options").addEventListener("change", () => { state.promptLab.bodongOptions = captureBodongOptions(); scheduleRunSave(); });
$("#bodong-output-review").addEventListener("click", handleOutputReviewAction);
$("#bodong-output-review").addEventListener("change", handleOutputDownloadSelection);
$("#refresh-output-review").addEventListener("click", () => { renderBodongOutputReview({ force: true }); void refreshBodongReviewSnapshot(); });
$("#refs").addEventListener("input", scheduleRunSave);
$("#query-form").addEventListener("input", scheduleRunSave);
$("#filter-profile").addEventListener("change", renderCandidateFilterProfileHelp);
$("#merch-collection-mode").addEventListener("change", () => { renderMerchCollectionMode(); scheduleRunSave(); });
$("#etsy-start-scan").addEventListener("click", startEtsyKeywordScan);
$("#etsy-keyword-scan-mode").addEventListener("change", persistEtsyKeywordScanMode);
$("#etsy-shop-sort").addEventListener("change", persistEtsyShopSort);
$("#etsy-shop-target").addEventListener("change", persistEtsyShopTarget);
$("#etsy-listing-target").addEventListener("change", persistEtsyListingTarget);
$("#etsy-refresh-all").addEventListener("click", () => startEtsyScan("ALL_TRACKED"));
$("#etsy-refresh-listings").addEventListener("click", () => startEtsyScan("EXISTING_LISTINGS"));
$("#etsy-stop-scan").addEventListener("click", stopEtsyScan);
$("#etsy-resume-scan").addEventListener("click", resumeEtsyScan);
$("#etsy-background-workers").addEventListener("change", saveBackgroundBrowserMode);
$("#etsy-save-pacing").addEventListener("click", saveEtsyPacingSettings);
$("#etsy-pacing-enabled").addEventListener("change", renderEtsyPacingEnabled);
$("#bodong-background-workers").addEventListener("change", saveBackgroundBrowserMode);
$("#open-etsy-worker").addEventListener("click", () => showBrowserWorker("etsy"));
$("#open-bodong-worker").addEventListener("click", () => showBrowserWorker("bodong"));
$("#etsy-create-schedule").addEventListener("click", createEtsySchedule);
$("#etsy-schedule-repeat-enabled").addEventListener("change", renderEtsyScheduleRepeat);
$("#etsy-cancel-schedule-edit").addEventListener("click", resetEtsyScheduleEditor);
$("#etsy-schedule-list").addEventListener("click", handleEtsyScheduleAction);
$("#etsy-save-filters").addEventListener("click", saveEtsyFilters);
for (const id of ["etsy-auto-remove-empty-shops", "etsy-exclude-copyright", "etsy-copyright-terms", "etsy-exclude-products", "etsy-product-terms", "etsy-require-apparel", "etsy-apparel-terms"]) {
  $(`#${id}`).addEventListener("input", () => { state.etsyFiltersDirty = true; });
}
$("#etsy-library-filter").addEventListener("input", renderEtsyLibrary);
$("#etsy-library-sort").addEventListener("change", persistEtsyLibrarySort);
$("#etsy-select-visible").addEventListener("click", selectVisibleEtsyListings);
$("#etsy-clear-selection").addEventListener("click", clearEtsySelection);
$("#etsy-add-queue").addEventListener("click", addSelectedEtsyToQueue);
$("#etsy-delete-listings").addEventListener("click", deleteSelectedEtsyListings);
$("#etsy-listing-grid").addEventListener("change", handleEtsyListingSelection);
$("#etsy-shop-list").addEventListener("click", handleEtsyShopAction);
$("#etsy-import-shops").addEventListener("click", importEtsyShops);
setupEtsyWorkspace({state,render:renderEtsyLibrary,scan:startEtsyScan,toast});
const keywordExplorer=setupKeywordExplorer({startScan:startEtsyScan,toast});
loadGeminiConfig();
loadWorkflowSettings();
loadBodongBridge();
restoreRuns();
setupIdeaLibraries();
void loadMerchLibrary();
renderCandidateFilterProfileHelp();
renderMerchCollectionMode();
renderBodongModeOptions();
syncExecutionMode();
renderDispatchStrategy();
restoreNumberSeriesState();
void restoreOutputDirectoryHandle();
restoreEtsyLibrarySort();
void loadEtsyLibrary();
void restoreEtsyJob();
void loadEtsySchedules();
restoreEtsyShopTarget();
restoreEtsyShopSort();
restoreEtsyKeywordScanMode();
setInterval(() => void refreshBodongReviewSnapshot(), 5_000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refreshBodongReviewSnapshot();
});
window.addEventListener("online", () => void refreshBodongReviewSnapshot());
window.addEventListener("pageshow", () => void refreshBodongReviewSnapshot());
setInterval(() => void loadEtsySchedules({ quiet: true }), 10_000);
let etsySidebarResizePending = false;
function queueEtsySidebarResize() {
  if (etsySidebarResizePending) return;
  etsySidebarResizePending = true;
  requestAnimationFrame(() => {
    etsySidebarResizePending = false;
    if (state.view !== "etsy-spy") return;
    const sidebar = $(".etsy-spy-control");
    const top = Math.max(sidebar.getBoundingClientRect().top, $(".topbar").getBoundingClientRect().bottom + 18);
    sidebar.style.setProperty("--etsy-sidebar-height", `${Math.max(220, window.innerHeight - top - 16)}px`);
  });
}
window.addEventListener("scroll", queueEtsySidebarResize, { passive: true });
window.addEventListener("resize", queueEtsySidebarResize, { passive: true });

let merchSidebarResizePending = false;
function queueMerchSidebarResize() {
  if (merchSidebarResizePending) return;
  merchSidebarResizePending = true;
  requestAnimationFrame(() => {
    merchSidebarResizePending = false;
    if (state.view !== "discover") return;
    const sidebar = $("#discover-view > .control-panel");
    const top = Math.max(sidebar.getBoundingClientRect().top, $(".topbar").getBoundingClientRect().bottom + 22);
    sidebar.style.setProperty("--merch-sidebar-height", `${Math.max(220, window.innerHeight - top - 16)}px`);
  });
}
window.addEventListener("scroll", queueMerchSidebarResize, { passive: true });
window.addEventListener("resize", queueMerchSidebarResize, { passive: true });
queueMerchSidebarResize();

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll(".source-tabs button").forEach((button) => button.classList.toggle("active", button.dataset.mode === mode));
  $("#query-form").hidden = mode !== "keyword";
  $("#direct-form").hidden = mode === "keyword";
  const labels = {
    search_result_url: "URL trang kết quả",
    product_url: "URL sản phẩm",
    image_url: "URL ảnh artwork / mockup",
  };
  if (labels[mode]) {
    $("#direct-label").childNodes[0].nodeValue = labels[mode];
  }
  $("#search-url-options").hidden = mode !== "search_result_url";
  $("#direct-filter-options").hidden = mode !== "search_result_url";
  $("#direct-submit").innerHTML = mode === "search_result_url"
    ? "<span>✦</span> Thu thập refs từ URL"
    : "<span>✦</span> Đưa vào Candidate Pool";
}

function showView(view) {
  state.view = view;
  document.querySelectorAll(".topbar nav button[data-view]").forEach((button) => button.classList.toggle("nav-active", button.dataset.view === view));
  const promptLabView = view === "prompt-lab" || view === "output-review";
  $("#discover-view").hidden = view !== "discover";
  $("#etsy-spy-view").hidden = view !== "etsy-spy";
  $("#prompt-lab-view").hidden = !promptLabView;
  if (view === "discover") {
    renderCandidates(state.result);
    $("#discover-view").scrollIntoView({ behavior: "smooth", block: "start" });
    queueMerchSidebarResize();
  } else if (view === "etsy-spy") {
    renderEtsyLibrary();
    void loadEtsyLibrary();
    $("#etsy-spy-view").scrollIntoView({ behavior: "smooth", block: "start" });
    queueEtsySidebarResize();
  } else if (view === "prompt-lab") {
    renderPromptLab();
    $("#prompt-lab-view").scrollIntoView({ behavior: "smooth", block: "start" });
  } else {
    renderPromptLab();
    renderBodongOutputReview();
    requestAnimationFrame(() => $("#output-review-anchor").scrollIntoView({ behavior: "smooth", block: "start" }));
  }
}

async function loadEtsyLibrary() {
  try {
    state.etsyLibrary = await getApi("/v1/etsy/library");
    const knownIds = new Set([...(state.etsyLibrary.listings ?? []),...(state.etsyLibrary.archivedListings??[])].map((item) => String(item.listingId)));
    state.etsySelectedIds = new Set([...state.etsySelectedIds].filter((id) => knownIds.has(String(id))));
    if (!state.etsyFiltersDirty) renderEtsyFilterSettings();
    renderEtsyLibrary();
  } catch (error) {
    if (state.view === "etsy-spy") toast(`Không tải được thư viện Etsy: ${error.message}`, true);
  }
}

async function loadEtsySchedules({ quiet = false } = {}) {
  try {
    const result = await getApi("/v1/etsy/schedules");
    state.etsySchedules = Array.isArray(result.schedules) ? result.schedules : [];
    renderEtsySchedules();
    const { job } = await getApi("/v1/etsy/jobs/latest");
    if (job?.scheduleId) {
      state.etsyJob = job;
      state.etsyJobId = job.jobId;
      renderEtsyJob(job);
      if (state.view === "etsy-spy") await loadEtsyLibrary();
    }
  } catch (error) {
    if (!quiet && state.view === "etsy-spy") toast(`Không tải được lịch Etsy: ${error.message}`, true);
  }
}

async function createEtsySchedule() {
  const button = $("#etsy-create-schedule");
  const editId = state.etsyScheduleEditId;
  const modes = [];
  if ($("#etsy-schedule-direct").checked) modes.push("SEARCH_RESULTS");
  if ($("#etsy-schedule-shops").checked) modes.push("DISCOVERED");
  button.disabled = true;
  try {
    const payload = {
      name: $("#etsy-schedule-name").value,
      keywords: $("#etsy-schedule-keywords").value,
      modes,
      listingTarget: normalizeEtsyListingTarget($("#etsy-schedule-listing-target").value),
      shopTarget: normalizeEtsyShopTarget($("#etsy-schedule-shop-target").value),
      shopSort: normalizeEtsyShopSort($("#etsy-schedule-shop-sort").value),
      gapMinutes: Number($("#etsy-schedule-gap").value),
      repeatEnabled: $("#etsy-schedule-repeat-enabled").checked,
      repeatEveryMinutes: Number($("#etsy-schedule-repeat").value),
      missedRunPolicy: "RUN_ONCE",
    };
    const schedule = editId
      ? await putApi(`/v1/etsy/schedules/${encodeURIComponent(editId)}`, payload)
      : await api("/v1/etsy/schedules", payload);
    resetEtsyScheduleEditor();
    await loadEtsySchedules({ quiet: true });
    toast(editId
      ? `Đã cập nhật lịch ${schedule.keywords.length} keyword.${schedule.repeatEnabled ? " Đã bật lặp theo chu kỳ." : " Chạy một lần; hết danh sách sẽ dừng."}`
      : `Đã lưu lịch ${schedule.keywords.length} keyword · lượt đầu sẽ tự chạy khi Companion sẵn sàng.`);
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
}

function editEtsySchedule(scheduleId) {
  const schedule = state.etsySchedules.find((item) => item.scheduleId === scheduleId);
  if (!schedule) return toast("Lịch này không còn tồn tại. Hãy tải lại danh sách lịch.", true);
  state.etsyScheduleEditId = scheduleId;
  $("#etsy-schedule-name").value = schedule.name || "";
  $("#etsy-schedule-keywords").value = schedule.keywords.join("\n");
  $("#etsy-schedule-direct").checked = schedule.modes.includes("SEARCH_RESULTS");
  $("#etsy-schedule-shops").checked = schedule.modes.includes("DISCOVERED");
  $("#etsy-schedule-listing-target").value = schedule.listingTarget;
  $("#etsy-schedule-shop-target").value = schedule.shopTarget;
  $("#etsy-schedule-shop-sort").value = schedule.shopSort;
  $("#etsy-schedule-gap").value = schedule.gapMinutes;
  $("#etsy-schedule-repeat").value = schedule.repeatEveryMinutes;
  $("#etsy-schedule-repeat-enabled").checked = schedule.repeatEnabled !== false;
  renderEtsyScheduleRepeat();
  $("#etsy-schedule-editor-title").textContent = "Chỉnh sửa lịch";
  $("#etsy-create-schedule").textContent = "Lưu thay đổi";
  $("#etsy-cancel-schedule-edit").hidden = false;
  $("#etsy-schedule-edit-note").hidden = false;
  $("#etsy-schedule-edit-note").textContent = schedule.cycle
    ? "Keyword và thông số quét mới áp dụng từ chu kỳ kế tiếp. Tùy chọn lặp được xét khi chu kỳ hiện tại kết thúc. Lưu không tự bật lịch đang dừng."
    : "Thay đổi áp dụng cho lượt chạy kế tiếp; lưu sẽ không tự bật lịch đang tạm dừng.";
  $("#etsy-schedule-editor").open = true;
  const sidebar = $(".etsy-spy-control");
  sidebar.scrollTo({ top: sidebar.scrollTop + $("#etsy-schedule-editor").getBoundingClientRect().top - sidebar.getBoundingClientRect().top - 12, behavior: "smooth" });
}

function resetEtsyScheduleEditor() {
  state.etsyScheduleEditId = null;
  $("#etsy-schedule-name").value = "";
  $("#etsy-schedule-keywords").value = "";
  $("#etsy-schedule-direct").checked = true;
  $("#etsy-schedule-shops").checked = true;
  $("#etsy-schedule-listing-target").value = "30";
  $("#etsy-schedule-shop-target").value = "8";
  $("#etsy-schedule-shop-sort").value = "date_desc";
  $("#etsy-schedule-gap").value = "20";
  $("#etsy-schedule-repeat").value = "60";
  $("#etsy-schedule-repeat-enabled").checked = true;
  renderEtsyScheduleRepeat();
  $("#etsy-schedule-editor-title").textContent = "＋ Tạo lịch mới";
  $("#etsy-create-schedule").textContent = "Lưu lịch & chạy";
  $("#etsy-cancel-schedule-edit").hidden = true;
  $("#etsy-schedule-edit-note").hidden = true;
  $("#etsy-schedule-editor").open = false;
}

function renderEtsyScheduleRepeat() {
  const enabled = $("#etsy-schedule-repeat-enabled").checked;
  $("#etsy-schedule-repeat-field").hidden = !enabled;
  $("#etsy-schedule-repeat").disabled = !enabled;
}

async function handleEtsyScheduleAction(event) {
  const button = event.target.closest("button[data-etsy-schedule-action]");
  if (!button) return;
  const scheduleId = button.dataset.scheduleId;
  const action = button.dataset.etsyScheduleAction;
  if (!scheduleId) return;
  if (action === "edit") return editEtsySchedule(scheduleId);
  if (action === "delete" && !window.confirm("Xóa lịch này? Thư viện ứng viên đã quét vẫn được giữ nguyên.")) return;
  button.disabled = true;
  try {
    if (action === "delete") {
      await deleteApi(`/v1/etsy/schedules/${encodeURIComponent(scheduleId)}`);
      if (state.etsyScheduleEditId === scheduleId) resetEtsyScheduleEditor();
    }
    else await api(`/v1/etsy/schedules/${encodeURIComponent(scheduleId)}/${action}`, {});
    await loadEtsySchedules({ quiet: true });
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
}

function renderEtsySchedules() {
  const schedules = state.etsySchedules ?? [];
  $("#etsy-schedule-count").textContent = schedules.length;
  $("#etsy-schedule-list").innerHTML = schedules.length ? schedules.map((schedule) => {
    const progress = schedule.progress;
    const current = progress?.currentStep;
    const modeLabel = current?.scanScope === "SEARCH_RESULTS" ? "kết quả keyword" : "shop";
    const statusLabel = {
      IDLE: "Đang chờ chu kỳ kế tiếp", WAITING: "Chờ đến lượt", WAITING_FOR_COMPANION: "Chờ Companion",
      RUNNING: "Đang quét", COOLDOWN: "Đang nghỉ", PAUSED: "Đã tạm dừng", PAUSED_VERIFICATION: "Tạm dừng · Etsy Verification", PAUSED_REVIEW: "Tạm dừng · cần kiểm tra trang Etsy", COMPLETED: "Đã kết thúc lượt quét",
    }[schedule.status] || schedule.status;
    const timing = schedule.status === "IDLE" && schedule.nextRunAt
      ? `Lượt tới ${formatScheduleDate(schedule.nextRunAt)}`
      : schedule.cycle?.nextStepAt && ["WAITING", "COOLDOWN"].includes(schedule.status)
        ? `Tiếp tục ${formatScheduleDate(schedule.cycle.nextStepAt)}` : "";
    const progressLabel = progress
      ? `${progress.current}/${progress.total}${current ? ` · ${escapeHtml(current.keyword)} · ${modeLabel}` : ""}`
      : `${schedule.keywords.length} keyword · ${schedule.modes.length} cách quét`;
    const pauseAction = schedule.enabled ? "pause" : "resume";
    const pauseLabel = schedule.enabled ? "Tạm dừng" : schedule.status === "PAUSED_VERIFICATION" ? "Đã xác minh · tiếp tục" : schedule.status === "PAUSED_REVIEW" ? "Đã kiểm tra · tiếp tục" : "Tiếp tục";
    return `<article class="etsy-schedule-card ${["PAUSED_VERIFICATION", "PAUSED_REVIEW"].includes(schedule.status) ? "warning" : ""}">
      <div><strong>${escapeHtml(schedule.name)}</strong><span>${escapeHtml(statusLabel)}</span></div>
      <small>${progressLabel}</small><small>${timing}${timing ? " · " : ""}nghỉ ${schedule.gapMinutes} phút · ${schedule.repeatEnabled !== false ? `lặp sau ${schedule.repeatEveryMinutes} phút` : "chạy một lần"}</small>
      ${schedule.lastError ? `<small class="etsy-schedule-error">${escapeHtml(schedule.lastError)}</small>` : ""}
      <div class="etsy-schedule-actions"><button type="button" data-etsy-schedule-action="edit" data-schedule-id="${schedule.scheduleId}">Chỉnh sửa</button>${schedule.status !== "COMPLETED" ? `<button type="button" data-etsy-schedule-action="${pauseAction}" data-schedule-id="${schedule.scheduleId}">${pauseLabel}</button>` : ""}<button type="button" data-etsy-schedule-action="run-now" data-schedule-id="${schedule.scheduleId}">${schedule.status === "COMPLETED" ? "Chạy lại" : "Chạy ngay"}</button><button class="danger" type="button" data-etsy-schedule-action="delete" data-schedule-id="${schedule.scheduleId}">Xóa</button></div>
    </article>`;
  }).join("") : "<small>Chưa có lịch.</small>";
}

function formatScheduleDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function renderEtsyFilterSettings() {
  const filters = state.etsyLibrary?.filters;
  if (!filters) return;
  $("#etsy-auto-remove-empty-shops").checked = filters.autoRemoveEmptyShops !== false;
  $("#etsy-exclude-copyright").checked = filters.excludeCopyrightRisk !== false;
  $("#etsy-copyright-terms").value = (filters.copyrightTerms ?? []).join("\n");
  $("#etsy-exclude-products").checked = filters.excludeUnrelatedProducts !== false;
  $("#etsy-product-terms").value = (filters.unrelatedProductTerms ?? []).join("\n");
  $("#etsy-require-apparel").checked = filters.requireApparelProduct !== false;
  $("#etsy-apparel-terms").value = (filters.allowedProductTerms ?? []).join("\n");
  const cleanup = state.etsyLibrary.lastFilterCleanup;
  $("#etsy-filter-status").textContent = cleanup
    ? `Đã lưu · lần làm sạch gần nhất loại ${cleanup.removedListings ?? 0} listing và ${cleanup.removedShops ?? 0} shop rỗng.`
    : "Bộ lọc áp dụng cho cả lượt quét mới và dữ liệu đã lưu.";
}

async function saveEtsyFilters() {
  const button = $("#etsy-save-filters");
  button.disabled = true;
  try {
    const before = Number(state.etsyLibrary?.stats?.listings) || 0;
    state.etsyLibrary = await putApi("/v1/etsy/filters", {
      autoRemoveEmptyShops: $("#etsy-auto-remove-empty-shops").checked,
      excludeCopyrightRisk: $("#etsy-exclude-copyright").checked,
      copyrightTerms: $("#etsy-copyright-terms").value,
      excludeUnrelatedProducts: $("#etsy-exclude-products").checked,
      unrelatedProductTerms: $("#etsy-product-terms").value,
      requireApparelProduct: $("#etsy-require-apparel").checked,
      allowedProductTerms: $("#etsy-apparel-terms").value,
    });
    state.etsyFiltersDirty = false;
    const knownIds = new Set((state.etsyLibrary.listings ?? []).map((item) => String(item.listingId)));
    state.etsySelectedIds = new Set([...state.etsySelectedIds].filter((id) => knownIds.has(String(id))));
    renderEtsyFilterSettings();
    renderEtsyLibrary();
    const removed = Math.max(0, before - (Number(state.etsyLibrary?.stats?.listings) || 0));
    const removedShops = Number(state.etsyLibrary?.lastFilterCleanup?.removedShops) || 0;
    toast(`Đã lưu bộ lọc Etsy · loại ${removed} listing và ${removedShops} shop rỗng.`);
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = etsyJobIsRunning(state.etsyJob); }
}

async function restoreEtsyJob() {
  try {
    const { job } = await getApi("/v1/etsy/jobs/latest");
    if (!job) return renderEtsyJob(null);
    state.etsyJob = job;
    state.etsyJobId = job.jobId;
    renderEtsyJob(job);
    if (etsyJobIsRunning(job)) pollEtsyJob();
  } catch { /* Không chặn các khu vực khác khi worker chưa từng chạy. */ }
}

async function startEtsyScan(scanScope, options = {}) {
  let createdJobId=null;
  const keyword = $("#etsy-keyword").value.trim();
  if (["DISCOVERED", "SEARCH_RESULTS"].includes(scanScope) && !keyword) return toast("Hãy nhập keyword Etsy.", true);
  try {
    const shopTarget = normalizeEtsyShopTarget($("#etsy-shop-target").value);
    const listingTarget = normalizeEtsyListingTarget($("#etsy-listing-target").value);
    const shopSort = normalizeEtsyShopSort($("#etsy-shop-sort").value);
    if (scanScope === "DISCOVERED") persistEtsyShopTarget();
    if (scanScope === "SEARCH_RESULTS") persistEtsyListingTarget();
    if (scanScope !== "SEARCH_RESULTS") persistEtsyShopSort();
    if(options.listingIds && !options.listingIds.length) return toast('Hãy tick ít nhất một ứng viên',true);
    const job = await api("/v1/etsy/jobs", { keyword, scanScope, seeds:options.seeds,force:options.force,shopTarget, listingTarget, shopSort, shopSalesGroup: options.shopSalesGroup, listingIds:options.listingIds,detailProbeLimit:Number($('#etsy-detail-budget').value), executor: "EXTENSION" });
    createdJobId=job.jobId;
    state.etsyJob = job;
    state.etsyJobId = job.jobId;
    renderEtsyJob(job);
    if(!etsyJobIsRunning(job)){if(scanScope==='KEYWORD_DISCOVERY')await keywordExplorer.load();return;}
    const companion = await requestCompanionAction("START_ETSY_SCAN", { jobId: job.jobId }, 10000);
    if (!companion?.ok || !companion?.accepted) throw new Error(companion?.error || "Companion không nhận Etsy Spy job");
    pollEtsyJob();
  } catch (error) {
    // Never cancel an existing scan because a second start was rejected. A
    // newly created job also remains resumable through the Companion alarm.
    if(createdJobId)pollEtsyJob();
    toast(error.message,true);
  }
}

function startEtsyKeywordScan() {
  const scanScope = $("#etsy-keyword-scan-mode").value === "search_results" ? "SEARCH_RESULTS" : "DISCOVERED";
  return startEtsyScan(scanScope);
}

function normalizeEtsyShopTarget(value) {
  return Math.max(1, Math.min(30, Math.trunc(Number(value) || 8)));
}

function restoreEtsyShopTarget() {
  try { $("#etsy-shop-target").value = String(normalizeEtsyShopTarget(localStorage.getItem(ETSY_SHOP_TARGET_STORAGE_KEY))); }
  catch { $("#etsy-shop-target").value = "8"; }
}

function persistEtsyShopTarget() {
  const value = normalizeEtsyShopTarget($("#etsy-shop-target").value);
  $("#etsy-shop-target").value = String(value);
  try { localStorage.setItem(ETSY_SHOP_TARGET_STORAGE_KEY, String(value)); } catch { /* Trình duyệt có thể chặn storage. */ }
}

function normalizeEtsyShopSort(value) {
  return value === "custom" ? "custom" : "date_desc";
}

function restoreEtsyShopSort() {
  let value = "date_desc";
  try { value = localStorage.getItem(ETSY_SHOP_SORT_STORAGE_KEY) || value; } catch {}
  $("#etsy-shop-sort").value = normalizeEtsyShopSort(value);
}

function persistEtsyShopSort() {
  const value = normalizeEtsyShopSort($("#etsy-shop-sort").value);
  $("#etsy-shop-sort").value = value;
  try { localStorage.setItem(ETSY_SHOP_SORT_STORAGE_KEY, value); } catch {}
}

function normalizeEtsyListingTarget(value) {
  return Math.max(1, Math.min(100, Math.trunc(Number(value) || 30)));
}

function restoreEtsyKeywordScanMode() {
  let mode = "shops";
  try { mode = localStorage.getItem(ETSY_KEYWORD_SCAN_MODE_STORAGE_KEY) || mode; } catch {}
  $("#etsy-keyword-scan-mode").value = mode === "search_results" ? "search_results" : "shops";
  try { $("#etsy-listing-target").value = String(normalizeEtsyListingTarget(localStorage.getItem(ETSY_LISTING_TARGET_STORAGE_KEY))); }
  catch { $("#etsy-listing-target").value = "30"; }
  renderEtsyKeywordScanMode();
}

function persistEtsyKeywordScanMode() {
  try { localStorage.setItem(ETSY_KEYWORD_SCAN_MODE_STORAGE_KEY, $("#etsy-keyword-scan-mode").value); } catch {}
  renderEtsyKeywordScanMode();
}

function persistEtsyListingTarget() {
  const value = normalizeEtsyListingTarget($("#etsy-listing-target").value);
  $("#etsy-listing-target").value = String(value);
  try { localStorage.setItem(ETSY_LISTING_TARGET_STORAGE_KEY, String(value)); } catch {}
}

function renderEtsyKeywordScanMode() {
  const direct = $("#etsy-keyword-scan-mode").value === "search_results";
  $("#etsy-shop-target-field").hidden = direct;
  $("#etsy-listing-target-field").hidden = !direct;
  $("#etsy-target-help").textContent = direct
    ? "1–100 listing · kiểm tra views/carts trên từng listing."
    : "1–30 shop · số lớn sẽ chạy lâu hơn.";
  $("#etsy-start-scan").innerHTML = direct
    ? "<span>✦</span> Quét thẳng kết quả keyword"
    : "<span>✦</span> Tìm shop &amp; quét listing";
}

async function stopEtsyScan() {
  if (!state.etsyJobId) return;
  try {
    state.etsyJob = await deleteApi(`/v1/etsy/jobs/${encodeURIComponent(state.etsyJobId)}`);
    renderEtsyJob(state.etsyJob);
    clearEtsyPoll();
    await loadEtsyLibrary();
  } catch (error) { toast(error.message, true); }
}

async function resumeEtsyScan() {
  if (!state.etsyJobId) return;
  try {
    state.etsyJob = await api(`/v1/etsy/jobs/${encodeURIComponent(state.etsyJobId)}/resume`, {});
    renderEtsyJob(state.etsyJob);
    // Server retains the resumed job even if this immediate wake-up fails.
    // Companion's alarm will pick it up when the connection returns.
    void requestCompanionAction("START_ETSY_SCAN", { jobId: state.etsyJobId }, 10000).catch(() => {});
    pollEtsyJob();
  } catch (error) { toast(error.message, true); }
}

function pollEtsyJob() {
  clearEtsyPoll();
  const tick = async () => {
    try {
      const job = await getApi(`/v1/etsy/jobs/${encodeURIComponent(state.etsyJobId)}`);
      const previousCandidates = Number(state.etsyJob?.progress?.candidates) || 0;
      state.etsyJob = job;
      renderEtsyJob(job);
      if ((Number(job.progress?.candidates) || 0) !== previousCandidates || !etsyJobIsRunning(job)) await loadEtsyLibrary();
      if (etsyJobIsRunning(job)) state.etsyPollTimer = setTimeout(tick, 1800);
      else {clearEtsyPoll();if(job.scanScope==='KEYWORD_DISCOVERY')await keywordExplorer.load();}
    } catch (error) {
      renderEtsyJob({ ...state.etsyJob, message: `Tạm mất kết nối Idea Radar · sẽ kiểm tra lại: ${error.message}` });
      state.etsyPollTimer = setTimeout(tick, 5000);
    }
  };
  state.etsyPollTimer = setTimeout(tick, 500);
}

function clearEtsyPoll() {
  if (state.etsyPollTimer) clearTimeout(state.etsyPollTimer);
  state.etsyPollTimer = null;
}

function etsyJobIsRunning(job) {
  return Boolean(job && !["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"].includes(job.status));
}

function renderEtsyJob(job) {
  const running = etsyJobIsRunning(job);
  $("#etsy-start-scan").disabled = running;
  $("#etsy-refresh-all").disabled = running || !(state.etsyLibrary.shops ?? []).length;
  $("#etsy-refresh-listings").disabled = running || !(state.etsyLibrary.listings ?? []).length;
  $("#etsy-save-filters").disabled = running;
  for(const id of ['etsy-explorer-online','etsy-refresh-selected','etsy-refresh-stale'])$(`#${id}`).disabled=running;
  const shopGroups = groupTrackedShops(state.etsyLibrary.shops ?? []);
  document.querySelectorAll("button[data-etsy-refresh-group]").forEach((button) => {
    button.disabled = running || !shopGroups.find((group) => group.id === button.dataset.etsyRefreshGroup)?.shops.length;
  });
  $("#etsy-stop-scan").hidden = !running;
  $("#etsy-resume-scan").hidden = !job?.recoverable;
  const status = $("#etsy-job-status");
  status.hidden = !job;
  if (!job) return;
  const progress = job.progress ?? {};
  const shopProgress = progress.shopTotal ? ` · shop ${progress.shopIndex ?? progress.scannedShops ?? 0}/${progress.shopTotal}` : "";
  const listingProgress = progress.listingTotal ? ` · listing ${progress.listingIndex ?? 0}/${progress.listingTotal}` : "";
  status.className = `collector-status ${["FAILED", "BLOCKED"].includes(job.status) ? "error" : job.status === "COMPLETED" ? "success" : ""}`;
  const filteredTerms = Object.entries(progress.filteredByTerm ?? {})
    .sort((left, right) => Number(right[1]) - Number(left[1]))
    .slice(0, 4)
    .map(([term, count]) => `${term} ${count}`)
    .join(", ");
  const filtered = Number(progress.filteredListings)
    ? ` · đã lọc ${progress.filteredListings}${filteredTerms ? ` (${filteredTerms})` : ""}`
    : "";
  const removedShops = Number(progress.removedEmptyShops) ? ` · bỏ theo dõi ${progress.removedEmptyShops} shop rỗng` : "";
  const noInterest = Number(progress.noInterestListings) ? ` · không thấy badge ${progress.noInterestListings}` : "";
  const uninspected=Number(progress.uninspectedListings)?` · chưa mở chi tiết ${progress.uninspectedListings} (giới hạn mỗi trang)` : '';
  const refreshed = job.scanScope==='KEYWORD_DISCOVERY' ? '' : job.scanScope === "EXISTING_LISTINGS"
    ? ` · cập nhật ${progress.refreshedListings ?? 0}${Number(progress.notInRecentPages) ? ` · ngoài 3 trang gần nhất ${progress.notInRecentPages}` : ""}${Number(progress.failedRefreshes) ? ` · lỗi ${progress.failedRefreshes}` : ""}`
    : job.scanScope === "SEARCH_RESULTS"
      ? ` · đã kiểm tra ${progress.inspectedListings ?? progress.listingIndex ?? 0}/${progress.listingTotal ?? 0} listing · đã lưu ${progress.candidates ?? 0} ứng viên`
    : job.scanScope === "ALL_TRACKED"
      ? ` · đã quét ${progress.scannedShops ?? 0}/${progress.shopTotal ?? progress.trackedShops ?? 0} shop · đã lưu ${progress.candidates ?? 0} ứng viên`
      : ` · shop tìm được ${progress.discoveredShops ?? 0} · đã quét ${progress.scannedShops ?? 0} · đã lưu ${progress.candidates ?? 0} ứng viên`;
  const label = job.status === "BLOCKED" ? "Đã tạm dừng · kiểm tra Etsy"
    : job.status === "RUNNING" ? progress.stage === "PACING_WAIT" ? "Đang nghỉ" : "Đang chạy" : job.status;
  status.textContent = `${label} · ${job.message || "Etsy Spy"}${shopProgress}${listingProgress}${refreshed}${filtered}${noInterest}${uninspected}${removedShops}`;
  if(progress.filteredExamples?.length){
    const details=document.createElement('details'),summary=document.createElement('summary');summary.textContent=`Xem lý do loại · ${progress.filteredExamples.length} mẫu gần nhất`;details.append(summary);
    for(const row of progress.filteredExamples.slice(-30)){const p=document.createElement('p');p.textContent=`${row.title} — ${row.term} [${row.matchedField||row.category}] ${row.evidence||''}`;details.append(p);}status.append(details);
  }
}

function visibleEtsyListings() {
  const filter = $("#etsy-library-filter").value.trim().toLowerCase();
  const sortMode = $("#etsy-library-sort").value || "updated_desc";
  const items=filterEtsyLibrary([...(state.etsyLibrary.listings??[]),...(state.etsyLibrary.archivedListings??[])],{
    query:filter,status:$('#etsy-status-filter').value,source:$('#etsy-source-filter').value,shop:$('#etsy-shop-filter').value,
    freshness:$('#etsy-freshness-filter').value,type:$('#etsy-type-filter').value,
    views24h:$('#etsy-min-views').value,carts:$('#etsy-min-carts').value,sales24h:$('#etsy-min-sales').value,
  }).sort((left,right)=>compareEtsyListings(left,right,sortMode));
  const page=etsyPage(items,state.etsyLibraryPage||1);state.etsyLibraryPage=page.page;
  $('#etsy-library-page').textContent=`${page.total} kết quả · trang ${page.page}/${page.pages}`;
  $('#etsy-library-prev').disabled=page.page===1;$('#etsy-library-next').disabled=page.page===page.pages;
  return page.items;
}

function compareEtsyListings(left, right, sortMode) {
  const updated = (item) => {
    const timestamp = Date.parse(item.lastUpdatedAt || item.lastSeenAt || item.firstSeenAt || "");
    return Number.isFinite(timestamp) ? timestamp : -Infinity;
  };
  const signal = (item, key) => {
    const value = item[key];
    return value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
  };
  if (["carts_desc", "views_desc", "sales_desc"].includes(sortMode)) {
    const key = sortMode === "carts_desc" ? "carts" : sortMode === "sales_desc" ? "sales24h" : "views24h";
    const leftSignal = signal(left, key);
    const rightSignal = signal(right, key);
    if (leftSignal === null && rightSignal !== null) return 1;
    if (leftSignal !== null && rightSignal === null) return -1;
    if (leftSignal !== rightSignal) return (rightSignal ?? 0) - (leftSignal ?? 0);
  }
  return updated(right) - updated(left) || String(right.listingId || "").localeCompare(String(left.listingId || ""));
}

function restoreEtsyLibrarySort() {
  const allowed = new Set(["updated_desc", "carts_desc", "views_desc", "sales_desc"]);
  let saved = "updated_desc";
  try { saved = localStorage.getItem(ETSY_LIBRARY_SORT_STORAGE_KEY) || saved; } catch {}
  $("#etsy-library-sort").value = allowed.has(saved) ? saved : "updated_desc";
}

function persistEtsyLibrarySort() {
  try { localStorage.setItem(ETSY_LIBRARY_SORT_STORAGE_KEY, $("#etsy-library-sort").value); } catch {}
  renderEtsyLibrary();
}

function renderEtsyLibrary() {
  const editing=document.activeElement?.closest('#etsy-listing-grid,#etsy-shop-list,#etsy-source-filter');
  if(editing){state.etsyRenderDeferred=true;return;}
  const library = state.etsyLibrary ?? { shops: [], listings: [], stats: {} };
  const stats = library.stats ?? {};
  $("#etsy-metric-shops").textContent = stats.shops ?? library.shops?.length ?? 0;
  $("#etsy-metric-listings").textContent = stats.listings ?? library.listings?.length ?? 0;
  $("#etsy-metric-views").textContent = stats.withViews ?? 0;
  $("#etsy-metric-carts").textContent = stats.withCarts ?? 0;
  $("#etsy-metric-sales").textContent = stats.withSales24h ?? 0;
  $("#etsy-shop-count").textContent = library.shops?.length ?? 0;
  renderTrackedShopGroups(library.shops ?? []);
  const source=$('#etsy-source-filter'),selected=source.value;
  const queries=[...new Set([...(library.listings||[]),...(library.archivedListings||[])].flatMap(x=>[x.sourceQuery,...(x.sourceQueries||[])]).filter(Boolean))].sort();
  source.innerHTML='<option value="">Mọi keyword nguồn</option>'+queries.map(q=>`<option value="${escapeHtml(q)}">${escapeHtml(q)}</option>`).join('');source.value=queries.includes(selected)?selected:'';
  const listings = visibleEtsyListings();
  $("#etsy-listing-grid").innerHTML = listings.length
    ? listings.map(etsyListingCard).join("")
    : `<div class="empty-state"><span>◇</span><h3>${(library.listings ?? []).length ? "Không có kết quả khớp bộ lọc" : "Thư viện Etsy đang trống"}</h3><p>${(library.listings ?? []).length ? "Thử tìm bằng title hoặc tên shop khác." : "Nhập keyword để khám phá shop và lọc listing có tín hiệu quan tâm."}</p></div>`;
  updateEtsySelectionSummary();
  renderEtsyJob(state.etsyJob);
}

function renderTrackedShopGroups(shops) {
  const container = $("#etsy-shop-list");
  const initialized = container.dataset.grouped === "true";
  const expanded = new Set([...container.querySelectorAll("details[open]")].map((element) => element.dataset.shopGroup));
  const scrollTop = container.scrollTop;
  container.innerHTML = groupTrackedShops(shops).map((group) => {
    const open = expanded.has(group.id) || (!initialized && group.shops.length > 0);
    return `<details class="etsy-shop-group" data-shop-group="${group.id}" ${open ? "open" : ""}>
      <summary><span class="etsy-shop-group-tag sales-level-${group.level}">${group.label}</span><span class="etsy-shop-group-count">${group.shops.length}</span><button type="button" data-etsy-refresh-group="${group.id}" ${!group.shops.length || etsyJobIsRunning(state.etsyJob) ? "disabled" : ""} title="Cập nhật các shop trong nhóm này">Cập nhật</button></summary>
      <div class="etsy-shop-group-items">${group.shops.length ? group.shops.map((shop) => {
        const sales = group.id === "sales_unknown" ? "Chưa có sales" : `${shop.totalSalesApproximate ? "≈ " : ""}${Number(shop.totalSales).toLocaleString("en-US")} sales`;
        return `<div class="etsy-shop-row"><div><div class="etsy-shop-name-sales"><a href="${escapeHtml(shop.shopUrl)}" target="_blank" rel="noreferrer">${escapeHtml(shop.shopName)}</a><span class="etsy-shop-total-sales">${sales}</span></div><small>${shop.lastScannedAt ? `Quét ${formatCompactDate(shop.lastScannedAt)} · ${shop.lastCandidateCount ?? 0} ứng viên` : "Chưa quét shop"}</small></div><button type="button" data-etsy-pin-shop="${escapeHtml(shop.shopName)}" data-pinned="${shop.pinned===true}" title="Ghim để không tự bỏ theo dõi">${shop.pinned?'★':'☆'}</button><button type="button" data-etsy-delete-shop="${escapeHtml(shop.shopName)}" title="Ngừng theo dõi shop">×</button></div>`;
      }).join("") : "<small>Chưa có shop trong nhóm.</small>"}</div></details>`;
  }).join("");
  container.dataset.grouped = "true";
  container.scrollTop = scrollTop;
}

async function importEtsyShops() {
  const button = $("#etsy-import-shops");
  const input = $("#etsy-shop-import-input");
  if (!input.value.trim()) return toast("Hãy nhập tên hoặc link shop Etsy.", true);
  button.disabled = true;
  try {
    const result = await api("/v1/etsy/library/shops/import", { text: input.value });
    state.etsyLibrary = result.library;
    input.value = (result.invalidEntries ?? []).join("\n");
    $("#etsy-shop-import-status").textContent = `Đã thêm ${result.added} shop · trùng ${result.duplicates} · không hợp lệ ${result.invalidEntries?.length ?? 0}. Cập nhật nhóm “Chưa có dữ liệu sales” để đọc thông tin shop. Shop chưa được xác minh tồn tại cho tới khi quét.`;
    renderEtsyLibrary();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
}

function etsyListingCard(item) {
  const checked = state.etsySelectedIds.has(String(item.listingId)) ? "checked" : "";
  const hasLastKnownInterest = Number(item.views24h) > 0 || Number(item.carts) > 0 || Number(item.sales24h) > 0;
  const observationNote = item.lastInterestCheckedAt && item.interestObservedThisRefresh === false
    ? `<span class="unseen">${hasLastKnownInterest ? "Dữ liệu lần thấy gần nhất" : "Không thấy badge lượt này"}</span>`
    : "";
  const badge=(key,label,timeKey)=>{
    if(!(Number(item[key])>0))return '';
    const time=Date.parse(item[timeKey]||'');const stale=!Number.isFinite(time)||Date.now()-time>86400000;
    return `<span class="${stale?'unseen':''}" title="${escapeHtml(item[timeKey]?`Lần thấy ${formatCompactDate(item[timeKey])}`:'Chưa có mốc quan sát')}">${item[key]} ${label}${stale?' · lần thấy':''}</span>`;
  };
  const signals = [
    badge('views24h','views / 24h','lastViewsObservedAt'),
    badge('carts','carts','lastCartsObservedAt'),
    badge('sales24h','bought / 24h','lastSalesObservedAt'),
    item.saleOff ? `<span class="sale">Sale listing</span>` : "",
    observationNote,
  ].join("");
  const updatedAt = item.lastUpdatedAt || item.lastSeenAt || item.firstSeenAt;
  const updateLabel = updatedAt ? `Cập nhật ${formatCompactDate(updatedAt)}` : "Chưa có mốc cập nhật";
  const refreshWarning = item.lastRefreshStatus && item.lastRefreshStatus !== "OK" ? ` · kiểm tra gần nhất: ${escapeHtml(item.lastRefreshStatus)}` : "";
  return `<article class="etsy-listing-card"><div class="etsy-listing-image"><input class="etsy-listing-select" type="checkbox" data-listing-id="${escapeHtml(item.listingId)}" aria-label="Chọn listing" ${checked}><img src="${escapeHtml(item.originalImageUrl || item.imageUrl)}" alt="" referrerpolicy="no-referrer" loading="lazy"></div><div class="etsy-listing-body"><h4 title="${escapeHtml(item.title)}">${escapeHtml(item.title || "Etsy listing")}</h4><a href="${escapeHtml(item.shopUrl)}" target="_blank" rel="noreferrer">${escapeHtml(item.shopName || "Etsy shop")}</a><div class="etsy-interest">${signals}</div><small class="etsy-last-update">${updateLabel}${refreshWarning}</small>${workflowSelect(item,escapeHtml)}<details><summary>Ghi chú &amp; nguồn</summary><textarea data-etsy-notes="${escapeHtml(item.listingId)}" rows="2">${escapeHtml(item.notes||'')}</textarea><small>${escapeHtml((item.sourceQueries?.length?item.sourceQueries:[item.sourceQuery]).filter(Boolean).join(' · '))}</small>${item.filterDecision?`<small>Loại bởi ${escapeHtml(item.filterDecision.term)} · ${escapeHtml(item.filterDecision.matchedField||'')}<br>${escapeHtml(item.filterDecision.evidence||'')}</small>`:''}</details><a href="${escapeHtml(item.productUrl)}" target="_blank" rel="noreferrer">Mở listing ↗</a></div></article>`;
}

function handleEtsyListingSelection(event) {
  if (!event.target.matches(".etsy-listing-select")) return;
  const id = String(event.target.dataset.listingId);
  if (event.target.checked) state.etsySelectedIds.add(id);
  else state.etsySelectedIds.delete(id);
  updateEtsySelectionSummary();
}

function selectVisibleEtsyListings() {
  for (const item of visibleEtsyListings()) state.etsySelectedIds.add(String(item.listingId));
  renderEtsyLibrary();
}

function clearEtsySelection() {
  state.etsySelectedIds.clear();
  renderEtsyLibrary();
}

function updateEtsySelectionSummary() {
  const count = state.etsySelectedIds.size;
  $("#etsy-selection-summary").textContent = `Đã tick ${count}`;
  for (const id of ["etsy-add-queue", "etsy-delete-listings"]) $(`#${id}`).disabled = count === 0;
}

async function selectedEtsyCandidates() {
  const listingIds = [...state.etsySelectedIds];
  if (!listingIds.length) throw new Error("Hãy tick ít nhất một listing Etsy.");
  return api("/v1/etsy/candidates", { listingIds });
}

async function addSelectedEtsyToQueue() {
  const epoch = state.runEpoch, listingIds = [...state.etsySelectedIds];
  try {
    const incoming = await selectedEtsyCandidates();
    if (epoch !== state.runEpoch) return toast('Phiên đã thay đổi. Hãy đưa idea vào Prompt Lab ở phiên mong muốn.', true);
    const added = await stageIdeaInputs(incoming.candidates ?? [], 'ETSY');
    if(added?.length){
      state.etsyLibrary=await fetchJson('/v1/etsy/library/listings',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({listingIds,patch:{workflowStatus:'QUEUED'}})});
    }
  } catch (error) { toast(error.message, true); }
}

async function deleteSelectedEtsyListings() {
  const listingIds = [...state.etsySelectedIds];
  if (!listingIds.length || !window.confirm(`Bỏ qua ${listingIds.length} listing? Chúng không được nhập lại khi quét. Có thể khôi phục trong bộ lọc trạng thái Bỏ qua.`)) return;
  try {
    state.etsyLibrary = await deleteJson("/v1/etsy/library/listings", { listingIds });
    state.etsySelectedIds.clear();
    renderEtsyLibrary();
    toast(`Đã xóa ${listingIds.length} listing Etsy.`);
  } catch (error) { toast(error.message, true); }
}

async function handleEtsyShopAction(event) {
  const refresh = event.target.closest("button[data-etsy-refresh-group]");
  if (refresh) {
    event.preventDefault();
    if (!refresh.disabled) await startEtsyScan("ALL_TRACKED", { shopSalesGroup: refresh.dataset.etsyRefreshGroup });
    return;
  }
  const button = event.target.closest("button[data-etsy-delete-shop]");
  if (!button) return;
  const shopName = button.dataset.etsyDeleteShop;
  if (!window.confirm(`Ngừng theo dõi shop ${shopName}? Candidate đã lưu vẫn được giữ lại.`)) return;
  try {
    state.etsyLibrary = await deleteJson("/v1/etsy/library/shops", { shopNames: [shopName] });
    renderEtsyLibrary();
  } catch (error) { toast(error.message, true); }
}

function mergeCandidateResults(current, incoming) {
  if (!current) return incoming;
  const candidates = mergeByKey(current.candidates ?? [], incoming.candidates ?? [], (item) => item.candidateId);
  const byDecision = {};
  for (const candidate of candidates) {
    const decision = candidate.redesignability?.decision ?? "NEEDS_ANALYSIS";
    byDecision[decision] = (byDecision[decision] ?? 0) + 1;
  }
  return {
    ...current,
    run: { ...(current.run ?? {}), completedAt: new Date().toISOString(), totalDiscovered: candidates.length, uniqueCandidates: candidates.length },
    summary: { byDecision, shortlistIds: candidates.filter((item) => ["PRIORITY", "SHORTLIST"].includes(item.redesignability?.decision)).map((item) => item.candidateId) },
    candidates,
  };
}

function mergeByKey(existing, additions, getKey) {
  const values = new Map((existing ?? []).map((item) => [getKey(item), item]));
  for (const item of additions ?? []) values.set(getKey(item), item);
  return [...values.values()];
}

function appendRefs(urls) {
  const values = new Set($("#refs").value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean));
  for (const url of urls.filter(Boolean)) values.add(url);
  $("#refs").value = [...values].join("\n");
}

function formatCompactDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "" : date.toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

async function createQuery(event) {
  event.preventDefault();
  try {
    const payload = queryPayload();
    const plan = await api("/v1/marketplace/query", payload);
    renderPlan(plan);
    scheduleRunSave();
    toast("Đã tạo query plan. Mở từng query để thu thập refs.");
  } catch (error) { toast(error.message, true); }
}

function queryPayload() {
  return {
    keyword: $("#keyword").value, marketplace: $("#marketplace").value, sort: $("#sort").value,
    productType: $("#product-type").value, filterProfile: $("#filter-profile").value, pages: $("#pages").value, includeTerms: $("#include").value,
    excludeTerms: $("#exclude").value, audience: $("#audience").value, style: $("#style").value,
    occasion: $("#occasion").value, limit: $("#candidate-limit").value,
    collectionMode: $("#merch-collection-mode").value,
  };
}

function renderCandidateFilterProfileHelp() {
  $("#filter-profile-help").textContent = candidateFilterProfileHelp[$("#filter-profile").value] ?? candidateFilterProfileHelp.balanced;
}

function renderMerchCollectionMode() {
  const related = $("#merch-collection-mode").value === "related_products";
  $("#merch-related-options").hidden = !related;
  $("#merch-candidate-target-label").textContent = related ? "Số listing nguồn mong muốn" : "Số candidates mong muốn";
  $("#merch-candidate-target-help").textContent = related ? "Theo kết quả tìm kiếm thực tế; mỗi nguồn có tối đa 8 related, chưa tính lọc trùng/brand." : "Dừng sớm khi đã lấy đủ.";
  $("#collect-auto").innerHTML = related ? "<span>✦</span> Tìm refs từ sản phẩm liên quan" : "<span>✦</span> Tìm refs tự động";
}


async function collectAutomatically() {
  const button = $("#collect-auto");
  const status = $("#collector-status");
  if (!$("#keyword").value.trim()) return toast("Hãy nhập keyword trước.", true);
  const startingEpoch = state.runEpoch;
  const payload = queryPayload();
  if (!(await saveCurrentRun()) || state.runEpoch !== startingEpoch) return;
  const ownerRunId = state.activeRunId;
  const ownerRunEpoch = state.runEpoch;
  button.disabled = true;
  button.innerHTML = "Đang mở Amazon và thu thập…";
  status.hidden = false;
  status.className = "collector-status";
  status.textContent = $("#merch-browser").value === 'edge' ? 'Đang dùng Edge dự phòng theo lựa chọn của bạn.' : 'Đang giao lượt quét cho Companion trong Chrome hiện tại.';
  try {
    const result = await collectMarketplace(payload, ownerRunId, ownerRunEpoch);
    if (!result) return;
    if (!runContextIsCurrent(ownerRunId, ownerRunEpoch)) {
      await saveCollectionResultToRun(ownerRunId, result);
      await refreshRunSelector();
      return;
    }
    renderPlan(result.plan);
    state.result = result.candidateResult;
    state.liveResult = result.candidateResult;
    state.collectedItems = result.collection.items;
    state.showingDemo = false;
    state.selectedIds.clear();
    $("#demo").textContent = "Xem dữ liệu mẫu";
    renderCandidates(state.result);
    $("#refs").value = result.collection.items.map((item) => item.productUrl || item.imageUrl).filter(Boolean).join("\n");
    if (result.collection.blocked) {
      status.className = "collector-status warning";
      status.textContent = `Amazon đã chặn phiên thu thập. Đã lấy được ${result.collection.total} refs trước khi bị chặn; hãy chạy lại sau khi xác minh.`;
    } else if (!result.collection.locationReady) {
      status.className = "collector-status warning";
      status.textContent = `Đã lấy ${result.collection.total} refs bằng profile ${candidateFilterLabel(result.collection.filterProfile, result.collection.filterProfileLabel)}, nhưng chưa xác nhận được ZIP 10001.`;
    } else {
      status.textContent = collectionFunnelText(result, `${result.collection.queries.length} query variation`);
    }
    toast(`Đã thu thập ${result.collection.total} refs.`);
    scheduleRunSave();
  } catch (error) {
    if (!runContextIsCurrent(ownerRunId, ownerRunEpoch)) return;
    status.className = "collector-status error";
    status.textContent = error.message;
    toast(error.message, true);
  } finally {
    if (runContextIsCurrent(ownerRunId, ownerRunEpoch)) resetCollectorUi({ keepStatus: true });
  }
}

async function saveCollectionResultToRun(runId, result) {
  if (!runId) return;
  const run = await getApi(`/v1/runs/${encodeURIComponent(runId)}`);
  const refs = (result.collection?.items ?? []).map((item) => item.productUrl || item.imageUrl).filter(Boolean).join("\n");
  await api("/v1/runs", {
    runId,
    name: run.name,
    activate: false,
    data: {
      ...run.data,
      plan: result.plan,
      collectedItems: result.collection?.items ?? [],
      result: result.candidateResult ?? null,
      refs,
      selectedIds: [],
    },
  }, { retryOnDisconnect: true });
}

function resetCollectorUi({ keepStatus = false } = {}) {
  const button = $("#collect-auto");
  const status = $("#collector-status");
  button.disabled = false;
  renderMerchCollectionMode();
  if (!keepStatus) {
    status.hidden = true;
    status.className = "collector-status";
    status.textContent = "";
  }
}

function candidateFilterLabel(id, fallback = "Cân bằng") {
  // Resolve display names by stable ID, including saved results with old B/C names.
  return [...$("#filter-profile").options].find((option) => option.value === id)?.textContent ?? fallback;
}

function collectionFunnelText(result, suffix = "") {
  const collection = result?.collection ?? {};
  if (collection.cancelled) return `Đã dừng theo yêu cầu · giữ ${collection.total || 0} ứng viên đã thu thập. Có thể tiếp tục lượt Chrome từ checkpoint.`;
  const funnel = collection.funnel;
  const target = result?.plan?.targetCandidates ?? funnel?.targetCandidates ?? 30;
  const potential = String(collection.filterProfile ?? "").startsWith("potential_");
  const tail = suffix ? ` · ${suffix}` : "";
  const filterLabel = candidateFilterLabel(collection.filterProfile, collection.filterProfileLabel);
  if (collection.collectionMode === "related_products") {
    const sources = (collection.statuses ?? []).filter(item => item.stage === "RELATED_SOURCE");
    const ads = sources.reduce((count, item) => count + (item.relatedSponsoredBlocks || 0), 0);
    const missing = sources.filter(item => ["RELATED_BLOCK_NOT_FOUND", "RELATED_BLOCK_EMPTY"].includes(item.status)).length;
    const sourceRisk = sources.filter(item => item.status === "SOURCE_RISK_REJECTED").length;
    const audited = sources.flatMap(item => item.items ?? []);
    const nonMerch = audited.filter(item => item.reason === "NOT_MERCH" || item.reason === "WRONG_PRODUCT_TYPE").length;
    const ip = audited.filter(item => String(item.reason ?? "").startsWith("brand/copyright:")).length;
    return `Tầng related: kiểm tra ${sources.length}/${funnel?.targetSourceListings ?? result?.plan?.targetSourceListings ?? "?"} listing nguồn · loại ${sourceRisk} nguồn có brand/bản quyền · đã đọc ${ads} khối related có Sponsored · ${missing} khối thiếu/rỗng · loại ${nonMerch} mục không phải Merch/đúng loại, ${ip} mục brand/bản quyền · giữ ${collection.total ?? 0} candidates · profile ${filterLabel}.`;
  }
  if (!funnel) return `Hoàn tất: ${collection.total ?? 0}/${target} ${collection.productLabel ?? "T-Shirt"} refs · profile ${filterLabel}${tail}.`;
  return `Đã quét ${funnel.cardsScanned} card · khớp sơ bộ ${funnel.serpCandidates} · ${potential ? "đạt bộ lọc" : "giữ"} ${funnel.qualifiedCandidates}/${target} candidates · profile ${filterLabel}${tail}.`;
}

function renderPlan(plan) {
  state.plan = plan;
  const links = plan.variations.map((item) => `<a href="${escapeHtml(item.url)}" target="_blank" rel="noreferrer">${escapeHtml(item.label)} ↗</a>`).join("");
  $("#query-plan").className = "query-plan ready";
  const profile = plan.connectorProfile ? ` · ${plan.connectorProfile.productProfile.replaceAll("-", " ").toUpperCase()} · ${candidateFilterLabel(plan.connectorProfile.candidateFilterProfile?.id, plan.connectorProfile.candidateFilterProfile?.label)}` : "";
  $("#query-plan").innerHTML = `<div><p class="eyebrow">${escapeHtml(plan.marketplace.label)} · TARGET ${plan.targetCandidates ?? 30} · MAX ${plan.pages} PAGES${profile}</p><h2>${escapeHtml(plan.queryText)}</h2><p>${escapeHtml(plan.strategy)}</p><div class="query-links">${links}</div></div><span class="plan-icon">⌕</span>`;
}

async function addDirect(event) {
  event.preventDefault();
  const value = normalizeCandidateReference($("#direct-value").value);
  if (!value) return toast("Hãy nhập URL trước.", true);
  if (state.mode === "search_result_url") {
    return collectSearchResultUrl(value);
  } else {
    const button = $("#direct-submit");
    const status = $("#direct-collector-status");
    $("#refs").value = [...new Set([...
      $("#refs").value.split(/\r?\n/).map(normalizeCandidateReference).filter(Boolean),
      value,
    ])].join("\n");
    scheduleRunSave();
    button.disabled = true;
    button.innerHTML = state.mode === "product_url" ? "Đang lấy main image Amazon…" : "Đang tạo candidate từ ảnh…";
    status.hidden = false;
    status.className = "collector-status";
    status.textContent = state.mode === "product_url"
      ? "Đang đọc sản phẩm và lấy main mockup chất lượng cao."
      : "Đang xác nhận link ảnh và tạo candidate thật.";
    try {
      const added = await analyzeRefs();
      if (added) status.textContent = "Đã đưa nguồn vào Candidate Board với ảnh thật.";
      else {
        status.className = "collector-status error";
        status.textContent = "Không thể tạo candidate thật từ URL này. Hãy kiểm tra URL hoặc thử link ảnh trực tiếp.";
      }
    } finally {
      button.disabled = false;
      button.innerHTML = "<span>✦</span> Đưa vào Candidate Pool";
    }
  }
}

async function collectSearchResultUrl(value) {
  const button = $("#direct-submit");
  const status = $("#direct-collector-status");
  const startingEpoch = state.runEpoch;
  let parsed;
  try {
    parsed = new URL(value);
    if (parsed.protocol !== "https:" || parsed.hostname.replace(/^www\./i, "").toLowerCase() !== "amazon.com" || !/^\/s(?:\/|$)/i.test(parsed.pathname)) {
      throw new Error("URL phải là trang kết quả https://www.amazon.com/s...");
    }
  } catch (error) {
    return toast(error.message || "Search URL không hợp lệ.", true);
  }
  if (!(await saveCurrentRun()) || state.runEpoch !== startingEpoch) return;
  const ownerRunId = state.activeRunId;
  const ownerRunEpoch = state.runEpoch;
  button.disabled = true;
  button.innerHTML = "Đang mở Amazon và thu thập…";
  status.hidden = false;
  status.className = "collector-status";
  status.textContent = $("#merch-browser").value === 'edge' ? 'Edge dự phòng sẽ mở URL này theo lựa chọn của bạn.' : 'Companion sẽ quét URL này trong Chrome hiện tại, giữ nguyên sort/filter.';
  try {
    const result = await collectMarketplace({
      marketplace: "amazon-us",
      searchUrl: parsed.toString(),
      pages: $("#direct-pages").value,
      filterProfile: $("#direct-filter-profile").value,
      productType: $("#direct-product-type").value,
      limit: $("#direct-candidate-limit").value,
    }, ownerRunId, ownerRunEpoch);
    if (!result) return;
    if (!runContextIsCurrent(ownerRunId, ownerRunEpoch)) {
      await saveCollectionResultToRun(ownerRunId, result);
      await refreshRunSelector();
      return;
    }
    renderPlan(result.plan);
    state.result = result.candidateResult;
    state.liveResult = result.candidateResult;
    state.collectedItems = result.collection.items;
    state.showingDemo = false;
    state.selectedIds.clear();
    $("#demo").textContent = "Xem dữ liệu mẫu";
    renderCandidates(state.result);
    $("#refs").value = result.collection.items.map((item) => item.productUrl || item.imageUrl).filter(Boolean).join("\n");
    if (result.collection.blocked) {
      status.className = "collector-status warning";
      status.textContent = `Amazon đã chặn phiên thu thập. Đã giữ ${result.collection.total} refs lấy được trước khi bị chặn.`;
    } else if (!result.collection.locationReady) {
      status.className = "collector-status warning";
      status.textContent = `Đã lấy ${result.collection.total} refs nhưng chưa xác nhận được ZIP 10001.`;
    } else {
      status.textContent = collectionFunnelText(result, `Search URL · tối đa ${result.plan.pages} trang`);
    }
    toast(`Đã thu thập ${result.collection.total} refs từ Search URL.`);
    scheduleRunSave();
  } catch (error) {
    if (!runContextIsCurrent(ownerRunId, ownerRunEpoch)) return;
    status.className = "collector-status error";
    status.textContent = error.message;
    toast(error.message, true);
  } finally {
    if (runContextIsCurrent(ownerRunId, ownerRunEpoch)) {
      button.disabled = false;
      button.innerHTML = "<span>✦</span> Thu thập refs từ URL";
    }
  }
}

async function analyzeRefs() {
  const refs = $("#refs").value.split(/\r?\n/).map(normalizeCandidateReference).filter(Boolean);
  if (!refs.length) { toast("Chưa có candidate ref để phân tích.", true); return false; }
  $("#refs").value = refs.join("\n");
  const directImageValue = state.mode === "image_url" ? normalizeCandidateReference($("#direct-value").value) : "";
  const items = refs.map((url, index) => {
    const collected = state.collectedItems.find((item) => item.productUrl === url || item.imageUrl === url);
    if (collected) return collected;
    const imageReference = url === directImageValue || isDirectImageReference(url);
    const productId = imageReference ? null : amazonProductId(url);
    return {
      rank: index + 1,
      productUrl: imageReference ? null : url,
      productId,
      imageUrl: imageReference ? url : null,
      originalImageUrl: imageReference ? url : null,
      sourceUrl: url,
      title: productId ? `Amazon ${productId}` : imageReference ? "Amazon image" : safeHost(url) || `Candidate ${index + 1}`,
    };
  });
  try {
    state.result = await api("/v1/candidates/discover", { storeInLibrary: true, input: { type: "keyword", value: $("#keyword").value || "manual refs", items }, context: { marketplace: $("#marketplace").value } });
    if (state.liveResult && items.every((item) => state.collectedItems.includes(item))) {
      state.result = state.liveResult;
    }
    renderCandidates(state.result);
    toast("Đã đưa refs vào board. Bạn có thể tick mẫu và đưa thẳng vào queue.");
    scheduleRunSave();
    return true;
  } catch (error) { toast(error.message, true); return false; }
}

async function loadDemo() {
  if (state.showingDemo && state.liveResult) {
    state.result = state.liveResult;
    state.showingDemo = false;
    $("#demo").textContent = "Xem dữ liệu mẫu";
    renderCandidates(state.result);
    return toast("Đã quay lại dữ liệu thu thập thật.");
  }
  const quality = (base) => ({ readability: base, compositionClarity: base - .03, extractability: base - .05, semanticCoherence: base, extensibility: base + .02, originalityHeadroom: base - .08, redesignHdFit: base + .01, imageQuality: .9, artworkVisibility: .92, occlusion: .04 });
  const items = [
    { rank: 1, productId: "DEMO-TEACHER-01", imageUrl: demoImage("#385f56", "TEACHER"), title: "Teacher western quote composition", analysis: { quote: "SHE'S A TEACHER I CAN TELL", quoteConfidence: .97, niches: ["teacher", "western"], designDna: { objects: ["apple", "boots", "cactus"], style: "western collage" }, quality: quality(.88) } },
    { rank: 2, productId: "DEMO-COOK-02", imageUrl: demoImage("#b95f3d", "COOKING"), title: "Cooking typography badge", analysis: { quote: "COOKING IS MY LOVE LANGUAGE", quoteConfidence: .94, niches: ["cooking"], designDna: { objects: ["spatula", "heart"], style: "retro badge" }, quality: quality(.7) } },
    { rank: 3, productId: "DEMO-PLAIN-03", imageUrl: demoImage("#777777", "LOW RES"), title: "Unclear low-resolution mockup", analysis: { quote: null, niches: [], quality: { ...quality(.46), imageQuality: .28 } } },
    { rank: 4, productId: "DEMO-IP-04", imageUrl: demoImage("#91443e", "IP RISK"), title: "Protected character reference", analysis: { quote: "BEST TEACHER", quoteConfidence: .9, niches: ["teacher"], riskFlags: { copyrightCharacter: true }, quality: quality(.8) } },
  ];
  state.result = await api("/v1/candidates/discover", { input: { type: "keyword", value: "teacher and cooking shirts", items }, context: { marketplace: "amazon-us" } });
  state.showingDemo = true;
  if (state.liveResult) $("#demo").textContent = "Quay lại dữ liệu thật";
  renderCandidates(state.result);
  toast("Đã nạp candidate mẫu.");
}

function setupIdeaLibraries() {
  // Design controls belong only to Prompt Lab, never to either Spy library.
  $('#prompt-input-config').insertBefore($('#candidate-promptless-mode'), $('#prompt-input-create'));
  $('#prompt-lab-idea-inputs').append($('#variant-factory'));
  for (const id of ['merch-library-query','merch-library-status','merch-library-source','merch-library-sort']) {
    $(`#${id}`).addEventListener(id === 'merch-library-query' ? 'input' : 'change', () => { state.merchLibraryPage = 0; renderMerchLibrary(); });
  }
  $('#merch-library-refresh').addEventListener('click', () => void loadMerchLibrary());
  $('#merch-library-prev').addEventListener('click', () => { state.merchLibraryPage--; renderMerchLibrary(); });
  $('#merch-library-next').addEventListener('click', () => { state.merchLibraryPage++; renderMerchLibrary(); });
  $('#merch-apply-status').addEventListener('click', () => {
    void changeMerchIdeaStatus([...state.merchSelectedIds], $('#merch-bulk-status').value).catch(error => toast(error.message, true));
  });
  $('#candidate-grid').addEventListener('change', event => {
    if (!event.target.matches('[data-merch-note]')) return;
    void fetchJson('/v1/merch/library', { method:'PATCH', headers:{'content-type':'application/json'},
      body:JSON.stringify({candidateIds:[event.target.dataset.merchNote], patch:{notes:event.target.value}}) })
      .then(library => { state.merchLibrary = library; }).catch(error => toast(error.message,true));
  });
  $('#prompt-input-list').addEventListener('change', event => {
    if (!event.target.matches('[data-prompt-input]')) return;
    if (event.target.checked) state.promptInputSelection.add(event.target.dataset.promptInput);
    else state.promptInputSelection.delete(event.target.dataset.promptInput);
    updateVariantFactorySelection(); updateIdeaInputCount();
  });
  $('#prompt-input-select-all').addEventListener('click', () => {
    state.promptInputSelection = new Set((state.promptLab.ideaInputs || []).map(x => x.candidateId)); renderIdeaInputs();
  });
  $('#prompt-input-clear').addEventListener('click', () => { state.promptInputSelection.clear(); renderIdeaInputs(); });
  $('#prompt-input-remove').addEventListener('click', () => {
    state.promptLab.ideaInputs = (state.promptLab.ideaInputs || []).filter(x => !state.promptInputSelection.has(x.candidateId));
    state.promptInputSelection.clear(); renderIdeaInputs(); scheduleRunSave();
  });
  $('#prompt-input-create').addEventListener('click', () => commitPromptlessCandidates(selectedVariantCandidates(), $('#candidate-promptless-mode').value));
}

async function loadMerchLibrary() {
  if (state.merchLibraryLoading) { state.merchLibraryReloadRequested = true; return; }
  state.merchLibraryLoading = true;
  try {
    const library = await getApi('/v1/merch/library');
    state.merchLibrary = library;
    const known = new Set(library.ideas.map(x => x.candidateId));
    state.merchSelectedIds = new Set([...state.merchSelectedIds].filter(id => known.has(id)));
    if (!state.showingDemo) renderMerchLibrary();
  } catch (error) { toast(`Thư viện Merch: ${error.message}`, true); }
  finally {
    state.merchLibraryLoading = false;
    if (state.merchLibraryReloadRequested) { state.merchLibraryReloadRequested = false; void loadMerchLibrary(); }
  }
}

function filteredMerchIdeas() {
  return filterMerchIdeas(state.merchLibrary.ideas, { query:$('#merch-library-query').value,
    status:$('#merch-library-status').value, source:$('#merch-library-source').value, sort:$('#merch-library-sort').value });
}

function renderMerchLibrary() {
  if (state.showingDemo) return;
  const library = state.merchLibrary;
  const source = $('#merch-library-source'), previous = source.value;
  const queries = [...new Set(library.ideas.flatMap(x => x.sourceQueries || []))].sort();
  source.innerHTML = '<option value="">Mọi keyword nguồn</option>' + queries.map(x => `<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join('');
  source.value = queries.includes(previous) ? previous : '';
  const ideas = filteredMerchIdeas(), pages = Math.max(1, Math.ceil(ideas.length / 24));
  state.merchLibraryPage = Math.min(Math.max(0, state.merchLibraryPage), pages - 1);
  $('#merch-library-page').textContent = `${ideas.length} idea · trang ${state.merchLibraryPage + 1}/${pages}`;
  $('#merch-library-prev').disabled = state.merchLibraryPage === 0; $('#merch-library-next').disabled = state.merchLibraryPage + 1 >= pages;
  $('#metric-total').textContent = library.stats.total || 0;
  $('#metric-images').textContent = library.ideas.filter(x => x.source?.originalImageUrl || x.source?.imageUrl).length;
  $('#metric-queue').textContent = library.ideas.filter(x => ['ARCHIVED','IGNORED'].includes(x.workflowStatus)).length;
  $('#candidate-grid').innerHTML = visibleCandidates().map((candidate,index) => {
    const status = {NEW:'Chưa xem',WORTH_DOING:'Đáng làm',QUEUED:'Đã sang Prompt Lab',ARCHIVED:'Lưu trữ',IGNORED:'Bỏ qua'}[candidate.workflowStatus] || 'Chưa xem';
    const image = candidate.source.originalImageUrl || candidate.source.imageUrl;
    const signals = [candidate.metadata?.price != null ? `$${Number(candidate.metadata.price).toFixed(2)}` : '',
      candidate.metadata?.sales30d != null ? `${candidate.metadata.sales30d}+ sales/30d` : '',
      candidate.metadata?.rating != null ? `★ ${candidate.metadata.rating}` : ''].filter(Boolean);
    return `<article class="candidate-card merch-idea-card"><div class="candidate-image"><input class="candidate-select" type="checkbox" data-candidate-id="${escapeHtml(candidate.candidateId)}" aria-label="Chọn idea Merch" ${state.merchSelectedIds.has(candidate.candidateId)?'checked':''}>${image?`<img loading="lazy" decoding="async" referrerpolicy="no-referrer" src="${escapeHtml(image)}" alt="Idea Merch">`:'<span class="fallback">◇</span>'}</div><div class="card-body"><span class="idea-status">${status}</span><h3>${escapeHtml(candidate.source.title || candidate.source.productId || 'Idea ảnh')}</h3><div class="market-signals">${signals.map(x=>`<span>${escapeHtml(x)}</span>`).join('')}</div><small>${escapeHtml((candidate.sourceQueries || []).join(' · '))}</small><small>Cập nhật ${formatCompactDate(candidate.lastUpdatedAt)}</small><input data-merch-note="${escapeHtml(candidate.candidateId)}" aria-label="Ghi chú idea Merch" placeholder="Ghi chú…" value="${escapeHtml(candidate.notes || '')}">${candidate.source.productUrl || candidate.source.sourceUrl?`<a class="card-link" href="${escapeHtml(candidate.source.productUrl || candidate.source.sourceUrl)}" target="_blank" rel="noreferrer">Mở nguồn ↗</a>`:''}</div></article>`;
  }).join('') || '<div class="empty-state"><h3>Chưa có idea khớp bộ lọc</h3><p>Quét thêm hoặc đổi bộ lọc. Idea trong thư viện không bị xóa khi đổi phiên.</p></div>';
  updateCandidateSelectionSummary();
}

async function changeMerchIdeaStatus(candidateIds, workflowStatus) {
  if (!candidateIds.length) throw new Error('Hãy tick ít nhất một idea.');
  state.merchLibrary = await fetchJson('/v1/merch/library', { method:'PATCH', headers:{'content-type':'application/json'}, body:JSON.stringify({candidateIds, patch:{workflowStatus}}) });
  renderMerchLibrary();
}

async function stageIdeaInputs(candidates, librarySource) {
  const before = state.promptLab.ideaInputs || [], merged = mergeIdeaInputs(before, candidates, librarySource);
  const additions = merged.slice(before.length);
  if (!additions.length) { toast('Idea đã có trong Prompt Lab hoặc chưa có ảnh hợp lệ.'); return []; }
  state.promptLab.ideaInputs = merged;
  for (const idea of additions) state.promptInputSelection.add(idea.candidateId);
  showView('prompt-lab');
  if (!(await saveCurrentRun())) throw new Error('Chưa lưu được phiên thiết kế. Idea đã chọn vẫn được giữ trên giao diện, hãy thử lưu lại.');
  toast(`Đã đưa ${additions.length} idea vào Prompt Lab. Thư viện và queue cũ được giữ nguyên.`);
  return additions;
}

function updateIdeaInputCount() {
  const count = (state.promptLab.ideaInputs || []).filter(x => state.promptInputSelection.has(x.candidateId)).length;
  $('#prompt-input-count').textContent = `${state.promptLab.ideaInputs?.length || 0} idea · đã tick ${count}`;
  $('#prompt-input-create').disabled = !count; $('#prompt-input-remove').disabled = !count;
}

function renderIdeaInputs() {
  $('#prompt-input-list').innerHTML = (state.promptLab.ideaInputs || []).map(item => `<label class="idea-input-card"><input type="checkbox" data-prompt-input="${escapeHtml(item.candidateId)}" ${state.promptInputSelection.has(item.candidateId)?'checked':''}><img loading="lazy" src="${escapeHtml(item.source?.originalImageUrl || item.source?.imageUrl || '')}" alt=""><span><small>${escapeHtml(item.librarySource || 'IDEA')}</small><b>${escapeHtml(item.source?.title || item.candidateId)}</b></span></label>`).join('') || '<p>Chưa có idea. Tick mẫu trong Merch Spy hoặc Etsy Spy rồi bấm Đưa vào Prompt Lab.</p>';
  updateIdeaInputCount(); updateVariantFactorySelection();
}

function renderCandidates(result) {
  if (!state.showingDemo) {
    renderMerchLibrary();
    void loadMerchLibrary();
    return;
  }
  const candidatesAll = result?.candidates ?? [];
  if (!result) {
    for (const id of ["metric-total", "metric-selected", "metric-images", "metric-queue"]) $(`#${id}`).textContent = "0";
    $("#candidate-grid").innerHTML = candidateEmptyState(null);
    updateCandidateSelectionSummary();
    return;
  }
  $("#metric-total").textContent = result.run.uniqueCandidates;
  $("#metric-selected").textContent = candidatesAll.filter((candidate) => state.selectedIds.has(candidate.candidateId)).length;
  $("#metric-images").textContent = candidatesAll.filter((candidate) => candidate.source?.originalImageUrl || candidate.source?.imageUrl).length;
  $("#metric-queue").textContent = state.promptLab.queue?.length ?? 0;
  $("#candidate-grid").innerHTML = candidatesAll.length ? candidatesAll.map(card).join("") : candidateEmptyState(result);
  updateCandidateSelectionSummary();
}

function candidateEmptyState(result) {
  return result
    ? `<div class="empty-state"><span>◇</span><h3>Không có candidate</h3><p>Thu thập thêm refs hoặc kiểm tra lại nguồn đầu vào.</p></div>`
    : `<div class="empty-state"><span>◇</span><h3>Candidate Pool đang trống</h3><p>Tạo query hoặc bắt đầu tìm refs tự động.</p></div>`;
}

function card(candidate, index) {
  const { source } = candidate;
  const imageUrl = source.originalImageUrl || source.imageUrl;
  const image = imageUrl ? `<img loading="lazy" decoding="async" src="${escapeHtml(imageUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'fallback',textContent:'◇'}))">` : `<span class="fallback">◇</span>`;
  const referenceScore = candidate.referenceScore;
  const bars = Object.entries(referenceScore?.breakdown ?? {}).filter(([key]) => metricLabels[key]).slice(0, 5).map(([key, item]) => { const value = item.value ?? item; return `<div class="score-row"><span>${metricLabels[key]}</span><span class="bar"><i style="width:${Math.round(value * 100)}%"></i></span><b>${Math.round(value * 100)}</b></div>`; }).join("");
  const reasons = (referenceScore?.reasons ?? []).slice(0, 3).map((reason) => `<li>${escapeHtml(String(reason).replaceAll("_", " ").toLowerCase())}</li>`).join("");
  const checked = state.selectedIds.has(candidate.candidateId) ? "checked" : "";
  const marketSignals = [
    candidate.metadata.shopName ? `Etsy · ${candidate.metadata.shopName}` : null,
    candidate.metadata.views24h != null ? `${candidate.metadata.views24h}+ views/24h` : null,
    candidate.metadata.carts != null ? `${candidate.metadata.carts}+ carts` : null,
    candidate.metadata.sales24h != null ? `${candidate.metadata.sales24h}+ bought/24h` : null,
    candidate.metadata.price != null ? `$${Number(candidate.metadata.price).toFixed(2)}` : null,
    candidate.metadata.reviewCount != null ? `${candidate.metadata.reviewCount} reviews` : null,
    candidate.metadata.sales30d != null ? `${candidate.metadata.sales30d}+ sales/30d` : null,
    candidate.metadata.rating != null ? `★ ${candidate.metadata.rating}` : null,
    candidate.metadata.directCompetitorCount != null ? `${candidate.metadata.directCompetitorCountRelation === "gt" ? ">" : candidate.metadata.directCompetitorCountRelation === "gte" ? "≥" : ""}${candidate.metadata.directCompetitorCount} exact-title` : null,
  ].filter(Boolean).map((item) => `<span>${escapeHtml(item)}</span>`).join("");
  const score = Number(referenceScore?.score);
  return `<article class="candidate-card"><div class="candidate-image"><input class="candidate-select" type="checkbox" data-candidate-id="${candidate.candidateId}" aria-label="Chọn candidate" ${checked}>${image}<span class="rank">#${candidate.metadata.rank || index + 1}</span></div><div class="card-body"><div class="card-top"><span class="decision NEEDS_ANALYSIS">MARKET REF</span>${Number.isFinite(score) ? `<span class="score" title="Điểm tham chiếu từ tín hiệu marketplace">${score}<small> REF</small></span>` : ""}</div><h3>${escapeHtml(source.title || "Untitled candidate")}</h3>${marketSignals ? `<div class="market-signals">${marketSignals}</div>` : ""}<div class="quote">Chọn thủ công để đưa vào Redesign Auto/Style hoặc tạo biến thể.</div>${bars ? `<div class="score-bars">${bars}</div>` : ""}${reasons ? `<ul class="reasons">${reasons}</ul>` : ""}<div class="candidate-card-actions">${source.sourceUrl ? `<a class="card-link" href="${escapeHtml(source.sourceUrl)}" target="_blank" rel="noreferrer">MỞ SOURCE ↗</a>` : ""}</div></div></article>`;
}

async function loadGeminiConfig() {
  try {
    const config = await getApi("/v1/ai/config");
    state.aiConfigured = config.configured;
    $("#vision-model").value = config.model;
    renderVisionKeyPool(config);
  } catch { /* server status will be retried when saving */ }
}

async function saveVisionConfig() {
  const apiKey = $("#vision-api-key").value.trim();
  if (!apiKey) return toast("Hãy nhập Gemini API key.", true);
  try {
    const config = await api("/v1/ai/config", { provider: $("#vision-provider").value, model: $("#vision-model").value, apiKey, label: $("#vision-key-label").value });
    state.aiConfigured = config.configured;
    $("#vision-api-key").value = "";
    $("#vision-key-label").value = "";
    renderVisionKeyPool(config);
    toast(`Đã mã hóa và thêm key ${config.keyCount}/${config.maxKeys}.`);
  } catch (error) { toast(error.message, true); }
}

async function loadWorkflowSettings() {
  try {
    renderWorkflowSettings(await getApi("/v1/workflow/settings"));
  } catch (error) {
    $("#workflow-settings-status").textContent = `Không tải được thiết lập: ${error.message}`;
  }
}

async function saveWorkflowSettings() {
  const settings = {
    backgroundBrowserWorkers: state.workflowSettings.backgroundBrowserWorkers !== false,
    etsyPacing: state.workflowSettings.etsyPacing,
    autoRetryQaMaxAttempts: state.workflowSettings.autoRetryQaMaxAttempts,
    failedJobRetryMaxAttempts: Number($("#workflow-failed-job-retry-max").value),
    autoResumeInterruptedMaxAttempts: Number($("#workflow-resume-max").value),
    templateSeriesMaxItems: Number($("#workflow-series-max").value),
  };
  try {
    renderWorkflowSettings(await putApi("/v1/workflow/settings", settings));
    toast("Đã lưu thiết lập retry và tự nối lại batch.");
  } catch (error) { toast(error.message, true); }
}

function renderWorkflowSettings(settings) {
  state.workflowSettings = {
    backgroundBrowserWorkers: settings.backgroundBrowserWorkers !== false,
    etsyPacing: settings.etsyPacing ?? { enabled: true, minIntervalSeconds: 5, pagesBeforeBreak: 15, breakMinutes: 3 },
    autoRetryQaMaxAttempts: Number(settings.autoRetryQaMaxAttempts) || 3,
    failedJobRetryMaxAttempts: Number.isInteger(Number(settings.failedJobRetryMaxAttempts)) ? Number(settings.failedJobRetryMaxAttempts) : 2,
    autoResumeInterruptedMaxAttempts: Number(settings.autoResumeInterruptedMaxAttempts) || 10,
    templateSeriesMaxItems: Number(settings.templateSeriesMaxItems) || 100,
  };
  const retryMax = state.workflowSettings.autoRetryQaMaxAttempts;
  $("#etsy-background-workers").checked = state.workflowSettings.backgroundBrowserWorkers;
  $("#bodong-background-workers").checked = state.workflowSettings.backgroundBrowserWorkers;
  renderEtsyPacingSettings(state.workflowSettings.etsyPacing);
  const failedJobRetryMax = state.workflowSettings.failedJobRetryMaxAttempts;
  const resumeMax = state.workflowSettings.autoResumeInterruptedMaxAttempts;
  const seriesMax = state.workflowSettings.templateSeriesMaxItems;
  $("#workflow-failed-job-retry-max").value = failedJobRetryMax;
  $("#workflow-resume-max").value = resumeMax;
  $("#workflow-series-max").value = seriesMax;
  $("#workflow-settings-status").textContent = `Đã lưu: mỗi mẫu lỗi thử lại ${failedJobRetryMax} lần · toàn chuỗi tự nối tối đa ${resumeMax} lần · Template Series ${seriesMax} giá trị. Retry áp dụng cho job gửi mới.`;
  $("#bodong-auto-resume-label").title = `Mỗi mẫu lỗi thử lại tối đa ${failedJobRetryMax} lần; toàn chuỗi có ${resumeMax} lượt khôi phục`;
  $("#bodong-auto-resume-label span").textContent = `Tự nối lại batch · ${failedJobRetryMax} lần/mẫu · ${resumeMax} lần/toàn chuỗi`;
  if ($("#number-series-preview")) renderNumberSeriesPreview();
}

async function saveBackgroundBrowserMode(event) {
  const backgroundBrowserWorkers = event.target.checked;
  try {
    const current = await getApi("/v1/workflow/settings");
    const saved = await putApi("/v1/workflow/settings", { ...current, backgroundBrowserWorkers });
    state.workflowSettings.backgroundBrowserWorkers = saved.backgroundBrowserWorkers;
    for (const id of ["etsy-background-workers", "bodong-background-workers"]) $("#" + id).checked = saved.backgroundBrowserWorkers;
    toast(backgroundBrowserWorkers ? "Đã lưu chạy nền · áp dụng cho lượt quét và job gửi tiếp theo." : "Đã lưu chế độ mở cửa sổ khi bắt đầu chạy.");
  } catch (error) {
    event.target.checked = state.workflowSettings.backgroundBrowserWorkers !== false;
    toast(error.message, true);
  }
}

function renderEtsyPacingSettings(settings) {
  $("#etsy-pacing-enabled").checked = settings.enabled !== false;
  $("#etsy-pacing-interval").value = settings.minIntervalSeconds;
  $("#etsy-pacing-pages").value = settings.pagesBeforeBreak;
  $("#etsy-pacing-break").value = settings.breakMinutes;
  renderEtsyPacingEnabled();
  $("#etsy-pacing-status").textContent = settings.enabled !== false
    ? `Đã lưu: cách ${settings.minIntervalSeconds} giây/trang · nghỉ ${settings.breakMinutes} phút sau ${settings.pagesBeforeBreak} trang. Áp dụng cho lượt quét mới.`
    : "Đã tắt nghỉ định kỳ. Áp dụng cho lượt quét mới.";
}

function renderEtsyPacingEnabled() {
  const enabled = $("#etsy-pacing-enabled").checked;
  for (const id of ["etsy-pacing-interval", "etsy-pacing-pages", "etsy-pacing-break"]) $("#" + id).disabled = !enabled;
}

async function saveEtsyPacingSettings() {
  const button = $("#etsy-save-pacing");
  button.disabled = true;
  try {
    const current = await getApi("/v1/workflow/settings");
    const saved = await putApi("/v1/workflow/settings", { ...current, etsyPacing: {
      enabled: $("#etsy-pacing-enabled").checked,
      minIntervalSeconds: Number($("#etsy-pacing-interval").value),
      pagesBeforeBreak: Number($("#etsy-pacing-pages").value),
      breakMinutes: Number($("#etsy-pacing-break").value),
    } });
    state.workflowSettings.etsyPacing = saved.etsyPacing;
    renderEtsyPacingSettings(saved.etsyPacing);
    toast("Đã lưu nhịp quét Etsy · áp dụng cho các lượt quét mới.");
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
}

async function showBrowserWorker(kind) {
  try {
    const result = await requestCompanionAction("OPEN_WORKER", { kind });
    if (!result?.ok) throw new Error(result?.error || "Không mở được cửa sổ worker");
  } catch (error) { toast(error.message, true); }
}

function renderVisionKeyPool(config) {
  const status = config.configured
    ? `${config.keyCount}/${config.maxKeys} key · ${config.model} · Windows DPAPI`
    : (config.loadError ? `Không đọc được key đã lưu: ${config.loadError}` : "Chưa cấu hình API key");
  $("#vision-config-status").textContent = status;
  $("#vision-key-list").innerHTML = (config.keys ?? []).map((key) => `<div class="vision-key-row">
    <span><i class="key-state ${key.active ? "active" : ""}"></i>${escapeHtml(key.label)}${key.active ? " · ACTIVE" : ""}</span>
    <span class="vision-key-actions">${key.active ? "" : `<button type="button" data-key-action="activate" data-key-id="${escapeHtml(key.keyId)}">Dùng key này</button>`}<button type="button" data-key-action="remove" data-key-id="${escapeHtml(key.keyId)}">Xóa</button></span>
  </div>`).join("");
}

async function manageVisionKey(event) {
  const button = event.target.closest("button[data-key-action]");
  if (!button) return;
  const keyId = button.dataset.keyId;
  try {
    let config;
    if (button.dataset.keyAction === "activate") {
      config = await api(`/v1/ai/keys/${encodeURIComponent(keyId)}/activate`, {});
    } else {
      if (!window.confirm("Xóa API key này khỏi máy?")) return;
      config = await deleteApi(`/v1/ai/keys/${encodeURIComponent(keyId)}`);
    }
    state.aiConfigured = config.configured;
    renderVisionKeyPool(config);
  } catch (error) { toast(error.message, true); }
}

function visibleCandidates() {
  return state.showingDemo ? state.result?.candidates ?? [] : filteredMerchIdeas().slice(state.merchLibraryPage * 24, (state.merchLibraryPage + 1) * 24);
}

function selectVisibleCandidates() {
  const selected = state.showingDemo ? state.selectedIds : state.merchSelectedIds;
  for (const candidate of visibleCandidates()) selected.add(candidate.candidateId);
  if (state.showingDemo) renderCandidates(state.result); else renderMerchLibrary();
}

function clearCandidateSelection() {
  state.selectedIds.clear(); state.merchSelectedIds.clear();
  if (state.showingDemo) renderCandidates(state.result); else renderMerchLibrary();
}

function updateCandidateSelectionSummary() {
  const selectedCount = state.showingDemo ? state.selectedIds.size : state.merchSelectedIds.size;
  $("#vision-selection-summary").textContent = `Đã tick ${selectedCount}`;
  $("#metric-selected").textContent = selectedCount;
  $("#add-selected-promptless").disabled = selectedCount === 0;
  $("#remove-selected-candidates").disabled = selectedCount === 0;
  updateVariantFactorySelection();
}

function updateVariantFactorySelection() {
  const selected = (state.promptLab.ideaInputs || []).filter(candidate => state.promptInputSelection.has(candidate.candidateId));
  const ready = selected.length >= 1;
  $("#create-auto-variants").disabled = !ready;
  $("#create-style-variants").disabled = !ready;
  $("#create-auto-variants").title = 'Tạo nhiều bản Auto độc lập, không dùng phần trăm';
  $("#create-style-variants").title = 'Redesign Style trên Design 2D VIP';
  $("#variant-source-status").textContent = selected.length === 1
    ? selected[0].source?.title ?? selected[0].candidateId
    : selected.length ? `Đang chọn ${selected.length} mẫu · sẽ tạo biến thể cho tất cả` : "Chưa chọn mẫu";
}

async function addSelectedCandidatesToPromptlessQueue() {
  if (state.showingDemo) return toast('Dữ liệu mẫu không được lưu vào thư viện.', true);
  const candidates = (state.merchLibrary.ideas || []).filter(candidate => state.merchSelectedIds.has(candidate.candidateId));
  try {
    const added = await stageIdeaInputs(candidates, 'MERCH');
    if (added?.length) await changeMerchIdeaStatus(candidates.map(x => x.candidateId), 'QUEUED');
  } catch (error) { toast(error.message, true); }
}

function commitPromptlessCandidates(candidates, mode) {
  const rows = buildPromptlessCandidateRows(candidates, mode);
  if (!rows.length) return toast("Các mẫu đã tick chưa có link ảnh hợp lệ.", true);
  const currentMode = state.promptLab.bodongMode;
  if (state.promptLab.queue.length && currentMode !== mode) {
    return toast(`Queue đang dùng ${bodongModes[currentMode]?.[0] ?? currentMode}. Giữ nguyên queue; hãy chọn cùng mode hoặc tạo phiên thiết kế mới.`, true);
  }
  const existing = new Set(state.promptLab.queue.map((row) => row.rowId));
  const additions = rows.filter((row) => !existing.has(row.rowId));
  if (!additions.length) return toast("Các mẫu đã tick đã có trong Queue.");
  state.promptLab.queue.push(...additions);
  state.promptLab.bodongMode = mode;
  state.promptLab.bodongOptions = mode === "redesign_style"
    ? { studioType: "Phong cách", studioValue: "Retro Vintage" }
    : {};
  syncExecutionMode();
  renderBodongModeOptions();
  renderExecutionQueue();
  scheduleRunSave();
  showView("prompt-lab");
  toast(`Đã đưa ${additions.length} ảnh vào Queue ${bodongModes[mode][0]}.`);
  return additions;
}

function createAutoVariantQueue() {
  const candidates = selectedVariantCandidates();
  if (!candidates.length) return;
  const copies = Number($("#variant-auto-copies").value);
  if (!Number.isInteger(copies) || copies < 1 || copies > 100) return toast('Số bản Auto phải là số nguyên từ 1 đến 100.', true);
  if (candidates.length * copies > 100) return toast('Một lần thêm hỗ trợ tối đa 100 job. Hãy giảm số mẫu hoặc số bản Auto.', true);
  try {
    const rows = candidates.flatMap((candidate) => buildCandidateVariantRows(candidate, { mode: "redesign_auto", copies }));
    commitVariantQueue(candidates, "redesign_auto", rows);
  } catch (error) { toast(error.message, true); }
}

function createStyleVariantQueue() {
  const candidates = selectedVariantCandidates();
  if (!candidates.length) return;
  const styles = [...document.querySelectorAll('#variant-style-options input[type="checkbox"]:checked')].map((input) => input.value);
  try {
    const rows = candidates.flatMap((candidate) => buildCandidateVariantRows(candidate, { mode: "redesign_style", styles }));
    commitVariantQueue(candidates, "redesign_style", rows);
  } catch (error) { toast(error.message, true); }
}

function selectedVariantCandidates() {
  const selected = (state.promptLab.ideaInputs || []).filter(candidate => state.promptInputSelection.has(candidate.candidateId));
  if (!selected.length) {
    toast("Hãy tick ít nhất một candidate để nhân biến thể.", true);
    return [];
  }
  return selected;
}

function commitVariantQueue(candidates, mode, rows) {
  const currentMode = state.promptLab.bodongMode;
  const queuedModes = new Set((state.promptLab.queue ?? []).map((row) => {
    if (row.variantSeriesMode) return row.variantSeriesMode;
    const promptlessMode = String(row.rowId ?? "").match(/^promptless:(redesign_auto|redesign_style):/)?.[1];
    return promptlessMode ?? currentMode;
  }));
  const incompatibleMode = [...queuedModes].find((queuedMode) => queuedMode !== mode);
  if (state.promptLab.queue.length && incompatibleMode) {
    return toast(`Queue đang dùng ${bodongModes[incompatibleMode]?.[0] ?? incompatibleMode}. Giữ nguyên queue; hãy chọn cùng mode hoặc tạo phiên thiết kế mới.`, true);
  }
  const existingRows = new Set(state.promptLab.queue.map(row => row.rowId));
  const additions = rows.filter(row => !existingRows.has(row.rowId));
  if (!additions.length) return toast('Các job này đã có trong queue; không thay đổi job cũ.');
  state.promptLab.queue = [...state.promptLab.queue, ...additions];
  state.promptLab.bodongMode = mode;
  state.promptLab.bodongOptions = mode === "redesign_auto"
    ? {}
    : { studioType: "Phong cách", studioValue: rows[0]?.bodongOptions?.studioValue ?? "Retro Vintage" };
  state.promptLab.dispatchStrategy = "sequential_single";
  $("#bodong-dispatch-strategy").value = "sequential_single";
  $("#bodong-auto-run").checked = true;
  renderDispatchStrategy();
  syncExecutionMode();
  renderBodongModeOptions();
  renderExecutionQueue();
  scheduleRunSave();
  showView("prompt-lab");
  const uniqueCandidates = new Set((state.promptLab.queue ?? []).filter((row) => row.variantSeriesMode === mode).map((row) => row.candidateId)).size;
  toast(`Đã thêm/cập nhật ${rows.length} job cho ${candidates.length} candidate · queue hiện có ${uniqueCandidates} candidate ${bodongModes[mode][0]}.`);
}

async function removeSelectedCandidates() {
  if (!state.showingDemo) {
    try { await changeMerchIdeaStatus([...state.merchSelectedIds], 'ARCHIVED'); state.merchSelectedIds.clear(); renderMerchLibrary(); }
    catch (error) { toast(error.message, true); }
    return;
  }
  if (state.showingDemo) return toast("Hãy quay lại dữ liệu thật trước khi loại candidate.", true);
}

function renderPromptLab() {
  $("#prompt-lab-workspace").hidden = false;
  renderIdeaInputs();
  renderExecutionQueue();
  renderBodongOutputReview();
}

function captureNumberSeriesState(event) {
  const previousAnalysis = state.promptLab.numberSeries?.keepAnalysis ?? null;
  state.promptLab.numberSeries = {
    sourceType: $("#template-series-source-type").value,
    productUrl: $("#number-series-product-url").value.trim(),
    imageUrl: $("#template-series-image-url").value.trim(),
    uploadedImageUrl: state.promptLab.numberSeries?.uploadedImageUrl ?? "",
    uploadedFilename: state.promptLab.numberSeries?.uploadedFilename ?? "",
    axis: $("#template-series-axis").value,
    sourceValue: $("#template-series-source-value").value.trim(),
    targets: $("#number-series-targets").value.trim(),
    secondarySourceValue: $("#template-series-secondary-source").value.trim(),
    secondaryLabel: $("#template-series-secondary-label").value.trim(),
    relationConstant: $("#template-series-relation-constant").value.trim(),
    keepParts: $("#template-series-keep-parts").value.trim(),
    keepAnalysis: event?.target?.id === "template-series-keep-parts" ? null : previousAnalysis,
    promptTemplate: $("#template-series-prompt-template").value.trim(),
  };
  renderTemplateSeriesSourceFields();
  renderNumberSeriesPreview();
  scheduleRunSave();
}

function restoreNumberSeriesState() {
  const value = state.promptLab.numberSeries ?? {};
  $("#template-series-source-type").value = value.sourceType ?? "AMAZON_PRODUCT";
  $("#number-series-product-url").value = value.productUrl ?? "";
  $("#template-series-image-url").value = value.imageUrl ?? "";
  $("#template-series-axis").value = value.axis ?? "NUMBER_ARTWORK";
  $("#template-series-source-value").value = value.sourceValue ?? value.sourceNumber ?? "2";
  $("#number-series-targets").value = value.targets ?? "3-10";
  $("#template-series-secondary-source").value = value.secondarySourceValue ?? "";
  $("#template-series-secondary-label").value = value.secondaryLabel ?? "EST.";
  $("#template-series-relation-constant").value = value.relationConstant ?? "";
  $("#template-series-keep-parts").value = value.keepParts ?? defaultTemplateSeriesState().keepParts;
  $("#template-series-prompt-template").value = value.promptTemplate ?? "";
  $("#template-series-upload-status").textContent = value.uploadedFilename ? `Đã lưu: ${value.uploadedFilename}` : "PNG/JPG/WebP · tối đa 20 MB";
  renderTemplateSeriesKeepStatus(value.keepAnalysis);
  renderTemplateSeriesSourceFields();
  renderTemplateSeriesAxisFields();
  renderNumberSeriesPreview();
}

function renderTemplateSeriesSourceFields() {
  const sourceType = $("#template-series-source-type").value;
  document.querySelectorAll("[data-series-source]").forEach((element) => {
    element.hidden = element.dataset.seriesSource !== sourceType;
    element.style.display = element.hidden ? "none" : "block";
  });
  renderTemplateSeriesAxisFields();
}

function renderTemplateSeriesAxisFields() {
  const linked = $("#template-series-axis").value === "LINKED_NUMBER_YEAR";
  $("#template-series-linked-config").hidden = !linked;
}

function renderNumberSeriesPreview(message = null, error = false) {
  const element = $("#number-series-preview");
  if (message) {
    element.innerHTML = `<small class="${error ? "error" : "ready"}">${escapeHtml(message)}</small>`;
    return;
  }
  try {
    const source = $("#template-series-source-value").value.trim();
    const axis = resolveTemplateSeriesAxis($("#template-series-axis").value, source);
    const targets = parseSeriesValues($("#number-series-targets").value, axis, { maxItems: state.workflowSettings.templateSeriesMaxItems })
      .filter((value) => value.toLocaleLowerCase("vi-VN") !== source.toLocaleLowerCase("vi-VN"));
    const axisLabel = { NUMBER_ARTWORK: "chữ số", LINKED_NUMBER_YEAR: "hai số liên kết", ORDINAL_BIRTHDAY: "sinh nhật thứ tự", DISPLAY_TEXT: "text hiển thị", SUBJECT: "chủ thể", TEXT_AND_SUBJECT: "text + chủ thể" }[axis];
    if (axis === "LINKED_NUMBER_YEAR") {
      const label = $("#template-series-secondary-label").value.trim() || "EST.";
      const pairs = buildLinkedNumberYearPairs({
        sourceValue: source,
        targetValues: $("#number-series-targets").value,
        secondarySourceValue: $("#template-series-secondary-source").value,
        secondaryLabel: label,
        relationConstant: $("#template-series-relation-constant").value,
        maxItems: state.workflowSettings.templateSeriesMaxItems,
      });
      element.innerHTML = `<small>Sẽ tạo ${pairs.length} seed liên kết: ${escapeHtml(pairs.slice(0, 12).map((pair) => `${pair.primaryTargetValue} ↔ ${label} ${pair.secondaryTargetValue}`).join(" · "))}${pairs.length > 12 ? ` · … +${pairs.length - 12}` : ""}. Mỗi seed bắt buộc đổi đồng thời cả hai vùng chữ và có khóa QA riêng.</small>`;
      return;
    }
    element.innerHTML = `<small>Sẽ tạo ${targets.length} seed theo trục ${escapeHtml(axisLabel)}: ${escapeHtml(targets.join(" · "))}. Mỗi seed có prompt và khóa QA riêng; main mockup Amazon dùng làm ảnh nguồn chung.</small>`;
  } catch (error) {
    element.innerHTML = `<small class="error">${escapeHtml(error.message)}</small>`;
  }
}

async function addNumberSeriesToQueue() {
  captureNumberSeriesState();
  const button = $("#add-number-series-to-queue");
  button.disabled = true;
  renderNumberSeriesPreview("Đang chuẩn bị ảnh nguồn và dựng các prompt series…");
  try {
    const resolved = await resolveTemplateSeriesSource();
    const rows = buildTemplateSeriesRows({
      productUrl: resolved.productUrl ?? null,
      imageUrl: resolved.imageUrl,
      axis: resolveTemplateSeriesAxis(state.promptLab.numberSeries.axis, state.promptLab.numberSeries.sourceValue),
      sourceValue: state.promptLab.numberSeries.sourceValue,
      targetValues: state.promptLab.numberSeries.targets,
      keepParts: state.promptLab.numberSeries.keepParts,
      promptTemplate: state.promptLab.numberSeries.promptTemplate,
      linkedSeries: {
        secondarySourceValue: state.promptLab.numberSeries.secondarySourceValue,
        secondaryLabel: state.promptLab.numberSeries.secondaryLabel,
        relationConstant: state.promptLab.numberSeries.relationConstant,
      },
      title: resolved.filename ? `Custom series · ${resolved.filename}` : "Custom template series",
      maxItems: state.workflowSettings.templateSeriesMaxItems,
    });
    const existing = new Set((state.promptLab.queue ?? []).map((row) => row.rowId));
    const additions = rows.filter((row) => !existing.has(row.rowId));
    state.promptLab.queue.push(...additions);
    state.promptLab.bodongMode = "redesign";
    state.promptLab.dispatchStrategy = "sequential_single";
    $("#bodong-mode-select").value = "redesign";
    renderBodongModeOptions();
    renderDispatchStrategy();
    syncExecutionMode();
    renderExecutionQueue();
    scheduleRunSave();
    renderNumberSeriesPreview(`Đã tạo ${rows.length} prompt · thêm mới ${additions.length} seed · nguồn ${resolved.imageSource}.`);
    toast(additions.length ? `Đã thêm ${additions.length} seed series vào Queue.` : "Toàn bộ giá trị này đã có trong Queue.");
  } catch (error) {
    renderNumberSeriesPreview(error.message, true);
    toast(error.message, true);
  } finally { button.disabled = false; }
}

async function analyzeTemplateSeriesKeep() {
  captureNumberSeriesState();
  const button = $("#analyze-template-series-keep");
  button.disabled = true;
  renderTemplateSeriesKeepStatus(null, "Đang tải ảnh nguồn và phân tích DNA thiết kế…");
  try {
    const resolved = await resolveTemplateSeriesSource();
    const recommendation = await api("/v1/ai/template-series-keep", {
      imageUrl: resolved.imageUrl,
      axis: resolveTemplateSeriesAxis(state.promptLab.numberSeries.axis, state.promptLab.numberSeries.sourceValue),
      sourceValue: state.promptLab.numberSeries.sourceValue,
    });
    if (recommendation.suggestedAxis === "LINKED_NUMBER_YEAR" && recommendation.relationType === "SUM_CONSTANT") {
      $("#template-series-axis").value = "LINKED_NUMBER_YEAR";
      if (recommendation.primarySourceValue) $("#template-series-source-value").value = recommendation.primarySourceValue;
      $("#template-series-secondary-source").value = recommendation.secondarySourceValue ?? "";
      $("#template-series-secondary-label").value = recommendation.secondaryLabel ?? "EST.";
      $("#template-series-relation-constant").value = recommendation.relationConstant ?? "";
      state.promptLab.numberSeries.axis = "LINKED_NUMBER_YEAR";
      state.promptLab.numberSeries.sourceValue = $("#template-series-source-value").value.trim();
      state.promptLab.numberSeries.secondarySourceValue = $("#template-series-secondary-source").value.trim();
      state.promptLab.numberSeries.secondaryLabel = $("#template-series-secondary-label").value.trim();
      state.promptLab.numberSeries.relationConstant = $("#template-series-relation-constant").value.trim();
      renderTemplateSeriesAxisFields();
    }
    $("#template-series-keep-parts").value = recommendation.keepInstruction;
    state.promptLab.numberSeries.keepParts = recommendation.keepInstruction;
    state.promptLab.numberSeries.keepAnalysis = {
      semanticCore: recommendation.semanticCore,
      mandatoryLocks: recommendation.mandatoryLocks,
      visualDnaToKeep: recommendation.visualDnaToKeep,
      mutableParts: recommendation.mutableParts,
      rationale: recommendation.rationale,
      suggestedAxis: recommendation.suggestedAxis,
      relationType: recommendation.relationType,
      relationRationale: recommendation.relationRationale,
    };
    renderTemplateSeriesKeepStatus(state.promptLab.numberSeries.keepAnalysis);
    renderNumberSeriesPreview();
    scheduleRunSave();
    toast("AI đã nhận diện yếu tố giữ. Bạn có thể chỉnh lại trước khi tạo Queue.");
  } catch (error) {
    renderTemplateSeriesKeepStatus(null, error.message, true);
    toast(error.message, true);
  } finally { button.disabled = false; }
}

function renderTemplateSeriesKeepStatus(analysis, message = null, error = false) {
  const element = $("#template-series-keep-status");
  if (!element) return;
  element.className = error ? "error" : analysis ? "ready" : "";
  if (message) { element.textContent = message; return; }
  if (!analysis) {
    element.textContent = "AI sẽ đọc ảnh nguồn; kết quả vẫn có thể sửa thủ công.";
    return;
  }
  const locked = analysis.mandatoryLocks?.length ?? 0;
  const dna = analysis.visualDnaToKeep?.length ?? 0;
  const mutable = analysis.mutableParts?.length ?? 0;
  const linked = analysis.suggestedAxis === "LINKED_NUMBER_YEAR" ? " · đã nhận diện 2 giá trị liên kết" : "";
  element.textContent = `Đã nhận diện ${locked} khóa nghĩa · ${dna} DNA thị giác nên giữ · ${mutable} phần được phép thay${linked}. Kết quả đã điền vào form.`;
}

async function resolveTemplateSeriesSource() {
  const settings = state.promptLab.numberSeries;
  if (settings.sourceType === "AMAZON_PRODUCT") {
    if (!/^https?:\/\/(?:www\.)?amazon\.com\//i.test(settings.productUrl)) throw new Error("Hãy nhập link sản phẩm Amazon US hợp lệ.");
    const resolved = await api("/v1/media/amazon-main-image", { productUrl: settings.productUrl });
    if (!/^https?:\/\//i.test(resolved.imageUrl ?? "")) throw new Error("Không lấy được main mockup từ trang sản phẩm Amazon.");
    return { ...resolved, productUrl: settings.productUrl, imageSource: resolved.imageSource ?? "Amazon main image" };
  }
  if (settings.sourceType === "IMAGE_URL") {
    if (!/^https?:\/\//i.test(settings.imageUrl)) throw new Error("Hãy nhập link ảnh trực tiếp bắt đầu bằng http:// hoặc https://.");
    return { imageUrl: settings.imageUrl, imageSource: "direct image URL" };
  }
  const file = $("#template-series-image-file").files?.[0];
  if (file) {
    if (!/^image\/(?:png|jpeg|webp)$/i.test(file.type)) throw new Error("Chỉ hỗ trợ PNG, JPG và WebP.");
    if (file.size > 20 * 1024 * 1024) throw new Error("Ảnh upload không được vượt quá 20 MB.");
    const response = await fetch("/v1/media/uploads", {
      method: "POST",
      headers: { "content-type": file.type, "x-file-name": encodeURIComponent(file.name) },
      body: file,
    });
    const uploaded = await response.json();
    if (!response.ok) throw new Error(uploaded.error || "Không upload được ảnh nguồn.");
    state.promptLab.numberSeries.uploadedImageUrl = uploaded.imageUrl;
    state.promptLab.numberSeries.uploadedFilename = uploaded.filename;
    $("#template-series-upload-status").textContent = `Đã lưu: ${uploaded.filename}`;
    return { imageUrl: uploaded.imageUrl, filename: uploaded.filename, imageSource: "local uploaded image" };
  }
  if (/^https?:\/\//i.test(settings.uploadedImageUrl ?? "")) {
    return { imageUrl: settings.uploadedImageUrl, filename: settings.uploadedFilename, imageSource: "saved local upload" };
  }
  throw new Error("Hãy chọn một file PNG, JPG hoặc WebP làm ảnh nguồn.");
}

function setExecutionMode(mode) {
  const automaticMode = syncExecutionMode();
  if (mode !== automaticMode) toast(`Mode được chọn tự động: ${automaticMode === "bulk" ? "Bulk Redesign HD vì queue có nhiều dòng" : "Redesign HD vì queue có một dòng"}.`);
  renderExecutionQueue();
}

function syncExecutionMode() {
  const count = state.promptLab.queue?.length ?? 0;
  let selected = state.promptLab.bodongMode ?? "redesign";
  if (selected === 'bulk_redesign') selected = 'redesign';
  if (selected === 'bulk_cloner') selected = 'cloner';
  const pair = bodongModes[selected]?.[2];
  if (pair && !['redesign', 'cloner'].includes(selected)) {
    const isBulk = selected.startsWith("bulk_");
    const perRow = ["sequential_single", "parallel_single"].includes(state.promptLab.dispatchStrategy);
    if (count > 1 && perRow && isBulk) selected = pair;
    else if (count > 1 && !perRow && !isBulk) selected = pair;
    else if (count <= 1 && isBulk) selected = pair;
  }
  state.promptLab.bodongMode = selected;
  const mode = count > 1 ? "bulk" : "single";
  state.promptLab.mode = mode;
  document.querySelectorAll("[data-execution-mode]").forEach((button) => {
    button.classList.toggle("active", button.dataset.executionMode === mode);
    button.setAttribute("aria-pressed", String(button.dataset.executionMode === mode));
  });
  const hint = $("#execution-mode-hint");
  const select = $("#bodong-mode-select");
  if (select && select.value !== selected) select.value = selected;
  const buttons = [...document.querySelectorAll("[data-execution-mode]")];
  const currentPair = bodongModes[selected]?.[2];
  const selectedIsBulk = selected.startsWith("bulk_");
  const singleId = selectedIsBulk ? currentPair : selected;
  const bulkId = selectedIsBulk ? selected : currentPair;
  if (buttons[0]) { buttons[0].textContent = bodongModes[singleId]?.[0] ?? bodongModes[selected]?.[0] ?? "Mode"; buttons[0].classList.toggle("active", !currentPair || mode === "single"); }
  if (buttons[1]) { buttons[1].textContent = bodongModes[bulkId]?.[0] ?? ""; buttons[1].hidden = !currentPair; buttons[1].classList.toggle("active", Boolean(currentPair) && mode === "bulk"); }
  const scheduled = state.promptLab.dispatchStrategy === "scheduled_bulk";
  const forcedSequential = count > 1 && !scheduled;
  const parallel = state.promptLab.dispatchStrategy === "parallel_single";
  const willRunSequentially = count > 1 && (["sequential_single", "parallel_single"].includes(state.promptLab.dispatchStrategy) || forcedSequential);
  const hasVariantOptions = (state.promptLab.queue ?? []).some((row) => row.bodongOptions && Object.keys(row.bodongOptions).length && row.variantSeriesMode === selected);
  if (willRunSequentially) $("#bodong-auto-run").checked = true;
  $("#bodong-sequence-interval-wrap").hidden = !willRunSequentially || parallel;
  if (hint) hint.textContent = scheduled
    ? `${count} dòng · một lịch Bodong server-side${["cloner", "bulk_cloner", "cloner_hd", "bulk_cloner_hd", "redesign", "bulk_redesign", "single_hd", "bulk_hd"].includes(selected) ? "" : " · mode này chưa hỗ trợ đặt lịch"}`
    : willRunSequentially
    ? `${count} dòng · ${count} job ${bodongModes[selected]?.[0] ?? selected} ${parallel ? "tối đa 5 luồng, xong mẫu nào nạp mẫu tiếp theo" : "tuần tự"} · ${hasVariantOptions ? "cấu hình riêng cho từng biến thể" : "dùng chung một cấu hình mode"}`
    : `${count} dòng · ${bodongModes[selected]?.[0] ?? selected}`;
  return mode;
}

function changeDispatchStrategy() {
  state.promptLab.dispatchStrategy = $("#bodong-dispatch-strategy").value;
  state.promptLab.sequenceIntervalSeconds = Number($("#bodong-sequence-interval").value) || 30;
  state.promptLab.scheduleDate = $("#bodong-schedule-date").value || defaultBodongScheduleDate();
  state.promptLab.scheduleTime = $("#bodong-schedule-time").value || "02:00";
  if (["sequential_single", "parallel_single"].includes(state.promptLab.dispatchStrategy)) $("#bodong-auto-run").checked = true;
  renderDispatchStrategy();
  syncExecutionMode();
  scheduleRunSave();
}

function renderDispatchStrategy() {
  const strategy = ["auto_bulk", "sequential_single", "parallel_single", "scheduled_bulk"].includes(state.promptLab.dispatchStrategy)
    ? state.promptLab.dispatchStrategy : "auto_bulk";
  $("#bodong-dispatch-strategy").value = strategy;
  $("#bodong-sequence-interval").value = String(state.promptLab.sequenceIntervalSeconds ?? 30);
  const now = new Date();
  const maximum = new Date(now.getTime() + (7 * 24 * 60 * 60 * 1000));
  $("#bodong-schedule-date").min = localDateValue(now);
  $("#bodong-schedule-date").max = localDateValue(maximum);
  $("#bodong-schedule-date").value = state.promptLab.scheduleDate || defaultBodongScheduleDate();
  $("#bodong-schedule-time").value = state.promptLab.scheduleTime || "02:00";
  $("#bodong-auto-resume").checked = state.promptLab.autoResumeInterrupted !== false;
  const scheduled = strategy === "scheduled_bulk";
  $("#bodong-parallel-help").hidden = strategy !== "parallel_single";
  const forcedSequential = !scheduled && (state.promptLab.queue?.length ?? 0) > 1;
  $("#bodong-sequence-interval-wrap").hidden = strategy === "parallel_single" || (strategy !== "sequential_single" && !forcedSequential);
  $("#bodong-schedule-wrap").hidden = !scheduled;
  $("#bodong-auto-run").disabled = scheduled;
  $("#bodong-auto-resume").disabled = scheduled;
  $("#bodong-auto-resume-label").title = scheduled ? "Bodong tự chạy lịch trên server, không dùng cơ chế nối batch trực tiếp" : `Chỉ nối lại job chưa có output, tối đa ${state.workflowSettings.autoResumeInterruptedMaxAttempts} lần`;
  $("#send-to-bodong").innerHTML = scheduled ? "<span>◷</span> Đặt lịch trên Bodong" : "<span>✦</span> Gửi sang Bodong";
  if (forcedSequential) $("#bodong-auto-run").checked = true;
  if (["sequential_single", "parallel_single"].includes(strategy)) $("#bodong-auto-run").checked = true;
  if (scheduled) $("#bodong-auto-run").checked = true;
}

function changeBodongMode() {
  const analyticsPlatform = state.promptLab.bodongOptions?.analyticsPlatform ?? "";
  state.promptLab.bodongMode = $("#bodong-mode-select").value;
  state.promptLab.bodongOptions = { analyticsPlatform };
  if (["redesign_auto", "redesign_style"].includes(state.promptLab.bodongMode)) {
    $("#candidate-promptless-mode").value = state.promptLab.bodongMode;
  }
  syncExecutionMode(); renderBodongModeOptions(); renderExecutionQueue(); scheduleRunSave();
}

function renderBodongModeOptions() {
  const mode = state.promptLab.bodongMode ?? "redesign";
  const contract = bodongModes[mode]?.[1];
  const value = state.promptLab.bodongOptions ?? {};
  const html = contract === "bootleg" ? `<label>Instruction chung cho tối đa 4 ảnh<textarea id="bodong-global-instruction" rows="3" placeholder="Ví dụ: thay người bên trái bằng người ở ảnh số 2…">${escapeHtml(value.globalInstruction ?? "")}</textarea></label>`
    : mode === "redesign_auto" ? `<small>Ưu tiên Redesign Auto Ultra · Design 2D VIP. Auto hoàn toàn tự động · 1 ảnh/job, không có cấu hình %. Design 2D thường chỉ dự phòng khi mode VIP không khả dụng trước khi gửi. Job đã gửi hoặc chưa rõ kết quả chỉ tiếp tục tracking, không gửi lại sang luồng khác.</small>`
      : contract === "studio" ? `<label>Lựa chọn Studio<select id="bodong-studio-type"><option ${value.studioType === "Phong cách" || !value.studioType ? "selected" : ""}>Phong cách</option><option ${value.studioType === "Chủ đề & Dịp" ? "selected" : ""}>Chủ đề & Dịp</option><option ${value.studioType === "Biến thể" ? "selected" : ""}>Biến thể</option></select></label><label>Giá trị Studio<select id="bodong-studio-value">${studioOptions(value.studioType ?? "Phong cách", value.studioValue)}</select></label>`
        : contract === "quantity" ? `<label>Số design mỗi ảnh<select id="bodong-output-quantity">${[3,5,10].map((n) => `<option ${Number(value.outputQuantity ?? 3) === n ? "selected" : ""}>${n}</option>`).join("")}</select></label>`
          : contract === "niche" ? `<label>Niche mới<input id="bodong-niche" value="${escapeHtml(value.niche ?? "")}" placeholder="Dachshund, Corgi, Nurse…"></label>`
            : contract === "dual-images" ? `<label>URL mockup trống tương ứng<textarea id="bodong-secondary-images" rows="4" placeholder="Mỗi URL một dòng">${escapeHtml(value.secondaryImageUrls ?? "")}</textarea></label>`
              : contract === "mockup-2d" ? `<label>Màu áo<input id="bodong-shirt-color" value="${escapeHtml(value.shirtColor ?? "Đen")}"></label><label>Người mẫu cầm áo<input id="bodong-mockup-person" value="${escapeHtml(value.mockupPerson ?? "")}" placeholder="Tuỳ chọn"></label><label>Background<input id="bodong-background" value="${escapeHtml(value.background ?? "")}" placeholder="Tuỳ chọn"></label>` : "";
  const analytics = `<label>Platform Analytics (tùy chọn)<select id="bodong-analytics-platform"><option value="">Tắt · chỉ PNG</option>${[["amazon","Amazon"],["etsy","Etsy"],["teepublic","TeePublic"],["redbubble","Redbubble"]].map(([id,label]) => `<option value="${id}" ${value.analyticsPlatform === id ? "selected" : ""}>${label}</option>`).join("")}</select><small>Bật: thu metadata và IP risk từ Bodong, tổng hợp Excel riêng cho từng chuỗi. Không dùng Vision QA.</small></label>`;
  $("#bodong-mode-options").innerHTML = (mode !== 'redesign_auto' ? '<small>Ưu tiên Design 2D VIP. Design 2D thường chỉ dự phòng khi có mode tương ứng và VIP chưa thể nhận job; không đổi luồng khi đã gửi ảnh.</small>' : '') + html + analytics;
  if (mode === 'redesign_auto' && state.promptLab.queue.some(row => row.bodongOptions?.similarity != null)) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'vision-action'; button.textContent = 'Chuyển queue % cũ sang Auto tự động';
    button.addEventListener('click', () => {
      if (!window.confirm('Giữ nguyên số dòng, ảnh và mã queue; bỏ mức % cũ và chạy mỗi dòng như một bản Auto độc lập? Chưa gửi tạo ảnh ở bước này.')) return;
      state.promptLab.queue = convertLegacyAutoQueue(state.promptLab.queue);
      state.promptLab.bodongOptions = {analyticsPlatform: state.promptLab.bodongOptions?.analyticsPlatform || null};
      renderBodongModeOptions(); renderExecutionQueue(); scheduleRunSave();
    });
    $("#bodong-mode-options").appendChild(button);
  }
  $("#bodong-similarity")?.addEventListener("input", (event) => { $("#bodong-similarity-value").textContent = `${event.target.value}%`; });
  $("#bodong-studio-type")?.addEventListener("change", () => { state.promptLab.bodongOptions = captureBodongOptions(); state.promptLab.bodongOptions.studioValue = null; renderBodongModeOptions(); });
}

function studioOptions(type, selected) {
  const values = type === "Chủ đề & Dịp" ? ["New Year", "Valentine's Day", "St. Patrick's Day", "Easter", "4th of July", "Halloween", "Thanksgiving", "Christmas"] : type === "Biến thể" ? ["Thêu (Embroidery)"] : ["Retro Vintage", "Vintage Bootleg (90s)", "Distressed Grunge", "Retro Sunset", "Groovy 70s", "Y2K", "Vaporwave", "Cartoon", "Kawaii / Chibi", "Anime / Manga", "Comic / Halftone"];
  return values.map((item) => `<option ${item === selected ? "selected" : ""}>${escapeHtml(item)}</option>`).join("");
}

function captureBodongOptions() {
  const analyticsPlatform = $("#bodong-analytics-platform")?.value || null;
  if (['redesign_auto', 'cloner', 'bulk_cloner'].includes(state.promptLab.bodongMode)) return { analyticsPlatform };
  return { analyticsPlatform, globalInstruction: $("#bodong-global-instruction")?.value ?? null, similarity: Number($("#bodong-similarity")?.value ?? 75), studioType: $("#bodong-studio-type")?.value ?? null, studioValue: $("#bodong-studio-value")?.value ?? null, outputQuantity: Number($("#bodong-output-quantity")?.value ?? 3), niche: $("#bodong-niche")?.value ?? null, secondaryImageUrls: $("#bodong-secondary-images")?.value ?? "", shirtColor: $("#bodong-shirt-color")?.value ?? "Đen", mockupPerson: $("#bodong-mockup-person")?.value ?? null, background: $("#bodong-background")?.value ?? null };
}

function clearExecutionQueue() { state.promptLab.queue = []; syncExecutionMode(); renderExecutionQueue(); scheduleRunSave(); }

function queueBodongState(row) {
  const job = (state.bodongReviewJobs ?? []).find((item) => (item.rows ?? []).some((jobRow) => (jobRow.rowId || `${jobRow.candidateId}:${jobRow.directionId}`) === row.rowId));
  if (!job) return null;
  if (job.interruptionRecovery?.status === "SCHEDULED") return ["Đang tự nối lại", "uncertain"];
  const hasOutput = (job.attempts ?? []).some((attempt) => attempt.imageUrl || attempt.outputUrl);
  if (hasOutput) return ["Đã có output", "done"];
  if (job.status === "PAUSED_MAINTENANCE") return ["Tạm dừng · Bodong bảo trì", "uncertain"];
  if (job.status === "SKIPPED") return ["Đã bỏ qua · hết lượt retry", "failed"];
  if (["FAILED", "CANCELLED"].includes(job.status)) return ["Lỗi · cần chạy lại", "failed"];
  if (["QUEUED", "PENDING"].includes(job.status)) return ["Chưa chạy", "pending"];
  return ["Đang dở · giữ lại", "uncertain"];
}

function reconcileInterruptedQueue() {
  const queue = state.promptLab.queue ?? [];
  if (!queue.length) return toast("Execution queue đang trống.", true);
  if (!(state.bodongReviewJobs ?? []).length) return toast("Chưa có dữ liệu batch để đối chiếu.", true);
  const result = reconcileQueueWithBodongJobs(queue, state.bodongReviewJobs);
  if (!result.completed.length) return toast(`Không có mẫu đã thu được output để loại. Queue vẫn còn ${result.queue.length} mẫu.`, true);
  const detail = `${result.failed.length} lỗi chưa có output · ${result.pending.length} chưa chạy · ${result.uncertain.length} đang dở/chưa xác định`;
  if (!window.confirm(`Đã đối chiếu được ${result.completed.length} mẫu có output.\n\nLoại chúng khỏi queue và giữ lại ${result.queue.length} mẫu (${detail})?\n\nOutput Review vẫn được giữ nguyên.`)) return;
  state.promptLab.queue = result.queue;
  syncExecutionMode();
  renderExecutionQueue();
  scheduleRunSave();
  setBodongJobStatus(`Đã loại ${result.completed.length} mẫu có output · còn ${result.queue.length} mẫu để chạy tiếp · ${detail}`);
  toast(`Đã giữ lại ${result.queue.length} mẫu chưa hoàn tất. Gửi lại sẽ tạo batch mới.`);
}

function renderExecutionQueue() {
  const queue = state.promptLab.queue ?? [];
  syncExecutionMode();
  const key = JSON.stringify([state.activeRunId, state.runEpoch, state.promptLab.mode, state.promptLab.bodongMode, queue.map(row => [row, queueBodongState(row)])]);
  if (state.executionRenderKey === key) return;
  state.executionRenderKey = key;
  const single = queue[0];
  const mode = state.promptLab.bodongMode ?? "redesign";
  const modeLabel = bodongModes[mode]?.[0] ?? mode;
  const contract = bodongModes[mode]?.[1];
  const usesInstruction = ["prompt", "bulk-prompt", "bootleg"].includes(contract);
  $("#single-hd-output").hidden = state.promptLab.mode !== "single";
  $("#bulk-hd-output").hidden = state.promptLab.mode !== "bulk";
  const instructionBlock = usesInstruction ? `<div><span>Thay đổi</span><textarea rows="6" readonly>${escapeHtml(single?.changeInstruction ?? "")}</textarea><button data-copy-value="change">Sao chép “Thay đổi”</button></div>` : "";
  $("#single-hd-output").innerHTML = single ? `<div class="bodong-output"><div><span>Ảnh · URL Ảnh</span><textarea rows="3" readonly>${escapeHtml(single.imageUrl)}</textarea><button data-copy-value="url">Sao chép URL</button></div>${instructionBlock}</div><a class="bodong-link" href="https://aidesignmmo.com/design-2d-vip" target="_blank" rel="noreferrer">Mở Bodong VIP · ${escapeHtml(modeLabel)} ↗</a>` : `<p class="queue-empty">Queue đang trống. Hãy tick candidates tại Discover hoặc tạo một Template Series.</p>`;
  const instructionHeader = usesInstruction ? "<th>Thay đổi</th>" : "";
  const rows = queue.map((row, index) => { const runState = queueBodongState(row); return `<tr><td>${index + 1}</td><td><img src="${escapeHtml(row.imageUrl)}" alt=""></td><td><b>${escapeHtml(row.name)}</b><small>${escapeHtml(row.batchKey)}</small>${row.variantLabel ? `<span class="queue-variant">${escapeHtml(row.variantLabel)}</span>` : ""}${runState ? `<span class="queue-run-state ${runState[1]}">${runState[0]}</span>` : ""}</td>${usesInstruction ? `<td>${escapeHtml(row.changeInstruction)}</td>` : ""}<td><button data-remove-row="${escapeHtml(row.rowId)}">×</button></td></tr>`; }).join("");
  const hasVariantOptions = queue.some((row) => row.bodongOptions && Object.keys(row.bodongOptions).length && row.variantSeriesMode === mode);
  $("#bulk-hd-output").innerHTML = queue.length ? `<div class="bulk-actions"><button data-copy-value="bulk-urls">Sao chép danh sách URL</button>${usesInstruction ? '<button data-copy-value="bulk-tsv">Sao chép mapping TSV</button>' : ""}<a class="bodong-link" href="https://aidesignmmo.com/design-2d-vip" target="_blank" rel="noreferrer">Mở Bodong VIP · ${escapeHtml(modeLabel)} ↗</a></div><table class="execution-table"><thead><tr><th>#</th><th>Ảnh</th><th>Route</th>${instructionHeader}<th></tr></thead><tbody>${rows}</tbody></table><p class="execution-help">${usesInstruction ? "Mỗi queue row dùng instruction riêng." : hasVariantOptions ? "Cùng một ảnh nguồn; mỗi job dùng cấu hình biến thể hiển thị trên từng dòng." : `Toàn bộ queue dùng chung cấu hình ${escapeHtml(modeLabel)} đã chọn phía trên.`}</p>` : `<p class="queue-empty">Thêm candidate để tạo queue.</p>`;
}

async function handleExecutionAction(event) {
  const remove = event.target.closest("button[data-remove-row]");
  if (remove) { state.promptLab.queue = state.promptLab.queue.filter((row) => row.rowId !== remove.dataset.removeRow); syncExecutionMode(); renderExecutionQueue(); scheduleRunSave(); return; }
  const copy = event.target.closest("button[data-copy-value]");
  if (!copy) return;
  const queue = state.promptLab.queue ?? [];
  const value = copy.dataset.copyValue === "url" ? queue[0]?.imageUrl : copy.dataset.copyValue === "change" ? queue[0]?.changeInstruction : copy.dataset.copyValue === "bulk-urls" ? queue.map((row) => row.imageUrl).join("\n") : queue.map((row) => `${row.imageUrl}\t${row.changeInstruction}`).join("\n");
  if (!value) return;
  try { await navigator.clipboard.writeText(value); toast("Đã sao chép."); } catch { toast("Trình duyệt không cho phép sao chép tự động.", true); }
}

async function loadBodongBridge() {
  try {
    const bridge = await getApi("/v1/bodong/bridge");
    $("#bodong-pairing-token").textContent = bridge.pairingToken;
    const downloadLink = $(".bridge-download");
    if (downloadLink) downloadLink.textContent = `Tải Chrome Extension v${bridge.requiredVersion} (.zip)`;
    const version = bridge.checkpoint?.version ?? null;
    const authRequired = bridge.connected && version === bridge.requiredVersion
      && bridge.checkpoint?.stage === "AUTH_REQUIRED";
    const apiError = bridge.connected && version === bridge.requiredVersion && bridge.checkpoint?.stage === 'API_ERROR';
    state.bodongCompanionReady = Boolean(bridge.connected && version === bridge.requiredVersion && !authRequired && !apiError);
    $("#bodong-bridge-status").textContent = authRequired
      ? "Companion đã kết nối · Bodong chưa đăng nhập trong profile Chrome này"
      : apiError ? `Companion gặp lỗi: ${bridge.checkpoint?.error || 'Không đọc được API domain mới; chưa gửi thêm ảnh'}`
      : state.bodongCompanionReady
      ? `Companion v${version} đã kết nối · ${new Date(bridge.lastSeenAt).toLocaleTimeString()}`
      : bridge.connected
      ? `Companion cần Reload lên v${bridge.requiredVersion} trước khi nối/gửi batch`
      : "Companion chưa kết nối; khi gửi sẽ tự mở hoặc tái sử dụng tab Bodong";
    $("#bodong-bridge-status").className = state.bodongCompanionReady ? "connected" : "";
    return bridge;
  } catch (error) {
    $("#bodong-bridge-status").textContent = error.message;
    return null;
  }
}

async function copyPairingToken() {
  const token = $("#bodong-pairing-token").textContent.trim();
  if (!token || token === "đang tải…") return;
  try { await navigator.clipboard.writeText(token); toast("Đã sao chép mã ghép nối."); } catch { toast("Không sao chép được mã ghép nối.", true); }
}

async function sendToBodong() {
  const ownerRunId = state.activeRunId;
  const ownerEpoch = state.runEpoch;
  const queue = state.promptLab.queue ?? [];
  if (!queue.length) return toast("Execution queue đang trống.", true);
  syncExecutionMode();
  const mode = state.promptLab.bodongMode ?? "redesign";
  if (!['redesign_auto', 'redesign', 'bulk_redesign', 'cloner', 'bulk_cloner'].includes(mode)) return toast('Domain mới chưa có mode này. Hãy chọn Redesign, Redesign Auto hoặc Cloner; queue vẫn được giữ nguyên.', true);
  const queuedRows = queue;
  const rows = queuedRows.map((row) => {
    const candidate = (state.result?.candidates ?? []).find((item) => item.candidateId === row.candidateId);
    return {
      ...row,
      productUrl: row.productUrl ?? candidate?.source?.productUrl ?? candidate?.source?.sourceUrl,
      productId: row.productId ?? candidate?.source?.productId,
      expectedQuote: row.expectedQuote ?? candidate?.analysis?.quote ?? null,
      semanticCore: row.semanticCore ?? candidate?.analysis?.ideaSeed?.semanticCore ?? null,
      semanticLocks: row.semanticLocks?.length ? row.semanticLocks : candidate?.analysis?.ideaSeed?.semanticLocks ?? [],
    };
  });
  if (rows.length !== queue.length) return toast("Không thể chuẩn bị đầy đủ toàn bộ queue; job đã được dừng để tránh mất candidate.", true);
  const pair = bodongModes[mode]?.[2];
  const scheduled = state.promptLab.dispatchStrategy === "scheduled_bulk";
  if (scheduled) return toast('Domain mới chưa có luồng đặt lịch đã kiểm chứng. Hãy chọn chạy ngay.', true);
  if (mode === 'redesign_auto' && rows.some(row => row.bodongOptions?.similarity != null)) return toast('Domain mới chưa hỗ trợ mức bám sát %. Không thể chạy queue biến thể %; hãy tạo queue Auto thông thường.', true);
  const scheduledModes = new Set(["cloner", "bulk_cloner", "cloner_hd", "bulk_cloner_hd", "redesign", "bulk_redesign", "single_hd", "bulk_hd"]);
  if (scheduled && !scheduledModes.has(mode)) {
    return toast(`${bodongModes[mode]?.[0] ?? mode} chưa được Bodong xác nhận hỗ trợ đặt lịch. Hãy chọn Redesign, Redesign HD, Cloner hoặc Cloner HD; hoặc chuyển sang chạy ngay.`, true);
  }
  if (scheduled && rows.length > 50) return toast("Một lịch Bodong hỗ trợ tối đa 50 ảnh.", true);
  const forcedSequential = !scheduled && rows.length > 1;
  const parallel = state.promptLab.dispatchStrategy === "parallel_single";
  if (parallel && rows.length > 100) return toast("Batch song song hỗ trợ tối đa 100 dòng. Hãy chia queue thành các batch nhỏ hơn.", true);
  if (parallel && state.workflowSettings.backgroundBrowserWorkers === false) return toast("Hãy bật Chạy nền trong cửa sổ riêng để dùng 5 worker Bodong độc lập.", true);
  const sequential = rows.length > 1 && (["sequential_single", "parallel_single"].includes(state.promptLab.dispatchStrategy) || forcedSequential);
  const autoRun = scheduled || sequential ? true : $("#bodong-auto-run").checked;
  if (sequential && !autoRun) return toast("Chạy tuần tự không thao tác tay cần bật Auto Run.", true);
  let scheduledAt = null;
  try { if (scheduled) scheduledAt = selectedBodongScheduleIso(); }
  catch (error) { return toast(error.message, true); }
  const options = {
    ...captureBodongOptions(),
    dispatchStrategy: state.promptLab.dispatchStrategy,
    scheduledAt,
    autoRetryQa: false,
    autoResumeInterrupted: scheduled ? false : $("#bodong-auto-resume").checked,
    autoRetryQaMaxAttempts: state.workflowSettings.autoRetryQaMaxAttempts,
    failedJobRetryMaxAttempts: state.workflowSettings.failedJobRetryMaxAttempts,
    autoResumeInterruptedMaxAttempts: state.workflowSettings.autoResumeInterruptedMaxAttempts,
  };
  const estimatedCredits = estimateBodongCredits(mode, rows.length, options);
  if (scheduled) {
    const when = new Date(options.scheduledAt).toLocaleString("vi-VN");
    if (!window.confirm(`Đặt một lịch Bodong cho ${rows.length} ảnh bằng ${bodongModes[mode]?.[0] ?? mode}, chạy lúc ${when}?\n\nDự kiến ${estimatedCredits} credit; Bodong chỉ trừ credit khi lịch thực chạy. Output sẽ tự đồng bộ về Output Review.`)) return;
  } else if (autoRun && !window.confirm(`Auto Run dự kiến dùng ${estimatedCredits} credit cho ${rows.length} dòng bằng ${bodongModes[mode]?.[0] ?? mode}${parallel ? " · tối đa 5 job đồng thời" : ""}. Gửi và chạy ngay?`)) return;
  const button = $("#send-to-bodong");
  button.disabled = true;
  const hasVariantOptions = rows.some((row) => row.bodongOptions && Object.keys(row.bodongOptions).length && row.variantSeriesMode === mode);
  setBodongJobStatus(scheduled ? `Đang chuẩn bị ${rows.length} ảnh và tạo một lịch Bodong…` : sequential ? `Đang tách ${rows.length} seed thành ${rows.length} job ${bodongModes[mode]?.[0] ?? mode}${hasVariantOptions ? " với cấu hình riêng từng biến thể" : " dùng chung cấu hình"}…` : `Đang lấy main mockup Amazon và tạo job ${bodongModes[mode]?.[0] ?? mode}…`);
  try {
    await ensureBodongCompanionTab();
    if (!runContextIsCurrent(ownerRunId, ownerEpoch)) throw new Error('Đã chuyển phiên trong lúc chờ Companion; chưa gửi queue.');
    await waitForBodongCompanionReady();
    if (!runContextIsCurrent(ownerRunId, ownerEpoch)) throw new Error('Đã chuyển phiên; chưa gửi queue sang Bodong.');
    if (sequential) {
      const batch = await api("/v1/bodong/batches", {
        runId: ownerRunId,
        mode,
        rows,
        options,
        autoRun: true,
        intervalSeconds: state.promptLab.sequenceIntervalSeconds ?? 30,
        concurrency: parallel ? 5 : 1,
      });
      if (!runContextIsCurrent(ownerRunId, ownerEpoch)) return;
      state.bodongBatchId = batch.batchId;
      state.promptLab.lastBatchId = batch.batchId;
      state.promptLab.lastJobId = null;
      scheduleRunSave();
      await pollBodongBatch(batch.batchId);
    } else {
      const job = await api("/v1/bodong/jobs", { runId: ownerRunId, mode, rows, options, autoRun });
      if (!runContextIsCurrent(ownerRunId, ownerEpoch)) return;
      state.bodongJobId = job.jobId;
      state.promptLab.lastJobId = job.jobId;
      state.promptLab.lastBatchId = null;
      scheduleRunSave();
      await pollBodongJob(job.jobId);
    }
  } catch (error) {
    setBodongJobStatus(error.message, true);
    toast(error.message, true);
  } finally { button.disabled = false; }
}

function selectedBodongScheduleIso(now = Date.now()) {
  const date = $("#bodong-schedule-date").value || state.promptLab.scheduleDate || defaultBodongScheduleDate();
  const time = $("#bodong-schedule-time").value || state.promptLab.scheduleTime || "02:00";
  const value = new Date(`${date}T${time}:00`);
  const timestamp = value.getTime();
  if (!Number.isFinite(timestamp)) throw new Error("Ngày giờ đặt lịch không hợp lệ");
  if (timestamp < now + 5 * 60 * 1000) throw new Error("Giờ chạy phải sau hiện tại ít nhất 5 phút");
  if (timestamp > now + 7 * 24 * 60 * 60 * 1000) throw new Error("Bodong chỉ cho đặt lịch trong 7 ngày tới");
  state.promptLab.scheduleDate = date;
  state.promptLab.scheduleTime = time;
  return value.toISOString();
}

function estimateBodongCredits(mode, rowCount, options = {}) {
  if (["redesign_full_hd", "cloner_full_hd"].includes(mode)) return rowCount * 2;
  if (mode === "redesign_sll") return rowCount * Math.max(1, Number(options.outputQuantity) || 3);
  return rowCount;
}

async function pollBodongBatch(batchId) {
  const runId = state.activeRunId;
  const runEpoch = state.runEpoch;
  let consecutiveFetchFailures = 0;
  while (state.bodongBatchId === batchId && runContextIsCurrent(runId, runEpoch)) {
    let batch;
    try {
      batch = await getApi(`/v1/bodong/batches/${encodeURIComponent(batchId)}`);
      if (!runContextIsCurrent(runId, runEpoch) || state.bodongBatchId !== batchId) return;
      consecutiveFetchFailures = 0;
    } catch (error) {
      consecutiveFetchFailures += 1;
      const delay = Math.min(5000, 500 * (2 ** Math.min(consecutiveFetchFailures - 1, 3)));
      if (!runContextIsCurrent(runId, runEpoch)) return;
      setBodongJobStatus(`Mất kết nối Idea Radar tạm thời · đang tự nối lại batch (lượt ${consecutiveFetchFailures})…`, true);
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    const current = batch.progress.current;
    const parallelFinishedWithErrors = batch.status === 'FAILED' && batch.concurrency > 1
      && batch.jobs.every(job => ['COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED'].includes(job.status));
    const label = { QUEUED: "Đang chờ extension", RUNNING: batch.concurrency > 1 ? `Đang chạy song song · ${(batch.activeIndices ?? []).length}/${batch.concurrency} luồng` : "Đang chạy tuần tự", PAUSED_MAINTENANCE: "Tạm dừng · Bodong đang bảo trì", VERIFYING_OUTPUT: "Mất kết nối · đang quét output bổ sung", RECOVERING: "Đang tự nối lại batch", COMPLETED: "Đã hoàn tất toàn bộ queue", COMPLETED_WITH_SKIPS: "Đã hoàn tất queue có mẫu bị bỏ qua", FAILED: "Chuỗi job đã dừng vì lỗi", CANCELLED: "Đã dừng chuỗi job" }[batch.status] ?? batch.status;
    const activeJob = batch.jobs.find((job) => ["CLAIMED", "FILLING", "SUBMITTED", "PAUSED_MAINTENANCE"].includes(job.status)) ?? batch.jobs.find((job) => job.index === current);
    setRecoverableBodongJob(activeJob);
    setCancelableBodongRun({ type: "batch", id: batch.batchId, active: !["COMPLETED", "COMPLETED_WITH_SKIPS", "FAILED", "CANCELLED"].includes(batch.status), stalled: batch.stalled });
    state.bodongReviewJobs = newerReviewJobs(state.bodongReviewJobs, batch.jobs);
    renderExecutionQueue();
    renderBodongOutputReview();
    const stalledNotice = batch.stalled ? ` · ⚠ ${batch.stalledReason} · có thể dừng chuỗi để mở khóa dữ liệu` : "";
    const skippedNotice = (batch.progress.skipped ? ` · đã bỏ qua ${batch.progress.skipped}` : "")
      + (batch.progress.failed ? ` · lỗi ${batch.progress.failed}` : "");
    const trackerNotice = activeJob?.tracker?.stage && activeJob.tracker.stage !== "IDLE"
      ? ` · checkpoint ${activeJob.tracker.stage}${activeJob.tracker.page ? ` @ ${activeJob.tracker.page}` : ""}` : "";
    setBodongJobStatus(`${parallelFinishedWithErrors ? 'Đã xử lý hết queue · còn job lỗi cần retry' : label} · hoàn tất ${batch.progress.completed}/${batch.progress.total}${skippedNotice} · đã gửi ${batch.progress.submitted}/${batch.progress.total} · mẫu hiện tại ${current}/${batch.progress.total}${activeJob?.message ? ` · ${activeJob.message}` : ""}${trackerNotice}${stalledNotice}`, batch.status === "FAILED" || batch.stalled);
    if (["COMPLETED", "COMPLETED_WITH_SKIPS", "FAILED", "CANCELLED"].includes(batch.status)) {
      state.bodongBatchId = null;
      setCancelableBodongRun(null);
      toast(label, batch.status === "FAILED");
      await loadBodongBridge();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function pollBodongJob(jobId) {
  const runId = state.activeRunId;
  const runEpoch = state.runEpoch;
  let consecutiveFetchFailures = 0;
  while (state.bodongJobId === jobId && runContextIsCurrent(runId, runEpoch)) {
    let job;
    try {
      job = await getApi(`/v1/bodong/jobs/${encodeURIComponent(jobId)}`);
      if (!runContextIsCurrent(runId, runEpoch) || state.bodongJobId !== jobId) return;
      consecutiveFetchFailures = 0;
    } catch (error) {
      consecutiveFetchFailures += 1;
      const delay = Math.min(5000, 500 * (2 ** Math.min(consecutiveFetchFailures - 1, 3)));
      if (!runContextIsCurrent(runId, runEpoch)) return;
      setBodongJobStatus(`Mất kết nối Idea Radar tạm thời · đang tự nối lại job (lượt ${consecutiveFetchFailures})…`, true);
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    state.bodongReviewJobs = newerReviewJobs(state.bodongReviewJobs, [job]);
    renderExecutionQueue();
    renderBodongOutputReview();
    const label = { QUEUED: "Đang chờ extension", CLAIMED: "Extension đã nhận job", FILLING: "Đang điền form Bodong", SCHEDULED: "Đã đặt lịch trên Bodong", REMOTE_RUNNING: "Bodong đang chạy lịch", PAUSED_MAINTENANCE: "Tạm dừng · Bodong đang bảo trì", READY_FOR_REVIEW: "Đã điền xong — chờ kiểm tra", SUBMITTED: "Đã bấm chạy", COMPLETED: "Hoàn tất", SKIPPED: "Đã bỏ qua vì hết lượt retry", FAILED: "Thất bại", CANCELLED: "Đã dừng job" }[job.status] ?? job.status;
    setRecoverableBodongJob(job);
    setCancelableBodongRun({ type: "job", id: job.jobId, active: !["SCHEDULED", "REMOTE_RUNNING", "READY_FOR_REVIEW", "COMPLETED", "SKIPPED", "FAILED", "CANCELLED"].includes(job.status), stalled: job.stalled });
    const stalledNotice = job.stalled ? ` · ⚠ ${job.stalledReason} · có thể dừng job để mở khóa dữ liệu` : "";
    setBodongJobStatus(`${label} · ${job.progress.completed}/${job.progress.total}${job.message ? ` · ${job.message}` : ""}${stalledNotice}`, job.status === "FAILED" || job.stalled);
    if (["SCHEDULED", "READY_FOR_REVIEW", "COMPLETED", "SKIPPED", "FAILED", "CANCELLED"].includes(job.status)) {
      state.bodongJobId = null;
      setCancelableBodongRun(null);
      toast(label, job.status === "FAILED");
      await loadBodongBridge();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function setBodongJobStatus(message, error = false) {
  const element = $("#bodong-job-status");
  element.hidden = false; element.textContent = message;
  element.style.background = error ? "#fbe4e1" : "#edf5f1"; element.style.color = error ? "#973f39" : "#286650";
}

function setRecoverableBodongJob(job) {
  const recoverable = Boolean(job?.recoverable);
  state.recoverableBodongJobId = recoverable ? job.jobId : null;
  const button = $("#recover-bodong-job");
  button.hidden = !recoverable;
  if (recoverable) button.textContent = job.interruptionRecovery?.status === "EXHAUSTED"
    ? `Đã hết ${job.interruptionRecovery.attempts}/${job.interruptionRecovery.maxAttempts} lượt tự nối · chạy lại thủ công`
    : job.recoveryAction === "RESUME_REMAINING"
    ? "Chốt output đã có · tiếp tục queue"
    : job.recoveryAction === "RESUME_UNSTARTED"
    ? `Tiếp tục từ mẫu ${job.index ?? job.sequence?.index ?? "chưa chạy"}`
    : job.status === "SUBMITTED" ? "Bodong đã dừng? Khôi phục job" : job.status === "FAILED" ? "Chạy lại job lỗi an toàn" : "Khôi phục job bị ngắt";
}

function setCancelableBodongRun(target) {
  state.cancelableBodongTarget = target?.active ? target : null;
  const button = $("#cancel-bodong-run");
  button.hidden = !state.cancelableBodongTarget;
  if (state.cancelableBodongTarget) {
    button.textContent = target.type === "batch"
      ? target.stalled ? "Dừng chuỗi bị kẹt" : "Dừng chuỗi"
      : target.stalled ? "Dừng job bị kẹt" : "Dừng job";
  }
}

async function cancelBodongRun() {
  const target = state.cancelableBodongTarget;
  if (!target) return toast("Không có job Bodong đang chạy để dừng.", true);
  const label = target.type === "batch" ? "toàn bộ chuỗi đang chờ" : "job đang chờ";
  if (!window.confirm(`Dừng ${label} trong Idea Radar? Thao tác này mở khóa Output Review và queue, nhưng không thể thu hồi một request mà server Bodong đã nhận trước đó.`)) return;
  try {
    const result = await api(`/v1/bodong/${target.type === "batch" ? "batches" : "jobs"}/${encodeURIComponent(target.id)}/cancel`, {
      reason: "Người dùng dừng do Bodong/Companion bị gián đoạn",
    });
    if (target.type === "batch") {
      state.bodongBatchId = null;
      state.bodongReviewJobs = result.jobs ?? [];
    } else {
      state.bodongJobId = null;
      state.bodongReviewJobs = [result];
    }
    state.recoverableBodongJobId = null;
    $("#recover-bodong-job").hidden = true;
    setCancelableBodongRun(null);
    renderBodongOutputReview({ force: true });
    setBodongJobStatus("Đã dừng tracking Bodong và mở khóa dữ liệu. Bạn có thể xóa Output Review hoặc queue.", true);
    toast("Đã dừng job bị gián đoạn; dữ liệu đã được mở khóa.");
  } catch (error) { toast(error.message, true); }
}

async function recoverInterruptedBodongJob() {
  const jobId = state.recoverableBodongJobId;
  if (!jobId) return toast("Không có job bị ngắt có thể khôi phục.", true);
  const recoverButton = $("#recover-bodong-job");
  const tracked = state.bodongReviewJobs.find((job) => job.jobId === jobId);
  const resumeRemaining = tracked?.recoveryAction === "RESUME_REMAINING";
  const resumeUnstarted = tracked?.recoveryAction === "RESUME_UNSTARTED";
  const confirmation = resumeRemaining
    ? "Output hiện có đã đạt QA. Chốt mẫu này là hoàn tất và tiếp tục đúng phần queue chưa chạy? Output Review và các mẫu đã xong sẽ được giữ nguyên."
    : resumeUnstarted
    ? "Tiếp tục đúng từ mẫu đầu tiên chưa chạy? Các output và QA đã có sẽ được giữ nguyên; những mẫu trước đó sẽ không bị nạp lại."
    : "Chỉ tiếp tục nếu trang Bodong đã đóng hoặc chắc chắn không còn xử lý. Khôi phục sẽ chạy lại cùng job và có thể tốn thêm credit nếu request cũ thực ra vẫn còn chạy.";
  if (!window.confirm(confirmation)) return;
  recoverButton.disabled = true;
  recoverButton.textContent = "Đang kết nối lại…";
  try {
    await ensureBodongCompanionTab();
    await waitForBodongCompanionReady();
    const job = await recoverBodongJobWithSoftRetry(jobId);
    state.recoverableBodongJobId = null;
    $("#recover-bodong-job").hidden = true;
    if (job.batchId) {
      state.bodongBatchId = job.batchId;
      setBodongJobStatus(resumeRemaining ? "Đã chốt output hợp lệ · đang nối lại phần queue chưa chạy"
        : resumeUnstarted ? "Đã nối lại từ mẫu đầu tiên chưa chạy · giữ nguyên output cũ" : "Đã requeue mẫu lỗi · đang nối lại batch");
      pollBodongBatch(job.batchId);
    } else {
      state.bodongJobId = job.jobId;
      setBodongJobStatus("Đã requeue job bị ngắt · đang chờ Companion nhận lại");
      pollBodongJob(job.jobId);
    }
    toast(resumeRemaining || resumeUnstarted ? "Đã giữ nguyên Output Review và tiếp tục phần queue còn lại." : "Đã khôi phục job. Companion sẽ điền lại cùng seed, không tạo batch mới.");
    return job;
  } catch (error) {
    toast(error.message, true);
  } finally {
    recoverButton.disabled = false;
    if (!recoverButton.hidden) setRecoverableBodongJob(tracked);
  }
}

async function ensureBodongCompanionTab() {
  const result = await requestCompanionAction("OPEN_OR_FOCUS_BODONG", {}, 7000);
  if (!result?.ok) throw new Error(result?.error || "Companion không thể mở hoặc tái sử dụng tab Bodong.");
  return result;
}

async function waitForBodongCompanionReady() {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const bridge = await loadBodongBridge();
    if (bridge?.connected && bridge?.checkpoint?.version === bridge?.requiredVersion && bridge?.checkpoint?.stage === 'API_ERROR') throw new Error(bridge.checkpoint.error || 'Companion không đọc được API domain mới; chưa tạo job');
    if (bridge?.connected && bridge?.checkpoint?.version === bridge?.requiredVersion
      && bridge?.checkpoint?.stage === "AUTH_REQUIRED") {
      throw new Error("Bodong chưa đăng nhập trong profile Chrome này. Hãy đăng nhập Bodong, reload tab Bodong rồi gửi lại; queue vẫn được giữ nguyên.");
    }
    if (state.bodongCompanionReady) return true;
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error("Companion chưa kết nối. Hãy Reload extension mới trong chrome://extensions và kiểm tra mã ghép nối.");
}

function requestCompanionAction(type, payload = {}, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    const requestId = `companion-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      reject(new Error("Companion không phản hồi. Hãy Reload extension trong chrome://extensions."));
    }, timeoutMs);
    function onMessage(event) {
      const message = event.data;
      if (event.source !== window || event.origin !== location.origin || message?.source !== "IDEA_RADAR_COMPANION"
        || message?.requestId !== requestId || message?.type !== `${type}_RESULT`) return;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      resolve(message.result);
    }
    window.addEventListener("message", onMessage);
    window.postMessage({ source: "IDEA_RADAR", type, requestId, ...payload }, location.origin);
  });
}

async function recoverBodongJobWithSoftRetry(jobId) {
  const encodedId = encodeURIComponent(jobId);
  const recoverPath = `/v1/bodong/jobs/${encodedId}/recover`;
  try {
    return await api(recoverPath, {});
  } catch (error) {
    if (!/failed to fetch|networkerror|load failed/i.test(String(error?.message ?? error))) throw error;
  }

  // A dropped response does not prove that the POST failed. Read state first so
  // recovery remains idempotent and never queues the same seed twice.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  let current;
  try {
    current = await getApi(`/v1/bodong/jobs/${encodedId}`);
  } catch (error) {
    if (/failed to fetch|networkerror|load failed/i.test(String(error?.message ?? error))) {
      throw new Error("Không kết nối được Idea Radar server. Hãy chạy ‘1. Start Idea Radar.cmd’, đợi trạng thái online rồi bấm Khôi phục lại; queue và Output Review vẫn được giữ nguyên.");
    }
    throw error;
  }
  if (!current.recoverable || ["QUEUED", "CLAIMED", "FILLING", "SUBMITTED", "COMPLETED"].includes(current.status)) return current;
  return api(recoverPath, {});
}

function renderBodongOutputReview({ force = false } = {}) {
  const panel = $("#bodong-output-review");
  const scope = `${state.activeRunId}:${state.runEpoch}:${state.promptLab.lastBatchId || state.promptLab.lastJobId || ""}`;
  if (state.outputReviewScope !== scope) { state.outputReviewScope = scope; state.outputReviewPage = 0; }
  if (force) { panel.replaceChildren(); panel._reviewHtml = null; }
  {
    const reviewJobs = state.bodongReviewJobs ?? [];
    const outputAttempts = reviewJobs.flatMap((job) => (job.attempts ?? []).map((attempt) => ({ ...attempt, job })));
    const remoteJobs = reviewJobs.filter((job) => job.remoteSchedule?.id);
    const analyticsScopes = [...new Set(reviewJobs.filter(j => j.options?.analyticsPlatform).map(j => j.batchId || j.jobId))];
    const analyticsReports = analyticsScopes.map((id, index) => {
      const jobs = reviewJobs.filter(j => (j.batchId || j.jobId) === id);
      const attempts = jobs.flatMap(j => [...(j.attempts || []), ...(j.analyticsUnassignedOutputs || []),
        ...(j.remoteSchedule?.unmatchedResultUrls || []).filter(url => !(j.analyticsUnassignedOutputs || []).some(a => a.imageUrl === url))
          .map(imageUrl => ({ imageUrl, analyticsStatus: "PENDING" }))]);
      const ready = attempts.filter(a => a.analyticsStatus === "READY").length;
      return `<a class="button" href="/v1/bodong/analytics/${encodeURIComponent(id)}.xlsx" download>Excel Analytics · chuỗi ${index + 1} · ${ready}/${attempts.length} output có metadata</a>`;
    }).join("");
    $("#output-review-count").textContent = outputAttempts.length;
    $("#output-review-placeholder").hidden = outputAttempts.length > 0 || remoteJobs.length > 0;
    const remoteNotices = remoteJobs.map((job) => {
      const remote = job.remoteSchedule;
      const unmatched = remote.unmatchedResultUrls?.length ?? 0;
      const status = job.status === "SCHEDULED" ? `Đã lên lịch ${new Date(remote.scheduledAt).toLocaleString("vi-VN")}`
        : job.status === "REMOTE_RUNNING" ? `Bodong đang chạy ${remote.processedItems ?? 0}/${remote.totalItems ?? job.rows?.length ?? 0}`
          : job.status === "COMPLETED" ? `Đã hoàn tất ${remote.successItems ?? outputAttempts.length}/${remote.totalItems ?? job.rows?.length ?? 0}`
            : job.message || job.status;
      const detail = unmatched
        ? `${unmatched} output chưa có chỉ số vị trí từ Bodong nên được giữ riêng, không gán nhầm cho seed.`
        : "Idea Radar tự đồng bộ output về đúng phiên.";
      return `<div class="scheduled-review-status ${unmatched ? "warning" : ""}"><div><b>${escapeHtml(status)}</b><small>${escapeHtml(detail)}</small></div><a href="https://aidesignmmo.com/tai-nguyen" target="_blank" rel="noreferrer">Mở Lịch Chạy Bodong ↗</a></div>`;
    }).join("");
    if (!outputAttempts.length) {
      if (!remoteJobs.length) { panel.hidden = true; patchReviewPanel(panel, ""); return; }
      panel.hidden = false;
      patchReviewPanel(panel, `<div class="output-review-head"><div><p class="eyebrow">OUTPUT REVIEW</p><h3>Kết quả chuỗi Bodong</h3><small>Chưa có output gắn được với seed; lịch và analytics vẫn được theo dõi, không gán nhầm dữ liệu.</small></div><div class="output-review-actions">${analyticsReports}</div></div>${remoteNotices}`);
      return;
    }
    const validIds = new Set(outputAttempts.map((attempt) => attempt.attemptId));
    for (const attemptId of state.selectedOutputAttemptIds) {
      if (!validIds.has(attemptId)) state.selectedOutputAttemptIds.delete(attemptId);
    }
    const page = reviewPage(outputAttempts, state.outputReviewPage);
    state.outputReviewPage = page.page;
    const cards = page.items.map(({ job, ...attempt }) => {
      const row = job.rows?.find((item) => item.rowId === attempt.rowId) ?? job.rows?.[0] ?? {};
      const selected = state.selectedOutputAttemptIds.has(attempt.attemptId);
      const displayAttempt = outputAttemptNumber(job, row, attempt);
      const retryCount = Math.max(0, displayAttempt - 1);
      const modeLabel = (bodongModes[job.mode]?.[0] ?? job.mode ?? "Bodong") + (job.remoteRequest?.route === 'vip' ? ' · VIP' : job.remoteRequest?.route === 'standard' ? ' · thường / dự phòng' : '');
      const variantLabel = row.variantLabel ? ` · ${row.variantLabel}` : "";
      const receivedAt = attempt.createdAt || attempt.capturedAt || job.updatedAt;
      const receivedLabel = receivedAt ? ` · ${new Date(receivedAt).toLocaleString("vi-VN")}` : "";
      const analyticsLabel = job.options?.analyticsPlatform ? ` · Analytics ${attempt.analyticsStatus === "READY" ? "đã nhận" : attempt.analyticsStatus === "UNAVAILABLE" ? "Bodong chưa trả dữ liệu" : "đang chờ"}` : "";
      const sourceLabel = (attempt.source ? ` · ${attempt.source}` : "") + analyticsLabel;
      return `<article data-output-card="${escapeHtml(attempt.attemptId)}" class="output-attempt-card COMPLETED"><img loading="lazy" decoding="async" width="148" height="168" src="/v1/bodong/attempts/${encodeURIComponent(attempt.attemptId)}/thumbnail" alt="Bodong output"><div><div class="output-attempt-head"><b>ĐÃ NHẬN OUTPUT</b><span>${escapeHtml(modeLabel)}${escapeHtml(variantLabel)} · lượt ${displayAttempt}${retryCount ? ` · retry ${retryCount}` : ""}${escapeHtml(receivedLabel)}${escapeHtml(sourceLabel)} · ${escapeHtml(row.title ?? row.name ?? "")}</span><label class="output-download-select"><input type="checkbox" data-output-download-select="${escapeHtml(attempt.attemptId)}" ${selected ? "checked" : ""}> Chọn tải</label></div><div class="output-attempt-actions"><button type="button" data-download-one-output="${escapeHtml(attempt.attemptId)}">Tải PNG ↓</button><a href="${escapeHtml(attempt.imageUrl)}" target="_blank" rel="noreferrer">Mở ảnh ↗</a></div></div></article>`;
    }).join("");
    panel.hidden = false;
    const selectedCount = state.selectedOutputAttemptIds.size;
    const allSelected = outputAttempts.length > 0 && selectedCount === outputAttempts.length;
    const chosenFolder = state.outputDirectoryName ? `Đã chọn: ${escapeHtml(state.outputDirectoryHandle?.path || state.outputDirectoryName)}` : "Chưa chọn thư mục lưu PNG";
    const recoverableReviewJob = reviewJobs.find((job) => job.recoverable);
    const resumeAction = recoverableReviewJob
      ? `<button class="resume-batch" type="button" data-resume-bodong-job="${escapeHtml(recoverableReviewJob.jobId)}">${recoverableReviewJob.interruptionRecovery?.status === "EXHAUSTED" ? `Đã hết ${recoverableReviewJob.interruptionRecovery.attempts}/${recoverableReviewJob.interruptionRecovery.maxAttempts} lượt tự nối · chạy lại thủ công` : recoverableReviewJob.recoveryAction === "RESUME_REMAINING" ? "Chốt output đã có · tiếp tục queue" : "Khôi phục job bị ngắt"}</button>`
      : "";
    const pagination = `<div class="output-review-pagination"><span>Hiển thị ${page.start + 1}–${page.start + page.items.length}/${outputAttempts.length} · trang ${page.page + 1}/${page.pages}</span><button type="button" data-output-page="${page.page - 1}" ${page.page ? "" : "disabled"}>Trang trước</button><button type="button" data-output-page="${page.page + 1}" ${page.page + 1 < page.pages ? "" : "disabled"}>Trang sau</button></div>`;
    patchReviewPanel(panel, `<div class="output-review-head"><div><p class="eyebrow">OUTPUT REVIEW</p><h3>Kết quả chuỗi Bodong</h3><small>Tổng hợp ${outputAttempts.length} output đã nhận. Chọn tất cả/tải PNG và Excel vẫn áp dụng toàn bộ các trang.</small></div><div class="output-review-actions">${analyticsReports}${resumeAction}<button type="button" data-choose-output-directory>Chọn / đổi thư mục</button><small class="output-directory-status">${chosenFolder}</small><button type="button" data-select-all-outputs>${allSelected ? "Bỏ chọn tất cả" : "Chọn tất cả"}</button><button type="button" data-download-selected-outputs ${selectedCount ? "" : "disabled"}>Tải ${selectedCount} PNG</button><button class="danger" type="button" data-clear-output-review>Xóa lịch sử</button></div></div>${remoteNotices}${pagination}<div class="output-attempt-grid">${cards}</div>`);
    const folderButton = panel.querySelector("[data-choose-output-directory]");
    if (folderButton) {
      folderButton.disabled = Boolean(state.outputDirectoryPicking);
      folderButton.textContent = state.outputDirectoryPicking ? "Đang chọn thư mục…" : "Chọn / đổi thư mục";
    }
    return;
  }
}

async function handleOutputReviewAction(event) {
  const pageButton = event.target.closest("[data-output-page]");
  if (pageButton) { state.outputReviewPage = Number(pageButton.dataset.outputPage); renderBodongOutputReview(); return; }
  const resumeJob = event.target.closest("[data-resume-bodong-job]");
  if (resumeJob) {
    state.recoverableBodongJobId = resumeJob.dataset.resumeBodongJob;
    await recoverInterruptedBodongJob();
    return;
  }
  const chooseDirectory = event.target.closest("[data-choose-output-directory]");
  if (chooseDirectory) {
    try {
      const result = await chooseOutputDirectory();
      toast(result.storageError
        ? `Đã chọn ${result.handle.name} cho lượt này; chưa ghi nhớ được sau refresh. ${result.storageError.message}`
        : `Đã chọn thư mục ${result.handle.name}.`, Boolean(result.storageError));
    } catch (error) { toast(directoryPickerError(error), error?.name !== "AbortError"); }
    return;
  }
  const clearReview = event.target.closest("[data-clear-output-review]");
  if (clearReview) {
    if (!window.confirm("Xóa toàn bộ ảnh output trong lịch sử đang hiển thị? Candidate, prompt và queue sẽ được giữ nguyên.")) return;
    const path = state.promptLab.lastBatchId
      ? `/v1/bodong/batches/${encodeURIComponent(state.promptLab.lastBatchId)}/review`
      : state.promptLab.lastJobId ? `/v1/bodong/jobs/${encodeURIComponent(state.promptLab.lastJobId)}/review` : null;
    if (!path) return toast("Phiên này không có lịch sử Output Review để xóa.", true);
    try {
      await deleteApi(path);
      state.promptLab.lastJobId = null;
      state.promptLab.lastBatchId = null;
      state.bodongReviewJobs = [];
      state.selectedOutputAttemptIds.clear();
      renderBodongOutputReview();
      await saveCurrentRun();
      toast("Đã xóa lịch sử Output Review. Queue và Prompt Lab được giữ nguyên.");
    } catch (error) { toast(error.message, true); }
    return;
  }
  const selectAll = event.target.closest("[data-select-all-outputs]");
  if (selectAll) {
    const attemptIds = state.bodongReviewJobs.flatMap((job) => (job.attempts ?? []).map((attempt) => attempt.attemptId));
    const allSelected = attemptIds.length && attemptIds.every((attemptId) => state.selectedOutputAttemptIds.has(attemptId));
    state.selectedOutputAttemptIds = allSelected ? new Set() : new Set(attemptIds);
    renderBodongOutputReview();
    return;
  }
  const downloadSelected = event.target.closest("[data-download-selected-outputs]");
  if (downloadSelected) {
    const attemptIds = [...state.selectedOutputAttemptIds];
    if (!attemptIds.length) return toast("Hãy chọn ít nhất một output để tải.", true);
    try {
      const result = await downloadOutputAttempts(attemptIds);
      toast(`Đã lưu ${result.started} PNG vào ${result.folder}.`);
    } catch (error) { toast(error.message, true); }
    return;
  }
  const downloadOne = event.target.closest("[data-download-one-output]");
  if (downloadOne) {
    try {
      const result = await downloadOutputAttempts([downloadOne.dataset.downloadOneOutput]);
      toast(`Đã lưu PNG vào ${result.folder}.`);
    } catch (error) { toast(error.message, true); }
    return;
  }
}

function handleOutputDownloadSelection(event) {
  const checkbox = event.target.closest("[data-output-download-select]");
  if (!checkbox) return;
  if (checkbox.checked) state.selectedOutputAttemptIds.add(checkbox.dataset.outputDownloadSelect);
  else state.selectedOutputAttemptIds.delete(checkbox.dataset.outputDownloadSelect);
  renderBodongOutputReview();
}

function selectedOutputAttempts(attemptIds) {
  return state.bodongReviewJobs.flatMap((job) => job.attempts ?? [])
    .filter((attempt) => attemptIds.includes(attempt.attemptId));
}

async function downloadOutputAttempts(attemptIds) {
  if (!state.outputDirectoryHandle) await chooseOutputDirectory();
  // A later folder change must not split a running download across destinations.
  const directory = state.outputDirectoryHandle;
  const folder = directory.name;
  const attempts = selectedOutputAttempts(attemptIds);
  if (attempts.length !== attemptIds.length) throw new Error("Không tìm thấy một hoặc nhiều output đã chọn.");
  let started = 0;
  for (const attempt of attempts) {
    await api("/v1/output-downloads/save", { attemptId: attempt.attemptId, folderId: directory.folderId });
    started += 1;
  }
  return { ok: true, started, folder };
}

function chooseOutputDirectory() {
  return outputFolderChooser.choose();
}

async function restoreOutputDirectoryHandle() {
  await outputFolderChooser.restore();
}

function captureQueryForm() {
  return {
    keyword: $("#keyword").value, marketplace: $("#marketplace").value, sort: $("#sort").value,
    productType: $("#product-type").value, filterProfile: $("#filter-profile").value, pages: $("#pages").value, candidateLimit: $("#candidate-limit").value, include: $("#include").value,
    exclude: $("#exclude").value, audience: $("#audience").value, style: $("#style").value, occasion: $("#occasion").value,
    sourceMode: state.mode, directValue: $("#direct-value").value, directPages: $("#direct-pages").value, directCandidateLimit: $("#direct-candidate-limit").value,
    directFilterProfile: $("#direct-filter-profile").value,
    directProductType: $("#direct-product-type").value,
    collectionMode: $("#merch-collection-mode").value,
  };
}

function applyQueryForm(form = {}) {
  $("#merch-collection-mode").value = form.collectionMode === "related_products" ? "related_products" : "search_results";
  renderMerchCollectionMode();
  $("#filter-profile").value = form.filterProfile ?? "balanced";
  if (!$("#filter-profile").value) $("#filter-profile").value = "balanced";
  $("#product-type").value = form.productType ?? "standard-t-shirt";
  const fields = { keyword: "keyword", marketplace: "marketplace", sort: "sort", productType: "product-type", pages: "pages", candidateLimit: "candidate-limit", include: "include", exclude: "exclude", audience: "audience", style: "style", occasion: "occasion" };
  for (const [key, id] of Object.entries(fields)) {
    if (form[key] !== undefined && form[key] !== null) $(`#${id}`).value = form[key];
  }
  // Old sessions used "relevance" for Amazon's default Featured order.
  if (!$("#sort").value) $("#sort").value = "featured";
  if (!$("#product-type").value) $("#product-type").value = "standard-t-shirt";
  $("#direct-value").value = form.directValue ?? "";
  $("#direct-pages").value = form.directPages ?? "3";
  $("#direct-candidate-limit").value = form.directCandidateLimit ?? "30";
  $("#direct-filter-profile").value = form.directFilterProfile ?? "balanced";
  if (!$("#direct-filter-profile").value) $("#direct-filter-profile").value = "balanced";
  $("#direct-product-type").value = form.directProductType ?? "standard-t-shirt";
  if (!$("#direct-product-type").value) $("#direct-product-type").value = "standard-t-shirt";
  setMode(form.sourceMode ?? "keyword");
  renderCandidateFilterProfileHelp();
}

function scheduleRunSave() {
  if (state.restoringRun || state.showingDemo) return;
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveCurrentRun, 600);
  $("#run-save-status").textContent = "đang lưu…";
}

async function saveCurrentRun() {
  clearTimeout(state.saveTimer);
  if (state.restoringRun || state.showingDemo) return;
  const queryForm = captureQueryForm();
  const refs = $("#refs").value;
  if (!queryForm.keyword.trim() && !queryForm.directValue.trim() && !state.plan && !state.result && !refs.trim()
    && !(state.promptLab.queue ?? []).length && !(state.promptLab.ideaInputs ?? []).length
    && !state.promptLab.numberSeries?.productUrl && !state.promptLab.numberSeries?.imageUrl && !state.promptLab.numberSeries?.uploadedImageUrl) {
    $("#run-save-status").textContent = "";
    return true;
  }
  try {
    // Allocate the id before the request so a reconnect retry overwrites the
    // same run instead of creating a duplicate session.
    state.activeRunId ??= crypto.randomUUID();
    const savingRunId = state.activeRunId, savingEpoch = state.runEpoch;
    const seriesAsin = state.promptLab.numberSeries?.productUrl?.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/i)?.[1]?.toUpperCase();
    const promptLab = {
      ...state.promptLab,
      ownerRunId: state.activeRunId,
      queue: (state.promptLab.queue ?? []).map((row) => ({ ...row, sessionRunId: state.activeRunId })),
    };
    const summary = await api("/v1/runs", {
      runId: state.activeRunId,
      name: queryForm.keyword.trim() || (queryForm.sourceMode === "search_result_url" && queryForm.directValue ? `Search URL · ${searchQueryLabel(queryForm.directValue)}` : "") || (state.promptLab.numberSeries?.productUrl ? `Template series · ${seriesAsin ?? "Amazon"}`
        : state.promptLab.numberSeries?.uploadedFilename ? `Template series · ${state.promptLab.numberSeries.uploadedFilename}`
          : state.promptLab.numberSeries?.imageUrl ? "Template series · Image URL" : "Phiên chưa đặt tên"),
      data: { queryForm: { ...queryForm, browser: $("#merch-browser").value }, merchChromeJobId: state.merchChromeJobId, plan: state.plan, collectedItems: state.collectedItems, result: state.result, refs, selectedIds: [...state.selectedIds], promptLab },
    }, { retryOnDisconnect: true });
    if (!runContextIsCurrent(savingRunId, savingEpoch)) return true;
    state.activeRunId = summary.runId;
    $("#run-save-status").textContent = "đã lưu";
    await refreshRunSelector();
    return true;
  } catch (error) {
    $("#run-save-status").textContent = "lỗi lưu";
    toast(`Không lưu được phiên: ${error.message}`, true);
    return false;
  }
}

async function restoreRuns() {
  try {
    const listing = await refreshRunSelector();
    if (!listing.activeRunId) return;
    const run = await getApi("/v1/runs/active");
    if (run) hydrateRun(run);
  } catch (error) { toast(`Không khôi phục được phiên: ${error.message}`, true); }
}

async function refreshRunSelector() {
  const listing = await getApi("/v1/runs");
  const selector = $("#run-selector");
  selector.innerHTML = `<option value="">Phiên mới</option>${listing.runs.map((run) => `<option value="${run.runId}">${escapeHtml(run.name)} · ${run.candidateCount}</option>`).join("")}`;
  selector.value = state.activeRunId ?? "";
  return listing;
}

function hydrateRun(run) {
  beginRunTransition();
  state.restoringRun = true;
  state.activeRunId = run.runId;
  state.merchChromeJobId = run.data?.merchChromeJobId ?? null;
  $("#merch-browser").value = run.data?.queryForm?.browser === 'edge' ? 'edge' : 'chrome';
  $("#merch-chrome-actions").hidden = !state.merchChromeJobId;
  state.plan = run.data?.plan ?? null;
  state.collectedItems = run.data?.collectedItems ?? [];
  state.result = run.data?.result ?? null;
  state.liveResult = state.result;
  state.selectedIds = new Set(run.data?.selectedIds ?? []);
  state.promptLab = normalizePromptLabState(run.data?.promptLab, run.runId, state.result);
  state.promptInputSelection = new Set((state.promptLab.ideaInputs || []).map(x => x.candidateId));
  restoreNumberSeriesState();
  $("#bodong-mode-select").value = state.promptLab.bodongMode;
  if (["redesign_auto", "redesign_style"].includes(state.promptLab.bodongMode)) {
    $("#candidate-promptless-mode").value = state.promptLab.bodongMode;
  }
  renderBodongModeOptions();
  renderDispatchStrategy();
  syncExecutionMode();
  state.showingDemo = false;
  applyQueryForm(run.data?.queryForm);
  $("#refs").value = run.data?.refs ?? "";
  if (state.plan) renderPlan(state.plan); else resetQueryPlan();
  if (state.result) renderCandidates(state.result); else resetCandidateBoard();
  const collectionAudit = state.result?.run?.collectionAudit;
  if (collectionAudit?.collectionMode === "related_products") {
    const status = $("#collector-status");
    status.hidden = false;
    status.className = "collector-status";
    status.textContent = "Lượt quét gần nhất · " + collectionFunnelText({
      plan: state.plan,
      collection: { ...collectionAudit, filterProfile: state.plan?.connectorProfile?.candidateFilterProfile?.id },
    });
  }
  document.querySelector(".number-series-panel").open = false;
  renderPromptLab();
  $("#demo").textContent = "Xem dữ liệu mẫu";
  $("#run-selector").value = run.runId;
  $("#run-save-status").textContent = "đã lưu";
  state.restoringRun = false;
  void loadLastBodongReview(run.runId, state.runEpoch);
  if (state.merchChromeJobId) void restoreMerchChromeJob(state.merchChromeJobId, run.runId, state.runEpoch);
}

async function loadLastBodongReview(runId = state.activeRunId, runEpoch = state.runEpoch) {
  try {
    if (state.promptLab.lastJobId) {
      const job = await getApi(`/v1/bodong/jobs/${encodeURIComponent(state.promptLab.lastJobId)}`);
      if (!runContextIsCurrent(runId, runEpoch)) return;
      if (job.runId !== runId) {
        state.promptLab.lastJobId = null;
        scheduleRunSave();
        return;
      }
      state.bodongReviewJobs = [job];
      setRecoverableBodongJob(job);
      const needsPolling = !["READY_FOR_REVIEW", "SKIPPED", "FAILED", "CANCELLED"].includes(job.status)
        && job.status !== "COMPLETED";
      if (needsPolling && state.bodongJobId !== job.jobId) {
        state.bodongJobId = job.jobId;
        void pollBodongJob(job.jobId).catch((error) => setBodongJobStatus(error.message, true));
      } else if (job.status === "FAILED" && job.recoverable) {
        setBodongJobStatus(job.recoveryAction === "RESUME_REMAINING"
          ? "Job đã dừng sau khi có output hợp lệ · có thể chốt output và tiếp tục queue"
          : `Job đã dừng · ${job.message || "có thể khôi phục an toàn"}`, true);
      }
    } else if (state.promptLab.lastBatchId) {
      const batch = await getApi(`/v1/bodong/batches/${encodeURIComponent(state.promptLab.lastBatchId)}`);
      if (!runContextIsCurrent(runId, runEpoch)) return;
      if ((batch.jobs ?? []).some((job) => job.runId !== runId)) {
        state.promptLab.lastBatchId = null;
        scheduleRunSave();
        return;
      }
      state.bodongReviewJobs = batch.jobs ?? [];
      const recoverableJob = batch.jobs.find((job) => job.recoverable)
        ?? batch.jobs.find((job) => job.index === batch.progress.current)
        ?? null;
      setRecoverableBodongJob(recoverableJob);
      const needsPolling = !["COMPLETED", "COMPLETED_WITH_SKIPS", "FAILED", "CANCELLED"].includes(batch.status);
      if (needsPolling && state.bodongBatchId !== batch.batchId) {
        state.bodongBatchId = batch.batchId;
        void pollBodongBatch(batch.batchId).catch((error) => setBodongJobStatus(error.message, true));
      } else if (batch.status === "FAILED" && recoverableJob?.recoverable) {
        const action = recoverableJob.interruptionRecovery?.status === "EXHAUSTED"
          ? `Đã tự nối đủ ${recoverableJob.interruptionRecovery.attempts}/${recoverableJob.interruptionRecovery.maxAttempts} lượt nhưng chưa có output · chỉ chạy tiếp khi bạn xác nhận thủ công`
          : recoverableJob.recoveryAction === "RESUME_REMAINING"
          ? "Output mẫu lỗi hiện đã đạt · bấm Chốt output đã có để tiếp tục phần queue chưa chạy"
          : "Có thể khôi phục đúng mẫu bị lỗi rồi tiếp tục phần queue chưa chạy";
        setBodongJobStatus(`Chuỗi job đã dừng · hoàn tất ${batch.progress.completed}/${batch.progress.total} · mẫu lỗi ${batch.progress.current}/${batch.progress.total} · ${action}`, true);
      }
    } else {
      const recovery = runId ? await getApi(`/v1/bodong/runs/${encodeURIComponent(runId)}/recoverable-batch`) : null;
      const batch = recovery?.batch ?? null;
      if (batch) {
        state.promptLab.lastBatchId = batch.batchId;
        state.bodongReviewJobs = batch.jobs ?? [];
        const recoverableJob = batch.jobs.find((job) => job.recoverable) ?? null;
        setRecoverableBodongJob(recoverableJob);
        setBodongJobStatus(`Đã tìm lại batch bị ngắt · hoàn tất ${batch.progress.completed}/${batch.progress.total}${batch.progress.skipped ? ` · đã bỏ qua ${batch.progress.skipped}` : ""} · có thể nối tiếp từ mẫu ${recoverableJob?.index ?? batch.progress.current}/${batch.progress.total}`, true);
        scheduleRunSave();
      } else {
        state.bodongReviewJobs = [];
        setRecoverableBodongJob(null);
      }
    }
  } catch {
    // Keep the last good outputs during a temporary network failure.
  }
  if (runContextIsCurrent(runId, runEpoch)) {
    renderExecutionQueue();
    renderBodongOutputReview();
  }
}

async function refreshBodongReviewSnapshot() {
  if (document.visibilityState === "hidden" || state.restoringRun
    || state.bodongReviewRefreshInFlight || !state.activeRunId) return;
  const batchId = state.promptLab.lastBatchId;
  const jobId = state.promptLab.lastJobId;
  if (!batchId && !jobId) return;
  const runId = state.activeRunId;
  const runEpoch = state.runEpoch;
  state.bodongReviewRefreshInFlight = true;
  try {
    const jobs = batchId
      ? (await getApi(`/v1/bodong/batches/${encodeURIComponent(batchId)}`)).jobs ?? []
      : [await getApi(`/v1/bodong/jobs/${encodeURIComponent(jobId)}`)];
    if (!runContextIsCurrent(runId, runEpoch) || batchId !== state.promptLab.lastBatchId || jobId !== state.promptLab.lastJobId
      || jobs.some((job) => job.runId !== runId)) return;
    const previousCount = state.bodongReviewJobs.reduce((total, job) => total + (job.attempts?.length ?? 0), 0);
    const nextCount = jobs.reduce((total, job) => total + (job.attempts?.length ?? 0), 0);
    state.bodongReviewJobs = newerReviewJobs(state.bodongReviewJobs, jobs);
    renderBodongOutputReview();
    const sync = $("#output-review-sync-status");
    if (sync) sync.textContent = `Đồng bộ ${new Date().toLocaleTimeString("vi-VN")} · ${nextCount} output`;
    if (nextCount > previousCount) toast(`Đã tìm lại ${nextCount - previousCount} output Bodong bị miss và đưa vào Output Review.`);
  } catch {
    const sync = $("#output-review-sync-status");
    if (sync && runContextIsCurrent(runId, runEpoch)) sync.textContent = "Mất kết nối tạm thời · giữ output đã có, đang tự thử lại";
  }
  finally { state.bodongReviewRefreshInFlight = false; }
}

async function switchRun() {
  const runId = $("#run-selector").value;
  if (!runId) return createNewRun();
  try {
    if (!(await saveCurrentRun())) return;
    const run = await api(`/v1/runs/${encodeURIComponent(runId)}/activate`, {}, { retryOnDisconnect: true });
    hydrateRun(run);
  } catch (error) { toast(error.message, true); }
}

async function createNewRun() {
  if (!(await saveCurrentRun())) return;
  clearRunState();
}

function clearRunState() {
  state.promptInputSelection.clear();
  beginRunTransition();
  clearTimeout(state.saveTimer);
  state.restoringRun = true;
  state.activeRunId = null;
  state.merchChromeJobId = null;
  $("#merch-chrome-actions").hidden = true;
  $("#merch-browser").value = 'chrome';
  state.plan = null;
  state.result = null;
  state.liveResult = null;
  state.collectedItems = [];
  state.selectedIds.clear();
  state.selectedOutputAttemptIds.clear();
  state.bodongReviewJobs = [];
  state.recoverableBodongJobId = null;
  $("#recover-bodong-job").hidden = true;
  setCancelableBodongRun(null);
  state.promptLab = { queue: [], numberSeries: defaultTemplateSeriesState(), mode: "single", bodongMode: "redesign", bodongOptions: {}, dispatchStrategy: "auto_bulk", sequenceIntervalSeconds: 30, scheduleDate: defaultBodongScheduleDate(), scheduleTime: "02:00", autoRetryQa: false, autoResumeInterrupted: true, lastJobId: null, lastBatchId: null };
  restoreNumberSeriesState();
  $("#bodong-mode-select").value = "redesign";
  renderBodongModeOptions(); renderDispatchStrategy(); syncExecutionMode();
  state.showingDemo = false;
  applyQueryForm({ keyword: "", marketplace: "amazon-us", sort: "featured", productType: "standard-t-shirt", filterProfile: "balanced", pages: "3", candidateLimit: "30", directCandidateLimit: "30", include: "", exclude: "", audience: "", style: "", occasion: "" });
  $("#refs").value = "";
  resetQueryPlan();
  resetCandidateBoard();
  document.querySelector(".number-series-panel").open = false;
  renderPromptLab();
  renderBodongOutputReview();
  $("#run-selector").value = "";
  $("#run-save-status").textContent = "phiên mới";
  state.restoringRun = false;
  showView("discover");
}

function beginRunTransition() {
  state.runEpoch += 1;
  resetCollectorUi();
  state.bodongJobId = null;
  state.bodongBatchId = null;
  state.bodongReviewJobs = [];
  state.selectedOutputAttemptIds.clear();
  setRecoverableBodongJob(null);
  setCancelableBodongRun(null);
  $("#bodong-job-status").hidden = true;
  renderBodongOutputReview();
}

function runContextIsCurrent(runId, runEpoch) {
  return state.runEpoch === runEpoch && (!runId || state.activeRunId === runId);
}

async function deleteCurrentRun() {
  if (!state.activeRunId) return toast("Phiên hiện tại chưa được lưu.", true);
  if (!window.confirm("Xóa vĩnh viễn phiên thiết kế hiện tại, Template Series, queue, job Bodong và Output Review của riêng phiên này? Thư viện idea Merch/Etsy vẫn được giữ nguyên.")) return;
  try {
    const deleted = await deleteApi(`/v1/runs/${encodeURIComponent(state.activeRunId)}`);
    state.activeRunId = deleted.activeRunId;
    await refreshRunSelector();
    if (deleted.activeRunId) hydrateRun(await getApi(`/v1/runs/${encodeURIComponent(deleted.activeRunId)}`));
    else clearRunState();
    const removed = deleted.removed ?? {};
    toast(`Đã xóa toàn bộ phiên · ${removed.jobsRemoved ?? 0} job Bodong · ${removed.attemptsRemoved ?? 0} output review.`);
  } catch (error) { toast(error.message, true); }
}

function resetQueryPlan() {
  $("#query-plan").className = "query-plan empty-plan";
  $("#query-plan").innerHTML = `<div><p class="eyebrow">QUERY PLAN</p><h2>Chưa tạo query</h2><p>Thiết lập keyword và bộ lọc để tạo các đường tìm refs.</p></div><span class="plan-icon">⌕</span>`;
}

function resetCandidateBoard() {
  renderCandidates(null);
}

async function api(path, body, { retryOnDisconnect = false } = {}) {
  return fetchJson(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, { retryOnDisconnect });
}
async function putApi(path, body) {
  return fetchJson(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function getApi(path) { return fetchJson(path, {}, { retryOnDisconnect: true }); }
async function deleteApi(path) { return fetchJson(path, { method: "DELETE" }, { retryOnDisconnect: true }); }
async function deleteJson(path, body) {
  return fetchJson(path, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, { retryOnDisconnect: true });
}

async function fetchJson(path, options = {}, { retryOnDisconnect = false } = {}) {
  const request = () => fetchWithDeadline(path, { cache: "no-store", ...options }, {
    timeoutMs: localRequestTimeout(path, options),
    read: async response => {
      const contentType = response.headers.get("content-type") ?? "";
      const data = contentType.includes("application/json") ? await response.json() : { error: await response.text() };
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
      return data;
    },
  });
  try {
    return await request();
  } catch (error) {
    if (!isNetworkFetchError(error)) throw error;
    if (!retryOnDisconnect || !(await waitForLocalServer())) throw localServerUnavailableError();
    try { return await request(); }
    catch (retryError) {
      if (isNetworkFetchError(retryError)) throw localServerUnavailableError();
      throw retryError;
    }
  }
}

function isNetworkFetchError(error) {
  return error instanceof TypeError || ["TimeoutError", "AbortError"].includes(error?.name) || /failed to fetch|networkerror|load failed/i.test(String(error?.message ?? error));
}

async function waitForLocalServer(timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 600));
    try {
      const response = await fetchWithDeadline("/health", { cache: "no-store" }, { timeoutMs: 2000 });
      if (response.ok) return true;
    } catch { /* host watchdog may still be restarting Node */ }
  }
  return false;
}

function localServerUnavailableError() {
  return new Error("Idea Radar server đang mất kết nối và chưa tự mở lại. Hãy chạy ‘1. Start Idea Radar.cmd’; dữ liệu phiên, queue và Output Review vẫn được giữ nguyên.");
}

function normalizeCandidateReference(value) {
  return String(value ?? "").trim().replace(/\\([_*])/g, "$1");
}

function searchQueryLabel(value) {
  try {
    const url = new URL(value);
    return (url.searchParams.get("hidden-keywords") || url.searchParams.get("k") || "Amazon").trim().slice(0, 70);
  } catch { return "Amazon"; }
}

function isDirectImageReference(value) {
  try {
    const url = new URL(value);
    return /\.(?:png|jpe?g|webp)(?:$|[?#])/i.test(url.pathname)
      || /(?:^|\.)media-amazon\.com$/i.test(url.hostname) && /\/images\/I\//i.test(url.pathname);
  } catch { return false; }
}

function amazonProductId(value) {
  try { return new URL(value).pathname.match(/\/(?:dp|gp\/(?:product|aw\/d))\/([A-Z0-9]{10})(?:\/|$)/i)?.[1]?.toUpperCase() ?? null; }
  catch { return null; }
}

function safeHost(value) { try { return new URL(value).hostname.replace(/^www\./, ""); } catch { return ""; } }
function originalAmazonImageUrl(value) {
  let url = String(value ?? "").trim().replace(/\\([_*])/g, "$1");
  if (!/(?:amazon\.[^/]+|media-amazon\.com)\/images\/I\//i.test(url)) return url;
  if (/CLa%7C/i.test(url)) {
    url = url.replace(/\.\*CLa/i, "._CLa");
    url = url.replace(/(?:\*)?\._AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, "._AC_SX1000_.$1");
    url = url.replace(/_AC_[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, "_AC_SX1000_.$1");
    url = url.replace(/\*\.(jpe?g|png|webp)(?:\?.*)?$/i, "._AC_SX1000_.$1");
    return url;
  }
  return url.replace(/\._[^.]+_\.(jpe?g|png|webp)(?:\?.*)?$/i, ".$1");
}
function normalizePromptLabState(value, runId = null, result = null) {
  const candidateIds = new Set((result?.candidates ?? []).map((candidate) => candidate.candidateId));
  const ownerMatches = !value?.ownerRunId || value.ownerRunId === runId;
  const queue = ownerMatches && Array.isArray(value?.queue) ? value.queue
    .filter((row) => !row.sessionRunId || row.sessionRunId === runId)
    .filter((row) => !row.directionId || String(row.routeType ?? "").endsWith("_SERIES") || candidateIds.has(row.candidateId))
    .map((row) => ({ ...row, sessionRunId: runId, imageUrl: originalAmazonImageUrl(row.originalImageUrl ?? row.imageUrl) })) : [];
  return {
    ownerRunId: runId,
    queue,
    ideaInputs: ownerMatches && Array.isArray(value?.ideaInputs) ? structuredClone(value.ideaInputs) : [],
    numberSeries: ownerMatches && value?.numberSeries && typeof value.numberSeries === "object"
      ? {
          productUrl: String(value.numberSeries.productUrl ?? ""),
          sourceType: ["AMAZON_PRODUCT", "IMAGE_URL", "UPLOAD"].includes(value.numberSeries.sourceType) ? value.numberSeries.sourceType : "AMAZON_PRODUCT",
          imageUrl: String(value.numberSeries.imageUrl ?? ""),
          uploadedImageUrl: String(value.numberSeries.uploadedImageUrl ?? ""),
          uploadedFilename: String(value.numberSeries.uploadedFilename ?? ""),
          axis: ["NUMBER_ARTWORK", "LINKED_NUMBER_YEAR", "ORDINAL_BIRTHDAY", "DISPLAY_TEXT", "SUBJECT", "TEXT_AND_SUBJECT"].includes(value.numberSeries.axis) ? value.numberSeries.axis : "NUMBER_ARTWORK",
          sourceValue: String(value.numberSeries.sourceValue ?? value.numberSeries.sourceNumber ?? "2"),
          targets: String(value.numberSeries.targets ?? "3-10"),
          secondarySourceValue: String(value.numberSeries.secondarySourceValue ?? ""),
          secondaryLabel: String(value.numberSeries.secondaryLabel ?? "EST."),
          relationConstant: String(value.numberSeries.relationConstant ?? ""),
          keepParts: String(value.numberSeries.keepParts ?? defaultTemplateSeriesState().keepParts),
          keepAnalysis: value.numberSeries.keepAnalysis && typeof value.numberSeries.keepAnalysis === "object" ? value.numberSeries.keepAnalysis : null,
          promptTemplate: String(value.numberSeries.promptTemplate ?? ""),
        }
      : defaultTemplateSeriesState(),
    mode: queue.length > 1 ? "bulk" : "single",
    bodongMode: bodongModes[value?.bodongMode] ? value.bodongMode : "redesign",
    bodongOptions: value?.bodongOptions && typeof value.bodongOptions === "object" ? value.bodongOptions : {},
    dispatchStrategy: ["auto_bulk", "sequential_single", "parallel_single", "scheduled_bulk"].includes(value?.dispatchStrategy) ? value.dispatchStrategy : "auto_bulk",
    sequenceIntervalSeconds: [15, 30, 45, 60].includes(Number(value?.sequenceIntervalSeconds)) ? Number(value.sequenceIntervalSeconds) : 30,
    scheduleDate: /^\d{4}-\d{2}-\d{2}$/.test(String(value?.scheduleDate ?? "")) ? value.scheduleDate : defaultBodongScheduleDate(),
    scheduleTime: /^\d{2}:\d{2}$/.test(String(value?.scheduleTime ?? "")) ? value.scheduleTime : "02:00",
    autoRetryQa: false,
    autoResumeInterrupted: value?.autoResumeInterrupted !== false,
    lastJobId: ownerMatches && typeof value?.lastJobId === "string" ? value.lastJobId : null,
    lastBatchId: ownerMatches && typeof value?.lastBatchId === "string" ? value.lastBatchId : null,
  };
}

function demoImage(color, label) { const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="720"><rect width="100%" height="100%" fill="${color}"/><circle cx="300" cy="270" r="130" fill="none" stroke="#fff" stroke-width="8" opacity=".5"/><text x="300" y="500" fill="#fff" text-anchor="middle" font-family="Arial" font-weight="700" font-size="48">${label}</text></svg>`; return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`; }
function escapeHtml(value) { return String(value ?? "").replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[character])); }
function toast(message, error = false) { const el = $("#toast"); el.textContent = message; el.style.background = error ? "#9e413b" : "#18263d"; el.classList.add("show"); setTimeout(() => el.classList.remove("show"), 3000); }
