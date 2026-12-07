// Offline execution of the public, inspected Bodong pool helper with a stub
// processor. No login/session data and no generation/credit endpoints are used.
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
const source = readFileSync(new URL("../.runtime/bodong-frontend-probe.js", import.meta.url), "utf8");
const start = source.indexOf("async function sB(e)");
const end = source.indexOf("const aB=", start);
assert.ok(start >= 0 && end > start, "Public frontend helper changed; inspect it again before probing");
const helper = source.slice(start, end).replace(/;\s*$/, "");
assert.match(helper, /concurrency:r/);
assert.match(helper, /r=c\+\+/);
const pool = vm.runInNewContext(`(${helper})`, {}, { timeout: 1000 });
let active = 0;
let peak = 0;
const events = [];
const results = await pool({ items: [0, 1, 2, 3, 4, 5], concurrency: 5,
  processor: async (_item, index) => {
    active++;
    peak = Math.max(peak, active);
    events.push({ action: "start", index: index + 1, active });
    await new Promise((resolve) => setTimeout(resolve, index === 2 ? 5 : 40));
    active--;
    events.push({ action: "finish", index: index + 1, active });
    return `output-${index + 1}`;
  },
});
assert.equal(peak, 5);
assert.ok(events.findIndex((event) => event.action === "start" && event.index === 6)
  < events.findIndex((event) => event.action === "finish" && event.index === 1));
assert.equal(results.length, 6);
const report = { checkedAt: new Date().toISOString(), source: "https://bodongsocial.com/assets/index-D1IxjGI-.js", kind: "PUBLIC_FRONTEND_ALGORITHM_WITH_STUB_PROCESSOR", creditsUsed: 0,
  peakConcurrentTasks: peak, outputs: results.length, sixthStartsBeforeFirstFinishes: true, events };
writeFileSync(new URL("../.runtime/bodong-parallel-probe.json", import.meta.url), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
