import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDataDirectory, ensurePrivateDataRoot } from "./secure-settings-store.js";
import { DEFAULT_ETSY_PACING } from "../../extension/etsy-pacing.js";

export const DEFAULT_WORKFLOW_SETTINGS = Object.freeze({
  backgroundBrowserWorkers: true,
  etsyPacing: DEFAULT_ETSY_PACING,
  autoRetryQaMaxAttempts: 3,
  failedJobRetryMaxAttempts: 2,
  autoResumeInterruptedMaxAttempts: 10,
  templateSeriesMaxItems: 100,
});

export class WorkflowSettingsStore {
  constructor({ baseDirectory = defaultDataDirectory() } = {}) {
    this.baseDirectory = resolve(baseDirectory);
    this.settingsPath = join(this.baseDirectory, "workflow-settings.json");
  }

  load() {
    if (!existsSync(this.settingsPath)) return structuredClone(DEFAULT_WORKFLOW_SETTINGS);
    try {
      const stored = JSON.parse(readFileSync(this.settingsPath, "utf8"));
      return normalizeWorkflowSettings(stored);
    } catch {
      return structuredClone(DEFAULT_WORKFLOW_SETTINGS);
    }
  }

  save(value) {
    const settings = normalizeWorkflowSettings(value, { strict: true });
    ensurePrivateDataRoot(this.baseDirectory);
    const payload = JSON.stringify({ version: 1, ...settings, updatedAt: new Date().toISOString() }, null, 2);
    const temporaryPath = `${this.settingsPath}.tmp`;
    writeFileSync(temporaryPath, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, this.settingsPath);
    return settings;
  }
}

export function normalizeWorkflowSettings(value = {}, { strict = false } = {}) {
  return {
    backgroundBrowserWorkers: value.backgroundBrowserWorkers !== false,
    etsyPacing: {
      enabled: value.etsyPacing?.enabled !== false,
      minIntervalSeconds: normalizeInteger(value.etsyPacing?.minIntervalSeconds, DEFAULT_ETSY_PACING.minIntervalSeconds, 4, 120, strict, "Khoảng cách giữa các trang Etsy (giây)"),
      pagesBeforeBreak: normalizeInteger(value.etsyPacing?.pagesBeforeBreak, DEFAULT_ETSY_PACING.pagesBeforeBreak, 3, 100, strict, "Số trang Etsy trước khi nghỉ"),
      breakMinutes: normalizeInteger(value.etsyPacing?.breakMinutes, DEFAULT_ETSY_PACING.breakMinutes, 1, 120, strict, "Thời gian nghỉ Etsy (phút)"),
    },
    autoRetryQaMaxAttempts: normalizeInteger(value.autoRetryQaMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.autoRetryQaMaxAttempts, 1, 10, strict, "Số attempt tự retry Vision QA"),
    failedJobRetryMaxAttempts: normalizeInteger(value.failedJobRetryMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.failedJobRetryMaxAttempts, 0, 10, strict, "Số lần thử lại mỗi mẫu lỗi"),
    autoResumeInterruptedMaxAttempts: normalizeInteger(value.autoResumeInterruptedMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.autoResumeInterruptedMaxAttempts, 1, 50, strict, "Số lần tự nối lại batch"),
    templateSeriesMaxItems: normalizeInteger(value.templateSeriesMaxItems, DEFAULT_WORKFLOW_SETTINGS.templateSeriesMaxItems, 1, 500, strict, "Số giá trị đích tối đa"),
  };
}

function normalizeInteger(value, fallback, minimum, maximum, strict, label) {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  if (Number.isInteger(number) && number >= minimum && number <= maximum) return number;
  if (strict) throw new Error(`${label} phải là số nguyên từ ${minimum} đến ${maximum}`);
  return fallback;
}
