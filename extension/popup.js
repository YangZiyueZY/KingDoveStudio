document.getElementById("check").addEventListener("click", async () => {
  const out = document.getElementById("out");
  out.textContent = "测试中…";
  try {
    const data = await chrome.storage.local.get(["kdRpcSecret"]);
    const secret = data.kdRpcSecret || "";
    if (!secret) { out.textContent = "未配置 rpc-secret"; return; }
    const r = await fetch("http://127.0.0.1:6800/jsonrpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "aria2.getVersion", id: "ping", params: ["token:" + secret] }) });
    const j = await r.json();
    out.textContent = JSON.stringify(j, null, 2);
  } catch (e) { out.textContent = "连接失败：" + e.message; }
});
