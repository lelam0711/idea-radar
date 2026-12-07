(() => {
  // manifest.json is the single source of truth for the Companion version.
  // This avoids a reloaded extension reporting one version while an injected
  // content script reports another hard-coded value.
  const VERSION = chrome.runtime.getManifest().version;
  const domRuntime = globalThis.__ideaRadarBodongDomRuntime;
  // Older Companion builds used one shared boolean guard. When an old and a
  // new unpacked extension were both enabled, the old script could set that
  // flag first and prevent the fixed build from ever starting. Use a
  // version-scoped guard so this build can safely take over; the server
  // refuses job claims that do not carry the matching version header.
  const INSTANCE_KEY = `__ideaRadarBodongCompanion_${VERSION.replace(/\D/g, "_")}`;
  if (globalThis[INSTANCE_KEY]) return;
  globalThis[INSTANCE_KEY] = true;
  const SEQUENCE_RELOAD_KEY = "ideaRadarSequentialReloadAt";
  const PENDING_CLAIM_KEY = "ideaRadarPendingClaim";
  const SEQUENCE_TIMEOUT_MS = 2 * 60 * 1000;
  const PROCESSING_HARD_TIMEOUT_MS = 10 * 60 * 1000;
  const ASSET_RECOVERY_TIMEOUT_MS = 2 * 60 * 1000;
  const ASSET_PAGE_REFRESH_MS = 30 * 1000;
  const PROCESSING_GONE_GRACE_MS = 8 * 1000;
  const HEARTBEAT_INTERVAL_MS = 15 * 1000;
  const ASSET_INVENTORY_SYNC_MS = 10 * 1000;
  const SCHEDULED_JOB_SYNC_MS = 10 * 1000;
  const DIRECT_JOB_SYNC_MS = 4 * 1000;
  const NETWORK_EVENT_SOURCE = "IDEA_RADAR_BODONG_NETWORK_V1";
  let busy = false;
  let navigationInFlight = false;
  let pollInFlight = false;
  let pollTimer;
  let heartbeatTimer;
  let heartbeatInFlight = false;
  let assetInventorySyncInFlight = false;
  let lastAssetInventorySyncAt = 0;
  let maintenanceReportInFlight = false;
  let assetHydrationInFlight = null;
  let lastAssetHydrationAt = 0;
  let scheduledJobSyncInFlight = false;
  let lastScheduledJobSyncAt = 0;
  let directJobSyncInFlight = false;
  let lastDirectJobSyncAt = 0;
  const observedRemoteRequests = [];

  addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== globalThis || event.origin !== location.origin || data?.source !== NETWORK_EVENT_SOURCE) return;
    if (data?.type !== "REQUEST_ACCEPTED" || !/^[0-9a-f-]{36}$/i.test(String(data?.requestId ?? ""))) return;
    observedRemoteRequests.push({
      requestId: data.requestId,
      endpoint: String(data.endpoint ?? "").slice(0, 120),
      observedAt: Number(data.observedAt) || Date.now(),
    });
    while (observedRemoteRequests.length > 20) observedRemoteRequests.shift();
    bindRemoteRequestToMarker().catch(() => {});
  });

  const overlay = document.createElement("div");
  overlay.id = "idea-radar-companion-status";
  Object.assign(overlay.style, {
    position: "fixed", right: "18px", top: "86px", zIndex: "2147483647", maxWidth: "340px",
    padding: "10px 13px", borderRadius: "9px", background: "#18263d", color: "#fff",
    font: "600 12px/1.4 Segoe UI, sans-serif", boxShadow: "0 8px 28px rgba(0,0,0,.22)", display: "none",
  });
  document.documentElement.appendChild(overlay);

  function show(message, error = false) {
    overlay.textContent = `Idea Radar v${VERSION} · ${message}`;
    overlay.style.background = error ? "#9e413b" : "#18263d";
    overlay.style.display = "block";
  }

  async function heartbeat() {
    if (heartbeatInFlight) return;
    heartbeatInFlight = true;
    try { await send({ type: "PING", checkpoint: currentCheckpoint() }); }
    finally { heartbeatInFlight = false; }
  }

  async function poll() {
    if (pollInFlight || busy) return;
    pollInFlight = true;
    try { await pollOnce(); }
    finally { pollInFlight = false; }
  }

  async function pollOnce() {
    if (busy) return;
    // Analytics can arrive after the PNG and after the queue is complete.
    // Read-only synchronization also works from the user's ordinary Bodong tab.
    if (isLoggedIn()) void send({ type: "SYNC_ANALYTICS", auth: readBodongAuth() }).catch(() => {});
    const context = await send({ type: "GET_WORKER_CONTEXT" });
    // Finish a checkpoint already submitted by an older version, but only the
    // dedicated worker may claim fresh work in background mode.
    if (context.ok && !context.allowed && !readMarker()?.jobId && !readPendingClaim()?.jobId) {
      overlay.style.display = "none";
      return;
    }
    // Tracking reconciliation must never block the queue claim loop. A slow
    // Supabase request previously left the Companion heartbeat alive/IDLE
    // while CLAIM_NEXT was never reached.
    if (isLoggedIn()) {
      void syncScheduledJobs().catch(() => {});
      void syncDirectJobs().catch(() => {});
    }
    if (await handleMaintenanceState()) return;
    if (location.pathname === "/assets") {
      await syncVisibleAssetInventory();
      if (await handleSequentialReload()) return;
      if (!isLoggedIn()) { show("Hãy đăng nhập Bodong trong profile Chrome này trước.", true); return; }
      const pending = readPendingClaim();
      if (pending?.jobId) {
        show(`Đã giữ job ${pending.sequence?.index ?? 1}/${pending.sequence?.total ?? 1} · đang quay về Redesign để tiếp tục…`);
        location.assign("/redesign-2d");
        return;
      }
      const response = await send({ type: "CLAIM_NEXT" });
      if (!response.ok) { show(response.error, true); return; }
      if (response.upgradeRequired) {
        show(`Bản ${VERSION} không tương thích · hãy Reload Companion lên bản mới rồi tải lại tab Bodong.`, true);
        return;
      }
      if (response.job) {
        storePendingClaim(response.job);
        show(`Đã nhận lại mẫu ${response.job.sequence?.index ?? 1}/${response.job.sequence?.total ?? 1} từ Tài Nguyên · đang mở Redesign…`);
        location.assign("/redesign-2d");
      }
      return;
    }
    if (await handleSequentialReload()) return;
    if (location.pathname !== "/redesign-2d") return;
    if (!isLoggedIn()) { show("Hãy đăng nhập Bodong trong profile Chrome này trước.", true); return; }
    if (findBulkDialog()) { show("Hãy hoàn tất hoặc đóng modal Bulk Bodong hiện tại trước khi nhận job mới."); return; }
    const pending = takePendingClaim();
    const response = pending ? { ok: true, job: pending } : await send({ type: "CLAIM_NEXT" });
    if (!response.ok) { show(response.error, true); return; }
    if (response.upgradeRequired) {
      show(`Bản ${VERSION} không tương thích · hãy Reload Companion lên bản mới rồi tải lại tab Bodong.`, true);
      return;
    }
    if (!response.job) {
      overlay.style.display = "none";
      return;
    }
    if (response.job.resumeTracking) {
      scheduleResultCapture(response.job, captureResultState());
      const marker = readMarker();
      marker.submittedAt = Date.parse(response.job.activeSubmission?.submittedAt || response.job.updatedAt) || Date.now();
      marker.hardDeadlineAt = marker.submittedAt + PROCESSING_HARD_TIMEOUT_MS;
      marker.remoteRequestId = response.job.remoteRequest?.id || null;
      marker.remoteBindingReported = Boolean(marker.remoteRequestId);
      marker.restoredTracking = true;
      storeMarker(marker);
      show(`Đã nối lại theo dõi mẫu ${marker.index}/${marker.total} · không gửi lại design`);
      return;
    }
    busy = true;
    try { await runJob(response.job); }
    catch (error) {
      const maintenance = maintenanceForJob(response.job);
      if (maintenance) {
        await pauseJobForMaintenance(response.job, maintenance);
        return;
      }
      show(error.message, true);
      const failed = await update(response.job.jobId, "FAILED", `Dừng tại Bodong: ${error.message}`, error.message, 0);
      scheduleAutomaticReconnect(failed);
    } finally { busy = false; }
  }

  async function syncScheduledJobs() {
    if (scheduledJobSyncInFlight || Date.now() - lastScheduledJobSyncAt < SCHEDULED_JOB_SYNC_MS) return;
    let auth;
    try { auth = readBodongAuth(); }
    catch { return; }
    scheduledJobSyncInFlight = true;
    lastScheduledJobSyncAt = Date.now();
    try { await send({ type: "SYNC_SCHEDULED_JOBS", auth }); }
    finally { scheduledJobSyncInFlight = false; }
  }

  async function syncDirectJobs() {
    if (directJobSyncInFlight || Date.now() - lastDirectJobSyncAt < DIRECT_JOB_SYNC_MS) return;
    let auth;
    try { auth = readBodongAuth(); }
    catch { return; }
    directJobSyncInFlight = true;
    lastDirectJobSyncAt = Date.now();
    try {
      await bindRemoteRequestToMarker();
      const response = await send({ type: "SYNC_DIRECT_JOBS", auth });
      if (!response?.ok) return;
      const marker = readMarker();
      if (!marker?.jobId) return;
      let remote = (response.updates ?? []).find((item) => item.jobId === marker.jobId);
      // Another worker may already have synchronized this completion. Query
      // the local durable state rather than leaving this tab on a stale marker.
      if (!remote) {
        const state = await send({ type: "TRACKED_JOB_STATE", jobId: marker.jobId });
        if (state?.ok && state.job) remote = { ...state.job, remoteRequestId: state.job.remoteRequest?.id };
      }
      if (remote?.remoteRequestId) {
        marker.remoteRequestId = remote.remoteRequestId;
        marker.remoteSyncMisses = 0;
      }
      if (remote?.fallbackRequired) {
        marker.remoteTrackingFallback = true;
        marker.stage = "processing";
        marker.deadlineAt = Math.min(Number(marker.deadlineAt || Infinity), Date.now() + 30_000);
        storeMarker(marker);
        show(`Bodong API chưa trả URL output mẫu ${marker.index}/${marker.total} · đang dùng đối soát giao diện dự phòng.`);
        return;
      }
      if (remote?.status === "COMPLETED") {
        sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
        show(`Đã thu output mẫu ${marker.index}/${marker.total} bằng Bodong API và đưa vào Output Review.`);
        if (marker.sequential && marker.index < marker.total) scheduleReturnToRedesign(800);
        return;
      }
      if (["FAILED", "SKIPPED"].includes(remote?.status)) {
        sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
        if (!scheduleAutomaticReconnect(remote) && remote.status === "SKIPPED" && marker.sequential) {
          show(`Đã bỏ qua mẫu ${marker.index}/${marker.total} sau khi Bodong API báo lỗi · tiếp tục mẫu kế tiếp.`);
          scheduleReturnToRedesign(800);
        }
        return;
      }
      if (["QUEUED", "CANCELLED"].includes(remote?.status)) {
        sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
        if (remote.status === "QUEUED") scheduleReturnToRedesign(800);
        return;
      }
      if (remote?.remoteRequestId) storeMarker(marker);
      if ((response.unresolvedJobIds ?? []).includes(marker.jobId) && marker.remoteRequestId) {
        marker.remoteSyncMisses = Number(marker.remoteSyncMisses || 0) + 1;
        if (marker.remoteSyncMisses >= 6) marker.remoteTrackingFallback = true;
        storeMarker(marker);
      }
    } finally { directJobSyncInFlight = false; }
  }

  async function syncVisibleAssetInventory() {
    if (assetInventorySyncInFlight || Date.now() - lastAssetInventorySyncAt < ASSET_INVENTORY_SYNC_MS) return;
    await hydrateVisibleAssetImages();
    const outputs = visibleAssetInventory();
    if (!outputs.length) return;
    assetInventorySyncInFlight = true;
    lastAssetInventorySyncAt = Date.now();
    try {
      const response = await send({ type: "SYNC_ASSET_INVENTORY", outputs });
      if (response?.ok && Number(response.attached) > 0) {
        show(`Đã đối soát thêm ${response.attached} output bị miss vào Idea Radar.`);
      }
    } finally {
      assetInventorySyncInFlight = false;
    }
  }

  async function hydrateVisibleAssetImages({ force = false } = {}) {
    if (location.pathname !== "/assets") return;
    if (assetHydrationInFlight) return assetHydrationInFlight;
    const expected = visibleAssetPageSize();
    const loaded = bodongOutputImages().length;
    if (!force && expected && loaded >= expected) return;
    if (!force && Date.now() - lastAssetHydrationAt < ASSET_INVENTORY_SYNC_MS) return;
    assetHydrationInFlight = (async () => {
      const scrolling = document.scrollingElement || document.documentElement;
      const originalTop = scrolling.scrollTop;
      const step = Math.max(420, Math.floor(window.innerHeight * 0.78));
      let previousHeight = 0;
      let stableRounds = 0;
      for (let top = 0, rounds = 0; rounds < 40; rounds += 1, top += step) {
        scrolling.scrollTo({ top: Math.min(top, scrolling.scrollHeight), behavior: "auto" });
        await delay(120);
        const height = scrolling.scrollHeight;
        if (height === previousHeight && top >= height - window.innerHeight) stableRounds += 1;
        else stableRounds = 0;
        previousHeight = height;
        if (stableRounds >= 2) break;
      }
      scrolling.scrollTo({ top: originalTop, behavior: "auto" });
      await delay(80);
      lastAssetHydrationAt = Date.now();
    })().finally(() => { assetHydrationInFlight = null; });
    return assetHydrationInFlight;
  }

  function visibleAssetPageSize() {
    const text = normalize(document.body?.innerText);
    const selection = text.match(/Chọn Tất Cả\s*\((\d+)\)/i);
    if (selection) return Number(selection[1]) || 0;
    const range = text.match(/Hiển thị\s+(\d+)\s*-\s*(\d+)\s+trong tổng số/i);
    return range ? Math.max(0, Number(range[2]) - Number(range[1]) + 1) : 0;
  }

  function visibleAssetInventory() {
    const byUrl = new Map();
    for (const image of bodongOutputImages()) {
      const alt = normalize(image.getAttribute("alt"));
      if (/^source$/i.test(alt) || /lỗi|error/i.test(alt)) continue;
      const imageUrl = canonicalAssetUrl(image.currentSrc || image.src);
      const timestamp = Number(imageUrl.match(/\/(\d{13})-[^/?]+\.(?:png|jpe?g|webp|avif)/i)?.[1] || 0);
      if (!imageUrl || !timestamp) continue;
      const card = image.closest("article,[class*=card],[class*=group]") ?? image.parentElement?.parentElement;
      const label = normalize(card?.textContent).slice(0, 200);
      byUrl.set(imageUrl, { imageUrl, timestamp, label });
    }
    return [...byUrl.values()];
  }

  async function runJob(job) {
    observedRemoteRequests.length = 0; // Never bind a fast previous job's response to a new seed.
    const profile = job.modeProfile ?? (job.mode === "bulk_hd" ? { group: "Redesign", label: "Bulk Redesign HD", contract: "bulk-prompt" } : { group: "Redesign", label: "Redesign HD", contract: "prompt" });
    const publicModeLabel = currentPublicModeLabel(job.mode, profile.label);
    show(`Đang chọn ${profile.group} → ${publicModeLabel}…`);
    await update(job.jobId, "FILLING", `Đang chọn nhóm ${profile.group} và chế độ ${publicModeLabel}`, null, 0);
    await waitFor(() => {
      const combos = [...document.querySelectorAll('button[role="combobox"]')];
      return combos.length >= 2;
    }, 30_000, "bộ chọn Nhóm và Chế độ Bodong");
    await selectCombobox(0, profile.group);
    await selectCombobox(1, publicModeLabel);
    await delay(350);
    const maintenance = findBodongMaintenance();
    if (maintenance) {
      await pauseJobForMaintenance(job, maintenance);
      return;
    }
    show(`Đã chọn ${profile.group} → ${publicModeLabel} · đang điền ${job.rows.length} dòng…`);
    await update(job.jobId, "FILLING", `Đã chọn ${profile.group} → ${publicModeLabel} · đang điền ${job.rows.length} dòng`, null, 0);
    if (job.options?.dispatchStrategy === "scheduled_bulk") {
      await createScheduledJob(job, publicModeLabel);
      return;
    }
    if (profile.contract !== "bulk-prompt") await selectPlatformAnalytics(job);
    if (profile.contract === "bulk-prompt") await fillBulk(job, profile.label);
    else if (profile.contract === "prompt") await fillPrompt(job, profile.label);
    else if (profile.contract === "bootleg") await fillBootleg(job, profile.label);
    else if (profile.contract === "similarity") await fillSimilarity(job, profile.label);
    else if (profile.contract === "studio") await fillStudio(job, profile.label);
    else if (profile.contract === "quantity") await fillQuantity(job, profile.label);
    else if (profile.contract === "niche") await fillNiche(job, profile.label);
    else if (profile.contract === "dual-images") await fillDualImages(job, profile.label);
    else if (profile.contract === "mockup-2d") await fillMockup2d(job, profile.label);
    else await fillImagesOnly(job, profile.label);
  }

  async function createScheduledJob(job, label) {
    const auth = readBodongAuth();
    show(`Đang tải ${job.rows.length} ảnh nguồn và đặt lịch ${label}…`);
    const response = await send({ type: "CREATE_SCHEDULED_JOB", job, auth });
    if (!response?.ok || !response.remoteSchedule?.id) {
      throw new Error(response?.error || "Bodong không tạo được lịch");
    }
    if (!response.localUpdated) {
      const updated = await update(
        job.jobId,
        "SCHEDULED",
        `Đã đặt lịch Bodong lúc ${new Date(response.remoteSchedule.scheduledAt).toLocaleString("vi-VN")} · credit chỉ trừ khi chạy`,
        null,
        0,
        undefined,
        response.remoteSchedule,
      );
      if (!updated?.ok) throw new Error(`Lịch đã được tạo trên Bodong nhưng Idea Radar chưa lưu được mã lịch: ${updated?.error || response.localUpdateError || "mất kết nối"}`);
    }
    show(`Đã đặt lịch ${job.rows.length} ảnh · Bodong sẽ tự chạy lúc ${new Date(response.remoteSchedule.scheduledAt).toLocaleString("vi-VN")}.`);
  }

  async function fillPrompt(job, label) {
    const row = job.rows[0];
    const urlInput = await ensureUrlMode();
    setControlledValue(urlInput, job.rows.map(rowImage).join("\n"));
    const changeInput = await waitFor(() => document.querySelector('input[placeholder*="Đổi năm"], textarea[placeholder*="Đổi năm"]'));
    setControlledValue(changeInput, cleanInstruction(job.options?.globalInstruction || row.changeInstruction));
    await finishSimple(job, label);
  }

  async function fillBulk(job, label) {
    if (findButton(/^Xóa tất cả$/i)) throw new Error("Form Bodong còn dữ liệu cũ; hãy xóa hoặc hoàn tất batch đó trước");
    const urlInput = await ensureUrlMode();
    setControlledValue(urlInput, job.rows.map(rowImage).join("\n"));
    // The current Bodong UI opens “Cấu hình cho từng ảnh” automatically for
    // two or more URLs. Older builds exposed a separate “Thêm ảnh từ URL”
    // button, so keep that path only as a compatibility fallback.
    let dialog = await waitFor(findBulkDialog, 3_000, "modal cấu hình từng ảnh").catch(() => null);
    const addButton = findButton(/^Thêm ảnh từ URL$/i);
    if (!dialog && addButton) {
      addButton.click();
      dialog = await waitFor(findBulkDialog, 15_000, "modal chỉnh sửa Bulk").catch(() => null);
    }
    if (!dialog) {
      const editButton = await waitFor(() => findButton(/^Chỉnh sửa$/i), 15_000, "nút Chỉnh sửa");
      editButton.click();
      dialog = await waitFor(findBulkDialog, 10_000, "modal chỉnh sửa Bulk");
    }
    await selectBulkPlatformAnalytics(job);
    const inputs = await waitFor(() => {
      const values = bulkChangeInputs();
      return values.length >= job.rows.length ? values : null;
    }, 20_000, `${job.rows.length} ô Thay đổi`);
    for (let index = 0; index < job.rows.length; index += 1) {
      const row = job.rows[index];
      const liveInput = await waitFor(() => {
        return bulkChangeInputs()[index];
      }, 5_000, `ô Thay đổi dòng ${index + 1}`);
      const instruction = cleanInstruction(row.changeInstruction);
      setControlledValue(liveInput, instruction);
      await waitFor(() => {
        const current = bulkChangeInputs()[index];
        return current?.value === instruction;
      }, 5_000, `xác nhận nội dung dòng ${index + 1}`);
      await update(job.jobId, "FILLING", `Đã điền yêu cầu ${index + 1}/${job.rows.length}`, null, index + 1);
    }
    if (job.autoRun) {
      const create = await waitFor(() => findButton(new RegExp(`^Tạo\\s+${job.rows.length}\\s+ảnh$`, "i")), 10_000, "nút Tạo ảnh trong modal");
      const resultBaseline = captureResultState();
      create.click();
      await update(job.jobId, "SUBMITTED", `Đã gửi ${job.rows.length} dòng ${label}`, null, job.rows.length);
      scheduleResultCapture(job, resultBaseline);
      show(`Đã bấm chạy ${job.rows.length} ảnh ${label}.`);
    } else {
      await update(job.jobId, "READY_FOR_REVIEW", `Đã điền ${job.rows.length} dòng; đang chờ bạn kiểm tra modal và bấm tạo ảnh`, null, job.rows.length);
      show(`Đã điền ${job.rows.length} dòng. Kiểm tra modal rồi bấm tạo ảnh.`);
    }
  }

  async function fillImagesOnly(job, label) {
    const urlInput = await ensureUrlMode();
    setControlledValue(urlInput, job.rows.map(rowImage).join("\n"));
    await finishSimple(job, label);
  }

  async function fillBootleg(job, label) {
    if (job.rows.length > 4) throw new Error("Custom Bootleg hỗ trợ tối đa 4 ảnh");
    const urlInput = await ensureUrlMode();
    setControlledValue(urlInput, job.rows.map(rowImage).join("\n"));
    const prompt = cleanInstruction(job.options?.globalInstruction || job.rows[0]?.changeInstruction);
    if (!prompt) throw new Error("Custom Bootleg cần instruction chung");
    const changeInput = await waitFor(() => document.querySelector('input[placeholder*="Đổi năm"], textarea[placeholder*="Đổi năm"]'));
    setControlledValue(changeInput, prompt);
    await finishSimple(job, label);
  }

  async function fillSimilarity(job, label) {
    const slider = await waitFor(() => document.querySelector('input[type="range"], [role="slider"]'));
    await setSliderValue(slider, Number(job.options?.similarity ?? 75));
    await fillImagesOnly(job, label);
  }

  async function setSliderValue(element, requestedValue) {
    const minimum = Number(element.min || element.getAttribute("aria-valuemin") || 0);
    const maximum = Number(element.max || element.getAttribute("aria-valuemax") || 100);
    const target = Math.min(maximum, Math.max(minimum, Number(requestedValue) || minimum));
    if (element instanceof HTMLInputElement) {
      setControlledValue(element, String(target));
      await waitFor(() => Number(element.value) === target, 3_000, `xác nhận slider ${target}%`);
      return;
    }
    if (element.getAttribute("role") !== "slider") throw new Error("Bodong không trả về slider hợp lệ");

    // Redesign Auto currently uses a Radix <span role="slider"> instead of
    // an <input>. Calling HTMLInputElement.value on that span throws
    // "Illegal invocation". Drive the accessible slider through its keyboard
    // contract so React/Radix also receives the state change.
    HTMLElement.prototype.focus.call(element, { preventScroll: true });
    await domRuntime.setSteppedValue(
      () => Number(element.getAttribute("aria-valuenow")),
      (key) => {
        element.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
        element.dispatchEvent(new KeyboardEvent("keyup", { key, code: key, bubbles: true, cancelable: true }));
      },
      target,
    );
    await waitFor(
      () => Number(element.getAttribute("aria-valuenow")) === target,
      3_000,
      `xác nhận slider ${target}%`,
    );
  }

  async function fillStudio(job, label) {
    await selectCombobox(2, job.options?.studioType || "Phong cách");
    await selectCombobox(3, job.options?.studioValue || "Retro Vintage");
    await fillImagesOnly(job, label);
  }

  async function fillQuantity(job, label) {
    await selectCombobox(3, String(job.options?.outputQuantity || 3));
    await fillImagesOnly(job, label);
  }

  async function fillNiche(job, label) {
    const niche = cleanInstruction(job.options?.niche);
    if (!niche) throw new Error("Change Mockup cần tên niche mới");
    const input = await waitFor(() => document.querySelector('input[placeholder*="Mickey Mouse"]'));
    setControlledValue(input, niche);
    await fillImagesOnly(job, label);
  }

  async function fillDualImages(job, label) {
    const inputs = await waitFor(() => {
      const values = [...document.querySelectorAll('textarea[placeholder*="image1.jpg"]')];
      return values.length >= 2 ? values : null;
    });
    const secondary = job.options?.secondaryImageUrls ?? [];
    if (!secondary.length) throw new Error("Add Mockup cần danh sách URL mockup trống");
    setControlledValue(inputs[0], job.rows.map(rowImage).join("\n"));
    setControlledValue(inputs[1], secondary.join("\n"));
    await finishSimple(job, label);
  }

  async function fillMockup2d(job, label) {
    await selectCombobox(2, job.options?.shirtColor || "Đen");
    const person = document.querySelector('input[placeholder*="Ronaldo"]');
    const background = document.querySelector('input[placeholder*="Sân đá bóng"]');
    if (person && job.options?.mockupPerson) setControlledValue(person, job.options.mockupPerson);
    if (background && job.options?.background) setControlledValue(background, job.options.background);
    await fillImagesOnly(job, label);
  }

  async function finishSimple(job, label, allowAutoRun = true) {
    await selectPlatformAnalytics(job);
    if (job.autoRun && allowAutoRun) {
      const generate = await waitFor(() => findButton(/^Tạo ảnh\b/i));
      const resultBaseline = captureResultState();
      generate.click();
      await update(job.jobId, "SUBMITTED", `Đã gửi ${label} sang Bodong`, null, job.rows.length);
      scheduleResultCapture(job, resultBaseline);
      show(job.sequence && job.sequence.index < job.sequence.total
        ? `Đã gửi mẫu ${job.sequence.index}/${job.sequence.total}; đang chờ Bodong tạo xong kết quả.`
        : `Đã bấm chạy ${label}.`);
    } else {
      await update(job.jobId, "READY_FOR_REVIEW", `Đã điền ${label}; đang chờ bạn kiểm tra và bấm tạo ảnh`, null, job.rows.length);
      show(`Đã điền ${label}. Kiểm tra rồi bấm tạo ảnh.`);
    }
  }

  async function selectPlatformAnalytics(job) {
    const selected = job.options?.analyticsPlatform || "none";
    const names = { none: "Không dùng Analytics", amazon: "Amazon", etsy: "Etsy", teepublic: "TeePublic", redbubble: "Redbubble" };
    const controls = [...document.querySelectorAll('button[role="combobox"]')];
    const combo = controls.find(button => {
      let parent = button.parentElement;
      for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
        if (/Platform Analytics/i.test(parent.textContent) && parent.querySelectorAll('button[role="combobox"]').length === 1) return true;
      }
      return false;
    });
    if (!combo) {
      if (selected !== "none") throw new Error("Mode này chưa hiện Platform Analytics; dừng trước khi dùng credit");
      return;
    }
    await selectCombobox(controls.indexOf(combo), names[selected] || names.none);
  }

  async function selectBulkPlatformAnalytics(job) {
    const dialog = findBulkDialog();
    if (!dialog) throw new Error("Không tìm thấy modal Bulk để xác nhận Analytics");
    let controls = bulkPlatformControls();
    if (!controls.length) {
      const toggle = [...dialog.querySelectorAll("button")].find(button => normalize(button.textContent) === "Platform");
      if (!toggle) {
        if (job.options?.analyticsPlatform) throw new Error("Không tìm thấy cấu hình Analytics cho từng ảnh Bulk");
        return;
      }
      toggle.click();
      controls = await waitFor(() => {
        const values = bulkPlatformControls();
        return values.length >= job.rows.length ? values : null;
      }, 5_000, "Platform từng ảnh Bulk");
    }
    const names = { amazon: "Amazon", etsy: "Etsy", teepublic: "TeePublic", redbubble: "Redbubble" };
    const target = names[job.options?.analyticsPlatform] || "Không";
    // Scope by each table row so unrelated mockup/template selectors cannot
    // move the index. The Platform column is revealed before reading controls.
    for (let i = 0; i < job.rows.length; i++) {
      const live = bulkPlatformControls()[i];
      if (!live) throw new Error(`Thiếu Platform dòng ${i + 1}`);
      const all = [...document.querySelectorAll('button[role="combobox"]')];
      await selectCombobox(all.indexOf(live), target);
    }
  }

  function bulkPlatformControls() {
    const rows = [...(findBulkDialog()?.querySelectorAll("tr") ?? [])];
    const header = rows.find(row => [...row.children].some(cell => normalize(cell.textContent) === "Platform"));
    if (!header) return [];
    const index = [...header.children].findIndex(cell => normalize(cell.textContent) === "Platform");
    return rows.filter(row => row !== header).map(row => row.children[index]?.querySelector('button[role="combobox"]')).filter(Boolean);
  }

  async function selectCombobox(index, target) {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const combo = await waitFor(() => [...document.querySelectorAll('button[role="combobox"]')][index], 15_000, `combobox ${index + 1}`);
        if (normalize(combo.textContent) === target) return;
        combo.click();
        const option = await waitFor(
          () => [...document.querySelectorAll('[role="option"]')].find((item) => normalize(item.textContent) === target),
          15_000,
          `lựa chọn ${target}`,
        );
        option.click();
        await waitFor(() => {
          const combos = [...document.querySelectorAll('button[role="combobox"]')];
          return normalize(combos[index]?.textContent) === target;
        }, 15_000, `xác nhận chế độ ${target}`);
        return;
      } catch (error) {
        lastError = error;
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await delay(700 * attempt);
      }
    }
    throw new Error(`Không chọn được ${target} sau 3 lượt: ${lastError?.message ?? "giao diện Bodong chưa sẵn sàng"}`);
  }

  async function ensureUrlMode() {
    const existing = document.querySelector('textarea[placeholder*="image1.jpg"]');
    if (existing) return existing;
    const urlButton = findButton(/^URL Ảnh$/i);
    if (!urlButton) throw new Error("Không tìm thấy lựa chọn URL Ảnh");
    urlButton.click();
    return waitFor(() => document.querySelector('textarea[placeholder*="image1.jpg"]'));
  }

  function findBulkDialog() {
    const dialogs = [...document.querySelectorAll('[role="dialog"]')];
    return dialogs.find((dialog) => /Cấu hình cho từng ảnh|Chỉnh sửa thay đổi cho từng ảnh/i.test(normalize(dialog.textContent)))
      ?? dialogs.find((dialog) => dialog.querySelector('textarea[placeholder*="Nhập yêu cầu thay đổi"], input[placeholder*="Nhập yêu cầu thay đổi"]'))
      ?? null;
  }

  function bulkChangeInputs() {
    const dialog = findBulkDialog();
    if (!dialog) return [];
    return [...dialog.querySelectorAll("textarea, input[type='text']")].filter((input) => {
      const placeholder = normalize(input.getAttribute("placeholder"));
      return /Nhập yêu cầu thay đổi|E\.g\.|Đổi năm|thay đổi/i.test(placeholder)
        || input.tagName === "TEXTAREA";
    });
  }

  function setControlledValue(element, value) {
    if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) {
      throw new Error(`Không thể điền giá trị vào ${element?.tagName || "phần tử không xác định"}`);
    }
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
    if (!setter) throw new Error("Trình duyệt không cung cấp value setter cho ô nhập liệu");
    setter.call(element, value);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function isLoggedIn() {
    // The redesign page can render without an /auth link while still showing
    // "Đăng nhập để tạo ảnh".  The Supabase session is the authoritative
    // signal used by scheduled/direct tracking as well, so use it here too.
    try {
      readBodongAuth();
      return true;
    } catch {
      return false;
    }
  }
  function findButton(pattern) { return [...document.querySelectorAll("button")].find((button) => pattern.test(normalize(button.textContent)) && !button.disabled); }
  function normalize(value) { return String(value ?? "").replace(/\s+/g, " ").trim(); }
  function cleanInstruction(value) { return String(value ?? "").trim().replace(/^thay đổi\s*:\s*/i, ""); }
  function currentPublicModeLabel(mode, fallback) {
    const labels = {
      bulk_cloner: "Cloner",
      bulk_cloner_hd: "Cloner HD",
      bulk_cloner_full_hd: "Cloner Full HD",
      bulk_redesign: "Redesign",
      bulk_hd: "Redesign HD",
      bulk_redesign_full_hd: "Redesign Full HD",
    };
    return labels[mode] || fallback;
  }
  function readBodongAuth() {
    const keys = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key) keys.push(key);
    }
    const authKey = keys.find((key) => /^sb-.*-auth-token$/i.test(key));
    if (!authKey) throw new Error("Không tìm thấy phiên đăng nhập Bodong; hãy đăng nhập lại");
    let stored;
    try { stored = JSON.parse(localStorage.getItem(authKey)); }
    catch { throw new Error("Phiên đăng nhập Bodong không đọc được"); }
    const candidates = [stored, stored?.currentSession, stored?.session, Array.isArray(stored) ? stored[0] : null].filter(Boolean);
    const session = candidates.find((item) => typeof item?.access_token === "string" && item.access_token.length > 20);
    const userId = session?.user?.id || jwtSubject(session?.access_token);
    if (!session?.access_token || !userId) throw new Error("Phiên đăng nhập Bodong đã hết hạn; hãy reload trang Bodong");
    return { accessToken: session.access_token, userId };
  }
  function jwtSubject(token) {
    try {
      const part = String(token ?? "").split(".")[1];
      const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
      return JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")))?.sub || null;
    } catch { return null; }
  }
  function rowImage(row) { return originalAmazonImageUrl(row.retryImageUrl ?? row.originalImageUrl ?? row.imageUrl); }
  function scheduleResultCapture(job, baseline) {
    const submittedAt = Date.now();
    const profile = job.modeProfile ?? {};
    const marker = {
      stage: "processing",
      submittedAt,
      deadlineAt: submittedAt + SEQUENCE_TIMEOUT_MS,
      hardDeadlineAt: submittedAt + PROCESSING_HARD_TIMEOUT_MS,
      jobId: job.jobId,
      index: job.sequence?.index ?? 1,
      total: job.sequence?.total ?? 1,
      intervalSeconds: Number(job.sequence?.concurrency) > 1 ? 0 : Number(job.sequence?.intervalSeconds) || 30,
      sequential: Boolean(job.sequence),
      parallel: Number(job.sequence?.concurrency) > 1,
      mode: job.mode,
      modeLabel: job.modeProfile?.label ?? null,
      targetGroup: profile.group || null,
      targetModeLabel: currentPublicModeLabel(job.mode, profile.label),
      rows: job.rows.map((row) => ({ rowId: row.rowId, candidateId: row.candidateId, directionId: row.directionId })),
      knownOutputUrls: job.knownOutputUrls ?? [],
      baseline,
      sawProcessing: false,
      remoteRequestId: null,
      remoteEndpoint: null,
      remoteTrackingFallback: false,
      remoteSyncMisses: 0,
      trackingPolicy: "REQUEST_ID_THEN_SUPABASE_THEN_DOM",
    };
    storeMarker(marker);
    bindRemoteRequestToMarker().catch(() => {});
  }

  async function bindRemoteRequestToMarker() {
    const marker = readMarker();
    if (!marker?.jobId || (marker.remoteRequestId && marker.remoteBindingReported) || marker.stage !== "processing") return false;
    const minimum = Number(marker.submittedAt || 0) - 10_000;
    const event = marker.remoteRequestId
      ? { requestId: marker.remoteRequestId, endpoint: marker.remoteEndpoint, observedAt: marker.remoteBoundAt || marker.submittedAt }
      : [...observedRemoteRequests].reverse().find((item) => item.observedAt >= minimum);
    if (!event) return false;
    marker.remoteRequestId = event.requestId;
    marker.remoteEndpoint = event.endpoint;
    marker.remoteBoundAt = Date.now();
    marker.remoteTrackingFallback = false;
    marker.remoteSyncMisses = 0;
    storeMarker(marker);
    await update(
      marker.jobId,
      "REMOTE_RUNNING",
      `Đã nhận Bodong job ID ${event.requestId.slice(0, 8)} · chuyển sang tracking API`,
      null,
      0,
      undefined,
      undefined,
      {
        id: event.requestId,
        endpoint: event.endpoint,
        source: "NETWORK_OBSERVER",
        status: "processing",
        createdAt: new Date(event.observedAt).toISOString(),
      },
    );
    if (readMarker()?.jobId === marker.jobId) { marker.remoteBindingReported = true; storeMarker(marker); }
    return true;
  }

  async function pauseJobForMaintenance(job, reason) {
    const profile = job.modeProfile ?? {};
    const targetGroup = job.targetGroup || profile.group || "Redesign";
    const targetModeLabel = job.targetModeLabel || currentPublicModeLabel(job.mode, profile.label || job.modeLabel || "Redesign HD");
    const existing = readMarker();
    const marker = existing?.jobId === job.jobId ? existing : {
      jobId: job.jobId,
      index: job.sequence?.index ?? 1,
      total: job.sequence?.total ?? 1,
      intervalSeconds: Number(job.sequence?.intervalSeconds) || 30,
      sequential: Boolean(job.sequence),
      rows: (job.rows ?? []).map((row) => ({ rowId: row.rowId, candidateId: row.candidateId, directionId: row.directionId })),
      knownOutputUrls: job.knownOutputUrls ?? [],
    };
    marker.mode = job.mode || marker.mode || null;
    marker.modeLabel = profile.label || job.modeLabel || marker.modeLabel || targetModeLabel;
    marker.targetGroup = targetGroup;
    marker.targetModeLabel = targetModeLabel;
    marker.maintenancePreviousStage = marker.stage || "CLAIMED";
    marker.stage = "MAINTENANCE";
    marker.maintenanceDetectedAt ??= Date.now();
    marker.maintenanceReason = reason;
    marker.lastMaintenanceReportAt = Date.now();
    storeMarker(marker);
    const response = await update(job.jobId, "MAINTENANCE", "Bodong đang bảo trì · tạm dừng job mà không tính retry", reason, 0);
    if (!response?.ok) {
      show(`Đã nhận diện Bodong bảo trì nhưng chưa báo được Idea Radar · checkpoint vẫn được giữ`, true);
      return true;
    }
    show(`Bodong đang bảo trì · chuỗi đã tự tạm dừng ở mẫu ${marker.index}/${marker.total}; sẽ tự kiểm tra và chạy lại khi hoạt động`);
    return true;
  }

  async function handleMaintenanceState() {
    const marker = readMarker();
    if (!marker?.jobId) return false;
    if (marker.stage === "MAINTENANCE") {
      if (location.pathname !== "/redesign-2d") {
        show(`Đang quay về Redesign để kiểm tra lại bảo trì đúng chế độ ${marker.targetModeLabel || marker.modeLabel || "đã chọn"}…`);
        location.assign("/redesign-2d");
        return true;
      }
      if (!isLoggedIn()) { show("Hãy đăng nhập Bodong trong profile Chrome này trước.", true); return true; }
      await selectMaintenanceTarget(marker);
    }
    const reason = maintenanceForMarker(marker);
    if (reason) {
      // Do not replace a durable output/failure checkpoint, and never move a
      // job that already completed into maintenance while it is cooling down.
      if (["reporting_output", "reporting_failure", "cooldown"].includes(marker?.stage)) return false;
      if (marker.stage !== "MAINTENANCE") {
        return pauseJobForMaintenance({
          jobId: marker.jobId,
          mode: marker.mode,
          modeLabel: marker.modeLabel,
          targetGroup: marker.targetGroup,
          targetModeLabel: marker.targetModeLabel,
          modeProfile: { group: marker.targetGroup, label: marker.modeLabel || marker.targetModeLabel },
          sequence: { index: marker.index, total: marker.total, intervalSeconds: marker.intervalSeconds },
          rows: marker.rows ?? [],
          knownOutputUrls: marker.knownOutputUrls ?? [],
        }, reason);
      }
      if (!maintenanceReportInFlight && Date.now() - Number(marker.lastMaintenanceReportAt || 0) >= 30_000) {
        maintenanceReportInFlight = true;
        try {
          const response = await update(marker.jobId, "MAINTENANCE", "Bodong vẫn đang bảo trì · tiếp tục tạm dừng", reason, 0);
          if (response?.ok) {
            marker.lastMaintenanceReportAt = Date.now();
            marker.maintenanceReason = reason;
            storeMarker(marker);
          }
        } finally { maintenanceReportInFlight = false; }
      }
      const waitingSeconds = Math.floor((Date.now() - Number(marker.maintenanceDetectedAt || Date.now())) / 1000);
      show(`Bodong đang bảo trì · giữ nguyên mẫu ${marker.index}/${marker.total} và retry (${waitingSeconds}s); tự kiểm tra mỗi vài giây`);
      return true;
    }
    if (marker?.stage !== "MAINTENANCE" || !marker.jobId) return false;
    const response = await update(marker.jobId, "MAINTENANCE_CLEARED", "Bodong đã hết bảo trì · đưa lại đúng mẫu đang dở vào queue", null, 0);
    if (!response?.ok) {
      show("Bodong có vẻ đã hoạt động lại nhưng Idea Radar chưa nhận được tín hiệu · sẽ thử lại tự động", true);
      return true;
    }
    sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
    show(`Bodong đã hoạt động lại · đang tiếp tục từ mẫu ${marker.index}/${marker.total}, không tính lượt retry`);
    scheduleReturnToRedesign(900);
    return true;
  }

  function readMarker() {
    try { return JSON.parse(sessionStorage.getItem(SEQUENCE_RELOAD_KEY) || "null"); }
    catch { return null; }
  }

  function selectedBodongTarget() {
    const combos = [...document.querySelectorAll('button[role="combobox"]')];
    return { group: normalize(combos[0]?.textContent), mode: normalize(combos[1]?.textContent) };
  }

  function targetForJob(job) {
    const profile = job?.modeProfile ?? {};
    return {
      group: normalize(job?.targetGroup || profile.group),
      mode: normalize(job?.targetModeLabel || currentPublicModeLabel(job?.mode, profile.label || job?.modeLabel)),
    };
  }

  function targetForMarker(marker) {
    return {
      group: normalize(marker?.targetGroup || groupForMode(marker?.mode)),
      mode: normalize(marker?.targetModeLabel || currentPublicModeLabel(marker?.mode, marker?.modeLabel)),
    };
  }

  function groupForMode(mode) {
    if (/cloner/i.test(String(mode ?? ""))) return "Clone";
    if (["mockup_2d", "change_mockup", "add_mockup"].includes(String(mode ?? ""))) return "Mockup";
    return "Redesign";
  }

  function selectedTargetMatches(target) {
    const selected = selectedBodongTarget();
    return Boolean(target?.group && target?.mode && selected.group === target.group && selected.mode === target.mode);
  }

  function maintenanceForJob(job) {
    const target = targetForJob(job);
    return selectedTargetMatches(target) ? findBodongMaintenance() : null;
  }

  function maintenanceForMarker(marker) {
    const target = targetForMarker(marker);
    return selectedTargetMatches(target) ? findBodongMaintenance() : null;
  }

  async function selectMaintenanceTarget(marker) {
    const target = targetForMarker(marker);
    if (!target.group || !target.mode || selectedTargetMatches(target)) return;
    await waitFor(() => document.querySelectorAll('button[role="combobox"]').length >= 2, 30_000, "bộ chọn mode Bodong");
    await selectCombobox(0, target.group);
    await selectCombobox(1, target.mode);
    await delay(350);
  }

  function readPendingClaim() {
    try {
      const job = JSON.parse(sessionStorage.getItem(PENDING_CLAIM_KEY) || "null");
      return /^[0-9a-f-]{36}$/i.test(String(job?.jobId ?? "")) ? job : null;
    } catch { return null; }
  }

  function storePendingClaim(job) {
    sessionStorage.setItem(PENDING_CLAIM_KEY, JSON.stringify(job));
  }

  function takePendingClaim() {
    const job = readPendingClaim();
    if (job) sessionStorage.removeItem(PENDING_CLAIM_KEY);
    return job;
  }

  async function handleSequentialReload() {
    const raw = sessionStorage.getItem(SEQUENCE_RELOAD_KEY);
    if (!raw) return false;
    let marker;
    try { marker = JSON.parse(raw); } catch { marker = { reloadAt: Number(raw) }; }
    if (marker.stage === "reporting_output") return reportCompletedJob(marker);
    if (marker.stage === "reporting_failure") return reportFailedJob(marker);
    if (marker.stage === "processing" && marker.remoteRequestId && !marker.remoteTrackingFallback) {
      const current = captureResultState();
      marker.sawProcessing = Boolean(marker.sawProcessing || current.processing);
      if (current.processing) marker.processingMissingSince = null;
      if (resultCompleted(marker, current)) {
        const outputs = capturedOutputs(marker, current);
        return completeCapturedJob(marker, outputs);
      }
      if (marker.sawProcessing && !current.processing && !marker.processingMissingSince) {
        marker.processingMissingSince = Date.now();
      }
      const processingStopped = marker.sawProcessing && !current.processing
        && Date.now() - Number(marker.processingMissingSince || Date.now()) >= PROCESSING_GONE_GRACE_MS;
      const hardTimeout = Date.now() >= Number(marker.hardDeadlineAt || 0);
      if (processingStopped || hardTimeout) {
        marker.remoteTrackingFallback = true;
        // Continue into the normal DOM/assets recovery path.  The API row can
        // remain stuck at "processing" even after Bodong has returned to an
        // idle redesign form, so it is no longer authoritative at this point.
        marker.deadlineAt = Math.min(Number(marker.deadlineAt || Date.now()), Date.now());
        storeMarker(marker);
        show(processingStopped
          ? `Bodong đã trở về form trống ở mẫu ${marker.index}/${marker.total} dù API còn báo processing · đang đối soát output.`
          : `Bodong job ${String(marker.remoteRequestId).slice(0, 8)} vượt quá ${Math.round(PROCESSING_HARD_TIMEOUT_MS / 60_000)} phút · đang đối soát output trước khi retry.`);
      } else {
        storeMarker(marker);
        show(`Đang theo dõi mẫu ${marker.index}/${marker.total} bằng Bodong job ID ${String(marker.remoteRequestId).slice(0, 8)} · không cần reload trang.`);
        return true;
      }
    }
    // Historical error cards on Tài Nguyên do not describe the job currently
    // being recovered. Reading them here caused valid later outputs to be
    // marked as failed.
    const visibleError = location.pathname === "/redesign-2d" ? findVisibleBodongError() : null;
    if (visibleError && marker.jobId) {
      return beginFailureReport(marker, `Bodong báo lỗi ở mẫu ${marker.index}/${marker.total}: ${visibleError}`, visibleError);
    }
    if (marker.stage === "assets") {
      await hydrateVisibleAssetImages();
      const outputs = capturedAssetOutputs(marker);
      if (outputs.length >= Math.max(1, marker.rows?.length ?? 1)) return completeCapturedJob(marker, outputs);
      if (Date.now() >= Number(marker.deadlineAt || 0)) {
        const error = `Không tìm thấy output mới trong Tài Nguyên sau ${Math.round(ASSET_RECOVERY_TIMEOUT_MS / 60_000)} phút kiểm tra bổ sung`;
        return beginFailureReport(marker, `Đã dừng chuỗi ở mẫu ${marker.index}/${marker.total}: ${error}`, error);
      }
      show(`Đang lấy output mẫu ${marker.index}/${marker.total} từ Tài Nguyên…`);
      if (Date.now() - Number(marker.lastAssetReloadAt || 0) >= ASSET_PAGE_REFRESH_MS) {
        marker.lastAssetReloadAt = Date.now();
        storeMarker(marker);
        location.reload();
      }
      return true;
    }
    if (marker.stage === "processing") {
      const current = captureResultState();
      marker.sawProcessing = Boolean(marker.sawProcessing || current.processing);
      if (current.processing) marker.processingMissingSince = null;
      if (resultCompleted(marker, current)) {
        const outputs = capturedOutputs(marker, current);
        return completeCapturedJob(marker, outputs);
      }
      if (marker.sawProcessing && !current.processing && !marker.processingMissingSince) {
        marker.processingMissingSince = Date.now();
      }
      const processingStopped = marker.sawProcessing && !current.processing
        && Date.now() - Number(marker.processingMissingSince || Date.now()) >= PROCESSING_GONE_GRACE_MS;
      if (processingStopped) {
        marker.stage = "assets";
        marker.deadlineAt = Date.now() + ASSET_RECOVERY_TIMEOUT_MS;
        marker.lastAssetReloadAt = 0;
        storeMarker(marker);
        show(`Bodong đã ngừng xử lý mẫu ${marker.index}/${marker.total} · đang quét Tài Nguyên trong ${Math.round(ASSET_RECOVERY_TIMEOUT_MS / 60_000)} phút…`);
        location.assign("/assets");
        return true;
      }
      if (Date.now() >= Number(marker.deadlineAt || 0)) {
        if (current.processing && Date.now() < Number(marker.hardDeadlineAt || 0)) {
          storeMarker(marker);
          const elapsed = Math.max(0, Date.now() - Number(marker.submittedAt || Date.now()));
          show(`Mẫu ${marker.index}/${marker.total} vẫn đang được Bodong xử lý (${Math.floor(elapsed / 1000)}s) · chưa chuyển trang`);
          return true;
        }
        marker.stage = "assets";
        marker.deadlineAt = Date.now() + ASSET_RECOVERY_TIMEOUT_MS;
        marker.lastAssetReloadAt = 0;
        storeMarker(marker);
        show(`Mẫu ${marker.index}/${marker.total} không có output sau 2 phút; đang kiểm tra Tài Nguyên trước khi nối lại…`);
        location.assign("/assets");
        return true;
      }
      storeMarker(marker);
      const elapsed = Math.max(0, Date.now() - Number(marker.submittedAt || Date.now()));
      show(`Mẫu ${marker.index}/${marker.total} đang được Bodong xử lý (${Math.floor(elapsed / 1000)}s)…`);
      return true;
    }
    const remaining = Number(marker.reloadAt) - Date.now();
    if (remaining > 0) {
      show(`Đang nghỉ ${Math.ceil(remaining / 1000)}s trước mẫu kế tiếp…`);
      return true;
    }
    sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
    if (location.pathname === "/redesign-2d") location.reload();
    else location.assign("/redesign-2d");
    return true;
  }
  async function completeCapturedJob(marker, outputs) {
    marker.stage = "reporting_output";
    marker.pendingOutputs = outputs;
    marker.reportAttempts = 0;
    marker.nextReportAt = Date.now();
    storeMarker(marker);
    return reportCompletedJob(marker);
  }
  async function reportCompletedJob(marker) {
    if (Date.now() < Number(marker.nextReportAt || 0)) {
      show(`Đã giữ checkpoint output mẫu ${marker.index}/${marker.total} · chờ kết nối lại Idea Radar…`, true);
      return true;
    }
    const completedRows = Math.max(1, marker.rows?.length ?? 1);
    const outputs = Array.isArray(marker.pendingOutputs) ? marker.pendingOutputs : [];
    const response = await update(marker.jobId, "COMPLETED", `Đã thu ${outputs.length} output Bodong`, null, completedRows, outputs);
    if (!response?.ok) {
      if (!sessionStorage.getItem(SEQUENCE_RELOAD_KEY)) return true;
      marker.reportAttempts = Number(marker.reportAttempts || 0) + 1;
      marker.nextReportAt = Date.now() + Math.min(15_000, 1_000 * (2 ** Math.min(marker.reportAttempts, 4)));
      marker.lastReportError = response?.error || "Idea Radar chưa phản hồi";
      storeMarker(marker);
      show(`Đã tìm thấy output mẫu ${marker.index}/${marker.total} nhưng Idea Radar tạm mất kết nối · checkpoint được giữ và sẽ gửi lại tự động`, true);
      return true;
    }
    if (!marker.sequential) {
      sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
      show(`Đã nhận ${outputs.length} output và đưa vào Output Review.`);
      return true;
    }
    if (marker.index >= marker.total) {
      sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
      show(`Đã hoàn tất toàn bộ ${marker.total}/${marker.total} mẫu.`);
      return true;
    }
    marker.stage = "cooldown";
    marker.reloadAt = Date.now() + marker.intervalSeconds * 1000;
    delete marker.baseline;
    delete marker.pendingOutputs;
    delete marker.nextReportAt;
    storeMarker(marker);
    show(`Mẫu ${marker.index}/${marker.total} đã xong; nghỉ ${marker.intervalSeconds}s trước mẫu kế tiếp…`);
    return true;
  }
  function beginFailureReport(marker, message, error) {
    marker.stage = "reporting_failure";
    marker.failureMessage = message;
    marker.failureError = error;
    marker.reportAttempts = 0;
    marker.nextReportAt = Date.now();
    storeMarker(marker);
    return reportFailedJob(marker);
  }
  async function reportFailedJob(marker) {
    if (Date.now() < Number(marker.nextReportAt || 0)) {
      show(`Đã phát hiện lỗi mẫu ${marker.index}/${marker.total} · chờ kết nối Idea Radar để tự nối batch…`, true);
      return true;
    }
    const failed = await update(marker.jobId, "FAILED", marker.failureMessage, marker.failureError, 0);
    if (!failed?.ok) {
      if (!sessionStorage.getItem(SEQUENCE_RELOAD_KEY)) return true;
      marker.reportAttempts = Number(marker.reportAttempts || 0) + 1;
      marker.nextReportAt = Date.now() + Math.min(15_000, 1_000 * (2 ** Math.min(marker.reportAttempts, 4)));
      marker.lastReportError = failed?.error || "Idea Radar chưa phản hồi";
      storeMarker(marker);
      show(`Đã phát hiện lỗi Bodong nhưng Idea Radar tạm mất kết nối · checkpoint lỗi được giữ và sẽ gửi lại tự động`, true);
      return true;
    }
    sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
    const reconnecting = scheduleAutomaticReconnect(failed);
    if (!reconnecting && failed.status === "SKIPPED" && marker.sequential) {
      show(`Đã bỏ qua mẫu ${marker.index}/${marker.total} sau khi hết retry · đang chuyển sang mẫu kế tiếp`);
      scheduleReturnToRedesign(1200);
      return true;
    }
    show(reconnecting
      ? `Đã ghi nhận lỗi mẫu ${marker.index}/${marker.total} · đang tự nối lại, không làm mất phần queue còn lại`
      : marker.failureMessage, !reconnecting);
    return true;
  }

  function storeMarker(marker) {
    marker.checkpointAt = Date.now();
    sessionStorage.setItem(SEQUENCE_RELOAD_KEY, JSON.stringify(marker));
  }

  function currentCheckpoint() {
    const marker = readMarker();
    if (!marker?.jobId) return {
      page: location.pathname,
      stage: isLoggedIn() ? "IDLE" : "AUTH_REQUIRED",
      version: VERSION,
    };
    return {
      jobId: marker.jobId,
      stage: marker.stage === "MAINTENANCE" ? "MAINTENANCE"
        : marker.remoteRequestId && !marker.remoteTrackingFallback ? "API_TRACKING" : marker.stage || "UNKNOWN",
      page: location.pathname,
      index: marker.index,
      total: marker.total,
      version: VERSION,
    };
  }
  function captureResultState() {
    const heading = [...document.querySelectorAll("h1,h2,h3,h4,div")].find((element) =>
      normalize(element.textContent) === "Kết quả thiết kế AI"
    );
    const card = heading?.parentElement?.parentElement ?? null;
    const descriptor = card
      ? [...card.querySelectorAll("p,div")].map((element) => normalize(element.textContent))
        .find((text) => /^(Đang tạo thiết kế|AI đang xử lý ảnh của bạn|Đang xử lý|Đã tạo \d+ thiết kế|Thiết kế AI của bạn sẽ xuất hiện)/i.test(text)) ?? ""
      : "";
    const imageUrls = card
      ? [...card.querySelectorAll("img")].filter((image) => image.complete && image.naturalWidth > 0).map((image) => image.currentSrc || image.src).filter(Boolean)
      : [];
    return {
      descriptor,
      processing: /^(Đang tạo thiết kế|AI đang xử lý ảnh của bạn|Đang xử lý)/i.test(descriptor),
      completed: /^Đã tạo [1-9]\d* thiết kế/i.test(descriptor),
      imageUrls: [...new Set(imageUrls)],
    };
  }
  function resultCompleted(marker, current) {
    if (!current.completed) return false;
    const baseline = marker.baseline ?? {};
    const oldImages = new Set(baseline.imageUrls ?? []);
    const hasNewImage = (current.imageUrls ?? []).some((url) => !oldImages.has(url));
    return hasNewImage;
  }
  function capturedOutputs(marker, current) {
    const oldImages = new Set(marker.baseline?.imageUrls ?? []);
    const urls = (current.imageUrls ?? []).filter((url) => !oldImages.has(url) && /^https?:\/\//i.test(url));
    const rows = marker.rows?.length ? marker.rows : [{ rowId: null }];
    return urls.map((imageUrl, index) => ({
      imageUrl,
      rowId: rows.length === 1 ? rows[0].rowId : rows[Math.min(index, rows.length - 1)].rowId,
    }));
  }
  function capturedAssetOutputs(marker) {
    if (marker.parallel) return []; // Shared assets cannot identify overlapping variants safely.
    const minimumTimestamp = Number(marker.submittedAt || 0) - 30_000;
    const rows = marker.rows?.length ? marker.rows : [{ rowId: null }];
    const known = new Set((marker.knownOutputUrls ?? []).map(canonicalAssetUrl));
    const urls = bodongOutputImages()
      .filter((image) => !/^source$/i.test(normalize(image.getAttribute("alt"))) && !/lỗi|error/i.test(normalize(image.getAttribute("alt"))))
      .filter((image) => assetLabelMatchesMarker(normalize(image.getAttribute("alt")), marker))
      .map((image) => image.currentSrc || image.src)
      .map((imageUrl) => ({ imageUrl: canonicalAssetUrl(imageUrl), timestamp: assetTimestamp(imageUrl) }))
      .filter((item) => item.imageUrl && !known.has(item.imageUrl) && item.timestamp >= minimumTimestamp)
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, rows.length === 1 ? 20 : rows.length)
      .map((item) => item.imageUrl);
    return urls.map((imageUrl, index) => ({ imageUrl, rowId: rows[Math.min(index, rows.length - 1)].rowId }));
  }
  function canonicalAssetUrl(value) {
    return String(value ?? "")
      .replace("/render/image/public/", "/object/public/")
      .replace(/\?.*$/, "");
  }
  function bodongOutputImages() {
    return [...document.querySelectorAll("img")].filter((image) => isBodongResultUrl(image.currentSrc || image.src));
  }
  function isBodongResultUrl(value) {
    return /\/uploaded-images\/(?:[a-z0-9-]+-)?results\//i.test(String(value ?? ""));
  }
  function assetTimestamp(value) {
    return Number(String(value ?? "").match(/\/(\d{13})-[^/?]+\.(?:png|jpe?g|webp|avif)/i)?.[1] || 0);
  }
  function assetLabelMatchesMarker(label, marker) {
    if (!label || !marker?.modeLabel) return true;
    return normalize(label).toLowerCase().includes(normalize(marker.modeLabel).toLowerCase());
  }
  function findVisibleBodongError() {
    const fatalError = /server.{0,30}(bận|busy)|hệ thống.{0,20}(bận|quá tải)|hình ảnh không khả dụng|image unavailable|không thể (?:xử lý|tạo)(?: được)? ảnh|(?:tạo ảnh|xử lý ảnh|generation|request).{0,30}(?:thất bại|failed|lỗi)|(?:đã|có) (?:xảy ra )?lỗi(?: khi (?:tạo|xử lý) ảnh)?|something went wrong|failed to (?:generate|fetch)|service unavailable|vui lòng thử lại|thử lại sau/i;
    const selectors = [
      '[role="alert"]', '[role="dialog"]', '[aria-live="assertive"]',
      '[data-sonner-toast]', '[data-radix-toast-viewport] [data-state="open"]',
      'main h1', 'main h2', 'main h3', 'main h4', 'main p', 'main span', 'main button',
    ].join(",");
    const messages = [...document.querySelectorAll(selectors)]
      .filter((element) => element.offsetParent !== null && !element.closest("#idea-radar-companion-status"))
      .map((element) => normalize(element.textContent))
      .filter((message) => message && message.length <= 600);
    return messages.find((message) => fatalError.test(message) && !isMaintenanceMessage(message)) ?? null;
  }
  function findBodongMaintenance() {
    const selectors = [
      '[role="alert"]', '[role="dialog"]', '[aria-live="assertive"]',
      '[data-sonner-toast]', '[data-radix-toast-viewport] [data-state="open"]',
      'main h1', 'main h2', 'main h3', 'main h4', 'main p', 'main section',
    ].join(",");
    const messages = [...document.querySelectorAll(selectors)]
      .filter((element) => element.offsetParent !== null && !element.closest("#idea-radar-companion-status"))
      .map((element) => normalize(element.textContent))
      .filter((message) => message && message.length <= 1200);
    if (!messages.length) {
      const body = normalize(document.body?.textContent);
      if (body && body.length <= 1800) messages.push(body);
    }
    return messages.find(isMaintenanceMessage) ?? null;
  }
  function isMaintenanceMessage(message) {
    return /(?:bảo\s*trì|maintenance|scheduled maintenance|under maintenance|hệ thống (?:đang )?nâng cấp|system upgrade|temporarily unavailable).{0,160}(?:hệ thống|system|tính năng|chức năng|dịch vụ|service|tạm|thời gian|hoàn tất|kết thúc|until|unavailable|nâng cấp|bảo\s*trì)?/iu.test(normalize(message));
  }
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
  function waitFor(check, timeout = 10_000, label = "thành phần giao diện Bodong") {
    return domRuntime.waitFor(check, timeout, label);
  }
  function delay(milliseconds) {
    return send({ type: "BODONG_BACKGROUND_DELAY", milliseconds }).then((response) => {
      if (!response?.ok) throw new Error(response?.error || "Mất kết nối clock nền Companion");
    });
  }
  function scheduleReturnToRedesign(milliseconds) {
    if (navigationInFlight) return;
    navigationInFlight = true;
    void delay(milliseconds).then(() => {
      // An old completion must not navigate away from a newer job that was
      // claimed while its background navigation was pending.
      if (busy || readMarker()?.jobId) return;
      location.assign("/redesign-2d");
    }).catch((error) => show(error.message, true)).finally(() => { navigationInFlight = false; });
  }
  function send(message) { return new Promise((resolve) => chrome.runtime.sendMessage(message, (response) => resolve(response ?? { ok: false, error: chrome.runtime.lastError?.message || "Companion không phản hồi" }))); }
  function update(jobId, status, message, error, completed, outputs = undefined, remoteSchedule = undefined, remoteRequest = undefined) {
    return send({ type: "UPDATE_JOB", jobId, payload: { status, message, error, progress: { completed }, outputs, remoteSchedule, remoteRequest } }).then((response) => {
      if (!response?.ok && /batch cũ không còn quyền cập nhật/i.test(response?.error ?? "")) {
        sessionStorage.removeItem(SEQUENCE_RELOAD_KEY);
        show("Đã loại marker của batch cũ · đang chuyển về batch hoạt động", true);
        scheduleReturnToRedesign(1200);
      }
      return response;
    });
  }

  function scheduleAutomaticReconnect(response) {
    const recovery = response?.interruptionRecovery;
    if (recovery?.status !== "SCHEDULED" || !recovery.notBefore) return false;
    const delayMs = Math.max(1000, Date.parse(recovery.notBefore) - Date.now());
    show(`Đã phát hiện gián đoạn · tự nối lại lần ${recovery.nextAttempt}/${recovery.maxAttempts} sau ${Math.ceil(delayMs / 1000)}s`);
    // The server owns notBefore and the extension alarm wakes the next claim.
    // Do not leave a throttled page timer that might fire over a newer job.
    void delay(Math.min(delayMs, 2000)).then(() => poll()).catch((error) => show(error.message, true));
    return true;
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== "IDEA_RADAR_WORKER_TICK") return;
    void heartbeat().catch(() => {});
    void poll().catch((error) => show(error.message, true));
    respond({ ok: true });
  });
  pollTimer = setInterval(() => poll().catch((error) => show(error.message, true)), 2500);
  heartbeatTimer = setInterval(() => heartbeat().catch(() => {}), HEARTBEAT_INTERVAL_MS);
  heartbeat().catch(() => {});
  poll().catch((error) => show(error.message, true));
  addEventListener("beforeunload", () => {
    clearInterval(pollTimer);
    clearInterval(heartbeatTimer);
  }, { once: true });
})();
