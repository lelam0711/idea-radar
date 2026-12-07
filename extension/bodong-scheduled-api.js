export const BODONG_SUPABASE_URL = "https://cuakvmboxspbessxzwff.supabase.co";
export const BODONG_SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImN1YWt2bWJveHNwYmVzc3h6d2ZmIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjgwNjcyMTEsImV4cCI6MjA4MzY0MzIxMX0.Zg6MSN-Dcz-1q-0iMbQPU5lxmg91fwUgqln48HjwxJc";

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const REMOTE_MODE = Object.freeze({
  cloner: "cloner",
  bulk_cloner: "cloner",
  cloner_hd: "cloner_hd",
  bulk_cloner_hd: "cloner_hd",
  redesign: "redesign",
  bulk_redesign: "bulk_redesign",
  single_hd: "redesign_hd",
  bulk_hd: "bulk_redesign_hd",
});

export function scheduledModeFor(localMode, rowCount) {
  const mode = REMOTE_MODE[localMode];
  if (!mode) {
    throw new Error("Mode này chưa được Bodong xác nhận hỗ trợ đặt lịch; hãy dùng chạy trực tiếp");
  }
  const count = Math.max(1, Number(rowCount) || 1);
  if (mode === "redesign" && count > 1) return "bulk_redesign";
  if (mode === "redesign_hd" && count > 1) return "bulk_redesign_hd";
  if (mode === "bulk_redesign" && count === 1) return "redesign";
  if (mode === "bulk_redesign_hd" && count === 1) return "redesign_hd";
  return mode;
}

export function scheduledParamsFor(job) {
  const rows = Array.isArray(job?.rows) ? job.rows : [];
  if (!rows.length) throw new Error("Scheduled job không có ảnh đầu vào");
  const mode = scheduledModeFor(job.mode, rows.length);
  const platform = job.options?.analyticsPlatform;
  const analytics = ["amazon", "etsy", "teepublic", "redbubble"].includes(platform) ? { analytics_platform: platform } : {};
  if (mode === "cloner" || mode === "cloner_hd") {
    return { size: "4500x5400", padding_percent: 3, ...analytics };
  }
  const prompts = rows.map((row, index) => {
    const value = cleanInstruction(job.options?.globalInstruction || row?.changeInstruction);
    if (!value) throw new Error(`Thiếu yêu cầu thay đổi cho ảnh ${index + 1}`);
    return value;
  });
  if (rows.length === 1) {
    return { aspect_ratio: "2:3", redesign_prompt: prompts[0], ...analytics };
  }
  return {
    aspect_ratio: "2:3",
    ...analytics,
    per_item_params: prompts.map((thay_doi) => ({ thay_doi, ...analytics })),
  };
}

export function validateScheduledAt(value, now = Date.now()) {
  const timestamp = Date.parse(String(value ?? ""));
  if (!Number.isFinite(timestamp)) throw new Error("Ngày giờ đặt lịch không hợp lệ");
  if (timestamp < now + FIVE_MINUTES_MS) throw new Error("Giờ chạy phải sau hiện tại ít nhất 5 phút");
  if (timestamp > now + SEVEN_DAYS_MS) throw new Error("Bodong chỉ cho đặt lịch trong 7 ngày tới");
  return new Date(timestamp).toISOString();
}

export function readBodongSession(storage) {
  const keys = [];
  for (let index = 0; index < (storage?.length ?? 0); index += 1) {
    const key = storage.key(index);
    if (key) keys.push(key);
  }
  const authKey = keys.find((key) => /^sb-.*-auth-token$/i.test(key));
  if (!authKey) throw new Error("Không tìm thấy phiên đăng nhập Bodong; hãy đăng nhập lại");
  let stored;
  try { stored = JSON.parse(storage.getItem(authKey)); }
  catch { throw new Error("Phiên đăng nhập Bodong không đọc được"); }
  const candidates = [stored, stored?.currentSession, stored?.session, Array.isArray(stored) ? stored[0] : null].filter(Boolean);
  const session = candidates.find((item) => typeof item?.access_token === "string" && item.access_token.length > 20);
  const userId = session?.user?.id || jwtSubject(session?.access_token);
  if (!session?.access_token || !userId) throw new Error("Phiên đăng nhập Bodong đã hết hạn hoặc thiếu user id");
  return { accessToken: session.access_token, userId };
}

export function mapRemoteScheduledJob(localJob, remote) {
  const total = Math.max(1, Number(remote?.total_items) || localJob?.rows?.length || 1);
  const processed = Math.max(0, Math.min(total, Number(remote?.processed_items) || 0));
  const success = Math.max(0, Number(remote?.success_items) || 0);
  const failed = Math.max(0, Number(remote?.failed_items) || 0);
  const rawResults = Array.isArray(remote?.result_urls) ? remote.result_urls : [];
  const baseRemoteSchedule = {
    id: String(remote?.id || localJob?.remoteSchedule?.id || ""),
    status: String(remote?.status || "scheduled"),
    scheduledAt: remote?.scheduled_at || localJob?.remoteSchedule?.scheduledAt || null,
    startedAt: remote?.started_at || null,
    finishedAt: remote?.finished_at || null,
    totalItems: total,
    processedItems: processed,
    successItems: success,
    failedItems: failed,
    retryCount: Math.max(0, Number(remote?.retry_count) || 0),
    lastError: remote?.last_error ? String(remote.last_error).slice(0, 1000) : null,
    lastSyncedAt: new Date().toISOString(),
    fingerprint: JSON.stringify([
      remote?.status ?? null,
      remote?.scheduled_at ?? null,
      remote?.started_at ?? null,
      remote?.finished_at ?? null,
      total,
      processed,
      success,
      failed,
      remote?.retry_count ?? 0,
      remote?.last_error ?? null,
      rawResults,
    ]),
    mappingStatus: null,
    unmatchedResultUrls: [],
  };
  const status = String(remote?.status || "").toLowerCase();
  if (status === "scheduled") {
    return {
      status: "SCHEDULED",
      progress: { completed: processed },
      message: `Đã đặt lịch Bodong lúc ${formatMoment(baseRemoteSchedule.scheduledAt)} · credit chỉ trừ khi chạy`,
      remoteSchedule: baseRemoteSchedule,
    };
  }
  if (status === "running") {
    return {
      status: "REMOTE_RUNNING",
      progress: { completed: processed },
      message: `Bodong đang chạy lịch trên server · ${processed}/${total}`,
      remoteSchedule: baseRemoteSchedule,
    };
  }
  if (status === "completed") {
    const positional = rawResults.length === total;
    const outputs = positional ? rawResults.flatMap((imageUrl, index) => {
      if (!/^https?:\/\//i.test(String(imageUrl ?? ""))) return [];
      const rowId = localJob?.rows?.[index]?.rowId;
      return rowId ? [{ imageUrl, rowId, source: "BODONG_SCHEDULED" }] : [];
    }) : [];
    const unmatchedResultUrls = positional ? [] : rawResults.filter((url) => /^https?:\/\//i.test(String(url ?? "")));
    const mappingStatus = unmatchedResultUrls.length ? "UNRESOLVED_PARTIAL" : "POSITIONAL";
    return {
      status: "COMPLETED",
      progress: { completed: total },
      outputs,
      message: unmatchedResultUrls.length
        ? `Lịch đã xong ${success}/${total}; Bodong không trả vị trí của ${unmatchedResultUrls.length} output nên Idea Radar giữ riêng, không gán nhầm seed`
        : `Lịch Bodong đã hoàn tất · ${success || outputs.length}/${total} output`,
      remoteSchedule: { ...baseRemoteSchedule, mappingStatus, unmatchedResultUrls },
    };
  }
  if (status === "cancelled") {
    return { status: "CANCELLED", progress: { completed: processed }, message: "Lịch Bodong đã được hủy", remoteSchedule: baseRemoteSchedule };
  }
  if (status === "cancelled_maintenance") {
    return {
      status: "FAILED",
      progress: { completed: processed },
      message: "Bodong đã hủy lịch do bảo trì; có thể đặt lại sau khi hệ thống hoạt động",
      error: baseRemoteSchedule.lastError || "Bodong maintenance",
      remoteSchedule: baseRemoteSchedule,
    };
  }
  if (status === "failed") {
    return {
      status: "FAILED",
      progress: { completed: processed },
      message: `Lịch Bodong thất bại${baseRemoteSchedule.lastError ? ` · ${baseRemoteSchedule.lastError}` : ""}`,
      error: baseRemoteSchedule.lastError || "Bodong scheduled job failed",
      remoteSchedule: baseRemoteSchedule,
    };
  }
  return null;
}

function jwtSubject(token) {
  try {
    const part = String(token ?? "").split(".")[1];
    if (!part) return null;
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
    return typeof payload?.sub === "string" ? payload.sub : null;
  } catch { return null; }
}

function cleanInstruction(value) {
  return String(value ?? "").trim().replace(/^thay đổi\s*:\s*/i, "");
}

function formatMoment(value) {
  const timestamp = Date.parse(String(value ?? ""));
  return Number.isFinite(timestamp) ? new Date(timestamp).toLocaleString("vi-VN") : "đã chọn";
}
