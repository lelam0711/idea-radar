import test from "node:test";
import assert from "node:assert/strict";
import { buildCandidateVariantRows, buildPromptlessCandidateRows, convertLegacyAutoQueue, mergeCandidateVariantQueue, pruneCandidateWorkspace, reconcileQueueWithBodongJobs } from "../public/prompt-lab-state.js";

test('explicit legacy Auto conversion preserves row identity, inputs and count without mutating saved rows', () => {
  const original = [{rowId:'old-80',imageUrl:'https://example.com/a.png',bodongOptions:{similarity:80,analyticsPlatform:'amazon'}},{rowId:'plain',imageUrl:'https://example.com/b.png'}];
  const converted = convertLegacyAutoQueue(original);
  assert.deepEqual(converted.map(row => row.rowId), original.map(row => row.rowId));
  assert.deepEqual(converted.map(row => row.imageUrl), original.map(row => row.imageUrl));
  assert.equal(converted[0].bodongOptions.similarity,undefined);
  assert.equal(converted[0].bodongOptions.analyticsPlatform,'amazon');
  assert.equal(original[0].bodongOptions.similarity,80);
  assert.equal(converted[1],original[1]);
});

test("keeps only queue rows without a captured Bodong output after an interrupted batch", () => {
  const queue = ["done", "failed", "queued", "unknown"].map((id) => ({
    rowId: `cand_${id}:route_${id}`,
    candidateId: `cand_${id}`,
    directionId: `route_${id}`,
  }));
  const jobs = [
    { status: "COMPLETED", rows: [queue[0]], attempts: [{ imageUrl: "https://example.com/output.png" }] },
    { status: "FAILED", rows: [queue[1]], attempts: [] },
    { status: "QUEUED", rows: [queue[2]], attempts: [] },
  ];
  const result = reconcileQueueWithBodongJobs(queue, jobs);
  assert.deepEqual(result.queue.map((row) => row.rowId), queue.slice(1).map((row) => row.rowId));
  assert.deepEqual(result.completed, [queue[0]]);
  assert.deepEqual(result.failed, [queue[1]]);
  assert.deepEqual(result.pending, [queue[2]]);
  assert.deepEqual(result.uncertain, [queue[3]]);
});

test("treats a captured output as completed even when the job later failed", () => {
  const row = { rowId: "cand_a:route_a" };
  const result = reconcileQueueWithBodongJobs([row], [{
    status: "FAILED",
    rows: [row],
    attempts: [{ outputUrl: "https://example.com/output.png" }],
  }]);
  assert.equal(result.queue.length, 0);
  assert.deepEqual(result.completed, [row]);
});

test("builds promptless Redesign Auto and Style rows directly from selected candidates", () => {
  const candidates = [{
    candidateId: "cand_a",
    source: {
      title: "Selected shirt",
      productId: "ASIN1",
      productUrl: "https://amazon.com/dp/ASIN1",
      originalImageUrl: "https://m.media-amazon.com/images/I/IMAGE._AC_UL320_.jpg",
    },
  }];
  const rows = buildPromptlessCandidateRows(candidates, "redesign_style");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rowId, "promptless:redesign_style:cand_a");
  assert.equal(rows[0].changeInstruction, "");
  assert.equal(rows[0].directionId, null);
  assert.equal(rows[0].imageUrl, "https://m.media-amazon.com/images/I/IMAGE.jpg");
  assert.equal(rows[0].promptless, true);
  assert.throws(() => buildPromptlessCandidateRows(candidates, "single_hd"), /not supported/);
});

test("expands one candidate into independent automatic copies without percentages", () => {
  const candidate = { candidateId: "cand_a", source: { title: "Seed", imageUrl: "https://example.com/seed.png" } };
  const rows = buildCandidateVariantRows(candidate, { mode: "redesign_auto", copies: 7 });
  assert.equal(rows.length, 7);
  assert.ok(rows.every(row => row.bodongOptions.similarity === undefined));
  assert.equal(new Set(rows.map((row) => row.imageUrl)).size, 1);
  assert.equal(rows[0].variantLabel, "Bản Auto 1");
  assert.equal(rows[6].rowId, "variant:redesign_auto:cand_a:copy-7");
  assert.throws(() => buildCandidateVariantRows(candidate, {mode:'redesign_auto',minSimilarity:50,maxSimilarity:80}), /không còn hỗ trợ/);
  for (const copies of [0, 101, 1.5, NaN]) assert.throws(() => buildCandidateVariantRows(candidate, {mode:'redesign_auto',copies}), /số nguyên/);
});

test("expands one candidate into selected Redesign Styles without duplicates", () => {
  const candidate = { candidateId: "cand_a", source: { title: "Seed", imageUrl: "https://example.com/seed.png" } };
  const rows = buildCandidateVariantRows(candidate, { mode: "redesign_style", styles: ["Groovy 70s", "Cartoon", "Groovy 70s"] });
  assert.deepEqual(rows.map((row) => row.bodongOptions.studioValue), ["Groovy 70s", "Cartoon"]);
  assert.ok(rows.every((row) => row.bodongOptions.studioType === "Phong cách"));
  assert.throws(() => buildCandidateVariantRows(candidate, { mode: "redesign_style", styles: [] }), /ít nhất một phong cách/);
});

test("accumulates variant groups for multiple candidates and only replaces a regenerated candidate", () => {
  const candidateA = { candidateId: "cand_a", source: { title: "Seed A", imageUrl: "https://example.com/a.png" } };
  const candidateB = { candidateId: "cand_b", source: { title: "Seed B", imageUrl: "https://example.com/b.png" } };
  const firstA = buildCandidateVariantRows(candidateA, { mode: "redesign_auto", copies: 3 });
  const rowsB = buildCandidateVariantRows(candidateB, { mode: "redesign_auto", copies: 3 });
  const accumulated = mergeCandidateVariantQueue(firstA, [candidateB], "redesign_auto", rowsB);
  assert.equal(accumulated.length, 6);
  assert.deepEqual([...new Set(accumulated.map((row) => row.candidateId))], ["cand_a", "cand_b"]);

  const regeneratedA = buildCandidateVariantRows(candidateA, { mode: "redesign_auto", copies: 2 });
  const refreshed = mergeCandidateVariantQueue(accumulated, [candidateA], "redesign_auto", regeneratedA);
  assert.deepEqual(refreshed.filter((row) => row.candidateId === "cand_a").map((row) => row.variantValue), ['1', '2']);
  assert.equal(refreshed.filter((row) => row.candidateId === "cand_b").length, 3);
});

test("removes selected candidates and their downstream state from only the current workspace", () => {
  const candidates = ["a", "b"].map((id, index) => ({
    candidateId: `cand_${id}`,
    source: { productId: `ASIN${id}`, productUrl: `https://amazon.com/dp/ASIN${id}`, imageUrl: `https://example.com/${id}.png` },
    redesignability: { decision: index ? "SHORTLIST" : "NEEDS_ANALYSIS" },
  }));
  const workspace = pruneCandidateWorkspace({
    result: { run: { uniqueCandidates: 2 }, candidates, summary: { byDecision: { NEEDS_ANALYSIS: 1, SHORTLIST: 1 }, shortlistIds: ["cand_b"] } },
    collectedItems: candidates.map((candidate) => ({ productId: candidate.source.productId, productUrl: candidate.source.productUrl })),
    queue: candidates.map((candidate) => ({ candidateId: candidate.candidateId, rowId: candidate.candidateId })),
  }, ["cand_a"]);
  assert.deepEqual(workspace.result.candidates.map((candidate) => candidate.candidateId), ["cand_b"]);
  assert.equal(workspace.result.run.uniqueCandidates, 1);
  assert.deepEqual(workspace.result.summary.byDecision, { SHORTLIST: 1 });
  assert.deepEqual(workspace.collectedItems.map((item) => item.productId), ["ASINb"]);
  assert.deepEqual(workspace.queue.map((row) => row.candidateId), ["cand_b"]);
});
