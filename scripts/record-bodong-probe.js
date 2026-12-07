import { readFileSync, writeFileSync, existsSync } from "node:fs";
const batchId = process.argv[2];
if (!/^[0-9a-f-]{36}$/i.test(batchId || "")) throw new Error("Pass a batch ID");
const base = "http://127.0.0.1:8787";
async function get(path) {
  const response = await fetch(base + path);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
const batch = await get(`/v1/bodong/batches/${batchId}`);
const jobs = await Promise.all(batch.jobs.map((job) => get(`/v1/bodong/jobs/${job.jobId}`)));
const path = new URL(`../.runtime/bodong-live-probe-${batchId}.json`, import.meta.url);
const report = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { batchId, snapshots: [], peakRemoteRunning: 0 };
const current = jobs.filter((job) => ["SUBMITTED", "REMOTE_RUNNING"].includes(job.status) && job.remoteRequest?.id).length;
report.peakRemoteRunning = Math.max(report.peakRemoteRunning, current);
report.snapshots.push({ observedAt: new Date().toISOString(), status: batch.status, progress: batch.progress,
  jobs: jobs.map((job) => ({ index: job.sequence.index, status: job.status, requestId: job.remoteRequest?.id || null, outputs: job.attempts?.length || 0 })) });
report.jobs = jobs.map((job) => ({ index: job.sequence.index, jobId: job.jobId, status: job.status, workerId: job.executionWorkerId,
  rowId: job.rows[0]?.rowId, requestId: job.remoteRequest?.id, submittedAt: job.activeSubmission?.submittedAt,
  completedAt: job.completedAt, error: job.error, outputs: (job.attempts || []).map((attempt) => ({ rowId: attempt.rowId, imageUrl: attempt.imageUrl, source: attempt.source })),
  submissionCount: (job.history || []).filter((event) => event.status === "SUBMITTED").length }));
const sixth = report.jobs.find((job) => job.index === 6);
report.sixthStarted = Boolean(sixth?.submittedAt);
report.sixthRefilledBeforeAllFirstFiveFinished = report.sixthStarted && report.jobs.some((job) => job.index < 6 && (!job.completedAt || Date.parse(job.completedAt) > Date.parse(sixth.submittedAt)));
report.uniqueRequestIds = new Set(report.jobs.map((job) => job.requestId).filter(Boolean)).size;
report.totalOutputs = report.jobs.reduce((sum, job) => sum + job.outputs.length, 0);
report.status = batch.status;
writeFileSync(path, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ status: report.status, peakRemoteRunning: report.peakRemoteRunning, progress: batch.progress,
  sixthStarted: report.sixthStarted, sixthRefilledEarly: report.sixthRefilledBeforeAllFirstFiveFinished, uniqueRequestIds: report.uniqueRequestIds,
  totalOutputs: report.totalOutputs, jobs: report.jobs.map(({ index, status, requestId, submittedAt, completedAt, error }) => ({ index, status, requestId, submittedAt, completedAt, error })) }, null, 2));
