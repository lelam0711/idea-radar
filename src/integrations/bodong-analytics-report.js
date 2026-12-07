import { createAnalyticsXlsx } from "./analytics-xlsx.js";
import { analyticsPlatform } from "../../extension/bodong-analytics.js";

export function cleanAnalyticsRecord(record, platform, imageUrl) {
  if (!record || record.image_url !== imageUrl || analyticsPlatform(record.platform) !== analyticsPlatform(platform)) return null;
  let analysis = record.analysis;
  if (typeof analysis === "string") { try { analysis = JSON.parse(analysis); } catch { return null; } }
  if (!analysis || typeof analysis !== "object" || Array.isArray(analysis) || !Object.keys(analysis).length) return null;
  const serialized = JSON.stringify(analysis);
  if (Buffer.byteLength(serialized) > 2_000_000) throw new Error("Analytics vượt 2 MB; chưa lưu để tránh cắt mất dữ liệu");
  return { id: String(record.id ?? ""), platform: analyticsPlatform(platform), sourcePlatform: String(record.platform),
    imageUrl, analysis: JSON.parse(serialized), createdAt: record.created_at || null, updatedAt: record.updated_at || null };
}

// Keep the basename aligned with the PNG downloader, not a full signed URL.
export function analyticsPngFilename(value, attemptId = "") {
  if (!value) return "";
  let filename = "";
  try { filename = decodeURIComponent(new URL(value).pathname.split("/").filter(Boolean).pop() || ""); } catch { /* use fallback */ }
  filename = filename.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").trim();
  if (!/\.(png|jpe?g|webp|gif|avif)$/i.test(filename)) filename = `${filename || `bodong-output-${attemptId}`}.png`;
  return filename.slice(0, 180);
}

// Some scheduled Bulk responses contain valid output URLs without row
// positions. Preserve their analytics without inventing a source-seed match.
export function analyticsOutputTargets(job) {
  const attempts = job.attempts ?? [];
  const assigned = new Set(attempts.map(attempt => attempt.imageUrl));
  const unresolved = [...new Set(job.remoteSchedule?.unmatchedResultUrls ?? [])]
    .filter(url => /^https?:\/\//i.test(url) && !assigned.has(url))
    .map(imageUrl => (job.analyticsUnassignedOutputs ?? []).find(output => output.imageUrl === imageUrl)
      ?? { imageUrl, rowId: null, unassigned: true, capturedAt: job.remoteSchedule?.finishedAt || job.updatedAt,
        analyticsStatus: "PENDING", analytics: null, analyticsError: null });
  return [...attempts, ...unresolved];
}
export function analyticsWorkbook(jobs) {
  const main = [["Tên file PNG", "Title", "Brand name", "Bullet 1", "Bullet 2", "Description", "Biến thể", "Mode", "Platform", "Analytics status", "IP risk level", "IP risk score"]];
  for (const job of jobs) {
    if (!analyticsPlatform(job.options?.analyticsPlatform)) continue;
    const attempts = analyticsOutputTargets(job);
    for (const row of job.rows ?? []) if (!attempts.some(a => a.rowId === row.rowId)) attempts.push({ rowId: row.rowId, analyticsStatus: "NO_OUTPUT" });
    for (const attempt of attempts) {
      const row = attempt.unassigned ? {} : job.rows?.find(r => r.rowId === attempt?.rowId) ?? job.rows?.[0] ?? {};
      const data = attempt?.analytics?.analysis ?? {}, listing = data.listing ?? {}, risk = data.intellectual_property_risk ?? {};
      main.push([analyticsPngFilename(attempt?.imageUrl, attempt?.attemptId), listing.title_full || listing.title_safe,
        listing.brand_name_full || listing.brand_name_safe, listing.bullet_point_1, listing.bullet_point_2, listing.description,
        attempt.unassigned ? "Chưa xác định seed (Bodong không trả vị trí)" : row.variantLabel || row.title,
        job.modeProfile?.label || job.mode, job.options.analyticsPlatform, attempt?.analyticsStatus || "PENDING",
        risk.level, risk.score].map(v => v ?? ""));
    }
  }
  // Full Bodong metadata remains in persisted jobs; the download is intentionally
  // limited to the user's twelve listing/review columns, with no raw-data tab.
  return createAnalyticsXlsx([{ name: "Analytics", rows: main, widths: [52,60,36,65,65,80,32,24,16,22,18,16] }]);
}
