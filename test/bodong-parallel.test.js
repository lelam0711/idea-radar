import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BodongJobService } from "../src/integrations/bodong-job-service.js";
import { matchRemoteDirectRows } from "../extension/bodong-direct-api.js";

function fixture(action) {
  const directory = mkdtempSync(join(tmpdir(), "bodong-parallel-"));
  let clock = Date.parse("2026-10-27T12:00:00Z");
  const options = { baseDirectory: directory, now: () => new Date(clock).toISOString() };
  try { action({ service: new BodongJobService(options), restart: () => new BodongJobService(options), advance: (ms) => { clock += ms; } }); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}
const rows = () => Array.from({ length: 6 }, (_, i) => ({ rowId: `seed-${i}`, candidateId: `candidate-${i}`, imageUrl: `https://example.com/in-${i}.png`,
  variantSeriesMode: "redesign_auto", bodongOptions: { similarity: 50 + i * 5 } }));
const create = (service, options = {}) => service.createSequentialBatch({ mode: "redesign_auto", rows: rows(), concurrency: 5,
  options: { dispatchStrategy: "parallel_single", autoResumeInterrupted: true, ...options } });
const claimFive = (service) => Array.from({ length: 5 }, (_, i) => service.claimNext({ workerId: `worker-${i}` }));

test('confirmed API failures can be retried without resetting completed siblings', () => fixture(({service}) => {
  const batch = create(service,{autoResumeInterrupted:false});
  const jobs = claimFive(service);
  service.updateJob(jobs[0].jobId,{status:'COMPLETED',outputs:[{rowId:jobs[0].rows[0].rowId,imageUrl:'https://example.com/keep.png'}]});
  service.updateJob(jobs[1].jobId,{status:'SUBMITTED'});
  service.updateJob(jobs[1].jobId,{status:'REMOTE_RUNNING',remoteRequest:{id:'55555555-5555-4555-8555-555555555555',status:'done'}});
  const failed = service.getJob(jobs[1].jobId);
  assert.equal(failed.status,'FAILED');
  assert.equal(failed.recoverable,true);
  const retried = service.recoverInterruptedJob(failed.jobId);
  assert.equal(retried.status,'QUEUED');
  assert.equal(retried.remoteRequest,null);
  assert.equal(service.getJob(jobs[0].jobId).attempts[0].imageUrl,'https://example.com/keep.png');
  assert.equal(service.getBatch(batch.batchId).jobs.length,6);
}));

test('independent Auto copies of one candidate are not labelled as retries', () => fixture(({service}) => {
  const variants = rows().slice(0,2).map(row => ({...row,candidateId:'same-candidate'}));
  const batch = service.createSequentialBatch({mode:'redesign_auto',rows:variants,concurrency:5,options:{autoResumeInterrupted:false}});
  const first = service.claimNext({workerId:'worker-a'});
  const second = service.claimNext({workerId:'worker-b'});
  for (const job of [first,second]) service.updateJob(job.jobId,{status:'COMPLETED',outputs:[{rowId:job.rows[0].rowId,imageUrl:`https://example.com/${job.jobId}.png`}]});
  assert.deepEqual(service.getBatch(batch.batchId).jobs.map(job => job.attempts[0].attemptNumber),[1,1]);
}));

test('submitted count retains remote failures and excludes pre-submit failures', () => fixture(({service}) => {
  const batch = create(service,{autoResumeInterrupted:false});
  const jobs = claimFive(service);
  service.updateJob(jobs[0].jobId,{status:'SUBMITTED'});
  service.updateJob(jobs[0].jobId,{status:'FAILED',error:'upstream failure'});
  service.updateJob(jobs[1].jobId,{status:'FAILED',error:'form unavailable before submission'});
  assert.equal(service.getBatch(batch.batchId).progress.submitted,1);
}));

test("form-only probes never authorize generation and keep one form assigned to each worker", () => fixture(({ service }) => {
  const batch = service.createSequentialBatch({ mode: "redesign_auto", rows: rows().slice(0, 5), concurrency: 5, autoRun: true, options: { formOnlyProbe: true } });
  const first = service.claimNext({ workerId: "worker-0" });
  assert.equal(first.autoRun, false, "probe flag always overrides Auto Run");
  service.updateJob(first.jobId, { status: "READY_FOR_REVIEW" });
  assert.equal(service.claimNext({ workerId: "worker-0" }), null, "the first worker must not consume all five probe rows");
  for (let index = 1; index < 5; index++) {
    const job = service.claimNext({ workerId: `worker-${index}` });
    assert.equal(job.autoRun, false);
    service.updateJob(job.jobId, { status: "READY_FOR_REVIEW" });
  }
  assert.equal(service.getBatch(batch.batchId).jobs.filter((job) => job.status === "READY_FOR_REVIEW").length, 5);
}));

test("five independent workers refill the first available slot without waiting for job one", () => fixture(({ service }) => {
  const batch = create(service);
  const jobs = claimFive(service);
  assert.equal(new Set(jobs.map((job) => job.jobId)).size, 5);
  assert.deepEqual(jobs.map((job) => job.options.similarity), [50, 55, 60, 65, 70]);
  assert.equal(service.claimNext({ workerId: "worker-5" }), null);
  assert.equal(service.claimNext({ workerId: "worker-2" }).jobId, jobs[2].jobId, "claim is idempotent for the same worker");
  for (const job of jobs) service.updateJob(job.jobId, { status: "SUBMITTED" });
  service.updateJob(jobs[2].jobId, { status: "COMPLETED", outputs: [{ rowId: "seed-2", imageUrl: "https://example.com/out-2.png" }] });
  const sixth = service.claimNext({ workerId: "worker-2" });
  assert.equal(sixth.sequence.index, 6);
  assert.equal(sixth.options.similarity, 75);
  const progress = service.getBatch(batch.batchId);
  assert.equal(progress.concurrency, 5);
  assert.equal(progress.progress.completed, 1);
  assert.equal(progress.activeIndices.length, 5);
  assert.equal(service.getJob(jobs[0].jobId).status, "SUBMITTED");
}));

test("parallel restart preserves submitted leases and the untouched queue", () => fixture(({ service, restart }) => {
  const batch = create(service);
  const jobs = claimFive(service);
  for (const job of jobs) service.updateJob(job.jobId, { status: "SUBMITTED" });
  const restored = restart();
  assert.equal(restored.getBatch(batch.batchId).concurrency, 5);
  const tracked = restored.claimNext({ workerId: "worker-1" });
  assert.equal(tracked.jobId, jobs[1].jobId);
  assert.equal(tracked.resumeTracking, true, "never resubmit a request already sent to Bodong");
  assert.equal(restored.claimNext({ workerId: "other-worker" }), null);
  assert.equal(restored.getBatch(batch.batchId).jobs[5].status, "QUEUED");
  assert.ok(restored.getJob(batch.jobs[5].jobId).sequence.notBefore);
}));

test("an exhausted parallel job is skipped without cancelling the four active siblings", () => fixture(({ service }) => {
  const batch = create(service, { failedJobRetryMaxAttempts: 0 });
  const jobs = claimFive(service);
  service.updateJob(jobs[1].jobId, { status: "FAILED", message: "Bodong API báo job thất bại", error: "Bodong error" });
  assert.equal(service.getJob(jobs[1].jobId).status, "SKIPPED");
  assert.equal(service.getBatch(batch.batchId).jobs.filter((job) => job.status === "CANCELLED").length, 0);
  assert.equal(service.claimNext({ workerId: "worker-1" }).sequence.index, 6);
  assert.equal(service.getJob(jobs[0].jobId).status, "CLAIMED");
}));

test("manual recovery of an earlier parallel failure does not reset later running jobs", () => fixture(({ service }) => {
  create(service, { autoResumeInterrupted: false });
  const jobs = claimFive(service);
  service.updateJob(jobs[1].jobId, { status: "FAILED", message: "UI interrupted before submission" });
  assert.notEqual(service.getBatch(jobs[0].batchId).status, "FAILED", "UI polling must continue while siblings are active");
  service.recoverInterruptedJob(jobs[1].jobId);
  assert.equal(service.getJob(jobs[1].jobId).status, "QUEUED");
  assert.equal(service.getJob(jobs[4].jobId).status, "CLAIMED");
}));

test("parallel output correlation requires an exact request ID and rejects duplicate binding", () => fixture(({ service }) => {
  create(service);
  const jobs = claimFive(service);
  const remoteId = "11111111-1111-4111-8111-111111111111";
  const remote = { id: remoteId, status: "completed", images: ["https://example.com/output.png"], source_image: jobs[0].rows[0].imageUrl, created_at: jobs[0].createdAt };
  assert.equal(matchRemoteDirectRows([jobs[0]], [remote]).size, 0, "do not guess by image URL/time even if only one unbound variant remains");
  service.updateJob(jobs[0].jobId, { status: "SUBMITTED" });
  service.updateJob(jobs[0].jobId, { status: "REMOTE_RUNNING", remoteRequest: { id: remoteId } });
  assert.throws(() => service.updateJob(jobs[1].jobId, { status: "REMOTE_RUNNING", remoteRequest: { id: remoteId } }), /gắn với job khác/);
  assert.throws(() => service.updateJob(jobs[0].jobId, { status: "COMPLETED", submissionAt: "2000-01-01T00:00:00Z" }), /Stale/);
  const bound = service.getJob(jobs[0].jobId);
  assert.equal(matchRemoteDirectRows([bound], [remote]).get(bound.jobId).id, remoteId);
}));
