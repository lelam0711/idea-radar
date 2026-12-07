import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDataDirectory, ensurePrivateDataRoot } from "../settings/secure-settings-store.js";

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class RunStore {
  constructor({ baseDirectory = defaultDataDirectory() } = {}) {
    this.baseDirectory = resolve(baseDirectory);
    this.runsDirectory = join(this.baseDirectory, "runs");
    this.indexPath = join(this.runsDirectory, "index.json");
  }

  saveRun({ runId, name, data, activate = true } = {}) {
    const id = runId || randomUUID();
    this.#requireRunId(id);
    if (!data || typeof data !== "object") throw new Error("Run data is required");
    ensurePrivateDataRoot(this.baseDirectory);
    mkdirSync(this.runsDirectory, { recursive: true });
    const index = this.#readIndex();
    const existing = index.runs.find((item) => item.runId === id);
    const now = new Date().toISOString();
    const summary = {
      runId: id,
      name: cleanName(name) || existing?.name || "Untitled run",
      keyword: String(data.queryForm?.keyword ?? "").trim(),
      candidateCount: Number(data.result?.run?.uniqueCandidates ?? data.collectedItems?.length ?? 0),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.#writeJson(this.#runPath(id), { version: 1, ...summary, data });
    index.runs = [summary, ...index.runs.filter((item) => item.runId !== id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (activate !== false) index.activeRunId = id;
    this.#writeIndex(index);
    return summary;
  }

  listRuns() {
    const index = this.#readIndex();
    return { activeRunId: index.activeRunId, runs: index.runs };
  }

  getRun(runId) {
    this.#requireRunId(runId);
    const path = this.#runPath(runId);
    if (!existsSync(path)) throw new Error("Run not found");
    return JSON.parse(readFileSync(path, "utf8"));
  }

  getActiveRun() {
    const { activeRunId } = this.#readIndex();
    return activeRunId ? this.getRun(activeRunId) : null;
  }

  activateRun(runId) {
    this.getRun(runId);
    const index = this.#readIndex();
    index.activeRunId = runId;
    this.#writeIndex(index);
    return this.getRun(runId);
  }

  deleteRun(runId) {
    this.#requireRunId(runId);
    const index = this.#readIndex();
    const existed = index.runs.some((item) => item.runId === runId);
    rmSync(this.#runPath(runId), { force: true });
    index.runs = index.runs.filter((item) => item.runId !== runId);
    if (index.activeRunId === runId) index.activeRunId = index.runs[0]?.runId ?? null;
    this.#writeIndex(index);
    return { deleted: existed, activeRunId: index.activeRunId };
  }

  #readIndex() {
    if (!existsSync(this.indexPath)) return { version: 1, activeRunId: null, runs: [] };
    try {
      const value = JSON.parse(readFileSync(this.indexPath, "utf8"));
      return { version: 1, activeRunId: value.activeRunId ?? null, runs: Array.isArray(value.runs) ? value.runs : [] };
    } catch {
      return { version: 1, activeRunId: null, runs: [] };
    }
  }

  #writeIndex(index) {
    ensurePrivateDataRoot(this.baseDirectory);
    mkdirSync(this.runsDirectory, { recursive: true });
    this.#writeJson(this.indexPath, { version: 1, activeRunId: index.activeRunId, runs: index.runs });
  }

  #writeJson(path, value) {
    const temporaryPath = `${path}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
  }

  #runPath(runId) {
    return join(this.runsDirectory, `${runId}.json`);
  }

  #requireRunId(runId) {
    if (!RUN_ID.test(String(runId ?? ""))) throw new Error("Invalid run id");
  }
}

function cleanName(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, 120);
}
