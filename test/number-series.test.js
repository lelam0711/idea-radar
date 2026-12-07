import test from "node:test";
import assert from "node:assert/strict";
import { buildLinkedNumberYearPairs, buildNumberSeriesRows, buildTemplateSeriesRows, englishOrdinal, parseNumberSeries, parseSeriesValues } from "../public/number-series.js";

test("parses compact and explicit number series without duplicates", () => {
  assert.deepEqual(parseNumberSeries("3, 4, 5-10, 4"), [3, 4, 5, 6, 7, 8, 9, 10]);
});

test("accepts up to one hundred series values and rejects the next one", () => {
  const values = Array.from({ length: 100 }, (_, index) => `Giá trị ${index + 1}`).join("\n");
  assert.equal(parseSeriesValues(values, "DISPLAY_TEXT").length, 100);
  assert.throws(
    () => parseSeriesValues(`${values}\nGiá trị 101`, "DISPLAY_TEXT"),
    /tối đa 100 giá trị/,
  );
});

test("uses a configurable persisted limit instead of a fixed one hundred values", () => {
  const values = Array.from({ length: 125 }, (_, index) => `Tên ${index + 1}`).join("\n");
  assert.equal(parseSeriesValues(values, "DISPLAY_TEXT", { maxItems: 125 }).length, 125);
  assert.throws(() => parseSeriesValues(values, "DISPLAY_TEXT", { maxItems: 124 }), /tối đa 124 giá trị/);
});

test("supports configurable long numeric series including four-digit years", () => {
  assert.equal(parseNumberSeries("2000-2124", { maxItems: 125 }).length, 125);
  assert.throws(() => parseNumberSeries("2000-2124", { maxItems: 100 }), /tối đa 100 giá trị/);
});

test("formats English birthday ordinals deterministically including teen exceptions", () => {
  assert.deepEqual(
    [1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 111].map(englishOrdinal),
    ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "111th"],
  );
  assert.deepEqual(
    parseSeriesValues("1-4, 11th birthday, 12th, 13th", "ORDINAL_BIRTHDAY"),
    ["1st Birthday", "2nd Birthday", "3rd Birthday", "4th Birthday", "11th Birthday", "12th Birthday", "13th Birthday"],
  );
});

test("auto-detects an ordinal birthday source and locks the complete target phrase", () => {
  const rows = buildTemplateSeriesRows({
    imageUrl: "https://example.com/birthday.png",
    axis: "NUMBER_ARTWORK",
    sourceValue: "1st birthday",
    targetValues: "2-3",
    keepParts: "chủ thể, bố cục vòng cung và palette pastel",
  });
  assert.deepEqual(rows.map((row) => row.seriesTargetValue), ["2nd Birthday", "3rd Birthday"]);
  assert.ok(rows.every((row) => row.seriesAxis === "ORDINAL_BIRTHDAY"));
  assert.equal(rows[0].expectedQuote, "2nd Birthday");
  assert.match(rows[0].changeInstruction, /Chỉ thay số thứ tự “1st”.*thành “2nd”/);
  assert.doesNotMatch(rows[0].changeInstruction, /giữ nguyên chữ “Birthday”/);
  assert.doesNotMatch(rows[0].changeInstruction, /Không đổi thông điệp|không thêm mockup/);
  assert.doesNotMatch(rows[0].changeInstruction, /2th|3th/);
  assert.ok(rows[0].semanticLocks.some((lock) => /2nd Birthday/.test(lock)));
});

test("builds deterministic Bodong queue rows with target-specific QA locks", () => {
  const rows = buildNumberSeriesRows({
    productUrl: "https://www.amazon.com/dp/B0GV764Y72",
    imageUrl: "https://m.media-amazon.com/images/I/source.png",
    sourceNumber: 2,
    targetNumbers: "2-4",
    title: "Born 2 Ball",
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].productId, "B0GV764Y72");
  assert.equal(rows[0].routeType, "NUMBER_SERIES");
  assert.equal(rows[0].expectedQuote, "3");
  assert.match(rows[0].changeInstruction, /chữ số 3/);
  assert.match(rows[0].changeInstruction, /không kéo méo/);
  assert.ok(rows[0].semanticLocks.some((lock) => /không còn.*2/.test(lock)));
});

test("builds a reusable family nickname text series", () => {
  assert.deepEqual(parseSeriesValues("Mama\nDad, Grandma; Grandpa", "DISPLAY_TEXT"), ["Mama", "Dad", "Grandma", "Grandpa"]);
  const rows = buildTemplateSeriesRows({
    productUrl: "https://www.amazon.com/dp/B0GV764Y72",
    imageUrl: "https://m.media-amazon.com/images/I/source.png",
    axis: "DISPLAY_TEXT",
    sourceValue: "Mama",
    targetValues: "Dad, Grandma, Grandpa",
    keepParts: "quote phụ, layout huy hiệu và palette vintage",
  });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].routeType, "TEXT_SERIES");
  assert.equal(rows[0].expectedQuote, "Dad");
  assert.match(rows[0].changeInstruction, /“Mama” thành “Dad”/);
  assert.match(rows[0].changeInstruction, /đúng một lần/);
});

test("builds subject-series rows without treating the subject label as visible text", () => {
  const [row] = buildTemplateSeriesRows({
    productUrl: "https://www.amazon.com/dp/B0GV764Y72",
    imageUrl: "https://m.media-amazon.com/images/I/source.png",
    axis: "SUBJECT",
    sourceValue: "Chihuahua",
    targetValues: "Pug",
    keepParts: "quote và bố cục",
  });
  assert.equal(row.routeType, "SUBJECT_SERIES");
  assert.equal(row.expectedQuote, null);
  assert.match(row.semanticCore, /Pug/);
  assert.match(row.changeInstruction, /silhouette/);
});

test("builds a linked age and established-year series deterministically", () => {
  assert.deepEqual(buildLinkedNumberYearPairs({
    sourceValue: "10",
    secondarySourceValue: "2016",
    relationConstant: "2026",
    targetValues: "3-5",
  }), [
    { primaryTargetValue: "3", secondaryTargetValue: "2023" },
    { primaryTargetValue: "4", secondaryTargetValue: "2022" },
    { primaryTargetValue: "5", secondaryTargetValue: "2021" },
  ]);
  const [row] = buildTemplateSeriesRows({
    imageUrl: "https://example.com/hello-10.png",
    axis: "LINKED_NUMBER_YEAR",
    sourceValue: "10",
    targetValues: "3",
    linkedSeries: { secondarySourceValue: "2016", secondaryLabel: "EST.", relationConstant: "2026" },
    keepParts: "chữ hello, nhãn EST., bố cục dọc, palette hồng và họa tiết dâu tây",
  });
  assert.equal(row.routeType, "LINKED_NUMBER_YEAR_SERIES");
  assert.equal(row.expectedQuote, null);
  assert.deepEqual(row.expectedSeriesTexts, ["3", "EST. 2023"]);
  assert.deepEqual(row.forbiddenSeriesTexts, ["10", "EST. 2016"]);
  assert.match(row.changeInstruction, /đồng thời.*“10”.*“3”.*“2016”.*“2023”/);
  assert.equal(row.linkedSeries.secondaryTargetValue, "2023");
});

test("rejects an inconsistent linked-series relation before queue creation", () => {
  assert.throws(() => buildLinkedNumberYearPairs({
    sourceValue: "10",
    secondarySourceValue: "2016",
    relationConstant: "2025",
    targetValues: "3",
  }), /phải bằng 10 \+ 2016 = 2026/);
});
