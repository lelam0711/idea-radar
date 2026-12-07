const BASE = "http://127.0.0.1:8787";

const active = await getJson("/v1/runs/active");
if (!active?.runId) throw new Error("Không có phiên đang hoạt động");

const candidates = (active.data?.result?.candidates ?? [])
  .filter((candidate) => ["PRIORITY", "SHORTLIST"].includes(candidate?.redesignability?.decision));
const promptLab = active.data?.promptLab ?? {};
const overrides = promptLab.subjectBridgeOverrides ?? {};
const subjectBank = await postJson("/v2/subject-bridges/plan", {
  candidates,
  optionSettings: overrides.optionSettings ?? {},
  customOptions: overrides.customOptions ?? {},
  learn: false,
});
const subjectByCandidate = new Map(
  (subjectBank.assignments ?? []).map((assignment) => [assignment.candidateId, assignment]),
);
const recipeByCandidate = new Map(
  (promptLab.visualPatternBank?.allocations ?? []).map((assignment) => [assignment.candidateId, assignment]),
);
const enriched = candidates.map((candidate) => ({
  ...candidate,
  ...(subjectByCandidate.has(candidate.candidateId)
    ? { subjectBridgeAssignment: subjectByCandidate.get(candidate.candidateId) }
    : {}),
  ...(recipeByCandidate.has(candidate.candidateId)
    ? { visualRecipeAssignment: recipeByCandidate.get(candidate.candidateId) }
    : {}),
}));

const result = await postJson("/v1/vision/directions/recompile", {
  candidates: enriched,
  plans: promptLab.plans ?? [],
});

active.data.promptLab = { ...promptLab, subjectBridgeBank: subjectBank, plans: result.plans };
await postJson("/v1/runs", { runId: active.runId, name: active.name, data: active.data });

console.log(JSON.stringify({
  runId: active.runId,
  name: active.name,
  candidates: candidates.length,
  recovered: result.recovered,
  recompiled: result.recompiled,
  summary: result.summary,
}, null, 2));

async function getJson(path) {
  const response = await fetch(`${BASE}${path}`);
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || `GET ${path} thất bại`);
  return value;
}

async function postJson(path, body) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || `POST ${path} thất bại`);
  return value;
}
