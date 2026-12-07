import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CandidateEngine } from "../engine/candidate-engine.js";
import { buildMarketplaceQuery } from "../marketplace/query-builder.js";
import { AmazonCollectorService } from "../marketplace/amazon-collector-service.js";
import { AmazonChromeJobs } from "../marketplace/amazon-chrome-jobs.js";
import { MerchIdeaStore } from '../marketplace/merch-idea-store.js';
import { VisionJobService } from "../vision/vision-job-service.js";
import { SecureSettingsStore } from "../settings/secure-settings-store.js";
import { WorkflowSettingsStore } from "../settings/workflow-settings-store.js";
import { RunStore } from "../runs/run-store.js";
import { BodongJobService } from "../integrations/bodong-job-service.js";
import { AmazonMainImageResolver } from "../media/amazon-main-image-resolver.js";
import { LocalImageStore } from "../media/local-image-store.js";
import { OutputThumbnailService } from "../media/output-thumbnail-service.js";
import { LocalOutputDownloads, assertLocalDownloadRequest } from "../media/local-output-downloads.js";
import { portablePotentialProfiles } from "../marketplace/candidate-filter-profiles.js";
import { EtsySpyService } from "../etsy/etsy-spy-service.js";
import { EtsyScheduleService } from "../etsy/etsy-schedule-service.js";
import { validateAidesignJob } from '../../extension/aidesign-contract.js';

const engine = new CandidateEngine();
const amazonCollector = new AmazonCollectorService({ engine });
const privateSettings = new SecureSettingsStore();
const workflowSettings = new WorkflowSettingsStore();
const visionJobs = new VisionJobService({ settingsStore: privateSettings });
const runStore = new RunStore();
const merchIdeas = new MerchIdeaStore();
const amazonChromeJobs = new AmazonChromeJobs({ runStore, ideaStore: merchIdeas });
const bodongJobs = new BodongJobService();
bodongJobs.disableOutputQa();
bodongJobs.startMaintenance();
const amazonMainImages = new AmazonMainImageResolver();
const localImages = new LocalImageStore();
const outputThumbnails = new OutputThumbnailService();
const outputDownloads = new LocalOutputDownloads();
const etsySpy = new EtsySpyService({ engine, settingsStore: workflowSettings });
const etsySchedules = new EtsyScheduleService({ etsySpy });
etsySchedules.start();
const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? "127.0.0.1";
const publicDirectory = fileURLToPath(new URL("../../public/", import.meta.url));
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".zip": "application/zip",
};

const server = http.createServer(async (request, response) => {
  if (["/v1/output-downloads/folder", "/v1/output-downloads/save", "/v1/output-downloads/cancel", "/v1/output-downloads/browse", "/v1/output-downloads/mkdir"].includes(request.url)) {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.setHeader("cache-control", "no-store");
    try {
      assertLocalDownloadRequest(request);
      let result;
      if (request.url.endsWith("/folder") && request.method === "GET") result = { folder: await outputDownloads.current() };
      else if (request.url.endsWith("/folder") && request.method === "POST") {
        const payload = await readJson(request);
        result = { folder: await outputDownloads.choose(typeof payload.path === 'string' ? payload.path : null) };
      } else if (request.url.endsWith('/cancel') && request.method === 'POST') {
        await readJson(request);
        result = outputDownloads.cancel();
      } else if (request.url.endsWith('/browse') && request.method === 'POST') {
        const payload = await readJson(request); result = await outputDownloads.browse(payload.path);
      } else if (request.url.endsWith('/mkdir') && request.method === 'POST') {
        const payload = await readJson(request); result = await outputDownloads.createDirectory(payload.parent, payload.name);
      } else if (request.url.endsWith("/save") && request.method === "POST") {
        const payload = await readJson(request);
        result = await outputDownloads.saveAttempt(bodongJobs.getAttempt(payload.attemptId), payload.folderId);
      } else throw new Error("Unsupported output download action");
      response.writeHead(200); response.end(JSON.stringify(result));
    } catch (error) {
      if (error.name === "AbortError") {
        response.writeHead(200); response.end(JSON.stringify({ cancelled: true })); return;
      }
      response.writeHead(400); response.end(JSON.stringify({ error: error.message, name: error.name }));
    }
    return;
  }
  const analyticsDownload = request.url?.match(/^\/v1\/bodong\/analytics\/([0-9a-f-]+)\.xlsx$/i);
  if (analyticsDownload && request.method === "GET") {
    try {
      const bytes = bodongJobs.analyticsReport(analyticsDownload[1]);
      response.writeHead(200, { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="Bodong-Analytics-${analyticsDownload[1]}.xlsx"`, "cache-control": "no-store" });
      response.end(bytes);
    } catch (error) { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: error.message })); }
    return;
  }
  const analyticsSync = request.url?.match(/^\/v1\/bodong\/extension\/analytics(?:\/([0-9a-f-]+))?$/i);
  if (analyticsSync && ["GET", "POST"].includes(request.method)) {
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) throw new Error("Companion cần Reload bản mới");
      const result = request.method === "GET" && !analyticsSync[1] ? { jobs: bodongJobs.listAnalyticsJobs() }
        : request.method === "POST" && analyticsSync[1] ? bodongJobs.syncAnalytics(analyticsSync[1], await readJson(request))
          : (() => { throw new Error("Invalid analytics request"); })();
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(result));
    } catch (error) { response.writeHead(400, { "content-type": "application/json" }); response.end(JSON.stringify({ error: error.message })); }
    return;
  }
  if (request.method === "GET" && request.url === "/health") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify({ status: "ok", service: "pod-candidate-engine" }));
    return;
  }

  if (request.method === "GET" && request.url === "/v1/marketplace/filter-profiles") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify(portablePotentialProfiles()));
    return;
  }

  if (request.url === "/v1/workflow/settings") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const settings = request.method === "GET"
        ? workflowSettings.load()
        : request.method === "PUT"
          ? workflowSettings.save(await readJson(request))
          : null;
      if (!settings) throw new Error("Unsupported workflow settings action");
      response.writeHead(200);
      response.end(JSON.stringify(settings));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.url === '/v1/merch/library' && ['GET', 'PATCH'].includes(request.method)) {
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    try {
      assertLocalDownloadRequest(request);
      let result;
      if (request.method === 'GET') result = merchIdeas.migrateRuns(runStore);
      else { const payload = await readJson(request); result = merchIdeas.update(payload.candidateIds, payload.patch); }
      response.writeHead(200); response.end(JSON.stringify(result));
    } catch (error) { response.writeHead(400); response.end(JSON.stringify({ error: error.message })); }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/candidates/discover") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      if (Array.isArray(payload.input?.items)) {
        payload.input.items = await amazonMainImages.resolveRows(payload.input.items);
      } else if (payload.input?.type === "product_url") {
        const resolved = await amazonMainImages.resolve({
          ...(payload.input.source ?? {}),
          productUrl: payload.input.value,
        });
        payload.input.source = { ...(payload.input.source ?? {}), ...resolved, productUrl: payload.input.value };
      } else if (payload.input?.type === "image_url") {
        const resolved = await amazonMainImages.resolve({ imageUrl: payload.input.value });
        payload.input.value = resolved.imageUrl;
        payload.input.source = { ...(payload.input.source ?? {}), ...resolved };
      }
      const result = await engine.discover(payload);
      if (payload.storeInLibrary === true) merchIdeas.ingest(result.candidates, { query: payload.input?.value });
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/marketplace/query") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const result = buildMarketplaceQuery(payload);
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/marketplace/collect") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      if (payload.browser !== 'edge') throw new Error('Merch Spy dùng Chrome mặc định. Refresh Idea Radar; chỉ chọn Edge khi cần dự phòng.');
      const result = await amazonCollector.collect(payload);
      merchIdeas.ingest(result.candidateResult?.candidates, { query: payload.keyword });
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(502);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.url === '/v1/marketplace/chrome/jobs' && request.method === 'POST') {
    try { const payload = await readJson(request); const job = await amazonChromeJobs.create({ ...payload, backgroundBrowserWorkers: workflowSettings.load().backgroundBrowserWorkers }, payload.runId);
      response.writeHead(202, { 'content-type': 'application/json' }); response.end(JSON.stringify(job));
    } catch (error) { response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error.message })); }
    return;
  }
  const amazonChromeRoute = request.url?.match(/^\/v1\/marketplace\/chrome\/(extension\/)?jobs\/([0-9a-f-]{36})(?:\/(config|events|resume|cancel))?$/i);
  if (amazonChromeRoute || request.url === '/v1/marketplace/chrome/extension/next') {
    try {
      const extension = amazonChromeRoute?.[1] || request.url.endsWith('/extension/next');
      if (extension) {
        bodongJobs.authenticate(request.headers['x-idea-radar-token']);
        if (request.headers['x-idea-radar-version'] !== bodongJobs.bridgeInfo().requiredVersion) throw new Error('Hãy Reload Companion bản mới');
      }
      let result;
      if (request.url.endsWith('/extension/next') && request.method === 'GET') {
        const job = amazonChromeJobs.next(); result = { job: job ? amazonChromeJobs.public(job) : null };
      } else {
        const [, , id, action] = amazonChromeRoute;
        if (extension && action === 'config' && request.method === 'GET') result = amazonChromeJobs.claim(id);
        else if (extension && action === 'events' && request.method === 'POST') result = await amazonChromeJobs.event(id, await readJson(request));
        else if (!extension && ['resume','cancel'].includes(action) && request.method === 'POST') result = await amazonChromeJobs.action(id, action);
        else if (!extension && !action && request.method === 'GET') result = amazonChromeJobs.public(amazonChromeJobs.read(id));
        else throw new Error('Invalid Amazon Chrome action');
      }
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(result));
    } catch (error) { response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: error.message })); }
    return;
  }

  if(request.url==='/v1/etsy/keywords' && ['GET','POST','PATCH'].includes(request.method)) {
    try {
      const payload=request.method==='GET'?{}:await readJson(request);
      const result=request.method==='GET'?etsySpy.keywordStore.snapshot():request.method==='PATCH'
        ?etsySpy.keywordStore.update(payload.keywords||[],payload.patch||{})
        :etsySpy.keywordStore.discoverLocal(payload.seeds,etsySpy.library().listings);
      response.writeHead(200,{'content-type':'application/json; charset=utf-8'});response.end(JSON.stringify(result));
    }catch(error){response.writeHead(400,{'content-type':'application/json; charset=utf-8'});response.end(JSON.stringify({error:error.message}));}return;
  }
  if (request.method === 'PATCH' && request.url === '/v1/etsy/library/listings') {
    try { const payload=await readJson(request);const result=etsySpy.store.updateListings(payload.listingIds||[],payload.patch||{});
      response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(result));
    } catch(error){response.writeHead(400,{'content-type':'application/json'});response.end(JSON.stringify({error:error.message}));}return;
  }
  if (request.method === 'PATCH' && request.url === '/v1/etsy/library/shops') {
    try { const payload=await readJson(request);const result=etsySpy.store.pinShop(payload.shopName,payload.pinned);
      response.writeHead(200,{'content-type':'application/json'});response.end(JSON.stringify(result));
    } catch(error){response.writeHead(400,{'content-type':'application/json'});response.end(JSON.stringify({error:error.message}));}return;
  }
  if (request.method === "GET" && request.url === "/v1/etsy/library") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify(etsySpy.library()));
    return;
  }

  if (request.method === "POST" && request.url === "/v1/etsy/library/shops/import") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      response.writeHead(200);
      response.end(JSON.stringify(etsySpy.importShops(payload.shops ?? payload.text)));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "PUT" && request.url === "/v1/etsy/filters") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      response.writeHead(200);
      response.end(JSON.stringify(etsySpy.updateFilters(await readJson(request))));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/etsy/jobs/latest") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify({ job: etsySpy.latestJob() }));
    return;
  }

  if (request.method === "GET" && request.url === "/v1/etsy/schedules") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify(etsySchedules.list()));
    return;
  }

  if (request.method === "POST" && request.url === "/v1/etsy/schedules") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      response.writeHead(201);
      response.end(JSON.stringify(etsySchedules.create(await readJson(request))));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const etsyScheduleRoute = request.url?.match(/^\/v1\/etsy\/schedules\/([0-9a-f-]+)$/i);
  if (etsyScheduleRoute && ["PUT", "DELETE"].includes(request.method)) {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const result = request.method === "DELETE"
        ? etsySchedules.remove(etsyScheduleRoute[1])
        : etsySchedules.update(etsyScheduleRoute[1], await readJson(request));
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const etsyScheduleActionRoute = request.url?.match(/^\/v1\/etsy\/schedules\/([0-9a-f-]+)\/(pause|resume|run-now)$/i);
  if (etsyScheduleActionRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const [, scheduleId, action] = etsyScheduleActionRoute;
      const result = action === "pause" ? etsySchedules.pause(scheduleId)
        : action === "resume" ? etsySchedules.resume(scheduleId)
          : etsySchedules.runNow(scheduleId);
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/etsy/jobs") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const job = etsySpy.startScan(await readJson(request));
      response.writeHead(202);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const etsyExtensionConfigRoute = request.url?.match(/^\/v1\/etsy\/extension\/jobs\/([0-9a-f-]+)\/config$/i);
  if (etsyExtensionConfigRoute && request.method === "GET") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      response.writeHead(200);
      response.end(JSON.stringify(etsySpy.extensionJobConfig(etsyExtensionConfigRoute[1])));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/etsy/extension/next") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      response.writeHead(200);
      response.end(JSON.stringify({ job: etsySpy.claimableJob() ?? etsySchedules.claimableJob() }));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const etsyExtensionEventRoute = request.url?.match(/^\/v1\/etsy\/extension\/jobs\/([0-9a-f-]+)\/events$/i);
  if (etsyExtensionEventRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      const job = etsySpy.handleExtensionEvent(etsyExtensionEventRoute[1], await readJson(request));
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const etsyResumeRoute = request.url?.match(/^\/v1\/etsy\/jobs\/([0-9a-f-]+)\/resume$/i);
  if (etsyResumeRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const job = etsySpy.resumeJob(etsyResumeRoute[1]);
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const etsyJobRoute = request.url?.match(/^\/v1\/etsy\/jobs\/([0-9a-f-]+)$/i);
  if (etsyJobRoute && ["GET", "DELETE"].includes(request.method)) {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const job = request.method === "DELETE" ? etsySpy.cancelJob(etsyJobRoute[1]) : etsySpy.getJob(etsyJobRoute[1]);
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/etsy/candidates") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const result = await etsySpy.candidates(Array.isArray(payload.listingIds) ? payload.listingIds : []);
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "DELETE" && request.url === "/v1/etsy/library/listings") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      response.writeHead(200);
      response.end(JSON.stringify(etsySpy.deleteListings(Array.isArray(payload.listingIds) ? payload.listingIds : [])));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "DELETE" && request.url === "/v1/etsy/library/shops") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      response.writeHead(200);
      response.end(JSON.stringify(etsySpy.deleteShops(Array.isArray(payload.shopNames) ? payload.shopNames : [])));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/ai/config") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify(visionJobs.configurationStatus()));
    return;
  }

  if (request.method === "POST" && request.url === "/v1/ai/config") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const status = visionJobs.configure(payload);
      response.writeHead(200);
      response.end(JSON.stringify(status));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const visionKeyRoute = request.url?.match(/^\/v1\/ai\/keys\/([^/]+)(\/activate)?$/);
  if (visionKeyRoute) {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const keyId = decodeURIComponent(visionKeyRoute[1]);
      const status = request.method === "POST" && visionKeyRoute[2] === "/activate"
        ? visionJobs.activateKey(keyId)
        : request.method === "DELETE" && !visionKeyRoute[2]
          ? visionJobs.removeKey(keyId)
          : null;
      if (!status) throw new Error("Unsupported Vision key action");
      response.writeHead(200);
      response.end(JSON.stringify(status));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/ai/template-series-keep") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const result = await visionJobs.analyzeTemplateSeriesSource(await readJson(request));
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/bodong/bridge") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify(bodongJobs.bridgeInfo()));
    return;
  }

  if (request.method === "POST" && request.url === "/v1/media/amazon-main-image") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const [resolvedImage] = await amazonMainImages.resolveRows([payload]);
      if (!resolvedImage?.imageUrl || !/^https?:\/\//i.test(resolvedImage.imageUrl)) throw new Error("Amazon main image was not found");
      response.writeHead(200);
      response.end(JSON.stringify(resolvedImage));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/media/uploads") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const bytes = await readBinary(request, 20 * 1024 * 1024);
      const saved = localImages.save(bytes, {
        filename: decodeURIComponent(String(request.headers["x-file-name"] ?? "image")),
        mimeType: request.headers["content-type"] ?? "application/octet-stream",
      });
      const origin = `http://${request.headers.host || `${host}:${port}`}`;
      response.writeHead(201);
      response.end(JSON.stringify({ ...saved, imageUrl: `${origin}/v1/media/uploads/${saved.imageId}` }));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const uploadedImageRoute = request.url?.match(/^\/v1\/media\/uploads\/([0-9a-f-]{36}\.(?:png|jpg|webp))$/i);
  if (uploadedImageRoute && request.method === "GET") {
    try {
      const image = localImages.read(uploadedImageRoute[1]);
      response.setHeader("content-type", image.mimeType);
      response.setHeader("cache-control", "private, max-age=31536000, immutable");
      response.writeHead(200);
      response.end(image.bytes);
    } catch (error) {
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.writeHead(404);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/bodong/jobs") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      validateAidesignJob(payload);
      payload.rows = await amazonMainImages.resolveRows(payload.rows);
      const job = bodongJobs.createJob(payload);
      response.writeHead(202);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/bodong/batches") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      for (const row of payload.rows || []) validateAidesignJob({ ...payload, rows: [row] });
      payload.rows = await amazonMainImages.resolveRows(payload.rows);
      const batch = bodongJobs.createSequentialBatch(payload);
      response.writeHead(202);
      response.end(JSON.stringify(batch));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongBatchRoute = request.url?.match(/^\/v1\/bodong\/batches\/([0-9a-f-]+)$/i);
  if (bodongBatchRoute && request.method === "GET") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const batch = bodongJobs.getBatch(bodongBatchRoute[1]);
      response.writeHead(200);
      response.end(JSON.stringify(batch));
    } catch (error) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongRunRecoveryRoute = request.url?.match(/^\/v1\/bodong\/runs\/([0-9a-f-]+)\/recoverable-batch$/i);
  if (bodongRunRecoveryRoute && request.method === "GET") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    const batch = bodongJobs.findLatestRecoverableBatch(bodongRunRecoveryRoute[1]);
    response.writeHead(200);
    response.end(JSON.stringify({ batch }));
    return;
  }

  if (["GET", "POST"].includes(request.method) && request.url === "/v1/bodong/extension/ping") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = request.method === "POST" ? await readJson(request) : null;
      bodongJobs.authenticate(request.headers["x-idea-radar-token"], payload?.checkpoint);
      const requiredVersion = bodongJobs.bridgeInfo().requiredVersion;
      const receivedVersion = String(request.headers["x-idea-radar-version"] ?? "");
      response.writeHead(200);
      response.end(JSON.stringify({
        ok: true,
        service: "idea-radar-bodong-bridge",
        requiredVersion,
        receivedVersion: receivedVersion || null,
        compatible: receivedVersion === requiredVersion,
      }));
    } catch (error) {
      response.writeHead(401);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/bodong/extension/next") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) {
        response.writeHead(200);
        response.end(JSON.stringify({ job: null, upgradeRequired: true }));
        return;
      }
      const job = bodongJobs.claimNext({ workerId: request.headers["x-idea-radar-worker"], platform: request.headers['x-idea-radar-platform'] || 'legacy-bodong', workerPool: request.headers['x-idea-radar-worker-pool'] ? String(request.headers['x-idea-radar-worker-pool']).split(',').filter(id => /^\d+$/.test(id)).slice(0, 5) : null });
      response.writeHead(200);
      response.end(JSON.stringify({ job }));
    } catch (error) {
      response.writeHead(401);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "POST" && request.url === "/v1/bodong/extension/assets") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) {
        throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      }
      const payload = await readJson(request);
      const result = bodongJobs.reconcileAssetInventory(payload);
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/bodong/extension/scheduled") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) {
        throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      }
      response.writeHead(200);
      response.end(JSON.stringify({ jobs: bodongJobs.listScheduledJobs() }));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/bodong/extension/direct") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) {
        throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      }
      response.writeHead(200);
      response.end(JSON.stringify({ jobs: bodongJobs.listDirectJobs() }));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongScheduledInputRoute = request.url?.match(/^\/v1\/bodong\/extension\/jobs\/([0-9a-f-]+)\/inputs\/(\d+)$/i);
  if (bodongScheduledInputRoute && request.method === "GET") {
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) {
        throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      }
      const job = bodongJobs.getJob(bodongScheduledInputRoute[1]);
      const index = Number(bodongScheduledInputRoute[2]);
      const row = job.rows?.[index];
      if (!row) throw new Error("Scheduled input row was not found");
      const imageUrl = row.retryImageUrl || row.originalImageUrl || row.imageUrl;
      const image = await fetchScheduledInputImage(imageUrl);
      response.setHeader("content-type", image.contentType);
      response.setHeader("content-length", String(image.bytes.length));
      response.setHeader("cache-control", "no-store");
      response.writeHead(200);
      response.end(image.bytes);
    } catch (error) {
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongExtensionJobRoute = request.url?.match(/^\/v1\/bodong\/extension\/jobs\/([0-9a-f-]+)$/i);
  if (bodongExtensionJobRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      bodongJobs.authenticate(request.headers["x-idea-radar-token"]);
      if (request.headers["x-idea-radar-version"] !== bodongJobs.bridgeInfo().requiredVersion) throw new Error(`Companion cần Reload lên v${bodongJobs.bridgeInfo().requiredVersion}`);
      const payload = await readJson(request);
      const updated = bodongJobs.updateJob(bodongExtensionJobRoute[1], payload);
      response.writeHead(200);
      response.end(JSON.stringify(updated));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongRecoveredOutputsRoute = request.url?.match(/^\/v1\/bodong\/jobs\/([0-9a-f-]+)\/recovered-outputs$/i);
  if (bodongRecoveredOutputsRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const job = bodongJobs.attachRecoveredOutputs(bodongRecoveredOutputsRoute[1], payload);
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (bodongRecoveredOutputsRoute && request.method === "DELETE") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const job = bodongJobs.removeRecoveredOutput(bodongRecoveredOutputsRoute[1], payload);
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongRecoverRoute = request.url?.match(/^\/v1\/bodong\/jobs\/([0-9a-f-]+)\/recover$/i);
  if (bodongRecoverRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const job = bodongJobs.recoverInterruptedJob(bodongRecoverRoute[1], { resetAttempts: payload?.resetAttempts === true });
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongCancelJobRoute = request.url?.match(/^\/v1\/bodong\/jobs\/([0-9a-f-]+)\/cancel$/i);
  if (bodongCancelJobRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const job = bodongJobs.cancelJob(bodongCancelJobRoute[1], payload);
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongCancelBatchRoute = request.url?.match(/^\/v1\/bodong\/batches\/([0-9a-f-]+)\/cancel$/i);
  if (bodongCancelBatchRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const batch = bodongJobs.cancelBatch(bodongCancelBatchRoute[1], payload);
      response.writeHead(200);
      response.end(JSON.stringify(batch));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongFeedbackRoute = request.url?.match(/^\/v1\/bodong\/jobs\/([0-9a-f-]+)\/attempts\/([0-9a-f-]+)\/feedback$/i);
  if (bodongFeedbackRoute && request.method === "POST") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const job = bodongJobs.saveAttemptFeedback(bodongFeedbackRoute[1], bodongFeedbackRoute[2], payload);
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongThumbnailRoute = request.url?.match(/^\/v1\/bodong\/attempts\/([0-9a-f-]+)\/thumbnail$/i);
  if (bodongThumbnailRoute && request.method === "GET") {
    try {
      const attempt = bodongJobs.getAttempt(bodongThumbnailRoute[1]);
      const bytes = await outputThumbnails.get(attempt.imageUrl);
      response.writeHead(200, { "content-type": "image/png", "cache-control": "private, max-age=300" });
      response.end(bytes);
    } catch {
      // Never fall back to decoding the 4500px original in every review card.
      response.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
      response.end('<svg xmlns="http://www.w3.org/2000/svg" width="148" height="168"><rect width="100%" height="100%" fill="#f0edf2"/><text x="74" y="72" text-anchor="middle" fill="#65606b" font-size="12">Preview chưa sẵn</text><text x="74" y="94" text-anchor="middle" fill="#65606b" font-size="11">Bấm Mở ảnh</text></svg>');
    }
    return;
  }

  const bodongAttemptImageRoute = request.url?.match(/^\/v1\/bodong\/attempts\/([0-9a-f-]+)\/image$/i);
  if (bodongAttemptImageRoute && request.method === "GET") {
    try {
      const attempt = bodongJobs.getAttempt(bodongAttemptImageRoute[1]);
      const upstream = await fetch(attempt.imageUrl, { signal: AbortSignal.timeout(30_000) });
      if (!upstream.ok) throw new Error(`Output server returned ${upstream.status}`);
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (bytes.length > 30 * 1024 * 1024) throw new Error("Output image exceeds 30 MB");
      response.setHeader("content-type", upstream.headers.get("content-type") || "image/png");
      response.setHeader("cache-control", "private, max-age=300");
      response.writeHead(200);
      response.end(bytes);
    } catch (error) {
      response.setHeader("content-type", "application/json; charset=utf-8");
      response.writeHead(404);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongClearJobReviewRoute = request.url?.match(/^\/v1\/bodong\/jobs\/([0-9a-f-]+)\/review$/i);
  if (bodongClearJobReviewRoute && request.method === "DELETE") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const result = bodongJobs.clearJobReview(bodongClearJobReviewRoute[1]);
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongClearBatchReviewRoute = request.url?.match(/^\/v1\/bodong\/batches\/([0-9a-f-]+)\/review$/i);
  if (bodongClearBatchReviewRoute && request.method === "DELETE") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const result = bodongJobs.clearBatchReview(bodongClearBatchReviewRoute[1]);
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const bodongJobRoute = request.url?.match(/^\/v1\/bodong\/jobs\/([0-9a-f-]+)$/i);
  if (bodongJobRoute && request.method === "GET") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const job = bodongJobs.getJob(bodongJobRoute[1]);
      response.writeHead(200);
      response.end(JSON.stringify(job));
    } catch (error) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  if (request.method === "GET" && request.url === "/v1/runs") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify(runStore.listRuns()));
    return;
  }

  if (request.method === "GET" && request.url === "/v1/runs/active") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.writeHead(200);
    response.end(JSON.stringify(runStore.getActiveRun()));
    return;
  }

  if (request.method === "POST" && request.url === "/v1/runs") {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const payload = await readJson(request);
      const summary = runStore.saveRun(payload);
      merchIdeas.ingestRun(runStore.getRun(summary.runId));
      response.writeHead(200);
      response.end(JSON.stringify(summary));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: error.message }));
    }
    return;
  }

  const runRoute = request.url?.match(/^\/v1\/runs\/([0-9a-f-]+)(\/activate)?$/i);
  if (runRoute) {
    response.setHeader("content-type", "application/json; charset=utf-8");
    try {
      const runId = runRoute[1];
      if (request.method === "GET" && !runRoute[2]) {
        response.writeHead(200);
        response.end(JSON.stringify(runStore.getRun(runId)));
        return;
      }
      if (request.method === "POST" && runRoute[2] === "/activate") {
        response.writeHead(200);
        response.end(JSON.stringify(runStore.activateRun(runId)));
        return;
      }
      if (request.method === "DELETE" && !runRoute[2]) {
        const run = runStore.getRun(runId);
        merchIdeas.migrateRuns(runStore);
        const uploadedImageId = uploadedImageIdFromRun(run);
        const uploadIsShared = uploadedImageId && (merchIdeas.referencesUpload(uploadedImageId)
          || runStore.listRuns().runs.some(summary => summary.runId !== runId
            && JSON.stringify(runStore.getRun(summary.runId).data).includes(`/v1/media/uploads/${uploadedImageId}`)));
        const bodong = bodongJobs.deleteRunData(runId);
        amazonChromeJobs.deleteRunData(runId);
        const uploadRemoved = uploadedImageId && !uploadIsShared ? localImages.delete(uploadedImageId) : false;
        const deleted = runStore.deleteRun(runId);
        response.writeHead(200);
        response.end(JSON.stringify({ ...deleted, removed: { ...bodong, uploadsRemoved: uploadRemoved ? 1 : 0 } }));
        return;
      }
    } catch (error) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: error.message }));
      return;
    }
  }

  if (request.method === "GET") {
    const served = await serveStatic(request.url, response);
    if (served) return;
  }

  response.setHeader("content-type", "application/json; charset=utf-8");
  response.writeHead(404);
  response.end(JSON.stringify({ error: "Not found" }));
});

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 10_000_000) throw new Error("Request body too large");
  }
  if (!body) throw new Error("Request body is required");
  return JSON.parse(body);
}

function uploadedImageIdFromRun(run) {
  const value = String(run?.data?.promptLab?.numberSeries?.uploadedImageUrl ?? "");
  return value.match(/\/v1\/media\/uploads\/([0-9a-f-]{36}\.(?:png|jpg|webp))(?:[?#]|$)/i)?.[1] ?? null;
}

async function readBinary(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Image file exceeds 20 MB");
    chunks.push(chunk);
  }
  if (!size) throw new Error("Image file is required");
  return Buffer.concat(chunks);
}

async function fetchScheduledInputImage(value) {
  const url = new URL(String(value ?? ""));
  assertSafeScheduledInputUrl(url);
  const upstream = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!upstream.ok) throw new Error(`Input image server returned ${upstream.status}`);
  assertSafeScheduledInputUrl(new URL(upstream.url));
  const contentType = String(upstream.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(?:png|jpeg|webp)$/i.test(contentType)) throw new Error("Scheduled input must be PNG, JPG or WEBP");
  const declaredSize = Number(upstream.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > 20 * 1024 * 1024) throw new Error("Scheduled input image exceeds 20 MB");
  const bytes = Buffer.from(await upstream.arrayBuffer());
  if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error("Scheduled input image is empty or exceeds 20 MB");
  return { bytes, contentType };
}

function assertSafeScheduledInputUrl(url) {
  if (url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname)
    && /^\/v1\/(?:media\/uploads|images)\//i.test(url.pathname)) return;
  if (url.protocol !== "https:") throw new Error("Scheduled input must use HTTPS");
  const hostname = url.hostname.toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".internal")
    || /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(hostname)) {
    throw new Error("Scheduled input URL points to a private network");
  }
}

async function serveStatic(requestUrl, response) {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  const requestedFile = pathname === "/" ? "index.html" : pathname.slice(1);
  if (!/^[a-zA-Z0-9._/-]+$/.test(requestedFile) || requestedFile.includes("..")) return false;
  try {
    const file = await readFile(join(publicDirectory, requestedFile));
    response.setHeader("content-type", contentTypes[extname(requestedFile)] ?? "application/octet-stream");
    response.writeHead(200);
    response.end(file);
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  server.listen(port, host, () => console.log(`pod-candidate-engine listening on http://${host}:${port}`));
}

export { server };
