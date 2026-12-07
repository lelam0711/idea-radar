import test from "node:test";
import assert from "node:assert/strict";
import { createBrowserWorkers } from "../extension/browser-worker.js";

function fakeChrome() {
  const session = {};
  const tabs = new Map([[1, { id: 1, windowId: 1, url: "https://www.etsy.com/listing/123", active: true }]]);
  const windows = new Map([[1, { id: 1, state: "normal", focused: true }]]);
  const calls = { creates: [], updates: [], removes: [] };
  let nextId = 10;
  const api = {
    storage: { session: {
      get: async (key) => ({ [key]: structuredClone(session[key]) }),
      set: async (values) => Object.assign(session, structuredClone(values)),
    } },
    tabs: {
      create: async (properties) => {
        const tab = { ...properties, id: nextId++, url: properties.url };
        tabs.set(tab.id, tab);
        calls.creates.push(properties);
        return tab;
      },
      get: async (id) => { if (!tabs.has(id)) throw new Error("closed"); return { ...tabs.get(id) }; },
      query: async ({ windowId }) => [...tabs.values()].filter((tab) => tab.windowId === windowId),
      update: async (id, properties) => { calls.updates.push({ tabId: id, ...properties }); Object.assign(tabs.get(id), properties); return { ...tabs.get(id) }; },
      remove: async (id) => { calls.removes.push(id); tabs.delete(id); },
    },
    windows: {
      create: async (properties) => {
        const id = nextId++;
        const tab = { id: nextId++, windowId: id, url: properties.url, active: true };
        tabs.set(tab.id, tab);
        const window = { id, state: "normal", focused: properties.focused, tabs: [tab] };
        windows.set(id, window);
        calls.creates.push(properties);
        return window;
      },
      get: async (id) => ({ ...windows.get(id) }),
      update: async (id, properties) => { calls.updates.push({ windowId: id, ...properties }); Object.assign(windows.get(id), properties); },
    },
  };
  return { api, calls, tabs, windows };
}

test("workers open behind the current app, reuse their own tabs and preserve personal Etsy tabs", async () => {
  const { api, calls } = fakeChrome();
  const workers = createBrowserWorkers(api);
  const [first, second] = await Promise.all([workers.ensure("etsy"), workers.ensure("etsy")]);
  assert.equal(first.id, second.id);
  assert.equal(calls.creates.length, 1);
  assert.equal(calls.creates[0].focused, false);
  assert.equal(calls.updates.some((item) => item.focused || item.active), false);
  assert.equal(await workers.owns("etsy", 1), false);
  assert.equal(await workers.close("etsy", 1), false);
  assert.deepEqual(calls.removes, []);
  const restored = createBrowserWorkers(api);
  assert.equal((await restored.ensure("etsy")).id, first.id, "worker survives service worker restart");
  await restored.close("etsy", first.id);
  assert.deepEqual(calls.removes, [first.id]);
});

test("only the explicit Show action focuses a worker and restores it from minimized", async () => {
  const { api, calls, windows, tabs } = fakeChrome();
  const workers = createBrowserWorkers(api);
  const etsy = await workers.ensure("etsy");
  const bodong = await workers.ensure("bodong");
  assert.equal(await workers.owns("etsy", etsy.id), true);
  assert.equal(await workers.owns("bodong", bodong.id), true);
  windows.get(etsy.windowId).state = "minimized";
  await workers.show("etsy");
  assert.ok(calls.updates.some((item) => item.windowId === etsy.windowId && item.focused && item.state === "normal"));
  tabs.get(etsy.id).url = "https://example.com/";
  assert.equal(await workers.close("etsy", etsy.id), false, "a worker navigated elsewhere is left alone");
});

test("a Bodong pool owns five background tabs and preserves their identities across reload and a closed leader", async () => {
  const { api, calls, tabs } = fakeChrome();
  const workers = createBrowserWorkers(api);
  const first = await workers.ensurePool("bodong", 5);
  assert.equal(first.length, 5);
  assert.equal(new Set(first.map((tab) => tab.windowId)).size, 1);
  assert.equal(calls.creates.some((props) => props.focused === true || props.active === true), false);
  const next = createBrowserWorkers(api);
  assert.deepEqual((await next.ensurePool("bodong", 5)).map((tab) => tab.id), first.map((tab) => tab.id));
  for (const tab of first) assert.equal(await next.owns("bodong", tab.id), true);
  tabs.delete(first[0].id);
  const replacement = await next.ensurePool("bodong", 5);
  assert.equal(replacement.length, 5);
  assert.equal(replacement.filter((tab) => first.some((old) => old.id === tab.id)).length, 4);
});

test("Amazon gets its own non-focused Chrome window and only its worker closes", async () => {
  const { api, calls, tabs } = fakeChrome();
  const workers = createBrowserWorkers(api);
  const amazon = await workers.ensure('amazon');
  const etsy = await workers.ensure('etsy');
  assert.notEqual(amazon.windowId, etsy.windowId);
  assert.equal(calls.creates.find(call=>call.url === 'https://www.amazon.com/').focused, false);
  assert.equal(await workers.close('amazon', amazon.id), true);
  assert.equal(tabs.has(etsy.id), true);
  assert.equal(tabs.has(1), true);
});
