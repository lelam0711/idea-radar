import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { defaultDataDirectory, ensurePrivateDataRoot } from '../settings/secure-settings-store.js';
import { AmazonCollectorService } from './amazon-collector-service.js';
import { resolveProductProfile } from './product-profiles.js';
import { amazonMarketFailures, amazonRisk, amazonTitleMatches } from '../../extension/amazon-rules.js';

const ID = /^[0-9a-f-]{36}$/i;
const terminal = new Set(['COMPLETED','BLOCKED','FAILED','CANCELLED']);

// Upgrade the checkpoint, not the user's candidate library. Prior accepted
// ASINs stay intact; legacy short reads and the removed generic rule are
// revisited under the stricter policy when the user explicitly resumes.
function prepareRelatedResume(job) {
  job.config.relatedRiskTerms = (job.config.relatedRiskTerms || []).filter(term => String(term).trim().toLowerCase() !== 'rock band');
  const cp = job.checkpoint;
  if (job.config.collectionMode !== 'related_products' || !cp || cp.relatedReadPolicyVersion === 2) return;
  const through = Number(cp.sourceIndex) || 0;
  const rechecks = (cp.statuses || []).filter(audit => audit.stage === 'RELATED_SOURCE' && (
    ((audit.relatedSlotsRead || 0) < 8 && audit.status !== 'SOURCE_RISK_REJECTED')
    || (audit.items || []).some(row => row.reason === 'brand/copyright: rock band')
  )).map(audit => audit.productId);
  if (cp.sourceRows && cp.sources?.[through]) rechecks.push(cp.sources[through].productId);
  const ids = [...new Set(rechecks)].filter(id => cp.sources.some(source => source.productId === id));
  cp.relatedRecheckSourceIds = ids;
  cp.relatedResumeThrough = through;
  cp.sourceIndex = Math.min(through, ...ids.map(id => cp.sources.findIndex(source => source.productId === id)));
  cp.sourceRows = null; cp.childIndex = 0; cp.relatedReadPolicyVersion = 2;
}
export class AmazonChromeJobs {
  constructor({ baseDirectory = defaultDataDirectory(), runStore, ideaStore, now = () => Date.now() } = {}) {
    this.ideaStore = ideaStore;
    this.directory = join(baseDirectory, 'amazon-chrome-jobs'); this.baseDirectory = baseDirectory; this.runStore = runStore; this.now = now;
  }
  read(id) {
    if (!ID.test(String(id))) throw new Error('Invalid Amazon job ID');
    const job = JSON.parse(readFileSync(join(this.directory, `${id}.json`), 'utf8'));
    if (this.runStore) this.runStore.getRun(job.runId); // A deleted session cannot be resurrected by a late event.
    return job;
  }
  save(job) {
    ensurePrivateDataRoot(this.baseDirectory); mkdirSync(this.directory, { recursive: true });
    job.updatedAt = this.now(); const file = join(this.directory, `${job.jobId}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify(job), { mode: 0o600 }); renameSync(`${file}.tmp`, file); return job;
  }
  public(job) { return { jobId: job.jobId, runId: job.runId, status: job.status, message: job.message,
    updatedAt: job.updatedAt, result: job.result ?? null, progress: { sources: job.checkpoint?.sources?.length || 0,
      sourceIndex: job.checkpoint?.sourceIndex || 0, candidates: job.checkpoint?.items?.length || 0 } }; }
  async create(payload, runId) {
    const owner = this.runStore?.getRun(runId);
    const pending = this.next(); if (pending) throw new Error('Một lượt quét Merch Chrome đang dở. Tiếp tục hoặc dừng lượt đó trước.');
    let config;
    const prepared = await new AmazonCollectorService({ runWorker: async value => { config = value; return { status: 'OK', items: [] }; } }).collect(payload);
    config.productRules = resolveProductProfile(config.productProfile);
    config.backgroundBrowserWorkers = payload.backgroundBrowserWorkers !== false;
    config.variationUrls = prepared.plan.variations.map(v => v.url);
    if (config.searchUrls?.length) config.variationUrls = config.searchUrls;
    const job = this.save({ jobId: randomUUID(), runId, payload, config, status: 'QUEUED', message: 'Chờ Companion trong Chrome', createdAt: this.now(), checkpoint: null });
    if (owner) this.runStore.saveRun({ runId, name: owner.name, activate: false, data: { ...owner.data, merchChromeJobId: job.jobId } });
    return this.public(job);
  }
  next() {
    if (!existsSync(this.directory)) return null;
    for (const file of readdirSync(this.directory).filter(f => /^[0-9a-f-]{36}\.json$/i.test(f)).sort()) {
      try { const job = this.read(file.slice(0,-5)); if (['QUEUED','RUNNING'].includes(job.status)) return job; } catch { /* deleted owner or invalid record */ }
    }
    return null;
  }
  deleteRunData(runId) {
    if (!existsSync(this.directory)) return 0;
    let removed = 0;
    for (const file of readdirSync(this.directory).filter(f => /^[0-9a-f-]{36}\.json$/i.test(f))) {
      const path = join(this.directory, file);
      try { if (JSON.parse(readFileSync(path, 'utf8')).runId === runId) { rmSync(path); removed++; } } catch { /* unrelated/invalid record */ }
    }
    return removed;
  }
  claim(id) {
    const job = this.read(id); if (terminal.has(job.status)) throw new Error(`Lượt quét đã ${job.status}; dùng Tiếp tục nếu đang tạm dừng.`);
    job.status = 'RUNNING'; this.save(job); return { config: job.config, checkpoint: job.checkpoint };
  }
  async action(id, action) {
    let job = this.read(id);
    if (action === 'resume' && job.status === 'QUEUED') return this.public(job);
    if (action === 'cancel') {
      if (!terminal.has(job.status) && job.checkpoint?.items?.length) {
        const config = job.config, cp = job.checkpoint;
        await this.event(id, { type: 'pause', report: { status: 'CANCELLED', cancelled: true, blocked: false, browser: 'chrome', locationReady: true,
          collectionMode: config.collectionMode, filterProfile: config.filterProfile.id, queries: config.queries,
          items: cp.items, statuses: cp.statuses || [], funnel: { targetSourceListings: config.sourceListingLimit, targetCandidates: config.limit, qualifiedCandidates: cp.items.length } } });
        job = this.read(id);
      }
      job.status = 'CANCELLED'; job.message = `Đã dừng quét Chrome · giữ ${job.result?.collection?.total || 0} ứng viên đã thu thập`;
    }
    else if (action === 'resume' && ['BLOCKED','FAILED','CANCELLED'].includes(job.status)) {
      const pending = this.next();
      if (pending && pending.jobId !== job.jobId) throw new Error('Một lượt quét Chrome khác đang chạy; dừng lượt đó trước khi nối lại.');
      prepareRelatedResume(job);
      job.status = 'QUEUED';
      const rechecks = job.checkpoint?.relatedRecheckSourceIds?.length || 0;
      job.message = rechecks ? `Chờ nối lại trong Chrome · kiểm tra lại ${rechecks} nguồn · giữ ${job.checkpoint.items.length} ứng viên đã lưu` : 'Chờ nối lại trong Chrome';
    }
    else throw new Error('Không thể tiếp tục lượt quét này');
    return this.public(this.save(job));
  }
  async event(id, event) {
    const job = this.read(id);
    if (terminal.has(job.status)) {
      if (event.type === 'complete' && job.status === 'COMPLETED') return this.public(job);
      throw new Error(`Lượt quét đã ${job.status}`);
    }
    if (event.checkpoint) {
      if (!Array.isArray(event.checkpoint.items) || event.checkpoint.items.length > job.config.limit
        || !Array.isArray(event.checkpoint.sources) || event.checkpoint.sources.length > 200) throw new Error('Checkpoint vượt giới hạn');
      job.checkpoint = event.checkpoint;
    }
    job.message = String(event.message || job.message).slice(0,500); job.status = 'RUNNING';
    if (['complete','pause','error'].includes(event.type)) {
      if (event.report) {
        const report = event.report;
        const seen = new Set();
        report.items = (report.items || []).filter(item => {
          if (!/^[A-Z0-9]{10}$/.test(item.productId) || seen.has(item.productId) || amazonRisk(item, job.config.relatedRiskTerms)
            || !amazonTitleMatches(item.title, job.config.productRules) || amazonMarketFailures(item, job.config.filterProfile).length) return false;
          seen.add(item.productId); item.productUrl = `https://www.amazon.com/dp/${item.productId}`; return true;
        }).slice(0, job.config.limit);
        report.total = report.items.length; report.collectionMode = job.config.collectionMode;
        job.result = await new AmazonCollectorService({ runWorker: async () => report }).collect(job.payload);
        job.result.candidateResult.run.chromeJobId = job.jobId;
        this.ideaStore?.ingest(job.result.candidateResult.candidates, { query: job.payload.keyword || job.result.plan?.keyword, runId: job.runId });
      }
      job.status = event.type === 'complete' ? 'COMPLETED' : event.type === 'pause' ? 'BLOCKED' : 'FAILED';
      if (job.result && this.runStore) {
        const owner = this.runStore.getRun(job.runId);
        if (owner.data.merchChromeJobId === job.jobId) this.runStore.saveRun({ runId: job.runId, name: owner.name, activate: false, data: {
          ...owner.data, plan: job.result.plan, result: job.result.candidateResult, collectedItems: job.result.collection.items,
          refs: job.result.collection.items.map(item => item.productUrl).join('\n'), selectedIds: [],
        } });
      }
    }
    return this.public(this.save(job));
  }
}
