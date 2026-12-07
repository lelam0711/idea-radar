import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EtsyScheduleService } from "../src/etsy/etsy-schedule-service.js";

class FakeEtsySpy {
  constructor() { this.jobs = new Map(); this.started = []; }
  startScan(payload) {
    if ([...this.jobs.values()].some((job) => job.status === "RUNNING")) throw new Error("Một lượt Etsy Spy đang chạy");
    const job = { jobId: `job-${this.started.length + 1}`, status: "RUNNING", progress: { stage: "WAITING_FOR_COMPANION" }, updatedAt: new Date().toISOString(), message: "waiting", ...payload };
    this.jobs.set(job.jobId, job);
    this.started.push(payload);
    return structuredClone(job);
  }
  getJob(id) { const value = this.jobs.get(id); if (!value) throw new Error("not found"); return structuredClone(value); }
  latestJob() { return [...this.jobs.values()].at(-1) ? structuredClone([...this.jobs.values()].at(-1)) : null; }
  cancelJob(id) { const value = this.jobs.get(id); value.status = "CANCELLED"; return structuredClone(value); }
  finish(id, status = "COMPLETED") { const value = this.jobs.get(id); value.status = status; value.message = status; value.updatedAt = new Date().toISOString(); }
}

test("persists and sequences direct plus shop Etsy scans without overlap", () => {
  const baseDirectory = mkdtempSync(join(tmpdir(), "etsy-schedule-"));
  let clock = Date.parse("2026-10-20T00:00:00.000Z");
  const spy = new FakeEtsySpy();
  const scheduler = new EtsyScheduleService({ etsySpy: spy, baseDirectory, now: () => clock });
  try {
    const created = scheduler.create({ keywords: "cat shirt\ndog shirt", modes: ["SEARCH_RESULTS", "DISCOVERED"], gapMinutes: 20, repeatEveryMinutes: 60 });
    assert.equal(created.progress.total, 4);
    assert.equal(spy.started.length, 1);
    assert.equal(spy.started[0].keyword, "cat shirt");
    assert.equal(spy.started[0].scanScope, "SEARCH_RESULTS");
    assert.equal(scheduler.claimableJob().jobId, "job-1");

    spy.finish("job-1");
    scheduler.tick();
    assert.equal(spy.started.length, 1, "gap prevents overlap");
    clock += 20 * 60_000;
    scheduler.tick();
    assert.equal(spy.started[1].keyword, "cat shirt");
    assert.equal(spy.started[1].scanScope, "DISCOVERED");

    const restored = new EtsyScheduleService({ etsySpy: new FakeEtsySpy(), baseDirectory, now: () => clock });
    const resumed = restored.list().schedules[0];
    assert.equal(resumed.progress.current, 2);
    assert.equal(resumed.status, "WAITING");
  } finally { scheduler.stop(); rmSync(baseDirectory, { recursive: true, force: true }); }
});

test("pauses the complete schedule when Etsy requires verification", () => {
  const baseDirectory = mkdtempSync(join(tmpdir(), "etsy-schedule-blocked-"));
  const spy = new FakeEtsySpy();
  const scheduler = new EtsyScheduleService({ etsySpy: spy, baseDirectory, now: () => Date.parse("2026-10-20T00:00:00.000Z") });
  try {
    const schedule = scheduler.create({ keywords: ["retro shirt"], modes: ["SEARCH_RESULTS"] });
    spy.finish("job-1", "BLOCKED");
    scheduler.tick();
    const blocked = scheduler.list().schedules[0];
    assert.equal(blocked.status, "PAUSED_VERIFICATION");
    assert.equal(blocked.enabled, false);
    scheduler.resume(schedule.scheduleId);
    const resumed = scheduler.list().schedules[0];
    assert.equal(resumed.enabled, true);
    assert.equal(resumed.status, "WAITING_FOR_COMPANION");
    assert.equal(spy.started.length, 2, "resume reruns the blocked step after manual verification");
  } finally { scheduler.stop(); rmSync(baseDirectory, { recursive: true, force: true }); }
});

test("editing an active schedule preserves its cycle and applies the new keywords and settings on the next cycle", () => {
  const baseDirectory = mkdtempSync(join(tmpdir(), "etsy-schedule-edit-"));
  let clock = Date.parse("2026-10-20T00:00:00.000Z");
  const spy = new FakeEtsySpy();
  const scheduler = new EtsyScheduleService({ etsySpy: spy, baseDirectory, now: () => clock });
  try {
    const first = scheduler.create({ keywords: ["old shirt"], modes: ["SEARCH_RESULTS", "DISCOVERED"], gapMinutes: 20, shopTarget: 8 });
    const jobId = first.cycle.activeJobId;
    const updated = scheduler.update(first.scheduleId, {
      name: "Edited schedule", keywords: "new shirt\nnew tee", modes: ["DISCOVERED"],
      shopTarget: 12, listingTarget: 60, shopSort: "custom", gapMinutes: 5, repeatEveryMinutes: 40,
    });
    assert.equal(updated.cycle.activeJobId, jobId);
    assert.equal(spy.started.length, 1);
    assert.equal(updated.progress.total, 2);
    spy.finish(jobId);
    scheduler.tick();
    clock += 5 * 60_000;
    scheduler.tick();
    assert.equal(spy.started.length, 1, "the old cycle still uses its 20-minute gap");
    clock += 15 * 60_000;
    scheduler.tick();
    assert.equal(spy.started[1].keyword, "old shirt");
    assert.equal(spy.started[1].shopTarget, 8);
    spy.finish("job-2");
    scheduler.tick();
    clock += 40 * 60_000;
    scheduler.tick();
    assert.equal(spy.started[2].keyword, "new shirt");
    assert.equal(spy.started[2].scanScope, "DISCOVERED");
    assert.equal(spy.started[2].shopTarget, 12);
    assert.equal(spy.started[2].shopSort, "custom");
    scheduler.pause(first.scheduleId);
    scheduler.update(first.scheduleId, { keywords: ["saved shirt"], enabled: true, status: "IDLE" });
    const restored = new EtsyScheduleService({ etsySpy: new FakeEtsySpy(), baseDirectory, now: () => clock });
    const saved = restored.list().schedules[0];
    assert.equal(saved.enabled, false, "editing never enables a paused schedule");
    assert.equal(saved.name, "Edited schedule");
    assert.deepEqual(saved.keywords, ["saved shirt"]);
  } finally { scheduler.stop(); rmSync(baseDirectory, { recursive: true, force: true }); }
});

test("a one-time schedule completes every step then stays stopped across time and restart until Run again", () => {
  const baseDirectory = mkdtempSync(join(tmpdir(), "etsy-schedule-once-"));
  let clock = Date.parse("2026-10-20T00:00:00.000Z");
  const spy = new FakeEtsySpy();
  const scheduler = new EtsyScheduleService({ etsySpy: spy, baseDirectory, now: () => clock });
  try {
    const schedule = scheduler.create({ keywords: ["cat shirt"], modes: ["SEARCH_RESULTS", "DISCOVERED"], repeatEnabled: false, gapMinutes: 5 });
    spy.finish("job-1");
    scheduler.tick();
    clock += 5 * 60_000;
    scheduler.tick();
    assert.equal(spy.started.length, 2);
    spy.finish("job-2");
    scheduler.tick();
    const completed = scheduler.list().schedules[0];
    assert.equal(completed.status, "COMPLETED");
    assert.equal(completed.enabled, false);
    assert.equal(completed.nextRunAt, null);
    clock += 24 * 60 * 60_000;
    scheduler.tick();
    assert.equal(spy.started.length, 2);
    const restartedSpy = new FakeEtsySpy();
    const restored = new EtsyScheduleService({ etsySpy: restartedSpy, baseDirectory, now: () => clock });
    restored.tick();
    assert.equal(restored.list().schedules[0].repeatEnabled, false);
    assert.equal(restartedSpy.started.length, 0);
    restored.runNow(schedule.scheduleId);
    assert.equal(restartedSpy.started.length, 1);
  } finally { scheduler.stop(); rmSync(baseDirectory, { recursive: true, force: true }); }
});

test("disabling repeat finishes the current cycle and cancels an idle future recurrence", () => {
  for (const disableDuringRun of [true, false]) {
    const baseDirectory = mkdtempSync(join(tmpdir(), "etsy-schedule-toggle-"));
    let clock = Date.parse("2026-10-20T00:00:00.000Z");
    const spy = new FakeEtsySpy();
    const scheduler = new EtsyScheduleService({ etsySpy: spy, baseDirectory, now: () => clock });
    try {
      const schedule = scheduler.create({ keywords: ["cat shirt"], modes: ["SEARCH_RESULTS"] });
      assert.equal(schedule.repeatEnabled, true, "legacy schedules keep their original repeating behavior");
      if (disableDuringRun) {
        scheduler.update(schedule.scheduleId, { repeatEnabled: false });
        assert.equal(spy.getJob("job-1").status, "RUNNING");
      }
      spy.finish("job-1");
      scheduler.tick();
      if (!disableDuringRun) scheduler.update(schedule.scheduleId, { repeatEnabled: false });
      clock += 24 * 60 * 60_000;
      scheduler.tick();
      assert.equal(spy.started.length, 1);
      assert.equal(scheduler.list().schedules[0].status, "COMPLETED");
      scheduler.update(schedule.scheduleId, { repeatEnabled: true });
      assert.equal(scheduler.list().schedules[0].enabled, false, "saving a repeat option does not start a stopped schedule");
    } finally { scheduler.stop(); rmSync(baseDirectory, { recursive: true, force: true }); }
  }
});

test("a blocked manual scan pauses every enabled schedule until the user resumes one", () => {
  const baseDirectory = mkdtempSync(join(tmpdir(), "etsy-schedule-review-"));
  const spy = new FakeEtsySpy();
  const scheduler = new EtsyScheduleService({ etsySpy: spy, baseDirectory });
  try {
    const manual = spy.startScan({ keyword: "manual shirt" });
    const first = scheduler.create({ keywords: ["cat shirt"] });
    scheduler.create({ keywords: ["dog shirt"] });
    spy.finish(manual.jobId, "BLOCKED");
    spy.jobs.get(manual.jobId).result = { pauseReason: "EMPTY_PAGE" };
    scheduler.tick();
    assert.ok(scheduler.list().schedules.every((item) => !item.enabled && item.status === "PAUSED_REVIEW"));
    assert.equal(spy.started.length, 1);
    scheduler.tick();
    assert.equal(spy.started.length, 1);
    scheduler.resume(first.scheduleId);
    assert.equal(spy.started.length, 2);
  } finally { scheduler.stop(); rmSync(baseDirectory, { recursive: true, force: true }); }
});
