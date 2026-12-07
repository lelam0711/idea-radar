// Shared, side-effect-free contract for the migrated Bodong platform.
export const AIDESIGN_ORIGIN = 'https://aidesignmmo.com';
export const AIDESIGN_URL = `${AIDESIGN_ORIGIN}/design-2d-vip`;
export const AIDESIGN_STANDARD_URL = `${AIDESIGN_ORIGIN}/design-2d`;
export const AIDESIGN_PAGES = Object.freeze({ vip: 'design-2d-vip', standard: 'design-2d' });
export const AIDESIGN_PLATFORM = 'aidesign-v1';
export const AIDESIGN_FUNCTIONS = Object.freeze({
  startBatch: '2bd4b2cac1bdfbc645f740600c248ddb19c001b79f5096c185880dc0cc172596',
  modes: '3361beb184ef221a2bf2deb491a9851adce60041e09981eebe3fe82b824aa634',
  create: '28eba8991ad2df782de1475af27bc2bde9c6a8e241c343a266c2e9ab3c869f5f',
  poll: '4565bfe8127fb25cea6ca8eddd1259a6d59f98d0633999cc3f8bd42b11227249',
});

export function aidesignMode(mode, route = 'vip') {
  const ids = route === 'standard'
    ? { cloner: 'clone_design', bulk_cloner: 'clone_design', redesign: 'redesign', bulk_redesign: 'redesign', redesign_auto: 'redesign_auto' }
    : { cloner: 'design_2d_vip_clone_ultra', bulk_cloner: 'design_2d_vip_clone_ultra', redesign: 'design_2d_vip_redesign_ultra', bulk_redesign: 'design_2d_vip_redesign_ultra', redesign_auto: 'design_2d_vip_redesign_auto_ultra', redesign_style: 'design_2d_vip_redesign_style' };
  const id = ids[mode];
  if (!id) throw new Error(`${mode}: ${route === 'standard' ? 'Design 2D thường không có mode dự phòng tương ứng' : 'Design 2D VIP chưa cung cấp mode tương ứng'}; không tự đổi mode/HD/Style.`);
  return id;
}

export function aidesignRoute(mode, vipModes, standardModes = null) {
  const preferred = aidesignMode(mode);
  const vip = vipModes.find(item => item.id === preferred);
  if (vip?.allowed) return { route: 'vip', page: AIDESIGN_PAGES.vip, url: AIDESIGN_URL, mode: preferred, capability: vip };
  if (standardModes === null) return null; // Read fallback only after a definite VIP denial/absence.
  const fallbackMode = aidesignMode(mode, 'standard');
  const fallback = standardModes.find(item => item.id === fallbackMode);
  if (!fallback?.allowed) throw new Error('VIP và mode dự phòng đều không khả dụng; chưa gửi tạo ảnh.');
  return { route: 'standard', page: AIDESIGN_PAGES.standard, url: AIDESIGN_STANDARD_URL, mode: fallbackMode, capability: fallback, fallbackReason: 'Mode VIP không khả dụng trước khi gửi ảnh' };
}

export function validateAidesignJob(job) {
  const mode = aidesignMode(job.mode);
  if (job.options?.dispatchStrategy === 'scheduled_bulk') throw new Error('Domain mới chưa cung cấp luồng đặt lịch đã kiểm chứng. Hãy chọn chạy ngay.');
  if (!job.rows?.length || job.rows.length > 1) throw new Error('Domain mới cần một ảnh mỗi job; dùng chế độ tuần tự hoặc song song cho queue nhiều ảnh.');
  if (job.options?.requiresSimilarity || job.rows.some(row => row.bodongOptions?.similarity != null)) throw new Error('Redesign Auto trên domain mới chưa có mức bám sát %. Không chạy các biến thể % để tránh tạo sai cấu hình.');
  if (['redesign','bulk_redesign'].includes(job.mode) && !String(job.rows[0].changeInstruction || job.options?.globalInstruction || '').trim()) throw new Error('Redesign cần nội dung thay đổi; Redesign Auto không cần prompt.');
  if (job.mode === 'redesign_style') aidesignStyle(job.rows[0].bodongOptions?.studioValue || job.options?.studioValue || 'Retro Vintage');
  return mode;
}

export function functionExport(source, hash) {
  // Bind by the observed function identity, not a minified export name. A site
  // deployment that changes the contract stops safely instead of calling a
  // different (possibly billable) server function.
  const declarations = new RegExp('([\\w$]+)\\s*=\\s*[^;,]{0,180}?handler\\(\\w+\\([`\"\\\']' + hash + '[`\"\\\']\\)\\)', 'g');
  const symbol = [...source.matchAll(declarations)].at(-1)?.[1];
  const exports = source.slice(source.lastIndexOf('export{') + 7).split('};')[0];
  if (!symbol) throw new Error('Site đã đổi hợp đồng API; cần cập nhật Companion trước khi chạy.');
  const found = exports.split(',').map(value => value.trim().split(/\s+as\s+/)).find(pair => pair[0] === symbol);
  if (!found) throw new Error('Không tìm thấy API export đã xác nhận.');
  return found[1] || found[0];
}

export function aidesignValues(mode, row, options = {}) {
  return {
    image_urls: [row.imageUrl], size: { width: 4500, height: 5400 },
    vertical_align: 'top', analytics_platform: options.analyticsPlatform || '',
    ...(['redesign','design_2d_vip_redesign_ultra'].includes(mode) ? { thay_doi: String(row.changeInstruction || options.globalInstruction || '').trim() } : {}),
    ...(mode === 'design_2d_vip_redesign_style' ? { style: aidesignStyle(row.bodongOptions?.studioValue || options.studioValue || 'Retro Vintage') } : {}),
  };
}

export function aidesignStyle(value) {
  const aliases = { 'retro vintage': 'retro_vintage', 'vintage bootleg (90s)': 'vintage_bootleg', 'vintage bootleg': 'vintage_bootleg', 'distressed grunge': 'distressed_grunge', 'retro sunset': 'retro_sunset', 'groovy 70s': 'groovy_70s', 'y2k': 'y2k', 'vaporwave': 'vaporwave', 'cartoon': 'cartoon', 'kawaii / chibi': 'kawaii', 'kawaii': 'kawaii', 'anime / manga': 'anime', 'anime': 'anime', 'comic / halftone': 'comic', 'comic': 'comic', 'thêu (embroidery)': 'embroidery', 'embroidery': 'embroidery', 'new year': 'newyear', "valentine's day": 'valentines', "st. patrick's day": 'stpatricks', 'easter': 'easter', '4th of july': '4thofjuly', 'halloween': 'halloween', 'thanksgiving': 'thanksgiving', 'christmas': 'christmas' };
  const input = String(value).trim().toLowerCase();
  const id = aliases[input] || (Object.values(aliases).includes(input) ? input : null);
  if (!id) throw new Error(`Phong cách VIP chưa được hỗ trợ: ${value}; không tự thay phong cách.`);
  return id;
}

export function aidesignOutputs(response, rowId) {
  const results = response?.result?.results ?? response?.results;
  if (!Array.isArray(results)) return [];
  return results.filter(item => item?.success === true && /^https:\/\//i.test(String(item.image_url || '')))
    .map(item => ({ imageUrl: item.image_url, rowId, source: 'aidesign-job-api', ...(item.asset_id ? { assetId: item.asset_id } : {}) }));
}

export function aidesignTerminalError(response) {
  if (!['error', 'failed', 'cancelled', 'done'].includes(response?.state)) return null;
  if (aidesignOutputs(response, 'probe').length) return null;
  const failedItem = (response?.result?.results || response?.results || []).find(item => item?.success === false);
  return String(response.error || failedItem?.error || (response.state === 'done'
    ? 'Bodong đã kết thúc nhưng không có PNG hợp lệ'
    : 'Bodong báo tạo design thất bại'));
}
