import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { defaultDataDirectory } from '../src/settings/secure-settings-store.js';
const path = new URL('../.runtime/vip-live-probe-20261127.json', import.meta.url);
const ledger = JSON.parse(readFileSync(path, 'utf8'));
const ids = [ledger.jobId, ...(ledger.parallel?.jobs || []), ...(ledger.modeProbes || []).map(j => j.jobId)].filter(Boolean);
const jobs = await Promise.all(ids.map(async id => { const r = await fetch(`http://127.0.0.1:8787/v1/bodong/jobs/${id}`); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }));
const summary = jobs.map(j => ({ jobId: j.jobId, mode: j.mode, status: j.status, route: j.remoteRequest?.route, remoteMode: j.remoteRequest?.mode,
  remoteId: j.remoteRequest?.id, worker: j.executionWorkerId, submissions: j.history.filter(e => e.status === 'SUBMITTED').length, error: j.error,
  outputs: j.attempts.map(a => ({ attemptId: a.attemptId, imageUrl: a.imageUrl, assetId: a.remoteAssetId, analyticsStatus: a.analyticsStatus })) }));
ledger.pngChecks ||= {};
if (process.argv.includes('--verify-png')) for (const job of summary) for (const output of job.outputs) {
  if (ledger.pngChecks[output.attemptId]) continue;
  const r = await fetch(`http://127.0.0.1:8787/v1/bodong/attempts/${output.attemptId}/image`);
  if (!r.ok) throw new Error(`PNG download failed ${r.status}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  const png = bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  ledger.pngChecks[output.attemptId] = { png, bytes: bytes.length, ...(png ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : {}) };
}
const root = defaultDataDirectory();
const current = JSON.parse(readFileSync(join(root, 'runs', `${ledger.originalRunId}.json`), 'utf8'));
const backup = JSON.parse(readFileSync(join(root, 'backups', 'vip-probe-20261127', `${ledger.originalRunId}.json`), 'utf8'));
const outputs = summary.flatMap(j => j.outputs);
const report = { at: new Date().toISOString(), jobs: summary, total: summary.length, completed: summary.filter(j => j.status === 'COMPLETED').length,
  failed: summary.filter(j => ['FAILED','SKIPPED','CANCELLED'].includes(j.status)).length, outputs: outputs.length,
  analyticsReady: outputs.filter(a => a.analyticsStatus === 'READY').length,
  uniqueRemoteIds: new Set(summary.map(j => j.remoteId).filter(Boolean)).size,
  uniqueOutputUrls: new Set(outputs.map(a => a.imageUrl)).size,
  maxSubmissionsPerJob: Math.max(0, ...summary.map(j => j.submissions)),
  pngVerified: Object.keys(ledger.pngChecks).length,
  originalQueueUnchanged: JSON.stringify(current.data.promptLab.queue) === JSON.stringify(backup.data.promptLab.queue),
  originalQueueCount: current.data.promptLab.queue.length,
  originalLibraryUnchanged: createHash('sha256').update(readFileSync(join(root, 'etsy-spy', 'library.json'))).digest('hex') === ledger.originalLibraryHash };
ledger.finalReport = report;
writeFileSync(path, JSON.stringify(ledger, null, 2));
console.log(JSON.stringify(report, null, 2));
