import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CANDIDATE_FILTER_PROFILES, resolveCandidateFilterProfile } from "../src/marketplace/candidate-filter-profiles.js";

test("candidate profile menus retain useful matching filters and migrate removed selections", () => {
  const expected = ["balanced", "focused", "exact_phrase", "potential_50_plus", "potential_standard", "potential_strict"];
  assert.deepEqual(Object.keys(CANDIDATE_FILTER_PROFILES), expected);
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  for (const id of ["filter-profile", "direct-filter-profile"]) {
    const options = html.match(new RegExp(`<select id="${id}">(.*?)</select>`, "s"))[1];
    assert.deepEqual([...options.matchAll(/value="([^"]+)"/g)].map((match) => match[1]), expected);
  }
  for (const old of ["broad", "core_niche"]) assert.equal(resolveCandidateFilterProfile(old).id, "balanced");
});

test("actual shipped B/C rules pass Python threshold, unknown-data and lower-bound checks", () => {
  const result = spawnSync("python", ["-c", `
import sys,json
sys.path.insert(0,'collector')
from amazon_merch_collector import Candidate, passes_market_profile, market_filter_failures
p=json.load(sys.stdin)
c=Candidate('A','u','i','oi','Cat T-Shirt','B',1,'cat',1,True,15.01,None,50,None,None,None,None,[])
for key in ('potential_standard','potential_strict'):
    profile=p[key]
    for count,relation in [(999,'eq'),(1000,'eq'),(1001,'eq'),(None,'eq'),(1000,'gt'),(500,'gt'),(1000,'gte'),(999,'gt')]:
        c.directCompetitorCount=count
        c.directCompetitorCountRelation=relation
        expected=(count in (999,1000) and relation=='eq') if key=='potential_standard' else (count in (1000,1001) or (count==999 and relation=='gt'))
        assert passes_market_profile(c,profile,True)==expected,(key,count,relation)
        assert (not market_filter_failures(c,profile,True))==expected,(key,count,relation)
    c.directCompetitorCount=999 if key=='potential_standard' else 1001
    c.directCompetitorCountRelation='eq'
    for price,sales in [(15,50),(None,50),(19.99,49),(19.99,None)]:
        c.price,c.sales30d=price,sales
        assert not passes_market_profile(c,profile,True)
    c.price,c.sales30d=15.01,50
    c.reviewCount,c.rating=10000,1
    assert passes_market_profile(c,profile,True)
print('B/C threshold checks passed')
`], { cwd: fileURLToPath(new URL("../", import.meta.url)), input: JSON.stringify(CANDIDATE_FILTER_PROFILES), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /checks passed/);
});

test("renamed 50+ profiles retain stable IDs and match both menu labels", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  for (const [id, symbol] of [["potential_standard", "≤"], ["potential_strict", "≥"]]) {
    const profile = CANDIDATE_FILTER_PROFILES[id];
    const expected = `50+ · Giá > $15 · sales ≥ 50/30 days · exact-title ${symbol} 1000`;
    assert.equal(profile.id, id);
    assert.equal(profile.label, expected);
    const labels = [...html.matchAll(new RegExp(`<option value="${id}">(.*?)</option>`, "g"))].map((match) => match[1].replaceAll("&gt;", ">"));
    assert.deepEqual(labels, [expected, expected]);
  }
});

test("offline matching audit confirms useful focused and phrase behavior, not semantic inference", () => {
  const result = spawnSync("python", ["-c", `
import sys,json
sys.path.insert(0,'collector')
from amazon_merch_collector import matches_query
p=json.load(sys.stdin)
def hit(profile,query,title,brand=''):
    return matches_query(query,title,brand,p[profile],query)
assert hit('balanced','retro astronaut space cat shirt','Astronaut Cat T-Shirt')
assert not hit('focused','retro astronaut space cat shirt','Astronaut Cat T-Shirt')
assert hit('focused','retro astronaut space cat shirt','Retro Space Cat T-Shirt')
assert hit('balanced','i screw i nut i bolt','I Bolt I Nut I Screw T-Shirt')
assert not hit('exact_phrase','i screw i nut i bolt','I Bolt I Nut I Screw T-Shirt')
assert hit('exact_phrase','i screw i nut i bolt','I Screw, I Nut, I Bolt T-Shirt')
assert not hit('exact_phrase','cat','Scatter T-Shirt')
assert not hit('exact_phrase','silly goose','Silly','Goose')
print('Matching audit passed')
`], { cwd: fileURLToPath(new URL("../", import.meta.url)), input: JSON.stringify(CANDIDATE_FILTER_PROFILES), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
