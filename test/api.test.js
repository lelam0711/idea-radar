import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("serves health and candidate discovery over HTTP", async (t) => {
  // Never load the production stores while testing against an ephemeral port.
  const directory = mkdtempSync(join(tmpdir(), "idea-radar-api-"));
  const previousData = process.env.LOCALAPPDATA;
  const previousPortableData = process.env.IDEA_RADAR_DATA_DIR;
  process.env.LOCALAPPDATA = directory;
  process.env.IDEA_RADAR_DATA_DIR = join(directory, "IdeaRadar");
  const { server } = await import("../src/api/server.js");
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (previousData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousData;
    if (previousPortableData === undefined) delete process.env.IDEA_RADAR_DATA_DIR;
    else process.env.IDEA_RADAR_DATA_DIR = previousPortableData;
    rmSync(directory, { recursive: true, force: true });
  });

  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const health = await fetch(`${baseUrl}/health`).then((response) => response.json());
  assert.equal(health.status, "ok");

  const bridge = await fetch(`${baseUrl}/v1/bodong/bridge`).then((response) => response.json());
  const oldPing = await fetch(`${baseUrl}/v1/bodong/extension/ping`, {
    headers: { "x-idea-radar-token": bridge.pairingToken, "x-idea-radar-version": "0.7.2" },
  }).then((response) => response.json());
  const currentPing = await fetch(`${baseUrl}/v1/bodong/extension/ping`, {
    headers: { "x-idea-radar-token": bridge.pairingToken, "x-idea-radar-version": bridge.requiredVersion },
  }).then((response) => response.json());
  assert.equal(oldPing.compatible, false);
  assert.equal(oldPing.requiredVersion, bridge.requiredVersion);
  assert.equal(currentPing.compatible, true);

  const missingBatchReview = await fetch(`${baseUrl}/v1/bodong/batches/00000000-0000-0000-0000-000000000000/review`, {
    method: "DELETE",
  });
  assert.equal(missingBatchReview.status, 400);
  assert.match((await missingBatchReview.json()).error, /not found/i);

  const healthAfterRejectedRequest = await fetch(`${baseUrl}/health`);
  assert.equal(healthAfterRejectedRequest.status, 200);

  const visionConfig = await fetch(`${baseUrl}/v1/ai/config`).then((response) => response.json());
  assert.equal(visionConfig.provider, "gemini");
  assert.equal(visionConfig.model, "gemini-2.5-flash-lite");

  const home = await fetch(`${baseUrl}/`);
  assert.equal(home.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /Idea Radar/);
  assert.match(homeHtml, /Merch Spy/);
  assert.match(homeHtml, /Etsy Spy/);
  assert.match(homeHtml, /etsy-resume-scan/);

  const imported = await fetch(`${baseUrl}/v1/etsy/library/shops/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "MyShop\nhttps://www.etsy.com/shop/MyShop?ref=x\nhttps://evil.test/shop/Fake" }),
  }).then((response) => response.json());
  assert.equal(imported.added, 1);
  assert.equal(imported.duplicates, 1);
  assert.equal(imported.invalidEntries.length, 1);
  assert.equal(imported.library.shops.length, 1);

  const etsyJob = await fetch(`${baseUrl}/v1/etsy/jobs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ keyword: "cat shirt", scanScope: "SEARCH_RESULTS", executor: "EXTENSION" }),
  }).then((response) => response.json());
  const extensionHeaders = { "content-type": "application/json", "x-idea-radar-token": bridge.pairingToken, "x-idea-radar-version": bridge.requiredVersion, 'x-idea-radar-platform': 'aidesign-v1' };
  const nextScan = await fetch(`${baseUrl}/v1/etsy/extension/next`, { headers: extensionHeaders }).then((response) => response.json());
  assert.equal(nextScan.job.jobId, etsyJob.jobId, "manual scans must also be reclaimable by Companion");
  await fetch(`${baseUrl}/v1/etsy/extension/jobs/${etsyJob.jobId}/events`, {
    method: "POST", headers: extensionHeaders, body: JSON.stringify({ type: "complete", result: { status: "BLOCKED", pauseReason: "VERIFICATION" } }),
  });
  const resumedScan = await fetch(`${baseUrl}/v1/etsy/jobs/${etsyJob.jobId}/resume`, { method: "POST" }).then((response) => response.json());
  assert.equal(resumedScan.status, "RUNNING");
  await fetch(`${baseUrl}/v1/etsy/jobs/${etsyJob.jobId}`, { method: "DELETE" });

  const parallel = await fetch(`${baseUrl}/v1/bodong/batches`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "redesign_auto", concurrency: 5, rows: Array.from({ length: 6 }, (_, index) => ({ imageUrl: `https://example.com/source-${index}.png` })) }),
  }).then((response) => response.json());
  assert.equal(parallel.concurrency, 5);
  assert.equal(parallel.jobs.every(job => job.batchId === parallel.batchId), true, "batch snapshots must keep the grouping ID used by the Excel download");
  assert.equal(parallel.jobs.every(job => job.mode === "redesign_auto"), true);
  const claims = [];
  for (let index = 0; index < 6; index++) {
    const value = await fetch(`${baseUrl}/v1/bodong/extension/next`, { headers: { ...extensionHeaders, "x-idea-radar-worker": `test-${index}` } }).then((response) => response.json());
    claims.push(value.job);
  }
  assert.equal(new Set(claims.filter(Boolean).map((job) => job.jobId)).size, 5);
  assert.equal(claims[5], null);

  const analyticsJob = await fetch(`${baseUrl}/v1/bodong/jobs`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "redesign_auto", rows: [{ rowId: "analytics-row", imageUrl: "https://example.com/analytics-input.png" }], options: { analyticsPlatform: "amazon" } }),
  }).then(r => r.json());
  const analyticsOutput = "https://example.com/analytics-output.png";
  const completedAnalyticsJob = await fetch(`${baseUrl}/v1/bodong/extension/jobs/${analyticsJob.jobId}`, {
    method: "POST", headers: extensionHeaders,
    body: JSON.stringify({ status: "COMPLETED", outputs: [{ rowId: "analytics-row", imageUrl: analyticsOutput }] }),
  }).then(r => r.json());
  assert.equal(completedAnalyticsJob.attempts[0].analyticsStatus, "PENDING");
  const analyticsPending = await fetch(`${baseUrl}/v1/bodong/extension/analytics`, { headers: extensionHeaders }).then(r => r.json());
  assert.equal(analyticsPending.jobs[0].jobId, analyticsJob.jobId);
  assert.equal((await fetch(`${baseUrl}/v1/bodong/extension/analytics`)).status, 400);
  const syncedAnalyticsJob = await fetch(`${baseUrl}/v1/bodong/extension/analytics/${analyticsJob.jobId}`, {
    method: "POST", headers: extensionHeaders, body: JSON.stringify({ records: [{ image_url: analyticsOutput, platform: "amazon_merch", analysis: { listing: { title_safe: "Actual source metadata" } } }] }),
  }).then(r => r.json());
  assert.equal(syncedAnalyticsJob.attempts[0].analyticsStatus, "READY");
  const excel = await fetch(`${baseUrl}/v1/bodong/analytics/${analyticsJob.jobId}.xlsx`);
  assert.equal(excel.status, 200);
  assert.match(excel.headers.get("content-type"), /spreadsheetml/);
  assert.match(excel.headers.get("content-disposition"), /attachment/);
  assert.equal(Buffer.from(await excel.arrayBuffer()).subarray(0,2).toString(), "PK");

  const etsyLibrary = await fetch(`${baseUrl}/v1/etsy/library`).then((response) => response.json());
  assert.ok(Array.isArray(etsyLibrary.shops));
  assert.ok(Array.isArray(etsyLibrary.listings));
  assert.equal(typeof etsyLibrary.stats.shops, "number");

  const queryResponse = await fetch(`${baseUrl}/v1/marketplace/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ keyword: "cooking shirt", marketplace: "amazon-us" }),
  });
  assert.equal(queryResponse.status, 200);
  const queryPlan = await queryResponse.json();
  assert.match(queryPlan.variations[0].url, /amazon\.com/);

  const response = await fetch(`${baseUrl}/v1/candidates/discover`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      input: {
        type: "image_url",
        value: "https://example.com/design.png",
        analysis: {
          quote: "TEACHER LIFE",
          quoteConfidence: 0.9,
          niches: ["teacher"],
          quality: { readability: 0.8, redesignHdFit: 0.9 },
        },
      },
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.run.uniqueCandidates, 1);
  assert.equal(body.candidates[0].analysis.quote, "TEACHER LIFE");
  const base = baseUrl;
  const savedResponse = await fetch(`${base}/v1/runs`, { method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({data:{queryForm:{keyword:'teacher'},result:body,promptLab:{queue:[{rowId:'keep'}]}}}) });
  assert.equal(savedResponse.status,200);
  const saved = await savedResponse.json();
  let library = await fetch(`${base}/v1/merch/library`).then(r=>r.json());
  assert.equal(library.ideas.length,1);
  const archived = await fetch(`${base}/v1/merch/library`,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({candidateIds:[library.ideas[0].candidateId],patch:{workflowStatus:'ARCHIVED'}})});
  assert.equal(archived.status,200);
  library = await fetch(`${base}/v1/merch/library`).then(r=>r.json());
  assert.equal(library.ideas[0].workflowStatus,'ARCHIVED');
  const original = await fetch(`${base}/v1/runs/${saved.runId}`).then(r=>r.json());
  assert.deepEqual(original.data.promptLab.queue,[{rowId:'keep'}]);
  const forbidden = await fetch(`${base}/v1/merch/library`,{method:'PATCH',headers:{'content-type':'application/json',origin:'https://external.example'},body:'{}'});
  assert.equal(forbidden.status,400);
  const deleted = await fetch(`${base}/v1/runs/${saved.runId}`, {method:'DELETE'});
  assert.equal(deleted.status,200);
  assert.equal((await fetch(`${base}/v1/merch/library`).then(r=>r.json())).ideas.length,1);
});
