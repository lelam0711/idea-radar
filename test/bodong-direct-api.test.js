import test from "node:test";
import assert from "node:assert/strict";
import { mapRemoteDirectJob, matchRemoteDirectRows, remoteInputUrls } from "../extension/bodong-direct-api.js";
import { BODONG_MODES } from "../src/integrations/bodong-mode-catalog.js";

const job = {
  jobId: "11111111-1111-4111-8111-111111111111",
  mode: "redesign_auto",
  modeProfile: { label: "Redesign Auto" },
  rows: [{ rowId: "seed-1", imageUrl: "https://example.com/source.png" }],
  activeSubmission: { submittedAt: "2026-09-09T00:00:00.000Z" },
  history: [],
};

test("maps a completed image_generations row directly to the owning seed", () => {
  const result = mapRemoteDirectJob(job, {
    id: "22222222-2222-4222-8222-222222222222",
    status: "completed",
    images: ["https://cdn.example.com/output.png"],
    created_at: "2026-09-09T00:00:02.000Z",
  });
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.outputs[0].rowId, "seed-1");
  assert.equal(result.remoteRequest.mappingStatus, "SINGLE_ROW");
});

test("keeps DOM as fallback when Bodong completes without a usable URL", () => {
  const result = mapRemoteDirectJob(job, {
    id: "22222222-2222-4222-8222-222222222222",
    status: "completed",
    images: [],
  });
  assert.equal(result.status, "SUBMITTED");
  assert.equal(result.fallbackRequired, true);
  assert.equal(result.remoteRequest.mappingStatus, "OUTPUT_URL_MISSING");
});

test("reconciles a missed request id by exact input URL and submission time", () => {
  const remote = {
    id: "22222222-2222-4222-8222-222222222222",
    status: "processing",
    source_image: "https://example.com/source.png",
    prompt: JSON.stringify({ mode: "redesign_auto", input_urls: ["https://example.com/source.png"] }),
    created_at: "2026-09-09T00:00:03.000Z",
  };
  const matches = matchRemoteDirectRows([job], [remote]);
  assert.equal(matches.get(job.jobId)?.id, remote.id);
  assert.deepEqual(remoteInputUrls(remote), ["https://example.com/source.png"]);
});

test("does not attach an unrelated nearby remote row when multiple local jobs are waiting", () => {
  const second = {
    ...job,
    jobId: "33333333-3333-4333-8333-333333333333",
    rows: [{ rowId: "seed-2", imageUrl: "https://example.com/other.png" }],
  };
  const remote = {
    id: "22222222-2222-4222-8222-222222222222",
    status: "processing",
    source_image: "https://example.com/unrelated.png",
    prompt: JSON.stringify({ mode: "redesign_auto" }),
    created_at: "2026-09-09T00:00:03.000Z",
  };
  assert.equal(matchRemoteDirectRows([job, second], [remote]).size, 0);
});

test("the three-tier direct tracker covers the complete Redesign catalog", () => {
  const redesignModes = Object.entries(BODONG_MODES)
    .filter(([, profile]) => profile.group === "Redesign")
    .map(([id]) => id);
  assert.deepEqual(redesignModes, [
    "redesign", "bulk_redesign", "single_hd", "bulk_hd", "redesign_full_hd",
    "bulk_redesign_full_hd", "redesign_custom", "custom_bootleg", "redesign_auto",
    "redesign_style", "redesign_sll",
  ]);
  for (const mode of redesignModes) {
    const result = mapRemoteDirectJob({ ...job, mode, modeProfile: BODONG_MODES[mode] }, {
      id: "22222222-2222-4222-8222-222222222222",
      status: "processing",
      created_at: "2026-09-09T00:00:02.000Z",
    });
    assert.equal(result.status, "REMOTE_RUNNING", mode);
  }
});
