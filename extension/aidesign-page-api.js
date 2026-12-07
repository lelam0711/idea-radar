// Executed only in the MAIN world of an owned aidesignmmo.com worker. The
// site's authenticated client keeps credentials on that origin; no token is
// sent to Idea Radar, persisted by Companion, or copied from the old domain.
export async function aidesignPageCommand(command) {
  let submissionStarted = false;
  try {
    if (location.origin !== 'https://aidesignmmo.com') throw new Error('Sai domain worker');
    const receiptKey = `ideaRadarAidesignReceiptV1:${command.receiptId}`;
    if (command.action === 'recover') {
      if (!/^[0-9a-f-]{36}$/i.test(command.receiptId || '')) throw new Error('Receipt không hợp lệ');
      const receipt = JSON.parse(localStorage.getItem(receiptKey) || 'null');
      return { ok: true, value: receipt?.value || null, submitting: receipt?.submitting === true };
    }
    const script = [...document.querySelectorAll('script[src]')].map(node => node.src)
      .find(url => new URL(url).origin === location.origin && /\/assets\/index-[\w-]+\.js$/.test(new URL(url).pathname));
    if (!script) throw new Error('Chờ site tải xong ứng dụng');
    let cache = globalThis.__ideaRadarAidesignPublicApiV1;
    if (cache?.script !== script) {
      const response = await fetch(script, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error('Không đọc được phiên bản API của site');
      cache = { script, source: await response.text(), module: await import(script) };
      globalThis.__ideaRadarAidesignPublicApiV1 = cache;
    }
    const source = cache.source;
    const resolveFunction = (hash, text) => {
      const exported = text.slice(text.lastIndexOf('export{') + 7).split('};')[0];
      const pattern = new RegExp('([\\w$]+)\\s*=\\s*[^;,]{0,180}?handler\\(\\w+\\([`"\\\']' + hash + '[`"\\\']\\)\\)', 'g');
      const symbol = [...text.matchAll(pattern)].at(-1)?.[1];
      const pair = exported.split(',').map(value => value.trim().split(/\s+as\s+/)).find(parts => parts[0] === symbol);
      if (!pair) throw new Error('Site đã đổi hợp đồng API; dừng an toàn, cần cập nhật Companion');
      return pair[1] || pair[0];
    };
    const call = async (key, data) => {
      let bundle = cache;
      // start-batch is exported by use-tier, not by the root index bundle.
      // Follow only this observed same-origin import and verify the exact hash
      // in that module; never scan arbitrary exports for something callable.
      if (key === 'startBatch' && !source.includes(command.functions[key])) {
        const file = source.match(/from["'`]\.\/(use-tier-[\w-]+\.js)["'`]/)?.[1];
        if (!file) throw new Error('Không tìm thấy module khởi tạo batch của site');
        const url = new URL(file, script).href;
        cache.modules ||= {};
        if (!cache.modules[url]) {
          const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
          if (!response.ok) throw new Error('Không đọc được module khởi tạo batch');
          cache.modules[url] = { source: await response.text(), module: await import(url) };
        }
        bundle = cache.modules[url];
      }
      const method = bundle.module[resolveFunction(command.functions[key], bundle.source)];
      if (typeof method !== 'function') throw new Error('API không còn tương thích');
      const pending = method(data === undefined ? undefined : { data });
      // A read that never resolves must not lock a worker forever. Do not
      // timeout billable creation here: an ambiguous creation must retain its
      // receipt rather than turn into an unsafe fresh submission.
      if (!['modes', 'poll'].includes(key)) return pending;
      let timer;
      try { return await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Bodong phản hồi chậm; giữ job ID và thử đối soát lại, không tạo ảnh mới')), 20000);
      })]); } finally { clearTimeout(timer); }
    };
    const page = command.page || 'design-2d-vip';
    if (!['design-2d-vip','design-2d'].includes(page)) throw new Error('Trang Design không hợp lệ');
    if (command.action === 'describe') return { ok: true, page, modes: await call('modes', { page }) };
    if (command.action === 'poll') return { ok: true, value: await call('poll', { job_id: command.remoteId }) };
    if (command.action === 'assets') {
      // The new design_assets table has no job_id column. Only exact asset IDs
      // returned by the job API are safe to reconcile, especially with 5 workers.
      if (!Array.isArray(command.assetIds) || !command.assetIds.length || command.assetIds.some(id => !/^[0-9a-f-]{36}$/i.test(id))) throw new Error('Thiếu asset ID đã xác nhận');
      const clientFile = source.match(/from["'`]\.\/(client-[\w-]+\.js)["'`]/)?.[1];
      if (!clientFile) throw new Error('Site đã đổi module thư viện');
      const clientModule = await import(new URL(clientFile, script).href);
      const client = Object.values(clientModule).find(value => value?.auth && typeof value.from === 'function');
      if (!client) throw new Error('Không tìm thấy client thư viện');
      const { data, error } = await client.from('design_assets').select('*').in('id', command.assetIds.slice(0, 20));
      if (error) throw error;
      return { ok: true, assets: (data || []).map(row => ({ id: row.id, imageUrl: row.image_url, analytics: row.analytics, platform: row.analytics_platform })) };
    }
    if (command.action === 'create') {
      if (!/^[0-9a-f-]{36}$/i.test(command.receiptId || '')) throw new Error('Thiếu receipt chống gửi trùng');
      const priorReceipt = JSON.parse(localStorage.getItem(receiptKey) || 'null');
      if (priorReceipt?.value) return { ok: true, value: priorReceipt.value };
      if (priorReceipt?.submitting) {
        submissionStarted = true; // A previous invocation may already be billable.
        throw new Error('Lượt gửi đang chờ xác nhận; không gửi trùng');
      }
      // Re-check the live schema immediately before spending credit. Never use
      // stale defaults from the former domain or enable a paid mockup add-on.
      const modes = await call('modes', { page });
      const mode = modes.find(item => item.id === command.mode);
      if (!mode?.allowed) throw new Error('Mode chưa khả dụng hoặc đang bảo trì');
      if (mode.price !== 1) throw new Error(`Giá mode đã đổi (${mode.price}); cần xác nhận lại trước khi chạy`);
      const fields = mode.form_schema || [];
      for (const key of Object.keys(command.values)) if (!fields.some(field => field.key === key)) throw new Error(`Site thiếu tùy chọn ${key}; không tự bỏ cấu hình`);
      for (const field of fields) if (field.required && command.values[field.key] == null) throw new Error(`Thiếu ${field.label || field.key}`);
      // The official UI initializes a permitted batch first. An arbitrary UUID
      // is not a server-side batch and causes the feature-permission check to
      // fail even when listing modes says allowed=true.
      let batchId = priorReceipt?.batchId;
      if (!batchId) {
        const batch = await call('startBatch', { modeId: command.mode, count: 1 });
        if (!/^[0-9a-f-]{36}$/i.test(batch?.batch_id || '')) throw new Error(`Site chưa xác nhận batch ID (${batch?.code || 'không có ID'}); chưa gửi ảnh`);
        batchId = batch.batch_id;
        localStorage.setItem(receiptKey, JSON.stringify({ submitting: false, initialized: true, batchId, localId: command.localId, page, mode: command.mode }));
      }
      localStorage.setItem(receiptKey, JSON.stringify({ submitting: true, batchId, localId: command.localId, page, mode: command.mode }));
      submissionStarted = true;
      const value = await call('create', { modeId: command.mode, values: command.values, batch_id: batchId, batch_index: 0 });
      localStorage.setItem(receiptKey, JSON.stringify({ submitting: false, batchId, localId: command.localId, page, mode: command.mode, value }));
      return { ok: true, value };
    }
    throw new Error('Lệnh API không được hỗ trợ');
  } catch (error) { return { ok: false, error: String(error?.message || error).slice(0, 700), notSubmitted: command.action === 'create' && !submissionStarted }; }
}
