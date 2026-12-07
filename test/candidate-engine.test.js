import test from "node:test";
import assert from "node:assert/strict";
import { CandidateEngine } from "../src/engine/candidate-engine.js";

const strongAnalysis = {
  quote: "SHE'S A TEACHER I CAN TELL",
  quoteConfidence: 0.97,
  niches: ["teacher", "western"],
  audience: ["female teacher"],
  designDna: { objects: ["apple", "boots", "cactus"], complexity: "medium" },
  quality: {
    readability: 0.9,
    compositionClarity: 0.86,
    extractability: 0.88,
    semanticCoherence: 0.92,
    extensibility: 0.87,
    originalityHeadroom: 0.78,
    redesignHdFit: 0.93,
    imageQuality: 0.9,
    artworkVisibility: 0.9,
    occlusion: 0.05,
  },
};

test("normalizes a direct image URL and marks strong designs as priority", async () => {
  const result = await new CandidateEngine().discover({
    input: { type: "image_url", value: "https://example.com/design.png", analysis: strongAnalysis },
  });
  assert.equal(result.run.uniqueCandidates, 1);
  assert.equal(result.candidates[0].redesignability.decision, "PRIORITY");
  assert.ok(result.candidates[0].redesignability.score >= 80);
});

test("hard-rejects candidates with protected characters", async () => {
  const result = await new CandidateEngine().discover({
    input: {
      type: "product_url",
      value: "https://example.com/product/1",
      analysis: { ...strongAnalysis, riskFlags: { copyrightCharacter: true } },
    },
  });
  assert.equal(result.candidates[0].redesignability.decision, "REJECT");
  assert.deepEqual(result.candidates[0].hardFilter.reasons, ["COPYRIGHT_CHARACTER"]);
});

test("deduplicates keyword results by product ID and ranks candidates", async () => {
  const result = await new CandidateEngine().discover({
    input: {
      type: "keyword",
      value: "teacher shirt",
      items: [
        { productId: "A1", imageUrl: "https://example.com/a.png", analysis: strongAnalysis },
        { productId: "A1", imageUrl: "https://example.com/a-duplicate.png", analysis: strongAnalysis },
        { productId: "B2", imageUrl: "https://example.com/b.png", analysis: { quote: "TEACH", quoteConfidence: 0.8, niches: ["teacher"] } },
      ],
    },
  });
  assert.equal(result.run.totalDiscovered, 3);
  assert.equal(result.run.uniqueCandidates, 2);
  assert.equal(result.candidates[0].duplicateCount, 2);
  assert.equal(result.candidates[0].redesignability.decision, "PRIORITY");
});

test("returns NEEDS_ANALYSIS when vision understanding is absent", async () => {
  const result = await new CandidateEngine().discover({
    input: { type: "upload", value: "C:/tmp/mockup.png" },
  });
  assert.equal(result.candidates[0].redesignability.decision, "NEEDS_ANALYSIS");
});
