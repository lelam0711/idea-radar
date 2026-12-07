import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultDataDirectory, ensurePrivateDataRoot } from "../settings/secure-settings-store.js";
import { originalAmazonImageUrl } from "../media/amazon-image.js";
import { BODONG_MODES, resolveBodongMode } from "./bodong-mode-catalog.js";
import { compileOriginalRedesignInstruction } from "../domain/redesign-instruction.js";
import { DEFAULT_WORKFLOW_SETTINGS } from "../settings/workflow-settings-store.js";
import { analyticsPlatform } from "../../extension/bodong-analytics.js";
import { cleanAnalyticsRecord, analyticsWorkbook, analyticsOutputTargets } from "./bodong-analytics-report.js";

const JOB_ID = /^[0-9a-f-]{36}$/i;
const TERMINAL = new Set(["READY_FOR_REVIEW", "COMPLETED", "FAILED", "CANCELLED", "SKIPPED"]);
const UPDATE_STATUSES = new Set([
  "CLAIMED", "FILLING", "READY_FOR_REVIEW", "SUBMITTED", "COMPLETED", "FAILED",
  "SCHEDULED", "REMOTE_RUNNING", "MAINTENANCE", "MAINTENANCE_CLEARED",
]);
const STALL_AFTER_MS = 90_000;
const SUBMITTED_WITHOUT_OUTPUT_MS = 2 * 60_000;
const REMOTE_RUNNING_HARD_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_WATCHDOG_SCAN_MS = 2 * 60_000;
const OUTPUT_WATCHDOG_SCAN_MINUTES = OUTPUT_WATCHDOG_SCAN_MS / 60_000;
const MAINTENANCE_INTERVAL_MS = 5_000;
// Keep the server handshake tied to the exact extension build being served.
// A stale ZIP is caught by packaging tests; no second version constant can
// silently drift away from manifest.json anymore.
const COMPANION_VERSION = JSON.parse(
  readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"),
).version;
const ASSET_RECONCILIATION_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const ASSET_RECONCILIATION_TAIL_MS = 20 * 60_000;

export class BodongJobService {
  constructor({ baseDirectory = defaultDataDirectory(), now = () => new Date().toISOString() } = {}) {
    this.baseDirectory = resolve(baseDirectory);
    this.directory = join(this.baseDirectory, "bodong-bridge");
    this.bridgePath = join(this.directory, "bridge.json");
    this.controlPath = join(this.directory, "control.json");
    this.jobsPath = join(this.directory, "jobs.json");
    this.now = now;
    this.lastSeenAt = null;
    this.lastCheckpoint = null;
    this.jobHeartbeats = new Map();
    this.analyticsReportFingerprints = new Map();
    this.maintenanceTimer = null;
    this.pairingToken = this.#loadOrCreateToken();
    this.jobs = this.#loadJobs();
    this.activeBatchId = this.#loadActiveBatchId();
    if (this.jobs.length) this.#saveJobs();
  }

  startMaintenance({ intervalMs = MAINTENANCE_INTERVAL_MS } = {}) {
    if (this.maintenanceTimer) return this.maintenanceTimer;
    const delay = Math.max(1_000, Number(intervalMs) || MAINTENANCE_INTERVAL_MS);
    this.maintenanceTimer = setInterval(() => {
      try { this.runMaintenanceCycle(); } catch { /* keep the server alive; the next cycle retries */ }
    }, delay);
    this.maintenanceTimer.unref?.();
    return this.maintenanceTimer;
  }

  disableOutputQa() {
    const now = this.now();
    for (const job of this.jobs) {
      job.options ??= {};
      job.options.autoRetryQa = false;
      for (const attempt of job.attempts ?? []) {
        if (["PENDING", "RUNNING", "FAILED"].includes(attempt.qaStatus)) attempt.qaStatus = "NOT_REQUIRED";
      }
      job.qaStatus = (job.attempts ?? []).length ? "NOT_REQUIRED" : "WAITING_OUTPUT";
      job.qaError = null;
      if (job.autoRetryState && job.autoRetryState.status !== "TERMINAL") {
        job.autoRetryState = { status: "DISABLED", updatedAt: now };
      }
    }
    for (const job of this.jobs
      .filter((item) => item.status === "COMPLETED" && item.batchId && item.sequence)
      .sort((left, right) => left.sequence.index - right.sequence.index)) {
      this.#releaseNextSequenceJob(job);
    }
    this.#saveJobs();
  }

  runMaintenanceCycle() {
    this.#advanceOutputWatchdogs();
    this.#activateDueInterruptedRecoveries();
    this.#refreshActiveBatchId();
  }

  bridgeInfo() {
    return {
      pairingToken: this.pairingToken,
      lastSeenAt: this.lastSeenAt,
      connected: Boolean(this.lastSeenAt && Date.parse(this.now()) - Date.parse(this.lastSeenAt) < 45_000),
      checkpoint: this.lastCheckpoint,
      requiredVersion: COMPANION_VERSION,
      extensionDownload: "/idea-radar-bodong-companion.zip",
      workerConcurrency: Math.max(1, ...this.jobs.filter((job) => job.batchId === this.activeBatchId && !TERMINAL.has(job.status)).map((job) => job.sequence?.concurrency ?? 1)),
      hasActiveWork: Boolean(this.activeBatchId && this.#batchHasPendingWork(this.jobs.filter((job) => job.batchId === this.activeBatchId)))
        || this.jobs.some(job => job.platform === 'aidesign-v1' && !job.batchId && !TERMINAL.has(job.status)),
    };
  }

  authenticate(token, checkpoint = null) {
    const supplied = Buffer.from(String(token ?? ""));
    const expected = Buffer.from(this.pairingToken);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error("Invalid Idea Radar pairing token");
    // A legacy GET ping carries no checkpoint. It proves only that the token
    // is valid; it must not make the UI report a compatible Companion or
    // erase the last versioned checkpoint sent by the current build.
    if (!checkpoint || typeof checkpoint !== "object") return true;
    this.lastSeenAt = this.now();
    this.lastCheckpoint = {
      jobId: JOB_ID.test(String(checkpoint.jobId ?? "")) ? checkpoint.jobId : null,
      stage: cleanText(checkpoint.stage, 80) || null,
      error: cleanText(checkpoint.error, 700) || null,
      page: cleanText(checkpoint.page, 200) || null,
      index: Number(checkpoint.index) || null,
      total: Number(checkpoint.total) || null,
      version: cleanText(checkpoint.version, 30) || null,
      receivedAt: this.lastSeenAt,
    };
    const jobId = JOB_ID.test(String(checkpoint?.jobId ?? "")) ? checkpoint.jobId : null;
    if (jobId) {
      const job = this.jobs.find((item) => item.jobId === jobId);
      if (job && (!job.batchId || job.batchId === this.activeBatchId)) {
        this.jobHeartbeats.set(jobId, {
          lastSeenAt: this.lastSeenAt,
          stage: cleanText(checkpoint?.stage, 80) || null,
          page: cleanText(checkpoint?.page, 200) || null,
          index: Number(checkpoint?.index) || job.sequence?.index || null,
          total: Number(checkpoint?.total) || job.sequence?.total || null,
        });
      }
    }
    return true;
  }

  createJob({ runId = null, mode: requestedMode = "single_hd", rows, options = {}, autoRun = false, batchId = null, sequence = null } = {}) {
    if (!Array.isArray(rows) || !rows.length) throw new Error("Execution queue is empty");
    if (rows.length > 50) throw new Error("A Bodong job is limited to 50 rows");
    const mode = resolveBodongMode(requestedMode, rows.length);
    const profile = BODONG_MODES[mode];
    const needsInstruction = ["prompt", "bulk-prompt", "bootleg"].includes(profile.contract);
    const cleanRows = rows.map((row, index) => cleanRow(row, index, needsInstruction));
    const effectiveOptions = rows.length === 1 ? { ...options, ...rowBodongOptions(mode, rows[0]) } : options;
    const mainMockupCount = cleanRows.filter((row) => row.imageSource?.startsWith("amazon-product-main")).length;
    const now = this.now();
    const job = {
      jobId: randomUUID(), batchId, runId, mode, modeProfile: profile, options: cleanOptions(effectiveOptions), autoRun: Boolean(autoRun), status: "QUEUED",
      platform: 'aidesign-v1',
      sequence: cleanSequence(sequence),
      rows: cleanRows, progress: { completed: 0, total: cleanRows.length },
      attempts: [], qaStatus: "WAITING_OUTPUT", qaSummary: null, qaError: null, remoteSchedule: null, remoteRequest: null,
      message: `${mainMockupCount ? `Đã lấy ${mainMockupCount}/${cleanRows.length} main mockup Amazon · ` : ""}Đang chờ Bodong Companion nhận job`, error: null,
      createdAt: now, updatedAt: now, claimedAt: null, completedAt: null,
      history: [{ status: "QUEUED", at: now, message: "Job created" }],
    };
    this.jobs.unshift(job);
    // Never discard active work or history silently when the library grows.
    this.#saveJobs();
    return this.publicJob(job);
  }

  createSequentialBatch({ runId = null, mode = "single_hd", rows, options = {}, autoRun = true, intervalSeconds = 30, concurrency = 1 } = {}) {
    if (!Array.isArray(rows) || rows.length < 2) throw new Error("Sequential Single needs at least 2 queue rows");
    if (rows.length > 500) throw new Error("A sequential batch is limited to 500 rows");
    const formOnlyProbe = options.formOnlyProbe === true;
    if (!autoRun && !formOnlyProbe) throw new Error("Sequential Single requires Auto Run");
    if (formOnlyProbe && rows.length > 5) throw new Error("A form-only probe is limited to five workers");
    const batchId = randomUUID();
    const total = rows.length;
    const interval = Math.max(15, Math.min(120, Number(intervalSeconds) || 30));
    const singleMode = singleModeFor(mode);
    const parallelism = Math.max(1, Math.min(5, Math.trunc(Number(concurrency) || 1)));
    if (parallelism > 1 && rows.length > 100) throw new Error("Parallel batch supports at most 100 rows");
    const jobs = rows.map((row, index) => this.createJob({
      runId,
      mode: singleMode,
      rows: [row],
      options: { ...options, ...rowBodongOptions(singleMode, row) },
      autoRun: formOnlyProbe ? false : autoRun,
      batchId,
      sequence: {
        index: index + 1,
        total,
        intervalSeconds: interval,
        concurrency: parallelism,
        notBefore: parallelism > 1 || index === 0 ? this.now() : null,
      },
    }));
    this.activeBatchId = batchId;
    this.#saveControl();
    return this.getBatch(batchId);
  }

  getBatch(batchId) {
    this.#requireJobId(batchId);
    this.#advanceOutputWatchdogs();
    this.#activateDueInterruptedRecoveries();
    const jobs = this.jobs.filter((job) => job.batchId === batchId).sort((a, b) => a.sequence.index - b.sequence.index);
    if (!jobs.length) throw new Error("Sequential batch not found");
    const submitted = jobs.filter((job) => ["SUBMITTED", "REMOTE_RUNNING", "COMPLETED", "SKIPPED"].includes(job.status)
      || job.remoteRequest?.id || job.history?.some(entry => entry.status === 'SUBMITTED')).length;
    const concurrency = jobs[0].sequence?.concurrency ?? 1;
    const inflight = jobs.filter((job) => ["CLAIMED", "FILLING", "SUBMITTED", "REMOTE_RUNNING"].includes(job.status));
    const completed = jobs.filter((job) => job.status === "COMPLETED").length;
    const skipped = jobs.filter((job) => job.status === "SKIPPED").length;
    const failed = jobs.filter((job) => job.status === "FAILED").length;
    const failedJob = jobs.find((job) => job.status === "FAILED");
    const cancelled = jobs.filter((job) => job.status === "CANCELLED").length;
    const maintenanceJob = jobs.find((job) => job.status === "PAUSED_MAINTENANCE");
    const active = jobs.find((job) => ["CLAIMED", "FILLING", "SUBMITTED", "REMOTE_RUNNING", "PAUSED_MAINTENANCE"].includes(job.status));
    const waiting = jobs.find((job) => job.status === "QUEUED" && job.sequence?.notBefore);
    const stalledJob = jobs.find((job) => this.#stalledInfo(job).stalled);
    const scanningJob = jobs.find((job) => !TERMINAL.has(job.status) && job.outputWatchdog?.status === "SCANNING_OUTPUTS");
    const recoveringJob = jobs.find((job) => ["FAILED", "QUEUED"].includes(job.status)
      && ["SCHEDULED", "RUNNING"].includes(job.interruptionRecovery?.status));
    const globallyPausedForMaintenance = this.#maintenanceActive() && jobs.some((job) => !TERMINAL.has(job.status));
    const status = maintenanceJob || globallyPausedForMaintenance ? "PAUSED_MAINTENANCE"
      : scanningJob ? "VERIFYING_OUTPUT" : recoveringJob ? "RECOVERING" : failed && !(concurrency > 1 && jobs.some((job) => !TERMINAL.has(job.status))) ? "FAILED"
      : completed + skipped === jobs.length ? skipped ? "COMPLETED_WITH_SKIPS" : "COMPLETED"
      : cancelled && completed + skipped + cancelled === jobs.length ? "CANCELLED"
        : active || submitted || completed ? "RUNNING" : "QUEUED";
    return {
      batchId,
      runId: jobs[0].runId ?? null,
      status,
      maintenance: maintenanceJob?.maintenancePause ?? (globallyPausedForMaintenance ? {
        status: "DETECTED", detectedAt: this.lastSeenAt, reason: "Bodong đang trong thời gian bảo trì",
      } : null),
      stalled: Boolean(stalledJob),
      stalledJobId: stalledJob?.jobId ?? null,
      stalledReason: stalledJob ? this.#stalledInfo(stalledJob).stalledReason : null,
      mode: jobs[0].mode,
      concurrency,
      activeIndices: inflight.map((job) => job.sequence.index),
      intervalSeconds: jobs[0].sequence.intervalSeconds,
      progress: { submitted, completed, skipped, failed, cancelled, total: jobs.length, current: active?.sequence.index ?? scanningJob?.sequence.index ?? recoveringJob?.sequence.index ?? failedJob?.sequence.index ?? waiting?.sequence.index ?? Math.min(completed + skipped + 1, jobs.length) },
      jobs: jobs.map((job) => ({
        jobId: job.jobId, batchId: job.batchId, runId: job.runId ?? null, platform: job.platform, mode: job.mode, modeProfile: job.modeProfile,
        status: job.status, index: job.sequence.index, title: job.rows[0]?.title ?? null,
        message: job.message, error: job.error, attempts: job.attempts ?? [], qaStatus: job.qaStatus ?? "WAITING_OUTPUT",
        qaSummary: job.qaSummary ?? null, rows: job.rows, options: job.options, autoRetryState: job.autoRetryState ?? null,
        updatedAt: job.updatedAt, recoverable: this.#canRecoverJob(job),
        recoveryAction: this.#recoveryAction(job),
        interruptionRecovery: job.interruptionRecovery ?? null, outputWatchdog: job.outputWatchdog ?? null,
        maintenancePause: job.maintenancePause ?? null,
        remoteRequest: job.remoteRequest ?? null, remoteSchedule: job.remoteSchedule ?? null,
        analyticsUnassignedOutputs: job.analyticsUnassignedOutputs ?? [], analyticsReportError: job.analyticsReportError ?? null,
        tracker: this.#trackerInfo(job), ...this.#stalledInfo(job),
      })),
    };
  }

  getJob(jobId) {
    this.#requireJobId(jobId);
    this.#advanceOutputWatchdogs();
    this.#activateDueInterruptedRecoveries();
    const job = this.jobs.find((item) => item.jobId === jobId);
    if (!job) throw new Error("Bodong job not found");
    return this.publicJob(job);
  }

  listScheduledJobs() {
    return this.jobs
      .filter((job) => ["SCHEDULED", "REMOTE_RUNNING"].includes(job.status) && job.remoteSchedule?.id)
      .map((job) => this.publicJob(job));
  }

  listDirectJobs() {
    return this.jobs
      .filter((job) => ["SUBMITTED", "REMOTE_RUNNING"].includes(job.status) && !job.remoteSchedule?.id
        && (!job.batchId || job.batchId === this.activeBatchId))
      .map((job) => this.publicJob(job));
  }

  listAnalyticsJobs() {
    const now = Date.parse(this.now());
    return this.jobs.filter(job => analyticsPlatform(job.options?.analyticsPlatform) && analyticsOutputTargets(job).some(attempt =>
      !attempt.analytics && (attempt.analyticsStatus !== "UNAVAILABLE" || now - Date.parse(attempt.analyticsCheckedAt || 0) > 5 * 60_000)))
      .map(job => ({ jobId: job.jobId, platform: job.options.analyticsPlatform, executionPlatform: job.platform || null,
        attempts: analyticsOutputTargets(job).filter(a => !a.analytics).map(a => ({ attemptId: a.attemptId || null, imageUrl: a.imageUrl, remoteAssetId: a.remoteAssetId || null, analyticsStatus: a.analyticsStatus || 'PENDING' })) }));
  }

  syncAnalytics(jobId, { records = [], error = null } = {}) {
    const job = this.jobs.find(item => item.jobId === jobId);
    if (!job) throw new Error("Bodong job not found");
    const platform = analyticsPlatform(job.options?.analyticsPlatform);
    if (!platform) return this.publicJob(job); // Off means PNG-only, even if Bodong has old metadata.
    if (!Array.isArray(records)) throw new Error("Analytics records phải là một danh sách");
    const targets = analyticsOutputTargets(job);
    job.analyticsUnassignedOutputs = targets.filter(output => output.unassigned);
    for (const attempt of targets) {
      if (attempt.analytics) continue;
      const matches = records.filter(record => record?.image_url === attempt.imageUrl && analyticsPlatform(record.platform) === platform)
        .sort((a, b) => Date.parse(b.updated_at || b.created_at || 0) - Date.parse(a.updated_at || a.created_at || 0));
      let record = null;
      let recordError = error;
      for (const match of matches) {
        try { record = cleanAnalyticsRecord(match, platform, attempt.imageUrl); }
        catch (failure) { recordError = failure.message; }
        if (record) break;
      }
      if (record) { attempt.analytics = record; attempt.analyticsStatus = "READY"; attempt.analyticsError = null; }
      else {
        attempt.analyticsStatus = Date.parse(this.now()) - Date.parse(attempt.capturedAt) > 30 * 60_000 ? "UNAVAILABLE" : "PENDING";
        attempt.analyticsError = recordError ? cleanText(recordError, 500) : null;
      }
      attempt.analyticsCheckedAt = this.now();
    }
    this.#saveJobs();
    return this.publicJob(job);
  }

  analyticsReport(scopeId) {
    this.#requireJobId(scopeId);
    const jobs = this.jobs.filter(job => job.batchId === scopeId || (!job.batchId && job.jobId === scopeId));
    if (!jobs.length) throw new Error("Bodong job/batch not found");
    if (!jobs.some(job => analyticsPlatform(job.options?.analyticsPlatform))) throw new Error("Chuỗi này không bật Platform Analytics");
    return analyticsWorkbook(jobs.sort((a,b) => (a.sequence?.index || 0) - (b.sequence?.index || 0)));
  }

  #writeAnalyticsReport(job) {
    if (!analyticsPlatform(job.options?.analyticsPlatform) || !analyticsOutputTargets(job).length) return;
    try {
      const scopeId = job.batchId || job.jobId;
      const directory = join(this.directory, "analytics");
      mkdirSync(directory, { recursive: true });
      const path = join(directory, `${scopeId}.xlsx`);
      writeFileSync(`${path}.tmp`, this.analyticsReport(scopeId));
      renameSync(`${path}.tmp`, path);
      job.analyticsReportError = null;
    } catch (error) {
      // An open Excel file / disk failure must never turn a captured PNG into
      // a failed design or spend credit on a generation retry.
      job.analyticsReportError = cleanText(error.message, 500);
    }
  }

  findLatestRecoverableBatch(runId) {
    const owner = cleanText(runId, 100);
    if (!owner) return null;
    const batchIds = [...new Set(this.jobs.filter((job) => job.runId === owner && job.batchId).map((job) => job.batchId))];
    batchIds.sort((left, right) => {
      const newest = (batchId) => Math.max(...this.jobs.filter((job) => job.batchId === batchId).map((job) => Date.parse(job.updatedAt) || 0));
      return newest(right) - newest(left);
    });
    for (const batchId of batchIds) {
      const batch = this.getBatch(batchId);
      if (batch.jobs.some((job) => job.recoverable)) return batch;
    }
    return null;
  }

  claimNext({ workerId = null, platform = null, workerPool = null } = {}) {
    this.#advanceOutputWatchdogs();
    this.#activateDueInterruptedRecoveries();
    const active = this.jobs.filter((item) => (["CLAIMED", "FILLING", "SUBMITTED", "REMOTE_RUNNING", "PAUSED_MAINTENANCE"].includes(item.status)
        || (item.status === "READY_FOR_REVIEW" && item.options?.formOnlyProbe))
      && (!platform || item.platform === platform) && !isRemoteScheduledExecution(item)
      && (!item.batchId || item.batchId === this.activeBatchId));
    const owner = cleanText(workerId, 80) || null;
    const owned = owner && active.find((job) => job.executionWorkerId === owner);
    if (owned?.status === "READY_FOR_REVIEW") return null; // Hold one completed probe per worker until cleanup.
    if (owned) return { ...this.publicJob(owned), resumeTracking: ["SUBMITTED", "REMOTE_RUNNING"].includes(owned.status) };
    // Reload clears Chrome's session worker registry. A new owned tab may
    // adopt tracking from a vanished worker, but must never create that image
    // again. Only the authenticated extension supplies its current owned pool.
    if (owner && platform === 'aidesign-v1' && Array.isArray(workerPool) && workerPool.includes(owner)) {
      const orphan = active.find(item => ['SUBMITTED','REMOTE_RUNNING'].includes(item.status)
        && item.executionWorkerId && !workerPool.includes(item.executionWorkerId));
      if (orphan) {
        orphan.executionWorkerId = owner;
        orphan.updatedAt = this.now();
        orphan.history.push({ status: orphan.status, at: orphan.updatedAt, message: 'Worker mới tiếp nhận tracking sau Reload; không tạo ảnh mới' });
        this.#saveJobs();
        return { ...this.publicJob(orphan), resumeTracking: true };
      }
    }
    const concurrency = Math.max(1, ...this.jobs.filter((job) => job.batchId === this.activeBatchId && !TERMINAL.has(job.status)).map((job) => job.sequence?.concurrency ?? 1));
    if (active.some((job) => job.status === "PAUSED_MAINTENANCE") || active.length >= (owner ? concurrency : 1)) return null;
    const now = Date.parse(this.now());
    this.#refreshActiveBatchId();
    const job = this.jobs.slice().reverse().find((item) => item.status === "QUEUED" && (!platform || item.platform === platform)
      && (!item.batchId || item.batchId === this.activeBatchId) && (
      !item.sequence || (item.sequence.notBefore && Date.parse(item.sequence.notBefore) <= now)
    ));
    if (!job) return null;
    job.status = "CLAIMED";
    job.executionWorkerId = owner;
    if (job.batchId) this.activeBatchId = job.batchId;
    job.claimedAt = this.now();
    job.updatedAt = job.claimedAt;
    job.message = "Bodong Companion đã nhận job";
    job.history.push({ status: job.status, at: job.updatedAt, message: job.message });
    this.#saveJobs();
    const claimed = this.publicJob(job);
    // Companion uses this batch-wide set when recovering from Tài Nguyên so
    // that an older output cannot be assigned to the next seed.
    claimed.knownOutputUrls = this.jobs
      .filter((item) => !job.batchId || item.batchId === job.batchId)
      .flatMap((item) => item.attempts ?? [])
      .map((attempt) => attempt.imageUrl)
      .filter(Boolean);
    return claimed;
  }

  updateJob(jobId, { status, message, error = null, progress, outputs, remoteSchedule, remoteRequest, submissionAt } = {}) {
    this.#requireJobId(jobId);
    if (!UPDATE_STATUSES.has(status)) throw new Error("Unsupported Bodong job status");
    const job = this.jobs.find((item) => item.jobId === jobId);
    if (!job) throw new Error("Bodong job not found");
    if (job.batchId && job.batchId !== this.activeBatchId) {
      throw new Error("Job thuộc batch cũ không còn quyền cập nhật; Companion sẽ chuyển về batch đang hoạt động");
    }
    if (job.status === "CANCELLED") throw new Error("Bodong job was cancelled in Idea Radar");
    if (submissionAt && submissionAt !== job.activeSubmission?.submittedAt) throw new Error("Stale Bodong submission update");
    if (remoteRequest?.id && this.jobs.some((other) => other.jobId !== jobId && other.remoteRequest?.id === remoteRequest.id)) {
      throw new Error("Bodong request ID đã được gắn với job khác; không gán trùng output");
    }
    const previousStatus = job.status;
    if (job.platform === 'aidesign-v1' && previousStatus === 'COMPLETED' && status === 'REMOTE_RUNNING') return this.publicJob(job);
    if (status === "MAINTENANCE") return this.#pauseForMaintenance(job, { message, error, previousStatus });
    if (status === "MAINTENANCE_CLEARED") return this.#resumeAfterMaintenance(job, { message });
    const startsNewSubmission = status === "SUBMITTED" && ["QUEUED", "CLAIMED", "FILLING"].includes(previousStatus);
    if (startsNewSubmission) {
      job.activeSubmission = {
        submittedAt: this.now(),
        baselineAttemptIds: (job.attempts ?? []).map((attempt) => attempt.attemptId),
        attemptNumberHint: Number(job.rows?.[0]?.attemptNumberHint) || 1,
      };
      job.remoteRequest = null;
    }
    const hasCapturedOutput = Array.isArray(outputs) && outputs.some((output) => /^https?:\/\//i.test(
      cleanText(typeof output === "string" ? output : output?.imageUrl, 3000),
    ));
    if (job.platform === 'aidesign-v1' && status === 'REMOTE_RUNNING'
      && ['done','completed'].includes(String(remoteRequest?.status || '').toLowerCase())
      && !hasCapturedOutput && !this.#currentSubmissionAttempts(job).length) {
      status = 'FAILED';
      message = 'Bodong đã hoàn tất nhưng không trả URL output hợp lệ';
      error = 'Bodong báo tạo design thất bại: job kết thúc mà không có ảnh';
      remoteRequest = { ...remoteRequest, status: 'error' };
    }
    if (status === "COMPLETED" && job.sequence && !hasCapturedOutput && !this.#currentSubmissionAttempts(job).length) {
      status = "SUBMITTED";
      message = "Bodong đã báo xong nhưng Companion chưa thu được URL output · chuỗi đang tạm dừng an toàn";
      error = null;
    }
    job.status = status;
    job.message = cleanText(message, 500) || job.message;
    job.error = error ? cleanText(error, 1000) : null;
    if (remoteSchedule && typeof remoteSchedule === "object") {
      job.remoteSchedule = cleanRemoteSchedule(remoteSchedule, job.remoteSchedule);
    }
    if (remoteRequest && typeof remoteRequest === "object") {
      job.remoteRequest = cleanRemoteRequest(remoteRequest, job.remoteRequest);
    }
    if (progress && Number.isFinite(Number(progress.completed))) {
      job.progress.completed = Math.max(0, Math.min(job.progress.total, Number(progress.completed)));
    }
    if (Array.isArray(outputs) && outputs.length) this.#recordOutputs(job, outputs);
    if (this.#currentSubmissionAttempts(job).length && job.outputWatchdog) {
      job.outputWatchdog = { ...job.outputWatchdog, status: "OUTPUT_FOUND", resolvedAt: this.now(), updatedAt: this.now() };
    }
    const confirmedFailureEvidence = `${message ?? ""} ${error ?? ""}`;
    if (status === "FAILED" && job.sequence && this.#isConfirmedBodongFailure(confirmedFailureEvidence)
      && this.#currentSubmissionAttempts(job).length) {
      this.#discardMisattributedAttempts(job, error || message);
    }
    job.updatedAt = this.now();
    if (TERMINAL.has(status)) job.completedAt = job.updatedAt;
    job.history.push({ status, at: job.updatedAt, message: job.message, error: job.error });
    if (status === "COMPLETED") this.#releaseNextSequenceJob(job);
    if (["FAILED", "CANCELLED"].includes(status)) this.#blockFollowingSequenceJobs(job);
    if (status === "FAILED") this.#scheduleInterruptedRecovery(job);
    else if (status === "COMPLETED" && job.interruptionRecovery) {
      job.interruptionRecovery = { ...job.interruptionRecovery, status: "COMPLETED", notBefore: null, updatedAt: job.updatedAt };
    }
    this.#saveJobs();
    return this.publicJob(job);
  }

  recoverInterruptedJob(jobId, { resetAttempts = false } = {}) {
    const job = this.#job(jobId);
    const resettableQueuedRecovery = resetAttempts && job.status === "QUEUED" && Boolean(job.interruptionRecovery);
    if (!this.#canRecoverJob(job) && !resettableQueuedRecovery) {
      throw new Error("Chỉ có thể khôi phục job đang bị ngắt giữa chừng");
    }
    if (job.batchId) {
      this.activeBatchId = job.batchId;
      this.#saveControl();
    }
    if (job.batchId && job.sequence && !(job.sequence.concurrency > 1)) {
      const wasCascadeCancelled = (item) => item.status === "CANCELLED" && /^Đã hủy vì mẫu \d+\/\d+ gặp lỗi/.test(item.message ?? "");
      const wasUnstartedCancelled = (item) => item.status === "CANCELLED" && !(item.attempts ?? []).length;
      const laterStarted = this.jobs.find((item) => item.batchId === job.batchId
        && item.sequence?.index > job.sequence.index && item.status !== "QUEUED"
        && !wasCascadeCancelled(item) && !wasUnstartedCancelled(item));
      if (laterStarted) throw new Error("Batch đã chạy sang mẫu sau; không thể khôi phục mẫu cũ");
      for (const later of this.jobs.filter((item) => item.batchId === job.batchId
        && item.sequence?.index > job.sequence.index
        && (item.status === "QUEUED" || wasCascadeCancelled(item) || wasUnstartedCancelled(item)))) {
        later.status = "QUEUED";
        later.sequence.notBefore = null;
        later.completedAt = null;
        later.error = null;
        later.message = `Đang khóa mẫu ${later.sequence.index}/${later.sequence.total} cho đến khi mẫu khôi phục hoàn tất`;
        later.updatedAt = this.now();
        later.history ??= [];
        later.history.push({ status: "QUEUED", at: later.updatedAt, message: later.message });
      }
      job.sequence.notBefore = this.now();
    }
    if (job.sequence?.concurrency > 1) job.sequence.notBefore = this.now();
    const accepted = this.#acceptedAttempt(job);
    if (accepted) {
      if (accepted.qa !== accepted.attempt.qa && !accepted.attempt.feedback) accepted.attempt.qa = this.#applyRetryHistory(job, accepted.attempt, accepted.qa);
      job.status = "COMPLETED";
      job.progress.completed = job.progress.total;
      job.claimedAt = null;
      job.completedAt = this.now();
      job.error = null;
      job.updatedAt = job.completedAt;
      job.autoRetryState = { status: "TERMINAL", verdict: "PASS", attempts: accepted.attempt.attemptNumber, resumedFromExistingOutput: true, updatedAt: job.updatedAt };
      job.qaSummary = summarizeQa(job.attempts ?? []);
      job.message = `Đã chốt mẫu ${job.sequence?.index ?? ""}/${job.sequence?.total ?? ""} từ output hợp lệ đã có · tiếp tục phần queue chưa chạy`.replace(/mẫu \/\//u, "job");
      job.history ??= [];
      job.history.push({ status: "COMPLETED", at: job.updatedAt, message: job.message });
      this.#releaseNextSequenceJob(job);
      this.#saveJobs();
      return this.publicJob(job);
    }
    const exhaustedRecovery = job.interruptionRecovery?.status === "EXHAUSTED";
    if (resetAttempts && job.interruptionRecovery) {
      job.interruptionRecovery = {
        ...job.interruptionRecovery,
        status: "MANUAL_RETRY",
        attempts: 0,
        nextAttempt: null,
        notBefore: null,
        resetAt: this.now(),
        updatedAt: this.now(),
      };
    }
    job.status = "QUEUED";
    job.progress.completed = 0;
    if (job.platform === 'aidesign-v1' && job.remoteRequest?.status === 'error') job.remoteRequest = null;
    job.claimedAt = null;
    job.completedAt = null;
    job.error = null;
    job.updatedAt = this.now();
    if (exhaustedRecovery && !resetAttempts) {
      job.interruptionRecovery = { ...job.interruptionRecovery, status: "MANUAL_RETRY", updatedAt: job.updatedAt };
    }
    job.message = resetAttempts
      ? "Đã hoàn lại bộ đếm retry và khôi phục job sau lỗi điều khiển mode · đang chờ Bodong Companion nhận lại"
      : exhaustedRecovery
      ? "Đã xác nhận chạy lại thủ công sau khi hết lượt tự nối · đang chờ Bodong Companion nhận lại"
      : "Đã khôi phục job bị ngắt · đang chờ Bodong Companion nhận lại";
    job.history ??= [];
    job.history.push({ status: "QUEUED", at: job.updatedAt, message: job.message });
    this.#saveJobs();
    return this.publicJob(job);
  }

  cancelJob(jobId, { reason = "Người dùng dừng job bị gián đoạn" } = {}) {
    const job = this.#job(jobId);
    if (!TERMINAL.has(job.status)) this.#cancel(job, reason);
    this.#saveJobs();
    return this.publicJob(job);
  }

  cancelBatch(batchId, { reason = "Người dùng dừng chuỗi job bị gián đoạn" } = {}) {
    this.#requireJobId(batchId);
    const jobs = this.jobs.filter((job) => job.batchId === batchId);
    if (!jobs.length) throw new Error("Sequential batch not found");
    for (const job of jobs) {
      if (!TERMINAL.has(job.status)) this.#cancel(job, reason);
    }
    if (this.activeBatchId === batchId) {
      this.activeBatchId = null;
      this.#saveControl();
    }
    this.#saveJobs();
    return this.getBatch(batchId);
  }

  #wasSubmittedSinceLastQueue(job) {
    const history = job.history ?? [];
    let lastQueuedIndex = -1;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      if (history[index]?.status === "QUEUED") { lastQueuedIndex = index; break; }
    }
    return history.slice(lastQueuedIndex + 1).some((entry) => entry?.status === "SUBMITTED");
  }

  #canRecoverJob(job) {
    if (["SCHEDULED", "REMOTE_RUNNING"].includes(job.status)) return false;
    if (job.interruptionRecovery?.status === "SCHEDULED") return false;
    if (job.platform === 'aidesign-v1' && job.status === 'FAILED'
      && job.remoteRequest?.status === 'error' && !(job.attempts ?? []).length) return true;
    if (job.status === "FAILED" && job.interruptionRecovery?.status === "EXHAUSTED"
      && job.batchId && job.sequence && !(job.attempts ?? []).length) return true;
    if (job.status === "FAILED" && job.batchId && job.sequence && !(job.attempts ?? []).length
      && this.#isConfirmedBodongFailure(`${job.message ?? ""} ${job.error ?? ""}`)) return true;
    if (job.status === "CANCELLED" && job.batchId && job.sequence && !(job.attempts ?? []).length) {
      const siblings = this.jobs.filter((item) => item.batchId === job.batchId);
      const earlierDone = siblings
        .filter((item) => item.sequence?.index < job.sequence.index)
        .every((item) => ["COMPLETED", "SKIPPED"].includes(item.status));
      const laterUnstarted = siblings
        .filter((item) => item.sequence?.index > job.sequence.index)
        .every((item) => item.status === "QUEUED" || (item.status === "CANCELLED" && !(item.attempts ?? []).length));
      return earlierDone && laterUnstarted;
    }
    if ((job.attempts ?? []).length) {
      return job.status === "FAILED" && Boolean(job.batchId && job.sequence)
        && Boolean(this.#acceptedAttempt(job) || job.autoRetryState?.status === "QUEUED");
    }
    if (["CLAIMED", "FILLING", "SUBMITTED"].includes(job.status)) return true;
    return job.status === "FAILED" && !this.#wasSubmittedSinceLastQueue(job);
  }

  #acceptedAttempt(job) {
    for (const attempt of [...(job.attempts ?? [])].sort((a, b) => (Number(b.attemptNumber) || 0) - (Number(a.attemptNumber) || 0))) {
      if (!job.options?.autoRetryQa && attempt.imageUrl) return { attempt, qa: { verdict: "PASS", retryAction: "NONE" } };
      if (!attempt.qa) continue;
      const row = job.rows?.find((item) => item.rowId === attempt.rowId) ?? job.rows?.[0] ?? {};
      let qa = calibrateStoredQa(attempt.qa, row);
      if (attempt.feedback?.decision !== "AGREE" && attempt.feedback?.correctedVerdict) {
        qa = { ...qa, verdict: attempt.feedback.correctedVerdict };
      }
      if (qa.verdict === "PASS") return { attempt, qa };
    }
    return null;
  }

  #recoveryAction(job) {
    if (this.#acceptedAttempt(job)) return "RESUME_REMAINING";
    if (job.status === "CANCELLED" && !(job.attempts ?? []).length) return "RESUME_UNSTARTED";
    return "RETRY_INTERRUPTED";
  }

  markQaRunning(jobId, { force = false } = {}) {
    const job = this.#job(jobId);
    if (!(job.attempts ?? []).some((attempt) => force || ["PENDING", "FAILED"].includes(attempt.qaStatus))) return this.publicJob(job);
    job.qaStatus = "RUNNING";
    job.qaError = null;
    for (const attempt of job.attempts) {
      if (force || ["PENDING", "FAILED"].includes(attempt.qaStatus)) attempt.qaStatus = "RUNNING";
    }
    job.updatedAt = this.now();
    this.#saveJobs();
    return this.publicJob(job);
  }

  applyQaResults(jobId, { assessments = [], keyPool = null, error = null } = {}) {
    const job = this.#job(jobId);
    const byId = new Map(assessments.map((item) => [item.attemptId, item]));
    for (const attempt of job.attempts ?? []) {
      const assessment = byId.get(attempt.attemptId);
      if (!assessment && error && attempt.qaStatus === "RUNNING") {
        attempt.qaStatus = "FAILED";
        attempt.qaError = cleanText(error, 1000);
        continue;
      }
      if (!assessment) continue;
      if (assessment.qa) {
        attempt.qaStatus = "COMPLETED";
        attempt.qa = this.#applyRetryHistory(job, attempt, assessment.qa);
        attempt.qaError = null;
      } else {
        attempt.qaStatus = "FAILED";
        attempt.qaError = cleanText(assessment.error, 1000) || "Vision QA failed";
      }
    }
    const completed = (job.attempts ?? []).filter((attempt) => attempt.qaStatus === "COMPLETED");
    const failed = (job.attempts ?? []).filter((attempt) => attempt.qaStatus === "FAILED");
    job.qaStatus = error || (failed.length && !completed.length) ? "FAILED" : failed.length ? "PARTIAL" : "COMPLETED";
    job.qaError = error ? cleanText(error, 1000) : null;
    job.qaKeyPool = keyPool;
    job.qaSummary = summarizeQa(job.attempts ?? []);
    job.updatedAt = this.now();
    this.#advanceAfterAutomaticQa(job, { error });
    this.#saveJobs();
    return this.publicJob(job);
  }

  getRunAttempts(runId) {
    const jobs = this.jobs.filter((job) => !runId || job.runId === runId);
    return {
      runId: runId || null,
      jobs: jobs.map((job) => this.publicJob(job)),
      summary: summarizeQa(jobs.flatMap((job) => job.attempts ?? [])),
    };
  }

  deleteRunData(runId) {
    const id = String(runId ?? "").trim();
    if (!id) throw new Error("Run id is required");
    const removed = this.jobs.filter((job) => job.runId === id);
    const removedJobIds = new Set(removed.map((job) => job.jobId));
    const removedBatchIds = new Set(removed.map((job) => job.batchId).filter(Boolean));
    const attemptsRemoved = removed.reduce((sum, job) => sum + (job.attempts?.length ?? 0), 0);
    this.jobs = this.jobs.filter((job) => !removedJobIds.has(job.jobId));
    if (this.activeBatchId && removedBatchIds.has(this.activeBatchId)) {
      this.activeBatchId = null;
      this.#saveControl();
    }
    if (removed.length) this.#saveJobs();
    return {
      jobsRemoved: removed.length,
      batchesRemoved: removedBatchIds.size,
      attemptsRemoved,
    };
  }

  getAttempt(attemptId) {
    const id = String(attemptId ?? "");
    if (!JOB_ID.test(id)) throw new Error("Invalid Bodong attempt id");
    for (const job of this.jobs) {
      const attempt = (job.attempts ?? []).find((item) => item.attemptId === id);
      if (attempt) return JSON.parse(JSON.stringify(attempt));
    }
    throw new Error("Bodong output attempt not found");
  }

  saveAttemptFeedback(jobId, attemptId, { decision, correctedVerdict = null, note = "" } = {}) {
    const job = this.#job(jobId);
    const attempt = (job.attempts ?? []).find((item) => item.attemptId === attemptId);
    if (!attempt) throw new Error("Bodong output attempt not found");
    const allowedDecisions = new Set(["AGREE", "WRONG_VERDICT", "WRONG_ERROR_TYPE"]);
    const allowedVerdicts = new Set(["PASS", "RETRY_TEXT", "RETRY_SEMANTIC", "RETRY_COMPOSITION", "REJECT"]);
    if (!allowedDecisions.has(decision)) throw new Error("Unsupported manual feedback decision");
    const verdict = allowedVerdicts.has(correctedVerdict) ? correctedVerdict : null;
    if (decision !== "AGREE" && !verdict) throw new Error("Corrected verdict is required for disagreement feedback");
    const now = this.now();
    attempt.feedback = {
      decision,
      correctedVerdict: decision === "AGREE" ? attempt.qa?.verdict ?? verdict : verdict,
      note: cleanText(note, 500) || null,
      createdAt: attempt.feedback?.createdAt ?? now,
      updatedAt: now,
    };
    job.updatedAt = now;
    this.#saveJobs();
    return this.publicJob(job);
  }

  clearJobReview(jobId) {
    const job = this.#job(jobId);
    this.#assertReviewCanBeCleared([job]);
    const attemptsRemoved = job.attempts?.length ?? 0;
    this.#clearReview(job);
    this.#saveJobs();
    return { cleared: true, jobId, attemptsRemoved };
  }

  attachRecoveredOutputs(jobId, { outputs = [], message = null } = {}) {
    const job = this.#job(jobId);
    if (!Array.isArray(outputs) || !outputs.length) throw new Error("Recovered outputs are required");
    const before = job.attempts?.length ?? 0;
    this.#recordOutputs(job, outputs);
    const recovered = (job.attempts?.length ?? 0) - before;
    const requestedUrls = outputs.map((output) => cleanText(typeof output === "string" ? output : output?.imageUrl, 3000)).filter(Boolean);
    const alreadyAttached = requestedUrls.length && requestedUrls.every((url) => (job.attempts ?? []).some((attempt) => attempt.imageUrl === url));
    if (!recovered && !alreadyAttached) throw new Error("Recovered output could not be attached to this job");
    const now = this.now();
    job.status = "COMPLETED";
    job.progress.completed = job.progress.total;
    job.claimedAt = null;
    job.completedAt = now;
    job.updatedAt = now;
    job.error = null;
    job.message = cleanText(message, 500) || `Đã khôi phục ${Math.max(1, recovered)} output từ Tài Nguyên Bodong`;
    job.recoveredOutputReviewOnly = true;
    job.interruptionRecovery = {
      ...job.interruptionRecovery,
      status: "RECOVERED_FROM_ASSETS",
      notBefore: null,
      updatedAt: now,
    };
    job.history ??= [];
    job.history.push({ status: "COMPLETED", at: now, message: job.message });
    this.#saveJobs();
    return this.publicJob(job);
  }

  reconcileAssetInventory({ outputs = [] } = {}) {
    const observed = normalizeAssetInventory(outputs);
    if (!observed.length) return { observed: 0, attached: 0, duplicates: 0, unmatched: 0, affectedJobIds: [], assignments: [] };

    const nowMs = Date.parse(this.now());
    const knownUrls = new Set(this.jobs.flatMap((job) => job.attempts ?? []).map((attempt) => assetIdentity(attempt.imageUrl)).filter(Boolean));
    const assignments = [];
    let duplicates = 0;
    let unmatched = 0;

    for (const output of observed) {
      const outputIdentity = assetIdentity(output.imageUrl);
      if (knownUrls.has(outputIdentity)) {
        duplicates += 1;
        continue;
      }
      const matched = this.#matchAssetOutput(output, nowMs);
      if (!matched) {
        unmatched += 1;
        continue;
      }
      assignments.push({ job: matched.job, output: { ...output, rowId: matched.job.rows?.[0]?.rowId ?? null } });
      knownUrls.add(outputIdentity);
    }

    const affectedJobIds = [];
    for (const [jobId, matched] of groupAssetAssignments(assignments)) {
      const job = matched[0].job;
      const before = job.attempts?.length ?? 0;
      this.#recordOutputs(job, matched.map((item) => item.output));
      const attached = (job.attempts?.length ?? 0) - before;
      if (!attached) continue;
      const timestamp = this.now();
      const recoveredTerminalJob = ["SKIPPED", "FAILED", "CANCELLED"].includes(job.status);
      if (recoveredTerminalJob) {
        job.status = "COMPLETED";
        job.progress.completed = job.progress.total;
        job.claimedAt = null;
        job.completedAt = timestamp;
        job.error = null;
        job.recoveredOutputReviewOnly = true;
        job.interruptionRecovery = {
          ...job.interruptionRecovery,
          status: "RECOVERED_FROM_ASSET_INVENTORY",
          notBefore: null,
          updatedAt: timestamp,
        };
      }
      job.updatedAt = timestamp;
      job.message = `Đã đối soát thêm ${attached} output từ Tài Nguyên Bodong`;
      job.history ??= [];
      job.history.push({ status: job.status, at: timestamp, message: job.message });
      affectedJobIds.push(jobId);
    }

    if (affectedJobIds.length) this.#saveJobs();
    return {
      observed: observed.length,
      attached: assignments.length,
      duplicates,
      unmatched,
      affectedJobIds,
      assignments: assignments.map(({ job, output }) => ({
        jobId: job.jobId,
        batchId: job.batchId ?? null,
        index: job.sequence?.index ?? null,
        imageUrl: output.imageUrl,
      })),
    };
  }

  removeRecoveredOutput(jobId, { imageUrl } = {}) {
    const job = this.#job(jobId);
    const target = cleanText(imageUrl, 3000);
    const before = job.attempts?.length ?? 0;
    job.attempts = (job.attempts ?? []).filter((attempt) => attempt.imageUrl !== target);
    if (job.attempts.length === before) throw new Error("Recovered output was not found on this job");
    const completed = job.attempts.filter((attempt) => attempt.qaStatus === "COMPLETED");
    const failed = job.attempts.filter((attempt) => attempt.qaStatus === "FAILED");
    const pending = job.attempts.filter((attempt) => ["PENDING", "RUNNING"].includes(attempt.qaStatus));
    job.qaStatus = pending.length ? "PENDING" : failed.length && !completed.length ? "FAILED" : failed.length ? "PARTIAL" : completed.length ? "COMPLETED" : "WAITING_OUTPUT";
    job.qaSummary = summarizeQa(job.attempts);
    job.updatedAt = this.now();
    job.history ??= [];
    job.history.push({ status: job.status, at: job.updatedAt, message: "Đã loại output khôi phục không hợp lệ" });
    this.#saveJobs();
    return this.publicJob(job);
  }

  clearBatchReview(batchId) {
    this.#requireJobId(batchId);
    const jobs = this.jobs.filter((job) => job.batchId === batchId);
    if (!jobs.length) throw new Error("Sequential batch not found");
    const batchStatus = this.getBatch(batchId).status;
    if (["FAILED", "CANCELLED"].includes(batchStatus)) {
      for (const job of jobs) {
        const blockedQueue = job.status === "QUEUED" && job.sequence && !job.sequence.notBefore;
        if (blockedQueue) this.#cancel(job, "Đã hủy job chưa chạy vì chuỗi Bodong đã kết thúc");
      }
    }
    this.#assertReviewCanBeCleared(jobs);
    const attemptsRemoved = jobs.reduce((total, job) => total + (job.attempts?.length ?? 0), 0);
    for (const job of jobs) this.#clearReview(job);
    this.#saveJobs();
    return { cleared: true, batchId, jobsCleared: jobs.length, attemptsRemoved };
  }

  publicJob(job) {
    const copy = JSON.parse(JSON.stringify(job));
    copy.recoverable = this.#canRecoverJob(job);
    copy.recoveryAction = this.#recoveryAction(job);
    Object.assign(copy, this.#stalledInfo(job));
    copy.tracker = this.#trackerInfo(job);
    for (const attempt of copy.attempts ?? []) {
      if (!attempt.qa) continue;
      const row = copy.rows?.find((item) => item.rowId === attempt.rowId) ?? copy.rows?.[0] ?? {};
      const correctedVerdict = attempt.feedback?.decision !== "AGREE"
        ? attempt.feedback?.correctedVerdict
        : null;
      const calibratedQa = calibrateStoredQa(attempt.qa, row);
      const guardedQa = enforceStoredCloneGuard(calibratedQa);
      attempt.effectiveQa = correctedVerdict
        ? this.#applyRetryHistory(copy, attempt, { ...guardedQa, verdict: correctedVerdict })
        : guardedQa === attempt.qa ? attempt.qa : this.#applyRetryHistory(copy, attempt, guardedQa);
    }
    return copy;
  }

  #advanceOutputWatchdogs() {
    if (this.#maintenanceActive()) return;
    const nowIso = this.now();
    const now = Date.parse(nowIso);
    let changed = false;
    for (const job of this.jobs.filter((item) => ["SUBMITTED", "REMOTE_RUNNING"].includes(item.status) && item.sequence && item.batchId === this.activeBatchId && item.autoRun
      && item.options?.autoResumeInterrupted && !this.#currentSubmissionAttempts(item).length)) {
      const watchdog = job.outputWatchdog;
      const tracker = this.#trackerInfo(job, now);
      const companionConnected = tracker.connected;
      const submittedHistoryAt = [...(job.history ?? [])].reverse().find((entry) => entry?.status === "SUBMITTED")?.at;
      const stableReferenceAt = Date.parse(job.activeSubmission?.submittedAt
        || job.remoteRequest?.createdAt || submittedHistoryAt || job.updatedAt);
      const submittedWithoutOutputMs = Number.isFinite(stableReferenceAt) ? Math.max(0, now - stableReferenceAt) : 0;
      const stallThreshold = job.status === "REMOTE_RUNNING"
        ? REMOTE_RUNNING_HARD_TIMEOUT_MS : SUBMITTED_WITHOUT_OUTPUT_MS;
      const hardProcessingStall = submittedWithoutOutputMs >= stallThreshold;
      if (companionConnected && !hardProcessingStall) {
        if (watchdog?.status === "SCANNING_OUTPUTS") {
          job.outputWatchdog = { ...watchdog, status: "CANCELLED_HEARTBEAT_RESTORED", resolvedAt: nowIso, updatedAt: nowIso };
          job.message = `Companion đã kết nối lại · tiếp tục theo dõi output mẫu ${job.sequence.index}/${job.sequence.total}`;
          job.history ??= [];
          job.history.push({ status: "SUBMITTED", at: nowIso, message: job.message });
          changed = true;
        }
        continue;
      }
      const detectionThreshold = job.status === "REMOTE_RUNNING"
        ? REMOTE_RUNNING_HARD_TIMEOUT_MS
        : companionConnected ? SUBMITTED_WITHOUT_OUTPUT_MS : STALL_AFTER_MS;
      if (!Number.isFinite(stableReferenceAt) || submittedWithoutOutputMs < detectionThreshold) continue;
      if (watchdog?.status !== "SCANNING_OUTPUTS") {
        const deadlineAt = new Date(now + OUTPUT_WATCHDOG_SCAN_MS).toISOString();
        job.outputWatchdog = {
          status: "SCANNING_OUTPUTS", startedAt: nowIso, deadlineAt,
          reason: job.status === "REMOTE_RUNNING"
            ? `Bodong API vẫn báo processing sau ${REMOTE_RUNNING_HARD_TIMEOUT_MS / 60_000} phút mà không có output`
            : companionConnected
            ? "Job Bodong không có output sau 2 phút dù Companion vẫn còn heartbeat"
            : "Companion mất heartbeat khi Bodong đang xử lý",
          updatedAt: nowIso,
        };
        job.message = `${job.status === "REMOTE_RUNNING" ? "Bodong API processing quá lâu" : companionConnected ? "Bodong có dấu hiệu treo" : "Mất kết nối Bodong"} · đang quét output trong ${OUTPUT_WATCHDOG_SCAN_MINUTES} phút trước khi tự nối lại mẫu ${job.sequence.index}/${job.sequence.total}`;
        job.history ??= [];
        job.history.push({ status: "VERIFYING_OUTPUT", at: nowIso, message: job.message });
        changed = true;
        continue;
      }
      if (Date.parse(watchdog.deadlineAt) > now) continue;
      job.outputWatchdog = { ...watchdog, status: "NO_OUTPUT", resolvedAt: nowIso, updatedAt: nowIso };
      job.status = "FAILED";
      job.error = `Không tìm thấy output mới sau ${OUTPUT_WATCHDOG_SCAN_MINUTES} phút quét vì Bodong/Companion bị ngắt`;
      job.message = `Không thấy output mẫu ${job.sequence.index}/${job.sequence.total} sau ${OUTPUT_WATCHDOG_SCAN_MINUTES} phút · đang tự khôi phục job`;
      job.updatedAt = nowIso;
      job.completedAt = nowIso;
      job.history ??= [];
      job.history.push({ status: "FAILED", at: nowIso, message: job.message, error: job.error });
      this.#blockFollowingSequenceJobs(job);
      this.#scheduleInterruptedRecovery(job, { delaySeconds: 0, forceSubmittedRecovery: true });
      changed = true;
    }
    if (changed) this.#saveJobs();
  }

  #loadActiveBatchId() {
    if (!existsSync(this.controlPath)) return null;
    try {
      const stored = JSON.parse(readFileSync(this.controlPath, "utf8"));
      const batchId = JOB_ID.test(String(stored.activeBatchId ?? "")) ? stored.activeBatchId : null;
      if (!batchId) return null;
      const jobs = this.jobs.filter((job) => job.batchId === batchId);
      return this.#batchHasPendingWork(jobs) ? batchId : null;
    } catch { return null; }
  }

  #saveControl() {
    ensurePrivateDataRoot(this.baseDirectory);
    mkdirSync(this.directory, { recursive: true });
    this.#writeJson(this.controlPath, { version: 1, activeBatchId: this.activeBatchId, updatedAt: this.now() });
  }

  #refreshActiveBatchId() {
    if (this.activeBatchId) {
      const jobs = this.jobs.filter((job) => job.batchId === this.activeBatchId);
      if (this.#batchHasPendingWork(jobs)) return;
    }
    if (this.activeBatchId) {
      this.activeBatchId = null;
      this.#saveControl();
    }
  }

  #batchHasPendingWork(jobs) {
    return jobs.some((job) => ["QUEUED", "CLAIMED", "FILLING", "SUBMITTED", "REMOTE_RUNNING", "PAUSED_MAINTENANCE"].includes(job.status)
      || (job.status === "FAILED" && ["SCHEDULED", "RUNNING", "EXHAUSTED", "BATCH_BUDGET_EXHAUSTED"].includes(job.interruptionRecovery?.status)));
  }

  #trackerInfo(job, now = Date.parse(this.now())) {
    const specific = this.jobHeartbeats.get(job?.jobId);
    const specificAge = specific?.lastSeenAt ? Math.max(0, now - Date.parse(specific.lastSeenAt)) : Number.POSITIVE_INFINITY;
    const globalAge = this.lastSeenAt ? Math.max(0, now - Date.parse(this.lastSeenAt)) : Number.POSITIVE_INFINITY;
    const connected = specificAge < 45_000 || (!specific && globalAge < 45_000);
    return {
      connected,
      lastSeenAt: specific?.lastSeenAt ?? this.lastSeenAt ?? null,
      stage: specific?.stage ?? null,
      page: specific?.page ?? null,
      source: specific ? "JOB_CHECKPOINT" : this.lastSeenAt ? "GLOBAL_HEARTBEAT" : "NONE",
    };
  }

  #maintenanceActive(now = Date.parse(this.now())) {
    const age = this.lastSeenAt ? Math.max(0, now - Date.parse(this.lastSeenAt)) : Number.POSITIVE_INFINITY;
    return age < 45_000 && String(this.lastCheckpoint?.stage ?? "").toUpperCase() === "MAINTENANCE";
  }

  #pauseForMaintenance(job, { message, error, previousStatus } = {}) {
    if (TERMINAL.has(job.status)) return this.publicJob(job);
    const now = this.now();
    const existing = job.maintenancePause ?? null;
    const preservedStatus = job.status === "PAUSED_MAINTENANCE"
      ? existing?.previousStatus ?? "QUEUED"
      : previousStatus ?? job.status;
    job.status = "PAUSED_MAINTENANCE";
    job.maintenancePause = {
      status: "WAITING",
      detectedAt: existing?.detectedAt ?? now,
      lastSeenAt: now,
      previousStatus: preservedStatus,
      reason: cleanText(error || message, 1000) || "Bodong đang trong thời gian bảo trì",
    };
    job.message = job.sequence
      ? `Bodong đang bảo trì · đã tạm dừng mẫu ${job.sequence.index}/${job.sequence.total}, không tính retry`
      : "Bodong đang bảo trì · job đã được tạm dừng, không tính retry";
    job.error = null;
    job.updatedAt = now;
    job.completedAt = null;
    if (job.outputWatchdog?.status === "SCANNING_OUTPUTS") {
      job.outputWatchdog = { ...job.outputWatchdog, status: "PAUSED_MAINTENANCE", updatedAt: now };
    }
    job.history ??= [];
    if (job.history.at(-1)?.status !== "PAUSED_MAINTENANCE") {
      job.history.push({ status: "PAUSED_MAINTENANCE", at: now, message: job.message });
    }
    this.#saveJobs();
    return this.publicJob(job);
  }

  #resumeAfterMaintenance(job, { message } = {}) {
    if (job.status !== "PAUSED_MAINTENANCE") {
      if (job.maintenancePause?.status === "RESUMED") return this.publicJob(job);
      throw new Error("Job không ở trạng thái tạm dừng bảo trì");
    }
    const now = this.now();
    job.status = "QUEUED";
    job.maintenancePause = {
      ...job.maintenancePause,
      status: "RESUMED",
      clearedAt: now,
      updatedAt: now,
    };
    job.claimedAt = null;
    job.completedAt = null;
    job.error = null;
    job.progress.completed = 0;
    if (job.sequence) job.sequence.notBefore = now;
    job.message = cleanText(message, 500) || (job.sequence
      ? `Bodong đã hết bảo trì · đang chạy lại mẫu ${job.sequence.index}/${job.sequence.total}, không tính retry`
      : "Bodong đã hết bảo trì · đang chạy lại job, không tính retry");
    job.updatedAt = now;
    job.history ??= [];
    job.history.push({ status: "QUEUED", at: now, message: job.message });
    if (job.batchId) this.activeBatchId = job.batchId;
    this.#saveJobs();
    return this.publicJob(job);
  }

  #isConfirmedBodongFailure(evidence) {
    return /bodong báo lỗi|bodong báo tạo design thất bại|bodong api báo job .* thất bại|ảnh \d+ thất bại|không tìm thấy output mới trong tài nguyên|server (?:busy|bận)|service unavailable|image unavailable|hình ảnh không khả dụng|failed to fetch|networkerror|the signal has been aborted|signal (?:was |has been )?aborted|aborterror|request (?:was )?aborted|operation (?:was )?aborted/i.test(String(evidence ?? ""));
  }

  #discardMisattributedAttempts(job, reason) {
    const now = this.now();
    const discardable = this.#currentSubmissionAttempts(job);
    if (!discardable.length) return 0;
    const discardIds = new Set(discardable.map((attempt) => attempt.attemptId));
    job.discardedAttempts ??= [];
    job.discardedAttempts.push(...discardable.map((attempt) => ({
      ...attempt,
      discardedAt: now,
      discardedReason: cleanText(reason, 500) || "Bodong xác nhận ảnh thất bại",
    })));
    job.attempts = (job.attempts ?? []).filter((attempt) => !discardIds.has(attempt.attemptId));
    const completed = job.attempts.filter((attempt) => attempt.qaStatus === "COMPLETED");
    const failed = job.attempts.filter((attempt) => attempt.qaStatus === "FAILED");
    const pending = job.attempts.filter((attempt) => ["PENDING", "RUNNING"].includes(attempt.qaStatus));
    job.qaStatus = pending.length ? "PENDING" : failed.length && !completed.length ? "FAILED" : failed.length ? "PARTIAL" : completed.length ? "COMPLETED" : "WAITING_OUTPUT";
    job.qaSummary = job.attempts.length ? summarizeQa(job.attempts) : null;
    job.qaError = null;
    if (job.outputWatchdog) {
      job.outputWatchdog = { ...job.outputWatchdog, status: "REJECTED_BY_CONFIRMED_FAILURE", resolvedAt: now, updatedAt: now };
    }
    return discardable.length;
  }

  #currentSubmissionAttempts(job) {
    const attempts = job.attempts ?? [];
    const baseline = job.activeSubmission?.baselineAttemptIds;
    if (!Array.isArray(baseline)) return attempts;
    const previous = new Set(baseline);
    return attempts.filter((attempt) => !previous.has(attempt.attemptId));
  }

  #loadOrCreateToken() {
    if (existsSync(this.bridgePath)) {
      try {
        const stored = JSON.parse(readFileSync(this.bridgePath, "utf8"));
        if (typeof stored.pairingToken === "string" && stored.pairingToken.length >= 24) return stored.pairingToken;
      } catch { /* replace malformed bridge state */ }
    }
    ensurePrivateDataRoot(this.baseDirectory);
    mkdirSync(this.directory, { recursive: true });
    const pairingToken = randomBytes(24).toString("base64url");
    this.#writeJson(this.bridgePath, { version: 1, pairingToken, createdAt: this.now() });
    return pairingToken;
  }

  #loadJobs() {
    if (!existsSync(this.jobsPath)) return [];
    try {
      const stored = JSON.parse(readFileSync(this.jobsPath, "utf8"));
      const jobs = Array.isArray(stored.jobs) ? stored.jobs : [];
      for (const job of jobs) {
        job.attempts ??= [];
        for (const attempt of job.attempts) attempt.feedback ??= null;
        job.qaStatus ??= job.attempts.length ? "PENDING" : "WAITING_OUTPUT";
        job.qaSummary ??= null;
        job.qaError ??= null;
        if (["CLAIMED", "FILLING"].includes(job.status)) {
          job.status = "QUEUED";
          job.message = "Đã khôi phục job sau khi Idea Radar khởi động lại";
          job.updatedAt = this.now();
          job.history ??= [];
          job.history.push({ status: "QUEUED", at: job.updatedAt, message: job.message });
        }
        if (TERMINAL.has(job.status)) {
          if (job.interruptionRecovery && !["COMPLETED", "CANCELLED", "SKIPPED_AFTER_EXHAUSTED"].includes(job.interruptionRecovery.status)) {
            const preserveFailedRecovery = job.status === "FAILED"
              && ["SCHEDULED", "EXHAUSTED", "BATCH_BUDGET_EXHAUSTED"].includes(job.interruptionRecovery.status);
            if (!preserveFailedRecovery) {
              job.interruptionRecovery = {
                ...job.interruptionRecovery,
                status: job.status === "COMPLETED" ? "COMPLETED" : "CANCELLED",
                notBefore: null,
                updatedAt: this.now(),
              };
            }
          }
          if (job.outputWatchdog?.status === "SCANNING_OUTPUTS") {
            job.outputWatchdog = { ...job.outputWatchdog, status: "CANCELLED", resolvedAt: this.now(), updatedAt: this.now() };
          }
        }
        if (job.status === "QUEUED") {
          for (const row of job.rows ?? []) {
            row.changeInstruction = compileOriginalRedesignInstruction(row.changeInstruction, { autoGenerated: Boolean(row.directionId) });
          }
        }
      }
      // Older builds could leave the following seed locked while waiting for
      // Output Vision QA. Completed output now releases the sequence directly.
      for (const job of jobs
        .filter((item) => item.status === "COMPLETED" && item.batchId && item.sequence)
        .sort((left, right) => left.sequence.index - right.sequence.index)) {
        this.jobs = jobs;
        this.#releaseNextSequenceJob(job);
      }
      for (const job of jobs.filter((item) => item.status === "QUEUED" && !(item.sequence?.concurrency > 1) && item.sequence?.index > 1 && item.sequence.notBefore)) {
        const previous = jobs.find((item) => item.batchId === job.batchId && item.sequence?.index === job.sequence.index - 1);
        if (previous?.status !== "COMPLETED") {
          job.sequence.notBefore = null;
          job.message = `Đang khóa mẫu ${job.sequence.index}/${job.sequence.total} cho đến khi mẫu trước có kết quả hoàn tất`;
          job.updatedAt = this.now();
          job.history ??= [];
          job.history.push({ status: "QUEUED", at: job.updatedAt, message: job.message });
        }
      }
      return jobs;
    } catch { return []; }
  }

  #saveJobs() {
    ensurePrivateDataRoot(this.baseDirectory);
    mkdirSync(this.directory, { recursive: true });
    this.#writeJson(this.jobsPath, { version: 1, jobs: this.jobs });
    const scopes = new Map();
    for (const job of this.jobs) {
      if (analyticsPlatform(job.options?.analyticsPlatform) && analyticsOutputTargets(job).length) scopes.set(job.batchId || job.jobId, job);
    }
    for (const [id, job] of scopes) {
      const related = this.jobs.filter(j => (j.batchId || j.jobId) === id);
      const fingerprint = JSON.stringify(related.map(j => [j.status, analyticsOutputTargets(j).map(a => [a.attemptId || a.imageUrl, a.analyticsStatus, a.analyticsCheckedAt])]));
      if (this.analyticsReportFingerprints.get(id) === fingerprint && !job.analyticsReportError) continue;
      this.#writeAnalyticsReport(job);
      this.analyticsReportFingerprints.set(id, fingerprint);
    }
    const directory = join(this.directory, "analytics");
    if (existsSync(directory)) for (const name of readdirSync(directory)) {
      const id = name.replace(/\.xlsx(?:\.tmp)?$/, "");
      if (JOB_ID.test(id) && !scopes.has(id) && /\.xlsx(?:\.tmp)?$/.test(name)) {
        try { unlinkSync(join(directory, name)); } catch { /* file may be open in Excel */ }
      }
    }
  }

  #assertReviewCanBeCleared(jobs) {
    if (jobs.some((job) => !TERMINAL.has(job.status))) {
      throw new Error("Không thể xóa Output Review khi job Bodong vẫn đang chạy");
    }
  }

  #cancel(job, reason) {
    const now = this.now();
    job.status = "CANCELLED";
    job.message = cleanText(reason, 500) || "Đã dừng job";
    job.error = null;
    job.updatedAt = now;
    job.completedAt = now;
    job.claimedAt = null;
    if (job.sequence) job.sequence.notBefore = null;
    if (job.autoRetryState && job.autoRetryState.status !== "TERMINAL") {
      job.autoRetryState = { ...job.autoRetryState, status: "CANCELLED", updatedAt: now };
    }
    if (job.interruptionRecovery && !["COMPLETED", "CANCELLED", "SKIPPED_AFTER_EXHAUSTED"].includes(job.interruptionRecovery.status)) {
      job.interruptionRecovery = { ...job.interruptionRecovery, status: "CANCELLED", notBefore: null, updatedAt: now };
    }
    if (job.outputWatchdog?.status === "SCANNING_OUTPUTS") {
      job.outputWatchdog = { ...job.outputWatchdog, status: "CANCELLED", resolvedAt: now, updatedAt: now };
    }
    job.history ??= [];
    job.history.push({ status: "CANCELLED", at: now, message: job.message });
  }

  #stalledInfo(job) {
    if (!job || TERMINAL.has(job.status)) return { stalled: false, stalledReason: null, stalledForSeconds: 0 };
    if (["SCHEDULED", "REMOTE_RUNNING"].includes(job.status)) return { stalled: false, stalledReason: null, stalledForSeconds: 0 };
    if (job.status === "PAUSED_MAINTENANCE") return { stalled: false, stalledReason: null, stalledForSeconds: 0 };
    const now = Date.parse(this.now());
    const updatedAt = Date.parse(job.updatedAt);
    const ageMs = Number.isFinite(updatedAt) ? Math.max(0, now - updatedAt) : 0;
    if (job.outputWatchdog?.status === "SCANNING_OUTPUTS") {
      return { stalled: false, stalledReason: null, stalledForSeconds: Math.floor(ageMs / 1000) };
    }
    const companionConnected = this.#trackerInfo(job, now).connected;
    const releasedQueue = job.status === "QUEUED" && (!job.sequence || (
      job.sequence.notBefore && Date.parse(job.sequence.notBefore) <= now
    ));
    const awaitingCompanion = releasedQueue || ["CLAIMED", "FILLING", "SUBMITTED"].includes(job.status);
    if (!awaitingCompanion || companionConnected || ageMs < STALL_AFTER_MS) {
      return { stalled: false, stalledReason: null, stalledForSeconds: Math.floor(ageMs / 1000) };
    }
    const phase = job.status === "QUEUED" ? "Companion chưa nhận job đã đến hạn"
      : job.status === "SUBMITTED" ? "Bodong/Companion không trả kết quả sau khi gửi"
        : "Companion mất kết nối giữa lúc xử lý";
    return {
      stalled: true,
      stalledReason: `${phase} · không có heartbeat trong ít nhất 45 giây`,
      stalledForSeconds: Math.floor(ageMs / 1000),
    };
  }

  #clearReview(job) {
    const attemptsRemoved = job.attempts?.length ?? 0;
    job.attempts = [];
    job.analyticsUnassignedOutputs = [];
    if (job.remoteSchedule) job.remoteSchedule.unmatchedResultUrls = [];
    job.qaStatus = "WAITING_OUTPUT";
    job.qaSummary = null;
    job.qaError = null;
    job.qaKeyPool = null;
    job.updatedAt = this.now();
    job.history ??= [];
    job.history.push({ status: job.status, at: job.updatedAt, message: `Đã xóa lịch sử Output Review (${attemptsRemoved} attempts)` });
  }

  #recordOutputs(job, outputs) {
    const clean = outputs.map((output, index) => {
      const imageUrl = canonicalOutputUrl(cleanText(typeof output === "string" ? output : output?.imageUrl, 3000));
      if (!/^https?:\/\//i.test(imageUrl)) return null;
      const requestedRowId = cleanText(output?.rowId, 200);
      const row = job.rows.find((item) => item.rowId === requestedRowId)
        ?? job.rows[Math.min(index, job.rows.length - 1)]
        ?? job.rows[0];
      return { imageUrl, row, source: cleanText(output?.source, 80) || null, remoteAssetId: JOB_ID.test(String(output?.assetId || '')) ? output.assetId : null };
    }).filter(Boolean);
    for (const { imageUrl, row, source, remoteAssetId } of clean) {
      if (job.attempts.some((attempt) => assetIdentity(attempt.imageUrl) === assetIdentity(imageUrl) && attempt.rowId === row.rowId)) continue;
      job.attempts.push({
        attemptId: randomUUID(),
        attemptNumber: this.#nextAttemptNumber(row, job),
        rowId: row.rowId,
        candidateId: row.candidateId,
        directionId: row.directionId,
        imageUrl,
        captureSource: source,
        remoteAssetId,
        capturedAt: this.now(),
        qaStatus: job.options?.autoRetryQa ? "PENDING" : "NOT_REQUIRED",
        qa: null,
        qaError: null,
        feedback: null,
        ...(analyticsPlatform(job.options?.analyticsPlatform) ? {
          analyticsStatus: job.analyticsUnassignedOutputs?.find(output => output.imageUrl === imageUrl)?.analytics ? "READY" : "PENDING",
          analytics: job.analyticsUnassignedOutputs?.find(output => output.imageUrl === imageUrl)?.analytics || null,
          analyticsError: null,
        } : {}),
      });
    }
    if (job.analyticsUnassignedOutputs?.length) {
      const assigned = new Set(job.attempts.map(attempt => attempt.imageUrl));
      job.analyticsUnassignedOutputs = job.analyticsUnassignedOutputs.filter(output => !assigned.has(output.imageUrl));
    }
    if (clean.length && job.autoRetryState?.status === "QUEUED") job.autoRetryState.status = "OUTPUT_CAPTURED";
    if (job.attempts.some((attempt) => attempt.qaStatus === "PENDING")) {
      job.qaStatus = "PENDING";
      job.qaSummary = summarizeQa(job.attempts);
    } else if (job.attempts.some((attempt) => attempt.qaStatus === "NOT_REQUIRED")) {
      job.qaStatus = "NOT_REQUIRED";
      job.qaSummary = null;
    }
  }

  #matchAssetOutput(output, nowMs) {
    if (!Number.isFinite(output.timestamp)) return null;
    const lowerBound = Number.isFinite(nowMs) ? nowMs - ASSET_RECONCILIATION_LOOKBACK_MS : 0;
    if (output.timestamp < lowerBound || output.timestamp > nowMs + 60_000) return null;
    const candidates = [];
    const batches = new Map();
    for (const job of this.jobs) {
      if (!job.batchId || !job.sequence) continue;
      if (job.sequence.concurrency > 1) continue; // Timestamp/label inference is unsafe with overlapping jobs.
      const submitted = submissionTimes(job);
      if (!submitted.length) continue;
      const values = batches.get(job.batchId) ?? [];
      values.push({ job, submitted });
      batches.set(job.batchId, values);
    }
    for (const jobs of batches.values()) {
      jobs.sort((left, right) => left.job.sequence.index - right.job.sequence.index);
      for (let index = 0; index < jobs.length; index += 1) {
        const current = jobs[index];
        const next = jobs[index + 1];
        if (!assetLabelMatchesJob(output.label, current.job)) continue;
        const start = current.submitted[0] - 30_000;
        const end = next?.submitted?.[0] ?? (current.submitted.at(-1) + ASSET_RECONCILIATION_TAIL_MS);
        if (output.timestamp < start || output.timestamp >= end) continue;
        const latestSubmission = [...current.submitted].reverse().find((value) => value <= output.timestamp + 30_000) ?? current.submitted[0];
        candidates.push({ job: current.job, distance: Math.abs(output.timestamp - latestSubmission), submittedAt: latestSubmission });
      }
    }
    candidates.sort((left, right) => left.distance - right.distance || right.submittedAt - left.submittedAt);
    return candidates[0] ?? null;
  }

  #nextAttemptNumber(row, ownerJob) {
    const scope = row.variantSeriesMode ? this.jobs.filter(job => ownerJob.batchId
      ? job.batchId === ownerJob.batchId : job.jobId === ownerJob.jobId) : this.jobs;
    const matching = scope.flatMap((job) => job.attempts ?? []).filter((attempt) =>
      row.variantSeriesMode ? attempt.rowId === row.rowId : (row.directionId && attempt.directionId === row.directionId)
      || (!row.directionId && row.candidateId && attempt.candidateId === row.candidateId)
    );
    const recordedNext = matching.length
      ? Math.max(...matching.map((attempt) => Number(attempt.attemptNumber) || 0)) + 1
      : 1;
    return Math.max(recordedNext, Number(row.attemptNumberHint) || 1);
  }

  #applyRetryHistory(job, attempt, qa) {
    const maxAttempts = retryQaMaxAttempts(job);
    if (!["RETRY_TEXT", "RETRY_SEMANTIC", "RETRY_COMPOSITION"].includes(qa.verdict)) {
      return { ...qa, retryPolicy: { maxAttempts, currentAttempt: attempt.attemptNumber, remaining: Math.max(0, maxAttempts - attempt.attemptNumber), stage: "TERMINAL" } };
    }
    if (attempt.attemptNumber >= maxAttempts) {
      return {
        ...qa,
        retryAction: "STOP_REVIEW",
        repairPrompt: null,
        retryPolicy: { maxAttempts, currentAttempt: attempt.attemptNumber, remaining: 0, stage: "CHANGE_ROUTE_OR_STOP" },
      };
    }
    if (attempt.attemptNumber === 1 && !isCloneQa(qa)) {
      return {
        ...qa,
        retryAction: "SAME_PROMPT",
        repairPrompt: null,
        retryPolicy: { maxAttempts, currentAttempt: 1, remaining: maxAttempts - 1, stage: "RETRY_SAME_PROMPT" },
      };
    }
    const row = job.rows.find((item) => item.rowId === attempt.rowId) ?? {};
    return {
      ...qa,
      retryAction: "REPAIR_PROMPT",
      repairPrompt: qa.repairPrompt || buildEscalatedRepairPrompt(row, qa),
      retryPolicy: {
        maxAttempts,
        currentAttempt: attempt.attemptNumber,
        remaining: Math.max(0, maxAttempts - attempt.attemptNumber),
        stage: isCloneQa(qa) ? "RETRY_ANTI_CLONE" : "RETRY_REPAIR_PROMPT",
      },
    };
  }

  #advanceAfterAutomaticQa(job, { error = null } = {}) {
    if (!job.options?.autoRetryQa || !job.autoRun || job.status !== "COMPLETED") return;
    if (error || ["FAILED", "PARTIAL", "RUNNING", "PENDING"].includes(job.qaStatus)) return;
    if (job.recoveredOutputReviewOnly) {
      const latest = [...(job.attempts ?? [])].sort((a, b) => (Number(b.attemptNumber) || 0) - (Number(a.attemptNumber) || 0))[0];
      job.autoRetryState = {
        status: "MANUAL_REQUIRED",
        reason: "RECOVERED_OUTPUT_REVIEW",
        verdict: latest?.qa?.verdict ?? null,
        attempts: latest?.attemptNumber ?? 0,
        updatedAt: job.updatedAt,
      };
      return;
    }
    if (job.rows.length !== 1) {
      job.autoRetryState = { status: "MANUAL_REQUIRED", reason: "BULK_PARTIAL_RETRY", updatedAt: job.updatedAt };
      this.#releaseNextSequenceJob(job);
      return;
    }
    const row = job.rows[0];
    const latest = (job.attempts ?? []).filter((attempt) => attempt.rowId === row.rowId)
      .sort((a, b) => b.attemptNumber - a.attemptNumber)[0];
    const qa = latest?.qa;
    const maxAttempts = retryQaMaxAttempts(job);
    const retryable = qa && ["RETRY_TEXT", "RETRY_SEMANTIC", "RETRY_COMPOSITION"].includes(qa.verdict)
      && ["SAME_PROMPT", "REPAIR_PROMPT"].includes(qa.retryAction)
      && latest.attemptNumber < maxAttempts;
    if (!retryable) {
      job.autoRetryState = {
        status: "TERMINAL",
        verdict: qa?.verdict ?? null,
        attempts: latest?.attemptNumber ?? 0,
        updatedAt: job.updatedAt,
      };
      this.#releaseNextSequenceJob(job);
      return;
    }

    const useOutput = shouldRepairFromOutput(qa, latest);
    const action = qa.retryAction;
    const nextAttempt = latest.attemptNumber + 1;
    const previousMode = job.mode;
    const escalatedMode = isCloneQa(qa) && latest.attemptNumber >= 2 ? antiCloneModeFor(job.mode) : job.mode;
    if (escalatedMode !== job.mode) {
      job.mode = escalatedMode;
      job.modeProfile = BODONG_MODES[escalatedMode];
    }
    row.changeInstruction = action === "REPAIR_PROMPT"
      ? useOutput ? buildLocalizedOutputRepairPrompt(row, qa) : cleanText(qa.repairPrompt, 3000) || buildEscalatedRepairPrompt(row, qa)
      : row.originalChangeInstruction || row.changeInstruction;
    row.retryImageUrl = useOutput ? latest.imageUrl : null;
    row.retryInputSource = useOutput ? "OUTPUT" : "ORIGINAL";
    latest.autoRetry = {
      status: "QUEUED",
      action,
      inputSource: row.retryInputSource,
      nextAttempt,
      queuedAt: job.updatedAt,
    };
    job.autoRetryState = {
      status: "QUEUED",
      action,
      inputSource: row.retryInputSource,
      sourceAttemptId: latest.attemptId,
      nextAttempt,
      mode: job.mode,
      previousMode: previousMode !== job.mode ? previousMode : null,
      updatedAt: job.updatedAt,
    };
    job.status = "QUEUED";
    job.progress.completed = 0;
    job.claimedAt = null;
    job.completedAt = null;
    job.error = null;
    const retryDelay = Math.max(15, Number(job.sequence?.intervalSeconds) || 15);
    if (job.sequence) job.sequence.notBefore = new Date(Date.parse(job.updatedAt) + retryDelay * 1000).toISOString();
    const modeNotice = previousMode !== job.mode ? ` · đổi mode ${BODONG_MODES[previousMode]?.label ?? previousMode} → ${job.modeProfile.label}` : "";
    job.message = `Vision QA yêu cầu attempt ${nextAttempt}/${maxAttempts} · ${action === "SAME_PROMPT" ? "chạy lại prompt cũ từ ảnh gốc" : useOutput ? "sửa cục bộ trực tiếp output" : "dùng repair prompt từ ảnh gốc"}${modeNotice}`;
    job.history ??= [];
    job.history.push({ status: "QUEUED", at: job.updatedAt, message: job.message });
  }

  #job(jobId) {
    this.#requireJobId(jobId);
    const job = this.jobs.find((item) => item.jobId === jobId);
    if (!job) throw new Error("Bodong job not found");
    return job;
  }

  #releaseNextSequenceJob(job) {
    if (job.sequence?.concurrency > 1) return;
    if (!job.batchId || !job.sequence || job.sequence.index >= job.sequence.total) return;
    const next = this.jobs.find((item) => item.batchId === job.batchId && item.sequence?.index === job.sequence.index + 1);
    if (!next || next.status !== "QUEUED" || next.sequence.notBefore) return;
    const releaseAt = new Date(Date.parse(job.updatedAt) + (job.sequence.intervalSeconds * 1000)).toISOString();
    next.sequence.notBefore = releaseAt;
    next.message = `Chờ đến ${releaseAt} để chạy mẫu ${next.sequence.index}/${next.sequence.total}`;
    next.updatedAt = job.updatedAt;
    next.history.push({ status: "QUEUED", at: job.updatedAt, message: next.message });
  }

  #blockFollowingSequenceJobs(job) {
    if (job.sequence?.concurrency > 1) return;
    if (!job.batchId || !job.sequence) return;
    for (const next of this.jobs.filter((item) => item.batchId === job.batchId && item.status === "QUEUED" && item.sequence?.index > job.sequence.index)) {
      this.#cancel(next, `Đã hủy vì mẫu ${job.sequence.index}/${job.sequence.total} gặp lỗi`);
    }
  }

  #scheduleInterruptedRecovery(job, { delaySeconds: requestedDelay, forceSubmittedRecovery = false } = {}) {
    if (!job.options?.autoResumeInterrupted || !job.autoRun || !job.batchId || !job.sequence) return;
    if (job.batchId !== this.activeBatchId) return;
    if (this.#currentSubmissionAttempts(job).length) return;
    const attempts = Number(job.interruptionRecovery?.attempts) || 0;
    const maxAttempts = failedJobRetryMaxAttempts(job);
    if (attempts >= maxAttempts) {
      job.interruptionRecovery = { ...job.interruptionRecovery, status: "SKIPPED_AFTER_EXHAUSTED", attempts, maxAttempts, notBefore: null, updatedAt: job.updatedAt };
      this.#skipExhaustedJobAndContinue(job);
      return;
    }
    const batchAttempts = this.#batchRecoveryAttempts(job.batchId);
    const batchMaxAttempts = resumeMaxAttempts(job);
    if (batchAttempts >= batchMaxAttempts) {
      job.interruptionRecovery = { ...job.interruptionRecovery, status: "BATCH_BUDGET_EXHAUSTED", attempts, maxAttempts, batchAttempts, batchMaxAttempts, notBefore: null, updatedAt: job.updatedAt };
      job.message = `Chuỗi đã dùng hết ${batchAttempts}/${batchMaxAttempts} lượt tự nối · mẫu ${job.sequence.index}/${job.sequence.total} đang chờ khôi phục thủ công`;
      return;
    }
    const submitted = this.#wasSubmittedSinceLastQueue(job);
    const evidence = `${job.message ?? ""} ${job.error ?? ""}`;
    const confirmedAfterSubmit = this.#isConfirmedBodongFailure(evidence);
    if (submitted && !confirmedAfterSubmit && !forceSubmittedRecovery) return;
    const delaySeconds = Number.isFinite(requestedDelay) ? Math.max(0, requestedDelay) : submitted ? 45 : 15;
    const notBefore = new Date(Date.parse(job.updatedAt) + delaySeconds * 1000).toISOString();
    job.interruptionRecovery = {
      status: "SCHEDULED", attempts, maxAttempts, nextAttempt: attempts + 1,
      batchAttempts, batchMaxAttempts,
      notBefore, reason: cleanText(job.error || job.message, 500) || "Bodong bị gián đoạn", updatedAt: job.updatedAt,
    };
    job.message = `Mẫu ${job.sequence.index}/${job.sequence.total} lỗi · thử lại ${attempts + 1}/${maxAttempts}; toàn chuỗi ${batchAttempts + 1}/${batchMaxAttempts} lúc ${notBefore}`;
    job.history ??= [];
    job.history.push({ status: "RECOVERING", at: job.updatedAt, message: job.message });
  }

  #activateDueInterruptedRecoveries() {
    const now = Date.parse(this.now());
    let changed = false;
    for (const job of this.jobs.filter((item) => item.batchId === this.activeBatchId
      && item.status === "FAILED" && item.sequence
      && item.options?.autoResumeInterrupted && item.autoRun && this.#currentSubmissionAttempts(item).length
      && this.#isConfirmedBodongFailure(`${item.message ?? ""} ${item.error ?? ""}`))) {
      this.#discardMisattributedAttempts(job, job.error || job.message);
      job.updatedAt = this.now();
      this.#scheduleInterruptedRecovery(job);
      changed = true;
    }
    for (const job of this.jobs.filter((item) => item.batchId === this.activeBatchId
      && item.status === "FAILED" && item.interruptionRecovery?.status === "EXHAUSTED"
      && item.options?.autoResumeInterrupted && item.autoRun && item.batchId && item.sequence && !this.#currentSubmissionAttempts(item).length)) {
      job.interruptionRecovery = { ...job.interruptionRecovery, status: "SKIPPED_AFTER_EXHAUSTED", updatedAt: this.now() };
      this.#skipExhaustedJobAndContinue(job);
      changed = true;
    }
    for (const job of this.jobs.filter((item) => item.batchId === this.activeBatchId
      && item.status === "FAILED" && item.interruptionRecovery?.status === "SCHEDULED")) {
      if (Date.parse(job.interruptionRecovery.notBefore) > now) continue;
      const attempts = Number(job.interruptionRecovery.attempts) + 1;
      for (const later of this.jobs.filter((item) => item.batchId === job.batchId
        && item.sequence?.index > job.sequence.index
        && item.status === "CANCELLED"
        && /^Đã hủy vì mẫu \d+\/\d+ gặp lỗi/.test(item.message ?? ""))) {
        later.status = "QUEUED";
        later.sequence.notBefore = null;
        later.completedAt = null;
        later.error = null;
        later.message = `Đang khóa mẫu ${later.sequence.index}/${later.sequence.total} cho đến khi mẫu tự nối lại hoàn tất`;
        later.updatedAt = this.now();
        later.history ??= [];
        later.history.push({ status: "QUEUED", at: later.updatedAt, message: later.message });
      }
      job.status = "QUEUED";
      job.progress.completed = 0;
      job.claimedAt = null;
      job.completedAt = null;
      job.error = null;
      if (job.platform === 'aidesign-v1' && job.remoteRequest?.status === 'error') job.remoteRequest = null;
      job.sequence.notBefore = this.now();
      job.updatedAt = this.now();
      job.interruptionRecovery = { ...job.interruptionRecovery, status: "RUNNING", attempts, nextAttempt: null, notBefore: null, updatedAt: job.updatedAt };
      job.interruptionRecovery.batchAttempts = this.#batchRecoveryAttempts(job.batchId);
      job.message = `Đang thử lại mẫu ${job.sequence.index}/${job.sequence.total} · ${attempts}/${job.interruptionRecovery.maxAttempts}; toàn chuỗi ${job.interruptionRecovery.batchAttempts}/${job.interruptionRecovery.batchMaxAttempts}`;
      job.history ??= [];
      job.history.push({ status: "QUEUED", at: job.updatedAt, message: job.message });
      changed = true;
    }
    if (changed) this.#saveJobs();
  }

  #skipExhaustedJobAndContinue(job) {
    const now = this.now();
    const attempts = Number(job.interruptionRecovery?.attempts) || 0;
    const maxAttempts = Number.isInteger(Number(job.interruptionRecovery?.maxAttempts)) ? Number(job.interruptionRecovery.maxAttempts) : failedJobRetryMaxAttempts(job);
    const hasPriorOutput = Boolean((job.attempts ?? []).some((attempt) => attempt.imageUrl));
    job.status = hasPriorOutput ? "COMPLETED" : "SKIPPED";
    job.claimedAt = null;
    job.completedAt = now;
    job.updatedAt = now;
    if (hasPriorOutput) {
      job.interruptionRecovery = {
        ...job.interruptionRecovery,
        status: "COMPLETED_WITH_PRIOR_OUTPUT",
        notBefore: null,
        updatedAt: now,
      };
      job.message = `Lượt retry của mẫu ${job.sequence.index}/${job.sequence.total} không có output; đã giữ output thu được trước đó · tiếp tục mẫu kế tiếp`;
    } else {
      job.message = `Đã bỏ qua mẫu ${job.sequence.index}/${job.sequence.total} sau ${attempts}/${maxAttempts} lần thử lại không có output · tiếp tục mẫu kế tiếp`;
    }
    job.history ??= [];
    job.history.push({ status: job.status, at: now, message: job.message, error: job.error });
    for (const later of this.jobs.filter((item) => item.batchId === job.batchId
      && item.sequence?.index > job.sequence.index && item.status === "CANCELLED"
      && /^Đã hủy vì mẫu \d+\/\d+ gặp lỗi/.test(item.message ?? ""))) {
      later.status = "QUEUED";
      later.sequence.notBefore = null;
      later.completedAt = null;
      later.error = null;
      later.updatedAt = now;
      later.message = `Đang khóa mẫu ${later.sequence.index}/${later.sequence.total} cho đến lượt chạy`;
      later.history ??= [];
      later.history.push({ status: "QUEUED", at: now, message: later.message });
    }
    this.#releaseNextSequenceJob(job);
  }

  #batchRecoveryAttempts(batchId) {
    if (!batchId) return 0;
    return this.jobs
      .filter((item) => item.batchId === batchId)
      .reduce((total, item) => total + (Number(item.interruptionRecovery?.attempts) || 0), 0);
  }

  #writeJson(path, value) {
    const temporaryPath = `${path}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temporaryPath, path);
  }

  #requireJobId(jobId) { if (!JOB_ID.test(String(jobId ?? ""))) throw new Error("Invalid Bodong job id"); }
}

function normalizeAssetInventory(outputs) {
  if (!Array.isArray(outputs)) return [];
  const byUrl = new Map();
  for (const output of outputs.slice(0, 100)) {
    const imageUrl = canonicalOutputUrl(cleanText(typeof output === "string" ? output : output?.imageUrl, 3000));
    if (!/^https?:\/\//i.test(imageUrl) || !isBodongResultUrl(imageUrl)) continue;
    const timestamp = assetTimestamp(imageUrl, output?.timestamp);
    if (!Number.isFinite(timestamp)) continue;
    byUrl.set(imageUrl, {
      imageUrl,
      timestamp,
      source: "ASSET_INVENTORY",
      label: cleanText(output?.label, 200) || null,
    });
  }
  return [...byUrl.values()].sort((left, right) => left.timestamp - right.timestamp);
}

function canonicalOutputUrl(value) {
  return String(value ?? "")
    .replace("/render/image/public/", "/object/public/")
    .replace(/\?.*$/, "")
    .trim();
}

function isBodongResultUrl(value) {
  return /\/uploaded-images\/(?:[a-z0-9-]+-)?results\//i.test(String(value ?? ""))
    || /\/(?:[a-z0-9-]+-)?results\//i.test(String(value ?? ""));
}

function assetLabelMatchesJob(label, job) {
  const observed = cleanText(label, 200).toLowerCase();
  const expected = cleanText(job?.modeProfile?.label, 100).toLowerCase();
  if (!observed || !expected) return true;
  return observed.includes(expected);
}

function assetIdentity(value) {
  const canonical = canonicalOutputUrl(value);
  const filename = canonical.match(/\/(\d{13}-[^/]+\.(?:png|jpe?g|webp|avif))$/i)?.[1];
  return filename ? filename.toLowerCase() : canonical;
}

function assetTimestamp(imageUrl, supplied) {
  const explicit = Number(supplied);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const matched = String(imageUrl ?? "").match(/\/(\d{13})-[^/?]+\.(?:png|jpe?g|webp|avif)/i);
  const parsed = Number(matched?.[1]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : Number.NaN;
}

function submissionTimes(job) {
  return [...new Set((job.history ?? [])
    .filter((entry) => entry.status === "SUBMITTED")
    .map((entry) => Date.parse(entry.at))
    .filter(Number.isFinite))]
    .sort((left, right) => left - right);
}

function groupAssetAssignments(assignments) {
  const grouped = new Map();
  for (const assignment of assignments) {
    const values = grouped.get(assignment.job.jobId) ?? [];
    values.push(assignment);
    grouped.set(assignment.job.jobId, values);
  }
  return grouped;
}

function cleanRow(row, index, needsInstruction = true) {
  const imageUrl = originalAmazonImageUrl(row?.originalImageUrl ?? row?.imageUrl);
  const compiledInstruction = compileOriginalRedesignInstruction(cleanText(row?.changeInstruction, 3000), { autoGenerated: Boolean(row?.directionId) });
  const changeInstruction = strengthenExecutionDelta(compiledInstruction, row?.routeType, Boolean(row?.directionId));
  if (!/^https?:\/\//i.test(imageUrl)) throw new Error(`Row ${index + 1} needs a direct image URL`);
  if (needsInstruction && !changeInstruction) throw new Error(`Row ${index + 1} needs a change instruction`);
  return {
    rowId: cleanText(row.rowId, 200) || `row-${index + 1}`,
    candidateId: cleanText(row.candidateId, 100) || null,
    directionId: cleanText(row.directionId, 150) || null,
    title: cleanText(row.title, 300) || null,
    imageUrl,
    originalImageUrl: imageUrl,
    seedImageUrl: imageUrl,
    retryImageUrl: null,
    retryInputSource: "ORIGINAL",
    productUrl: cleanText(row.productUrl, 1000) || null,
    productId: cleanText(row.productId, 30) || null,
    imageSource: cleanText(row.imageSource, 80) || null,
    imageWidth: Number(row.imageWidth) || null,
    imageHeight: Number(row.imageHeight) || null,
    changeInstruction,
    originalChangeInstruction: changeInstruction,
    routeType: cleanText(row.routeType, 80) || null,
    expectedQuote: cleanText(row.expectedQuote, 500) || null,
    expectedSeriesTexts: cleanTextList(row.expectedSeriesTexts, 8, 200),
    forbiddenSeriesTexts: cleanTextList(row.forbiddenSeriesTexts, 8, 200),
    semanticCore: cleanText(row.semanticCore, 1000) || null,
    semanticLocks: Array.isArray(row.semanticLocks) ? row.semanticLocks.map((item) => cleanText(item, 500)).filter(Boolean).slice(0, 12) : [],
    batchKey: cleanText(row.batchKey, 100) || null,
    variantSeriesMode: ["redesign_auto", "redesign_style"].includes(row.variantSeriesMode) ? row.variantSeriesMode : null,
    variantValue: cleanText(row.variantValue, 120) || null,
    variantLabel: cleanText(row.variantLabel, 180) || null,
    attemptNumberHint: Math.max(1, Math.min(10, Number(row.attemptNumberHint) || 1)),
  };
}

function strengthenExecutionDelta(instruction, routeType, autoGenerated) {
  const clean = cleanText(instruction, 3000);
  if (!autoGenerated || !clean) return clean;
  if (routeType === "STYLE_TRANSLATION" && !/(?:silhouette|hình khối|đầu lớn|chibi|in lụa|halftone|nét viền|màu phẳng|tỷ lệ tạo hình)/iu.test(clean)) {
    return `${clean} Bắt buộc dựng silhouette, tỷ lệ hình khối và hệ nét mới; không lặp tọa độ chữ, chủ thể hay chi tiết của ảnh nguồn.`.slice(0, 3000);
  }
  if (routeType === "LAYOUT_RECOMPOSE" && !/(?:topology|huy hiệu tròn|tam giác thị giác|trục dọc)/iu.test(clean)) {
    return `${clean} Bắt buộc dùng topology bố cục mới và không lặp vị trí chữ hoặc chủ thể của ảnh nguồn.`.slice(0, 3000);
  }
  return clean;
}

function cleanText(value, maxLength) { return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, maxLength); }
function isRemoteScheduledExecution(job) {
  return Boolean(job?.remoteSchedule?.id) && ["SCHEDULED", "REMOTE_RUNNING"].includes(job?.status);
}
function cleanTextList(value, maxItems, maxLength) {
  return Array.isArray(value) ? [...new Set(value.map((item) => cleanText(item, maxLength)).filter(Boolean))].slice(0, maxItems) : [];
}
function cleanSequence(value) {
  if (!value) return null;
  return {
    index: Math.max(1, Number(value.index) || 1),
    total: Math.max(1, Number(value.total) || 1),
    intervalSeconds: Math.max(15, Math.min(120, Number(value.intervalSeconds) || 30)),
    concurrency: Math.max(1, Math.min(5, Math.trunc(Number(value.concurrency) || 1))),
    notBefore: value.notBefore ? new Date(value.notBefore).toISOString() : null,
  };
}
function singleModeFor(mode) {
  const pairs = {
    bulk_redesign: "redesign",
    bulk_hd: "single_hd",
    bulk_redesign_full_hd: "redesign_full_hd",
    bulk_cloner: "cloner",
    bulk_cloner_hd: "cloner_hd",
    bulk_cloner_full_hd: "cloner_full_hd",
  };
  return pairs[mode] ?? mode;
}
function cleanOptions(value = {}) {
  const similarity = Number(value.similarity);
  return {
    analyticsPlatform: analyticsPlatform(value.analyticsPlatform),
    globalInstruction: cleanText(value.globalInstruction, 3000) || null,
    similarity: Math.max(0, Math.min(100, Number.isFinite(similarity) ? similarity : 75)),
    studioType: cleanText(value.studioType, 80) || "Phong cách",
    studioValue: cleanText(value.studioValue, 120) || "Retro Vintage",
    outputQuantity: Math.max(1, Math.min(20, Number(value.outputQuantity) || 3)),
    niche: cleanText(value.niche, 200) || null,
    secondaryImageUrls: String(value.secondaryImageUrls ?? "").split(/\r?\n/).map((item) => item.trim()).filter((item) => /^https?:\/\//i.test(item)).slice(0, 50),
    shirtColor: cleanText(value.shirtColor, 80) || "Đen",
    mockupPerson: cleanText(value.mockupPerson, 200) || null,
    background: cleanText(value.background, 300) || null,
    autoRetryQa: Boolean(value.autoRetryQa),
    formOnlyProbe: value.formOnlyProbe === true,
    requiresSimilarity: value.requiresSimilarity === true,
    autoResumeInterrupted: Boolean(value.autoResumeInterrupted),
    autoRetryQaMaxAttempts: cleanBoundedInteger(value.autoRetryQaMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.autoRetryQaMaxAttempts, 1, 10),
    failedJobRetryMaxAttempts: cleanBoundedInteger(value.failedJobRetryMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.failedJobRetryMaxAttempts, 0, 10),
    autoResumeInterruptedMaxAttempts: cleanBoundedInteger(value.autoResumeInterruptedMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.autoResumeInterruptedMaxAttempts, 1, 50),
    dispatchStrategy: value.dispatchStrategy === "scheduled_bulk" ? "scheduled_bulk"
      : value.dispatchStrategy === "parallel_single" ? "parallel_single"
      : value.dispatchStrategy === "sequential_single" ? "sequential_single" : "auto_bulk",
    scheduledAt: cleanIsoDate(value.scheduledAt),
  };
}

function rowBodongOptions(mode, row = {}) {
  const source = row?.bodongOptions && typeof row.bodongOptions === "object" ? row.bodongOptions : {};
  if (mode === "redesign_auto") {
    const similarity = Number(source.similarity);
    return Number.isFinite(similarity) ? { similarity, requiresSimilarity: true } : {};
  }
  if (mode === "redesign_style") {
    return {
      ...(cleanText(source.studioType, 80) ? { studioType: source.studioType } : {}),
      ...(cleanText(source.studioValue, 120) ? { studioValue: source.studioValue } : {}),
    };
  }
  return {};
}

function cleanRemoteSchedule(value = {}, previous = null) {
  const source = value && typeof value === "object" ? value : {};
  const prior = previous && typeof previous === "object" ? previous : {};
  const id = cleanText(source.id ?? prior.id, 100) || null;
  return {
    id,
    status: cleanText(source.status ?? prior.status, 80) || null,
    scheduledAt: cleanIsoDate(source.scheduledAt ?? prior.scheduledAt),
    startedAt: cleanIsoDate(source.startedAt ?? prior.startedAt),
    finishedAt: cleanIsoDate(source.finishedAt ?? prior.finishedAt),
    totalItems: Math.max(0, Number(source.totalItems ?? prior.totalItems) || 0),
    processedItems: Math.max(0, Number(source.processedItems ?? prior.processedItems) || 0),
    successItems: Math.max(0, Number(source.successItems ?? prior.successItems) || 0),
    failedItems: Math.max(0, Number(source.failedItems ?? prior.failedItems) || 0),
    retryCount: Math.max(0, Number(source.retryCount ?? prior.retryCount) || 0),
    lastError: cleanText(source.lastError ?? prior.lastError, 1000) || null,
    mappingStatus: cleanText(source.mappingStatus ?? prior.mappingStatus, 80) || null,
    fingerprint: cleanText(source.fingerprint ?? prior.fingerprint, 20_000) || null,
    createdAt: cleanIsoDate(source.createdAt ?? prior.createdAt),
    lastSyncedAt: cleanIsoDate(source.lastSyncedAt ?? prior.lastSyncedAt),
    mode: cleanText(source.mode ?? prior.mode, 80) || null,
    inputPaths: cleanStringArray(source.inputPaths ?? prior.inputPaths, 50, 1000),
    unmatchedResultUrls: cleanStringArray(source.unmatchedResultUrls ?? prior.unmatchedResultUrls, 50, 3000)
      .filter((url) => /^https?:\/\//i.test(url)),
    params: cleanPlainObject(source.params ?? prior.params),
  };
}

function cleanRemoteRequest(value = {}, previous = null) {
  const source = value && typeof value === "object" ? value : {};
  const prior = previous && typeof previous === "object" ? previous : {};
  const candidateId = cleanText(source.id ?? prior.id, 100);
  return {
    id: JOB_ID.test(candidateId) ? candidateId : null,
    endpoint: cleanText(source.endpoint ?? prior.endpoint, 160) || null,
    route: ['vip','standard'].includes(source.route ?? prior.route) ? source.route ?? prior.route : null,
    mode: cleanText(source.mode ?? prior.mode, 100) || null,
    source: cleanText(source.source ?? prior.source, 80) || null,
    status: cleanText(source.status ?? prior.status, 80) || null,
    createdAt: cleanIsoDate(source.createdAt ?? prior.createdAt),
    lastSyncedAt: cleanIsoDate(source.lastSyncedAt ?? prior.lastSyncedAt),
    mappingStatus: cleanText(source.mappingStatus ?? prior.mappingStatus, 80) || null,
    lastError: cleanText(source.lastError ?? prior.lastError, 1000) || null,
    fingerprint: cleanText(source.fingerprint ?? prior.fingerprint, 20_000) || null,
  };
}

function cleanIsoDate(value) {
  if (!value) return null;
  const timestamp = Date.parse(String(value));
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function cleanStringArray(value, maximumItems, maximumLength) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maximumItems).map((item) => cleanText(item, maximumLength)).filter(Boolean);
}

function cleanPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  try { return JSON.parse(JSON.stringify(value)); }
  catch { return {}; }
}

function retryQaMaxAttempts(job) {
  return cleanBoundedInteger(job.options?.autoRetryQaMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.autoRetryQaMaxAttempts, 1, 10);
}

function resumeMaxAttempts(job) {
  return cleanBoundedInteger(job.options?.autoResumeInterruptedMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.autoResumeInterruptedMaxAttempts, 1, 50);
}

function failedJobRetryMaxAttempts(job) {
  return cleanBoundedInteger(job.options?.failedJobRetryMaxAttempts, DEFAULT_WORKFLOW_SETTINGS.failedJobRetryMaxAttempts, 0, 10);
}

function cleanBoundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Number.isInteger(number) && number >= minimum && number <= maximum ? number : fallback;
}

function summarizeQa(attempts) {
  const values = Array.isArray(attempts) ? attempts : [];
  const byVerdict = {};
  for (const attempt of values) {
    const verdict = attempt.qa?.verdict;
    if (verdict) byVerdict[verdict] = (byVerdict[verdict] ?? 0) + 1;
  }
  return {
    total: values.length,
    pending: values.filter((attempt) => ["PENDING", "RUNNING"].includes(attempt.qaStatus)).length,
    failed: values.filter((attempt) => attempt.qaStatus === "FAILED").length,
    byVerdict,
  };
}

function buildEscalatedRepairPrompt(row, qa) {
  const issueText = [
    ...(qa.issues?.text ?? []),
    ...(qa.issues?.semantic ?? []),
    ...(qa.issues?.composition ?? []),
    ...(qa.issues?.mutation ?? []),
  ].slice(0, 3).join("; ");
  return [
    row.changeInstruction,
    row.expectedSeriesTexts?.length ? `Hiển thị đúng đồng thời ${row.expectedSeriesTexts.map((text) => `“${text}”`).join(" và ")}; không giữ lại giá trị số nguồn.`
      : row.expectedQuote ? `Hiển thị chính xác câu “${row.expectedQuote}” đúng một lần, không thêm, bớt, lặp hoặc đảo chữ.` : "",
    row.semanticCore ? `Bắt buộc thể hiện rõ khóa nghĩa: ${row.semanticCore}.` : "",
    isCloneQa(qa)
      ? "Không tạo bản HD của mẫu nguồn. Bắt buộc thay đổi rõ silhouette, hệ nét và cấu trúc sắp xếp; không lặp vị trí chữ, chủ thể hoặc chi tiết gốc. Dùng một topology bố cục mới và vẽ lại lettering từ đầu."
      : "Giữ một tiêu điểm rõ, typography dễ đọc và không thêm chi tiết trang trí ngoài yêu cầu.",
    issueText ? `Khắc phục lỗi của hai lượt trước: ${issueText}.` : "",
  ].filter(Boolean).join(" ").slice(0, 3000);
}

function shouldRepairFromOutput(qa, attempt) {
  if (!attempt?.imageUrl || qa?.verdict !== "RETRY_COMPOSITION" || qa?.retryAction !== "REPAIR_PROMPT") return false;
  if (isCloneQa(qa)) return false;
  const scores = qa.scores ?? {};
  return Number(scores.textIntegrity) >= 0.85
    && Number(scores.semanticIntegrity) >= 0.8
    && Number(scores.mutationCompliance) >= 0.68
    && (qa.issues?.text ?? []).length === 0
    && (qa.issues?.semantic ?? []).length === 0;
}

function isCloneQa(qa) {
  if (qa?.cloneDetected === true) return true;
  if (qa?.cloneDetected === false) return false;
  const evidence = cleanText([
    qa?.cloneReason,
    ...(qa?.issues?.mutation ?? []),
    qa?.summary,
  ].filter(Boolean).join(" "), 2000);
  return /(?:gần như y hệt|giống hệt|sao chép (?:gần như )?(?:toàn bộ|nguyên (?:thiết kế|bố cục|nét vẽ)|quá nhiều (?:chi tiết|nét vẽ|bố cục))|clone (?:gần như )?(?:toàn bộ|nguyên (?:thiết kế|bố cục|nét vẽ))|thay đổi (?:quá|rất) nhẹ)/iu.test(evidence);
}

function antiCloneModeFor(mode) {
  if (["single_hd", "redesign_full_hd"].includes(mode)) return "redesign";
  if (["bulk_hd", "bulk_redesign_full_hd"].includes(mode)) return "bulk_redesign";
  return mode;
}

function enforceStoredCloneGuard(qa) {
  if (!qa || qa.cloneDetected === true || !isCloneQa(qa)) return qa;
  const reason = "Output sao chép hoặc chỉ thay đổi rất nhẹ so với hình thức của mẫu nguồn.";
  return {
    ...qa,
    verdict: "RETRY_COMPOSITION",
    retryAction: "REPAIR_PROMPT",
    cloneDetected: true,
    cloneReason: reason,
    scores: { ...(qa.scores ?? {}), mutationCompliance: Math.min(Number(qa.scores?.mutationCompliance) || 1, 0.35) },
    issues: {
      ...(qa.issues ?? {}),
      mutation: [...new Set([...(qa.issues?.mutation ?? []), reason])].slice(0, 8),
    },
  };
}

function calibrateStoredQa(qa, row = {}) {
  const scores = qa?.scores ?? {};
  const hasMetrics = [scores.sourceSimilarity, scores.structuralDifference, scores.styleDifference]
    .every((metric) => Number.isFinite(Number(metric)));
  if (!hasMetrics) return qa;
  const sourceSimilarity = Number(scores.sourceSimilarity);
  const structuralDifference = Number(scores.structuralDifference);
  const styleDifference = Number(scores.styleDifference);
  const clearlyRedesigned = sourceSimilarity <= 0.45 && structuralDifference >= 0.55 && styleDifference >= 0.5;
  if (!clearlyRedesigned) return qa;

  const mutationIssues = (qa.issues?.mutation ?? []).filter((item) => item !== "Output sao chép hoặc chỉ thay đổi rất nhẹ so với hình thức của mẫu nguồn.");
  const evidence = cleanText([...mutationIssues, qa.summary].join(" "), 3000);
  const hardMiss = /(?:không tuân thủ (?:yêu cầu (?:về )?)?(?:phong cách|bố cục|chủ thể|quote|typography|kiểu chữ)|không (?:thực hiện|thể hiện) (?:đúng )?(?:phong cách|bố cục|chủ thể|quote)|bỏ sót yêu cầu (?:chính|về phong cách|về bố cục)|sai (?:chủ thể|phong cách|bố cục)|thiếu (?:thay đổi chính|yếu tố được yêu cầu))/iu.test(evidence);
  const differenceScore = row.routeType === "STYLE_TRANSLATION"
    ? styleDifference * 0.5 + structuralDifference * 0.25 + (1 - sourceSimilarity) * 0.25
    : row.routeType === "LAYOUT_RECOMPOSE"
      ? structuralDifference * 0.55 + styleDifference * 0.2 + (1 - sourceSimilarity) * 0.25
      : structuralDifference * 0.4 + styleDifference * 0.25 + (1 - sourceSimilarity) * 0.35;
  const mutationCompliance = hardMiss
    ? Number(scores.mutationCompliance) || 0
    : Math.max(Number(scores.mutationCompliance) || 0, Math.min(0.95, differenceScore));
  let verdict = qa.verdict;
  let retryAction = qa.retryAction;
  let repairPrompt = qa.repairPrompt;
  if (verdict === "RETRY_COMPOSITION"
    && mutationCompliance >= 0.62
    && Number(scores.compositionQuality) >= 0.58
    && Number(scores.aestheticQuality) >= 0.55) {
    verdict = "PASS";
    retryAction = "NONE";
    repairPrompt = null;
  }
  return {
    ...qa,
    verdict,
    retryAction,
    repairPrompt,
    cloneDetected: false,
    cloneReason: null,
    scores: { ...scores, mutationCompliance },
    issues: { ...(qa.issues ?? {}), mutation: mutationIssues },
    calibration: { correctedFalseClone: qa.cloneDetected === true, reason: "VISUAL_DIFFERENCE_METRICS" },
  };
}

function buildLocalizedOutputRepairPrompt(row, qa) {
  const problems = [...(qa.issues?.composition ?? []), ...(qa.issues?.mutation ?? [])].slice(0, 2).join("; ");
  return [
    "Chỉ chỉnh sửa cục bộ thiết kế hiện tại, không vẽ lại toàn bộ và không thay đổi ý tưởng chính.",
    row.expectedSeriesTexts?.length ? `Giữ chính xác đồng thời ${row.expectedSeriesTexts.map((text) => `“${text}”`).join(" và ")}.`
      : row.expectedQuote ? `Giữ chính xác câu “${row.expectedQuote}” đúng một lần.` : "",
    problems ? `Khắc phục đúng các lỗi: ${problems}.` : "Cân lại phân cấp, khoảng cách và độ rõ của tiêu điểm chính.",
    "Giữ nguyên chủ thể, khóa nghĩa, bảng màu và các phần đang hoạt động tốt; không thêm họa tiết mới.",
  ].filter(Boolean).join(" ").slice(0, 3000);
}
