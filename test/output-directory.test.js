import test from "node:test";
import assert from "node:assert/strict";
import { createOutputDirectoryChooser, directoryPickerError } from "../public/output-directory.js";

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

test("picker runs synchronously, only once, and label changes before persistence completes", async () => {
  const picker = deferred(), storage = deferred(), calls = [];
  const next = { name: "New folder" };
  const chooser = createOutputDirectoryChooser({
    pick: () => { calls.push("pick"); return picker.promise; },
    persist: () => storage.promise, read: async () => null,
    selected: handle => calls.push(handle.name), busy: value => calls.push(value),
  });
  const first = chooser.choose();
  assert.deepEqual(calls, ["pick", true]);
  assert.equal(chooser.choose(), first);
  picker.resolve(next);
  await Promise.resolve();
  assert.deepEqual(calls, ["pick", true, "New folder"]);
  storage.resolve();
  assert.equal((await first).handle, next);
  assert.equal(calls.at(-1), false);
});

test("storage failure does not discard a newly selected destination", async () => {
  let selected;
  const chooser = createOutputDirectoryChooser({ pick: async () => ({ name: "new" }), persist: async () => { throw new Error("blocked"); }, read: async () => null, selected: h => { selected = h; } });
  const result = await chooser.choose();
  assert.equal(selected.name, "new");
  assert.match(result.storageError.message, /blocked/);
});

test("cancelling keeps old selection, unlocks picker and allows the next choice", async () => {
  let current = { name: "old" }, count = 0;
  const chooser = createOutputDirectoryChooser({ pick: async () => { if (!count++) throw Object.assign(new Error("cancel"), { name: "AbortError" }); return { name: "new" }; }, persist: async () => {}, read: async () => null, selected: h => { current = h; } });
  await assert.rejects(chooser.choose(), { name: "AbortError" });
  assert.equal(current.name, "old");
  await chooser.choose();
  assert.equal(current.name, "new");
});

test("late restored old folder cannot overwrite a manual choice", async () => {
  const old = deferred(); let current;
  const chooser = createOutputDirectoryChooser({ pick: async () => ({ name: "new" }), persist: async () => {}, read: () => old.promise, selected: h => { current = h; } });
  const restoring = chooser.restore();
  await chooser.choose();
  old.resolve({ name: "old" });
  await restoring;
  assert.equal(current.name, "new");
});

test("picker errors explain what the user can do", () => {
  assert.match(directoryPickerError(new Error("File picker already active.")), /Hộp chọn thư mục đang mở/);
  assert.match(directoryPickerError({ name: "AbortError" }), /cũ được giữ nguyên/);
  assert.match(directoryPickerError({ name: "SecurityError" }), /bấm Chọn/);
});
