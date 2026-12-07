import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { BodongJobService } from "../src/integrations/bodong-job-service.js";
import { scheduledParamsFor } from "../extension/bodong-scheduled-api.js";
import { matchAnalytics } from "../extension/bodong-analytics.js";
import { analyticsPngFilename, analyticsWorkbook } from "../src/integrations/bodong-analytics-report.js";

function store(t) {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-analytics-"));
  let now = "2026-10-29T10:00:00.000Z";
  const service = new BodongJobService({ baseDirectory: directory, now: () => now });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { service, directory, setNow: value => { now = value; } };
}
const row = { rowId: "seed-1", candidateId: "candidate-1", imageUrl: "https://example.com/input.png", changeInstruction: "Đổi số 1 thành 2", title: "Mẫu thử" };
const png = "https://example.com/output.png";
const record = { id: "record-1", image_url: png, platform: "amazon_merch", updated_at: "2026-10-29T10:01:00Z", analysis: {
  intellectual_property_risk: { level: "low", score: 0, summary: "Bodong sample" },
  listing: { title_full: '=HYPERLINK("bad")', keywords_safe: ["birthday", "cat"], bullet_point_1: "Tiếng Việt & <b>" },
  customer_avatar: { age_range: "18–40" }, marketing: { hashtags: ["#cat"] }, custom_future_field: { realZero: 0, flag: false },
} };
function complete(service, job, url = png) {
  service.updateJob(job.jobId, { status: "SUBMITTED" });
  return service.updateJob(job.jobId, { status: "COMPLETED", outputs: [{ rowId: job.rows[0].rowId, imageUrl: url }] });
}
function entries(bytes) {
  const result = {}; let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    const size = bytes.readUInt32LE(offset + 18), len = bytes.readUInt16LE(offset + 26), extra = bytes.readUInt16LE(offset + 28);
    const name = bytes.subarray(offset + 30, offset + 30 + len).toString();
    const start = offset + 30 + len + extra;
    result[name] = inflateRawSync(bytes.subarray(start, start + size)).toString(); offset = start + size;
  }
  return result;
}

test("analytics is opt-in, PNG-only jobs never collect metadata or create Excel", t => {
  const { service, directory } = store(t);
  const job = service.createJob({ mode: "redesign_auto", rows: [row] });
  complete(service, job);
  assert.deepEqual(service.listAnalyticsJobs(), []);
  const updated = service.syncAnalytics(job.jobId, { records: [record] });
  assert.equal(updated.attempts[0].analytics, undefined);
  assert.equal(updated.attempts[0].qaStatus, "NOT_REQUIRED");
  assert.equal(existsSync(join(directory, "bodong-bridge", "analytics", `${job.jobId}.xlsx`)), false);
  assert.throws(() => service.analyticsReport(job.jobId), /không bật/);
});

test("captures delayed analytics after PNG completion, survives restart, exports only twelve requested columns", t => {
  const { service, directory } = store(t);
  const job = service.createJob({ mode: "redesign_auto", rows: [row], options: { analyticsPlatform: "amazon" } });
  complete(service, job);
  assert.equal(service.listAnalyticsJobs()[0].attempts.length, 1);
  assert.equal(service.syncAnalytics(job.jobId, { records: [] }).attempts[0].analyticsStatus, "PENDING");
  const ready = service.syncAnalytics(job.jobId, { records: [record] });
  assert.equal(ready.status, "COMPLETED");
  assert.equal(ready.attempts[0].analyticsStatus, "READY");
  assert.equal(ready.attempts[0].analytics.analysis.intellectual_property_risk.score, 0);
  assert.deepEqual(service.listAnalyticsJobs(), []);
  const reloaded = new BodongJobService({ baseDirectory: directory });
  assert.deepEqual(reloaded.getJob(job.jobId).attempts[0].analytics.analysis, record.analysis);
  const files = entries(reloaded.analyticsReport(job.jobId));
  assert.match(files["xl/worksheets/sheet1.xml"], /HYPERLINK/);
  assert.doesNotMatch(files["xl/worksheets/sheet1.xml"], /<f[ >]/);
  assert.match(files["xl/worksheets/sheet1.xml"], /Tiếng Việt &amp; &lt;b&gt;/);
  assert.equal(files["xl/worksheets/sheet2.xml"], undefined);
  assert.doesNotMatch(files["xl/worksheets/sheet1.xml"], /custom_future_field|Customer avatar|Marketing|Keywords/);
  assert.match(files["xl/worksheets/sheet1.xml"], /<c r="L2" s="0"><v>0<\/v>/);
  const autoFile = readFileSync(join(directory, "bodong-bridge", "analytics", `${job.jobId}.xlsx`));
  assert.equal(autoFile.subarray(0, 2).toString(), "PK");
  service.clearJobReview(job.jobId);
  assert.equal(existsSync(join(directory, "bodong-bridge", "analytics", `${job.jobId}.xlsx`)), false);
});

test("never assigns a different output/platform or adds a generation retry on metadata failure", t => {
  const { service, setNow } = store(t);
  const job = service.createJob({ mode: "redesign_style", rows: [row], options: { analyticsPlatform: "amazon" } });
  complete(service, job);
  let updated = service.syncAnalytics(job.jobId, { records: [{ ...record, platform: "etsy" }, { ...record, image_url: "https://example.com/other.png" }], error: "temporary network failure" });
  assert.equal(updated.status, "COMPLETED"); assert.equal(updated.attempts.length, 1);
  assert.equal(updated.attempts[0].analyticsStatus, "PENDING");
  setNow("2026-10-29T10:40:00Z");
  updated = service.syncAnalytics(job.jobId, {});
  assert.equal(updated.attempts[0].analyticsStatus, "UNAVAILABLE");
  assert.equal(service.listAnalyticsJobs().length, 0);
  setNow("2026-10-29T10:46:00Z");
  assert.equal(service.listAnalyticsJobs().length, 1);
  updated = service.syncAnalytics(job.jobId, { records: [record] });
  assert.equal(updated.attempts[0].analyticsStatus, "READY");
  assert.equal(matchAnalytics({ imageUrl: png }, [record], "amazon")?.id, record.id);
});

test("one batch workbook includes every output variant but not another session or off batch", t => {
  const { service, directory } = store(t);
  const batch = service.createSequentialBatch({ runId: "session-a", mode: "redesign_auto", rows: [row, { ...row, rowId: "seed-2" }], options: { analyticsPlatform: "amazon" }, autoRun: true });
  assert.equal(new Set(batch.jobs.map(job => job.batchId)).size, 1);
  assert.equal(batch.jobs[0].batchId, batch.batchId);
  assert.equal(batch.jobs[0].mode, "redesign_auto");
  for (const job of batch.jobs) {
    const url = `${png}?row=${job.rows[0].rowId}`;
    complete(service, job, url);
    service.syncAnalytics(job.jobId, { records: [{ ...record, image_url: url }] });
  }
  const other = service.createJob({ runId: "session-b", mode: "redesign_auto", rows: [row], options: { analyticsPlatform: "amazon" } });
  complete(service, other, "https://example.com/foreign.png");
  const xml = entries(service.analyticsReport(batch.batchId))["xl/worksheets/sheet1.xml"];
  assert.equal((xml.match(/>output.png<\/t>/g) || []).length, 2); assert.doesNotMatch(xml, /foreign.png/);
  assert.equal((xml.match(/<row /g) || []).length, 3);
  service.deleteRunData("session-a");
  assert.equal(existsSync(join(directory, "bodong-bridge", "analytics", `${batch.batchId}.xlsx`)), false);
});

test("scheduled redesign applies analytics per image, omits analytics when off", () => {
  const job = { mode: "bulk_hd", rows: [row, row], options: { analyticsPlatform: "amazon" } };
  assert.equal(scheduledParamsFor(job).analytics_platform, "amazon");
  assert.equal(scheduledParamsFor(job).per_item_params[1].analytics_platform, "amazon");
  assert.equal(scheduledParamsFor({ ...job, options: {} }).analytics_platform, undefined);
});

test("keeps analytics for unresolved scheduled Bulk outputs without guessing a source row", t => {
  const { service, directory } = store(t);
  const job = service.createJob({ mode: "bulk_hd", rows: [row, { ...row, rowId: "seed-2" }], options: { analyticsPlatform: "amazon" } });
  service.updateJob(job.jobId, { status: "COMPLETED", outputs: [], remoteSchedule: {
    id: "77777777-7777-4777-8777-777777777777", status: "completed", totalItems: 2, successItems: 1,
    mappingStatus: "UNRESOLVED_PARTIAL", unmatchedResultUrls: [png], finishedAt: "2026-10-29T10:00:00Z",
  } });
  assert.equal(service.getJob(job.jobId).attempts.length, 0);
  assert.deepEqual(service.listAnalyticsJobs()[0].attempts, [{ attemptId: null, imageUrl: png, remoteAssetId: null, analyticsStatus: 'PENDING' }]);
  const synced = service.syncAnalytics(job.jobId, { records: [record] });
  assert.equal(synced.attempts.length, 0, "analytics must not invent a matched output attempt");
  assert.equal(synced.analyticsUnassignedOutputs[0].analyticsStatus, "READY");
  assert.deepEqual(service.listAnalyticsJobs(), []);
  const files = entries(service.analyticsReport(job.jobId));
  assert.match(files["xl/worksheets/sheet1.xml"], /Chưa xác định seed/);
  assert.equal(files["xl/worksheets/sheet2.xml"], undefined);
  assert.match(files["xl/worksheets/sheet1.xml"], /output.png/);
  const restored = new BodongJobService({ baseDirectory: directory });
  assert.equal(restored.getJob(job.jobId).analyticsUnassignedOutputs[0].analyticsStatus, "READY");
  // A later authoritative source-row mapping may recover this output. Its
  // already-captured analytics transfers to the matched attempt exactly once.
  const recovered = restored.attachRecoveredOutputs(job.jobId, { outputs: [{ imageUrl: png, rowId: "seed-2" }] });
  assert.equal(recovered.attempts[0].analyticsStatus, "READY");
  assert.equal(recovered.attempts[0].rowId, "seed-2");
  assert.equal(recovered.analyticsUnassignedOutputs.length, 0);
  const recoveredSheet = entries(restored.analyticsReport(job.jobId))["xl/worksheets/sheet1.xml"];
  assert.doesNotMatch(recoveredSheet, /Chưa xác định seed/);
  restored.clearJobReview(job.jobId);
  assert.equal(existsSync(join(directory, "bodong-bridge", "analytics", `${job.jobId}.xlsx`)), false);
});

test("clean export has exactly the requested headers and correctly aligned listing fields", () => {
  const file = entries(analyticsWorkbook([{ jobId: "test", mode: "redesign_auto", options: { analyticsPlatform: "amazon" },
    rows: [{ rowId: "row-1", variantLabel: "Biến thể 65%" }], attempts: [{ rowId: "row-1", imageUrl: "https://example.com/assets/abcde.png?token=secret#ignored",
      analyticsStatus: "READY", analytics: { analysis: { listing: { title_full: "TITLE", brand_name_full: "BRAND", bullet_point_1: "B1", bullet_point_2: "B2", description: "DESC" },
        intellectual_property_risk: { level: "low", score: 0 } } } }] }]));
  const xml = file["xl/worksheets/sheet1.xml"];
  const row = number => [...xml.match(new RegExp(`<row r="${number}"[^>]*>(.*?)</row>`))[1].matchAll(/<t[^>]*>(.*?)<\/t>|<v>(.*?)<\/v>/g)].map(m => m[1] ?? m[2]);
  assert.deepEqual(row(1), ["Tên file PNG", "Title", "Brand name", "Bullet 1", "Bullet 2", "Description", "Biến thể", "Mode", "Platform", "Analytics status", "IP risk level", "IP risk score"]);
  assert.deepEqual(row(2), ["abcde.png", "TITLE", "BRAND", "B1", "B2", "DESC", "Biến thể 65%", "redesign_auto", "amazon", "READY", "low", "0"]);
  assert.match(xml, /autoFilter ref="A1:L2"/);
  assert.equal(Object.keys(file).filter(path => /^xl\/worksheets\//.test(path)).length, 1);
  assert.doesNotMatch(xml, /secret|https:\/\//);
});

test("PNG filename strips URL query, decodes basename and matches download-safe naming", () => {
  assert.equal(analyticsPngFilename("https://example.com/path/my%20output.png?download=1"), "my output.png");
  assert.equal(analyticsPngFilename("https://example.com/path/my%2Foutput.png"), "my_output.png");
  assert.equal(analyticsPngFilename("https://example.com/" , "id-1"), "bodong-output-id-1.png");
  assert.equal(analyticsPngFilename(undefined), "");
});

test("one oversized analytics record cannot discard valid records for other output variants", t => {
  const { service } = store(t);
  const job = service.createJob({ mode: "redesign_auto", rows: [row], options: { analyticsPlatform: "amazon" } });
  complete(service, job);
  service.attachRecoveredOutputs(job.jobId, { outputs: [{ rowId: "seed-1", imageUrl: "https://example.com/second-output.png" }] });
  const result = service.syncAnalytics(job.jobId, { records: [
    { ...record, analysis: { long: "x".repeat(2_000_001) } },
    { ...record, image_url: "https://example.com/second-output.png" },
  ] });
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].analyticsStatus, "PENDING");
  assert.match(result.attempts[0].analyticsError, /2 MB/);
  assert.equal(result.attempts[1].analyticsStatus, "READY");
  assert.throws(() => service.syncAnalytics(job.jobId, { records: {} }), /danh sách/);
});
