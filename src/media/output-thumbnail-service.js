import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const script = fileURLToPath(new URL("../../collector/output_thumbnail.py", import.meta.url));
const MAX_BYTES = 30 * 1024 * 1024;

export function resizeOutputPreview(bytes) {
  return new Promise((resolve, reject) => {
    const child = spawn("python", [script], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const chunks = []; let size = 0; let error = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("Preview resize timed out")); }, 20000);
    child.stdout.on("data", chunk => { size += chunk.length; if (size > 2 * 1024 * 1024) child.kill(); else chunks.push(chunk); });
    child.stderr.on("data", chunk => { error = (error + chunk.toString()).slice(-1000); });
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => { clearTimeout(timer); code === 0 && size ? resolve(Buffer.concat(chunks)) : reject(new Error(error || "Preview unavailable")); });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}

export class OutputThumbnailService {
  constructor({ fetchImpl = fetch, resize = resizeOutputPreview, concurrency = 2, maxEntries = 96 } = {}) {
    this.fetchImpl = fetchImpl; this.resize = resize; this.concurrency = concurrency; this.maxEntries = maxEntries;
    this.cache = new Map(); this.inflight = new Map(); this.queue = []; this.active = 0;
  }
  get(url) {
    const cached = this.cache.get(url);
    if (cached && Date.now() - cached.at < 300000) {
      this.cache.delete(url); this.cache.set(url, cached); return Promise.resolve(cached.bytes);
    }
    if (this.inflight.has(url)) return this.inflight.get(url);
    if (this.queue.length >= 48) return Promise.reject(new Error("Preview queue is busy"));
    const task = new Promise((resolve, reject) => this.queue.push({ url, resolve, reject }));
    const pending = task.finally(() => this.inflight.delete(url));
    this.inflight.set(url, pending); this.drain(); return pending;
  }
  drain() {
    while (this.active < this.concurrency && this.queue.length) {
      const task = this.queue.shift(); this.active++;
      this.create(task.url).then(task.resolve, task.reject).finally(() => { this.active--; this.drain(); });
    }
  }
  async create(url) {
    const upstream = await this.fetchImpl(url, { signal: AbortSignal.timeout(30000) });
    if (!upstream.ok) throw new Error("Output preview server unavailable");
    if (Number(upstream.headers?.get("content-length")) > MAX_BYTES) throw new Error("Image exceeds preview size limit");
    const chunks = []; let size = 0;
    for await (const chunk of upstream.body) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error("Image exceeds preview size limit");
      chunks.push(chunk);
    }
    const bytes = await this.resize(Buffer.concat(chunks));
    this.cache.delete(url); this.cache.set(url, { at: Date.now(), bytes });
    while (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value);
    return bytes;
  }
}
