import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowSettingsStore, DEFAULT_WORKFLOW_SETTINGS } from "../src/settings/workflow-settings-store.js";

test("persists workflow attempt limits and only changes them on the next save", () => {
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-workflow-settings-"));
  const first = new WorkflowSettingsStore({ baseDirectory: directory });
  assert.deepEqual(first.load(), structuredClone(DEFAULT_WORKFLOW_SETTINGS));
  first.save({ backgroundBrowserWorkers: false, etsyPacing: { enabled: true, minIntervalSeconds: 15, pagesBeforeBreak: 20, breakMinutes: 10 }, autoRetryQaMaxAttempts: 5, failedJobRetryMaxAttempts: 2, autoResumeInterruptedMaxAttempts: 17, templateSeriesMaxItems: 240 });
  assert.deepEqual(new WorkflowSettingsStore({ baseDirectory: directory }).load(), {
    backgroundBrowserWorkers: false,
    etsyPacing: { enabled: true, minIntervalSeconds: 15, pagesBeforeBreak: 20, breakMinutes: 10 },
    autoRetryQaMaxAttempts: 5,
    failedJobRetryMaxAttempts: 2,
    autoResumeInterruptedMaxAttempts: 17,
    templateSeriesMaxItems: 240,
  });
});

test("rejects workflow limits outside the safe configurable ranges", () => {
  const store = new WorkflowSettingsStore({ baseDirectory: mkdtempSync(join(tmpdir(), "idea-radar-workflow-limits-")) });
  assert.throws(() => store.save({ autoRetryQaMaxAttempts: 0, autoResumeInterruptedMaxAttempts: 10, templateSeriesMaxItems: 100 }), /1 đến 10/);
  assert.throws(() => store.save({ autoRetryQaMaxAttempts: 3, failedJobRetryMaxAttempts: 11, autoResumeInterruptedMaxAttempts: 10, templateSeriesMaxItems: 100 }), /0 đến 10/);
  assert.throws(() => store.save({ autoRetryQaMaxAttempts: 3, autoResumeInterruptedMaxAttempts: 51, templateSeriesMaxItems: 100 }), /1 đến 50/);
  assert.throws(() => store.save({ autoRetryQaMaxAttempts: 3, autoResumeInterruptedMaxAttempts: 10, templateSeriesMaxItems: 501 }), /1 đến 500/);
  assert.throws(() => store.save({ etsyPacing: { pagesBeforeBreak: 0 } }), /3 đến 100/);
  assert.throws(() => store.save({ etsyPacing: { minIntervalSeconds: 1 } }), /4 đến 120/);
  assert.throws(() => store.save({ etsyPacing: { breakMinutes: 121 } }), /1 đến 120/);
});
