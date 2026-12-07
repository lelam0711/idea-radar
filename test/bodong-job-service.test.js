import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodongJobService } from "../src/integrations/bodong-job-service.js";

test("persists, authenticates, claims and checkpoints a Bodong execution job", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const bridge = service.bridgeInfo();
  assert.ok(bridge.pairingToken.length >= 24);
  assert.throws(() => service.authenticate("wrong-token"), /pairing token/);
  service.authenticate(bridge.pairingToken, { stage: "IDLE", page: "/redesign-2d", version: "0.7.1" });
  assert.equal(service.bridgeInfo().checkpoint.version, "0.7.1");
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(service.bridgeInfo().requiredVersion, manifest.version);
  service.authenticate(bridge.pairingToken);
  assert.equal(service.bridgeInfo().checkpoint.version, "0.7.1", "legacy ping must not erase the versioned checkpoint");

  const created = service.createJob({ mode: "bulk_hd", autoRun: false, rows: [
    { imageUrl: "https://m.media-amazon.com/images/I/one._AC_UL320_.jpg", changeInstruction: "Thay đổi: Đổi sang phong cách groovy" },
    { imageUrl: "https://example.com/two.jpg", changeInstruction: "Đổi sang phong cách watercolor" },
  ] });
  assert.equal(created.status, "QUEUED");
  assert.equal(created.progress.total, 2);
  assert.equal(created.rows[0].changeInstruction, "Đổi sang phong cách groovy");
  assert.equal(created.rows[0].imageUrl, "https://m.media-amazon.com/images/I/one.jpg");

  const restarted = new BodongJobService({ baseDirectory: directory });
  restarted.authenticate(bridge.pairingToken);
  const claimed = restarted.claimNext();
  assert.equal(claimed.jobId, created.jobId);
  assert.equal(claimed.status, "CLAIMED");
  const reviewed = restarted.updateJob(created.jobId, { status: "READY_FOR_REVIEW", message: "Đã điền 2 dòng", progress: { completed: 2 } });
  assert.equal(reviewed.progress.completed, 2);
  assert.equal(reviewed.status, "READY_FOR_REVIEW");
  assert.equal(restarted.claimNext(), null);
});

test("pauses a sequential seed during Bodong maintenance without consuming retry and resumes the same seed", () => {
  let clock = Date.parse("2026-09-05T04:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-maintenance-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "One" },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Two" },
    ],
    options: { autoResumeInterrupted: true, failedJobRetryMaxAttempts: 2 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FILLING", message: "filling" });
  const paused = service.updateJob(first.jobId, {
    status: "MAINTENANCE",
    message: "Bodong đang bảo trì hệ thống",
  });
  assert.equal(paused.status, "PAUSED_MAINTENANCE");
  assert.equal(paused.interruptionRecovery, undefined);
  assert.equal(service.getBatch(batch.batchId).status, "PAUSED_MAINTENANCE");
  assert.equal(service.claimNext(), null);
  clock += 5 * 60_000;
  assert.equal(service.getBatch(batch.batchId).jobs[0].status, "PAUSED_MAINTENANCE", "maintenance must not trigger the missing-output watchdog");
  const resumed = service.updateJob(first.jobId, {
    status: "MAINTENANCE_CLEARED",
    message: "Bodong đã hoạt động lại",
  });
  assert.equal(resumed.status, "QUEUED");
  assert.equal(resumed.maintenancePause.status, "RESUMED");
  assert.equal(service.claimNext().jobId, first.jobId);
  assert.equal(service.getBatch(batch.batchId).jobs[1].status, "QUEUED");
});

test("a global maintenance checkpoint exposes a paused batch until Companion identifies the exact seed", () => {
  let clock = Date.parse("2026-09-05T05:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-global-maintenance-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({ rows: [
    { imageUrl: "https://example.com/one.png", changeInstruction: "One" },
    { imageUrl: "https://example.com/two.png", changeInstruction: "Two" },
  ] });
  const token = service.bridgeInfo().pairingToken;
  service.authenticate(token, { stage: "MAINTENANCE", page: "/maintenance", version: "0.7.1" });
  assert.equal(service.getBatch(batch.batchId).status, "PAUSED_MAINTENANCE");
  const claimed = service.claimNext();
  assert.equal(claimed.sequence.index, 1, "Companion may claim once so it can compare the maintained mode with the requested mode");
  clock += 16_000;
  service.authenticate(token, { stage: "IDLE", page: "/redesign-2d", version: "0.7.1" });
  service.updateJob(claimed.jobId, { status: "MAINTENANCE", message: "Chế độ đang bảo trì" });
  assert.equal(service.claimNext(), null);
});

test("infers single or bulk mode from queue length", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-validation-")) });
  assert.throws(() => service.createJob({ mode: "single_hd", rows: [] }), /empty/);
  const bulk = service.createJob({ mode: "single_hd", rows: [
    { imageUrl: "https://example.com/one.jpg", changeInstruction: "A" },
    { imageUrl: "https://example.com/two.jpg", changeInstruction: "B" },
  ] });
  assert.equal(bulk.mode, "bulk_hd");
  const single = service.createJob({ mode: "bulk_hd", rows: [{ imageUrl: "https://example.com/one.jpg", changeInstruction: "A" }] });
  assert.equal(single.mode, "single_hd");
});

test("preserves linked-series QA locks when creating a Bodong job", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-linked-series-")) });
  const job = service.createJob({ mode: "single_hd", rows: [{
    imageUrl: "https://example.com/hello-10.png",
    routeType: "LINKED_NUMBER_YEAR_SERIES",
    changeInstruction: "Thay đồng thời 10 thành 3 và 2016 thành 2023.",
    expectedSeriesTexts: ["3", "EST. 2023"],
    forbiddenSeriesTexts: ["10", "EST. 2016"],
  }] });
  assert.deepEqual(job.rows[0].expectedSeriesTexts, ["3", "EST. 2023"]);
  assert.deepEqual(job.rows[0].forbiddenSeriesTexts, ["10", "EST. 2016"]);
});

test("keeps Amazon composite rendering enabled instead of sending a blank-shirt wildcard", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-composite-")) });
  const composite = "https://m.media-amazon.com/images/I/B1pppR4gVKL.*CLa%7C2140%2C2000%7Cart.png%7C0%2C0%2C2140%2C2000%2B0.0%2C0.0%2C2140.0%2C2000.0*.png";
  const job = service.createJob({ mode: "single_hd", rows: [{ imageUrl: composite, changeInstruction: "Vẽ lại thiết kế theo bố cục mới và giữ đúng chủ đề thương mại của mẫu tham khảo" }] });
  assert.match(job.rows[0].imageUrl, /\._CLa%7C/);
  assert.match(job.rows[0].imageUrl, /\._AC_SX1000_\.png$/);
  assert.equal(job.rows[0].imageUrl.includes("*"), false);
});

test("strengthens old Prompt Lab directions before sending them to Bodong", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-originality-")) });
  const job = service.createJob({ mode: "single_hd", rows: [{
    imageUrl: "https://example.com/a.jpg",
    directionId: "candidate_route_1",
    changeInstruction: "Giữ nguyên hình ảnh chú ếch và giữ nguyên bố cục, chỉ làm màu hài hòa hơn.",
  }] });
  assert.match(job.rows[0].changeInstruction, /^Vẽ mới toàn bộ/);
  assert.doesNotMatch(job.rows[0].changeInstruction, /giữ nguyên (?:hình ảnh|bố cục)/i);
});

test("stores special mode profiles and sanitized options", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-special-")) });
  const job = service.createJob({ mode: "redesign_style", rows: [{ imageUrl: "https://example.com/a.jpg" }], options: { studioType: "Phong cách", studioValue: "Groovy 70s", similarity: 999 } });
  assert.equal(job.modeProfile.label, "Redesign Style");
  assert.equal(job.modeProfile.contract, "studio");
  assert.equal(job.options.studioValue, "Groovy 70s");
  assert.equal(job.options.similarity, 100);
});

test("requeues an interrupted job after server restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-recovery-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const created = service.createJob({ mode: "single_hd", rows: [{ imageUrl: "https://example.com/a.jpg", changeInstruction: "Đổi style" }] });
  assert.equal(service.claimNext().status, "CLAIMED");
  const restarted = new BodongJobService({ baseDirectory: directory });
  const recovered = restarted.claimNext();
  assert.equal(recovered.jobId, created.jobId);
  assert.equal(recovered.status, "CLAIMED");
  assert.match(recovered.history.at(-2).message, /khôi phục/);
});

test("manually recovers a submitted sequential job after the Bodong tab was closed", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-manual-recovery-")) });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/1.jpg", changeInstruction: "One" },
      { imageUrl: "https://example.com/2.jpg", changeInstruction: "Two" },
    ],
    autoRun: true,
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "clicked create", progress: { completed: 1 } });
  const recovered = service.recoverInterruptedJob(first.jobId);
  assert.equal(recovered.status, "QUEUED");
  assert.equal(recovered.progress.completed, 0);
  assert.match(recovered.message, /khôi phục job bị ngắt/);
  assert.match(service.getBatch(batch.batchId).jobs[1].message, /khóa mẫu 2\/2/);
  assert.equal(service.claimNext().jobId, first.jobId);
});

test("manual recovery can restore retry budget consumed by a Companion control bug", () => {
  let clock = Date.parse("2026-09-29T08:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-reset-retry-budget-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, failedJobRetryMaxAttempts: 3, autoResumeInterruptedMaxAttempts: 20 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FILLING", message: "Đang chọn mode" });
  const failed = service.updateJob(first.jobId, { status: "FAILED", message: "Lỗi điều khiển mode", error: "Hết thời gian chờ form" });
  clock = Date.parse(failed.interruptionRecovery.notBefore) + 1;
  service.claimNext();
  service.updateJob(first.jobId, { status: "FILLING", message: "Đang chọn lại mode" });

  const restored = service.recoverInterruptedJob(first.jobId, { resetAttempts: true });
  assert.equal(restored.status, "QUEUED");
  assert.equal(restored.interruptionRecovery.attempts, 0);
  assert.equal(restored.interruptionRecovery.status, "MANUAL_RETRY");
  assert.match(restored.message, /hoàn lại bộ đếm retry/);
  assert.equal(service.getBatch(batch.batchId).jobs[1].status, "QUEUED");
});

test("retry budget can still be restored after restart already requeued the interrupted job", () => {
  let clock = Date.parse("2026-09-29T08:20:00.000Z");
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-reset-after-restart-"));
  const service = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, failedJobRetryMaxAttempts: 3, autoResumeInterruptedMaxAttempts: 20 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FILLING", message: "Đang chọn mode" });
  const failed = service.updateJob(first.jobId, { status: "FAILED", message: "Lỗi điều khiển mode", error: "Hết thời gian chờ form" });
  clock = Date.parse(failed.interruptionRecovery.notBefore) + 1;
  service.claimNext();
  service.updateJob(first.jobId, { status: "FILLING", message: "Đang chọn lại mode" });

  const restarted = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  assert.equal(restarted.getJob(first.jobId).status, "QUEUED");
  const restored = restarted.recoverInterruptedJob(first.jobId, { resetAttempts: true });
  assert.equal(restored.interruptionRecovery.attempts, 0);
  assert.match(restored.message, /hoàn lại bộ đếm retry/);
  assert.equal(restarted.getBatch(batch.batchId).jobs[1].status, "QUEUED");
});

test("does not recover a submitted job after an output was already captured", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-recovery-output-")) });
  const job = service.createJob({ rows: [{ imageUrl: "https://example.com/1.jpg", changeInstruction: "One" }] });
  service.claimNext();
  service.updateJob(job.jobId, { status: "SUBMITTED", outputs: [{ imageUrl: "https://example.com/out.png" }] });
  assert.equal(service.getJob(job.jobId).recoverable, false);
  assert.throws(() => service.recoverInterruptedJob(job.jobId), /Chỉ có thể khôi phục/);
});

test("safely recovers a sequential job that failed before submission", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-pre-submit-recovery-")) });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/1.jpg", changeInstruction: "One" },
      { imageUrl: "https://example.com/2.jpg", changeInstruction: "Two" },
    ],
    autoRun: true,
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FILLING", message: "filling" });
  service.updateJob(first.jobId, { status: "FAILED", message: "UI timeout", error: "UI timeout" });
  assert.equal(service.getJob(first.jobId).recoverable, true);
  const recovered = service.recoverInterruptedJob(first.jobId);
  assert.equal(recovered.status, "QUEUED");
  assert.equal(service.getBatch(batch.batchId).status, "QUEUED");
  assert.equal(service.claimNext().jobId, first.jobId);
});

test("refuses automatic recovery after a failed job was submitted", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-post-submit-recovery-")) });
  const job = service.createJob({ rows: [{ imageUrl: "https://example.com/1.jpg", changeInstruction: "One" }] });
  service.claimNext();
  service.updateJob(job.jobId, { status: "SUBMITTED", message: "clicked create" });
  service.updateJob(job.jobId, { status: "FAILED", message: "server busy", error: "server busy" });
  assert.equal(service.getJob(job.jobId).recoverable, false);
  assert.throws(() => service.recoverInterruptedJob(job.jobId), /Chỉ có thể khôi phục/);
});

test("automatically reconnects an interrupted sequential batch before submission", () => {
  let clock = Date.parse("2026-08-03T04:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-auto-resume-safe-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FILLING", message: "filling" });
  service.updateJob(first.jobId, { status: "FAILED", message: "Dừng tại Bodong: UI timeout", error: "UI timeout" });
  assert.equal(service.getBatch(batch.batchId).status, "RECOVERING");
  assert.equal(service.getJob(first.jobId).interruptionRecovery.maxAttempts, 2);
  assert.equal(service.getJob(first.jobId).interruptionRecovery.batchMaxAttempts, 10);
  assert.equal(service.claimNext(), null);
  clock += 16_000;
  const resumed = service.claimNext();
  assert.equal(resumed.jobId, first.jobId);
  assert.equal(resumed.interruptionRecovery.status, "RUNNING");
  assert.equal(resumed.interruptionRecovery.attempts, 1);
  assert.equal(service.getBatch(batch.batchId).jobs[1].status, "QUEUED");
});

test("snapshots a custom interruption recovery limit into a new batch", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-custom-resume-")) });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, failedJobRetryMaxAttempts: 3, autoResumeInterruptedMaxAttempts: 17 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FAILED", message: "Dừng tại Bodong", error: "UI timeout" });
  assert.equal(service.getBatch(batch.batchId).jobs[0].interruptionRecovery.maxAttempts, 3);
  assert.equal(service.getBatch(batch.batchId).jobs[0].interruptionRecovery.batchMaxAttempts, 17);
});

test("automatically reconnects after a confirmed Bodong failure following submission", () => {
  let clock = Date.parse("2026-08-03T05:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-auto-resume-submitted-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "sent" });
  service.updateJob(first.jobId, { status: "FAILED", message: "Bodong báo lỗi: server busy", error: "server busy" });
  assert.equal(service.getBatch(batch.batchId).status, "RECOVERING");
  clock += 46_000;
  assert.equal(service.claimNext().jobId, first.jobId);
});

test("confirmed Bodong failure discards a misattributed asset output and schedules recovery", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-failed-output-")) });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, {
    status: "SUBMITTED",
    message: "Đã gửi",
    outputs: [{ rowId: "one", imageUrl: "https://example.com/output-from-another-batch.png" }],
  });
  service.updateJob(first.jobId, {
    status: "FAILED",
    message: "Bodong báo lỗi ở mẫu 1/2: Ảnh 1 thất bại. Vui lòng thử lại.",
    error: "Ảnh 1 thất bại. Vui lòng thử lại.",
  });
  const failed = service.getJob(first.jobId);
  assert.equal(failed.attempts.length, 0);
  assert.equal(failed.discardedAttempts.length, 1);
  assert.equal(failed.interruptionRecovery.status, "SCHEDULED");
  assert.equal(service.getBatch(batch.batchId).status, "RECOVERING");
});

test("a failed retry submission never discards an earlier QA attempt or resets the QA limit", () => {
  let clock = Date.parse("2026-08-28T09:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-preserve-qa-history-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoRetryQa: true, autoRetryQaMaxAttempts: 2, autoResumeInterrupted: true, autoResumeInterruptedMaxAttempts: 5 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi" });
  const captured = service.updateJob(first.jobId, {
    status: "COMPLETED",
    message: "Đã thu output",
    outputs: [{ rowId: "one", imageUrl: "https://example.com/output-1.png" }],
  });
  service.applyQaResults(first.jobId, {
    assessments: [{ attemptId: captured.attempts[0].attemptId, qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT" } }],
  });

  clock += 31_000;
  assert.equal(service.claimNext().jobId, first.jobId);
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi attempt 2" });
  const failed = service.updateJob(first.jobId, {
    status: "FAILED",
    message: "Không tìm thấy output mới trong Tài Nguyên sau 2 phút kiểm tra bổ sung",
    error: "Không tìm thấy output mới trong Tài Nguyên sau 2 phút kiểm tra bổ sung",
  });
  assert.equal(failed.attempts.length, 1);
  assert.equal(failed.attempts[0].attemptNumber, 1);
  assert.equal(failed.discardedAttempts?.length ?? 0, 0);
  assert.equal(failed.interruptionRecovery.status, "SCHEDULED");

  clock += 46_000;
  assert.equal(service.claimNext().jobId, first.jobId);
  service.updateJob(first.jobId, {
    status: "SUBMITTED",
    message: "Đã gửi lại attempt 2",
    outputs: [{ rowId: "one", imageUrl: "https://example.com/stale-output.png" }],
  });
  const failedWithStaleOutput = service.updateJob(first.jobId, {
    status: "FAILED",
    message: "Bodong báo lỗi: Ảnh 1 thất bại",
    error: "Ảnh 1 thất bại",
  });
  assert.equal(failedWithStaleOutput.attempts.length, 1);
  assert.equal(failedWithStaleOutput.attempts[0].imageUrl, "https://example.com/output-1.png");
  assert.equal(failedWithStaleOutput.discardedAttempts.length, 1);
  assert.equal(failedWithStaleOutput.discardedAttempts[0].imageUrl, "https://example.com/stale-output.png");
});

test("explicitly dispatching a new sequential batch revokes the prior batch lease", () => {
  let clock = Date.parse("2026-08-27T05:10:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-batch-affinity-")),
    now: () => new Date(clock).toISOString(),
  });
  const firstBatch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/a1.png", changeInstruction: "A1" },
      { imageUrl: "https://example.com/a2.png", changeInstruction: "A2" },
    ],
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "A đang chạy" });
  const secondBatch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/b1.png", changeInstruction: "B1" },
      { imageUrl: "https://example.com/b2.png", changeInstruction: "B2" },
    ],
  });
  assert.throws(() => service.updateJob(first.jobId, {
    status: "COMPLETED", message: "Kết quả muộn từ tab A",
    outputs: [{ imageUrl: "https://example.com/a1-output.png" }],
  }), /batch cũ/);
  const next = service.claimNext();
  assert.equal(next.batchId, secondBatch.batchId);
  assert.equal(next.sequence.index, 1);
  assert.notEqual(next.batchId, firstBatch.batchId);
});

test("an upgrade without a dispatch lease never resurrects an unfinished historical batch", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-no-legacy-resurrection-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const batch = service.createSequentialBatch({ rows: [
    { imageUrl: "https://example.com/old1.png", changeInstruction: "Prompt cũ 1" },
    { imageUrl: "https://example.com/old2.png", changeInstruction: "Prompt cũ 2" },
  ] });
  rmSync(join(directory, "bodong-bridge", "control.json"));

  const restarted = new BodongJobService({ baseDirectory: directory });
  assert.equal(restarted.claimNext(), null);
  assert.throws(() => restarted.updateJob(batch.jobs[0].jobId, {
    status: "FILLING", message: "Tab lịch sử cố tiếp tục",
  }), /batch cũ/);
});

test("after restart the newest unfinished batch rejects stale updates from an older tab marker", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-stale-batch-marker-"));
  let clock = Date.parse("2026-08-27T05:20:00.000Z");
  const service = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  const oldBatch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/old1.png", changeInstruction: "Old 1" },
      { imageUrl: "https://example.com/old2.png", changeInstruction: "Old 2" },
    ],
  });
  const oldJob = service.claimNext();
  service.updateJob(oldJob.jobId, { status: "SUBMITTED", message: "Tab cũ đang chạy" });
  clock += 1_000;
  const newBatch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/new1.png", changeInstruction: "New 1" },
      { imageUrl: "https://example.com/new2.png", changeInstruction: "New 2" },
    ],
  });

  const restarted = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  assert.throws(() => restarted.updateJob(oldJob.jobId, { status: "FAILED", message: "Lỗi từ tab cũ" }), /batch cũ/);
  const claimed = restarted.claimNext();
  assert.equal(claimed.batchId, newBatch.batchId);
  assert.notEqual(claimed.batchId, oldBatch.batchId);
});

test("does not automatically reconnect an ambiguous submitted timeout", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-auto-resume-ambiguous-")) });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "sent" });
  service.updateJob(first.jobId, { status: "FAILED", message: "Không xác định được kết quả hoàn tất", error: "timeout" });
  assert.equal(service.getBatch(batch.batchId).status, "FAILED");
  assert.equal(service.getJob(first.jobId).interruptionRecovery, undefined);
});

test("automatically reconnects a submitted Bodong API job when its request signal is aborted", () => {
  let clock = Date.parse("2026-09-16T06:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-aborted-api-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: {
      autoResumeInterrupted: true,
      failedJobRetryMaxAttempts: 2,
      autoResumeInterruptedMaxAttempts: 10,
    },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi sang Bodong" });
  service.updateJob(first.jobId, {
    status: "FAILED",
    message: "Bodong API báo job 352fc6ce thất bại · The signal has been aborted",
    error: "The signal has been aborted",
  });

  const recovering = service.getBatch(batch.batchId);
  assert.equal(recovering.status, "RECOVERING");
  assert.equal(recovering.jobs[0].interruptionRecovery.status, "SCHEDULED");
  assert.equal(recovering.jobs[0].interruptionRecovery.nextAttempt, 1);
  assert.equal(recovering.jobs[1].status, "CANCELLED");

  clock = Date.parse(recovering.jobs[0].interruptionRecovery.notBefore) + 1;
  const retried = service.claimNext();
  assert.equal(retried.jobId, first.jobId);
  assert.equal(retried.interruptionRecovery.status, "RUNNING");
  assert.equal(retried.interruptionRecovery.attempts, 1);
  assert.equal(service.getBatch(batch.batchId).jobs[1].status, "QUEUED");
});

test("scans for output for two minutes then automatically reconnects a submitted job after heartbeat loss", () => {
  let clock = Date.parse("2026-08-27T04:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-output-watchdog-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, autoResumeInterruptedMaxAttempts: 4 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi sang Bodong" });

  clock += 91_000;
  const scanning = service.getBatch(batch.batchId);
  assert.equal(scanning.status, "VERIFYING_OUTPUT");
  assert.equal(scanning.jobs[0].outputWatchdog.status, "SCANNING_OUTPUTS");
  assert.match(scanning.jobs[0].message, /2 phút/);

  clock += 119_000;
  assert.equal(service.getBatch(batch.batchId).status, "VERIFYING_OUTPUT");
  assert.equal(service.claimNext(), null);

  clock += 2_000;
  const recoveredBatch = service.getBatch(batch.batchId);
  assert.equal(recoveredBatch.status, "RECOVERING");
  assert.equal(recoveredBatch.jobs[0].status, "QUEUED");
  assert.equal(recoveredBatch.jobs[0].interruptionRecovery.attempts, 1);
  assert.equal(recoveredBatch.jobs[0].interruptionRecovery.maxAttempts, 2);
  assert.equal(recoveredBatch.jobs[0].interruptionRecovery.batchMaxAttempts, 4);
  assert.equal(recoveredBatch.jobs[1].status, "QUEUED");
  assert.equal(service.claimNext().jobId, first.jobId);
});

test("cancels output watchdog when Companion heartbeat returns before the scan deadline", () => {
  let clock = Date.parse("2026-08-27T05:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-output-watchdog-heartbeat-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi sang Bodong" });
  clock += 91_000;
  assert.equal(service.getBatch(batch.batchId).status, "VERIFYING_OUTPUT");

  service.authenticate(service.bridgeInfo().pairingToken, { stage: "IDLE", page: "/redesign-2d", version: "0.7.1" });
  const restored = service.getBatch(batch.batchId);
  assert.equal(restored.status, "RUNNING");
  assert.equal(restored.jobs[0].status, "SUBMITTED");
  assert.equal(restored.jobs[0].outputWatchdog.status, "CANCELLED_HEARTBEAT_RESTORED");
  clock += 20_000;
  service.authenticate(service.bridgeInfo().pairingToken, { stage: "IDLE", page: "/redesign-2d", version: "0.7.1" });
  assert.equal(service.getBatch(batch.batchId).jobs[0].status, "SUBMITTED");
});

test("a heartbeat from another Bodong tab cannot hide a submitted job frozen without output", () => {
  let clock = Date.parse("2026-08-27T05:30:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-hard-stall-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, autoResumeInterruptedMaxAttempts: 2 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi" });

  clock += 121_000;
  service.authenticate(service.bridgeInfo().pairingToken, { stage: "IDLE", page: "/redesign-2d", version: "0.7.1" });
  const scanning = service.getBatch(batch.batchId);
  assert.equal(scanning.status, "VERIFYING_OUTPUT");
  assert.match(scanning.jobs[0].message, /dấu hiệu treo/);

  clock += 121_000;
  service.authenticate(service.bridgeInfo().pairingToken, { stage: "IDLE", page: "/redesign-2d", version: "0.7.1" });
  const recovered = service.getBatch(batch.batchId);
  assert.equal(recovered.status, "RECOVERING");
  assert.equal(recovered.jobs[0].status, "QUEUED");
  assert.equal(recovered.jobs[0].interruptionRecovery.attempts, 1);
});

test("a stuck REMOTE_RUNNING API row cannot refresh its way out of the hard watchdog", () => {
  let clock = Date.parse("2026-09-16T04:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-remote-running-stall-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    mode: "redesign_auto",
    rows: [
      { imageUrl: "https://example.com/one.png" },
      { imageUrl: "https://example.com/two.png" },
    ],
    options: { autoResumeInterrupted: true, autoResumeInterruptedMaxAttempts: 3 },
    autoRun: true,
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi" });
  for (let minute = 1; minute <= 9; minute += 1) {
    clock += 60_000;
    service.updateJob(first.jobId, {
      status: "REMOTE_RUNNING",
      message: "API processing",
      remoteRequest: {
        id: "11111111-1111-4111-8111-111111111111",
        status: "processing",
        createdAt: "2026-09-16T04:00:00.000Z",
        lastSyncedAt: new Date(clock).toISOString(),
      },
    });
  }
  assert.equal(service.getBatch(batch.batchId).status, "RUNNING");

  clock += 61_000;
  service.updateJob(first.jobId, {
    status: "REMOTE_RUNNING",
    message: "API processing",
    remoteRequest: {
      id: "11111111-1111-4111-8111-111111111111",
      status: "processing",
      createdAt: "2026-09-16T04:00:00.000Z",
      lastSyncedAt: new Date(clock).toISOString(),
    },
  });
  const scanning = service.getBatch(batch.batchId);
  assert.equal(scanning.status, "VERIFYING_OUTPUT");
  assert.equal(scanning.jobs[0].outputWatchdog.status, "SCANNING_OUTPUTS");
  assert.match(scanning.jobs[0].message, /API processing quá lâu/);

  clock += 121_000;
  const recovered = service.getBatch(batch.batchId);
  assert.equal(recovered.status, "RECOVERING");
  assert.equal(recovered.jobs[0].status, "QUEUED");
  assert.equal(recovered.jobs[0].interruptionRecovery.attempts, 1);
  assert.equal(recovered.jobs[1].status, "QUEUED");
});

test("maintenance cycle advances a frozen batch without any UI polling", () => {
  let clock = Date.parse("2026-08-27T05:40:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-background-watchdog-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, autoResumeInterruptedMaxAttempts: 3 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi" });

  clock += 91_000;
  service.runMaintenanceCycle();
  clock += 121_000;
  service.runMaintenanceCycle();

  const recovered = service.getBatch(batch.batchId);
  assert.equal(recovered.jobs[0].status, "QUEUED");
  assert.equal(recovered.jobs[0].interruptionRecovery.attempts, 1);
  assert.equal(recovered.jobs[1].status, "QUEUED");
});

test("scheduled batch recovery survives an Idea Radar server restart", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-persist-scheduled-recovery-"));
  let clock = Date.parse("2026-08-27T05:50:00.000Z");
  const service = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, failedJobRetryMaxAttempts: 2 },
  });
  const first = service.claimNext();
  const failed = service.updateJob(first.jobId, { status: "FAILED", message: "Bodong server bận", error: "server busy" });
  assert.equal(failed.interruptionRecovery.status, "SCHEDULED");

  clock = Date.parse(failed.interruptionRecovery.notBefore) + 1;
  const restarted = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  const reclaimed = restarted.claimNext();
  assert.equal(reclaimed.jobId, first.jobId);
  assert.equal(reclaimed.interruptionRecovery.status, "RUNNING");
  assert.equal(restarted.getBatch(batch.batchId).jobs[1].status, "QUEUED");
});

test("rediscovers and resumes the untouched remainder after an earlier seed was skipped", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-rediscover-remainder-")) });
  const batch = service.createSequentialBatch({
    runId: "run-current",
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
      { imageUrl: "https://example.com/three.png", changeInstruction: "Đổi màu." },
    ],
    options: { autoResumeInterrupted: true, failedJobRetryMaxAttempts: 0 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FAILED", message: "Bodong server bận", error: "server busy" });
  service.cancelBatch(batch.batchId);

  const rediscovered = service.findLatestRecoverableBatch("run-current");
  assert.equal(rediscovered.batchId, batch.batchId);
  assert.equal(rediscovered.status, "CANCELLED");
  const recoverable = rediscovered.jobs.find((job) => job.recoverable);
  assert.equal(recoverable.index, 2);
  assert.equal(recoverable.recoveryAction, "RESUME_UNSTARTED");
  const resumed = service.recoverInterruptedJob(recoverable.jobId);
  assert.equal(resumed.status, "QUEUED");
  assert.equal(service.getBatch(batch.batchId).jobs[2].status, "QUEUED");
});

test("skips an outputless job and releases the next seed after automatic recovery is exhausted", () => {
  let clock = Date.parse("2026-08-27T06:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-recovery-exhausted-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
    options: { autoResumeInterrupted: true, failedJobRetryMaxAttempts: 1, autoResumeInterruptedMaxAttempts: 20 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FAILED", message: "Dừng tại Bodong", error: "UI timeout" });
  clock += 16_000;
  service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "Đã gửi" });
  service.updateJob(first.jobId, {
    status: "FAILED",
    message: "Không tìm thấy output mới trong Tài Nguyên sau 2 phút kiểm tra bổ sung",
    error: "Không tìm thấy output mới trong Tài Nguyên sau 2 phút kiểm tra bổ sung",
  });
  const skipped = service.getJob(first.jobId);
  assert.equal(skipped.status, "SKIPPED");
  assert.equal(skipped.interruptionRecovery.status, "SKIPPED_AFTER_EXHAUSTED");
  assert.equal(skipped.recoverable, false);
  assert.match(skipped.message, /bỏ qua mẫu 1\/2/);
  const continued = service.getBatch(batch.batchId);
  assert.equal(continued.status, "RUNNING");
  assert.equal(continued.progress.skipped, 1);
  assert.equal(continued.jobs[1].status, "QUEUED");
  clock += 31_000;
  assert.equal(service.claimNext().jobId, continued.jobs[1].jobId);
});

test("keeps a previously captured output when a QA retry produces no new image", () => {
  let clock = Date.parse("2026-08-29T01:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-keep-prior-output-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "seed-one", imageUrl: "https://example.com/in-1.png", changeInstruction: "Đổi số." },
      { rowId: "seed-two", imageUrl: "https://example.com/in-2.png", changeInstruction: "Đổi số." },
    ],
    options: { autoRetryQa: true, autoResumeInterrupted: true, failedJobRetryMaxAttempts: 0 },
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "sent" });
  const captured = service.updateJob(first.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "seed-one", imageUrl: "https://example.com/out-1.png" }],
  });
  service.markQaRunning(first.jobId);
  const retrying = service.applyQaResults(first.jobId, { assessments: [{
    attemptId: captured.attempts[0].attemptId,
    qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT", issues: { text: ["sai chữ"] } },
  }] });
  assert.equal(retrying.status, "QUEUED");

  clock = Date.parse(retrying.sequence.notBefore) + 1;
  const retryClaim = service.claimNext();
  assert.ok(retryClaim, JSON.stringify(retrying));
  assert.equal(retryClaim.jobId, first.jobId);
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "retry sent" });
  const finished = service.updateJob(first.jobId, {
    status: "FAILED",
    message: "Không tìm thấy output mới trong Tài Nguyên sau 4 phút kiểm tra bổ sung",
    error: "Không tìm thấy output mới trong Tài Nguyên sau 4 phút kiểm tra bổ sung",
  });
  assert.equal(finished.status, "COMPLETED");
  assert.equal(finished.attempts.length, 1);
  assert.equal(finished.interruptionRecovery.status, "COMPLETED_WITH_PRIOR_OUTPUT");
  assert.match(finished.message, /giữ output thu được trước đó/);

  clock += 31_000;
  const next = service.claimNext();
  assert.equal(next.sequence.index, 2);
  assert.equal(service.getBatch(batch.batchId).progress.skipped, 0);
});

test("a 20-seed batch retries seed five twice, skips it, then continues with seed six", () => {
  let clock = Date.parse("2026-08-28T01:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-per-seed-retry-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: Array.from({ length: 20 }, (_, index) => ({
      rowId: `seed-${index + 1}`,
      imageUrl: `https://example.com/${index + 1}.png`,
      changeInstruction: `Đổi mẫu ${index + 1}.`,
    })),
    intervalSeconds: 15,
    options: {
      autoResumeInterrupted: true,
      failedJobRetryMaxAttempts: 2,
      autoResumeInterruptedMaxAttempts: 20,
    },
  });

  for (let index = 1; index <= 4; index += 1) {
    const job = service.claimNext();
    assert.equal(job.sequence.index, index);
    service.updateJob(job.jobId, { status: "SUBMITTED", message: "Đã gửi" });
    service.updateJob(job.jobId, {
      status: "COMPLETED",
      message: "Đã có output",
      outputs: [{ rowId: `seed-${index}`, imageUrl: `https://example.com/out-${index}.png` }],
    });
    clock += 16_000;
  }

  const fifth = service.claimNext();
  assert.equal(fifth.sequence.index, 5);
  for (let dispatch = 0; dispatch < 3; dispatch += 1) {
    service.updateJob(fifth.jobId, { status: "SUBMITTED", message: "Đã gửi" });
    service.updateJob(fifth.jobId, {
      status: "FAILED",
      message: "Bodong báo lỗi không có output",
      error: "Bodong báo lỗi không có output",
    });
    if (dispatch < 2) {
      clock += 46_000;
      assert.equal(service.claimNext().jobId, fifth.jobId);
    }
  }

  const afterFailure = service.getBatch(batch.batchId);
  assert.equal(afterFailure.jobs[4].status, "SKIPPED");
  assert.equal(afterFailure.jobs[4].interruptionRecovery.attempts, 2);
  assert.equal(afterFailure.jobs[4].interruptionRecovery.maxAttempts, 2);
  assert.equal(afterFailure.jobs[4].interruptionRecovery.batchAttempts, 2);
  assert.equal(afterFailure.jobs[5].status, "QUEUED");
  clock += 16_000;
  assert.equal(service.claimNext().sequence.index, 6);
});

test("keeps a multi-seed queue but releases Redesign HD jobs one at a time", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-sequential-"));
  let clock = Date.parse("2026-07-29T10:00:00.000Z");
  const service = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  const rows = [1, 2, 3].map((index) => ({
    imageUrl: `https://example.com/${index}.jpg`,
    changeInstruction: `Instruction ${index}`,
    title: `Seed ${index}`,
  }));
  const batch = service.createSequentialBatch({ mode: "bulk_hd", rows, autoRun: true, intervalSeconds: 30 });
  assert.equal(batch.status, "QUEUED");
  assert.equal(batch.mode, "single_hd");
  assert.equal(batch.progress.total, 3);
  assert.deepEqual(batch.jobs.map((job) => job.index), [1, 2, 3]);

  const first = service.claimNext();
  assert.equal(first.mode, "single_hd");
  assert.equal(first.rows.length, 1);
  assert.equal(first.sequence.index, 1);
  assert.equal(service.claimNext(), null);

  service.updateJob(first.jobId, { status: "SUBMITTED", message: "sent", progress: { completed: 1 } });
  assert.equal(service.claimNext(), null);
  clock += 30_000;
  assert.equal(service.claimNext(), null);
  service.updateJob(first.jobId, { status: "COMPLETED", message: "result received", progress: { completed: 1 }, outputs: [{ imageUrl: "https://example.com/out-1.png" }] });
  assert.equal(service.claimNext(), null);
  clock += 30_000;
  const second = service.claimNext();
  assert.equal(second.sequence.index, 2);
  service.updateJob(second.jobId, { status: "FAILED", message: "Bodong busy", error: "busy" });
  assert.equal(service.claimNext(), null);
  const failed = service.getBatch(batch.batchId);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.progress.submitted, 1);
  assert.equal(failed.progress.completed, 1);
  assert.equal(failed.progress.failed, 1);
});

test("a sequential batch is complete only after every Bodong result is confirmed", () => {
  let clock = Date.parse("2026-07-29T10:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-seq-completion-")),
    now: () => new Date(clock).toISOString(),
  });
  const rows = [1, 2].map((index) => ({ imageUrl: `https://example.com/${index}.jpg`, changeInstruction: `Instruction ${index}` }));
  const batch = service.createSequentialBatch({ rows, autoRun: true, intervalSeconds: 15 });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "clicked create" });
  assert.equal(service.getBatch(batch.batchId).status, "RUNNING");
  assert.equal(service.getBatch(batch.batchId).progress.completed, 0);
  clock += 60_000;
  assert.equal(service.claimNext(), null);
  service.updateJob(first.jobId, { status: "COMPLETED", message: "result received", outputs: [{ imageUrl: "https://example.com/out-1.png" }] });
  clock += 15_000;
  const second = service.claimNext();
  service.updateJob(second.jobId, { status: "SUBMITTED", message: "clicked create" });
  assert.equal(service.getBatch(batch.batchId).status, "RUNNING");
  service.updateJob(second.jobId, { status: "COMPLETED", message: "result received", outputs: [{ imageUrl: "https://example.com/out-2.png" }] });
  assert.equal(service.getBatch(batch.batchId).status, "COMPLETED");
});

test("does not release the next sequential seed when Bodong reports zero captured outputs", () => {
  let clock = Date.parse("2026-07-29T10:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-zero-output-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/1.jpg", changeInstruction: "One" },
      { imageUrl: "https://example.com/2.jpg", changeInstruction: "Two" },
    ],
    autoRun: true,
    intervalSeconds: 15,
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "clicked create" });
  const held = service.updateJob(first.jobId, { status: "COMPLETED", outputs: [], progress: { completed: 1 } });
  assert.equal(held.status, "SUBMITTED");
  assert.match(held.message, /tạm dừng an toàn/);
  clock += 60_000;
  assert.equal(service.claimNext(), null);
  assert.equal(service.getBatch(batch.batchId).progress.current, 1);
});

test("sequential single requires auto run and at least two rows", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-seq-validation-")) });
  const rows = [
    { imageUrl: "https://example.com/1.jpg", changeInstruction: "One" },
    { imageUrl: "https://example.com/2.jpg", changeInstruction: "Two" },
  ];
  assert.throws(() => service.createSequentialBatch({ rows: rows.slice(0, 1), autoRun: true }), /at least 2/);
  assert.throws(() => service.createSequentialBatch({ rows, autoRun: false }), /requires Auto Run/);
});

test("runs promptless Redesign Style rows sequentially with one shared Studio option", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-style-seq-")) });
  const rows = [
    { imageUrl: "https://example.com/1.jpg", title: "One" },
    { imageUrl: "https://example.com/2.jpg", title: "Two" },
  ];
  const batch = service.createSequentialBatch({
    mode: "redesign_style",
    rows,
    options: { studioType: "Phong cách", studioValue: "Groovy 70s" },
    autoRun: true,
  });
  const first = service.claimNext();
  assert.equal(batch.mode, "redesign_style");
  assert.equal(first.mode, "redesign_style");
  assert.equal(first.rows[0].changeInstruction, "");
  assert.equal(first.options.studioType, "Phong cách");
  assert.equal(first.options.studioValue, "Groovy 70s");
});

test("runs one seed as sequential Auto variants with per-job similarity", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-auto-variants-")) });
  const rows = [80, 75, 70].map((similarity) => ({
    rowId: `variant-${similarity}`,
    imageUrl: "https://example.com/seed.jpg",
    variantSeriesMode: "redesign_auto",
    variantValue: `${similarity}%`,
    variantLabel: `Bám sát ${similarity}%`,
    bodongOptions: { similarity },
  }));
  const batch = service.createSequentialBatch({ mode: "redesign_auto", rows, options: { similarity: 55 }, autoRun: true });
  assert.deepEqual(batch.jobs.map((job) => job.options.similarity), [80, 75, 70]);
  assert.deepEqual(batch.jobs.map((job) => job.rows[0].variantValue), ["80%", "75%", "70%"]);
  assert.equal(service.claimNext().options.similarity, 80);
});

test("runs accumulated Auto variant groups from multiple candidates with row-specific settings", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-multi-auto-variants-")) });
  const rows = [
    { candidateId: "cand_a", rowId: "a-80", imageUrl: "https://example.com/a.jpg", variantSeriesMode: "redesign_auto", bodongOptions: { similarity: 80 } },
    { candidateId: "cand_a", rowId: "a-60", imageUrl: "https://example.com/a.jpg", variantSeriesMode: "redesign_auto", bodongOptions: { similarity: 60 } },
    { candidateId: "cand_b", rowId: "b-75", imageUrl: "https://example.com/b.jpg", variantSeriesMode: "redesign_auto", bodongOptions: { similarity: 75 } },
    { candidateId: "cand_b", rowId: "b-55", imageUrl: "https://example.com/b.jpg", variantSeriesMode: "redesign_auto", bodongOptions: { similarity: 55 } },
  ];
  const batch = service.createSequentialBatch({ mode: "redesign_auto", rows, options: { similarity: 50 }, autoRun: true });
  assert.deepEqual(batch.jobs.map((job) => job.rows[0].candidateId), ["cand_a", "cand_a", "cand_b", "cand_b"]);
  assert.deepEqual(batch.jobs.map((job) => job.options.similarity), [80, 60, 75, 55]);
});

test("runs one seed as sequential Style variants with per-job Studio value", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-style-variants-")) });
  const rows = ["Groovy 70s", "Cartoon"].map((studioValue) => ({
    rowId: `variant-${studioValue}`,
    imageUrl: "https://example.com/seed.jpg",
    variantSeriesMode: "redesign_style",
    bodongOptions: { studioType: "Phong cách", studioValue },
  }));
  const batch = service.createSequentialBatch({ mode: "redesign_style", rows, options: { studioValue: "Retro Vintage" }, autoRun: true });
  assert.deepEqual(batch.jobs.map((job) => job.options.studioValue), ["Groovy 70s", "Cartoon"]);
  assert.equal(service.claimNext().options.studioValue, "Groovy 70s");
});

test("maps a selected bulk mode back to its single counterpart for sequential dispatch", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-cloner-seq-")) });
  const rows = [
    { imageUrl: "https://example.com/1.jpg" },
    { imageUrl: "https://example.com/2.jpg" },
  ];
  const batch = service.createSequentialBatch({ mode: "bulk_cloner_hd", rows, autoRun: true });
  assert.equal(batch.mode, "cloner_hd");
  assert.equal(service.claimNext().mode, "cloner_hd");
});

test("a late Bodong failure blocks already scheduled sequential jobs", () => {
  let clock = Date.parse("2026-07-29T10:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-seq-late-failure-")),
    now: () => new Date(clock).toISOString(),
  });
  const rows = [1, 2].map((index) => ({ imageUrl: `https://example.com/${index}.jpg`, changeInstruction: `Instruction ${index}` }));
  const batch = service.createSequentialBatch({ rows, autoRun: true, intervalSeconds: 15 });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "clicked create" });
  service.updateJob(first.jobId, { status: "FAILED", message: "image unavailable", error: "image unavailable" });
  clock += 60_000;
  assert.equal(service.claimNext(), null);
  const failedBatch = service.getBatch(batch.batchId);
  assert.equal(failedBatch.status, "FAILED");
  assert.equal(failedBatch.jobs[1].status, "CANCELLED");
  assert.equal(service.clearBatchReview(batch.batchId).cleared, true);
});

test("clears review for a legacy failed batch whose blocked rows were left queued", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-legacy-failed-clear-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "FAILED", message: "Bodong interrupted" });
  const storedPath = join(directory, "bodong-bridge", "jobs.json");
  const stored = JSON.parse(readFileSync(storedPath, "utf8"));
  const blocked = stored.jobs.find((job) => job.batchId === batch.batchId && job.sequence.index === 2);
  blocked.status = "QUEUED";
  blocked.sequence.notBefore = null;
  writeFileSync(storedPath, JSON.stringify(stored));

  const restarted = new BodongJobService({ baseDirectory: directory });
  const result = restarted.clearBatchReview(batch.batchId);
  assert.equal(result.cleared, true);
  assert.equal(restarted.getBatch(batch.batchId).jobs[1].status, "CANCELLED");
});

test("restart revokes an old timer when the previous sequential seed is only submitted", () => {
  let clock = Date.parse("2026-07-29T10:00:00.000Z");
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-seq-old-timer-"));
  const service = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  const rows = [1, 2].map((index) => ({ imageUrl: `https://example.com/${index}.jpg`, changeInstruction: `Instruction ${index}` }));
  const batch = service.createSequentialBatch({ rows, autoRun: true, intervalSeconds: 15 });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "clicked create" });
  const stored = JSON.parse(readFileSync(join(directory, "bodong-bridge", "jobs.json"), "utf8"));
  const second = stored.jobs.find((job) => job.batchId === batch.batchId && job.sequence.index === 2);
  second.sequence.notBefore = new Date(clock + 15_000).toISOString();
  writeFileSync(join(directory, "bodong-bridge", "jobs.json"), JSON.stringify(stored));

  clock += 60_000;
  const restarted = new BodongJobService({ baseDirectory: directory, now: () => new Date(clock).toISOString() });
  assert.equal(restarted.claimNext(), null);
  assert.match(restarted.getBatch(batch.batchId).jobs[1].message, /Đang khóa mẫu 2\/2/);
});

test("stores captured Bodong outputs as attempts and persists Vision QA", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-output-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const job = service.createJob({
    runId: "run-1",
    mode: "single_hd",
    options: { autoRetryQa: true },
    rows: [{
      rowId: "row-1",
      candidateId: "candidate-1",
      directionId: "direction-1",
      imageUrl: "https://example.com/input.png",
      changeInstruction: "Thay con ếch bằng Bulldog.",
      expectedQuote: "SAGGING BUT STILL GAGGING",
      semanticCore: "Lão hóa đối lập thái độ táo bạo",
      semanticLocks: ["hàm chảy xệ", "thái độ bất cần"],
    }],
  });
  const completed = service.updateJob(job.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "row-1", imageUrl: "https://example.com/output.png" }],
    progress: { completed: 1 },
  });
  assert.equal(completed.attempts.length, 1);
  assert.equal(completed.attempts[0].attemptNumber, 1);
  assert.equal(completed.attempts[0].qaStatus, "PENDING");
  service.markQaRunning(job.jobId);
  const reviewed = service.applyQaResults(job.jobId, {
    assessments: [{
      attemptId: completed.attempts[0].attemptId,
      qa: { verdict: "PASS", retryAction: "NONE", scores: { textIntegrity: 1 } },
    }],
  });
  assert.equal(reviewed.qaStatus, "COMPLETED");
  assert.equal(reviewed.qaSummary.byVerdict.PASS, 1);
  assert.equal(new BodongJobService({ baseDirectory: directory }).getJob(job.jobId).attempts[0].qa.verdict, "PASS");
});

test("deleting a run removes only its Bodong jobs, batches, and output reviews", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-run-delete-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const first = service.createJob({
    runId: "run-a",
    rows: [{ rowId: "a", imageUrl: "https://example.com/a.png", changeInstruction: "Đổi style A." }],
  });
  service.updateJob(first.jobId, { status: "COMPLETED", outputs: [{ imageUrl: "https://example.com/a-output.png" }] });
  const second = service.createSequentialBatch({
    runId: "run-b",
    rows: [
      { rowId: "b1", imageUrl: "https://example.com/b1.png", changeInstruction: "Đổi style B1." },
      { rowId: "b2", imageUrl: "https://example.com/b2.png", changeInstruction: "Đổi style B2." },
    ],
  });
  assert.equal(second.runId, "run-b");
  assert.ok(second.jobs.every((job) => job.runId === "run-b"));

  const removed = service.deleteRunData("run-a");
  assert.deepEqual(removed, { jobsRemoved: 1, batchesRemoved: 0, attemptsRemoved: 1 });
  assert.throws(() => service.getJob(first.jobId), /not found/i);
  assert.equal(service.getBatch(second.batchId).jobs.length, 2);
  assert.equal(new BodongJobService({ baseDirectory: directory }).getBatch(second.batchId).jobs.length, 2);
});

test("finds a captured output attempt for direct folder downloads", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-attempt-image-")) });
  const job = service.createJob({ rows: [{ rowId: "row", imageUrl: "https://example.com/input.png", changeInstruction: "Đổi style." }] });
  const completed = service.updateJob(job.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "row", imageUrl: "https://example.com/output.png" }],
  });
  const attempt = service.getAttempt(completed.attempts[0].attemptId);
  assert.equal(attempt.imageUrl, "https://example.com/output.png");
  assert.throws(() => service.getAttempt("not-an-id"), /Invalid/);
});

test("reattaches an output found later in Bodong assets to a skipped historical job", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-late-asset-")) });
  const created = service.createJob({
    autoRun: true,
    options: { autoRetryQa: true },
    rows: [{ rowId: "late-row", imageUrl: "https://example.com/input.png", changeInstruction: "Đổi số." }],
  });
  const jobsPath = service.jobsPath;
  const stored = JSON.parse(readFileSync(jobsPath, "utf8"));
  stored.jobs[0].status = "SKIPPED";
  writeFileSync(jobsPath, JSON.stringify(stored, null, 2));
  const reloaded = new BodongJobService({ baseDirectory: service.baseDirectory });
  const restored = reloaded.attachRecoveredOutputs(created.jobId, {
    outputs: [{ rowId: "late-row", imageUrl: "https://example.com/recovered.png" }],
  });
  assert.equal(restored.status, "COMPLETED");
  assert.equal(restored.attempts.length, 1);
  assert.equal(restored.attempts[0].imageUrl, "https://example.com/recovered.png");
  assert.equal(restored.interruptionRecovery.status, "RECOVERED_FROM_ASSETS");
  assert.equal(restored.qaStatus, "PENDING");
  assert.equal(restored.recoveredOutputReviewOnly, true);

  const finalizedAgain = reloaded.attachRecoveredOutputs(created.jobId, {
    outputs: [{ rowId: "late-row", imageUrl: "https://example.com/recovered.png" }],
  });
  assert.equal(finalizedAgain.status, "COMPLETED");
  assert.equal(finalizedAgain.attempts.length, 1);
  reloaded.markQaRunning(created.jobId);
  const reviewed = reloaded.applyQaResults(created.jobId, { assessments: [{
    attemptId: finalizedAgain.attempts[0].attemptId,
    qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT", issues: { text: ["sai chữ"] } },
  }] });
  assert.equal(reviewed.status, "COMPLETED");
  assert.equal(reviewed.autoRetryState.status, "MANUAL_REQUIRED");
  assert.equal(reviewed.autoRetryState.reason, "RECOVERED_OUTPUT_REVIEW");

  const removed = reloaded.removeRecoveredOutput(created.jobId, { imageUrl: "https://example.com/recovered.png" });
  assert.equal(removed.attempts.length, 0);
  assert.equal(removed.qaStatus, "WAITING_OUTPUT");
});

test("reconciles late and multiple Bodong asset outputs into their sequential time windows", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-inventory-"));
  const now = () => "2026-09-04T05:30:00.000Z";
  const service = new BodongJobService({ baseDirectory: directory, now });
  const batch = service.createSequentialBatch({
    runId: "run-inventory",
    rows: [
      { rowId: "row-1", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi số một." },
      { rowId: "row-2", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi số hai." },
    ],
  });
  const stored = JSON.parse(readFileSync(service.jobsPath, "utf8"));
  for (const job of stored.jobs.filter((item) => item.batchId === batch.batchId)) {
    const submittedAt = job.sequence.index === 1 ? "2026-09-04T05:01:00.000Z" : "2026-09-04T05:10:00.000Z";
    job.status = job.sequence.index === 1 ? "SKIPPED" : "COMPLETED";
    job.completedAt = "2026-09-04T05:20:00.000Z";
    job.updatedAt = job.completedAt;
    job.history.push({ status: "SUBMITTED", at: submittedAt, message: "submitted" });
  }
  writeFileSync(service.jobsPath, JSON.stringify(stored, null, 2));
  const reloaded = new BodongJobService({ baseDirectory: directory, now });
  const firstUrl = "https://cdn.example.com/storage/v1/object/public/cloner-results/1788498300000-first.png";
  const secondUrl = "https://cdn.example.com/storage/v1/render/image/public/cloner-results/1788498900000-second.png?width=500";
  const secondVariantUrl = "https://cdn.example.com/storage/v1/object/public/cloner-results/1788498960000-second-variant.png";
  const redesignedStyleUrl = "https://cdn.example.com/storage/v1/render/image/public/uploaded-images/redesign-style-results/1788498980000-style.webp?width=400";
  const result = reloaded.reconcileAssetInventory({ outputs: [firstUrl, secondUrl, secondVariantUrl, redesignedStyleUrl] });
  assert.equal(result.attached, 4);
  assert.equal(result.affectedJobIds.length, 2);
  const updated = reloaded.getBatch(batch.batchId);
  assert.equal(updated.jobs[0].status, "COMPLETED");
  assert.equal(updated.jobs[0].attempts.length, 1);
  assert.equal(updated.jobs[0].interruptionRecovery.status, "RECOVERED_FROM_ASSET_INVENTORY");
  assert.equal(updated.jobs[1].attempts.length, 3);
  assert.ok(updated.jobs.flatMap((job) => job.attempts).every((attempt) => attempt.qaStatus === "NOT_REQUIRED"));
  assert.equal(updated.jobs[1].attempts[0].imageUrl.includes("/object/public/"), true);

  const firstAlias = firstUrl.replace("https://cdn.example.com/storage/v1/object/public", "https://another-cdn.example.com/storage/v1/render/image/public");
  const duplicate = reloaded.reconcileAssetInventory({ outputs: [firstAlias, secondUrl, secondVariantUrl, redesignedStyleUrl] });
  assert.equal(duplicate.attached, 0);
  assert.equal(duplicate.duplicates, 4);
});

test("limits a direction to three attempts: same prompt, repair prompt, then stop", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-repeat-")) });
  const row = {
    rowId: "row",
    candidateId: "candidate",
    directionId: "direction",
    imageUrl: "https://example.com/input.png",
    changeInstruction: "Thay subject nhưng giữ quote.",
    expectedQuote: "SAGGING BUT STILL GAGGING",
  };
  const first = service.createJob({ rows: [row] });
  let result = service.updateJob(first.jobId, { status: "COMPLETED", outputs: [{ rowId: "row", imageUrl: "https://example.com/out-1.png" }] });
  service.markQaRunning(first.jobId);
  service.applyQaResults(first.jobId, { assessments: [{ attemptId: result.attempts[0].attemptId, qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT", repairPrompt: null } }] });

  const second = service.createJob({ rows: [{ ...row, rowId: "row-2" }] });
  result = service.updateJob(second.jobId, { status: "COMPLETED", outputs: [{ rowId: "row-2", imageUrl: "https://example.com/out-2.png" }] });
  service.markQaRunning(second.jobId);
  const reviewed = service.applyQaResults(second.jobId, { assessments: [{ attemptId: result.attempts[0].attemptId, qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT", repairPrompt: null } }] });
  assert.equal(reviewed.attempts[0].qa.retryAction, "REPAIR_PROMPT");
  assert.match(reviewed.attempts[0].qa.repairPrompt, /đúng một lần/);
  assert.equal(reviewed.attempts[0].qa.retryPolicy.stage, "RETRY_REPAIR_PROMPT");

  const third = service.createJob({ rows: [{ ...row, rowId: "row-3" }] });
  result = service.updateJob(third.jobId, { status: "COMPLETED", outputs: [{ rowId: "row-3", imageUrl: "https://example.com/out-3.png" }] });
  service.markQaRunning(third.jobId);
  const stopped = service.applyQaResults(third.jobId, { assessments: [{ attemptId: result.attempts[0].attemptId, qa: { verdict: "RETRY_TEXT", retryAction: "REPAIR_PROMPT", repairPrompt: "Thử tiếp." } }] });
  assert.equal(stopped.attempts[0].attemptNumber, 3);
  assert.equal(stopped.attempts[0].qa.retryAction, "STOP_REVIEW");
  assert.equal(stopped.attempts[0].qa.repairPrompt, null);
  assert.equal(stopped.attempts[0].qa.retryPolicy.stage, "CHANGE_ROUTE_OR_STOP");
  assert.equal(stopped.attempts[0].qa.retryPolicy.remaining, 0);
});

test("automatically retries every failed output and reruns Vision QA up to three attempts", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-auto-retry-")) });
  const job = service.createJob({
    autoRun: true,
    options: { autoRetryQa: true },
    rows: [{
      rowId: "row-auto",
      candidateId: "candidate-auto",
      directionId: "direction-auto",
      imageUrl: "https://example.com/input.png",
      changeInstruction: "Thay chủ thể nhưng giữ nguyên câu chữ.",
      expectedQuote: "SAGGING BUT STILL GAGGING",
      semanticCore: "Già đi nhưng vẫn táo bạo",
    }],
  });

  service.claimNext();
  service.updateJob(job.jobId, { status: "SUBMITTED", message: "sent 1" });
  let captured = service.updateJob(job.jobId, { status: "COMPLETED", outputs: [{ rowId: "row-auto", imageUrl: "https://example.com/out-1.png" }] });
  assert.equal(captured.status, "COMPLETED");
  service.markQaRunning(job.jobId);
  let reviewed = service.applyQaResults(job.jobId, { assessments: [{
    attemptId: captured.attempts[0].attemptId,
    qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT", scores: { textIntegrity: 0.4 }, issues: { text: ["sai chữ"] } },
  }] });
  assert.equal(reviewed.status, "QUEUED");
  assert.equal(reviewed.autoRetryState.nextAttempt, 2);
  assert.equal(reviewed.autoRetryState.inputSource, "ORIGINAL");
  assert.equal(reviewed.rows[0].retryImageUrl, null);
  assert.equal(reviewed.rows[0].changeInstruction, reviewed.rows[0].originalChangeInstruction);

  assert.equal(service.claimNext().jobId, job.jobId);
  service.updateJob(job.jobId, { status: "SUBMITTED", message: "sent 2" });
  captured = service.updateJob(job.jobId, { status: "COMPLETED", outputs: [{ rowId: "row-auto", imageUrl: "https://example.com/out-2.png" }] });
  assert.equal(captured.attempts.at(-1).attemptNumber, 2);
  service.markQaRunning(job.jobId);
  reviewed = service.applyQaResults(job.jobId, { assessments: [{
    attemptId: captured.attempts.at(-1).attemptId,
    qa: {
      verdict: "RETRY_COMPOSITION",
      retryAction: "REPAIR_PROMPT",
      repairPrompt: "Cân lại bố cục.",
      scores: { textIntegrity: 0.95, semanticIntegrity: 0.9, mutationCompliance: 0.8, compositionQuality: 0.5 },
      issues: { text: [], semantic: [], composition: ["khoảng cách chưa đều"], mutation: [] },
    },
  }] });
  assert.equal(reviewed.status, "QUEUED");
  assert.equal(reviewed.autoRetryState.nextAttempt, 3);
  assert.equal(reviewed.autoRetryState.inputSource, "OUTPUT");
  assert.equal(reviewed.rows[0].retryImageUrl, "https://example.com/out-2.png");
  assert.match(reviewed.rows[0].changeInstruction, /Chỉ chỉnh sửa cục bộ/);

  assert.equal(service.claimNext().jobId, job.jobId);
  service.updateJob(job.jobId, { status: "SUBMITTED", message: "sent 3" });
  captured = service.updateJob(job.jobId, { status: "COMPLETED", outputs: [{ rowId: "row-auto", imageUrl: "https://example.com/out-3.png" }] });
  assert.equal(captured.attempts.at(-1).attemptNumber, 3);
  service.markQaRunning(job.jobId);
  reviewed = service.applyQaResults(job.jobId, { assessments: [{
    attemptId: captured.attempts.at(-1).attemptId,
    qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT", scores: { textIntegrity: 0.4 }, issues: { text: ["vẫn sai chữ"] } },
  }] });
  assert.equal(reviewed.status, "COMPLETED");
  assert.equal(reviewed.autoRetryState.status, "TERMINAL");
  assert.equal(reviewed.attempts.at(-1).qa.retryAction, "STOP_REVIEW");
  assert.equal(reviewed.attempts.length, 3);
});

test("uses the saved Vision QA attempt limit for a newly created job", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-custom-qa-limit-")) });
  const job = service.createJob({
    autoRun: true,
    options: { autoRetryQa: true, autoRetryQaMaxAttempts: 5 },
    rows: [{ rowId: "custom-limit", imageUrl: "https://example.com/input.png", changeInstruction: "Đổi style." }],
  });
  service.claimNext();
  const captured = service.updateJob(job.jobId, { status: "COMPLETED", outputs: [{ rowId: "custom-limit", imageUrl: "https://example.com/output.png" }] });
  service.markQaRunning(job.jobId);
  const reviewed = service.applyQaResults(job.jobId, { assessments: [{
    attemptId: captured.attempts[0].attemptId,
    qa: { verdict: "RETRY_TEXT", retryAction: "SAME_PROMPT", issues: { text: ["sai chữ"] } },
  }] });
  assert.equal(reviewed.attempts[0].qa.retryPolicy.maxAttempts, 5);
  assert.equal(reviewed.attempts[0].qa.retryPolicy.remaining, 4);
  assert.equal(reviewed.autoRetryState.nextAttempt, 2);
});

test("clone retries use anti-clone repair from the source and switch away from Redesign HD on attempt three", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-clone-escalation-")) });
  const job = service.createJob({
    mode: "single_hd",
    autoRun: true,
    options: { autoRetryQa: true },
    rows: [{
      rowId: "clone-auto",
      candidateId: "clone-auto-candidate",
      directionId: "clone-auto-direction",
      routeType: "STYLE_TRANSLATION",
      imageUrl: "https://example.com/source.png",
      changeInstruction: "Dựng lại bằng silhouette hoạt hình mới và hệ nét khác rõ nguồn.",
    }],
  });

  const reviewClone = (captured) => service.applyQaResults(job.jobId, { assessments: [{
    attemptId: captured.attempts.at(-1).attemptId,
    qa: {
      verdict: "RETRY_COMPOSITION",
      retryAction: "REPAIR_PROMPT",
      cloneDetected: true,
      cloneReason: "Output sao chép mẫu nguồn.",
      scores: { textIntegrity: 1, semanticIntegrity: 1, mutationCompliance: 0.35, compositionQuality: 0.8, aestheticQuality: 0.8 },
      issues: { text: [], semantic: [], composition: [], mutation: ["Output sao chép mẫu nguồn"] },
    },
  }] });

  service.claimNext();
  let captured = service.updateJob(job.jobId, { status: "COMPLETED", outputs: [{ rowId: "clone-auto", imageUrl: "https://example.com/clone-1.png" }] });
  service.markQaRunning(job.jobId);
  let reviewed = reviewClone(captured);
  assert.equal(reviewed.status, "QUEUED");
  assert.equal(reviewed.mode, "single_hd");
  assert.equal(reviewed.autoRetryState.inputSource, "ORIGINAL");
  assert.equal(reviewed.attempts[0].qa.retryPolicy.stage, "RETRY_ANTI_CLONE");

  service.claimNext();
  captured = service.updateJob(job.jobId, { status: "COMPLETED", outputs: [{ rowId: "clone-auto", imageUrl: "https://example.com/clone-2.png" }] });
  service.markQaRunning(job.jobId);
  reviewed = reviewClone(captured);
  assert.equal(reviewed.status, "QUEUED");
  assert.equal(reviewed.mode, "redesign");
  assert.equal(reviewed.autoRetryState.previousMode, "single_hd");
  assert.equal(reviewed.autoRetryState.inputSource, "ORIGINAL");
  assert.match(reviewed.message, /đổi mode Redesign HD → Redesign/iu);
});

test("resumes a failed sequential batch from an existing output that is recalibrated as PASS", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-resume-existing-output-")) });
  const batch = service.createSequentialBatch({
    rows: [1, 2, 3].map((index) => ({
      rowId: `resume-${index}`,
      candidateId: `candidate-${index}`,
      directionId: `direction-${index}`,
      routeType: "STYLE_TRANSLATION",
      imageUrl: `https://example.com/${index}.png`,
      changeInstruction: "Chuyển sang style mới với silhouette và hệ nét khác nguồn.",
    })),
    options: { autoRetryQa: true },
    autoRun: true,
  });
  const firstId = batch.jobs[0].jobId;
  service.claimNext();
  let completed = service.updateJob(firstId, { status: "COMPLETED", outputs: [{ rowId: "resume-1", imageUrl: "https://example.com/output-1.png" }] });
  service.markQaRunning(firstId);
  service.applyQaResults(firstId, { assessments: [{
    attemptId: completed.attempts[0].attemptId,
    qa: {
      verdict: "RETRY_COMPOSITION",
      retryAction: "REPAIR_PROMPT",
      cloneDetected: true,
      cloneReason: "Output sao chép hoặc chỉ thay đổi rất nhẹ so với hình thức của mẫu nguồn.",
      scores: { textIntegrity: 1, semanticIntegrity: 1, mutationCompliance: 0.35, sourceSimilarity: 0.2, structuralDifference: 0.8, styleDifference: 0.7, compositionQuality: 0.8, aestheticQuality: 0.8 },
      issues: { text: [], semantic: [], composition: [], mutation: ["Output sao chép hoặc chỉ thay đổi rất nhẹ so với hình thức của mẫu nguồn."] },
      summary: "Output có thay đổi rõ về style và cấu trúc.",
    },
  }] });
  service.claimNext();
  service.updateJob(firstId, { status: "FAILED", error: "Không tìm thấy output retry mới" });

  let failedBatch = service.getBatch(batch.batchId);
  assert.equal(failedBatch.status, "FAILED");
  assert.equal(failedBatch.progress.current, 1);
  assert.equal(failedBatch.jobs[0].recoverable, true);
  assert.equal(failedBatch.jobs[0].recoveryAction, "RESUME_REMAINING");
  assert.equal(failedBatch.jobs[1].status, "CANCELLED");

  const resumed = service.recoverInterruptedJob(firstId);
  assert.equal(resumed.status, "COMPLETED");
  assert.equal(resumed.attempts.length, 1);
  assert.equal(resumed.attempts[0].effectiveQa.verdict, "PASS");
  failedBatch = service.getBatch(batch.batchId);
  assert.equal(failedBatch.status, "RUNNING");
  assert.equal(failedBatch.progress.completed, 1);
  assert.equal(failedBatch.progress.current, 2);
  assert.equal(failedBatch.jobs[1].status, "QUEUED");
  assert.ok(failedBatch.jobs[1].sequence?.notBefore ?? failedBatch.jobs[1].message.includes("Chờ đến"));
  assert.equal(failedBatch.jobs[2].status, "QUEUED");
  assert.equal(failedBatch.jobs[2].attempts.length, 0);
});

test("releases the next sequential seed as soon as Bodong output is captured", () => {
  let clock = Date.parse("2026-08-01T08:00:00.000Z");
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-auto-retry-sequence-")),
    now: () => new Date(clock).toISOString(),
  });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "row-1", imageUrl: "https://example.com/1.png", changeInstruction: "One" },
      { rowId: "row-2", imageUrl: "https://example.com/2.png", changeInstruction: "Two" },
    ],
    options: { autoRetryQa: true },
    autoRun: true,
    intervalSeconds: 15,
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, { status: "SUBMITTED", message: "sent" });
  const completed = service.updateJob(first.jobId, { status: "COMPLETED", outputs: [{ rowId: "row-1", imageUrl: "https://example.com/pass.png" }] });
  clock += 60_000;
  assert.equal(completed.attempts.length, 1);
  assert.equal(service.claimNext().sequence.index, 2);
  assert.equal(service.getBatch(batch.batchId).progress.completed, 1);
});

test("persists manual output feedback and requires a corrected verdict for disagreement", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-feedback-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const job = service.createJob({
    rows: [{
      rowId: "row",
      candidateId: "candidate",
      directionId: "direction",
      imageUrl: "https://example.com/input.png",
      changeInstruction: "Thay con ếch bằng Bulldog.",
    }],
  });
  const completed = service.updateJob(job.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "row", imageUrl: "https://example.com/output.png" }],
  });
  const attemptId = completed.attempts[0].attemptId;

  assert.throws(
    () => service.saveAttemptFeedback(job.jobId, attemptId, { decision: "WRONG_VERDICT" }),
    /Corrected verdict is required/,
  );

  const updated = service.saveAttemptFeedback(job.jobId, attemptId, {
    decision: "WRONG_ERROR_TYPE",
    correctedVerdict: "RETRY_COMPOSITION",
    note: "Chữ đúng nhưng bố cục quá rối.",
  });
  assert.deepEqual(updated.attempts[0].feedback, {
    decision: "WRONG_ERROR_TYPE",
    correctedVerdict: "RETRY_COMPOSITION",
    note: "Chữ đúng nhưng bố cục quá rối.",
    createdAt: updated.attempts[0].feedback.createdAt,
    updatedAt: updated.attempts[0].feedback.updatedAt,
  });

  const reloaded = new BodongJobService({ baseDirectory: directory }).getJob(job.jobId);
  assert.equal(reloaded.attempts[0].feedback.correctedVerdict, "RETRY_COMPOSITION");
  assert.equal(reloaded.attempts[0].feedback.note, "Chữ đúng nhưng bố cục quá rối.");
  assert.equal(reloaded.attempts[0].qa, null);
});

test("manual verdict correction becomes the effective retry decision without overwriting Vision QA", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-effective-feedback-")) });
  const job = service.createJob({
    rows: [{
      rowId: "row",
      candidateId: "candidate",
      directionId: "direction",
      imageUrl: "https://example.com/input.png",
      changeInstruction: "Giữ quote và thay subject.",
    }],
  });
  let completed = service.updateJob(job.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "row", imageUrl: "https://example.com/output.png" }],
  });
  service.markQaRunning(job.jobId);
  completed = service.applyQaResults(job.jobId, {
    assessments: [{
      attemptId: completed.attempts[0].attemptId,
      qa: { verdict: "PASS", retryAction: "NONE", repairPrompt: null },
    }],
  });
  const corrected = service.saveAttemptFeedback(job.jobId, completed.attempts[0].attemptId, {
    decision: "WRONG_VERDICT",
    correctedVerdict: "RETRY_COMPOSITION",
    note: "Bố cục thực tế chưa đạt.",
  });
  assert.equal(corrected.attempts[0].qa.verdict, "PASS");
  assert.equal(corrected.attempts[0].effectiveQa.verdict, "RETRY_COMPOSITION");
  assert.equal(corrected.attempts[0].effectiveQa.retryAction, "SAME_PROMPT");
  assert.equal(corrected.attempts[0].effectiveQa.retryPolicy.stage, "RETRY_SAME_PROMPT");
});

test("clears persisted Output Review without deleting the Bodong job or its input rows", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-clear-review-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const job = service.createJob({
    rows: [{ rowId: "row", imageUrl: "https://example.com/input.png", changeInstruction: "Đổi subject." }],
  });
  const completed = service.updateJob(job.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "row", imageUrl: "https://example.com/output.png" }],
  });
  assert.equal(completed.attempts.length, 1);
  const result = service.clearJobReview(job.jobId);
  assert.equal(result.cleared, true);

  const reloaded = new BodongJobService({ baseDirectory: directory }).getJob(job.jobId);
  assert.equal(reloaded.status, "COMPLETED");
  assert.equal(reloaded.rows.length, 1);
  assert.equal(reloaded.attempts.length, 0);
  assert.equal(reloaded.qaStatus, "WAITING_OUTPUT");
  assert.equal(reloaded.qaSummary, null);
});

test("preserves a manual retry attempt number after old Output Review was cleared", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-bodong-retry-number-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const original = service.createJob({ rows: [{
    rowId: "candidate:route",
    candidateId: "candidate",
    directionId: "route",
    imageUrl: "https://example.com/input.png",
    changeInstruction: "Đổi subject.",
  }] });
  service.updateJob(original.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "candidate:route", imageUrl: "https://example.com/output-one.png" }],
  });
  service.clearJobReview(original.jobId);

  const retry = service.createJob({ rows: [{
    rowId: "candidate:route:retry:2",
    candidateId: "candidate",
    directionId: "route",
    attemptNumberHint: 2,
    imageUrl: "https://example.com/input.png",
    changeInstruction: "Đổi subject.",
  }] });
  const completed = service.updateJob(retry.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "candidate:route:retry:2", imageUrl: "https://example.com/output-two.png" }],
  });
  assert.equal(completed.attempts[0].attemptNumber, 2);
});

test("refuses to clear Output Review while a Bodong job is active", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-clear-active-")) });
  const job = service.createJob({ rows: [{ imageUrl: "https://example.com/input.png", changeInstruction: "Đổi subject." }] });
  assert.throws(() => service.clearJobReview(job.jobId), /vẫn đang chạy/);
});

test("legacy QA text that admits cloning is exposed as an anti-clone repair retry", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-clone-guard-")) });
  const created = service.createJob({
    mode: "single_hd",
    rows: [{
      rowId: "clone-row",
      candidateId: "clone-candidate",
      directionId: "clone-direction",
      routeType: "STYLE_TRANSLATION",
      imageUrl: "https://example.com/source.png",
      changeInstruction: "Vẽ lại theo một hệ tạo hình mới khác rõ mẫu nguồn.",
    }],
  });
  const completed = service.updateJob(created.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "clone-row", imageUrl: "https://example.com/output.png" }],
  });
  service.applyQaResults(created.jobId, { assessments: [{
    attemptId: completed.attempts[0].attemptId,
    qa: {
      verdict: "PASS",
      retryAction: "NONE",
      scores: { textIntegrity: 1, semanticIntegrity: 1, mutationCompliance: 0.9, compositionQuality: 0.9, aestheticQuality: 0.9 },
      issues: { text: [], semantic: [], composition: [], mutation: ["Sao chép gần như toàn bộ nét vẽ và bố cục từ ảnh gốc"] },
      summary: "Thiết kế gần như y hệt ảnh nguồn.",
    },
  }] });
  const guarded = service.getJob(created.jobId).attempts[0].effectiveQa;
  assert.equal(guarded.verdict, "RETRY_COMPOSITION");
  assert.equal(guarded.retryAction, "REPAIR_PROMPT");
  assert.equal(guarded.retryPolicy.stage, "RETRY_ANTI_CLONE");
  assert.match(guarded.repairPrompt, /Không tạo bản HD/iu);
});

test("stored false clone is recalibrated from strong visual difference metrics", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-false-clone-")) });
  const created = service.createJob({
    mode: "single_hd",
    rows: [{
      rowId: "redesign-row",
      candidateId: "redesign-candidate",
      directionId: "redesign-direction",
      routeType: "STYLE_TRANSLATION",
      imageUrl: "https://example.com/source.png",
      changeInstruction: "Chuyển sang chibi với silhouette và hệ nét mới.",
    }],
  });
  const completed = service.updateJob(created.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "redesign-row", imageUrl: "https://example.com/output.png" }],
  });
  service.applyQaResults(created.jobId, { assessments: [{
    attemptId: completed.attempts[0].attemptId,
    qa: {
      verdict: "RETRY_COMPOSITION",
      retryAction: "REPAIR_PROMPT",
      cloneDetected: true,
      cloneReason: "Output sao chép hoặc chỉ thay đổi rất nhẹ so với hình thức của mẫu nguồn.",
      scores: { textIntegrity: 1, semanticIntegrity: 1, mutationCompliance: 0.35, sourceSimilarity: 0.1, structuralDifference: 0.9, styleDifference: 0.8, compositionQuality: 0.85, aestheticQuality: 0.85 },
      issues: { text: [], semantic: [], composition: [], mutation: ["Không sao chép nét vẽ.", "Output sao chép hoặc chỉ thay đổi rất nhẹ so với hình thức của mẫu nguồn."] },
      summary: "Output đã thay đổi đáng kể về silhouette, phong cách và bố cục.",
    },
  }] });
  const qa = service.getJob(created.jobId).attempts[0].effectiveQa;
  assert.equal(qa.cloneDetected, false);
  assert.equal(qa.verdict, "PASS");
  assert.equal(qa.retryAction, "NONE");
  assert.ok(qa.scores.mutationCompliance >= 0.8);
  assert.equal(qa.calibration.correctedFalseClone, true);
});

test("marks an overdue released job as stalled when Companion has no heartbeat", () => {
  let now = "2026-08-02T00:00:00.000Z";
  const service = new BodongJobService({
    baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-stalled-")),
    now: () => now,
  });
  const batch = service.createSequentialBatch({
    rows: [
      { imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
  });
  assert.equal(batch.stalled, false);

  now = "2026-08-02T00:02:00.000Z";
  const stalled = service.getBatch(batch.batchId);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.jobs[0].stalled, true);
  assert.match(stalled.stalledReason, /heartbeat/);
});

test("cancels a stuck sequential batch and unlocks Output Review cleanup", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-cancel-")) });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
    ],
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "one", imageUrl: "https://example.com/output-one.png" }],
  });

  const cancelled = service.cancelBatch(batch.batchId);
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.jobs[0].status, "COMPLETED");
  assert.equal(cancelled.jobs[1].status, "CANCELLED");
  assert.equal(cancelled.jobs[0].attempts.length, 1);

  const cleared = service.clearBatchReview(batch.batchId);
  assert.equal(cleared.cleared, true);
  assert.equal(service.getBatch(batch.batchId).jobs[0].attempts.length, 0);
});

test("resumes the untouched remainder of a manually cancelled sequential batch", () => {
  const service = new BodongJobService({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-bodong-resume-cancelled-")) });
  const batch = service.createSequentialBatch({
    rows: [
      { rowId: "one", imageUrl: "https://example.com/one.png", changeInstruction: "Đổi style." },
      { rowId: "two", imageUrl: "https://example.com/two.png", changeInstruction: "Đổi layout." },
      { rowId: "three", imageUrl: "https://example.com/three.png", changeInstruction: "Đổi màu." },
    ],
  });
  const first = service.claimNext();
  service.updateJob(first.jobId, {
    status: "COMPLETED",
    outputs: [{ rowId: "one", imageUrl: "https://example.com/output-one.png" }],
  });
  service.cancelBatch(batch.batchId, { reason: "Người dùng dừng do Bodong/Companion bị gián đoạn" });

  let cancelled = service.getBatch(batch.batchId);
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.jobs[1].recoverable, true);
  assert.equal(cancelled.jobs[1].recoveryAction, "RESUME_UNSTARTED");

  const resumed = service.recoverInterruptedJob(cancelled.jobs[1].jobId);
  assert.equal(resumed.status, "QUEUED");
  cancelled = service.getBatch(batch.batchId);
  assert.equal(cancelled.status, "RUNNING");
  assert.equal(cancelled.progress.current, 2);
  assert.equal(cancelled.jobs[0].status, "COMPLETED");
  assert.equal(cancelled.jobs[0].attempts.length, 1);
  assert.equal(cancelled.jobs[1].status, "QUEUED");
  assert.equal(cancelled.jobs[2].status, "QUEUED");
});
