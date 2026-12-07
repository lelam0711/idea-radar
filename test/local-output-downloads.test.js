import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalOutputDownloads, assertLocalDownloadRequest, outputDownloadFilename } from "../src/media/local-output-downloads.js";
import { localRequestTimeout } from "../public/review-runtime.js";

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "idea-output-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "Mẫu mới"); await mkdir(target);
  const baseDirectory = join(root, "data");
  return { root, target, baseDirectory, service: new LocalOutputDownloads({ baseDirectory, pick: async () => target, ...options }) };
}

test("Windows folder choice persists, survives restart, and cancellation keeps the previous folder", async t => {
  const { service, baseDirectory, target } = await fixture(t);
  const folder = await service.choose();
  assert.equal(folder.path, target);
  assert.equal(folder.name, "Mẫu mới");
  const restarted = new LocalOutputDownloads({ baseDirectory, pick: async () => "" });
  assert.deepEqual(await restarted.current(), folder);
  await assert.rejects(restarted.choose(), { name: "AbortError" });
  assert.deepEqual(await restarted.current(), folder);
});

test("one picker at a time; an invalid folder cannot overwrite the previous destination", async t => {
  const { service, root } = await fixture(t);
  const first = service.choose();
  assert.equal(service.choose(), first);
  const folder = await first;
  service.pick = async () => join(root, "missing");
  await assert.rejects(service.choose(), /ENOENT/);
  assert.deepEqual(await service.current(), folder);
});

test("saves original names directly, keeps existing PNGs, and rejects stale destinations", async t => {
  const bytes = Buffer.from([137,80,78,71,13,10,26,10]);
  const { service, target } = await fixture(t, { fetchImpl: async () => new Response(bytes, { headers: { "content-type": "image/png" } }) });
  const folder = await service.choose();
  const attempt = { attemptId: "abc", imageUrl: "https://file.example/results/original_abc.png" };
  assert.equal((await service.saveAttempt(attempt, folder.folderId)).filename, "original_abc.png");
  assert.equal((await service.saveAttempt(attempt, folder.folderId)).filename, "original_abc (2).png");
  assert.deepEqual(await readFile(join(target, "original_abc.png")), bytes);
  assert.deepEqual(await readFile(join(target, "original_abc (2).png")), bytes);
  await assert.rejects(service.saveAttempt(attempt, "old-id"), /Thư mục đã thay đổi/);
});

test("bad downloads are not written; configuration corruption is never treated as an empty setting", async t => {
  const { service, baseDirectory } = await fixture(t, { fetchImpl: async () => new Response("error", { headers: { "content-type": "text/html" } }) });
  const folder = await service.choose();
  await assert.rejects(service.saveAttempt({ imageUrl: "https://file.example/a.png" }, folder.folderId), /ảnh hợp lệ/);
  await writeFile(join(baseDirectory, "output-download-folder.json"), "broken");
  await assert.rejects(service.choose(), /Không đọc được cấu hình/);
  assert.equal(await readFile(join(baseDirectory, "output-download-folder.json"), "utf8"), "broken");
});

test("folder and download routes accept only local same-origin JSON requests", () => {
  const request = { method: "POST", socket: { remoteAddress: "127.0.0.1" }, headers: { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", "content-type": "application/json" } };
  assert.doesNotThrow(() => assertLocalDownloadRequest(request));
  assert.throws(() => assertLocalDownloadRequest({ ...request, headers: { ...request.headers, origin: "https://evil.example" } }));
  assert.throws(() => assertLocalDownloadRequest({ ...request, headers: { ...request.headers, host: "evil.example:8787" } }));
  assert.throws(() => assertLocalDownloadRequest({ ...request, headers: { ...request.headers, "content-type": "text/plain" } }));
  assert.throws(() => assertLocalDownloadRequest({ ...request, socket: { remoteAddress: "192.168.0.2" } }));
  assert.equal(localRequestTimeout("/v1/output-downloads/folder", { method: "POST" }), 330000);
});

test("server-derived filenames cannot escape destination or become executables", () => {
  assert.equal(outputDownloadFilename("https://example/a.png", "a"), "a.png");
  assert.equal(outputDownloadFilename("https://example/%2E%2E%2Fescape.png", "a"), ".._escape.png");
  assert.equal(outputDownloadFilename("https://example/CON.png", "a"), "_CON.png");
  assert.equal(outputDownloadFilename("https://example/a.exe", "a"), "a.exe.png");
});

test('manual absolute folder path bypasses the native picker and is durable', async t => {
  const { service, target, baseDirectory } = await fixture(t, { pick: async () => { throw new Error('Native dialog unavailable'); } });
  const folder = await service.choose(`"${target}"`);
  assert.equal(folder.path, target);
  assert.deepEqual(await new LocalOutputDownloads({ baseDirectory }).current(), folder);
  await assert.rejects(service.choose('relative-folder'), /tuyệt đối/);
  assert.deepEqual(await service.current(), folder);
});

test('cancel aborts a pending picker, keeps old destination and unlocks the next choice', async t => {
  const { service, target } = await fixture(t);
  const old = await service.choose();
  let pickerStarted;
  const ready = new Promise(resolve => { pickerStarted = resolve; });
  service.pick = (_initial, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true });
    pickerStarted();
  });
  const pending = service.choose();
  await ready;
  assert.equal(service.cancel().cancelled, true);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(await service.current(), old);
  assert.equal((await service.choose(target)).path, target);
});

test('in-app folder browsing lists directories only and never changes the saved destination', async t => {
  const { service, target, root } = await fixture(t);
  const old = await service.choose();
  await mkdir(join(target, 'Folder 2'));
  await mkdir(join(target, 'Folder 10'));
  await writeFile(join(target, 'output.png'), 'image');
  const result = await service.browse();
  assert.equal(result.path, target);
  assert.equal(result.parent, root);
  assert.deepEqual(result.entries.map(entry => entry.name), ['Folder 2', 'Folder 10']);
  assert.equal((await service.browse(root)).path, root);
  assert.deepEqual(await service.current(), old);
  await assert.rejects(service.browse('relative-folder'), /đầy đủ/);
  await assert.rejects(service.browse(join(target, 'output.png')), /ENOTDIR/);
  assert.deepEqual(await service.current(), old);
});

test('creates a named child directory without changing the saved download destination', async t => {
  const { service, target } = await fixture(t);
  const old = await service.choose();
  const created = await service.createDirectory(target, '  Giáng sinh 2026  ');
  assert.equal(created.path, join(target, 'Giáng sinh 2026'));
  assert.deepEqual((await service.browse(target)).entries, [{ name: created.name, path: created.path }]);
  assert.equal((await service.browse(created.path)).entries.length, 0);
  assert.deepEqual(await service.current(), old);
  await assert.rejects(service.createDirectory(target, created.name), /đã tồn tại/);
  assert.equal((await service.choose(created.path)).path, created.path);
});

test('rejects traversal, invalid Windows names and non-directory parents without creating paths', async t => {
  const { service, target } = await fixture(t);
  for (const name of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'C:escape', 'CON', 'nul.png', 'COM1', 'ending.', 'a?b', 'a\u0000b']) {
    await assert.rejects(service.createDirectory(target, name), /không hợp lệ/);
  }
  await assert.rejects(service.createDirectory('relative-parent', 'good'), /thư mục cha/);
  await writeFile(join(target, 'file.txt'), 'test');
  await assert.rejects(service.createDirectory(join(target, 'file.txt'), 'good'), /không phải thư mục/);
  assert.equal((await service.browse(target)).entries.length, 0);
});
