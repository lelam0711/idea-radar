const token = document.querySelector("#token");
const status = document.querySelector("#status");
const reloadButton = document.querySelector("#reload");
document.querySelector("#version").textContent = `v${chrome.runtime.getManifest().version}`;
chrome.storage.local.get("pairingToken").then((value) => { token.value = value.pairingToken ?? ""; if (token.value) ping(); });
document.querySelector("#save").addEventListener("click", async () => show(await chrome.runtime.sendMessage({ type: "SAVE_TOKEN", token: token.value })));
document.querySelector("#local").addEventListener("click", () => chrome.runtime.sendMessage({ type: "OPEN_LOCAL" }));
document.querySelector("#bodong").addEventListener("click", () => chrome.runtime.sendMessage({ type: "OPEN_BODONG" }));
reloadButton.addEventListener("click", () => chrome.runtime.reload());
async function ping() { show(await chrome.runtime.sendMessage({ type: "PING" })); }
function show(result) {
  const compatible = result?.compatible !== false;
  reloadButton.hidden = !(result?.ok && !compatible);
  status.textContent = result?.ok && compatible
    ? `Đã kết nối Idea Radar · v${result.receivedVersion ?? chrome.runtime.getManifest().version}`
    : result?.ok
      ? `Sai phiên bản: đang dùng v${result.receivedVersion ?? chrome.runtime.getManifest().version}, cần v${result.requiredVersion}`
      : (result?.error ?? "Không kết nối được");
  status.className = result?.ok && compatible ? "ok" : "error";
}
