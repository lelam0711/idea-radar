import test from "node:test";
import assert from "node:assert/strict";

test("Companion downloads multiple PNG files without Save As into the configured folder", async () => {
  let listener;
  const calls = [];
  globalThis.chrome = {
    runtime: { onMessage: { addListener(value) { listener = value; } } },
    storage: { local: { get: async () => ({}), set: async () => {} } },
    tabs: { create: async () => ({}) },
    downloads: {
      async download(options) {
        calls.push(options);
        return calls.length;
      },
    },
  };
  try {
    await import(`../extension/background.js?test=${Date.now()}`);
    assert.equal(typeof listener, "function");
    const result = await new Promise((resolve) => {
      const keepChannelOpen = listener({
        type: "DOWNLOAD_OUTPUTS",
        folder: "Idea Radar/Bodong Outputs",
        items: [
          { attemptId: "one", url: "https://cdn.example.com/path/original-one.png", filename: "original-one.png" },
          { attemptId: "two", url: "https://cdn.example.com/path/original-two.png", filename: "original-two.png" },
        ],
      }, {}, resolve);
      assert.equal(keepChannelOpen, true);
    });
    assert.equal(result.ok, true);
    assert.equal(result.started, 2);
    assert.deepEqual(calls.map((call) => call.filename), [
      "Idea Radar/Bodong Outputs/original-one.png",
      "Idea Radar/Bodong Outputs/original-two.png",
    ]);
    assert.ok(calls.every((call) => call.saveAs === false && call.conflictAction === "uniquify"));
  } finally {
    delete globalThis.chrome;
  }
});

test("foreground option still reuses an existing Bodong redesign tab", async () => {
  let listener;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url) => ({ ok: true, json: async () => String(url).endsWith("/v1/workflow/settings") ? { backgroundBrowserWorkers: false } : { job: null } });
  const created = [];
  const updated = [];
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: "0.7.1" }),
      onMessage: { addListener(value) { listener = value; } },
    },
    storage: { local: { get: async () => ({ pairingToken: "test-pairing" }), set: async () => {} } },
    tabs: {
      query: async () => [{ id: 42, active: false, url: "https://aidesignmmo.com/design-2d" }],
      update: async (id, options) => { updated.push({ id, options }); return { id, ...options }; },
      create: async (options) => { created.push(options); return { id: 99, ...options }; },
    },
    downloads: { download: async () => 1 },
  };
  try {
    await import(`../extension/background.js?reuse-test=${Date.now()}`);
    const result = await new Promise((resolve) => listener({ type: "OPEN_OR_FOCUS_BODONG" }, {}, resolve));
    assert.equal(result.ok, true);
    assert.equal(result.created, false);
    assert.deepEqual(updated, [{ id: 42, options: { active: true } }]);
    assert.equal(created.length, 0);
  } finally {
    delete globalThis.chrome;
    globalThis.fetch = previousFetch;
  }
});

test("background Bodong dispatch uses an owned window and never gives a personal tab fresh jobs", async () => {
  const previousFetch = globalThis.fetch;
  const requests = [];
  const created = [];
  const updates = [];
  const saved = {};
  let listener;
  const worker = { id: 90, windowId: 80, url: "https://aidesignmmo.com/design-2d" };
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return { ok: true, json: async () => String(url).endsWith("/v1/workflow/settings")
      ? { backgroundBrowserWorkers: true }
      : String(url).endsWith("/v1/bodong/extension/next") ? { job: { jobId: "new-job" } } : { job: null } };
  };
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: "0.11.15" }), onMessage: { addListener(value) { listener = value; } } },
    storage: {
      local: { get: async () => ({ pairingToken: "test-pairing" }) },
      session: { get: async (key) => ({ [key]: structuredClone(saved[key]) }), set: async (value) => Object.assign(saved, structuredClone(value)) },
    },
    tabs: {
      get: async () => ({ ...worker }),
      update: async (id, properties) => { updates.push(properties); return { ...worker }; },
      query: async () => { throw new Error("must not discover personal tabs"); },
    },
    windows: { create: async (properties) => { created.push(properties); return { id: worker.windowId, tabs: [worker] }; } },
  };
  try {
    await import(`../extension/background.js?worker-test=${Date.now()}`);
    const send = (message, sender = {}) => new Promise((resolve) => listener(message, sender, resolve));
    const clock = await send({ type: "BODONG_BACKGROUND_DELAY", milliseconds: 1 }, { tab: { ...worker } });
    assert.equal(clock.ok, true);
    const rejectedClock = await send({ type: "BODONG_BACKGROUND_DELAY", milliseconds: 1 }, { tab: { url: "https://example.com/" } });
    assert.equal(rejectedClock.ok, false);
    const opened = await send({ type: "OPEN_OR_FOCUS_BODONG" });
    assert.equal(opened.background, true);
    assert.equal(created[0].focused, false);
    assert.deepEqual(updates, [{ autoDiscardable: false }]);
    const personalClaim = await send({ type: "CLAIM_NEXT" }, { tab: { id: 42 } });
    assert.equal(personalClaim.workerOnly, true);
    assert.equal(requests.filter((url) => url.endsWith("/v1/bodong/extension/next")).length, 0);
    const workerClaim = await send({ type: "CLAIM_NEXT" }, { tab: worker });
    assert.equal(workerClaim.job.jobId, "new-job");
    const personalPing = await send({ type: "PING", checkpoint: { stage: "IDLE" } }, { tab: { id: 42 } });
    assert.equal(personalPing.ignored, true);
  } finally { delete globalThis.chrome; globalThis.fetch = previousFetch; }
});
