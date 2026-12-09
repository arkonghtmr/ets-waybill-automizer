const DB_NAME = "ets_waybill_pdf_db";
const DB_VERSION = 1;
const STORE_NAME = "pdfs";

function openPdfDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open error"));
  });
}

async function saveMergedPdfToDb(record) {
  const db = await openPdfDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      // Чистим старые записи старше 2 часов
      const cutoff = Date.now() - 2 * 60 * 60 * 1000;
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          if (cursor.value && cursor.value.createdAt && cursor.value.createdAt < cutoff) {
            cursor.delete();
          }
          cursor.continue();
        }
      };
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("IndexedDB write error"));
    });
  } finally {
    db.close();
  }
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

// Порт передачи объединённого PDF по чанкам из content.js → IndexedDB → print.html
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "ETS_PDF_UPLOAD") return;

  let meta = null;
  const chunks = [];

  port.onMessage.addListener(async (msg) => {
    try {
      if (!msg || !msg.type) return;

      if (msg.type === "INIT") {
        meta = msg.meta || {};
        chunks.length = 0;
        return;
      }

      if (msg.type === "CHUNK" && typeof msg.data === "string") {
        chunks.push(base64ToUint8Array(msg.data));
        return;
      }

      if (msg.type === "COMMIT") {
        const blob = new Blob(chunks, { type: "application/pdf" });
        const id = `pl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        await saveMergedPdfToDb({
          id,
          createdAt: Date.now(),
          blob,
          filename: (meta && meta.filename) || "ЕТС_ПЛ.pdf",
          subtitle: (meta && meta.subtitle) || "",
          docCount: (meta && meta.docCount) || 0,
          pageCount: (meta && meta.pageCount) || 0,
          failedDocs: (meta && meta.failedDocs) || [],
        });

        const autoPrint = msg.autoPrint !== false;
        const url = chrome.runtime.getURL(
          `print.html?id=${encodeURIComponent(id)}${autoPrint ? "&autoprint=1" : ""}`
        );

        await chrome.tabs.create({ url, active: true });
        port.postMessage({ ok: true, id });
      }
    } catch (err) {
      try {
        port.postMessage({ ok: false, error: err.message || String(err) });
      } catch (_) {}
    }
  });
});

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

async function fetchRemoteJsonFile(repo, branch, path, fileName) {
  const cleanPath = String(path || "current").replace(/^\/+|\/+$/g, "");
  const filePath = cleanPath ? `${cleanPath}/${fileName}` : fileName;

  // 1. Сначала пробуем GitHub API (нет 5-минутного кэша raw CDN)
  const apiUrl = `https://api.github.com/repos/${repo}/contents/${filePath}?ref=${encodeURIComponent(branch)}`;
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
  const rawUrl = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/${filePath}?t=${Date.now()}`;
  const rawRes = await fetch(rawUrl, { cache: "no-store" });
  if (!rawRes.ok) {
    throw new Error(`Сервер обновлений вернул HTTP ${rawRes.status}`);
  }
  return await rawRes.json();
}

async function fetchRemoteManifest(repo, branch, path) {
  return fetchRemoteJsonFile(repo, branch, path, "manifest.json");
}

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "ETS_TOGGLE_PANEL" });
  } catch (err) {
    console.warn("ETS extension: unable to reach tab, reload the ETS page once.", err);
  }
});

const notifTabMap = new Map(); // notificationId -> { tabId, windowId }

if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener(async (notifId) => {
    const info = notifTabMap.get(notifId);
    notifTabMap.delete(notifId);
    try {
      chrome.notifications.clear(notifId);
    } catch (_) {}
    if (!info) return;
    try {
      if (info.windowId != null) {
        await chrome.windows.update(info.windowId, { focused: true });
      }
      if (info.tabId != null) {
        await chrome.tabs.update(info.tabId, { active: true });
      }
    } catch (_) {}
  });
}

if (chrome.notifications && chrome.notifications.onClosed) {
  chrome.notifications.onClosed.addListener((notifId) => {
    notifTabMap.delete(notifId);
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === "ETS_SHOW_NOTIFICATION") {
    try {
      if (!chrome.notifications || !chrome.notifications.create) {
        sendResponse({ ok: false, error: "notifications API unavailable" });
        return;
      }
      const id = `ets_done_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const tabId = sender && sender.tab ? sender.tab.id : null;
      const windowId = sender && sender.tab ? sender.tab.windowId : null;
      if (tabId != null) {
        notifTabMap.set(id, { tabId, windowId });
      }
      chrome.notifications.create(
        id,
        {
          type: "basic",
          iconUrl: chrome.runtime.getURL("icon.png"),
          title: String(msg.title || "ЕТС — Автозаполнение ПЛ"),
          message: String(msg.message || "Работа завершена."),
          silent: true, // звук уже проигрывается расширением (мягкий колокольчик)
          priority: 1,
        },
        () => {
          sendResponse({ ok: !chrome.runtime.lastError, id });
        }
      );
      return true;
    } catch (err) {
      sendResponse({ ok: false, error: err.message || String(err) });
      return;
    }
  }

  if (msg.type === "ETS_RELOAD_EXTENSION") {
    sendResponse({ ok: true });
    setTimeout(() => {
      chrome.runtime.reload();
    }, 120);
    return;
  }

  if (msg.type === "ETS_RUN_NATIVE_UPDATE") {
    const repo = normalizeRepo(msg.repo);
    const branch = (msg.branch || "main").trim() || "main";
    const path = (msg.path ?? "current").trim();

    try {
      chrome.runtime.sendNativeMessage(
        "com.ets.waybill_updater",
        { action: "update", repo, branch, path },
        (resp) => {
          if (chrome.runtime.lastError) {
            const errText = chrome.runtime.lastError.message || "Native host error";
            const needsInstall = /not found|specified native messaging host/i.test(errText);
            sendResponse({ ok: false, needsInstall, error: errText });
            return;
          }
          if (!resp || !resp.ok) {
            sendResponse({
              ok: false,
              needsInstall: false,
              error: (resp && resp.error) || "Неизвестная ошибка обновления",
            });
            return;
          }
          sendResponse({ ok: true, version: resp.version || "" });
          // Перезагружаем расширение с обновлёнными файлами на диске
          setTimeout(() => {
            chrome.runtime.reload();
          }, 180);
        }
      );
    } catch (err) {
      sendResponse({ ok: false, needsInstall: true, error: err.message || String(err) });
    }
    return true;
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
        let changelog = null;
        if (hasUpdate) {
          try {
            changelog = await fetchRemoteJsonFile(repo, branch, path, "changelog.json");
          } catch (_) {
            changelog = null;
          }
        }

        sendResponse({
          ok: true,
          localVersion,
          remoteVersion,
          hasUpdate,
          changelog,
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
