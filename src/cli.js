import fs from "node:fs/promises";
import { CandidateEngine } from "./engine/candidate-engine.js";

const requestPath = process.argv[2];
if (!requestPath) {
  console.error("Usage: node src/cli.js <request.json>");
  process.exitCode = 1;
} else {
  const request = JSON.parse(await fs.readFile(requestPath, "utf8"));
  const result = await new CandidateEngine().discover(request);
  console.log(JSON.stringify(result, null, 2));
}
