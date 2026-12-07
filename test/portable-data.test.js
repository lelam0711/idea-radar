import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { defaultDataDirectory } from "../src/settings/secure-settings-store.js";

test("portable data location overrides AppData without changing the normal installation",()=>{
  const previous=process.env.IDEA_RADAR_DATA_DIR;
  const local=process.env.LOCALAPPDATA;
  try {
    process.env.IDEA_RADAR_DATA_DIR="portable folder/data";
    delete process.env.LOCALAPPDATA;
    assert.equal(defaultDataDirectory(),resolve("portable folder/data"));
    delete process.env.IDEA_RADAR_DATA_DIR;
    process.env.LOCALAPPDATA="regular app data";
    assert.equal(defaultDataDirectory(),"regular app data\\IdeaRadar");
  } finally {
    if(previous===undefined) delete process.env.IDEA_RADAR_DATA_DIR; else process.env.IDEA_RADAR_DATA_DIR=previous;
    if(local===undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA=local;
  }
});
