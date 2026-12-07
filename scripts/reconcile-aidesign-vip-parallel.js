import { readFileSync, writeFileSync } from 'node:fs';
const path = new URL('../.runtime/vip-live-probe-20261127.json', import.meta.url);
const ledger = JSON.parse(readFileSync(path, 'utf8'));
if (!ledger.parallel?.batchId) throw new Error('No parallel probe to reconcile');
const r = await fetch(`http://127.0.0.1:8787/v1/bodong/batches/${ledger.parallel.batchId}`);
if (!r.ok) throw new Error(`HTTP ${r.status}`);
const batch = await r.json();
const detailed = await Promise.all(batch.jobs.map(async j => { const r = await fetch(`http://127.0.0.1:8787/v1/bodong/jobs/${j.jobId}`); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }));
const jobs = detailed.map(j => ({ jobId: j.jobId, index: j.sequence.index, status: j.status, worker: j.executionWorkerId,
  remoteId: j.remoteRequest?.id, route: j.remoteRequest?.route, mode: j.remoteRequest?.mode,
  submittedAt: j.activeSubmission?.submittedAt, completedAt: j.completedAt,
  submissions: j.history.filter(e => e.status === 'SUBMITTED').length, error: j.error,
  outputs: j.attempts.map(a => ({ attemptId: a.attemptId, imageUrl: a.imageUrl, assetId: a.remoteAssetId, analytics: a.analyticsStatus })) }));
const current = jobs.filter(j => j.status === 'REMOTE_RUNNING' && j.remoteId).length;
const snapshot = { at: new Date().toISOString(), status: batch.status, progress: batch.progress, running: current, jobs };
ledger.parallel.peakRemoteRunning = Math.max(ledger.parallel.peakRemoteRunning || 0, current);
ledger.parallel.snapshots.push(snapshot);
const sixth = jobs.find(j => j.index === 6);
ledger.parallel.sixthRefilledWhileOthersRunning = Boolean(sixth?.submittedAt && jobs.some(j => j.index < 6 && (!j.completedAt || Date.parse(j.completedAt) > Date.parse(sixth.submittedAt))));
writeFileSync(path, JSON.stringify(ledger, null, 2));
console.log(JSON.stringify({ ...snapshot, peakRemoteRunning: ledger.parallel.peakRemoteRunning, sixthRefilled: ledger.parallel.sixthRefilledWhileOthersRunning }, null, 2));
