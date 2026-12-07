import { originalAmazonImageUrl } from "../media/amazon-image.js";
import { GeminiProviderError } from "./gemini-provider-error.js";

const strings = { type: "array", items: { type: "string" }, maxItems: 10 };
const TEMPLATE_SERIES_KEEP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    semanticCore: { type: ["string", "null"] },
    mandatoryLocks: strings,
    visualDnaToKeep: strings,
    mutableParts: strings,
    keepInstruction: { type: "string" },
    rationale: { type: "string" },
    suggestedAxis: { type: "string", enum: ["NUMBER_ARTWORK", "LINKED_NUMBER_YEAR", "ORDINAL_BIRTHDAY", "DISPLAY_TEXT", "SUBJECT", "TEXT_AND_SUBJECT"] },
    primarySourceValue: { type: ["string", "null"] },
    secondarySourceValue: { type: ["string", "null"] },
    secondaryLabel: { type: ["string", "null"] },
    relationType: { type: "string", enum: ["NONE", "SUM_CONSTANT"] },
    relationConstant: { type: ["integer", "null"] },
    relationRationale: { type: "string" },
  },
  required: ["semanticCore", "mandatoryLocks", "visualDnaToKeep", "mutableParts", "keepInstruction", "rationale", "suggestedAxis", "primarySourceValue", "secondarySourceValue", "secondaryLabel", "relationType", "relationConstant", "relationRationale"],
};

export class GeminiTemplateSeriesProvider {
  constructor({ apiKey, model = "gemini-2.5-flash-lite", fetchImpl = fetch } = {}) {
    if (!apiKey) throw new Error("Gemini API key is not configured");
    this.apiKey = apiKey;
    this.model = model;
    this.fetch = fetchImpl;
  }

  async analyze({ imageUrl, axis, sourceValue }) {
    const image = await downloadImage(this.fetch, imageUrl);
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    let response;
    try {
      response = await this.fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [
            { text: templateSeriesKeepPrompt({ axis, sourceValue }) },
            { inlineData: { mimeType: image.mimeType, data: image.base64 } },
          ] }],
          generationConfig: {
            responseMimeType: "application/json",
            responseJsonSchema: TEMPLATE_SERIES_KEEP_SCHEMA,
            temperature: 0.1,
            maxOutputTokens: 2048,
          },
        }),
      });
    } catch (error) {
      throw new GeminiProviderError(`Gemini network error: ${error.message}`, { category: "transient" });
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new GeminiProviderError(`Gemini ${response.status}: ${payload.error?.message ?? "request failed"}`, {
        category: response.status === 429 ? "quota" : [401, 403].includes(response.status) ? "auth" : response.status >= 500 ? "transient" : "fatal",
        status: response.status,
      });
    }
    const text = payload.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("").trim();
    if (!text) throw new GeminiProviderError("Gemini không trả về phân tích yếu tố giữ", { category: "candidate" });
    try {
      return normalizeTemplateSeriesRecommendation(JSON.parse(text));
    } catch {
      throw new GeminiProviderError("Gemini trả về JSON phân tích không hợp lệ", { category: "candidate" });
    }
  }
}

export function normalizeTemplateSeriesRecommendation(value = {}) {
  const mandatoryLocks = cleanList(value.mandatoryLocks);
  const visualDnaToKeep = cleanList(value.visualDnaToKeep);
  const mutableParts = cleanList(value.mutableParts);
  const parts = [...mandatoryLocks, ...visualDnaToKeep].filter((item, index, values) => values.indexOf(item) === index).slice(0, 8);
  const supplied = clean(value.keepInstruction, 1400)
    .replace(/^(?:giữ|bắt buộc giữ)\s*[:：-]?\s*/iu, "");
  const relation = normalizeDetectedRelation(value);
  return {
    semanticCore: clean(value.semanticCore, 500) || null,
    mandatoryLocks,
    visualDnaToKeep,
    mutableParts,
    keepInstruction: supplied || parts.join("; "),
    rationale: clean(value.rationale, 800),
    suggestedAxis: relation ? "LINKED_NUMBER_YEAR" : supportedAxis(value.suggestedAxis),
    primarySourceValue: relation?.primarySourceValue ?? nullableClean(value.primarySourceValue, 100),
    secondarySourceValue: relation?.secondarySourceValue ?? null,
    secondaryLabel: relation?.secondaryLabel ?? null,
    relationType: relation ? "SUM_CONSTANT" : "NONE",
    relationConstant: relation?.relationConstant ?? null,
    relationRationale: clean(value.relationRationale, 500),
  };
}

function templateSeriesKeepPrompt({ axis, sourceValue }) {
  return `Bạn là art director POD. Hãy đọc chính xác ảnh nguồn và xác định các yếu tố cần giữ khi tạo một Template Series.

Trục người dùng đang chọn: ${String(axis ?? "không rõ")}
Giá trị gốc người dùng đang nhập: ${String(sourceValue ?? "không rõ")}

Không suy luận máy móc chỉ từ tên trục. Phân tích quote, ý nghĩa/punchline, quan hệ giữa chữ và hình, chủ thể, layout, style, palette, typography và họa tiết phụ trong ảnh cụ thể.

Quy tắc:
1. mandatoryLocks chỉ chứa điều kiện nếu mất đi sẽ làm sai nghĩa hoặc phá logic thiết kế.
2. visualDnaToKeep chỉ chọn 1–4 đặc điểm thị giác mạnh và hữu ích cho tính nhất quán series; không yêu cầu giữ toàn bộ tọa độ, silhouette hay từng chi tiết pixel.
3. mutableParts nêu rõ phần được phép dựng lại để thích ứng với giá trị đích.
4. Không khóa chính giá trị gốc “${String(sourceValue ?? "")}" vì nó là phần sẽ thay.
5. keepInstruction là một đoạn tiếng Việt ngắn, cụ thể, dùng trực tiếp sau cụm “Giữ”; không mở đầu bằng chữ “Giữ”, không dùng lựa chọn A/B và không ra lệnh clone.
6. Nếu một style/layout không thiết yếu cho ý nghĩa, không ghi nó là bắt buộc; chỉ đưa vào visualDnaToKeep khi thực sự là điểm mạnh của mẫu.
7. Nếu đây là series sinh nhật theo số thứ tự, nhận diện cả cụm tuổi và hậu tố là một đơn vị nghĩa. Hậu tố phải theo chuẩn tiếng Anh: 1st, 2nd, 3rd, 4th; riêng 11th, 12th, 13th. Không đề xuất dạng sai như 2th hoặc 3th.
8. Kiểm tra xem ảnh có HAI vùng chữ/số cùng thay đổi theo một quan hệ hay không. Ví dụ số tuổi lớn “10” đi cùng “EST. 2016”: đây là LINKED_NUMBER_YEAR, primarySourceValue=10, secondarySourceValue=2016, secondaryLabel="EST.", relationType=SUM_CONSTANT và relationConstant=2026 vì 10 + 2016 = 2026.
9. Chỉ chọn LINKED_NUMBER_YEAR khi nhìn thấy rõ cả hai giá trị và tổng của chúng tạo một mốc cố định hợp lý. Nếu giá trị người dùng nhập khác ảnh, ưu tiên giá trị thật đọc được từ ảnh. Không đoán năm hoặc quan hệ nếu ảnh không đủ rõ; khi đó relationType=NONE và các trường quan hệ là null.
10. Với LINKED_NUMBER_YEAR, mutableParts phải nêu cả hai vùng số được thay; keepInstruction chỉ giữ chữ/nhãn cố định (như “hello”, “EST.”), layout, style, palette và họa tiết—không được khóa hai số nguồn.

Trả đúng JSON schema bằng tiếng Việt.`;
}

async function downloadImage(fetchImpl, url) {
  const variants = [originalAmazonImageUrl(url), String(url ?? "")].filter((item, index, values) => item && values.indexOf(item) === index);
  let lastError = "Không tải được ảnh nguồn";
  for (const candidate of variants) {
    try {
      const response = await fetchImpl(candidate, { headers: { "user-agent": "Mozilla/5.0", accept: "image/*" } });
      if (!response.ok) { lastError = `Image download ${response.status}`; continue; }
      const mimeType = (response.headers.get("content-type") ?? "image/jpeg").split(";")[0];
      if (!mimeType.startsWith("image/")) { lastError = "URL nguồn không trả về ảnh"; continue; }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!bytes.length || bytes.length > 10_000_000) { lastError = "Ảnh trống hoặc lớn hơn 10 MB"; continue; }
      return { mimeType, base64: bytes.toString("base64") };
    } catch (error) { lastError = error.message; }
  }
  throw new Error(lastError);
}

function cleanList(values) {
  return Array.isArray(values) ? values.map((item) => clean(item, 350)).filter(Boolean).slice(0, 10) : [];
}

function normalizeDetectedRelation(value) {
  if (value?.relationType !== "SUM_CONSTANT" && value?.suggestedAxis !== "LINKED_NUMBER_YEAR") return null;
  const primaryText = nullableClean(value.primarySourceValue, 20);
  const secondaryText = nullableClean(value.secondarySourceValue, 20);
  if (!/^\d{1,4}$/.test(primaryText ?? "") || !/^\d{4}$/.test(secondaryText ?? "")) return null;
  const primary = Number(primaryText);
  const secondary = Number(secondaryText);
  const constant = Number(value.relationConstant);
  if (!Number.isInteger(constant) || constant !== primary + secondary) return null;
  return {
    primarySourceValue: String(primary),
    secondarySourceValue: String(secondary),
    secondaryLabel: nullableClean(value.secondaryLabel, 30) || "EST.",
    relationConstant: constant,
  };
}

function supportedAxis(value) {
  return ["NUMBER_ARTWORK", "ORDINAL_BIRTHDAY", "DISPLAY_TEXT", "SUBJECT", "TEXT_AND_SUBJECT"].includes(value) ? value : "NUMBER_ARTWORK";
}

function nullableClean(value, maxLength) {
  const result = clean(value, maxLength);
  return result || null;
}

function clean(value, maxLength) {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, maxLength);
}
