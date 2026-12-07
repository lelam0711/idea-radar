const DEFAULT_MAX_SERIES_ITEMS = 100;
const AXES = new Set(["NUMBER_ARTWORK", "LINKED_NUMBER_YEAR", "ORDINAL_BIRTHDAY", "DISPLAY_TEXT", "SUBJECT", "TEXT_AND_SUBJECT"]);

export function parseNumberSeries(value, { min = 0, max = 9999, maxItems = DEFAULT_MAX_SERIES_ITEMS } = {}) {
  const numbers = [];
  const add = (number) => {
    if (!Number.isInteger(number) || number < min || number > max) return;
    if (!numbers.includes(number)) numbers.push(number);
  };
  for (const token of String(value ?? "").split(/[,;\s]+/).map((item) => item.trim()).filter(Boolean)) {
    const range = token.match(/^(\d{1,4})\s*[-–]\s*(\d{1,4})$/);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      const step = start <= end ? 1 : -1;
      for (let number = start; step > 0 ? number <= end : number >= end; number += step) add(number);
    } else if (/^\d{1,4}$/.test(token)) add(Number(token));
    if (numbers.length > maxItems) throw new Error(`Mỗi series tối đa ${maxItems} giá trị.`);
  }
  if (!numbers.length) throw new Error("Hãy nhập ít nhất một giá trị đích, ví dụ 3-10.");
  return numbers;
}

export function parseSeriesValues(value, axis = "DISPLAY_TEXT", { maxItems = DEFAULT_MAX_SERIES_ITEMS } = {}) {
  if (["NUMBER_ARTWORK", "LINKED_NUMBER_YEAR"].includes(axis)) return parseNumberSeries(value, { maxItems }).map(String);
  if (axis === "ORDINAL_BIRTHDAY") return parseOrdinalBirthdaySeries(value, { maxItems });
  const values = [];
  const seen = new Set();
  for (const token of String(value ?? "").split(/[\n,;]+/).map((item) => item.trim().replace(/^["“”']+|["“”']+$/g, "")).filter(Boolean)) {
    const key = token.toLocaleLowerCase("vi-VN");
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(token.slice(0, 100));
    if (values.length > maxItems) throw new Error(`Mỗi series tối đa ${maxItems} giá trị.`);
  }
  if (!values.length) throw new Error("Hãy nhập ít nhất một giá trị đích, mỗi giá trị một dòng hoặc ngăn bằng dấu phẩy.");
  return values;
}

export function englishOrdinal(value) {
  const number = Number.parseInt(String(value ?? "").match(/\d{1,4}/)?.[0] ?? "", 10);
  if (!Number.isInteger(number) || number < 0 || number > 9999) throw new Error("Số thứ tự phải từ 0 đến 9999.");
  const lastTwo = number % 100;
  const suffix = lastTwo >= 11 && lastTwo <= 13 ? "th"
    : number % 10 === 1 ? "st"
      : number % 10 === 2 ? "nd"
        : number % 10 === 3 ? "rd" : "th";
  return `${number}${suffix}`;
}

export function parseOrdinalBirthdaySeries(value, { maxItems = DEFAULT_MAX_SERIES_ITEMS } = {}) {
  const normalized = String(value ?? "")
    .replace(/(\d{1,4})(?:st|nd|rd|th)\b/giu, "$1")
    .replace(/\bbirthdays?\b/giu, " ");
  return parseNumberSeries(normalized, { maxItems }).map((number) => `${englishOrdinal(number)} Birthday`);
}

export function resolveTemplateSeriesAxis(axis, sourceValue) {
  return axis === "NUMBER_ARTWORK" && looksLikeOrdinalBirthday(sourceValue) ? "ORDINAL_BIRTHDAY" : axis;
}

export function buildNumberSeriesInstruction(sourceNumber, targetNumber) {
  return buildTemplateSeriesInstruction({
    axis: "NUMBER_ARTWORK",
    sourceValue: String(sourceNumber),
    targetValue: String(targetNumber),
    keepParts: "hệ họa tiết cấu thành gồm bóng đá, bóng rổ, bóng chày, bóng bầu dục, bóng tennis, các ngôi sao nhỏ, bảng màu cam, trắng, xanh vàng, outline kem và shadow nâu",
  });
}

export function buildTemplateSeriesInstruction({ axis, sourceValue, targetValue, keepParts, promptTemplate, linkedSeries = null }) {
  if (!AXES.has(axis)) throw new Error("Loại series không được hỗ trợ.");
  const source = clean(sourceValue);
  const target = clean(targetValue);
  const keep = cleanKeep(keepParts) || "bố cục, phong cách, palette và các yếu tố phụ không thuộc trục thay đổi";
  if (!source || !target) throw new Error("Giá trị gốc và giá trị đích không được để trống.");
  if (clean(promptTemplate)) {
    return clean(promptTemplate)
      .replaceAll("{source}", source)
      .replaceAll("{target}", target)
      .replaceAll("{keep}", keep)
      .replaceAll("{axis}", axis)
      .replaceAll("{secondarySource}", clean(linkedSeries?.secondarySourceValue))
      .replaceAll("{secondaryTarget}", clean(linkedSeries?.secondaryTargetValue))
      .replaceAll("{relationConstant}", clean(linkedSeries?.relationConstant))
      .slice(0, 3000);
  }
  if (axis === "LINKED_NUMBER_YEAR") {
    const secondarySource = clean(linkedSeries?.secondarySourceValue);
    const secondaryTarget = clean(linkedSeries?.secondaryTargetValue);
    const secondaryLabel = clean(linkedSeries?.secondaryLabel) || "EST.";
    if (!secondarySource || !secondaryTarget) throw new Error("Series liên kết đang thiếu giá trị năm gốc hoặc năm đích.");
    return `Thay đồng thời số chính “${source}” thành “${target}” và năm “${secondarySource}” trong cụm “${secondaryLabel} ${secondarySource}” thành “${secondaryTarget}”. Dựng lại lettering của hai giá trị để độ rộng và khoảng cách phù hợp tự nhiên. Giữ ${keep}.`;
  }
  if (axis === "NUMBER_ARTWORK") {
    return `Thay hình khối chữ số ${source} trung tâm thành chữ số ${target}. Dựng lại toàn bộ đường viền và khoảng âm để số ${target} đọc rõ ở kích thước thumbnail. Giữ ${keep}. Phân bổ lại các họa tiết cấu thành theo đường cong riêng của số ${target}; không kéo méo hay giữ nguyên tọa độ từ số ${source}. Không thêm chữ, tuổi hoặc mockup mới; giữ bố cục cân đối và artwork sạch để in POD.`;
  }
  if (axis === "ORDINAL_BIRTHDAY") {
    const sourceOrdinal = ordinalToken(source);
    const targetOrdinal = ordinalToken(target);
    return `Chỉ thay số thứ tự “${sourceOrdinal}” ở trung tâm thành “${targetOrdinal}”. Dựng lại lettering của “${targetOrdinal}” để độ rộng và khoảng cách phù hợp tự nhiên. Giữ ${keep}.`;
  }
  if (axis === "DISPLAY_TEXT") {
    return `Thay chính xác nội dung chữ “${source}” thành “${target}”. Vẽ lại lettering để độ rộng, nhịp chữ và khoảng cách phù hợp tự nhiên với “${target}”, không co kéo chữ cũ. Giữ ${keep}. Không thay đổi chủ thể hoặc thông điệp ngoài phép thay text này; không thêm dòng chữ mới hay mockup. Bảo đảm “${target}” xuất hiện đúng một lần, viết đúng chính tả và đọc rõ ở thumbnail.`;
  }
  if (axis === "SUBJECT") {
    return `Thay chủ thể chính “${source}” bằng “${target}”. Vẽ lại artwork với silhouette, tỷ lệ, đặc điểm nhận dạng và chi tiết đặc trưng rõ ràng của “${target}”; không chỉ đổi nhãn hoặc chỉnh màu chủ thể cũ. Giữ ${keep}. Giữ nguyên phần chữ nếu có, không thêm quote hoặc mockup mới. Cân chỉnh lại khoảng trống quanh chủ thể để tổng thể hài hòa và dễ đọc ở thumbnail.`;
  }
  return `Chuyển phiên bản “${source}” thành “${target}” ở cả lettering và chủ thể liên quan. Viết chính xác “${target}” đúng một lần, đồng thời vẽ lại artwork với đặc điểm nhận dạng phù hợp “${target}”; không chỉ đổi chữ trên hình cũ. Giữ ${keep}. Điều chỉnh lại độ rộng chữ, silhouette và khoảng trống để thành một bố cục thống nhất; không thêm nội dung hoặc mockup ngoài yêu cầu.`;
}

export function buildTemplateSeriesRows({ productUrl, imageUrl, axis = "NUMBER_ARTWORK", sourceValue, targetValues, keepParts, promptTemplate, linkedSeries = null, title = "Template series", maxItems = DEFAULT_MAX_SERIES_ITEMS }) {
  axis = resolveTemplateSeriesAxis(axis, sourceValue);
  if (!AXES.has(axis)) throw new Error("Loại series không được hỗ trợ.");
  const productId = String(productUrl ?? "").match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?]|$)/i)?.[1]?.toUpperCase() ?? null;
  const source = axis === "ORDINAL_BIRTHDAY" ? normalizeOrdinalBirthday(sourceValue) : clean(sourceValue);
  const keep = clean(keepParts);
  const targets = Array.isArray(targetValues)
    ? axis === "ORDINAL_BIRTHDAY" ? targetValues.map(normalizeOrdinalBirthday) : targetValues.map(String)
    : parseSeriesValues(targetValues, axis, { maxItems });
  if (targets.length > maxItems) throw new Error(`Mỗi series tối đa ${maxItems} giá trị.`);
  const distinctTargets = targets.map(clean).filter((target) => target && target.toLocaleLowerCase("vi-VN") !== source.toLocaleLowerCase("vi-VN"));
  if (!source) throw new Error("Giá trị gốc không được để trống.");
  if (!keep) throw new Error("Hãy dùng AI nhận diện hoặc tự nhập Yếu tố bắt buộc giữ trước khi tạo series.");
  if (!distinctTargets.length) throw new Error("Series phải có ít nhất một giá trị khác giá trị gốc.");
  const normalizedLinkedSeries = axis === "LINKED_NUMBER_YEAR" ? normalizeLinkedNumberYear({ sourceValue: source, ...linkedSeries }) : null;
  const routeType = { NUMBER_ARTWORK: "NUMBER_SERIES", LINKED_NUMBER_YEAR: "LINKED_NUMBER_YEAR_SERIES", ORDINAL_BIRTHDAY: "ORDINAL_BIRTHDAY_SERIES", DISPLAY_TEXT: "TEXT_SERIES", SUBJECT: "SUBJECT_SERIES", TEXT_AND_SUBJECT: "TEXT_SUBJECT_SERIES" }[axis];
  const sourceKey = productId ?? `image-${shortHash(imageUrl)}`;
  const keepLocks = [keep];
  return distinctTargets.map((targetValue) => {
    const linkedTarget = normalizedLinkedSeries ? deriveLinkedNumberYearTarget(normalizedLinkedSeries, targetValue) : null;
    const displayTarget = linkedTarget ? `${targetValue} · ${normalizedLinkedSeries.secondaryLabel} ${linkedTarget}` : targetValue;
    return ({
    rowId: `template-series:${sourceKey}:${routeType.toLowerCase()}:${stableId(targetValue)}`,
    candidateId: `template-series:${sourceKey}`,
    directionId: `${routeType.toLowerCase()}-${stableId(source)}-to-${stableId(targetValue)}`,
    routeType,
    title: `${title} · ${displayTarget}`,
    imageUrl,
    originalImageUrl: imageUrl,
    productUrl,
    productId,
    name: `Series · ${displayTarget}`,
    changeInstruction: buildTemplateSeriesInstruction({
      axis, sourceValue: source, targetValue, keepParts: keep, promptTemplate,
      linkedSeries: normalizedLinkedSeries ? { ...normalizedLinkedSeries, secondaryTargetValue: linkedTarget } : null,
    }),
    batchKey: `template-series-${sourceKey}-${routeType}`.toLowerCase(),
    expectedQuote: ["SUBJECT", "LINKED_NUMBER_YEAR"].includes(axis) ? null : targetValue,
    expectedSeriesTexts: normalizedLinkedSeries ? [targetValue, `${normalizedLinkedSeries.secondaryLabel} ${linkedTarget}`] : null,
    forbiddenSeriesTexts: normalizedLinkedSeries ? [source, `${normalizedLinkedSeries.secondaryLabel} ${normalizedLinkedSeries.secondarySourceValue}`] : null,
    semanticCore: axis === "SUBJECT"
      ? `Chủ thể chính phải là ${targetValue}, thay cho ${source}.`
      : axis === "LINKED_NUMBER_YEAR" ? `Số chính ${targetValue} và ${normalizedLinkedSeries.secondaryLabel} ${linkedTarget} phải cùng xuất hiện và đúng quan hệ ${normalizedLinkedSeries.relationConstant} − ${targetValue} = ${linkedTarget}.`
        : axis === "NUMBER_ARTWORK" ? `Chữ số ${targetValue} là hình khối trung tâm của thiết kế.`
        : axis === "ORDINAL_BIRTHDAY" ? `Thiết kế phải truyền đạt chính xác mốc sinh nhật “${targetValue}”, gồm đúng số và hậu tố thứ tự.`
        : `Phiên bản series phải truyền đạt chính xác “${targetValue}”.`,
    semanticLocks: [
      axis === "SUBJECT" ? `Chủ thể phải nhận diện rõ là ${targetValue}; không còn chủ thể ${source}`
        : axis === "LINKED_NUMBER_YEAR" ? `Hiển thị đúng cả “${targetValue}” và “${normalizedLinkedSeries.secondaryLabel} ${linkedTarget}”; không còn cặp “${source}” / “${normalizedLinkedSeries.secondaryLabel} ${normalizedLinkedSeries.secondarySourceValue}”`
          : `Hiển thị đúng “${targetValue}”; không còn “${source}”`,
      ...keepLocks,
      "Không thêm nội dung hoặc mockup ngoài yêu cầu",
    ],
    seriesAxis: axis,
    seriesSourceValue: source,
    seriesTargetValue: targetValue,
    linkedSeries: normalizedLinkedSeries ? {
      ...normalizedLinkedSeries,
      primaryTargetValue: targetValue,
      secondaryTargetValue: linkedTarget,
    } : null,
  });
  });
}

export function buildLinkedNumberYearPairs({ sourceValue, targetValues, secondarySourceValue, relationConstant, secondaryLabel = "EST.", maxItems = DEFAULT_MAX_SERIES_ITEMS }) {
  const linked = normalizeLinkedNumberYear({ sourceValue, secondarySourceValue, relationConstant, secondaryLabel });
  return parseSeriesValues(targetValues, "LINKED_NUMBER_YEAR", { maxItems })
    .filter((target) => clean(target) !== clean(sourceValue))
    .map((primaryTargetValue) => ({
      primaryTargetValue,
      secondaryTargetValue: deriveLinkedNumberYearTarget(linked, primaryTargetValue),
    }));
}

function normalizeLinkedNumberYear({ sourceValue, secondarySourceValue, relationConstant, secondaryLabel = "EST." } = {}) {
  const primary = strictInteger(sourceValue, "Giá trị số chính gốc");
  const secondary = strictInteger(secondarySourceValue, "Năm/giá trị phụ gốc");
  const inferredConstant = primary + secondary;
  const constant = clean(relationConstant) ? strictInteger(relationConstant, "Mốc liên kết") : inferredConstant;
  if (constant !== inferredConstant) {
    throw new Error(`Mốc liên kết phải bằng ${primary} + ${secondary} = ${inferredConstant} để khớp ảnh nguồn.`);
  }
  return {
    relationType: "SUM_CONSTANT",
    relationConstant: constant,
    secondarySourceValue: String(secondary),
    secondaryLabel: clean(secondaryLabel) || "EST.",
  };
}

function deriveLinkedNumberYearTarget(linked, targetValue) {
  const target = strictInteger(targetValue, "Giá trị đích");
  const derived = Number(linked.relationConstant) - target;
  if (!Number.isInteger(derived) || derived < 0 || derived > 9999) throw new Error(`Không thể suy ra giá trị phụ hợp lệ cho ${targetValue}.`);
  return String(derived);
}

function strictInteger(value, label) {
  const text = clean(value);
  if (!/^\d{1,4}$/.test(text)) throw new Error(`${label} phải là số nguyên từ 0 đến 9999.`);
  return Number(text);
}

export function buildNumberSeriesRows({ productUrl, imageUrl, sourceNumber, targetNumbers, title = "Number sports series" }) {
  return buildTemplateSeriesRows({
    productUrl,
    imageUrl,
    axis: "NUMBER_ARTWORK",
    sourceValue: String(sourceNumber),
    targetValues: Array.isArray(targetNumbers) ? targetNumbers.map(String) : parseSeriesValues(targetNumbers, "NUMBER_ARTWORK"),
    keepParts: "hệ họa tiết cấu thành gồm bóng đá, bóng rổ, bóng chày, bóng bầu dục, bóng tennis, các ngôi sao nhỏ, bảng màu cam, trắng, xanh vàng, outline kem và shadow nâu",
    title,
  });
}

function stableId(value) {
  return clean(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60)
    || [...clean(value)].map((character) => character.codePointAt(0).toString(36)).join("-").slice(0, 60);
}

function shortHash(value) {
  let hash = 2166136261;
  for (const character of String(value ?? "")) hash = Math.imul(hash ^ character.codePointAt(0), 16777619);
  return (hash >>> 0).toString(36);
}

function looksLikeOrdinalBirthday(value) {
  const text = clean(value);
  return /\bbirthdays?\b/i.test(text) || /\b\d{1,4}(?:st|nd|rd|th)\b/i.test(text);
}

function normalizeOrdinalBirthday(value) {
  const text = clean(value);
  const number = text.match(/\d{1,4}/)?.[0];
  if (!number) throw new Error("Giá trị sinh nhật phải có số tuổi, ví dụ 1st Birthday.");
  return `${englishOrdinal(number)} Birthday`;
}

function ordinalToken(value) {
  const match = clean(value).match(/\b\d{1,4}(?:st|nd|rd|th)\b/i);
  if (!match) throw new Error("Không tìm thấy số thứ tự hợp lệ trong giá trị sinh nhật.");
  return match[0];
}

function cleanKeep(value) {
  return clean(value).replace(/[.;:,\s]+$/u, "");
}

function clean(value) { return String(value ?? "").trim().replace(/\s+/g, " "); }
