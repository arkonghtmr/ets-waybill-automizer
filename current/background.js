function compareVersions(a, b) {
  const pa = String(a || "0").replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b || "0").replace(/^v/i, "").split(".").map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function normalizeRepo(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const m = s.match(/github\.com\/([^/\s]+\/[^/\s#?]+)/i);
  const repo = m ? m[1] : s;
  return repo.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
}

async function fetchRemoteManifest(repo, branch, path) {
  const cleanPath = String(path || "current").replace(/^\/+|\/+$/g, "");
  const manifestPath = cleanPath ? `${cleanPath}/manifest.json` : "manifest.json";

  // 1. Сначала пробуем GitHub API (нет 5-минутного кэша raw CDN)
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${manifestPath}?ref=${encodeURIComponent(branch)}`;
  try {
    const res = await fetch(apiUrl, {
      cache: "no-store",
      headers: { Accept: "application/vnd.github.raw+json" },
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (_) {}

  // 2. Резерв: raw.githubusercontent.com
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${manifestPath}?t=${Date.now()}`;
  const rawRes = await fetch(rawUrl, { cache: "no-store" });
  if (!rawRes.ok) {
    throw new Error(`GitHub вернул HTTP ${rawRes.status} (проверьте репозиторий, ветку и что он публичный)`);
  }
  return await rawRes.json();
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "ETS_TOGGLE_PANEL" });
  } catch (err) {
    console.warn("ETS extension: unable to reach tab, reload the ETS page once.", err);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "ETS_RELOAD_EXTENSION") {
    sendResponse({ ok: true });
    setTimeout(() => {
      chrome.runtime.reload();
    }, 120);
    return;
  }

  if (msg.type === "ETS_CHECK_UPDATE") {
    (async () => {
      try {
        const localVersion = chrome.runtime.getManifest().version;
        const repo = normalizeRepo(msg.repo);
        const branch = (msg.branch || "main").trim() || "main";
        const path = (msg.path ?? "current").trim();

        if (!repo || !repo.includes("/")) {
          sendResponse({
            ok: false,
            error: "Укажите GitHub-репозиторий в формате логин/репозиторий",
            localVersion,
          });
          return;
        }

        const remoteManifest = await fetchRemoteManifest(repo, branch, path);
        const remoteVersion = remoteManifest.version || "0.0.0";
        const hasUpdate = compareVersions(remoteVersion, localVersion) > 0;

        sendResponse({
          ok: true,
          localVersion,
          remoteVersion,
          hasUpdate,
          repo,
          branch,
          zipUrl: `https://github.com/${repo}/archive/refs/heads/${encodeURIComponent(branch)}.zip`,
          repoUrl: `https://github.com/${repo}`,
        });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err.message || String(err),
          localVersion: chrome.runtime.getManifest().version,
        });
      }
    })();
    return true; // асинхронный sendResponse
  }
});
