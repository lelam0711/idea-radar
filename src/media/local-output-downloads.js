import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, readFile, realpath, stat, writeFile, rename, open, unlink, readdir, mkdir } from "node:fs/promises";
import { basename, isAbsolute, join, resolve, dirname } from "node:path";
import { homedir } from "node:os";
import { defaultDataDirectory, ensurePrivateDataRoot } from "../settings/secure-settings-store.js";

export function assertLocalDownloadRequest(request) {
  const remote = request.socket?.remoteAddress;
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) throw new Error("Chỉ cho phép lưu file từ máy đang chạy Idea Radar.");
  const host = new URL(`http://${request.headers.host}`);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(host.hostname)) throw new Error("Invalid local host");
  const origin = request.headers.origin;
  if (origin && origin !== host.origin) throw new Error("Không cho phép yêu cầu từ trang khác.");
  if (request.headers["sec-fetch-site"] === "cross-site") throw new Error("Không cho phép yêu cầu từ trang khác.");
  if (request.method === "POST" && !/^application\/json(?:;|$)/i.test(request.headers["content-type"] || "")) throw new Error("JSON request required");
}

export class LocalOutputDownloads {
  constructor({ baseDirectory = defaultDataDirectory(), pick = async () => { throw new Error('Hãy refresh Idea Radar để dùng bộ chọn thư mục trong ứng dụng.'); }, fetchImpl = fetch } = {}) {
    this.baseDirectory = resolve(baseDirectory);
    this.settingsPath = join(this.baseDirectory, "output-download-folder.json");
    this.pick = pick;
    this.fetchImpl = fetchImpl;
  }
  async current() {
    try {
      const folder = JSON.parse(await readFile(this.settingsPath, "utf8"));
      if (!folder.folderId || !isAbsolute(folder.path)) throw new Error("Invalid folder setting");
      return folder;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Error(`Không đọc được cấu hình thư mục lưu PNG: ${error.message}`);
    }
  }
  cancel() { this.pickerController?.abort(); return { cancelled: true }; }
  async browse(requestedPath = null) {
    const selected = requestedPath || (await this.current())?.path || homedir();
    if (!isAbsolute(selected)) throw new Error('Hãy nhập đường dẫn thư mục đầy đủ.');
    const path = await realpath(selected);
    const entries = (await readdir(path, { withFileTypes: true })).filter(entry => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name, 'vi', { numeric: true }))
      .map(entry => ({ name: entry.name, path: join(path, entry.name) }));
    const parent = dirname(path);
    return { path, parent: parent === path ? null : parent, entries };
  }
  async createDirectory(parentPath, requestedName) {
    const name = typeof requestedName === 'string' ? requestedName.trim() : '';
    if (!name || name.length > 255 || /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /[. ]$/.test(name)
      || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) {
      throw new Error('Tên thư mục không hợp lệ. Không dùng ký tự \\ / : * ? " < > |, tên đặc biệt hoặc dấu chấm ở cuối.');
    }
    if (typeof parentPath !== 'string' || !isAbsolute(parentPath)) throw new Error('Hãy mở thư mục cha trước khi tạo thư mục mới.');
    const parent = await realpath(parentPath);
    if (!(await stat(parent)).isDirectory()) throw new Error('Nơi tạo không phải thư mục.');
    const path = join(parent, name);
    try { await mkdir(path); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('Tên này đã tồn tại. Hãy nhập tên thư mục khác.');
      throw error;
    }
    // Creating a directory does not select it or change the persisted destination.
    return { path, name };
  }
  choose(explicitPath = null) {
    if (this.picking) return this.picking;
    this.pickerController = new AbortController();
    const signal = this.pickerController.signal;
    this.picking = (async () => {
      try {
        const old = await this.current();
        const path = explicitPath === null ? await this.pick(old?.path || "", { signal }) : String(explicitPath).trim().replace(/^"|"$/g, '');
        if (signal.aborted) throw Object.assign(new Error('Đã hủy chọn thư mục.'), { name: 'AbortError' });
        if (!path) throw Object.assign(new Error("Hộp chọn thư mục Windows đã đóng mà chưa chọn nơi lưu."), { name: "AbortError" });
        if (!isAbsolute(path)) throw new Error("Thư mục lưu phải là đường dẫn tuyệt đối.");
        const actualPath = await realpath(path);
        if (!(await stat(actualPath)).isDirectory()) throw new Error("Nơi lưu không phải thư mục.");
        await access(actualPath, constants.W_OK);
        if (signal.aborted) throw Object.assign(new Error('Đã hủy chọn thư mục.'), { name: 'AbortError' });
        const folder = { folderId: randomUUID(), path: actualPath, name: basename(actualPath) || actualPath };
        ensurePrivateDataRoot(this.baseDirectory);
        const temporary = `${this.settingsPath}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(folder), { mode: 0o600 });
        await rename(temporary, this.settingsPath);
        return folder;
      } finally { this.picking = null; this.pickerController = null; }
    })();
    return this.picking;
  }
  async saveAttempt(attempt, folderId) {
    const folder = await this.current();
    if (!folder || folder.folderId !== folderId) throw new Error("Thư mục đã thay đổi. Hãy bấm tải lại để dùng thư mục hiện tại.");
    if (await realpath(folder.path) !== folder.path) throw new Error("Đường dẫn thư mục đã thay đổi; hãy chọn lại nơi lưu.");
    const upstream = await this.fetchImpl(attempt.imageUrl, { signal: AbortSignal.timeout(30_000) });
    if (!upstream.ok) throw new Error(`Output server returned ${upstream.status}`);
    const maxBytes = 30 * 1024 * 1024;
    if (Number(upstream.headers.get("content-length")) > maxBytes) throw new Error("Output image exceeds 30 MB");
    const chunks = []; let size = 0;
    for await (const chunk of upstream.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error("Output image exceeds 30 MB");
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (!bytes.length || !/^image\/(png|jpeg|webp|gif|avif)(?:;|$)/i.test(upstream.headers.get("content-type") || "")) throw new Error("Server không trả về file ảnh hợp lệ.");
    const filename = outputDownloadFilename(attempt.imageUrl, attempt.attemptId);
    const dot = filename.lastIndexOf("."), stem = filename.slice(0, dot), extension = filename.slice(dot);
    for (let index = 1; index <= 10000; index++) {
      const name = index === 1 ? filename : `${stem} (${index})${extension}`;
      const path = join(folder.path, name);
      let file;
      try { file = await open(path, "wx"); }
      catch (error) { if (error.code === "EEXIST") continue; throw error; }
      try { await file.writeFile(bytes); }
      catch (error) { await file.close(); await unlink(path).catch(() => {}); throw error; }
      await file.close();
      return { filename: name, folder: folder.name, path, bytes: bytes.length };
    }
    throw new Error("Có quá nhiều file trùng tên trong thư mục.");
  }
}

export function outputDownloadFilename(url, id) {
  let name;
  try { name = decodeURIComponent(new URL(url).pathname.split("/").pop() || ""); } catch { name = ""; }
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "").trim();
  if (!/\.(png|jpe?g|webp|gif|avif)$/i.test(name)) name = `${name || `bodong-output-${id}`}.png`;
  const dot = name.lastIndexOf(".");
  name = name.slice(0, dot).slice(0, 160) + name.slice(dot);
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
  return name;
}
