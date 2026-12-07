import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Companion keeps a heartbeat while Bodong renders and recognizes the current processing label", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /HEARTBEAT_INTERVAL_MS\s*=\s*15\s*\*\s*1000/);
  assert.match(source, /setInterval\(\(\) => heartbeat\(\)/);
  assert.match(source, /AI đang xử lý ảnh của bạn/);
  assert.match(source, /SEQUENCE_TIMEOUT_MS\s*=\s*2\s*\*\s*60\s*\*\s*1000/);
});

test("Companion treats a visible Bodong generation error as confirmed failure without waiting for asset scan", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /không làm mất phần queue còn lại/);
  assert.match(source, /something went wrong/);
  assert.match(source, /failed to \(\?:generate\|fetch\)/);
  assert.match(source, /\[role="dialog"\]/);
});

test("Companion returns to Design 2D after an exhausted seed is skipped", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /ASSET_RECOVERY_TIMEOUT_MS\s*=\s*2\s*\*\s*60\s*\*\s*1000/);
  assert.match(source, /failed\.status === "SKIPPED"/);
  assert.match(source, /location\.assign\("\/redesign-2d"\)/);
});

test("Companion claims a recovered queue from Assets and carries it back to Redesign", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /PENDING_CLAIM_KEY\s*=\s*"ideaRadarPendingClaim"/);
  assert.match(source, /if \(location\.pathname === "\/assets"\)/);
  assert.match(source, /storePendingClaim\(response\.job\)/);
  assert.match(source, /const pending = takePendingClaim\(\)/);
  assert.match(source, /Đã nhận lại mẫu/);
});

test("Companion retains output and failure checkpoints until Idea Radar acknowledges them", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /marker\.stage = "reporting_output"/);
  assert.match(source, /marker\.pendingOutputs = outputs/);
  assert.match(source, /Idea Radar tạm mất kết nối · checkpoint được giữ/);
  assert.match(source, /marker\.stage = "reporting_failure"/);
  assert.match(source, /currentCheckpoint\(\)/);
});

test("Companion ignores historical asset errors and excludes outputs already assigned in the batch", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /location\.pathname === "\/redesign-2d" \? findVisibleBodongError\(\) : null/);
  assert.match(source, /knownOutputUrls: job\.knownOutputUrls \?\? \[\]/);
  assert.match(source, /!known\.has\(item\.imageUrl\)/);
  assert.match(source, /canonicalAssetUrl/);
});

test("Companion continuously reconciles successful asset variants instead of limiting a single seed to one image", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  const background = await readFile(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.match(source, /SYNC_ASSET_INVENTORY/);
  assert.match(source, /ASSET_INVENTORY_SYNC_MS\s*=\s*10\s*\*\s*1000/);
  assert.match(source, /bodongOutputImages/);
  assert.match(source, /uploaded-images/);
  assert.match(source, /ASSET_PAGE_REFRESH_MS\s*=\s*30\s*\*\s*1000/);
  assert.match(source, /PROCESSING_HARD_TIMEOUT_MS\s*=\s*10\s*\*\s*60\s*\*\s*1000/);
  assert.match(source, /rows\.length === 1 \? 20 : rows\.length/);
  assert.match(source, /\^source\$/i);
  assert.match(source, /hydrateVisibleAssetImages/);
  assert.match(source, /visibleAssetPageSize/);
  assert.match(source, /scrolling\.scrollTo/);
  assert.match(background, /\/v1\/bodong\/extension\/assets/);
});

test("Companion detects Bodong maintenance, pauses without failure, and resumes the same checkpoint", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  const manifest = JSON.parse(await readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.version, "0.11.35");
  assert.deepEqual(manifest.content_scripts[0].matches, ["https://aidesignmmo.com/*"]);
  assert.equal(manifest.content_scripts[0].run_at, "document_idle");
  assert.deepEqual(manifest.content_scripts[0].js, ['aidesign-content.js']);
  assert.match(source, /findBodongMaintenance/);
  assert.match(source, /"MAINTENANCE"/);
  assert.match(source, /"MAINTENANCE_CLEARED"/);
  assert.match(source, /không tính retry/);
  assert.match(source, /tự kiểm tra mỗi vài giây/);
});

test("Companion scopes maintenance detection to the selected group and mode", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /await selectCombobox\(0, profile\.group\)/);
  assert.match(source, /await selectCombobox\(1, publicModeLabel\)/);
  assert.match(source, /maintenanceForJob/);
  assert.match(source, /maintenanceForMarker/);
  assert.match(source, /selectedTargetMatches/);
  assert.match(source, /selectMaintenanceTarget/);
  assert.doesNotMatch(source, /const initialMaintenance = findBodongMaintenance\(\)/);
  assert.doesNotMatch(source, /stage: maintenance \? "MAINTENANCE"/);
});

test("Companion selects group and mode before requiring an enabled generation form", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  const selectGroupAt = source.indexOf("await selectCombobox(0, profile.group)");
  const maintenanceAt = source.indexOf("const maintenance = findBodongMaintenance()", selectGroupAt);
  const fillAt = source.indexOf("await fillSimilarity(job, profile.label)", maintenanceAt);
  assert.ok(selectGroupAt > 0 && maintenanceAt > selectGroupAt && fillAt > maintenanceAt);
  assert.match(source, /return combos\.length >= 2;/);
  assert.doesNotMatch(source, /combos\.length >= 2 && findButton\(\/\^Tạo ảnh/);
  assert.match(source, /Đang chọn \$\{profile\.group\} → \$\{publicModeLabel\}/);
});

test("Companion reports a missing Bodong session before Idea Radar creates a batch", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /readBodongAuth\(\)/);
  assert.match(source, /"AUTH_REQUIRED"/);
  assert.match(source, /Hãy đăng nhập Bodong trong profile Chrome này trước/);
});

test("Companion tracks direct Bodong jobs by request id and Supabase before DOM fallback", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  const background = await readFile(new URL("../extension/background.js", import.meta.url), "utf8");
  const observer = await readFile(new URL("../extension/network-observer.js", import.meta.url), "utf8");
  assert.match(observer, /REQUEST_ACCEPTED/);
  assert.match(observer, /request_id/);
  assert.match(observer, /functions\\\/v1/);
  assert.match(source, /SYNC_DIRECT_JOBS/);
  assert.match(source, /API_TRACKING/);
  assert.match(source, /REQUEST_ID_THEN_SUPABASE_THEN_DOM/);
  assert.match(background, /image_generations/);
  assert.match(background, /matchRemoteDirectRows/);
  assert.match(source, /API còn báo processing/);
  assert.match(source, /hardTimeout/);
  assert.match(source, /remoteTrackingFallback = true/);
});

test("Companion claims queued work even when Bodong reconciliation is slow", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  const background = await readFile(new URL("../extension/background.js", import.meta.url), "utf8");
  assert.match(source, /void syncScheduledJobs\(\)\.catch/);
  assert.match(source, /void syncDirectJobs\(\)\.catch/);
  assert.doesNotMatch(source, /await syncScheduledJobs\(\)/);
  assert.doesNotMatch(source, /await syncDirectJobs\(\)/);
  assert.match(background, /signal:\s*AbortSignal\.timeout\(20_000\)/);
});

test("Companion uses manifest version everywhere and exposes an actionable upgrade mismatch", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  const background = await readFile(new URL("../extension/background.js", import.meta.url), "utf8");
  const popup = await readFile(new URL("../extension/popup.js", import.meta.url), "utf8");
  const popupHtml = await readFile(new URL("../extension/popup.html", import.meta.url), "utf8");
  assert.match(source, /chrome\.runtime\.getManifest\(\)\.version/);
  assert.match(background, /chrome\.runtime\.getManifest\?\.\(\)\.version/);
  assert.match(source, /response\.upgradeRequired/);
  assert.match(popup, /Sai phiên bản/);
  assert.match(popup, /chrome\.runtime\.reload\(\)/);
  assert.match(popupHtml, /Nạp lại Companion lên bản mới/);
  assert.doesNotMatch(source, /const VERSION = "\d+\.\d+\.\d+"/);
});

test("Companion drives the Radix Redesign Auto slider without using an input setter on a span", async () => {
  const source = await readFile(new URL("../extension/content-script.js", import.meta.url), "utf8");
  assert.match(source, /await setSliderValue\(slider, Number\(job\.options\?\.similarity/);
  assert.match(source, /element\.getAttribute\("role"\) !== "slider"/);
  assert.match(source, /new KeyboardEvent\("keydown"/);
  assert.match(source, /aria-valuenow/);
  assert.match(source, /instanceof HTMLInputElement/);
  assert.doesNotMatch(source, /setControlledValue\(slider,/);
});
