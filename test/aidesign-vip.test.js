import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import * as contract from '../extension/aidesign-contract.js';
import { BodongJobService } from '../src/integrations/bodong-job-service.js';

const row = { rowId: 'vip-row', imageUrl: 'https://example.com/input.png', changeInstruction: 'Change 10th to 2nd' };
const id = '11111111-1111-4111-8111-111111111111';
const remoteId = '33333333-3333-4333-8333-333333333333';
const job = { jobId: id, platform: 'aidesign-v1', mode: 'redesign_auto', rows: [row], options: {}, autoRun: true };
const vipMode = { id: contract.aidesignMode('redesign_auto'), allowed: true, price: 1, name: 'Redesign Auto Ultra' };
const standardMode = { id: 'redesign_auto', allowed: true, price: 1, name: 'Redesign Auto' };

async function worker(input = job, options = {}) {
  const messages = [], stored = {}, navigations = [];
  if (options.checkpoint) stored[`ideaRadarAidesignCheckpointV1:${input.jobId}`] = options.checkpoint;
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  const source = readFileSync(new URL('../extension/aidesign-content.js', import.meta.url), 'utf8').replace("await import(chrome.runtime.getURL('aidesign-contract.js'))", 'testContract');
  runInNewContext(source, {
    testContract: contract, crypto: { randomUUID: () => '22222222-2222-4222-8222-222222222222' },
    location: { href: `https://aidesignmmo.com${options.path || '/design-2d-vip'}`, pathname: options.path || '/design-2d-vip', assign: value => { navigations.push(value); finish({ status: 'NAVIGATED' }); } },
    document: { querySelectorAll() { throw new Error('API execution must not depend on React form'); } },
    setInterval() {},
    chrome: { storage: { local: { async get(key) { return { [key]: stored[key] }; }, async set(value) { Object.assign(stored, value); } } }, runtime: {
      getManifest: () => ({ version: 'test' }), onMessage: { addListener() {} },
      async sendMessage(message) {
        messages.push(message);
        if (message.type === 'GET_WORKER_CONTEXT') return { ok: true, allowed: true, isWorker: false };
        if (message.type === 'CLAIM_NEXT') return { ok: true, job: input };
        if (message.type === 'AIDESIGN_PAGE_API') {
          if (message.action === 'describe') {
            if (options.describeError) return { ok: false, error: options.describeError };
            return { ok: true, modes: message.page === 'design-2d' ? [standardMode] : options.vipModes ?? [vipMode] };
          }
          if (message.action === 'create') return options.createError ? { ok: false, error: 'response lost', notSubmitted: false } : { ok: true, value: { job_id: remoteId } };
          if (message.action === 'recover') return { ok: true, value: null, submitting: true };
          if (message.action === 'poll') return { ok: true, value: { state: 'done', result: { results: [{ success: true, image_url: 'https://example.com/vip-output.png' }] } } };
        }
        if (message.type === 'UPDATE_JOB' && (['FAILED', 'REMOTE_RUNNING', 'COMPLETED'].includes(message.payload.status) || /không gửi lại|không tự gửi lại/.test(message.payload.message))) finish(message.payload);
        return { ok: true };
      },
    } },
  });
  const timer = setTimeout(() => finish({ status: 'TIMEOUT' }), 1500);
  try { return { result: await completed, messages, stored, navigations }; }
  finally { clearTimeout(timer); }
}

test('VIP wins whenever allowed; standard fallback is explicit and equivalent only', () => {
  assert.equal(contract.aidesignRoute('redesign_auto', [vipMode], [standardMode]).route, 'vip');
  assert.equal(contract.aidesignRoute('redesign_auto', [{ ...vipMode, allowed: false }]), null);
  assert.equal(contract.aidesignRoute('redesign_auto', [], [standardMode]).route, 'standard');
  assert.throws(() => contract.aidesignRoute('redesign_style', [], [standardMode]), /không có mode dự phòng/);
  assert.throws(() => contract.aidesignRoute('redesign_auto', [], []), /đều không khả dụng/);
});

test('VIP Redesign keeps Template Series instruction; Style uses exact current library IDs', () => {
  assert.equal(contract.aidesignValues(contract.aidesignMode('redesign'), row).thay_doi, row.changeInstruction);
  assert.equal(contract.aidesignValues(contract.aidesignMode('redesign_style'), { ...row, bodongOptions: { studioValue: 'Kawaii / Chibi' } }).style, 'kawaii');
  assert.equal(contract.aidesignStyle("St. Patrick's Day"), 'stpatricks');
  assert.equal(contract.aidesignStyle('retro_vintage'), 'retro_vintage');
  assert.throws(() => contract.aidesignStyle('invented'), /không tự thay/);
});

test('fresh worker submits VIP mode/page and retains selected route in its checkpoint', async () => {
  const { result, messages, stored } = await worker();
  assert.equal(result.status, 'REMOTE_RUNNING');
  const create = messages.filter(m => m.type === 'AIDESIGN_PAGE_API' && m.action === 'create');
  assert.equal(create.length, 1);
  assert.equal(create[0].page, 'design-2d-vip');
  assert.equal(create[0].mode, vipMode.id);
  assert.equal(result.remoteRequest.route, 'vip');
  assert.equal(stored[`ideaRadarAidesignCheckpointV1:${id}`].route, 'vip');
});

test('definite VIP denial before submission uses standard once, never a different logical mode', async () => {
  const { result, messages } = await worker(job, { vipModes: [{ ...vipMode, allowed: false }], path: '/design-2d' });
  assert.equal(result.status, 'REMOTE_RUNNING');
  const create = messages.filter(m => m.type === 'AIDESIGN_PAGE_API' && m.action === 'create');
  assert.equal(create.length, 1);
  assert.equal(create[0].page, 'design-2d');
  assert.equal(create[0].mode, 'redesign_auto');
  assert.equal(result.remoteRequest.route, 'standard');
});

test('read/network errors and changed prices do not silently fall back or spend credit', async () => {
  for (const options of [{ describeError: 'network failed' }, { vipModes: [{ ...vipMode, price: 2 }] }]) {
    const { result, messages } = await worker(job, options);
    assert.equal(result.status, 'FAILED');
    assert.equal(messages.some(m => m.action === 'create' || m.page === 'design-2d'), false);
  }
});

test('existing standard remote job is polled by exact ID even when VIP cannot be read', async () => {
  const { result, messages, navigations } = await worker({ ...job, status: 'REMOTE_RUNNING', remoteRequest: { id: remoteId, route: 'standard' } }, { describeError: 'VIP offline' });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(messages.find(m => m.action === 'poll').remoteId, remoteId);
  assert.equal(messages.some(m => m.action === 'describe' || m.action === 'create'), false);
  assert.deepEqual(navigations, []);
});

test('ambiguous receipt or lost create response never moves to fallback or submits twice', async () => {
  const uncertain = await worker(job, { checkpoint: { submitting: true, receiptId: '22222222-2222-4222-8222-222222222222', route: 'vip' } });
  assert.equal(uncertain.result.status, 'SUBMITTED');
  assert.equal(uncertain.messages.some(m => m.action === 'create' || m.action === 'describe'), false);
  const lost = await worker(job, { createError: true });
  assert.equal(lost.result.status, 'SUBMITTED');
  assert.equal(lost.messages.filter(m => m.action === 'create').length, 1);
  assert.equal(lost.messages.some(m => m.page === 'design-2d'), false);
  assert.equal(lost.stored[`ideaRadarAidesignCheckpointV1:${id}`].submitting, true);
});

test('remote VIP route survives normal poll updates and backend restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'idea-vip-route-'));
  try {
    const service = new BodongJobService({ baseDirectory: directory });
    const saved = service.createJob({ mode: 'redesign_auto', rows: [row], autoRun: true });
    service.updateJob(saved.jobId, { status: 'SUBMITTED', remoteRequest: { id: remoteId, route: 'vip', mode: vipMode.id } });
    service.updateJob(saved.jobId, { status: 'REMOTE_RUNNING', remoteRequest: { status: 'running' } });
    const remote = new BodongJobService({ baseDirectory: directory }).getJob(saved.jobId).remoteRequest;
    assert.equal(remote.route, 'vip');
    assert.equal(remote.mode, vipMode.id);
    assert.equal(remote.id, remoteId);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
