import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDataDirectory, ensurePrivateDataRoot } from '../settings/secure-settings-store.js';
import { createSourceCandidate, stableHash } from '../domain/candidate.js';

const STATUSES = new Set(['NEW', 'WORTH_DOING', 'QUEUED', 'ARCHIVED', 'IGNORED']);
export class MerchIdeaStore {
  constructor({ baseDirectory = defaultDataDirectory(), now = () => new Date().toISOString() } = {}) {
    this.baseDirectory = resolve(baseDirectory); this.directory = join(this.baseDirectory, 'merch-spy');
    this.path = join(this.directory, 'library.json'); this.now = now;
  }
  read() {
    if (!existsSync(this.path)) return { version: 1, ideas: [], migrations: {} };
    try {
      const value = JSON.parse(readFileSync(this.path, 'utf8'));
      if (value.version !== 1 || !Array.isArray(value.ideas) || !value.migrations || typeof value.migrations !== 'object') throw new Error('Invalid library schema');
      return value;
    } catch (error) { throw new Error(`Không đọc được thư viện Merch; giữ nguyên file, không ghi đè. ${error.message}`); }
  }
  write(data) {
    ensurePrivateDataRoot(this.baseDirectory); mkdirSync(this.directory, { recursive: true });
    // Keep the previous valid generation; never treat a corrupt library as empty.
    if (existsSync(this.path)) { this.read(); copyFileSync(this.path, `${this.path}.bak`); }
    const temp = `${this.path}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 }); renameSync(temp, this.path);
  }
  snapshot() {
    const { ideas } = this.read();
    return { ideas, stats: { total: ideas.length, active: ideas.filter(x => !['ARCHIVED','IGNORED'].includes(x.workflowStatus)).length } };
  }
  referencesUpload(imageId) {
    return this.read().ideas.some(idea => JSON.stringify(idea.source).includes(`/v1/media/uploads/${imageId}`));
  }
  ingest(candidates, { query = '', runId = null, observedAt = null, migrationKey = null } = {}) {
    const normalized = (Array.isArray(candidates) ? candidates : []).map(normalizeIdeaCandidate).filter(Boolean);
    const data = this.read();
    const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    if (migrationKey && data.migrations[migrationKey] === digest) return false;
    const byKey = new Map(data.ideas.map(x => [x.ideaKey, x]));
    const now = observedAt || this.now();
    for (const candidate of normalized) {
      const key = identity(candidate), previous = byKey.get(key);
      const queries = [...new Set([...(previous?.sourceQueries || []), candidate.context?.query, query].filter(Boolean))];
      const next = {
        ...candidate,
        candidateId: previous?.candidateId || candidate.candidateId,
        source: mergeObserved(previous?.source, candidate.source),
        metadata: mergeObserved(previous?.metadata, candidate.metadata),
        ideaKey: key, workflowStatus: previous?.workflowStatus || 'NEW', notes: previous?.notes || '',
        sourceQueries: queries, sourceRunIds: [...new Set([...(previous?.sourceRunIds || []), runId].filter(Boolean))],
        firstSeenAt: previous?.firstSeenAt || now,
        lastUpdatedAt: previous?.lastUpdatedAt && previous.lastUpdatedAt > now ? previous.lastUpdatedAt : now,
      };
      byKey.set(key, next);
    }
    data.ideas = [...byKey.values()];
    if (migrationKey) data.migrations[migrationKey] = digest;
    if (normalized.length || migrationKey) this.write(data);
    return true;
  }
  ingestRun(run) {
    const candidates = [...(run.data?.result?.candidates || [])];
    const known = new Set(candidates.map(x => x.source?.productId).filter(Boolean));
    for (const item of run.data?.collectedItems || []) {
      if (known.has(item.productId) || /etsy\.com/i.test(item.productUrl || '')) continue;
      candidates.push(createSourceCandidate({ inputType: 'keyword', source: item, metadata: item,
        context: { query: run.data?.queryForm?.keyword, marketplace: run.data?.queryForm?.marketplace } }));
    }
    return this.ingest(candidates, { runId: run.runId, query: run.data?.queryForm?.keyword,
      observedAt: run.updatedAt, migrationKey: `run:${run.runId}` });
  }
  migrateRuns(runStore) {
    // Do not change, activate or delete any legacy session or its queue/output.
    for (const summary of [...runStore.listRuns().runs].sort((a,b) => a.updatedAt.localeCompare(b.updatedAt))) {
      this.ingestRun(runStore.getRun(summary.runId));
    }
    return this.snapshot();
  }
  update(ids, patch = {}) {
    if (!Array.isArray(ids) || !ids.length) throw new Error('Hãy chọn ít nhất một idea.');
    if (patch.workflowStatus !== undefined && !STATUSES.has(patch.workflowStatus)) throw new Error('Trạng thái idea không hợp lệ.');
    const wanted = new Set(ids.map(String)), data = this.read();
    data.ideas = data.ideas.map(idea => wanted.has(idea.candidateId) ? { ...idea,
      ...(patch.workflowStatus !== undefined ? { workflowStatus: patch.workflowStatus } : {}),
      ...(patch.notes !== undefined ? { notes: String(patch.notes).slice(0, 4000) } : {}),
      workflowUpdatedAt: this.now(),
    } : idea);
    this.write(data); return this.snapshot();
  }
}
function mergeObserved(old = {}, incoming = {}) {
  return { ...old, ...Object.fromEntries(Object.entries(incoming).filter(([,v]) => v !== null && v !== undefined && v !== '')) };
}
function identity(candidate) {
  const source = candidate.source;
  const asin = source.productId || String(source.productUrl || source.sourceUrl).match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1];
  return asin ? `asin:${candidate.context?.marketplace || 'amazon-us'}:${String(asin).toUpperCase()}`
    : `image:${stableHash(source.originalImageUrl || source.imageUrl || source.sourceUrl)}`;
}
function normalizeIdeaCandidate(raw) {
  if (!raw?.source || /etsy\.com/i.test(`${raw.source.productUrl || ''} ${raw.source.sourceUrl || ''}`)
    || /^DEMO-/i.test(raw.source.productId || '') || String(raw.source.imageUrl || '').startsWith('data:')) return null;
  if (!raw.source.productId && !raw.source.productUrl && !raw.source.imageUrl && !raw.source.sourceUrl) return null;
  const candidate = structuredClone(raw);
  candidate.candidateId ||= `cand_${stableHash(candidate.source.productId || candidate.source.imageUrl || candidate.source.sourceUrl)}`;
  candidate.metadata ||= {}; candidate.context ||= { marketplace: 'amazon-us' };
  return candidate;
}
