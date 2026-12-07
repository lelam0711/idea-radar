import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunStore } from "../src/runs/run-store.js";
import { RELEASE_CONFIRMATION, SecureSettingsStore } from "../src/settings/secure-settings-store.js";

test("persists, switches, updates, and deletes runs", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-runs-"));
  const store = new RunStore({ baseDirectory: directory });
  const first = store.saveRun({ name: "Silly goose", data: { queryForm: { keyword: "silly goose" }, collectedItems: [{ productId: "A" }] } });
  const second = store.saveRun({ name: "Teacher", data: { queryForm: { keyword: "teacher" }, result: { run: { uniqueCandidates: 30 } } } });
  assert.equal(store.listRuns().activeRunId, second.runId);
  assert.equal(store.getRun(first.runId).data.queryForm.keyword, "silly goose");

  store.activateRun(first.runId);
  const reopened = new RunStore({ baseDirectory: directory });
  assert.equal(reopened.getActiveRun().runId, first.runId);
  reopened.saveRun({ runId: first.runId, name: "Silly goose updated", data: { queryForm: { keyword: "silly goose" }, refs: "url" } });
  assert.equal(reopened.listRuns().runs.find((item) => item.runId === first.runId).name, "Silly goose updated");

  reopened.activateRun(second.runId);
  reopened.saveRun({ runId: first.runId, name: "Background result", data: { queryForm: { keyword: "silly goose" }, refs: "background" }, activate: false });
  assert.equal(reopened.listRuns().activeRunId, second.runId, "background completion must not activate its owner run");
  assert.equal(reopened.getRun(first.runId).data.refs, "background");

  const deleted = reopened.deleteRun(first.runId);
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.activeRunId, second.runId);
});

test("release cleanup removes run history even when no API key was stored", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-release-runs-"));
  const runStore = new RunStore({ baseDirectory: directory });
  runStore.saveRun({ name: "Run", data: { queryForm: { keyword: "cats" } } });
  assert.equal(existsSync(runStore.runsDirectory), true);
  const secureStore = new SecureSettingsStore({ baseDirectory: directory });
  assert.equal(secureStore.clearAllPrivateData(RELEASE_CONFIRMATION), true);
  assert.equal(existsSync(directory), false);
});
