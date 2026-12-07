import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const path = new URL('../.runtime/vip-live-probe-20261127.json', import.meta.url);
const ledger = JSON.parse(readFileSync(path, 'utf8'));
if (ledger.parallel || ledger.parallelPreparing) throw new Error('Parallel probe already started; reconcile instead of replaying.');
const api = async (route, body) => { const response = await fetch('http://127.0.0.1:8787' + route, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const value = await response.json(); if (!response.ok) throw new Error(value.error); return value; };
const first = await api(`/v1/bodong/jobs/${ledger.jobId}`);
if (first.status !== 'COMPLETED' || !first.attempts.length) throw new Error('First VIP probe has not completed.');
const bridge = await api('/v1/bodong/bridge');
if (bridge.hasActiveWork) throw new Error('Do not overlap other work.');
ledger.parallelPreparing = true; ledger.plannedMaxCredits = 7;
const save = () => writeFileSync(path, JSON.stringify(ledger, null, 2)); save();
const batch = await api('/v1/bodong/batches', { runId: ledger.runId, mode: 'redesign_auto', autoRun: true, intervalSeconds: 15, concurrency: 5,
  options: { dispatchStrategy: 'parallel_single', analyticsPlatform: 'amazon', autoRetryQa: false, autoResumeInterrupted: false, failedJobRetryMaxAttempts: 0 },
  rows: Array.from({ length: 6 }, (_, index) => ({ ...first.rows[0], rowId: `vip-parallel:${randomUUID()}`, variantSeriesMode: 'redesign_auto', variantLabel: `VIP parallel ${index + 1}/6`, bodongOptions: {} })) });
ledger.parallel = { batchId: batch.batchId, jobs: batch.jobs.map(job => job.jobId), snapshots: [] }; save();
console.log(JSON.stringify({ batchId: batch.batchId, jobs: batch.jobs.map((job, index) => ({ jobId: job.jobId, index: index + 1 })), plannedMaxCredits: 7 }));
