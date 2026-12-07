import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../extension/bodong-dom-runtime.js", import.meta.url), "utf8");
function fixture() {
  const context = vm.createContext({});
  vm.runInContext(source, context);
  const observers = new Set();
  const timers = new Map();
  let time = 0;
  let timerId = 0;
  const env = {
    document: { hidden: true, visibilityState: "hidden", documentElement: {} },
    now: () => time,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
    setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    setInterval(callback) { const id = ++timerId; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    clearInterval(id) { timers.delete(id); },
  };
  // These page timers never run. Only DOM mutations can advance the form.
  return { runtime: context.__ideaRadarBodongDomRuntime.createRuntime(env), observers, timers,
    mutate: () => { for (const observer of [...observers]) observer.callback([]); }, advance: (ms) => { time += ms; } };
}

test("an already-ready hidden form resolves without registering any page timer", async () => {
  const f = fixture();
  assert.equal(await f.runtime.waitFor(() => "ready"), "ready");
  assert.equal(f.timers.size, 0);
  assert.equal(f.observers.size, 0);
});

test("a hidden form advances on DOM readiness even when every page timer is suspended", async () => {
  const f = fixture();
  let ready = false;
  const pending = f.runtime.waitFor(() => ready && "control", 1000);
  ready = true;
  f.mutate();
  assert.equal(await pending, "control");
  assert.equal(f.observers.size, 0);
  assert.equal(f.timers.size, 0);
});

test("Radix slider moves 75 to 50 and 0 to 100 via commits, without a timer or tab activation", async () => {
  for (const [initial, target] of [[75, 50], [0, 100], [100, 0]]) {
    const f = fixture();
    let value = initial;
    let presses = 0;
    await f.runtime.setSteppedValue(() => value, (key) => {
      presses++;
      queueMicrotask(() => { value += key === "ArrowRight" ? 1 : -1; f.mutate(); });
    }, target);
    assert.equal(value, target);
    assert.equal(presses, Math.abs(target - initial));
    assert.equal(f.timers.size, 0);
    assert.equal(f.observers.size, 0);
  }
});

test("expired waits and thrown DOM checks disconnect observers instead of leaving a hidden job hung", async () => {
  const f = fixture();
  const pending = f.runtime.waitFor(() => false, 1000, "test control");
  f.advance(1001);
  f.mutate();
  await assert.rejects(pending, /Hết thời gian chờ: test control/);
  assert.equal(f.observers.size, 0);
  assert.equal(f.timers.size, 0);
  let throws = false;
  const broken = f.runtime.waitFor(() => { if (throws) throw new Error("document changed"); return false; });
  throws = true;
  f.mutate();
  await assert.rejects(broken, /document changed/);
  assert.equal(f.observers.size, 0);
});

test("content wiring uses the background clock and never waits for tab visibility or rAF", () => {
  const content = readFileSync(new URL("../extension/content-script.js", import.meta.url), "utf8");
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.ok(!manifest.content_scripts.some(script => script.js.includes('content-script.js')), 'legacy runtime is retained for history tests but no longer injected');
  assert.match(content, /BODONG_BACKGROUND_DELAY/);
  assert.match(content, /domRuntime\.setSteppedValue/);
  assert.doesNotMatch(content, /await delay\(12\)|document\.hidden|document\.visibilityState|requestAnimationFrame\(/);
  assert.doesNotMatch(content, /setTimeout\(/);
});
