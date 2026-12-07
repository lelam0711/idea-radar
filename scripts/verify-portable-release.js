import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";

const root=fileURLToPath(new URL("../",import.meta.url));
const release=JSON.parse(readFileSync(join(root,"PORTABLE-RELEASE.json"),"utf8"));
const temp=mkdtempSync(join(tmpdir(),"Idea Radar portable verify "));
const testData=join(temp,"data");
cpSync(join(root,"data"),testData,{recursive:true});
const python=join(root,"runtime/python/python.exe");
const runtime=execFileSync(python,["-I","-B","-c","import sys,ssl,ctypes,sqlite3,requests,selenium,trio,socks,cffi; from selenium.webdriver.common.selenium_manager import SeleniumManager; print(sys.version.split()[0]); print(SeleniumManager()._get_binary())"],{cwd:temp,env:{...process.env,PYTHONHOME:join(root,"runtime/python"),PYTHONNOUSERSITE:"1"},encoding:"utf8",windowsHide:true});
assert.match(runtime,new RegExp(release.pythonVersion.replaceAll(".","\\.")));
assert.match(runtime,/selenium-manager\.exe/);
for(const file of ["vision-settings.json","workflow-settings.json","bodong-bridge/jobs.json","etsy-spy/scan-jobs.json","etsy-spy/schedules.json"]) assert.equal(existsSync(join(testData,file)),false,`Unwanted migrated data: ${file}`);
const env={...process.env,IDEA_RADAR_DATA_DIR:testData,LOCALAPPDATA:join(temp,"do-not-use"),PORT:"0",HOST:"127.0.0.1",PATH:`${join(root,"runtime/python")};${process.env.PATH}`};
const code=`const {server}=await import(${JSON.stringify(new URL("../src/api/server.js",import.meta.url).href)});server.listen(0,'127.0.0.1',()=>console.log('PORT='+server.address().port));`;
const child=spawn(join(root,"runtime/node/node.exe"),["--input-type=module","-e",code],{env,cwd:temp,windowsHide:true,stdio:["ignore","pipe","pipe"]});
let output="",errors="";
child.stdout.on("data",chunk=>{output+=chunk}); child.stderr.on("data",chunk=>{errors+=chunk});
try {
  const deadline=Date.now()+15000;
  while(!/PORT=(\d+)/.test(output)) { if(child.exitCode!==null) throw new Error(errors||"Portable server exited"); if(Date.now()>deadline) throw new Error("Portable server startup timed out"); await new Promise(r=>setTimeout(r,100)); }
  const base=`http://127.0.0.1:${output.match(/PORT=(\d+)/)[1]}`;
  const get=async(path)=>{const response=await fetch(base+path); assert.ok(response.ok,`${path}: ${response.status}`);return response.json()};
  assert.equal((await get("/health")).status,"ok");
  const library=await get("/v1/etsy/library");
  assert.equal(library.shops.length,release.data.shops);
  assert.equal(library.listings.length,release.data.listings);
  assert.equal((await get("/v1/runs")).runs.length,release.data.runs);
  assert.equal((await get("/v1/bodong/bridge")).hasActiveWork,false);
  assert.equal((await get("/v1/etsy/jobs/latest")).job,null);
  assert.deepEqual((await get("/v1/etsy/schedules")).schedules,[]);
  const config=await get("/v1/ai/config");
  assert.equal(Boolean(config.configured),false);
  const index=JSON.parse(readFileSync(join(testData,"runs/index.json"),"utf8"));
  for(const run of index.runs) {
    const saved=JSON.parse(readFileSync(join(testData,"runs",run.runId+".json"),"utf8"));
    assert.equal(saved.data.promptLab,undefined);
  }
  assert.equal(existsSync(join(env.LOCALAPPDATA,"IdeaRadar")),false,"Must not write to machine AppData");
  console.log(`Portable smoke test PASS: Python ${release.pythonVersion}, Node ${release.nodeVersion}, ${release.data.runs} runs, ${library.shops.length} shops, ${library.listings.length} listings, no historical jobs/keys/queues.`);
} finally {
  if(child.exitCode===null) {child.kill(); await once(child,"close");}
  // This directory was created by this verifier and contains only its private copy.
  const target=resolve(temp);
  if(!target.startsWith(resolve(tmpdir())+"\\") || !target.includes("Idea Radar portable verify ")) throw new Error("Unsafe test cleanup path");
  rmSync(target,{recursive:true,force:true});
}
