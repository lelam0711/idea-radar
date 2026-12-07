import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID, createHash } from "node:crypto";
const path = new URL("../.runtime/hidden-worker-form-probe.json", import.meta.url);
const base = "http://127.0.0.1:8787";
async function api(route, data, method = data === undefined ? "GET" : "POST") {
  const response = await fetch(base + route, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
  return value;
}
const signature = (run) => createHash("sha256").update(JSON.stringify(run?.data?.promptLab?.queue ?? [])).digest("hex");
const command = process.argv[2] || "status";
let report;
if (command === "start") {
  const bridge = await api("/v1/bodong/bridge");
  if (bridge.hasActiveWork) throw new Error("An existing batch is running; do not interrupt it");
  if (bridge.requiredVersion !== "0.11.19") throw new Error("Server must use v0.11.19");
  if (existsSync(path) && !JSON.parse(readFileSync(path, "utf8")).cleaned) throw new Error("Clean the previous probe first");
  const active = await api("/v1/runs/active");
  const rows = active?.data?.promptLab?.queue?.slice(0, 5) ?? [];
  if (rows.length !== 5) throw new Error("Five current queue rows required");
  const runId = randomUUID();
  report = { runId, startedAt: new Date().toISOString(), originalRunId: active.runId, originalQueueSignature: signature(active), originalQueueCount: active.data.promptLab.queue.length,
    expectedSimilarity: [50, 55, 60, 65, 70], cleaned: false };
  // A private test run, never activated. It does not replace the real queue.
  await api("/v1/runs", { runId, name: "Kiểm tra nội bộ form nền · không tạo ảnh", activate: false, data: {} });
  const batch = await api("/v1/bodong/batches", { runId, mode: "redesign_auto", concurrency: 5, autoRun: false,
    options: { formOnlyProbe: true, autoResumeInterrupted: false, failedJobRetryMaxAttempts: 0, dispatchStrategy: "parallel_single" },
    rows: rows.map((row, index) => ({ rowId: `hidden-form-probe-${index + 1}`, title: `Kiểm tra form nền ${index + 1} · không tạo ảnh`,
      imageUrl: row.retryImageUrl || row.originalImageUrl || row.imageUrl,
      bodongOptions: { similarity: report.expectedSimilarity[index] }, variantSeriesMode: "redesign_auto" })) });
  report.batchId = batch.batchId;
  report.jobIds = batch.jobs.map((job) => job.jobId);
  writeFileSync(path, JSON.stringify(report, null, 2));
} else {
  report = JSON.parse(readFileSync(path, "utf8"));
}
if (command === "cleanup") {
  const jobs = await Promise.all(report.jobIds.map((id) => api(`/v1/bodong/jobs/${id}`)));
  if (jobs.some((job) => job.autoRun || job.attempts?.length || ["SUBMITTED", "REMOTE_RUNNING"].includes(job.status))) throw new Error("Unexpected generation state; do not delete evidence");
  if (jobs.some((job) => !["READY_FOR_REVIEW", "FAILED", "CANCELLED"].includes(job.status))) throw new Error("Probe is still filling forms");
  await api(`/v1/runs/${report.runId}`, undefined, "DELETE");
  report.cleaned = true;
  report.cleanedAt = new Date().toISOString();
} else {
  const jobs = await Promise.all(report.jobIds.map((id) => api(`/v1/bodong/jobs/${id}`)));
  report.jobs = jobs.map((job) => ({ jobId: job.jobId, index: job.sequence.index, workerId: job.executionWorkerId, autoRun: job.autoRun,
    expectedSimilarity: job.options.similarity, status: job.status, claimedAt: job.claimedAt,
    readyAt: job.history.find((event) => event.status === "READY_FOR_REVIEW")?.at, outputs: job.attempts.length,
    everSubmitted: job.history.some((event) => ["SUBMITTED", "REMOTE_RUNNING"].includes(event.status)), error: job.error }));
  report.passed = report.jobs.every((job) => job.status === "READY_FOR_REVIEW" && !job.autoRun && !job.everSubmitted && job.outputs === 0)
    && new Set(report.jobs.map((job) => job.workerId)).size === 5;
  report.lastCheckedAt = new Date().toISOString();
}
const active = await api("/v1/runs/active");
report.originalQueueUnchanged = active?.runId === report.originalRunId && signature(active) === report.originalQueueSignature;
writeFileSync(path, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
