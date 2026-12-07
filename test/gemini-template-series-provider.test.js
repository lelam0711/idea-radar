import test from "node:test";
import assert from "node:assert/strict";
import { normalizeTemplateSeriesRecommendation } from "../src/providers/gemini-template-series-provider.js";

test("normalizes an image-specific Template Series keep recommendation", () => {
  const result = normalizeTemplateSeriesRecommendation({
    semanticCore: "Các trái bóng cấu thành chữ số trung tâm.",
    mandatoryLocks: ["Các trái bóng phải tiếp tục cấu thành chữ số đích"],
    visualDnaToKeep: ["Palette cam, kem và xanh", "Outline kem cùng shadow nâu"],
    mutableParts: ["Đường cong và vị trí từng trái bóng phải dựng lại theo số mới"],
    keepInstruction: "Giữ: hệ bóng thể thao cấu thành số, palette cam–kem–xanh và outline kem",
    rationale: "Đây là cơ chế nhận diện chính của mẫu.",
  });
  assert.equal(result.keepInstruction.startsWith("Giữ"), false);
  assert.match(result.keepInstruction, /hệ bóng thể thao/);
  assert.equal(result.mandatoryLocks.length, 1);
  assert.equal(result.mutableParts.length, 1);
});

test("builds the editable keep instruction from detected locks when Gemini omits the summary", () => {
  const result = normalizeTemplateSeriesRecommendation({
    mandatoryLocks: ["Khóa nghĩa"],
    visualDnaToKeep: ["DNA layout mạnh"],
    mutableParts: ["Chủ thể"],
  });
  assert.equal(result.keepInstruction, "Khóa nghĩa; DNA layout mạnh");
});

test("accepts a consistent AI-detected linked number and year relation", () => {
  const result = normalizeTemplateSeriesRecommendation({
    suggestedAxis: "LINKED_NUMBER_YEAR",
    primarySourceValue: "10",
    secondarySourceValue: "2016",
    secondaryLabel: "EST.",
    relationType: "SUM_CONSTANT",
    relationConstant: 2026,
    relationRationale: "Tuổi và năm sinh cộng thành năm tham chiếu.",
    keepInstruction: "chữ hello, nhãn EST., bố cục dọc và palette hồng",
  });
  assert.equal(result.suggestedAxis, "LINKED_NUMBER_YEAR");
  assert.equal(result.primarySourceValue, "10");
  assert.equal(result.secondarySourceValue, "2016");
  assert.equal(result.relationConstant, 2026);
});

test("does not enable linked mode for an internally inconsistent AI relation", () => {
  const result = normalizeTemplateSeriesRecommendation({
    suggestedAxis: "LINKED_NUMBER_YEAR",
    primarySourceValue: "10",
    secondarySourceValue: "2016",
    relationType: "SUM_CONSTANT",
    relationConstant: 2025,
  });
  assert.equal(result.suggestedAxis, "NUMBER_ARTWORK");
  assert.equal(result.relationType, "NONE");
});
