(() => {
  if (globalThis.__ideaRadarAidesign) return;
  globalThis.__ideaRadarAidesign = true;
  const VERSION = chrome.runtime.getManifest().version;
  const storageKey = 'ideaRadarAidesignCheckpointV1';
  let busy = false;
  let lastPoll = 0;
  let lastMetadataSync = 0;
  let stage = 'CONNECTING';
  let lastError = null;
  let showWorkerStatus = false;
  let currentLabel = '';
  function renderWorkerStatus(message = '') {
    if (!showWorkerStatus || typeof document.createElement !== 'function') return;
    let panel = document.getElementById('idea-radar-worker-status');
    if (!panel) {
      panel = document.createElement('aside');
      panel.id = 'idea-radar-worker-status';
      panel.setAttribute('role', 'status');
      panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483646;max-width:370px;padding:14px 16px;border:1px solid #a7d8c8;border-radius:12px;background:#f0fff8;color:#14392e;font:14px/1.5 system-ui;box-shadow:0 4px 24px #0002;white-space:pre-wrap;pointer-events:none';
      (document.body || document.documentElement).appendChild(panel);
    }
    panel.textContent = `Idea Radar Companion v${VERSION} · ${stage}\n${currentLabel}\n${message || lastError || 'Đang kết nối và đối soát job qua API.'}\nTheo dõi PNG trong Output Review. Form gốc bên trên có thể không đổi.`;
  }
  const send = async message => {
    const result = await chrome.runtime.sendMessage(message);
    if (!result?.ok) {
      const failure = new Error(result?.error || 'Companion không phản hồi');
      failure.notSubmitted = result?.notSubmitted === true;
      throw failure;
    }
    return result;
  };
  const heartbeat = jobId => { renderWorkerStatus(); return send({ type: 'PING', checkpoint: { version: VERSION, jobId, stage, page: location.href, error: lastError } }); };
  const update = (job, status, message, extra = {}) => {
    stage = status;
    currentLabel = `${job.mode}${job.sequence ? ` · ${job.sequence.index}/${job.sequence.total}` : ''} · ${job.rows?.[0]?.title || job.jobId}`;
    renderWorkerStatus(message);
    return send({ type: 'UPDATE_JOB', jobId: job.jobId, payload: { status, message, ...extra } });
  };
  const read = async jobId => (await chrome.storage.local.get(`${storageKey}:${jobId}`))[`${storageKey}:${jobId}`] || null;
  const save = async (jobId, value) => {
    // Separate keys avoid read/modify/write races between five worker tabs.
    await chrome.storage.local.set({ [`${storageKey}:${jobId}`]: value });
  };
  const page = (action, extra = {}) => send({ type: 'AIDESIGN_PAGE_API', action, ...extra });
  async function tick() {
    if (busy) return;
    busy = true;
    let job;
    try {
      const context = await send({ type: 'GET_WORKER_CONTEXT' });
      if (!context.allowed) return;
      showWorkerStatus = context.isWorker === true;
      const contract = await import(chrome.runtime.getURL('aidesign-contract.js'));
      lastError = null; stage = 'IDLE'; await heartbeat(null);
      if (Date.now() - lastMetadataSync > 30000) {
        lastMetadataSync = Date.now();
        await send({ type: 'AIDESIGN_SYNC_METADATA' }).catch(() => {});
      }
      ({ job } = await send({ type: 'CLAIM_NEXT' }));
      if (!job) { currentLabel = ''; renderWorkerStatus('Không có job mới. Chỉ các job được gửi từ Idea Radar mới chạy.'); return; }
      if (job.platform !== contract.AIDESIGN_PLATFORM) throw new Error('Job thuộc domain cũ; không tự phát lại trên domain mới');
      stage = 'TRACKING'; await heartbeat(job.jobId);
      let checkpoint = await read(job.jobId);
      const lastFailure = (job.history || []).findLastIndex(entry => entry.status === 'FAILED');
      const lastSubmission = (job.history || []).findLastIndex(entry => entry.status === 'SUBMITTED');
      const confirmedOldFailure = checkpoint?.remoteId && lastFailure > lastSubmission;
      if ((checkpoint?.failed || confirmedOldFailure) && !job.resumeTracking && !job.remoteRequest?.id) {
        checkpoint = null;
        await save(job.jobId, null);
      }
      let remoteId = job.remoteRequest?.id || checkpoint?.remoteId;
      if (!remoteId && checkpoint?.submitting && checkpoint.receiptId) {
        const recovered = await page('recover', { receiptId: checkpoint.receiptId });
        if (recovered.value?.job_id) {
          remoteId = recovered.value.job_id;
          await save(job.jobId, { ...checkpoint, submitting: false, remoteId });
          await update(job, 'REMOTE_RUNNING', 'Đã nối lại tracking từ receipt, không tạo ảnh lần nữa', { remoteRequest: { id: remoteId, route: checkpoint.route, mode: checkpoint.remoteMode, source: 'aidesign-job-api', status: 'running' } });
        } else {
          const recoveredOutputs = contract.aidesignOutputs(recovered.value, job.rows[0].rowId);
          if (recoveredOutputs.length) {
            await save(job.jobId, { ...checkpoint, submitting: false, outputs: recoveredOutputs });
            await update(job, 'COMPLETED', 'Đã khôi phục output từ receipt', { outputs: recoveredOutputs, progress: { completed: 1 } });
            return;
          }
        }
      }
      if (checkpoint?.outputs?.length) {
        stage = 'COMPLETED';
        await update(job, 'COMPLETED', 'Đã đồng bộ lại output đã nhận trước khi mất kết nối', { outputs: checkpoint.outputs, progress: { completed: 1 } });
        return;
      }
      if (remoteId) {
        if (Date.now() - lastPoll < 5000) return;
        lastPoll = Date.now();
        const result = await page('poll', { remoteId });
        const outputs = contract.aidesignOutputs(result.value, job.rows[0].rowId);
        if (outputs.length) {
          stage = 'COMPLETED';
          const assetIds = (result.value?.result?.results || []).map(item => item.asset_id).filter(Boolean);
          await save(job.jobId, { ...checkpoint, remoteId, outputs, assetIds });
          await update(job, 'COMPLETED', `Đã thu ${outputs.length} output từ API domain mới`, { outputs, progress: { completed: 1 }, remoteRequest: { id: remoteId, status: 'done', source: 'aidesign-job-api', lastSyncedAt: new Date().toISOString() } });
        } else if (contract.aidesignTerminalError(result.value)) {
          await save(job.jobId, { ...checkpoint, remoteId, failed: true });
          await update(job, 'FAILED', 'Bodong báo tạo design thất bại', { error: contract.aidesignTerminalError(result.value), remoteRequest: { id: remoteId, status: 'error' } });
        } else {
          await update(job, 'REMOTE_RUNNING', 'Domain mới đang xử lý · tracking đúng job ID, không reload trang', { remoteRequest: { id: remoteId, status: result.value?.state || 'running', source: 'aidesign-job-api', lastSyncedAt: new Date().toISOString() } });
        }
        return;
      }
      // A response lost after submission must never become another charge.
      // The checkpoint is written BEFORE create, and survives reload/restart.
      if (checkpoint?.submitting || job.resumeTracking || ['SUBMITTED','REMOTE_RUNNING'].includes(job.status)) {
        stage = 'SUBMISSION_UNCERTAIN';
        lastError = checkpoint?.lastError || null;
        await update(job, 'SUBMITTED', lastError ? `Chưa gửi lại để tránh trừ credit hai lần · ${lastError}` : 'Chưa xác nhận được phản hồi gửi job · giữ checkpoint, không tự gửi lại để tránh trừ credit hai lần', { error: lastError });
        await heartbeat(job.jobId);
        return;
      }
      contract.validateAidesignJob(job);
      const description = await page('describe', { page: 'design-2d-vip' });
      if (!Array.isArray(description.modes)) throw new Error('Chưa đăng nhập hoặc không đọc được mode VIP');
      let route = contract.aidesignRoute(job.mode, description.modes);
      if (!route) {
        const standard = await page('describe', { page: 'design-2d' });
        if (!Array.isArray(standard.modes)) throw new Error('Không đọc được mode dự phòng; chưa gửi ảnh');
        route = contract.aidesignRoute(job.mode, description.modes, standard.modes);
      }
      if (route.capability.price !== 1) throw new Error(`Giá ${route.capability.name} đã đổi (${route.capability.price}); chưa gửi ảnh, cần xác nhận lại`);
      if (location.pathname.replace(/\/$/, '') !== `/${route.page}`) {
        stage = 'OPENING_DESIGN'; await heartbeat(job.jobId);
        location.assign(route.url);
        return;
      }
      const mode = route.mode;
      const capability = route.capability;
      const values = contract.aidesignValues(mode, job.rows[0], job.options);
      await update(job, 'FILLING', `Chuẩn bị ${capability.name} · ${route.route === 'vip' ? 'Design 2D VIP' : 'Design 2D thường · dự phòng'}${route.fallbackReason ? ` · ${route.fallbackReason}` : ''}`);
      if (!job.autoRun || job.options?.formOnlyProbe) {
        // Only a form-only/manual preview depends on React rendering. Newly
        // opened background tabs can expose the API before their form mounts;
        // automatic jobs must not require activation or a visible DOM form.
        const select = [...document.querySelectorAll('select')].find(node => [...node.options].some(option => option.value === mode));
        if (select) { select.value = mode; select.dispatchEvent(new Event('change', { bubbles: true })); }
        else {
          // VIP uses a custom listbox, not the old native mode select.
          const toggle = document.querySelector('button[aria-haspopup="listbox"]');
          if (!toggle) { stage = 'WAITING_FORM'; await heartbeat(job.jobId); return; }
          if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
          await send({ type: 'BODONG_BACKGROUND_DELAY', milliseconds: 300 });
          const option = [...document.querySelectorAll('[role="option"]')].find(node => node.textContent.includes(capability.name));
          if (!option) { stage = 'WAITING_FORM'; await heartbeat(job.jobId); return; }
          option.click();
        }
        await send({ type: 'BODONG_BACKGROUND_DELAY', milliseconds: 300 });
        for (const [key, value] of Object.entries(values)) {
          if (key === 'size' || key === 'vertical_align') continue;
          const field = document.getElementById(`field-${key}`);
          if (!field) { stage = 'WAITING_FORM'; await heartbeat(job.jobId); return; }
          const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : field.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, Array.isArray(value) ? value.join('\n') : value);
          field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
        }
        stage = 'READY_FOR_REVIEW';
        await update(job, 'READY_FOR_REVIEW', 'Đã điền form domain mới · chưa tạo ảnh, chưa dùng credit');
        return;
      }
      const receiptId = crypto.randomUUID();
      await save(job.jobId, { submitting: true, receiptId, route: route.route, remoteMode: mode, at: new Date().toISOString() });
      await update(job, 'SUBMITTED', 'Đang gửi đúng một ảnh tới API domain mới');
      stage = 'SUBMITTING';
      const created = await page('create', { page: route.page, mode, values, localId: job.jobId, receiptId });
      if (created.value?.job_id) {
        await save(job.jobId, { remoteId: created.value.job_id, receiptId, route: route.route, remoteMode: mode });
        await update(job, 'REMOTE_RUNNING', `Đã nhận job ID · ${route.route === 'vip' ? 'Design 2D VIP' : 'Design 2D thường · dự phòng'}`, { remoteRequest: { id: created.value.job_id, route: route.route, mode, endpoint: 'aidesign-server-function', source: 'aidesign-job-api', status: 'running', createdAt: new Date().toISOString() } });
      } else {
        const outputs = contract.aidesignOutputs(created.value, job.rows[0].rowId);
        if (outputs.length) await update(job, 'COMPLETED', 'Đã nhận output trực tiếp', { outputs, progress: { completed: 1 } });
        else if (created.value?.code === 'LIMIT_EXCEEDED' || created.value?.charged === 0) {
          await save(job.jobId, { failed: true, receiptId });
          await update(job, 'FAILED', 'API đã từ chối job, chưa tạo output', { error: created.value.error || created.value.message || created.value.code || 'Tạo design thất bại' });
        }
        else { stage = 'SUBMISSION_UNCERTAIN'; await heartbeat(job.jobId); }
      }
    } catch (error) {
      lastError = String(error?.message || error).slice(0, 700);
      stage = /đăng nhập|Unauthorized|authenticated/i.test(error.message) ? 'AUTH_REQUIRED' : 'API_ERROR';
      await heartbeat(job?.jobId).catch(() => {});
      // Never turn an unknown submission outcome into an automatic create.
      if (job) {
        const cp = await read(job.jobId);
        if (error.notSubmitted || (!cp?.submitting && !cp?.remoteId && !job.remoteRequest?.id)) {
          await save(job.jobId, { failed: true, lastError });
          await update(job, 'FAILED', `Chưa tạo ảnh · ${lastError}`, { error: lastError }).catch(() => {});
        } else {
          await save(job.jobId, { ...cp, lastError });
          await update(job, cp?.remoteId || job.remoteRequest?.id ? 'REMOTE_RUNNING' : 'SUBMITTED', `Giữ tracking, không gửi lại · ${lastError}`, { error: lastError }).catch(() => {});
        }
      }
    } finally { busy = false; }
  }
  chrome.runtime.onMessage.addListener(message => { if (message?.type === 'IDEA_RADAR_WORKER_TICK') void tick(); });
  setInterval(() => void tick(), 10000);
  void tick();
})();
