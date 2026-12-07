import { RELEASE_CONFIRMATION, SecureSettingsStore } from "../src/settings/secure-settings-store.js";

if (!process.argv.includes("--confirm-release")) {
  console.error("Release cleanup cancelled. Pass --confirm-release to delete all Idea Radar private data.");
  process.exitCode = 1;
} else {
  const store = new SecureSettingsStore();
  const removed = store.clearAllPrivateData(RELEASE_CONFIRMATION);
  console.log(removed ? "Idea Radar private data deleted for release." : "No Idea Radar private data existed.");
}
