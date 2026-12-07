import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodongJobService } from "../src/integrations/bodong-job-service.js";
import {
  mapRemoteScheduledJob,
  scheduledModeFor,
  scheduledParamsFor,
  validateScheduledAt,
} from "../extension/bodong-scheduled-api.js";

test("maps Idea Radar modes to the verified Bodong scheduled modes", () => {
  assert.equal(scheduledModeFor("single_hd", 1), "redesign_hd");
  assert.equal(scheduledModeFor("single_hd", 3), "bulk_redesign_hd");
  assert.equal(scheduledModeFor("bulk_redesign", 1), "redesign");
  assert.equal(scheduledModeFor("cloner_hd", 8), "cloner_hd");
  assert.throws(() => scheduledModeFor("redesign_style", 2), /chưa được Bodong xác nhận/);
});

test("keeps a separate prompt for every scheduled bulk redesign image", () => {
  const params = scheduledParamsFor({
    mode: "bulk_hd",
    rows: [
      { rowId: "one", changeInstruction: "Thay đổi: đổi thành số 2" },
      { rowId: "two", changeInstruction: "đổi thành số 3" },
    ],
    options: {},
  });
  assert.deepEqual(params, {
    aspect_ratio: "2:3",
    per_item_params: [{ thay_doi: "đổi thành số 2" }, { thay_doi: "đổi thành số 3" }],
  });
});

test("enforces Bodong's five-minute and seven-day schedule window", () => {
  const now = Date.parse("2026-09-07T00:00:00.000Z");
  assert.equal(validateScheduledAt("2026-09-07T00:05:00.000Z", now), "2026-09-07T00:05:00.000Z");
  assert.throws(() => validateScheduledAt("2026-09-07T00:04:59.000Z", now), /ít nhất 5 phút/);
  assert.throws(() => validateScheduledAt("2026-09-14T00:00:01.000Z", now), /7 ngày/);
});

test("maps completed scheduled outputs by row only when Bodong preserves positions", () => {
  const local = {
    rows: [{ rowId: "one" }, { rowId: "two" }, { rowId: "three" }],
    remoteSchedule: { id: "remote" },
  };
  const positional = mapRemoteScheduledJob(local, {
    id: "remote", status: "completed", total_items: 3, processed_items: 3,
    success_items: 2, failed_items: 1,
    result_urls: ["https://cdn.example/one.png", null, "https://cdn.example/three.png"],
  });
  assert.deepEqual(positional.outputs.map(({ rowId }) => rowId), ["one", "three"]);
  assert.equal(positional.remoteSchedule.mappingStatus, "POSITIONAL");

  const compact = mapRemoteScheduledJob(local, {
    id: "remote", status: "completed", total_items: 3, processed_items: 3,
    success_items: 2, failed_items: 1,
    result_urls: ["https://cdn.example/one.png", "https://cdn.example/three.png"],
  });
  assert.deepEqual(compact.outputs, []);
  assert.equal(compact.remoteSchedule.mappingStatus, "UNRESOLVED_PARTIAL");
  assert.equal(compact.remoteSchedule.unmatchedResultUrls.length, 2);
});

test("persists a remote scheduled lifecycle without exposing it to the immediate Companion queue", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-scheduled-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const created = service.createJob({
    mode: "single_hd",
    rows: [{ rowId: "row-1", imageUrl: "https://cdn.example/source.png", changeInstruction: "đổi số 1 thành số 2" }],
    options: { dispatchStrategy: "scheduled_bulk", scheduledAt: "2026-09-08T02:00:00.000Z" },
    autoRun: true,
  });
  const claimed = service.claimNext();
  assert.equal(claimed.jobId, created.jobId);
  service.updateJob(created.jobId, {
    status: "SCHEDULED",
    message: "Đã đặt lịch",
    progress: { completed: 0 },
    remoteSchedule: { id: "11111111-1111-4111-8111-111111111111", status: "scheduled", scheduledAt: "2026-09-08T02:00:00.000Z", totalItems: 1 },
  });
  assert.equal(service.claimNext(), null);
  assert.equal(service.listScheduledJobs().length, 1);

  const restarted = new BodongJobService({ baseDirectory: directory });
  const scheduled = restarted.getJob(created.jobId);
  assert.equal(scheduled.status, "SCHEDULED");
  assert.equal(scheduled.remoteSchedule.id, "11111111-1111-4111-8111-111111111111");
  restarted.updateJob(created.jobId, {
    status: "COMPLETED",
    message: "Đã xong",
    progress: { completed: 1 },
    outputs: [{ rowId: "row-1", imageUrl: "https://cdn.example/output.png", source: "BODONG_SCHEDULED" }],
    remoteSchedule: { ...scheduled.remoteSchedule, status: "completed", successItems: 1, processedItems: 1 },
  });
  assert.equal(restarted.listScheduledJobs().length, 0);
  assert.equal(restarted.getJob(created.jobId).attempts[0].rowId, "row-1");
});

test("a remote scheduled job running on Bodong server does not block a new immediate queue", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-scheduled-parallel-immediate-"));
  const service = new BodongJobService({ baseDirectory: directory });
  const scheduled = service.createJob({
    mode: "single_hd",
    rows: [{ rowId: "scheduled", imageUrl: "https://cdn.example/scheduled.png", changeInstruction: "đổi số" }],
    autoRun: true,
  });
  service.claimNext();
  service.updateJob(scheduled.jobId, {
    status: "SCHEDULED",
    remoteSchedule: { id: "22222222-2222-4222-8222-222222222222", status: "scheduled", scheduledAt: "2026-09-08T02:00:00.000Z", totalItems: 1 },
  });
  service.updateJob(scheduled.jobId, {
    status: "REMOTE_RUNNING",
    remoteSchedule: { id: "22222222-2222-4222-8222-222222222222", status: "running", scheduledAt: "2026-09-08T02:00:00.000Z", totalItems: 1 },
  });
  const immediate = service.createJob({
    mode: "redesign_auto",
    rows: [{ rowId: "immediate", imageUrl: "https://cdn.example/immediate.png" }],
    autoRun: true,
  });
  assert.equal(service.claimNext().jobId, immediate.jobId);
});
