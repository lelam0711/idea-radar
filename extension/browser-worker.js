const WORKERS_KEY = "ideaRadarBrowserWorkersV1";
const START_URLS = {
  amazon: "https://www.amazon.com/",
  etsy: "https://www.etsy.com/",
  bodong: "https://aidesignmmo.com/design-2d-vip",
};

// Only tab/window IDs created here are owned by Companion. Never discover a
// worker by scanning the user's marketplace tabs: those belong to the user.
export function createBrowserWorkers(api = chrome) {
  const storage = api.storage.session ?? api.storage.local;
  let operation = Promise.resolve();
  const serial = (action) => {
    const result = operation.then(action, action);
    operation = result.catch(() => {});
    return result;
  };
  const read = async () => (await storage.get(WORKERS_KEY))[WORKERS_KEY] ?? {};
  const write = (workers) => storage.set({ [WORKERS_KEY]: workers });
  const valid = async (kind, record) => {
    if (!record || !Number.isInteger(record.tabId) || !Number.isInteger(record.windowId)) return null;
    try {
      const tab = await api.tabs.get(record.tabId);
      const url = new URL(tab.pendingUrl || tab.url || "");
      if (tab.windowId !== record.windowId || url.origin !== new URL(START_URLS[kind]).origin) return null;
      return tab;
    } catch { return null; }
  };

  return {
    async get(kind) {
      return valid(kind, (await read())[kind]);
    },
    async getAll(kind) {
      const record = (await read())[kind];
      const records = [record, ...(record?.slots ?? [])].filter(Boolean);
      const tabs = await Promise.all(records.map((item) => valid(kind, item)));
      return [...new Map(tabs.filter(Boolean).map((tab) => [tab.id, tab])).values()];
    },
    ensure(kind, { background = true } = {}) {
      if (!START_URLS[kind]) throw new Error("Loại cửa sổ worker không hợp lệ");
      return serial(async () => {
        const workers = await read();
        let existing = await valid(kind, workers[kind]);
        if (!existing) {
          for (const slot of workers[kind]?.slots ?? []) {
            existing = await valid(kind, slot);
            if (existing) {
              workers[kind] = { ...workers[kind], tabId: existing.id, windowId: existing.windowId };
              await write(workers);
              break;
            }
          }
        }
        if (existing) {
          if (!background) await api.windows.update(existing.windowId, { focused: true });
          return { ...existing, workerCreated: false };
        }
        const window = await api.windows.create({
          url: START_URLS[kind], type: "normal", focused: !background,
          width: 1200, height: 850,
        });
        const tab = window.tabs?.[0] ?? (await api.tabs.query({ windowId: window.id }))[0];
        if (!Number.isInteger(tab?.id)) throw new Error("Chrome không tạo được tab worker");
        workers[kind] = { tabId: tab.id, windowId: window.id };
        await write(workers);
        // Avoid Chrome discarding the worker while another app is in use.
        await api.tabs.update(tab.id, { autoDiscardable: false });
        return { ...tab, windowId: window.id, workerCreated: true };
      });
    },
    async ensurePool(kind, count = 1) {
      const total = Math.max(1, Math.min(5, Math.trunc(Number(count) || 1)));
      await this.ensure(kind);
      return serial(async () => {
        const records = await read();
        const current = records[kind];
        const existing = [current, ...(current?.slots ?? [])].filter(Boolean);
        const tabs = [...new Map((await Promise.all(existing.map((record) => valid(kind, record))))
          .filter(Boolean).map((tab) => [tab.id, tab])).values()];
        while (tabs.length < total) {
          const tab = await api.tabs.create({ windowId: current.windowId, url: START_URLS[kind], active: false });
          await api.tabs.update(tab.id, { autoDiscardable: false });
          tabs.push(tab);
        }
        current.slots = tabs.map((tab) => ({ tabId: tab.id, windowId: tab.windowId }));
        await write(records);
        // Do not close surplus tabs: they may still hold an in-flight marker.
        return tabs;
      });
    },
    async owns(kind, tabId) {
      return (await this.getAll(kind)).some((tab) => tab.id === tabId);
    },
    async show(kind) {
      const tab = await this.get(kind);
      if (!tab) throw new Error("Chưa có cửa sổ worker. Hãy bắt đầu một lượt chạy trước.");
      await api.tabs.update(tab.id, { active: true });
      const window = await api.windows.get(tab.windowId);
      await api.windows.update(tab.windowId, { ...(window.state === "minimized" ? { state: "normal" } : {}), focused: true });
      return { ok: true, tabId: tab.id };
    },
    close(kind, tabId) {
      return serial(async () => {
        const workers = await read();
        const owned = await valid(kind, workers[kind]);
        if (!owned || owned.id !== tabId) return false;
        await api.tabs.remove(owned.id);
        delete workers[kind];
        await write(workers);
        return true;
      });
    },
  };
}

let workers;
let workerApi;
export function browserWorkers() {
  if (workerApi !== chrome) {
    workerApi = chrome;
    workers = createBrowserWorkers(chrome);
  }
  return workers;
}
