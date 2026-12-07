// Read-only reconciliation of the authorized VIP probe; never creates jobs.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { defaultDataDirectory } from '../src/settings/secure-settings-store.js';
const ledgerPath = new URL('../.runtime/vip-live-probe-20261127.json', import.meta.url);
const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
const base = 'http://127.0.0.1:8787';
const get = async path => { const r = await fetch(base + path); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
const job = await get(`/v1/bodong/jobs/${ledger.jobId}`);
const snapshot = { at: new Date().toISOString(), status: job.status, remoteId: job.remoteRequest?.id, route: job.remoteRequest?.route,
  mode: job.remoteRequest?.mode, submissions: job.history.filter(e => e.status === 'SUBMITTED').length, error: job.error,
  outputs: job.attempts.map(a => ({ attemptId: a.attemptId, imageUrl: a.imageUrl, assetId: a.remoteAssetId, analyticsStatus: a.analyticsStatus })) };
for (const output of snapshot.outputs) {
  if (ledger.snapshots?.some(s => s.outputs?.some(a => a.attemptId === output.attemptId && a.png))) continue;
  const response = await fetch(`${base}/v1/bodong/attempts/${output.attemptId}/image`);
  if (response.ok) {
    const bytes = Buffer.from(await response.arrayBuffer());
    const png = bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    output.png = png; output.bytes = bytes.length;
    if (png) { output.width = bytes.readUInt32BE(16); output.height = bytes.readUInt32BE(20); }
  }
}
const root = defaultDataDirectory();
const hash = path => existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;
snapshot.originalRunUnchanged = hash(join(root, 'runs', `${ledger.originalRunId}.json`)) === ledger.originalRunHash;
snapshot.originalLibraryUnchanged = hash(join(root, 'etsy-spy', 'library.json')) === ledger.originalLibraryHash;
ledger.snapshots ||= []; ledger.snapshots.push(snapshot);
ledger.state = job.status;
writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
console.log(JSON.stringify(snapshot, null, 2));
