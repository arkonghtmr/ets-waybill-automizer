// ============================================================================
// ЕТС — Автозаполнение ПЛ | MAIN-world перехватчик PDF (page_hook.js)
// Работает ТОЛЬКО в момент, когда расширение нажало «Просмотр» на карточке ПЛ.
// В обычной работе пользователя полностью прозрачен.
// ============================================================================
(() => {
  if (window.__ETS_PDF_HOOK_INSTALLED__) return;
  window.__ETS_PDF_HOOK_INSTALLED__ = true;

  const ORIG_CREATE_OBJECT_URL = URL.createObjectURL.bind(URL);
  const ORIG_REVOKE_OBJECT_URL = URL.revokeObjectURL.bind(URL);
  const ORIG_WINDOW_OPEN = window.open.bind(window);
  const ORIG_ANCHOR_CLICK = HTMLAnchorElement.prototype.click;
  const ORIG_FETCH = typeof window.fetch === "function" ? window.fetch.bind(window) : null;
  const ORIG_XHR_OPEN = XMLHttpRequest.prototype.open;
  const ORIG_XHR_SEND = XMLHttpRequest.prototype.send;

  let activeToken = null;
  let deliveredToken = null;
  const blobRegistry = new Map(); // blobUrl -> Blob

  function isPdfBytes(u8) {
    if (!u8 || u8.byteLength < 8) return false;
    const limit = Math.min(u8.byteLength - 5, 1024);
    for (let i = 0; i <= limit; i++) {
      if (
        u8[i] === 0x25 && // %
        u8[i + 1] === 0x50 && // P
        u8[i + 2] === 0x44 && // D
        u8[i + 3] === 0x46 && // F
        u8[i + 4] === 0x2d // -
      ) {
        return true;
      }
    }
    return false;
  }

  function extractFilenameFromDisposition(cd) {
    if (!cd) return "";
    const star = cd.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
    if (star) {
      try {
        return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
      } catch (_) {}
    }
    const plain = cd.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
    return plain ? plain[1].trim() : "";
  }

  function emitBufferForToken(token, buf, sourceUrl, filename, mimeType) {
    if (!token || token !== activeToken || deliveredToken === token) return false;
    const u8 = new Uint8Array(buf);
    if (!isPdfBytes(u8)) return false;
    if (token !== activeToken || deliveredToken === token) return false;

    deliveredToken = token;
    window.postMessage(
      {
        __etsHook: true,
        type: "ETS_PDF_CAPTURED",
        token,
        sourceUrl: String(sourceUrl || ""),
        filename: String(filename || ""),
        mimeType: String(mimeType || "application/pdf"),
        buffer: buf,
      },
      window.location.origin,
      [buf]
    );
    return true;
  }

  async function emitBlobForToken(token, blob, sourceUrl, filename) {
    if (!token || token !== activeToken || deliveredToken === token) return false;
    try {
      const buf = await blob.arrayBuffer();
      return emitBufferForToken(token, buf, sourceUrl, filename, blob.type || "application/pdf");
    } catch (err) {
      if (token === activeToken && deliveredToken !== token) {
        window.postMessage(
          {
            __etsHook: true,
            type: "ETS_PDF_ERROR",
            token,
            error: err && err.message ? err.message : String(err),
          },
          window.location.origin
        );
      }
      return false;
    }
  }

  async function captureFromUrl(token, rawUrl, hintFilename) {
    if (!token || token !== activeToken || deliveredToken === token) return;
    const url = String(rawUrl || "").trim();
    if (!url || url === "about:blank") return;

    if (blobRegistry.has(url)) {
      const blob = blobRegistry.get(url);
      const ok = await emitBlobForToken(token, blob, url, hintFilename);
      if (ok) return;
    }

    try {
      const fetchFn = ORIG_FETCH || window.fetch.bind(window);
      const resp = await fetchFn(url, { credentials: "include" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const cdName = extractFilenameFromDisposition(resp.headers.get("content-disposition"));
      const blob = await resp.blob();
      await emitBlobForToken(token, blob, url, hintFilename || cdName);
    } catch (err) {
      if (token === activeToken && deliveredToken !== token) {
        window.postMessage(
          {
            __etsHook: true,
            type: "ETS_PDF_ERROR",
            token,
            error: `Не удалось прочитать PDF (${err && err.message ? err.message : String(err)})`,
          },
          window.location.origin
        );
      }
    }
  }

  function createStubWindow(token, initialUrl) {
    let currentHref = String(initialUrl || "about:blank");
    const locObj = {
      get href() {
        return currentHref;
      },
      set href(val) {
        currentHref = String(val || "");
        captureFromUrl(token, currentHref, "");
      },
      assign(val) {
        currentHref = String(val || "");
        captureFromUrl(token, currentHref, "");
      },
      replace(val) {
        currentHref = String(val || "");
        captureFromUrl(token, currentHref, "");
      },
      toString() {
        return currentHref;
      },
    };

    return {
      closed: false,
      opener: window,
      focus() {},
      blur() {},
      close() {
        this.closed = true;
      },
      print() {},
      get location() {
        return locObj;
      },
      set location(val) {
        locObj.href = val;
      },
      document: {
        title: "",
        open() {},
        write() {},
        close() {},
      },
    };
  }

  // 1. Перехват URL.createObjectURL
  URL.createObjectURL = function (obj) {
    const url = ORIG_CREATE_OBJECT_URL(obj);
    const token = activeToken;
    if (token && obj instanceof Blob) {
      blobRegistry.set(url, obj);
      setTimeout(() => {
        if (activeToken === token && deliveredToken !== token) {
          emitBlobForToken(token, obj, url, "");
        }
      }, 250);
    }
    return url;
  };

  // Задержка отзыва blob: URL во время захвата
  URL.revokeObjectURL = function (url) {
    if (blobRegistry.has(url)) {
      setTimeout(() => {
        blobRegistry.delete(url);
        try {
          ORIG_REVOKE_OBJECT_URL(url);
        } catch (_) {}
      }, 5000);
      return;
    }
    return ORIG_REVOKE_OBJECT_URL(url);
  };

  // 2. Перехват window.open (только при активном захвате — не плодит вкладки)
  window.open = function (url, target, features) {
    const token = activeToken;
    if (!token) {
      return ORIG_WINDOW_OPEN(url, target, features);
    }
    const urlStr = url == null ? "" : String(url).trim();
    if (!urlStr || urlStr === "about:blank") {
      return createStubWindow(token, urlStr);
    }
    captureFromUrl(token, urlStr, "");
    return createStubWindow(token, urlStr);
  };

  // 3. Перехват программного клика по <a href="blob:..." / download>
  // Отдельные путёвки не скачиваем в «Загрузки» — собираем в память для одного итогового PDF
  HTMLAnchorElement.prototype.click = function () {
    const token = activeToken;
    if (token) {
      const href = this.getAttribute("href") || this.href || "";
      const dlName = this.getAttribute("download") || "";
      if (href.startsWith("blob:") || this.hasAttribute("download") || /\.pdf(\?|$)/i.test(href)) {
        captureFromUrl(token, href, dlName);
        return;
      }
    }
    return ORIG_ANCHOR_CLICK.call(this);
  };

  // 4. Резервный перехват fetch-ответов с PDF (только при активном захвате)
  if (ORIG_FETCH) {
    window.fetch = function (...args) {
      const token = activeToken;
      const promise = ORIG_FETCH(...args);
      if (token && deliveredToken !== token) {
        promise
          .then((resp) => {
            if (!resp || !resp.ok || activeToken !== token || deliveredToken === token) return;
            const ct = (resp.headers.get("content-type") || "").toLowerCase();
            const cd = resp.headers.get("content-disposition") || "";
            const fname = extractFilenameFromDisposition(cd);
            if (/pdf|octet-stream/.test(ct) || /\.pdf$/i.test(fname)) {
              resp
                .clone()
                .blob()
                .then((blob) => {
                  emitBlobForToken(token, blob, resp.url || "", fname);
                })
                .catch(() => {});
            }
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // 5. Резервный перехват XMLHttpRequest (на случай, если ЕТС качает PDF через XHR/axios)
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__etsUrl = String(url || "");
    return ORIG_XHR_OPEN.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const token = activeToken;
    if (token && deliveredToken !== token) {
      this.addEventListener("load", () => {
        try {
          if (activeToken !== token || deliveredToken === token) return;
          if (this.status < 200 || this.status >= 300) return;
          const ct = String(this.getResponseHeader("content-type") || "").toLowerCase();
          const cd = String(this.getResponseHeader("content-disposition") || "");
          const fname = extractFilenameFromDisposition(cd);
          if (!/pdf|octet-stream/.test(ct) && !/\.pdf$/i.test(fname)) return;

          if (this.response instanceof Blob) {
            emitBlobForToken(token, this.response, this.responseURL || this.__etsUrl || "", fname);
          } else if (this.response instanceof ArrayBuffer) {
            emitBufferForToken(
              token,
              this.response.slice(0),
              this.responseURL || this.__etsUrl || "",
              fname,
              "application/pdf"
            );
          }
        } catch (_) {}
      });
    }
    return ORIG_XHR_SEND.apply(this, args);
  };

  // Управление режимом захвата из content.js
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const data = event.data;
    if (!data || !data.__etsCmd) return;

    if (data.type === "ETS_CAPTURE_START") {
      activeToken = data.token || null;
      deliveredToken = null;
      blobRegistry.clear();
    } else if (data.type === "ETS_CAPTURE_STOP") {
      if (!data.token || data.token === activeToken) {
        activeToken = null;
      }
    }
  });
})();
