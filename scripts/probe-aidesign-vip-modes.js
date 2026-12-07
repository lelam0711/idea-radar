import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
const path = new URL('../.runtime/vip-live-probe-20261127.json', import.meta.url);
const ledger = JSON.parse(readFileSync(path, 'utf8'));
if (ledger.modesPreparing || ledger.modeProbes) throw new Error('Mode probe exists. Reconcile it; never replay create.');
const api = async (route, body) => { const r = await fetch('http://127.0.0.1:8787' + route, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); const value = await r.json(); if (!r.ok) throw new Error(value.error); return value; };
const batch = await api(`/v1/bodong/batches/${ledger.parallel.batchId}`);
if (!['RUNNING','COMPLETED'].includes(batch.status) || batch.progress.submitted !== 6) throw new Error('Wait until the sixth pool image has been assigned.');
const first = await api(`/v1/bodong/jobs/${ledger.jobId}`);
ledger.modesPreparing = true; ledger.modeProbes = []; ledger.plannedMaxCredits = 10;
const save = () => writeFileSync(path, JSON.stringify(ledger, null, 2)); save();
for (const [mode, label] of [['cloner','Clone Ultra'], ['redesign','Redesign Ultra'], ['redesign_style','Style Cartoon']]) {
  const options = { analyticsPlatform: 'amazon', autoRetryQa: false, autoResumeInterrupted: false, failedJobRetryMaxAttempts: 0, ...(mode === 'redesign_style' ? { studioType: 'Phong cách', studioValue: 'Cartoon' } : {}) };
  const run = await api('/v1/runs', { name: `VIP probe ${label} · 27-11`, activate: false, data: { queryForm: { keyword: `VIP probe ${label}` }, promptLab: { queue: [], bodongMode: mode, mode: 'single', bodongOptions: options, autoResumeInterrupted: false } } });
  const entry = { mode, label, runId: run.runId, state: 'PREPARING' }; ledger.modeProbes.push(entry); save();
  const row = { ...first.rows[0], rowId: `vip-probe-${mode}:${randomUUID()}`, variantLabel: `VIP probe ${label}`, variantSeriesMode: mode,
    changeInstruction: mode === 'redesign' ? 'Giữ nguyên nội dung chữ và chủ thể của mẫu; thay bố cục thành dạng huy hiệu tròn, thêm viền trang trí Noel đơn giản. Xuất artwork, không tạo mockup áo.' : '',
    bodongOptions: mode === 'redesign_style' ? { studioType: 'Phong cách', studioValue: 'Cartoon' } : {} };
  entry.state = 'CREATING_LOCAL_JOB'; save();
  const job = await api('/v1/bodong/jobs', { runId: run.runId, mode, rows: [row], autoRun: true, options });
  entry.jobId = job.jobId; entry.state = job.status; save();
  const stored = await api(`/v1/runs/${run.runId}`);
  stored.data.promptLab.lastJobId = job.jobId;
  await api('/v1/runs', { runId: run.runId, name: stored.name, data: stored.data, activate: false });
}
console.log(JSON.stringify({ plannedMaxCredits: 10, probes: ledger.modeProbes }, null, 2));
