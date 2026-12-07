// Explicitly authorized live probe. One invocation creates at most one image;
// the durable ledger prevents accidentally replaying the script after a timeout.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { defaultDataDirectory } from '../src/settings/secure-settings-store.js';

const base = 'http://127.0.0.1:8787';
const ledgerPath = new URL('../.runtime/vip-live-probe-20261127.json', import.meta.url);
if (existsSync(ledgerPath)) throw new Error('Probe ledger exists. Inspect/reconcile it; never blindly resubmit.');
async function api(path, data) {
  const response = await fetch(base + path, data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}
const bridge = await api('/v1/bodong/bridge');
if (!bridge.connected || bridge.checkpoint?.version !== '0.11.35' || bridge.hasActiveWork) throw new Error('Need idle connected v0.11.35; do not overlap user work.');
const current = await api('/v1/runs/active');
const source = current?.data?.promptLab?.queue?.find(row => /^https:\/\//.test(row.imageUrl || ''));
if (!source) throw new Error('No authorized existing queue input.');
const dataRoot = defaultDataDirectory();
const backup = join(dataRoot, 'backups', 'vip-probe-20261127');
mkdirSync(backup, { recursive: true });
copyFileSync(join(dataRoot, 'runs', `${current.runId}.json`), join(backup, `${current.runId}.json`));
const libraryPath = join(dataRoot, 'etsy-spy', 'library.json');
const libraryHash = existsSync(libraryPath) ? createHash('sha256').update(readFileSync(libraryPath)).digest('hex') : null;
const ledger = { authorizationMaxCredits: 20, plannedMaxCredits: 1, startedAt: new Date().toISOString(), originalRunId: current.runId,
  originalQueueCount: current.data.promptLab.queue.length, originalRunHash: createHash('sha256').update(readFileSync(join(dataRoot, 'runs', `${current.runId}.json`))).digest('hex'),
  originalLibraryHash: libraryHash, state: 'PREPARING', sourceTitle: source.title };
const save = () => writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
save();
const run = await api('/v1/runs', { name: 'VIP live probe · 27-11', activate: false, data: { queryForm: { keyword: 'VIP live probe' },
  collectedItems: [], promptLab: { queue: [], bodongMode: 'redesign_auto', mode: 'single', bodongOptions: { analyticsPlatform: 'amazon' }, autoResumeInterrupted: false } } });
ledger.runId = run.runId; save();
const row = { ...source, rowId: `vip-probe-auto:${randomUUID()}`, variantLabel: 'VIP probe Auto', variantSeriesMode: 'redesign_auto', bodongOptions: {} };
ledger.state = 'CREATING_LOCAL_JOB'; save();
const job = await api('/v1/bodong/jobs', { runId: run.runId, mode: 'redesign_auto', rows: [row], autoRun: true,
  options: { analyticsPlatform: 'amazon', autoRetryQa: false, autoResumeInterrupted: false, failedJobRetryMaxAttempts: 0 } });
ledger.jobId = job.jobId; ledger.state = 'LOCAL_JOB_CREATED'; save();
console.log(JSON.stringify({ runId: run.runId, jobId: job.jobId, status: job.status, plannedMaxCredits: 1, originalQueueCount: ledger.originalQueueCount, sourceTitle: source.title }));
