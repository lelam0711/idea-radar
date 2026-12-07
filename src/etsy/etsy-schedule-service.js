import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDataDirectory, ensurePrivateDataRoot } from "../settings/secure-settings-store.js";

const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"]);
const ACTIVE = new Set(["RUNNING", "WAITING_FOR_COMPANION"]);

export class EtsyScheduleService {
  constructor({ etsySpy, baseDirectory = defaultDataDirectory(), now = () => Date.now(), tickMs = 5_000 } = {}) {
    if (!etsySpy) throw new Error("EtsyScheduleService requires EtsySpyService");
    this.etsySpy = etsySpy;
    this.baseDirectory = resolve(baseDirectory);
    this.directory = join(this.baseDirectory, "etsy-spy");
    this.dataPath = join(this.directory, "schedules.json");
    this.now = now;
    this.tickMs = tickMs;
    this.timer = null;
    this.ticking = false;
    this.handledBlockedJobId = null;
    this.data = this.#read();
    this.#recoverAfterRestart();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list() {
    return { schedules: this.data.schedules.map((item) => publicSchedule(item)) };
  }

  create(payload = {}) {
    const now = this.#iso();
    const schedule = normalizeSchedule({
      ...payload,
      scheduleId: randomUUID(),
      enabled: payload.enabled !== false,
      status: payload.enabled === false ? "PAUSED" : "IDLE",
      nextRunAt: payload.enabled === false ? null : now,
      createdAt: now,
      updatedAt: now,
      cycle: null,
      lastRunAt: null,
      lastCompletedAt: null,
      lastError: null,
    });
    this.data.schedules.push(schedule);
    this.#write();
    this.tick();
    return publicSchedule(schedule);
  }

  update(scheduleId, payload = {}) {
    const schedule = this.#get(scheduleId);
    const patch = {};
    for (const key of ["name", "keywords", "modes", "shopTarget", "listingTarget", "shopSort", "gapMinutes", "repeatEnabled", "repeatEveryMinutes", "missedRunPolicy"]) {
      if (Object.hasOwn(payload, key)) patch[key] = payload[key];
    }
    // The current cycle owns a snapshot. Editing only changes the next cycle
    // and must not restart, cancel, enable or duplicate an already-running job.
    const cycle = schedule.cycle ? { ...schedule.cycle, config: schedule.cycle.config ?? cycleConfig(schedule) } : null;
    const updated = normalizeSchedule({
      ...schedule,
      ...patch,
      scheduleId: schedule.scheduleId,
      createdAt: schedule.createdAt,
      updatedAt: this.#iso(),
      cycle,
    });
    Object.assign(schedule, updated);
    if (!schedule.repeatEnabled && !schedule.cycle && schedule.enabled && schedule.lastCompletedAt) {
      schedule.enabled = false;
      schedule.status = "COMPLETED";
      schedule.nextRunAt = null;
    }
    this.#write();
    return publicSchedule(schedule);
  }

  remove(scheduleId) {
    const schedule = this.#get(scheduleId);
    if (schedule.cycle?.activeJobId) this.#cancelQuietly(schedule.cycle.activeJobId);
    this.data.schedules = this.data.schedules.filter((item) => item.scheduleId !== schedule.scheduleId);
    this.#write();
    return { removed: true, scheduleId: schedule.scheduleId };
  }

  pause(scheduleId) {
    const schedule = this.#get(scheduleId);
    if (schedule.cycle?.activeJobId) {
      this.#cancelQuietly(schedule.cycle.activeJobId);
      const step = schedule.cycle.steps[schedule.cycle.stepIndex];
      if (step) Object.assign(step, { status: "PENDING", jobId: null, startedAt: null });
      schedule.cycle.activeJobId = null;
    }
    schedule.enabled = false;
    schedule.status = "PAUSED";
    schedule.updatedAt = this.#iso();
    this.#write();
    return publicSchedule(schedule);
  }

  resume(scheduleId) {
    const schedule = this.#get(scheduleId);
    schedule.enabled = true;
    schedule.status = schedule.cycle ? "WAITING" : "IDLE";
    schedule.nextRunAt = schedule.cycle ? schedule.nextRunAt : this.#iso();
    if (schedule.cycle) schedule.cycle.nextStepAt = this.#iso();
    schedule.lastError = null;
    schedule.updatedAt = this.#iso();
    this.#write();
    this.tick();
    return publicSchedule(schedule);
  }

  runNow(scheduleId) {
    const schedule = this.#get(scheduleId);
    if (schedule.cycle?.activeJobId) throw new Error("Lịch này đang có một lượt quét hoạt động.");
    schedule.enabled = true;
    schedule.status = schedule.cycle ? "WAITING" : "IDLE";
    schedule.nextRunAt = this.#iso();
    if (schedule.cycle) schedule.cycle.nextStepAt = this.#iso();
    schedule.updatedAt = this.#iso();
    this.#write();
    this.tick();
    return publicSchedule(schedule);
  }

  claimableJob() {
    this.tick();
    for (const schedule of this.data.schedules) {
      const jobId = schedule.enabled ? schedule.cycle?.activeJobId : null;
      if (!jobId) continue;
      try {
        const job = this.etsySpy.getJob(jobId);
        if (!TERMINAL.has(job.status)) return { jobId, scheduleId: schedule.scheduleId, cycleId: schedule.cycle.cycleId };
      } catch { /* tick sẽ khôi phục job bị mất sau restart */ }
    }
    return null;
  }

  tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let changed = false;
      const latestJob = this.etsySpy.latestJob();
      if (latestJob?.status === "BLOCKED" && this.handledBlockedJobId !== latestJob.jobId) {
        this.handledBlockedJobId = latestJob.jobId;
        for (const schedule of this.data.schedules) {
          if (!schedule.enabled) continue;
          if (schedule.cycle?.activeJobId === latestJob.jobId) this.#advance(schedule);
          schedule.enabled = false;
          schedule.status = latestJob.result?.pauseReason === "EMPTY_PAGE" ? "PAUSED_REVIEW" : "PAUSED_VERIFICATION";
          schedule.lastError = latestJob.message;
          schedule.updatedAt = this.#iso();
          changed = true;
        }
        if (changed) this.#write();
        return;
      }
      for (const schedule of this.data.schedules) {
        if (!schedule.enabled) continue;
        changed = this.#advance(schedule) || changed;
      }
      if (changed) this.#write();
    } finally {
      this.ticking = false;
    }
  }

  #advance(schedule) {
    let changed = false;
    const nowMs = this.now();
    const cycle = schedule.cycle;
    if (cycle?.activeJobId) {
      let job = null;
      try { job = this.etsySpy.getJob(cycle.activeJobId); } catch { /* server restarted */ }
      if (!job) {
        const step = cycle.steps[cycle.stepIndex];
        if (step) Object.assign(step, { status: "PENDING", jobId: null, startedAt: null });
        cycle.activeJobId = null;
        cycle.nextStepAt = this.#iso();
        schedule.status = "WAITING";
        changed = true;
      } else if (!TERMINAL.has(job.status)) {
        schedule.status = job.progress?.stage === "WAITING_FOR_COMPANION" ? "WAITING_FOR_COMPANION" : "RUNNING";
        schedule.updatedAt = job.updatedAt;
        return changed;
      } else {
        const step = cycle.steps[cycle.stepIndex];
        if (step) {
          step.status = job.status;
          step.finishedAt = this.#iso();
          step.message = job.message;
        }
        cycle.activeJobId = null;
        if (job.status === "BLOCKED") {
          schedule.enabled = false;
          schedule.status = job.result?.pauseReason === "EMPTY_PAGE" ? "PAUSED_REVIEW" : "PAUSED_VERIFICATION";
          schedule.lastError = job.message;
          schedule.updatedAt = this.#iso();
          return true;
        }
        if (job.status === "FAILED") schedule.lastError = job.message;
        cycle.stepIndex += 1;
        cycle.completedSteps = cycle.steps.filter((item) => item.status === "COMPLETED").length;
        cycle.failedSteps = cycle.steps.filter((item) => ["FAILED", "CANCELLED"].includes(item.status)).length;
        cycle.nextStepAt = new Date(nowMs + (cycle.config?.gapMinutes ?? schedule.gapMinutes) * 60_000).toISOString();
        schedule.status = "COOLDOWN";
        schedule.updatedAt = this.#iso();
        changed = true;
      }
    }

    if (schedule.cycle && schedule.cycle.stepIndex >= schedule.cycle.steps.length) {
      schedule.lastCompletedAt = this.#iso();
      schedule.status = schedule.repeatEnabled ? "IDLE" : "COMPLETED";
      schedule.enabled = schedule.repeatEnabled;
      schedule.nextRunAt = schedule.repeatEnabled ? new Date(nowMs + schedule.repeatEveryMinutes * 60_000).toISOString() : null;
      schedule.cycle = null;
      schedule.updatedAt = this.#iso();
      return true;
    }

    if (!schedule.cycle) {
      if (Date.parse(schedule.nextRunAt || "") > nowMs) return changed;
      schedule.cycle = makeCycle(schedule, this.#iso());
      schedule.lastRunAt = this.#iso();
      schedule.status = "WAITING";
      schedule.updatedAt = this.#iso();
      changed = true;
    }

    if (Date.parse(schedule.cycle.nextStepAt || "") > nowMs) return changed;
    if (this.#anotherJobIsRunning(schedule.cycle.activeJobId)) return changed;
    const step = schedule.cycle.steps[schedule.cycle.stepIndex];
    if (!step) return changed;
    const config = schedule.cycle.config ?? cycleConfig(schedule);
    try {
      const job = this.etsySpy.startScan({
        keyword: step.keyword,
        scanScope: step.scanScope,
        shopTarget: config.shopTarget,
        listingTarget: config.listingTarget,
        shopSort: config.shopSort,
        executor: "EXTENSION",
        scheduleId: schedule.scheduleId,
        scheduleCycleId: schedule.cycle.cycleId,
        scheduleStepId: step.stepId,
      });
      Object.assign(step, { status: "WAITING_FOR_COMPANION", jobId: job.jobId, startedAt: this.#iso() });
      schedule.cycle.activeJobId = job.jobId;
      schedule.status = "WAITING_FOR_COMPANION";
      schedule.updatedAt = this.#iso();
      return true;
    } catch (error) {
      if (!/đang chạy/i.test(String(error.message))) {
        schedule.lastError = String(error.message);
        schedule.status = "WAITING";
        schedule.updatedAt = this.#iso();
        return true;
      }
      return changed;
    }
  }

  #anotherJobIsRunning(ownJobId) {
    const latest = this.etsySpy.latestJob();
    return Boolean(latest && latest.jobId !== ownJobId && ACTIVE.has(latest.status));
  }

  #recoverAfterRestart() {
    let changed = false;
    for (const schedule of this.data.schedules) {
      if (!schedule.cycle?.activeJobId) continue;
      // Newer scan journals restore the exact job/cursor. Keep that identity
      // rather than orphaning it and creating another scan for the same step.
      try {
        const restored = this.etsySpy.getJob(schedule.cycle.activeJobId);
        if (restored && schedule.enabled) continue;
        if (restored && !TERMINAL.has(restored.status)) this.#cancelQuietly(restored.jobId);
      } catch { /* Older versions had only an in-memory scan job. */ }
      const step = schedule.cycle.steps[schedule.cycle.stepIndex];
      if (step) Object.assign(step, { status: "PENDING", jobId: null, startedAt: null });
      schedule.cycle.activeJobId = null;
      schedule.cycle.nextStepAt = this.#iso();
      schedule.status = schedule.enabled ? "WAITING" : "PAUSED";
      schedule.updatedAt = this.#iso();
      changed = true;
    }
    if (changed) this.#write();
  }

  #cancelQuietly(jobId) {
    try { this.etsySpy.cancelJob(jobId); } catch { /* job đã kết thúc hoặc bị mất */ }
  }

  #get(scheduleId) {
    const schedule = this.data.schedules.find((item) => item.scheduleId === String(scheduleId));
    if (!schedule) throw new Error("Không tìm thấy lịch Etsy");
    return schedule;
  }

  #iso() { return new Date(this.now()).toISOString(); }

  #read() {
    if (!existsSync(this.dataPath)) return { version: 1, schedules: [] };
    try {
      const value = JSON.parse(readFileSync(this.dataPath, "utf8"));
      return { version: 1, schedules: Array.isArray(value.schedules) ? value.schedules.map(normalizeStoredSchedule).filter(Boolean) : [] };
    } catch { return { version: 1, schedules: [] }; }
  }

  #write() {
    ensurePrivateDataRoot(this.baseDirectory);
    mkdirSync(this.directory, { recursive: true });
    const temporary = `${this.dataPath}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.data, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, this.dataPath);
  }
}

function normalizeStoredSchedule(value) {
  try { return normalizeSchedule(value); } catch { return null; }
}

function normalizeSchedule(value) {
  const keywords = normalizeKeywords(value.keywords);
  if (!keywords.length) throw new Error("Hãy nhập ít nhất một keyword Etsy.");
  const modes = [...new Set((Array.isArray(value.modes) ? value.modes : ["SEARCH_RESULTS", "DISCOVERED"])
    .map((item) => String(item).toUpperCase()).filter((item) => ["SEARCH_RESULTS", "DISCOVERED"].includes(item)))];
  if (!modes.length) throw new Error("Hãy chọn ít nhất một cách quét.");
  return {
    ...value,
    scheduleId: String(value.scheduleId),
    name: clean(value.name, 120) || keywords.slice(0, 2).join(" · "),
    keywords,
    modes,
    shopTarget: clamp(value.shopTarget, 1, 30, 8),
    listingTarget: clamp(value.listingTarget, 1, 100, 30),
    shopSort: value.shopSort === "custom" ? "custom" : "date_desc",
    gapMinutes: clamp(value.gapMinutes, 1, 1440, 20),
    repeatEnabled: value.repeatEnabled !== false,
    repeatEveryMinutes: clamp(value.repeatEveryMinutes, 20, 43_200, 60),
    missedRunPolicy: value.missedRunPolicy === "SKIP" ? "SKIP" : "RUN_ONCE",
    enabled: value.enabled !== false,
  };
}

function normalizeKeywords(value) {
  const items = Array.isArray(value) ? value : String(value || "").split(/[\n,]+/);
  return [...new Set(items.map((item) => clean(item, 200)).filter(Boolean))].slice(0, 100);
}

function makeCycle(schedule, now) {
  const steps = [];
  for (const keyword of schedule.keywords) {
    for (const scanScope of schedule.modes) {
      steps.push({ stepId: randomUUID(), keyword, scanScope, status: "PENDING", jobId: null, startedAt: null, finishedAt: null, message: null });
    }
  }
  return { cycleId: randomUUID(), config: cycleConfig(schedule), startedAt: now, stepIndex: 0, completedSteps: 0, failedSteps: 0, activeJobId: null, nextStepAt: now, steps };
}

function cycleConfig(schedule) {
  return { shopTarget: schedule.shopTarget, listingTarget: schedule.listingTarget, shopSort: schedule.shopSort, gapMinutes: schedule.gapMinutes };
}

function publicSchedule(schedule) {
  const copy = structuredClone(schedule);
  if (copy.cycle) {
    copy.progress = {
      current: Math.min(copy.cycle.stepIndex + 1, copy.cycle.steps.length),
      total: copy.cycle.steps.length,
      completed: copy.cycle.completedSteps,
      failed: copy.cycle.failedSteps,
      currentStep: copy.cycle.steps[copy.cycle.stepIndex] ?? null,
    };
  } else copy.progress = null;
  return copy;
}

function clean(value, maximum) {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, maximum);
}

function clamp(value, minimum, maximum, fallback) {
  const number = Math.trunc(Number(value));
  return Math.max(minimum, Math.min(maximum, Number.isFinite(number) ? number : fallback));
}
