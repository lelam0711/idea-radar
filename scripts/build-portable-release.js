import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, dirname, relative, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { defaultDataDirectory } from "../src/settings/secure-settings-store.js";

const project = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const output = resolve(option("--out", join(project, "releases")));
const sourceData = resolve(option("--data", defaultDataDirectory()));
const companionVersion = JSON.parse(readFileSync(join(project,"extension/manifest.json"),"utf8")).version;
const tag = new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Ho_Chi_Minh",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"}).format(new Date()).replace(/[^\d]/g,"");
const name = `IdeaRadar-Portable-v${companionVersion}-Windows-x64-${tag}`;
const root = join(output,name);
if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Build this Windows-x64 release on Windows x64.");
if (existsSync(root)) throw new Error("Release folder already exists; never overwrite a prior release.");

function json(path, value) { mkdirSync(dirname(path),{recursive:true}); writeFileSync(path,JSON.stringify(value,null,2),"utf8"); }
function copy(source,target) { mkdirSync(dirname(target),{recursive:true}); copyFileSync(source,target); }
function tree(source,target,skip=()=>false) {
  if(!existsSync(source)) return;
  for(const entry of readdirSync(source,{withFileTypes:true})) {
    if(entry.isSymbolicLink()) continue;
    const from=join(source,entry.name), to=join(target,entry.name);
    if(skip(entry.name,from)) continue;
    if(entry.isDirectory()) tree(from,to,skip); else if(entry.isFile()) copy(from,to);
  }
}
const readJson = (path,fallback) => existsSync(path) ? JSON.parse(readFileSync(path,"utf8")) : fallback;
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

const bridge=await fetch("http://127.0.0.1:8787/v1/bodong/bridge").then(r=>r.json());
const latest=await fetch("http://127.0.0.1:8787/v1/etsy/jobs/latest").then(r=>r.json());
if(bridge.hasActiveWork || (latest.job && !["COMPLETED","FAILED","CANCELLED","BLOCKED"].includes(latest.job.status))) throw new Error("Wait for active jobs to finish before taking a release snapshot.");
mkdirSync(root,{recursive:true});
const exclude=(name)=>["__pycache__",".runtime","node_modules"].includes(name)||name.endsWith(".pyc");
for(const folder of ["src","public","extension","collector","Idea Radar Control"]) tree(join(project,folder),join(root,folder),exclude);
for(const file of ["idea-radar-host.ps1","portable-control.ps1","portable-check.ps1","verify-portable-release.js"]) copy(join(project,"scripts",file),join(root,"scripts",file));
json(join(root,"package.json"),{name:"idea-radar-portable",version:companionVersion,private:true,type:"module",scripts:{start:"powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable-control.ps1 -Action Start",check:"powershell -NoProfile -ExecutionPolicy Bypass -File scripts/portable-check.ps1"}});

// Only candidates/library: no keys, queue, output review, schedules or browser profile.
const selectedDataHashes = new Map();
function capturedJson(path,fallback) {
  if(!existsSync(path)) return fallback;
  selectedDataHashes.set(path,hash(path));
  return readJson(path,fallback);
}
const index=capturedJson(join(sourceData,"runs/index.json"),{version:1,activeRunId:null,runs:[]});
const uploadIds=new Set();
let candidates=0;
for(const summary of index.runs ?? []) {
  if(!/^[0-9a-f-]{36}$/i.test(summary.runId)) throw new Error("Invalid saved run id");
  const original=capturedJson(join(sourceData,"runs",`${summary.runId}.json`),null);
  if(!original) throw new Error(`Saved run is missing: ${summary.runId}`);
  const data=Object.fromEntries(["queryForm","plan","collectedItems","result","refs","selectedIds"].filter(key=>original.data?.[key]!==undefined).map(key=>[key,original.data[key]]));
  candidates+=(data.result?.candidates ?? data.collectedItems ?? []).length;
  for(const match of JSON.stringify(data).matchAll(/\/v1\/media\/uploads\/([0-9a-f-]{36}\.(?:png|jpg|webp))/ig)) uploadIds.add(match[1]);
  json(join(root,"data/runs",`${summary.runId}.json`),{...original,data});
}
json(join(root,"data/runs/index.json"),index);
const library=capturedJson(join(sourceData,"etsy-spy/library.json"),{version:2,shops:[],listings:[]});
json(join(root,"data/etsy-spy/library.json"),library);
const merchLibrary=capturedJson(join(sourceData,"merch-spy/library.json"),{version:1,ideas:[],migrations:{}});
json(join(root,"data/merch-spy/library.json"),merchLibrary);
for(const match of JSON.stringify(merchLibrary).matchAll(/\/v1\/media\/uploads\/([0-9a-f-]{36}\.(?:png|jpg|webp))/ig)) uploadIds.add(match[1]);
for(const id of uploadIds) {
  const path=join(sourceData,"uploads",id);
  if(!existsSync(path)) throw new Error(`Candidate input image is missing: ${id}`);
  copy(path,join(root,"data/uploads",id));
}
writeFileSync(join(root,"data/.idea-radar-private-data"),"idea-radar-private-data-v1","utf8");
for(const [path,digest] of selectedDataHashes) if(hash(path)!==digest) throw new Error("Source data changed during snapshot. Run the builder again after saving.");

console.log("Bundling Node.js and Python runtime dependencies...");
copy(process.execPath,join(root,"runtime/node/node.exe"));
const licenseUrl=`https://raw.githubusercontent.com/nodejs/node/v${process.versions.node}/LICENSE`;
const licenseResponse=await fetch(licenseUrl,{signal:AbortSignal.timeout(30000)});
if(!licenseResponse.ok) throw new Error(`Cannot retrieve Node license: ${licenseResponse.status}`);
writeFileSync(join(root,"runtime/node/LICENSE"),await licenseResponse.text());
const python=JSON.parse(execFileSync("python",[join(project,"scripts/portable-python-manifest.py")],{encoding:"utf8",maxBuffer:10*1024*1024}));
if(python.architecture!=="x64") throw new Error("Python must be x64");
const pythonTarget=join(root,"runtime/python");
const skipped=new Set(["site-packages","__pycache__","test","tests","idlelib","tkinter","turtledemo","ensurepip"]);
tree(join(python.pythonHome,"Lib"),join(pythonTarget,"Lib"),(name)=>skipped.has(name)||name.endsWith(".pyc"));
tree(join(python.pythonHome,"DLLs"),join(pythonTarget,"DLLs"),exclude);
for(const entry of readdirSync(python.pythonHome,{withFileTypes:true})) if(entry.isFile() && (/^(?:python.*\.(?:exe|dll)|vcruntime.*\.dll)$/i.test(entry.name)||entry.name==="LICENSE.txt")) copy(join(python.pythonHome,entry.name),join(pythonTarget,entry.name));
for(const entry of python.files) {
  if(/selenium\/webdriver\/common\/(?:linux|macos)\//.test(entry.relative)) continue;
  const target=resolve(pythonTarget,"Lib/site-packages",entry.relative);
  if(!target.startsWith(resolve(pythonTarget,"Lib/site-packages")+"\\")) throw new Error("Unsafe Python dependency path");
  copy(entry.source,target);
}
writeFileSync(join(pythonTarget,`python${python.minor}._pth`),".\nLib\nLib\\site-packages\nDLLs\nimport site\n","ascii");

function launcher(action,script="portable-control.ps1",prefix="") {
  return `@echo off\r\nsetlocal\r\nchcp 65001 >nul\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0${prefix}scripts\\${script}"${script==="portable-control.ps1"?` -Action ${action}`:""}\r\nset "EXIT_CODE=%ERRORLEVEL%"\r\nif not "%EXIT_CODE%"=="0" pause\r\n${["Status","Check"].includes(action)?"pause\r\n":""}exit /b %EXIT_CODE%\r\n`;
}
const aliases={Start:"1. Start Idea Radar.cmd",Stop:"2. Stop Idea Radar.cmd",Restart:"3. Restart Idea Radar.cmd",Open:"4. Open Idea Radar.cmd",Status:"5. Status Idea Radar.cmd"};
for(const action of Object.keys(aliases)) {
  writeFileSync(join(root,`${action.toUpperCase()} IDEA RADAR.cmd`),launcher(action),"ascii");
  writeFileSync(join(root,"Idea Radar Control",aliases[action]),launcher(action,"portable-control.ps1","..\\"),"ascii");
}
writeFileSync(join(root,"CHECK IDEA RADAR.cmd"),launcher("Check","portable-check.ps1"),"ascii");
copy(join(project,"scripts/portable-guide.txt"),join(root,"HUONG DAN SU DUNG.txt"));
copy(join(project,"scripts/portable-guide.txt"),join(root,"Idea Radar Control/HƯỚNG DẪN.txt"));
const release={name,createdAt:new Date().toISOString(),platform:"Windows x64",companionVersion,nodeVersion:process.versions.node,pythonVersion:python.pythonVersion,pythonPackages:python.packages,data:{runs:index.runs?.length??0,candidates,shops:library.shops?.length??0,listings:library.listings?.length??0,uploadedCandidateInputs:uploadIds.size},excluded:["PNG outputs","Output Review","Bodong jobs","queues and series state","scan jobs and schedules","API keys","browser profiles/cookies","deleted sessions"],nodeLicenseSource:licenseUrl};
json(join(root,"PORTABLE-RELEASE.json"),release);
execFileSync(join(root,"runtime/node/node.exe"),[join(root,"scripts/verify-portable-release.js")],{stdio:"inherit",windowsHide:true});
const manifest=[];
function record(folder) { for(const entry of readdirSync(folder,{withFileTypes:true})) { const path=join(folder,entry.name); if(entry.isDirectory()) record(path); else manifest.push({path:relative(root,path).replaceAll("\\","/"),bytes:statSync(path).size,sha256:hash(path)}); } }
record(root);
json(join(root,"MANIFEST-SHA256.json"),{algorithm:"SHA256",files:manifest});
const zip=join(output,`${name}.zip`);
execFileSync("powershell.exe",["-NoProfile","-ExecutionPolicy","Bypass","-File",join(project,"scripts/package-portable-zip.ps1"),"-SourceRoot",root,"-Destination",zip],{stdio:"inherit",windowsHide:true});
json(join(output,`${name}.sha256.json`),{file:basename(zip),bytes:statSync(zip).size,sha256:hash(zip)});
console.log(JSON.stringify({root,zip,zipMB:Math.round(statSync(zip).size/1024/1024),...release},null,2));
