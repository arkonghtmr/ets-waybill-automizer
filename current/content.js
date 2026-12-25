(() => {
  if (window.__ETS_AUTO_EXTENSION_LOADED__) return;
  window.__ETS_AUTO_EXTENSION_LOADED__ = true;

  const STORAGE_KEY_GARAGES = "ets_auto_garages_v1";
  const STORAGE_KEY_OPTS = "ets_auto_opts_v1";
  const STORAGE_KEY_GH = "ets_auto_gh_v1";
  const STORAGE_KEY_THEME = "ets_auto_theme_v1";
  const STORAGE_KEY_LAYOUT = "ets_auto_layout_v1";
  const SESSION_KEY_BANNER_DISMISSED = "ets_auto_upd_banner_dismissed_v1";
  const DATE_RE = /\b(\d{2}\.\d{2}\.\d{4})\b/;
  const MAX_VEHICLES = 100;
  const DEFAULT_DELAY_MS = 850;
  const CLOSE_PL_TEST_NO_CONFIRM = false; // При true — принудительно без нажатия «Да» (при false — работает по галочке «Тестовый режим»)
  const DEFAULT_OWN_NEEDS_GARAGES = [
    "10242", "10634", "10687", "11090", "11226", "13187", "13256",
    "9099", "9137", "9279", "9318", "9319", "9863", "9871", "10386", "6164", "4783",
  ];
  const CURRENT_VERSION =
    typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
      ? chrome.runtime.getManifest().version
      : "2.0.3";

  let isRunning = false;
  let stopRequested = false;
  let dryRunContinueResolver = null;
  let logLines = [];
  let activeTab = "pl"; // "pl" | "tasks" | "settings"
  let prevWorkTab = "pl";
  let layoutMode = "classic"; // "classic" | "wizard"
  let wizardOpenStep = 1;
  const wizardDoneSteps = new Set();
  let updateCheckedOnce = false;
  let updateAvailable = false;
  let updateBannerDismissed = (() => {
    try {
      return sessionStorage.getItem(SESSION_KEY_BANNER_DISMISSED) === "1";
    } catch (_) {
      return false;
    }
  })();

  function dismissUpdateBanner() {
    updateBannerDismissed = true;
    try {
      sessionStorage.setItem(SESSION_KEY_BANNER_DISMISSED, "1");
    } catch (_) {}
    const banner = document.getElementById("ets-update-banner");
    if (banner) banner.classList.remove("visible");
  }
  let ghConfigCache = { repo: "arkonghtmr/ets-waybill-automizer", branch: "main", path: "current" };

  // ---------------------------------------------------------------------------
  // Утилиты DOM и React
  // ---------------------------------------------------------------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function normalizeTime(raw, fallback) {
    const s = (raw || "").trim();
    const m = s.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return fallback;
    return `${pad2(parseInt(m[1], 10))}:${m[2]}`;
  }

  function addDaysToRuDate(ddmmyyyy, offsetDays) {
    const [dd, mm, yyyy] = ddmmyyyy.split(".").map(Number);
    const dt = new Date(yyyy, mm - 1, dd + offsetDays);
    return `${pad2(dt.getDate())}.${pad2(dt.getMonth() + 1)}.${dt.getFullYear()}`;
  }

  function isoDateToRu(isoDate) {
    const m = (isoDate || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return "";
    return `${m[3]}.${m[2]}.${m[1]}`;
  }

  function todayIso(offsetDays = 0) {
    const dt = new Date();
    dt.setDate(dt.getDate() + offsetDays);
    return `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`;
  }

  function resolveWaybillDate(openingDate, mode, customIsoDate, fieldLabel) {
    if (mode === "same") return openingDate;
    if (mode === "next") return addDaysToRuDate(openingDate, 1);
    if (mode === "prev") return addDaysToRuDate(openingDate, -1);
    if (mode === "custom") {
      const ru = isoDateToRu(customIsoDate);
      if (!ru) {
        throw new Error(`Не выбрана дата в поле «${fieldLabel}» (режим «Своя дата»).`);
      }
      return ru;
    }
    return openingDate;
  }

  function formatDateModeLabel(mode, customIsoDate) {
    if (mode === "next") return "след. день (+1)";
    if (mode === "prev") return "пред. день (-1)";
    if (mode === "custom") return isoDateToRu(customIsoDate) || "своя дата";
    return "день открытия";
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function setReactInputValue(el, value) {
    const proto =
      el instanceof HTMLTextAreaElement
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function triggerMouseClick(el) {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
    el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  }

  async function waitFor(fn, timeoutMs = 15000, intervalMs = 150) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      const res = fn();
      if (res) return res;
      await sleep(intervalMs);
    }
    return null;
  }

  async function waitUntilNotLoading(timeoutMs = 45000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      const loader = document.getElementById("loadingOverlay");
      if (!loader || !isVisible(loader)) return;
      await sleep(150);
    }
  }

  function findButtonByText(root, exactText) {
    const buttons = root.querySelectorAll("button");
    for (const b of buttons) {
      if ((b.textContent || "").trim() === exactText && isVisible(b)) return b;
    }
    return null;
  }

  function findModal() {
    const real = document.getElementById("modal-waybill");
    if (real && isVisible(real)) return real;
    const dialogs = document.querySelectorAll("[role='dialog'], .modal, .modal-dialog");
    for (const d of dialogs) {
      if (d.id === "ets-auto-panel") continue;
      if (/путевой лист/i.test(d.textContent || "") && isVisible(d)) return d;
    }
    return null;
  }

  function findInputByIdOrLabel(root, id, labelText) {
    if (id) {
      const byId = root.querySelector(`#${CSS.escape(id)}`);
      if (byId) return byId;
    }
    // 1. По <label for="..."> (сначала дешёвая проверка текста, затем isVisible)
    const labels = root.querySelectorAll("label, span, div");
    for (const el of labels) {
      const ownText = el.textContent ? el.textContent.trim() : "";
      if (ownText !== labelText) continue;
      if (!isVisible(el)) continue;

      if (el.tagName === "LABEL" && el.htmlFor) {
        const target = root.querySelector(`#${CSS.escape(el.htmlFor)}`);
        if (target) return target;
      }
      const parentDiv = el.closest(".form-group, .field-group, .SingleUiElementWrapperStyled-sc-1n9ol0s-0, div");
      if (parentDiv) {
        const inp = parentDiv.querySelector("input");
        if (inp) return inp;
      }
    }
    return null;
  }

  function findVisibleInputsByLabelPrefix(root, prefix) {
    const candidates = root.querySelectorAll("label, span, div");
    const results = [];
    const seenInputs = new Set();

    for (const el of candidates) {
      const text = (el.textContent || "").trim();
      if (!text.startsWith(prefix)) continue;
      // Берём максимально глубокий элемент с нужным текстом (например <span> внутри <label>)
      let hasChildWithSameText = false;
      for (const ch of el.children) {
        if ((ch.textContent || "").trim().startsWith(prefix)) {
          hasChildWithSameText = true;
          break;
        }
      }
      if (hasChildWithSameText) continue;
      if (!isVisible(el)) continue;

      let inp = null;
      const lbl = el.closest("label");
      if (lbl && lbl.htmlFor) {
        inp = root.querySelector(`#${CSS.escape(lbl.htmlFor)}`);
      }
      if (!inp) {
        const group =
          el.closest(".form-group") ||
          el.closest(".field-group") ||
          el.closest("[class*='SingleUiElementWrapper']") ||
          el.parentElement?.parentElement;
        if (group) {
          inp = group.querySelector("input");
        }
      }
      if (inp && isVisible(inp) && !seenInputs.has(inp)) {
        seenInputs.add(inp);
        results.push({ label: text, input: inp });
      }
    }
    return results;
  }

  async function fillAntDateInput(inp, value) {
    inp.scrollIntoView({ block: "center" });
    inp.focus();
    triggerMouseClick(inp);
    await sleep(100);

    setReactInputValue(inp, "");
    await sleep(50);
    setReactInputValue(inp, value);
    await sleep(120);

    // В Ant Design DatePicker Enter подтверждает дату
    inp.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      })
    );
    inp.dispatchEvent(
      new KeyboardEvent("keyup", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
      })
    );
    await sleep(150);

    // Если открылся выпадающий календарь с кнопкой OK — нажимаем её
    const okButtons = Array.from(
      document.querySelectorAll(".ant-picker-dropdown:not(.ant-picker-dropdown-hidden) .ant-picker-ok button")
    );
    const visibleOk = okButtons.find((b) => isVisible(b) && !b.disabled);
    if (visibleOk) {
      visibleOk.click();
      await sleep(150);
    }

    inp.dispatchEvent(new Event("blur", { bubbles: true }));
    await sleep(100);
  }

  async function fillNumberInput(inp, value) {
    inp.scrollIntoView({ block: "center" });
    inp.focus();
    setReactInputValue(inp, value);
    await sleep(80);
    inp.dispatchEvent(new Event("blur", { bubbles: true }));
    await sleep(60);
  }

  // ---------------------------------------------------------------------------
  // Операции в журнале путевых листов ЕТС
  // ---------------------------------------------------------------------------

  function findEtsFilterToggleButton() {
    const byId = document.getElementById("toggleFilterBtn");
    if (byId && isVisible(byId)) return byId;

    const allBtns = document.querySelectorAll("button");
    for (const b of allBtns) {
      if (b.closest("#ets-auto-panel")) continue;
      const meta = `${b.id || ""} ${b.title || ""} ${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`;
      if (/filter|фильтр/i.test(meta) && isVisible(b)) return b;
    }

    for (const b of allBtns) {
      if (b.closest("#ets-auto-panel")) continue;
      if (b.querySelector("[class*='filter' i], .glyphicon-filter") && isVisible(b)) return b;
    }

    let createBtn = null;
    for (const b of allBtns) {
      if (b.closest("#ets-auto-panel")) continue;
      if (/^\+?\s*создать/i.test((b.textContent || "").trim()) && isVisible(b)) {
        createBtn = b;
        break;
      }
    }
    if (createBtn) {
      let prev = createBtn.previousElementSibling;
      if (prev && prev.tagName === "BUTTON" && isVisible(prev)) return prev;
      if (prev) {
        const innerBtn = prev.querySelector("button");
        if (innerBtn && isVisible(innerBtn)) return innerBtn;
      }
      const parentPrev = createBtn.parentElement && createBtn.parentElement.previousElementSibling;
      if (parentPrev) {
        const innerBtn = parentPrev.tagName === "BUTTON" ? parentPrev : parentPrev.querySelector("button");
        if (innerBtn && isVisible(innerBtn)) return innerBtn;
      }
    }
    return null;
  }

  async function ensureFilterPanelOpen() {
    await waitUntilNotLoading();
    if (findButtonByText(document, "Применить") || findFilterContainerByLabel("Гаражный номер")) {
      return;
    }
    const toggleBtn = findEtsFilterToggleButton();
    if (toggleBtn) {
      toggleBtn.click();
      await waitFor(
        () => findButtonByText(document, "Применить") || findFilterContainerByLabel("Гаражный номер"),
        6000,
        150
      );
      await waitUntilNotLoading();
      await sleep(250);
    }
  }

  async function resetFilters() {
    await waitUntilNotLoading();
    const resetBtn = findButtonByText(document, "Сброс");
    if (resetBtn && !resetBtn.disabled) {
      resetBtn.click();
      await sleep(300);
      await waitUntilNotLoading();
      await sleep(300);
    }
  }

  function findFilterContainerByLabel(labelText) {
    if (labelText === "Гаражный номер") {
      const realWb = document.getElementById("filter_r:waybills_p:garage_number-container");
      if (realWb && isVisible(realWb)) return realWb;
      const mock = document.getElementById("garageSelectBox");
      if (mock && isVisible(mock)) return mock;
    }

    const titles = [];
    const spanLabels = document.querySelectorAll("span, label");
    for (const s of spanLabels) {
      if ((s.textContent || "").trim() !== labelText) continue;
      if (s.closest("#ets-auto-panel")) continue;
      if (isVisible(s)) titles.push(s);
    }

    for (const lbl of titles) {
      const wrapper =
        lbl.closest("label") ||
        lbl.closest("[class*='EtsFilterContainer']") ||
        lbl.closest(".field-group") ||
        lbl.parentElement;
      if (wrapper) {
        const rs = wrapper.querySelector(".react-select, .rselect");
        if (rs && isVisible(rs)) return rs;
      }
      if (wrapper && wrapper.parentElement) {
        const rs = wrapper.parentElement.querySelector(".react-select, .rselect");
        if (rs && isVisible(rs)) return rs;
      }
    }
    return null;
  }

  function getGarageFilterContainer() {
    return findFilterContainerByLabel("Гаражный номер");
  }

  async function selectOptionInReactSelect(container, value, exactOnly = false) {
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exactRe = new RegExp(`^\\s*${escaped}\\s*$`, "i");
    const wordRe = new RegExp(`\\b${escaped}\\b`, "i");

    // Проверяем, не добавлено ли уже это значение в мультиселект
    const existingTags = Array.from(
      container.querySelectorAll(".react-select__multi-value__label")
    );
    if (existingTags.some((t) => exactRe.test(t.textContent || ""))) {
      return "already";
    }

    const control = container.querySelector(".react-select__control") || container;
    triggerMouseClick(control);
    await sleep(120);

    const input = container.querySelector("input");
    if (!input) {
      throw new Error("Не найден input внутри выпадающего списка фильтра.");
    }
    input.focus();
    setReactInputValue(input, value);

    const option = await waitFor(() => {
      const opts = Array.from(
        document.querySelectorAll(
          ".react-select__option, [role='option'], .rselect-option, [id*='-option-']"
        )
      ).filter((o) => isVisible(o) && !o.closest("#ets-auto-panel"));

      const exact = opts.find((o) => exactRe.test(o.textContent || ""));
      if (exact) return exact;
      if (exactOnly) return null;
      return opts.find((o) => wordRe.test(o.textContent || "")) || null;
    }, 3500, 120);

    if (!option) {
      setReactInputValue(input, "");
      await sleep(80);
      return "not_found";
    }

    triggerMouseClick(option);
    await sleep(180);
    return "added";
  }

  async function filterByGarage(garage) {
    await ensureFilterPanelOpen();
    await resetFilters();

    const container = getGarageFilterContainer();
    if (!container) {
      throw new Error("Не найдено поле фильтра «Гаражный номер». Откройте «Журнал путевых листов».");
    }

    // Если в фильтре уже остался тег — удаляем
    const clearBtns = container.querySelectorAll(
      ".react-select__clear-indicator, .react-select__multi-value__remove, #clearGarageBtn"
    );
    clearBtns.forEach((b) => {
      if (isVisible(b)) triggerMouseClick(b);
    });
    await sleep(150);

    const control = container.querySelector(".react-select__control") || container;
    triggerMouseClick(control);
    await sleep(150);

    const input = container.querySelector("input");
    if (!input) {
      throw new Error("Не найден input внутри фильтра «Гаражный номер».");
    }
    input.focus();
    setReactInputValue(input, garage);

    const exactRe = new RegExp(`^\\s*${garage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
    const wordRe = new RegExp(`\\b${garage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);

    const option = await waitFor(() => {
      const opts = Array.from(
        document.querySelectorAll(
          ".react-select__option, [role='option'], .rselect-option, [id*='-option-']"
        )
      ).filter((o) => isVisible(o) && !o.closest("#ets-auto-panel"));

      const exact = opts.find((o) => exactRe.test(o.textContent || ""));
      if (exact) return exact;
      return opts.find((o) => wordRe.test(o.textContent || "")) || null;
    }, 4500, 150);

    if (!option) {
      // Закрываем пустой выпадающий список
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return false;
    }

    triggerMouseClick(option);
    await sleep(250);

    const applyBtn =
      document.querySelector("button#submit") || findButtonByText(document, "Применить");
    if (!applyBtn) {
      throw new Error("Не найдена кнопка «Применить» в фильтре.");
    }
    applyBtn.click();

    await sleep(400);
    await waitUntilNotLoading();
    await sleep(500);
    return true;
  }

  function findActiveRows() {
    const rows = Array.from(document.querySelectorAll("tbody tr")).filter(
      (r) => !r.closest("#ets-auto-panel") && isVisible(r)
    );
    return rows.filter((tr) => {
      const tds = Array.from(tr.querySelectorAll("td"));
      return tds.some((td) => (td.textContent || "").trim() === "Активен");
    });
  }

  function extractWaybillNumber(row) {
    const byId = row.querySelector("td[id$='.number'], td.col-number");
    if (byId) return (byId.textContent || "").trim();
    const tds = Array.from(row.querySelectorAll("td"));
    for (const td of tds) {
      const t = (td.textContent || "").trim();
      if (/^\d{5,10}$/.test(t)) return t;
    }
    return "";
  }

  async function openWaybillFromRow(row) {
    await waitUntilNotLoading();
    row.scrollIntoView({ block: "center" });
    row.dispatchEvent(
      new MouseEvent("dblclick", { bubbles: true, cancelable: true, view: window })
    );
    await sleep(400);
    await waitUntilNotLoading();

    let modal = await waitFor(findModal, 6000, 200);
    if (modal) return modal;

    // Резервный способ: выбрать строку и нажать «Просмотреть»
    row.click();
    await sleep(200);
    const viewBtn =
      document.getElementById("Waybills_open-update-form") ||
      findButtonByText(document, "Просмотреть");
    if (viewBtn && !viewBtn.disabled) {
      viewBtn.click();
      await sleep(300);
      await waitUntilNotLoading();
      modal = await waitFor(findModal, 25000, 200);
      if (modal) return modal;
    }
    throw new Error("Не удалось открыть окно путевого листа.");
  }

  function findConfirmCloseYesButton() {
    const confirmRe = /закрыть карточку пл|не сохраненные|несохраненные|без сохранения|выйти/i;
    const dialogRoots = document.querySelectorAll("#prompt, [role='dialog'], [role='alertdialog'], .modal, .ant-modal");
    let hasConfirmText = false;
    for (const r of dialogRoots) {
      if (r.id === "ets-auto-panel" || r.id === "modal-waybill") continue;
      if (confirmRe.test(r.textContent || "")) {
        hasConfirmText = true;
        break;
      }
    }
    if (!hasConfirmText) {
      const promptEl = document.getElementById("prompt");
      if (!promptEl || !confirmRe.test(promptEl.textContent || "")) {
        const anyYes = document.querySelectorAll("button, [role='button'], input[type='button'], input[type='submit']");
        let foundQuick = false;
        for (const b of anyYes) {
          const lbl = (b.tagName === "INPUT" ? b.value : b.textContent || "").trim();
          if (lbl === "Да" && !b.disabled && !b.closest("#ets-auto-panel")) {
            foundQuick = true;
            break;
          }
        }
        if (!foundQuick) return null;
      }
    }

    const primary = [];
    const btns = document.querySelectorAll("button, [role='button'], a, input[type='button'], input[type='submit']");
    for (const el of btns) {
      if (el.disabled) continue;
      const label = (el.tagName === "INPUT" ? el.value : el.textContent || "").trim();
      if (label !== "Да") continue;
      if (el.closest("#ets-auto-panel") || !isVisible(el)) continue;
      primary.push(el);
    }

    for (const el of primary) {
      let p = el.parentElement;
      for (let d = 0; d < 5 && p && p !== document.body; d++) {
        if (/\bНет\b/.test(p.textContent || "")) return el;
        p = p.parentElement;
      }
    }
    if (primary.length > 0 && hasConfirmText) return primary[primary.length - 1];

    const leaves = document.querySelectorAll("div, span");
    for (const el of leaves) {
      if (el.childElementCount > 0) continue;
      if ((el.textContent || "").trim() !== "Да") continue;
      if (el.closest("#ets-auto-panel") || !isVisible(el)) continue;
      let p = el.parentElement;
      for (let d = 0; d < 5 && p && p !== document.body; d++) {
        if (/\bНет\b/.test(p.textContent || "")) return el;
        p = p.parentElement;
      }
    }
    return null;
  }

  async function confirmCloseDialogIfPresent() {
    const yesBtn = findConfirmCloseYesButton();
    if (!yesBtn) return false;
    await sleep(150);
    yesBtn.focus();
    yesBtn.click();
    await sleep(200);
    if (findConfirmCloseYesButton()) {
      triggerMouseClick(yesBtn);
      await sleep(200);
    }
    if (findConfirmCloseYesButton()) {
      yesBtn.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
      );
      await sleep(200);
    }
    await waitFor(() => !findConfirmCloseYesButton() && !findModal(), 6000, 150);
    return true;
  }

  async function closeModalIfOpen() {
    // Если уже висит окно подтверждения — сначала закрываем его
    if (await confirmCloseDialogIfPresent()) {
      await waitUntilNotLoading();
      return;
    }

    // Если поверх ПЛ висит сторонний диалог #prompt (например, ошибка с кнопкой «Ок»/«Нет»/«Закрыть») — закрываем его
    const promptEl = document.getElementById("prompt");
    if (promptEl && isVisible(promptEl)) {
      const dismissBtn = Array.from(promptEl.querySelectorAll("button, [role='button']")).find((b) => {
        if (!isVisible(b) || b.disabled) return false;
        return /^(ок|ok|нет|отмена|закрыть)$/i.test((b.textContent || "").trim());
      });
      if (dismissBtn) {
        dismissBtn.click();
        await sleep(250);
      }
    }

    const modal = findModal();
    if (!modal) return;
    const closeBtn =
      modal.querySelector("button[class*='ModalHeaderCloseButton']") ||
      modal.querySelector("button[aria-label='Закрыть'], button.modal-close, button.close");
    if (closeBtn && isVisible(closeBtn)) {
      closeBtn.click();

      // Ждём либо появления окна подтверждения с кнопкой «Да», либо полного закрытия ПЛ
      const result = await waitFor(() => {
        const yesBtn = findConfirmCloseYesButton();
        if (yesBtn) return { type: "confirm", yesBtn };
        if (!findModal()) return { type: "closed" };
        return null;
      }, 5000, 120);

      if (result && result.type === "confirm") {
        await confirmCloseDialogIfPresent();
      }

      await waitUntilNotLoading();
    }
  }

  async function fillActiveWaybill(modal, garage, wbNumber, opts) {
    await waitUntilNotLoading();

    // Защитная проверка: убеждаемся, что открыт нужный гаражный номер
    const modalText = modal.innerText || "";
    const garageRe = new RegExp(`[\\[\\s/]${garage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s/\\]]|\\b${garage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    if (!garageRe.test(modalText)) {
      throw new Error(`Защитная проверка: в ПЛ № ${wbNumber} не найден гаражный № ${garage}`);
    }

    // 1. Дата открытия из «Выезд план.»
    const planDepInp = findInputByIdOrLabel(modal, "plan-departure-date", "Выезд план.");
    if (!planDepInp) throw new Error("Не найдено поле «Выезд план.»");
    const planVal = (planDepInp.value || "").trim();
    const m = planVal.match(DATE_RE);
    if (!m) throw new Error(`Не удалось извлечь дату из «Выезд план.»: "${planVal}"`);

    const openingDate = m[1];
    const depDate = resolveWaybillDate(
      openingDate,
      opts.departureDateMode,
      opts.departureCustomDate,
      "Выезд факт."
    );
    const retDate = resolveWaybillDate(
      openingDate,
      opts.returnDateMode,
      opts.returnCustomDate,
      "Возврат факт."
    );
    const factDeparture = `${depDate} ${opts.departureTime}`;
    const factReturn = `${retDate} ${opts.returnTime}`;

    // 2. «Выезд факт.» и «Возвращение факт.»
    const factDepInp = findInputByIdOrLabel(modal, "fact-departure-date", "Выезд факт.");
    const factRetInp = findInputByIdOrLabel(modal, "fact-arrival-date", "Возвращение факт.");
    if (!factDepInp || !factRetInp) {
      throw new Error("Не найдены поля «Выезд факт.» или «Возвращение факт.»");
    }
    await fillAntDateInput(factDepInp, factDeparture);
    await fillAntDateInput(factRetInp, factReturn);

    // 3. Все видимые счётчики (Одометр, Счетчик моточасов, Спецоборудование)
    const startCounters = findVisibleInputsByLabelPrefix(modal, "Выезд из гаража");
    const endCounters = findVisibleInputsByLabelPrefix(modal, "Возвращение в гараж");
    if (startCounters.length === 0) {
      throw new Error("Не найдены поля счётчиков («Выезд из гаража...»)");
    }
    if (startCounters.length !== endCounters.length) {
      throw new Error(
        `Несовпадение числа счётчиков: выезд=${startCounters.length}, возвращение=${endCounters.length}`
      );
    }

    const filledCounters = [];
    for (let i = 0; i < startCounters.length; i++) {
      const val = (startCounters[i].input.value || "").trim();
      if (!val) throw new Error(`Пустое значение в поле «${startCounters[i].label}»`);
      await fillNumberInput(endCounters[i].input, val);
      filledCounters.push(`${startCounters[i].label}: ${val}`);
    }

    // 4. Топливо / ЭЭ / Газ: копируем «Выезд, л|кВт|м3...» в «Возврат фактический, л|кВт|м3...»
    let fuelStartInp = modal.querySelector("#fuel_start-value");
    let fuelStartLabel = "Топливо";
    if (!fuelStartInp || !isVisible(fuelStartInp)) {
      const startList = findVisibleInputsByLabelPrefix(modal, "Выезд, ");
      if (startList.length > 0) {
        fuelStartInp = startList[0].input;
        fuelStartLabel = startList[0].label;
      } else {
        const taxList = findVisibleInputsByLabelPrefix(modal, "Возврат по таксировке, ");
        if (taxList.length > 0) {
          fuelStartInp = taxList[0].input;
          fuelStartLabel = taxList[0].label;
        }
      }
    }

    let fuelEndInp = modal.querySelector("#waybill-fact-fuel-end-value");
    if (!fuelEndInp || !isVisible(fuelEndInp)) {
      const endList = findVisibleInputsByLabelPrefix(modal, "Возврат фактический, ");
      if (endList.length > 0) {
        fuelEndInp = endList[0].input;
      }
    }

    if (!fuelStartInp || !fuelEndInp) {
      throw new Error("Не найдены поля топлива/ЭЭ («Выезд, л/кВт» / «Возврат фактический, л/кВт»)");
    }
    const fuelVal = (fuelStartInp.value || "").trim();
    if (!fuelVal) throw new Error(`Пустое исходное значение («${fuelStartLabel}»)`);
    await fillNumberInput(fuelEndInp, fuelVal);

    // 5. Галочка «Заправок не было» (подходит для Топлива, ЭЭ и Газа)
    let noRefuelCb = modal.querySelector("#is-no_fuel_refill-label");
    if (!noRefuelCb || !isVisible(noRefuelCb.closest("label") || noRefuelCb)) {
      noRefuelCb = null;
      const labels = Array.from(modal.querySelectorAll("label, div, span")).filter(
        (el) => isVisible(el) && /заправок не было/i.test(el.textContent || "")
      );
      for (const lbl of labels) {
        const cb = lbl.querySelector("input[type='checkbox']");
        if (cb) {
          noRefuelCb = cb;
          break;
        }
      }
    }
    if (!noRefuelCb) throw new Error("Не найден чекбокс «Заправок не было»");
    noRefuelCb.scrollIntoView({ block: "center" });
    if (!noRefuelCb.checked) {
      noRefuelCb.click();
      await sleep(120);
      if (!noRefuelCb.checked) {
        const wrap = noRefuelCb.closest("label.ant-checkbox-wrapper") || noRefuelCb.parentElement;
        if (wrap) wrap.click();
        await sleep(120);
      }
    }

    // Простои на линии, Расчет топлива по норме и Задание НЕ трогаем.

    // 6. Режим DRY-RUN (пауза для визуальной проверки) или нажатие ТОЛЬКО «Сохранить»
    if (opts.dryRun) {
      await waitForDryRunContinue(garage, wbNumber);
      await closeModalIfOpen();
    } else {
      const submitBtns = Array.from(modal.querySelectorAll("button#waybill-submit")).filter(isVisible);
      const saveBtn = submitBtns[0] || findButtonByText(modal, "Сохранить");
      if (!saveBtn) throw new Error("Не найдена кнопка «Сохранить»");
      // Двойная защита: никогда не нажимаем «Закрыть ПЛ»
      if (saveBtn.id === "close-waybill" || /закрыть/i.test(saveBtn.textContent || "")) {
        throw new Error("Защита: обнаружена попытка нажать «Закрыть ПЛ», отменено!");
      }
      saveBtn.scrollIntoView({ block: "center" });
      saveBtn.click();
      // Даём ЕТС время начать и завершить сохранение на сервере до закрытия карточки
      await sleep(800);
      await waitUntilNotLoading();
      await sleep(500);
      await closeModalIfOpen();
    }

    return {
      factDeparture,
      factReturn,
      countersText: filledCounters.join(", "),
      fuelVal,
      noRefuel: noRefuelCb.checked,
    };
  }

  function findWaybillCloseConfirmYesButton() {
    const waybillModal = document.getElementById("modal-waybill");

    const hasSiblingCancel = (el) => {
      let p = el.parentElement;
      for (let d = 0; d < 5 && p && p !== document.body && p !== waybillModal; d++) {
        const txt = p.textContent || "";
        if (/\b(Нет|Отмена)\b/.test(txt)) return true;
        p = p.parentElement;
      }
      return false;
    };

    const primary = [];
    const btns = document.querySelectorAll("button, [role='button'], a, input[type='button'], input[type='submit']");
    for (const el of btns) {
      if (el.disabled) continue;
      const label = (el.tagName === "INPUT" ? el.value : el.textContent || "").trim();
      if (label !== "Да") continue;
      if (el.closest("#ets-auto-panel") || !isVisible(el)) continue;
      const insidePrompt = Boolean(el.closest("#prompt, .ant-modal-confirm, .ant-modal, [role='alertdialog']"));
      const outsideWaybill = !waybillModal || !waybillModal.contains(el);
      if (insidePrompt || outsideWaybill || hasSiblingCancel(el)) primary.push(el);
    }

    for (const el of primary) {
      if (hasSiblingCancel(el)) return el;
    }
    if (primary.length > 0) return primary[primary.length - 1];

    const leaves = document.querySelectorAll("div, span");
    let lastLeaf = null;
    for (const el of leaves) {
      if (el.childElementCount > 0) continue;
      if ((el.textContent || "").trim() !== "Да") continue;
      if (el.closest("#ets-auto-panel") || !isVisible(el)) continue;
      if (hasSiblingCancel(el)) lastLeaf = el;
    }
    return lastLeaf;
  }

  function extractVisibleModalErrors(modal) {
    if (!modal) return [];
    const seen = new Set();
    const errs = [];
    const nodes = modal.querySelectorAll(".error, [class*='ErrorField'], .has-error .help-block, .ant-form-explain");
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const t = (el.textContent || "").trim().replace(/\s+/g, " ");
      if (t && !seen.has(t)) {
        seen.add(t);
        errs.push(t);
        if (errs.length >= 2) break;
      }
    }
    return errs;
  }

  async function clickConfirmYesButton(yesBtn) {
    await sleep(150);
    yesBtn.focus();
    yesBtn.click();
    await sleep(220);
    if (yesBtn.isConnected && isVisible(yesBtn)) {
      triggerMouseClick(yesBtn);
      await sleep(220);
    }
    if (yesBtn.isConnected && isVisible(yesBtn)) {
      yesBtn.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
      );
      await sleep(220);
    }
  }

  function findWaybillCloseConfirmCancelButton() {
    const waybillModal = document.getElementById("modal-waybill");
    const hasSiblingYes = (el) => {
      let p = el.parentElement;
      for (let d = 0; d < 5 && p && p !== document.body && p !== waybillModal; d++) {
        if (/\bДа\b/.test(p.textContent || "")) return true;
        p = p.parentElement;
      }
      return false;
    };

    const primary = Array.from(
      document.querySelectorAll("button, [role='button'], a, input[type='button'], input[type='submit']")
    ).filter((el) => {
      if (!isVisible(el) || el.disabled || el.closest("#ets-auto-panel")) return false;
      const label = (el.tagName === "INPUT" ? el.value : el.textContent || "").trim();
      if (!/^(Нет|Отмена)$/i.test(label)) return false;
      const insidePrompt = Boolean(el.closest("#prompt, .ant-modal-confirm, .ant-modal, [role='alertdialog']"));
      const outsideWaybill = !waybillModal || !waybillModal.contains(el);
      return (insidePrompt || outsideWaybill) && hasSiblingYes(el);
    });
    if (primary.length > 0) return primary[primary.length - 1];
    return null;
  }

  async function dismissWaybillCloseConfirmIfPresent() {
    const cancelBtn = findWaybillCloseConfirmCancelButton();
    if (!cancelBtn) return false;
    cancelBtn.focus();
    cancelBtn.click();
    await sleep(250);
    if (cancelBtn.isConnected && isVisible(cancelBtn)) {
      triggerMouseClick(cancelBtn);
      await sleep(250);
    }
    return true;
  }

  async function closeActiveWaybill(modal, garage, wbNumber, dryRun) {
    await waitUntilNotLoading();
    await sleep(250);

    // Защитная проверка: убеждаемся, что открыт нужный гаражный номер
    const modalText = modal.innerText || "";
    const garageRe = new RegExp(
      `[\\[\\s/]${garage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s/\\]]|\\b${garage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`
    );
    if (!garageRe.test(modalText)) {
      throw new Error(`Защитная проверка: в ПЛ № ${wbNumber} не найден гаражный № ${garage}`);
    }

    const closeBtns = Array.from(modal.querySelectorAll("button#close-waybill")).filter(isVisible);
    const closeWaybillBtn = closeBtns[0] || findButtonByText(modal, "Закрыть ПЛ");
    if (!closeWaybillBtn) {
      throw new Error("Не найдена кнопка «Закрыть ПЛ»");
    }

    if (closeWaybillBtn.disabled || closeWaybillBtn.getAttribute("aria-disabled") === "true") {
      const errs = extractVisibleModalErrors(modal);
      const reason = errs.length ? ` (${errs.join("; ")})` : " — проверьте заполнение ПЛ и задания";
      throw new Error(`Кнопка «Закрыть ПЛ» неактивна${reason}`);
    }

    closeWaybillBtn.scrollIntoView({ block: "center" });
    closeWaybillBtn.click();

    const isTestNoConfirm = CLOSE_PL_TEST_NO_CONFIRM || dryRun;

    if (isTestNoConfirm) {
      // Ждём появления окна подтверждения, но кнопку «Да» НЕ нажимаем!
      await waitFor(() => findWaybillCloseConfirmYesButton() || !findModal(), 6000, 120);
      await waitForDryRunContinue(garage, wbNumber, "close_confirm");
      await dismissWaybillCloseConfirmIfPresent();
      await sleep(200);
      await closeModalIfOpen();
      return { dryRun: true };
    }

    // Подтверждаем диалог «Да» (до 2 диалогов подряд, если ЕТС покажет доп. предупреждение)
    for (let step = 0; step < 2; step++) {
      const res = await waitFor(() => {
        const yesBtn = findWaybillCloseConfirmYesButton();
        if (yesBtn) return { type: "confirm", yesBtn };
        if (!findModal()) return { type: "closed" };
        return null;
      }, step === 0 ? 6000 : 1800, 120);

      if (!res || res.type === "closed") break;
      if (res.type === "confirm" && res.yesBtn) {
        await clickConfirmYesButton(res.yesBtn);
        await sleep(350);
        await waitUntilNotLoading();
      }
    }

    await waitUntilNotLoading();
    const closed = await waitFor(() => !findModal(), 25000, 150);
    if (!closed) {
      const currentModal = findModal();
      const errs = extractVisibleModalErrors(currentModal);
      const reason = errs.length ? `: ${errs.join("; ")}` : " (проверьте ошибки в карточке ПЛ)";
      throw new Error(`ПЛ № ${wbNumber} не закрылся${reason}`);
    }
    await sleep(350);
    return { dryRun: false };
  }

  // ---------------------------------------------------------------------------
  // Создание и выдача новых путевых листов (+ скачивание через «Просмотр»)
  // ---------------------------------------------------------------------------

  function parseGarageTokens(raw) {
    const set = new Set();
    for (const line of String(raw || "").split(/\r?\n/)) {
      const clean = line.replace(/#.*$/, "").trim();
      if (!clean) continue;
      for (const tok of clean.split(/[\s,;]+/)) {
        const s = tok.trim();
        if (s) set.add(s);
      }
    }
    return set;
  }

  async function loadOwnNeedsGarages() {
    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL) {
        const url = `${chrome.runtime.getURL("own_needs_garages.txt")}?t=${Date.now()}`;
        const resp = await fetch(url, { cache: "no-store" });
        if (resp.ok) {
          const text = await resp.text();
          return parseGarageTokens(text);
        }
      }
    } catch (_) {}
    return new Set(DEFAULT_OWN_NEEDS_GARAGES);
  }

  function findCreateWaybillButton() {
    const byId =
      document.getElementById("Waybills_open-create-form") ||
      document.getElementById("open-create-form");
    if (byId && isVisible(byId)) return byId;

    return (
      Array.from(document.querySelectorAll("button")).find((b) => {
        if (!isVisible(b) || b.closest("#ets-auto-panel") || b.closest("#modal_container")) return false;
        return /^\+?\s*создать$/i.test((b.textContent || "").trim());
      }) || null
    );
  }

  function findSelectContainerInModal(modal, labelRe) {
    const nodes = modal.querySelectorAll("label, span, div");
    for (const el of nodes) {
      const text = (el.textContent || "").trim();
      if (!text || text.length > 90 || !labelRe.test(text)) continue;
      let childHasSame = false;
      for (const ch of el.children) {
        if (labelRe.test((ch.textContent || "").trim())) {
          childHasSame = true;
          break;
        }
      }
      if (childHasSame || !isVisible(el)) continue;

      let p = el.parentElement;
      for (let d = 0; d < 4 && p && p !== modal; d++) {
        const controls = p.querySelectorAll(".react-select__control");
        if (controls.length === 1) return p;
        const inputs = p.querySelectorAll("input:not([type='hidden']):not([type='checkbox']):not([type='radio'])");
        if (inputs.length === 1 && p.querySelector("[class*='select' i], [role='combobox']")) return p;
        p = p.parentElement;
      }
    }
    return null;
  }

  function scrollModalToBottom(modal) {
    const scrollers = [
      modal.querySelector(".modal-body"),
      modal.querySelector("[class*='ModalBodyStyled']"),
      modal.querySelector(".modal-content"),
      modal,
    ].filter(Boolean);
    for (const sc of scrollers) {
      if (sc.scrollHeight > sc.clientHeight) {
        sc.scrollTop = sc.scrollHeight;
      }
    }
  }

  async function selectOptionInModalReactSelect(
    modal,
    labelRe,
    fieldName,
    searchText,
    optionMatcher,
    { skipIfAlreadyMatches = false } = {}
  ) {
    const container = findSelectContainerInModal(modal, labelRe);
    if (!container) {
      throw new Error(`Не найдено поле «${fieldName}»`);
    }
    container.scrollIntoView({ block: "center" });
    await sleep(150);

    const currentValEl = container.querySelector(".react-select__single-value");
    const currentText = currentValEl ? (currentValEl.textContent || "").trim() : "";
    if (skipIfAlreadyMatches && currentText && optionMatcher(currentText)) {
      return currentText;
    }

    // Если нужно сменить уже выбранное значение и есть крестик очистки — очищаем
    if (currentText && !optionMatcher(currentText)) {
      const clearInd = container.querySelector(".react-select__clear-indicator");
      if (clearInd && isVisible(clearInd)) {
        triggerMouseClick(clearInd);
        await sleep(180);
      }
    }

    const control = container.querySelector(".react-select__control") || container;
    triggerMouseClick(control);
    await sleep(150);

    const input =
      container.querySelector(".react-select__input input") ||
      container.querySelector("input:not([type='hidden'])");
    if (input && searchText) {
      input.focus();
      setReactInputValue(input, searchText);
      await sleep(200);
    }

    const findMatchingOption = () => {
      const opts = Array.from(
        document.querySelectorAll(".react-select__option, [role='option'], .rselect-option, [id*='-option-']")
      ).filter((o) => isVisible(o) && !o.closest("#ets-auto-panel"));
      return opts.find((o) => optionMatcher((o.textContent || "").trim())) || null;
    };

    let opt = await waitFor(findMatchingOption, 4500, 140);
    if (!opt) {
      // Резерв: если поле не ищет по вводу — раскрываем список стрелкой и ищем среди всех пунктов
      const indicator = container.querySelector(".react-select__dropdown-indicator");
      if (indicator) {
        triggerMouseClick(indicator);
        await sleep(250);
        opt = await waitFor(findMatchingOption, 2500, 140);
      }
    }

    if (!opt) {
      if (input) {
        input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
      throw new Error(`Не найден нужный вариант в поле «${fieldName}» (${searchText})`);
    }

    const chosenText = (opt.textContent || "").trim();
    triggerMouseClick(opt);
    await sleep(250);
    return chosenText;
  }

  function extractWaybillNumberFromModal(modal) {
    if (!modal) return "";
    const hdr =
      modal.querySelector(".modal-header, [class*='ModalHeaderStyled'], h1, h2, h3, h4") || modal;
    const m = (hdr.textContent || "").match(/№\s*(\d{4,12})/);
    return m ? m[1] : "";
  }

  async function createAndIssueWaybill(garage, ownNeedsSet, dryRun) {
    await waitUntilNotLoading();

    // 1. Нажимаем «+ Создать» в «Журнале путевых листов»
    const createBtn = findCreateWaybillButton();
    if (!createBtn) {
      throw new Error("Не найдена кнопка «+ Создать». Перейдите в «Журнал путевых листов».");
    }
    if (createBtn.disabled) {
      throw new Error("Кнопка «+ Создать» неактивна.");
    }
    createBtn.click();
    await sleep(400);
    await waitUntilNotLoading();

    const modal = await waitFor(findModal, 25000, 150);
    if (!modal) {
      throw new Error("Не открылось окно «Создать новый путевой лист».");
    }
    await sleep(300);
    await waitUntilNotLoading();

    // 2. Выбираем транспортное средство по гаражному номеру (водителя не меняем!)
    const esc = garage.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const bracketRe = new RegExp(`\\[${esc}(?:/|\\]|\\s)`);
    const tokenRe = new RegExp(`(?:^|[\\s/\\[])${esc}(?:$|[\\s/\\]])`);

    await selectOptionInModalReactSelect(
      modal,
      /транспортное средство/i,
      "Транспортное средство",
      garage,
      (txt) => bracketRe.test(txt) || tokenRe.test(txt)
    );

    // Ждём автоподстановку водителя, датчиков и данных ТС
    await sleep(500);
    await waitUntilNotLoading();
    await sleep(400);

    // 3. Долистываем модальное окно до конца («Сведения о перевозке»)
    scrollModalToBottom(modal);
    await sleep(250);

    // 4. Вид сообщения → всегда «городской»
    await selectOptionInModalReactSelect(
      modal,
      /^вид сообщения/i,
      "Вид сообщения",
      "городской",
      (txt) => /^\s*городской\s*$/i.test(txt) || /городск/i.test(txt),
      { skipIfAlreadyMatches: true }
    );

    // 5. Вид перевозки → «перевозка для собственных нужд» (по списку own_needs_garages.txt) или «передвижение и работа специальных транспортных средств»
    const isOwnNeeds = ownNeedsSet.has(garage);
    const transportLabel = isOwnNeeds
      ? "для собственных нужд"
      : "передвижение и работа специальных ТС";

    if (isOwnNeeds) {
      await selectOptionInModalReactSelect(
        modal,
        /^вид перевозки/i,
        "Вид перевозки",
        "собственных нужд",
        (txt) => /собственных нужд/i.test(txt),
        { skipIfAlreadyMatches: true }
      );
    } else {
      await selectOptionInModalReactSelect(
        modal,
        /^вид перевозки/i,
        "Вид перевозки",
        "передвижение и работа специальных",
        (txt) => /передвижение и работа специальных/i.test(txt) || /специальных транспортных/i.test(txt),
        { skipIfAlreadyMatches: true }
      );
    }

    scrollModalToBottom(modal);
    await sleep(250);

    // Если включён тестовый режим — пауза перед нажатием «Выдать»
    if (dryRun) {
      await waitForDryRunContinue(garage, "", "create", transportLabel);
      await closeModalIfOpen();
      return { wbNumber: "", transportLabel, dryRun: true };
    }

    // 6. Ждём, пока кнопка «Выдать» станет активной (до 6 сек., чтобы форма успела провалидироваться)
    await waitUntilNotLoading(45000);

    const findIssueBtn = (m) => {
      if (!m) return null;
      return (
        Array.from(m.querySelectorAll("button")).find(
          (b) => isVisible(b) && /^\s*выдать\s*$/i.test((b.textContent || "").trim())
        ) ||
        Array.from(m.querySelectorAll("button")).find(
          (b) => isVisible(b) && /выдать/i.test((b.textContent || "").trim())
        ) ||
        null
      );
    };

    const isBtnEnabled = (b) => Boolean(b && !b.disabled && b.getAttribute("aria-disabled") !== "true");

    let issueBtn = await waitFor(() => {
      const m = findModal() || modal;
      const b = findIssueBtn(m);
      return isBtnEnabled(b) ? b : null;
    }, 6000, 200);

    if (!issueBtn) {
      const m = findModal() || modal;
      const anyBtn = findIssueBtn(m);
      if (!anyBtn) {
        throw new Error("Не найдена кнопка «Выдать».");
      }
      const errs = extractVisibleModalErrors(m);
      const reason = errs.length ? ` (${errs.join("; ")})` : " — проверьте водителя и обязательные поля";
      throw new Error(`Кнопка «Выдать» неактивна${reason}`);
    }

    await sleep(300);
    issueBtn.scrollIntoView({ block: "center" });
    issueBtn.click();
    await sleep(700);
    await waitUntilNotLoading(45000);

    // 7. Ждём открытия окна с новым выданным ПЛ (кнопка «Просмотр»)
    // или уведомления ЕТС, что ТС в ремонте / не может быть выдано без задания
    const findPreviewBtn = () => {
      const m = findModal();
      if (!m) return null;
      scrollModalToBottom(m);
      const btn = Array.from(m.querySelectorAll("button, a")).find(
        (el) => isVisible(el) && !el.disabled && /^\s*просмотр\s*$/i.test((el.textContent || "").trim())
      );
      return btn || null;
    };

    const findRepairBlockToast = () => {
      const candidates = document.querySelectorAll(
        "[class*='notification' i], [class*='toast' i], [role='alert'], .alert-warning, .alert-danger"
      );
      for (const el of candidates) {
        if (!isVisible(el) || el.closest("#ets-auto-panel")) continue;
        const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 400) continue;
        if (/техобслуживание\s+и\s+ремонт|должны\s+быть\s+добавлены\s+задания|направление\s+транспортного\s+средства\s+в\s+ремонт/i.test(txt)) {
          return txt;
        }
      }
      return "";
    };

    const waitRes = await waitFor(() => {
      const repairMsg = findRepairBlockToast();
      if (repairMsg) return { kind: "repair", msg: repairMsg };
      const btn = findPreviewBtn();
      if (btn) return { kind: "preview", btn };
      return null;
    }, 30000, 200);

    if (waitRes && waitRes.kind === "repair") {
      await closeModalIfOpen();
      await waitUntilNotLoading();
      await sleep(250);
      return {
        skipped: true,
        reason: "ТС в статусе «Техобслуживание и ремонт» — не выдаётся без задания",
        wbNumber: "",
        transportLabel,
        dryRun: false,
      };
    }

    let previewBtn = waitRes && waitRes.kind === "preview" ? waitRes.btn : null;

    if (!previewBtn) {
      const issuedModal = findModal();
      const stillHasIssue = Boolean(findIssueBtn(issuedModal));
      const modalHdrTxt = issuedModal
        ? ((issuedModal.querySelector(".modal-header, [class*='ModalHeaderStyled'], h1, h2, h3, h4") || issuedModal).textContent || "")
        : "";
      const repairMsg = findRepairBlockToast();
      if (repairMsg || (stillHasIssue && /возможна\s+корректировка/i.test(modalHdrTxt))) {
        await closeModalIfOpen();
        await waitUntilNotLoading();
        await sleep(250);
        return {
          skipped: true,
          reason: repairMsg
            ? "ТС в статусе «Техобслуживание и ремонт» — не выдаётся без задания"
            : "ПЛ не выдан (нет кнопки «Просмотр», осталась кнопка «Выдать» — возможно, ТС в ремонте или требуется задание)",
          wbNumber: extractWaybillNumberFromModal(issuedModal),
          transportLabel,
          dryRun: false,
        };
      }
      const errs = extractVisibleModalErrors(issuedModal);
      const reason = errs.length ? ` (${errs.join("; ")})` : "";
      throw new Error(`Новый ПЛ не открылся или не найдена кнопка «Просмотр»${reason}`);
    }

    // Даём карточке ПЛ и кнопке «Просмотр» полностью прогрузиться (2 сек.),
    // иначе при слишком раннем клике вместо скачивания открывается выпадающий список форм
    await waitUntilNotLoading(45000);
    await sleep(2000);
    await waitUntilNotLoading(45000);

    // Перенаходим актуальную кнопку «Просмотр» после прогрузки (React мог перерисовать её)
    previewBtn = (await waitFor(findPreviewBtn, 10000, 200)) || previewBtn;
    const issuedModal = findModal();
    const wbNumber = extractWaybillNumberFromModal(issuedModal);

    // 8. Нажимаем «Просмотр» с перехватом PDF в память (для склейки в один файл и печати)
    const pdfLabel = wbNumber ? `№ ${garage} (ПЛ ${wbNumber})` : `№ ${garage}`;
    let pdfBytes = null;
    let pdfError = null;
    try {
      pdfBytes = await captureWaybillPdfWithRetry(previewBtn, pdfLabel, 45000);
    } catch (err) {
      pdfError = err && err.message ? err.message : String(err);
    }
    await waitUntilNotLoading(45000);
    await sleep(400);

    // 9. Выходим из карточки ПЛ с автоподтверждением «Да»
    await closeModalIfOpen();
    await waitUntilNotLoading();
    await sleep(300);

    return { wbNumber, transportLabel, dryRun: false, pdfBytes, pdfError };
  }

  // ---------------------------------------------------------------------------
  // Мягкое звуковое уведомление о завершении работы (Web Audio API)
  // ---------------------------------------------------------------------------

  let completionAudioCtx = null;

  function unlockCompletionAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!completionAudioCtx) {
        completionAudioCtx = new AudioCtx();
      }
      if (completionAudioCtx.state === "suspended") {
        completionAudioCtx.resume().catch(() => {});
      }
    } catch (_) {}
  }

  function playCompletionSound() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!completionAudioCtx) {
        completionAudioCtx = new AudioCtx();
      }
      const ctx = completionAudioCtx;
      if (ctx.state === "suspended") {
        ctx.resume().catch(() => {});
      }

      const now = ctx.currentTime + 0.02;
      // Лёгкий приятный мажорный колокольчик (C5 → E5 → G5)
      const notes = [
        { freq: 523.25, offset: 0.0, dur: 0.28, peak: 0.11 },
        { freq: 659.25, offset: 0.11, dur: 0.32, peak: 0.12 },
        { freq: 783.99, offset: 0.22, dur: 0.46, peak: 0.13 },
      ];

      notes.forEach((n) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(n.freq, now + n.offset);

        gain.gain.setValueAtTime(0.0001, now + n.offset);
        gain.gain.linearRampToValueAtTime(n.peak, now + n.offset + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + n.offset + n.dur);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + n.offset);
        osc.stop(now + n.offset + n.dur + 0.02);
      });
    } catch (_) {}
  }

  function notifyWorkCompleted(title, message) {
    playCompletionSound();
    // Системное уведомление показываем только если вкладка в фоне или окно браузера не в фокусе
    const isBackground = document.hidden || !document.hasFocus();
    if (!isBackground) return;

    try {
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({
          type: "ETS_SHOW_NOTIFICATION",
          title: title || "ЕТС — Автозаполнение ПЛ",
          message: message || "Работа завершена.",
        });
        return;
      }
    } catch (_) {}

    // Резерв через стандартный Web Notification API
    try {
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        new Notification(title || "ЕТС — Автозаполнение ПЛ", {
          body: message || "Работа завершена.",
          silent: true,
        });
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Перехват PDF путевых листов (page_hook.js), склейка (pdf-lib) и автопечать
  // ---------------------------------------------------------------------------

  const PDF_CAPTURE_TIMEOUT_MS = 45000;

  function captureWaybillPdfOnce(previewBtn, timeoutMs = PDF_CAPTURE_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const token = `ets_pdf_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
      let settled = false;
      let timer = null;
      let stopPoll = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (stopPoll) clearInterval(stopPoll);
        window.removeEventListener("message", onMessage);
        window.postMessage(
          { __etsCmd: true, type: "ETS_CAPTURE_STOP", token },
          window.location.origin
        );
      };

      const finishOk = (bytes) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(bytes);
      };

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };

      const onMessage = (event) => {
        if (event.source !== window || event.origin !== window.location.origin) return;
        const data = event.data;
        if (!data || !data.__etsHook || data.token !== token) return;

        if (data.type === "ETS_PDF_CAPTURED" && data.buffer) {
          const u8 =
            data.buffer instanceof ArrayBuffer
              ? new Uint8Array(data.buffer)
              : new Uint8Array(data.buffer.buffer || data.buffer);
          finishOk(u8);
        } else if (data.type === "ETS_PDF_ERROR") {
          finishErr(new Error(data.error || "Ошибка перехвата PDF"));
        }
      };

      window.addEventListener("message", onMessage);

      // Включаем перехват в MAIN-world скрипте перед кликом по «Просмотр»
      window.postMessage(
        { __etsCmd: true, type: "ETS_CAPTURE_START", token },
        window.location.origin
      );

      stopPoll = setInterval(() => {
        if (stopRequested) {
          finishErr(new Error("Остановлено пользователем"));
        }
      }, 150);

      timer = setTimeout(() => {
        finishErr(new Error(`Таймаут ожидания PDF (${Math.round(timeoutMs / 1000)} сек.)`));
      }, timeoutMs);

      setTimeout(() => {
        if (settled) return;
        try {
          previewBtn.scrollIntoView({ block: "center" });
          previewBtn.click();
        } catch (err) {
          finishErr(err);
        }
      }, 50);
    });
  }

  async function captureWaybillPdfWithRetry(previewBtn, label, timeoutMs = PDF_CAPTURE_TIMEOUT_MS) {
    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      try {
        const bytes = await captureWaybillPdfOnce(previewBtn, timeoutMs);
        if (!bytes || bytes.byteLength < 100) {
          throw new Error("Получен пустой PDF-файл");
        }
        return bytes;
      } catch (err) {
        lastErr = err;
        if (stopRequested) throw err;
        if (attempt === 1) {
          appendLog(`[ПОВТОР PDF] ${label}: ${err.message} — пробую ещё раз...`, "warn");
          await sleep(800);
          await waitUntilNotLoading(45000);
        }
      }
    }
    throw lastErr || new Error("Не удалось перехватить PDF");
  }

  async function mergeCollectedWaybillPdfs(collectedDocs) {
    if (!window.PDFLib || !window.PDFLib.PDFDocument) {
      throw new Error("Библиотека pdf-lib не загружена. Перезагрузите расширение и обновите вкладку ЕТС.");
    }

    const mergedDoc = await window.PDFLib.PDFDocument.create();
    let totalPages = 0;
    let mergedCount = 0;
    const mergeFailed = [];

    for (const item of collectedDocs) {
      try {
        const srcDoc = await window.PDFLib.PDFDocument.load(item.bytes, {
          ignoreEncryption: true,
        });
        const pageIndices = srcDoc.getPageIndices();
        const copiedPages = await mergedDoc.copyPages(srcDoc, pageIndices);
        copiedPages.forEach((p) => mergedDoc.addPage(p));
        totalPages += copiedPages.length;
        mergedCount++;
      } catch (err) {
        mergeFailed.push(item.label);
        appendLog(`[ОШИБКА СКЛЕЙКИ PDF] ${item.label}: ${err.message || err}`, "err");
      }
    }

    if (mergedCount === 0) {
      throw new Error("Не удалось объединить ни один PDF-файл путевого листа.");
    }

    const bytes = await mergedDoc.save();
    return { bytes, docCount: mergedCount, pageCount: totalPages, mergeFailed };
  }

  // Компактный стандартный генератор ZIP (STORE, CRC-32, UTF-8 имена файлов) — без внешних библиотек
  const ZIP_CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      tbl[i] = c >>> 0;
    }
    return tbl;
  })();

  function calcCrc32(u8) {
    let crc = 0xffffffff;
    for (let i = 0; i < u8.length; i++) {
      crc = ZIP_CRC32_TABLE[(crc ^ u8[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZipBlob(entries) {
    // entries: [{ name: string, bytes: Uint8Array }]
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime =
      ((now.getHours() & 0x1f) << 11) |
      ((now.getMinutes() & 0x3f) << 5) |
      ((now.getSeconds() >> 1) & 0x1f);
    const dosDate =
      (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
      (((now.getMonth() + 1) & 0x0f) << 5) |
      (now.getDate() & 0x1f);

    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const nameBytes = enc.encode(entry.name);
      const data = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
      const crc = calcCrc32(data);
      const size = data.byteLength;

      // Local File Header (30 bytes + name)
      const lh = new Uint8Array(30 + nameBytes.length);
      const lhv = new DataView(lh.buffer);
      lhv.setUint32(0, 0x04034b50, true); // signature
      lhv.setUint16(4, 20, true); // version needed (2.0)
      lhv.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lhv.setUint16(8, 0, true); // compression: STORE
      lhv.setUint16(10, dosTime, true);
      lhv.setUint16(12, dosDate, true);
      lhv.setUint32(14, crc, true);
      lhv.setUint32(18, size, true);
      lhv.setUint32(22, size, true);
      lhv.setUint16(26, nameBytes.length, true);
      lhv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);

      localParts.push(lh, data);

      // Central Directory Header (46 bytes + name)
      const ch = new Uint8Array(46 + nameBytes.length);
      const chv = new DataView(ch.buffer);
      chv.setUint32(0, 0x02014b50, true);
      chv.setUint16(4, 20, true); // version made by
      chv.setUint16(6, 20, true); // version needed
      chv.setUint16(8, 0x0800, true); // UTF-8 flag
      chv.setUint16(10, 0, true); // STORE
      chv.setUint16(12, dosTime, true);
      chv.setUint16(14, dosDate, true);
      chv.setUint32(16, crc, true);
      chv.setUint32(20, size, true);
      chv.setUint32(24, size, true);
      chv.setUint16(28, nameBytes.length, true);
      chv.setUint16(30, 0, true);
      chv.setUint16(32, 0, true);
      chv.setUint16(34, 0, true);
      chv.setUint16(36, 0, true);
      chv.setUint32(38, 0, true);
      chv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);

      centralParts.push(ch);
      offset += lh.byteLength + size;
    }

    let centralSize = 0;
    for (const c of centralParts) centralSize += c.byteLength;

    // End of Central Directory Record (22 bytes)
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocd], { type: "application/zip" });
  }

  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const dlLink = document.createElement("a");
    dlLink.href = url;
    dlLink.download = filename;
    document.body.appendChild(dlLink);
    dlLink.click();
    dlLink.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {}
    }, 15000);
  }

  function uint8ToBase64(u8) {
    let bin = "";
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) {
      const slice = u8.subarray(i, Math.min(i + step, u8.length));
      bin += String.fromCharCode.apply(null, slice);
    }
    return btoa(bin);
  }

  function sendMergedPdfToPrintTab(result, autoPrint = true) {
    return new Promise((resolve, reject) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.connect) {
        reject(new Error("Нет связи с background.js расширения."));
        return;
      }

      const port = chrome.runtime.connect({ name: "ETS_PDF_UPLOAD" });
      let done = false;

      port.onMessage.addListener((resp) => {
        if (done) return;
        done = true;
        try {
          port.disconnect();
        } catch (_) {}
        if (resp && resp.ok) {
          resolve(resp);
        } else {
          reject(new Error((resp && resp.error) || "Не удалось открыть страницу печати."));
        }
      });

      port.onDisconnect.addListener(() => {
        if (!done) {
          done = true;
          const errMsg =
            chrome.runtime.lastError ? chrome.runtime.lastError.message : "Канал передачи PDF закрыт";
          reject(new Error(errMsg));
        }
      });

      port.postMessage({
        type: "INIT",
        meta: {
          filename: result.filename,
          subtitle: result.subtitle || "",
          docCount: result.docCount,
          pageCount: result.pageCount,
          failedDocs: result.failedDocs || [],
        },
      });

      // Передаём чанками по 1.5 МБ (надёжно даже для 100 путевых листов)
      const CHUNK_SIZE = 1500 * 1024;
      const bytes = result.bytes;
      for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
        const slice = bytes.subarray(offset, Math.min(offset + CHUNK_SIZE, bytes.length));
        port.postMessage({
          type: "CHUNK",
          data: uint8ToBase64(slice),
        });
      }

      port.postMessage({
        type: "COMMIT",
        autoPrint: autoPrint !== false,
      });
    });
  }

  // ---------------------------------------------------------------------------
  // UI Боковая панель расширения (Сайдбар ЕТС + круглая кнопка над чатом)
  // ---------------------------------------------------------------------------

  const ICON_MOON_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path></svg>`;
  const ICON_SUN_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"></circle><line x1="12" y1="1" x2="12" y2="3"></line><line x1="12" y1="21" x2="12" y2="23"></line><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"></line><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"></line><line x1="1" y1="12" x2="3" y2="12"></line><line x1="21" y1="12" x2="23" y2="12"></line><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"></line><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"></line></svg>`;

  function getSavedTheme() {
    try {
      return localStorage.getItem(STORAGE_KEY_THEME) === "dark" ? "dark" : "light";
    } catch (_) {
      return "light";
    }
  }

  let darkObserver = null;
  let darkPolishTimer = null;
  let darkNavTimer = null;
  let darkScannedEls = new WeakSet();
  let pendingDarkRoots = new Set();
  let cachedEtsLogo = null;
  let cachedNavBar = null;
  let cachedFooterEl = null;

  function findEtsLogoCached() {
    if (cachedEtsLogo && cachedEtsLogo.isConnected) return cachedEtsLogo;
    cachedEtsLogo = null;
    const nodes = document.querySelectorAll("a, div, span");
    for (const el of nodes) {
      if (el.childElementCount > 1) continue;
      if ((el.textContent || "").trim() !== "ЕТС") continue;
      if (el.closest("#ets-auto-panel")) continue;
      const r = el.getBoundingClientRect();
      if (r.top <= 4 && r.left <= 20 && r.height >= 38 && r.height <= 80 && r.width > 0) {
        cachedEtsLogo = el;
        return el;
      }
    }
    return null;
  }

  function parseRgb(bgStr) {
    const m = String(bgStr || "").match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
    if (!m) return null;
    const a = m[4] === undefined ? 1 : parseFloat(m[4]);
    if (a < 0.15) return null;
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
  }

  const DARK_MARKER_ATTRS = [
    "data-ets-logo",
    "data-ets-dark-navbar",
    "data-ets-dark-nav-active",
    "data-ets-nav-subbox",
    "data-ets-dark-footer",
    "data-ets-row-tint",
    "data-ets-btn-dark",
    "data-ets-btn-ghost",
    "data-ets-btn-green",
    "data-ets-btn-red",
    "data-ets-dark-icon",
    "data-ets-dark-svg-fill",
    "data-ets-dark-svg-stroke",
    "data-ets-dark-bg",
    "data-ets-dark-surface",
    "data-ets-dark-text",
  ];

  function clearDarkThemeMarkers() {
    const sel = DARK_MARKER_ATTRS.map((a) => `[${a}]`).join(", ");
    document.querySelectorAll(sel).forEach((el) => {
      DARK_MARKER_ATTRS.forEach((a) => el.removeAttribute(a));
    });
    darkScannedEls = new WeakSet();
    pendingDarkRoots.clear();
    cachedNavBar = null;
    cachedFooterEl = null;
  }

  function isIgnoredDarkRoot(el) {
    if (!el || el.nodeType !== 1) return true;
    if (
      el.id === "ets-auto-panel" ||
      el.id === "ets-auto-fab-wrap" ||
      el.id === "chat21-container" ||
      el.id === "loadingOverlay"
    ) {
      return true;
    }
    return Boolean(
      el.closest("#ets-auto-panel, #ets-auto-fab-wrap, #chat21-container, #loadingOverlay")
    );
  }

  function refreshDarkNavbarAndFooter() {
    if (!document.documentElement.classList.contains("ets-dark-theme")) return;

    const writes = [];
    const removes = [];

    const etsLogo = findEtsLogoCached();
    if (etsLogo) {
      if (!etsLogo.hasAttribute("data-ets-logo")) {
        writes.push([etsLogo, "data-ets-logo", "1"]);
        etsLogo.querySelectorAll("*").forEach((ch) => writes.push([ch, "data-ets-logo", "1"]));
      }
      if (!cachedNavBar || !cachedNavBar.isConnected) {
        let cur = etsLogo;
        let navBar = null;
        for (let d = 0; d < 6 && cur && cur !== document.body; d++) {
          const r = cur.getBoundingClientRect();
          if (r.top <= 4 && r.height >= 38 && r.height <= 85 && r.width >= window.innerWidth * 0.5) {
            navBar = cur;
          }
          cur = cur.parentElement;
        }
        cachedNavBar = navBar;
      }
      if (cachedNavBar) {
        if (!cachedNavBar.hasAttribute("data-ets-dark-navbar")) {
          writes.push([cachedNavBar, "data-ets-dark-navbar", "1"]);
        }
        const prevActives = cachedNavBar.querySelectorAll("[data-ets-dark-nav-active]");
        prevActives.forEach((el) => removes.push([el, "data-ets-dark-nav-active"]));

        const navChildren = cachedNavBar.querySelectorAll("a, li, div, span, button");
        for (const ch of navChildren) {
          if (ch === etsLogo || ch.contains(etsLogo) || etsLogo.contains(ch)) continue;
          const rgb = parseRgb(window.getComputedStyle(ch).backgroundColor);
          if (!rgb) continue;
          if (rgb.r > 180 && rgb.g > 180 && rgb.b > 180) {
            writes.push([ch, "data-ets-dark-nav-active", "1"]);
          } else if (
            !ch.hasAttribute("data-ets-nav-subbox") &&
            rgb.r >= 32 &&
            rgb.r <= 95 &&
            Math.abs(rgb.r - rgb.g) <= 10 &&
            Math.abs(rgb.g - rgb.b) <= 10
          ) {
            writes.push([ch, "data-ets-nav-subbox", "1"]);
          }
        }
      }
    }

    if (!cachedFooterEl || !cachedFooterEl.isConnected) {
      cachedFooterEl = null;
      const footerNodes = document.querySelectorAll("footer, #container > div, body > div");
      for (const el of footerNodes) {
        if (isIgnoredDarkRoot(el)) continue;
        const txt = el.textContent || "";
        if (txt.length > 300 || !/версия|техническая поддержка/i.test(txt)) continue;
        const r = el.getBoundingClientRect();
        if (
          r.height >= 20 &&
          r.height <= 56 &&
          Math.abs(r.bottom - window.innerHeight) <= 4 &&
          r.width >= window.innerWidth * 0.5
        ) {
          cachedFooterEl = el;
          break;
        }
      }
    }
    if (cachedFooterEl && !cachedFooterEl.hasAttribute("data-ets-dark-footer")) {
      writes.push([cachedFooterEl, "data-ets-dark-footer", "1"]);
    }

    for (const [el, attr] of removes) el.removeAttribute(attr);
    for (const [el, attr, val] of writes) el.setAttribute(attr, val);
  }

  function polishDarkSubtree(root, deadlineMs) {
    if (!root || isIgnoredDarkRoot(root)) return;

    const writes = [];
    const viewW = window.innerWidth;

    const collect = (selector) => {
      const list = [];
      if (root.matches && root.matches(selector)) list.push(root);
      const found = root.querySelectorAll(selector);
      for (let i = 0; i < found.length; i++) list.push(found[i]);
      return list;
    };

    const rows = collect("tbody tr:not([data-ets-row-tint])");
    for (const tr of rows) {
      if (performance.now() > deadlineMs) break;
      if (isIgnoredDarkRoot(tr)) continue;
      let rgb = parseRgb(window.getComputedStyle(tr).backgroundColor);
      if (!rgb) {
        const firstTd = tr.querySelector("td");
        if (firstTd) rgb = parseRgb(window.getComputedStyle(firstTd).backgroundColor);
      }
      let tint = "default";
      if (rgb) {
        if (rgb.b > rgb.r + 18 && rgb.b > 150) tint = "blue";
        else if (rgb.r > 200 && rgb.g > 190 && rgb.b < 185 && rgb.r - rgb.b > 35) tint = "yellow";
        else if (rgb.r > rgb.b + 18 && rgb.r > 160) tint = "red";
        else if (rgb.g > rgb.r + 12 && rgb.g > rgb.b + 12 && rgb.g > 150) tint = "green";
      }
      writes.push([tr, "data-ets-row-tint", tint]);
    }

    const buttons = collect("button");
    for (const btn of buttons) {
      if (performance.now() > deadlineMs) break;
      if (darkScannedEls.has(btn)) continue;
      darkScannedEls.add(btn);
      if (isIgnoredDarkRoot(btn) || btn.closest("[data-ets-dark-navbar]")) continue;

      let btnKind = null;
      if (
        !btn.hasAttribute("data-ets-btn-dark") &&
        !btn.hasAttribute("data-ets-btn-ghost") &&
        !btn.hasAttribute("data-ets-btn-green") &&
        !btn.hasAttribute("data-ets-btn-red")
      ) {
        const rgb = parseRgb(window.getComputedStyle(btn).backgroundColor);
        if (!rgb) btnKind = "data-ets-btn-ghost";
        else if (rgb.g > rgb.r + 18 && rgb.g > rgb.b + 18) btnKind = "data-ets-btn-green";
        else if (rgb.r > rgb.g + 35 && rgb.r > rgb.b + 35) btnKind = "data-ets-btn-red";
        else btnKind = "data-ets-btn-dark";
        writes.push([btn, btnKind, "1"]);
      }

      if (
        btnKind === "data-ets-btn-dark" ||
        btnKind === "data-ets-btn-ghost" ||
        btn.hasAttribute("data-ets-btn-dark") ||
        btn.hasAttribute("data-ets-btn-ghost")
      ) {
        const svgs = btn.querySelectorAll("svg");
        for (const svg of svgs) {
          if (darkScannedEls.has(svg)) continue;
          darkScannedEls.add(svg);
          const shape = svg.querySelector("path, rect, circle, polygon, line, polyline") || svg;
          const st = window.getComputedStyle(shape);
          const fillRgb = parseRgb(st.fill);
          const strokeRgb = parseRgb(st.stroke);
          if (fillRgb && fillRgb.r < 90 && fillRgb.g < 90 && fillRgb.b < 90) {
            writes.push([svg, "data-ets-dark-svg-fill", "1"]);
          }
          if (strokeRgb && strokeRgb.r < 90 && strokeRgb.g < 90 && strokeRgb.b < 90) {
            writes.push([svg, "data-ets-dark-svg-stroke", "1"]);
          }
        }
      }
    }

    if (isRunning) {
      for (let i = 0; i < writes.length; i++) {
        const [el, attr, val] = writes[i];
        el.setAttribute(attr, val);
      }
      return;
    }

    const containers = collect("div, section, article, form, fieldset, main, aside, ul, nav, header");
    let scannedContainers = 0;
    for (const el of containers) {
      if (scannedContainers >= 300 || performance.now() > deadlineMs) break;
      if (darkScannedEls.has(el)) continue;
      if (
        el.hasAttribute("data-ets-logo") ||
        el.hasAttribute("data-ets-dark-navbar") ||
        el.hasAttribute("data-ets-dark-nav-active") ||
        el.hasAttribute("data-ets-dark-footer") ||
        el.hasAttribute("data-ets-dark-bg") ||
        el.hasAttribute("data-ets-dark-surface") ||
        el.classList.contains("modal") ||
        el.classList.contains("modal-backdrop") ||
        el.classList.contains("modal-dialog") ||
        el.getAttribute("role") === "dialog" ||
        el.id === "modal-waybill" ||
        el.id === "modal_container" ||
        isIgnoredDarkRoot(el)
      ) {
        darkScannedEls.add(el);
        continue;
      }
      if (el.closest("table")) {
        darkScannedEls.add(el);
        continue;
      }
      scannedContainers++;
      const st = window.getComputedStyle(el);
      const rgb = parseRgb(st.backgroundColor);
      if (!rgb || rgb.a < 0.85) {
        if (st.display !== "none") darkScannedEls.add(el);
        continue;
      }
      const spread = Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b);
      if (rgb.r > 185 && rgb.g > 185 && rgb.b > 185 && spread <= 28) {
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        if (w < 16 || h < 16) continue;
        darkScannedEls.add(el);
        const isFloating = st.position === "absolute" || st.position === "fixed" || el.tagName === "UL";
        writes.push([el, !isFloating && w >= viewW * 0.52 ? "data-ets-dark-bg" : "data-ets-dark-surface", "1"]);
      } else {
        darkScannedEls.add(el);
      }
    }

    const textEls = collect("h1, h2, h3, h4, h5, h6, header, span, div, b, strong, li, p, a, label");
    let scannedText = 0;
    for (const el of textEls) {
      if (scannedText >= 250 || performance.now() > deadlineMs) break;
      if (darkScannedEls.has(el) && el.tagName !== "DIV") continue;
      if (
        el.hasAttribute("data-ets-dark-text") ||
        el.hasAttribute("data-ets-logo") ||
        el.closest("table") ||
        isIgnoredDarkRoot(el)
      ) {
        continue;
      }
      let hasDirectText = false;
      for (const n of el.childNodes) {
        if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) {
          hasDirectText = true;
          break;
        }
      }
      if (!hasDirectText) continue;
      scannedText++;
      const rgb = parseRgb(window.getComputedStyle(el).color);
      if (rgb && rgb.r < 115 && rgb.g < 115 && rgb.b < 115) {
        writes.push([el, "data-ets-dark-text", "1"]);
      }
      if (el.tagName !== "DIV") darkScannedEls.add(el);
    }

    for (let i = 0; i < writes.length; i++) {
      const [el, attr, val] = writes[i];
      el.setAttribute(attr, val);
    }
  }

  function flushPendingDarkPolish() {
    darkPolishTimer = null;
    if (!document.documentElement.classList.contains("ets-dark-theme")) {
      pendingDarkRoots.clear();
      return;
    }
    const roots = Array.from(pendingDarkRoots);
    pendingDarkRoots.clear();
    const deadline = performance.now() + 14;
    for (const r of roots) {
      if (!r || !r.isConnected) continue;
      if (performance.now() > deadline) break;
      polishDarkSubtree(r, deadline);
    }
  }

  function polishDarkThemeDOM(targetRoot = null) {
    if (!document.documentElement.classList.contains("ets-dark-theme")) return;
    if (!targetRoot) {
      refreshDarkNavbarAndFooter();
      const deadline = performance.now() + 24;
      polishDarkSubtree(document.body, deadline);
      return;
    }
    pendingDarkRoots.add(targetRoot);
    if (!darkPolishTimer) {
      darkPolishTimer = setTimeout(flushPendingDarkPolish, 180);
    }
  }

  function handleDarkClick() {
    if (!document.documentElement.classList.contains("ets-dark-theme") || isRunning) return;
    if (darkNavTimer) clearTimeout(darkNavTimer);
    darkNavTimer = setTimeout(() => {
      darkNavTimer = null;
      refreshDarkNavbarAndFooter();
      const modal = findModal();
      if (modal) polishDarkThemeDOM(modal);
      const filters = document.querySelector("[class*='EtsFilters'], [class*='FilterPanel']");
      if (filters && filters.parentElement) polishDarkThemeDOM(filters.parentElement);
    }, 240);
  }

  function startDarkObserver() {
    if (darkObserver) return;
    darkObserver = new MutationObserver((mutations) => {
      if (!document.documentElement.classList.contains("ets-dark-theme")) return;
      let addedAny = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!m.addedNodes || m.addedNodes.length === 0) continue;
        for (let j = 0; j < m.addedNodes.length; j++) {
          const node = m.addedNodes[j];
          if (node.nodeType !== 1 || isIgnoredDarkRoot(node)) continue;
          pendingDarkRoots.add(node);
          addedAny = true;
        }
      }
      if (addedAny && !darkPolishTimer) {
        darkPolishTimer = setTimeout(flushPendingDarkPolish, 200);
      }
    });
    darkObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });
    document.addEventListener("click", handleDarkClick, true);
  }

  function stopDarkObserver() {
    if (darkObserver) {
      darkObserver.disconnect();
      darkObserver = null;
    }
    document.removeEventListener("click", handleDarkClick, true);
    if (darkPolishTimer) {
      clearTimeout(darkPolishTimer);
      darkPolishTimer = null;
    }
    if (darkNavTimer) {
      clearTimeout(darkNavTimer);
      darkNavTimer = null;
    }
    pendingDarkRoots.clear();
  }

  function applyTheme(theme) {
    const isDark = theme === "dark";
    document.documentElement.classList.toggle("ets-dark-theme", isDark);
    try {
      localStorage.setItem(STORAGE_KEY_THEME, isDark ? "dark" : "light");
    } catch (_) {}
    const btn = document.getElementById("ets-theme-btn");
    const iconEl = document.getElementById("ets-theme-icon");
    if (iconEl) {
      iconEl.innerHTML = isDark ? ICON_SUN_SVG : ICON_MOON_SVG;
    }
    if (btn) {
      btn.title = isDark ? "Включить светлую тему" : "Включить тёмную тему (бета)";
    }
    if (isDark) {
      polishDarkThemeDOM();
      startDarkObserver();
    } else {
      stopDarkObserver();
      clearDarkThemeMarkers();
    }
  }

  function syncLayoutGeometry() {
    const panel = document.getElementById("ets-auto-panel");
    const fabWrap = document.getElementById("ets-auto-fab-wrap");

    if (panel) {
      const headerEl = panel.querySelector(".ets-p-header");
      if (headerEl) {
        const etsLogo = findEtsLogoCached();
        if (etsLogo) {
          const h = Math.round(etsLogo.getBoundingClientRect().height);
          if (h >= 38 && h <= 80) headerEl.style.height = `${h}px`;
        }
      }
    }

    // 2. Выравниваем круглую кнопку строго по центру над синей кнопкой чата с небольшим зазором 8px
    if (fabWrap && !document.documentElement.classList.contains("ets-sidebar-open")) {
      const chatRoot = document.getElementById("chat21-container");
      let chatRect = null;
      if (chatRoot) {
        // Сначала пробуем найти круглый элемент внутри чата (или сам iframe лаунчера)
        const launcher = Array.from(
          chatRoot.querySelectorAll("button, [role='button'], iframe, div")
        ).filter((el) => {
          if (!isVisible(el)) return false;
          const r = el.getBoundingClientRect();
          return (
            r.width >= 48 &&
            r.width <= 84 &&
            r.height >= 48 &&
            r.height <= 84 &&
            Math.abs(r.width - r.height) <= 10 &&
            r.right > window.innerWidth - 90 &&
            r.bottom > window.innerHeight - 130
          );
        });
        if (launcher.length > 0) {
          // Берём самый компактный элемент (именно саму круглую кнопку, а не внешнюю обёртку с отступами)
          launcher.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
          chatRect = launcher[0].getBoundingClientRect();
        }
      }

      if (chatRect) {
        const fabBtn = document.getElementById("ets-auto-fab");
        const fabSize = (fabBtn && fabBtn.getBoundingClientRect().width) || 56;
        const viewportW = document.documentElement.clientWidth || window.innerWidth;
        const viewportH = document.documentElement.clientHeight || window.innerHeight;
        const gap = 8;
        const rightPx = Math.max(0, Math.round(viewportW - chatRect.right + (chatRect.width - fabSize) / 2) - 1);
        const bottomPx = Math.round(viewportH - chatRect.top + gap);
        fabWrap.style.right = `${rightPx}px`;
        fabWrap.style.bottom = `${bottomPx}px`;
      }
    }
  }

  function applyPageShrink(open) {
    document.documentElement.classList.toggle("ets-sidebar-open", open);
    const rootCandidates = [
      document.getElementById("container"),
      document.getElementById("root"),
      document.getElementById("app"),
    ].filter(Boolean);

    for (const el of rootCandidates) {
      if (open) {
        el.style.width = "calc(100vw - 376px)";
        el.style.maxWidth = "calc(100vw - 376px)";
      } else {
        el.style.width = "";
        el.style.maxWidth = "";
      }
    }
  }

  function setPanelOpen(open) {
    const panel = document.getElementById("ets-auto-panel");
    const fabWrap = document.getElementById("ets-auto-fab-wrap");
    if (!panel || !fabWrap) return;
    // Сначала сжимаем страницу и сразу открываем панель на всю высоту (top: 0..bottom: 0) — ноль рывков!
    applyPageShrink(open);
    syncLayoutGeometry();
    panel.classList.toggle("open", open);
    fabWrap.classList.toggle("hidden", open);
    if (open && !updateCheckedOnce) {
      updateCheckedOnce = true;
      checkForUpdates(true);
    }
  }

  function updateGarageCounterUI() {
    const garagesEl = document.getElementById("ets-garages");
    const badge = document.getElementById("ets-garage-count");
    const tasksHintCount = document.getElementById("ets-tasks-count");
    const wizTasksHintCount = document.getElementById("ets-wiz-tasks-count");
    if (!garagesEl || !badge) return;
    const count = parseGarages(garagesEl.value).length;
    badge.textContent = `${count}/${MAX_VEHICLES}`;
    const shown = String(Math.min(count, MAX_VEHICLES));
    if (tasksHintCount) tasksHintCount.textContent = shown;
    if (wizTasksHintCount) wizTasksHintCount.textContent = shown;
  }

  const ICON_PLUS_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`;
  const ICON_CHECK_CIRCLE_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>`;
  const ICON_LAYOUT_WIZARD_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="5" rx="1"></rect><rect x="3" y="10" width="18" height="4" rx="1"></rect><rect x="3" y="16" width="18" height="5" rx="1"></rect></svg>`;
  const ICON_LAYOUT_CLASSIC_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="8" height="4" rx="1"></rect><rect x="13" y="3" width="8" height="4" rx="1"></rect><rect x="3" y="10" width="18" height="11" rx="1"></rect></svg>`;

  function getSavedLayout() {
    try {
      return localStorage.getItem(STORAGE_KEY_LAYOUT) === "wizard" ? "wizard" : "classic";
    } catch (_) {
      return "classic";
    }
  }

  function setSoftButtonContent(btn, iconSvg, label, tagText = "") {
    if (!btn) return;
    btn.innerHTML = `<span class="ets-btn-ico">${iconSvg}</span><span>${label}</span>${tagText ? `<span class="ets-btn-tag">${tagText}</span>` : ""}`;
  }

  function openWizardStep(stepNum) {
    wizardOpenStep = Number(stepNum) || 1;
    document.querySelectorAll("#ets-sec-wizard .ets-acc-item").forEach((item) => {
      const s = Number(item.getAttribute("data-acc"));
      item.classList.toggle("open", s === wizardOpenStep);
      const badge = item.querySelector(".ets-step-num");
      if (badge) {
        badge.textContent = String(s);
        badge.className = s === wizardOpenStep ? "ets-step-num active" : "ets-step-num";
      }
    });
  }

  function markWizardStepDone(stepNum) {
    const s = Number(stepNum);
    if (!s) return;
    wizardDoneSteps.add(s);
    const next = s < 4 ? s + 1 : s;
    openWizardStep(next);
  }

  function syncVisibleSections() {
    const isSettings = activeTab === "settings";
    const isWizard = layoutMode === "wizard";

    const workCommon = document.getElementById("ets-work-common");
    const wizardPinned = document.getElementById("ets-wizard-pinned");
    const secPl = document.getElementById("ets-sec-pl");
    const secTasks = document.getElementById("ets-sec-tasks");
    const secWizard = document.getElementById("ets-sec-wizard");
    const secSettings = document.getElementById("ets-sec-settings");
    const progressWrap = document.getElementById("ets-progress-wrap");

    if (wizardPinned) wizardPinned.classList.toggle("visible", isWizard && !isSettings);
    if (workCommon) workCommon.classList.toggle("ets-p-section-hidden", isSettings);
    if (secPl) secPl.classList.toggle("ets-p-section-hidden", isWizard || activeTab !== "pl");
    if (secTasks) secTasks.classList.toggle("ets-p-section-hidden", isWizard || activeTab !== "tasks");
    if (secWizard) secWizard.classList.toggle("ets-p-section-hidden", !isWizard || isSettings);
    if (secSettings) secSettings.classList.toggle("ets-p-section-hidden", !isSettings);
    if (progressWrap) progressWrap.classList.toggle("ets-p-section-hidden", isSettings);
  }

  function updateMainActionButton() {
    const fillRow = document.getElementById("ets-footer-row-fill");
    const fillBtn = document.getElementById("ets-fill-pl-btn");
    const createBtn = document.getElementById("ets-create-pl-btn");
    const closePlBtn = document.getElementById("ets-close-pl-btn");
    const btn = document.getElementById("ets-main-action-btn");
    const countersRow = document.getElementById("ets-counters-row");
    const dryCheck = document.getElementById("ets-dry-check");
    if (!btn) return;

    const isDry = Boolean(dryCheck && dryCheck.checked);
    const isWizard = layoutMode === "wizard";

    // Обновляем кнопки шагов Мастера (Вариант B)
    const wizBtn1 = document.getElementById("ets-wiz-btn-1");
    const wizBtn3 = document.getElementById("ets-wiz-btn-3");
    const wizBtn4 = document.getElementById("ets-wiz-btn-4");
    if (wizBtn1) {
      wizBtn1.className = isDry ? "ets-p-btn ets-p-btn-dark" : "ets-p-btn ets-p-btn-green";
      if (isDry) {
        wizBtn1.innerHTML = `<span>Заполнить ПЛ</span><span class="ets-btn-tag">тест</span>`;
      } else {
        wizBtn1.textContent = "Заполнить и сохранить ПЛ";
      }
    }
    if (wizBtn3) {
      setSoftButtonContent(
        wizBtn3,
        ICON_CHECK_CIRCLE_SVG,
        "Закрыть ПЛ",
        CLOSE_PL_TEST_NO_CONFIRM || isDry ? "тест" : ""
      );
    }
    if (wizBtn4) {
      setSoftButtonContent(wizBtn4, ICON_PLUS_SVG, "Создать ПЛ", isDry ? "тест" : "");
    }

    if (isWizard) {
      if (fillRow) fillRow.classList.add("hidden");
      if (createBtn) createBtn.style.display = "none";
      if (closePlBtn) closePlBtn.style.display = "none";

      const showFooterMainBtn = activeTab === "settings" || isRunning;
      btn.style.display = showFooterMainBtn ? "" : "none";
      if (countersRow) countersRow.style.display = showFooterMainBtn ? "none" : "flex";

      if (activeTab === "settings") {
        btn.className = "ets-p-btn ets-p-btn-gray";
        btn.textContent = "← Вернуться к работе";
      } else if (isRunning) {
        btn.className = "ets-p-btn ets-p-btn-red";
        btn.textContent = "■ Остановить";
      }
      return;
    }

    // Классический вид
    if (countersRow) countersRow.style.display = "flex";
    const showPlMulti = activeTab === "pl" && !isRunning;
    if (fillRow) fillRow.classList.toggle("hidden", !showPlMulti);
    if (createBtn) createBtn.style.display = showPlMulti ? "" : "none";
    if (closePlBtn) closePlBtn.style.display = showPlMulti ? "" : "none";
    btn.style.display = showPlMulti ? "none" : "";

    if (showPlMulti) {
      if (fillBtn) {
        fillBtn.className = isDry ? "ets-p-btn ets-p-btn-dark" : "ets-p-btn ets-p-btn-green";
        if (isDry) {
          fillBtn.innerHTML = `<span>Заполнить ПЛ</span><span class="ets-btn-tag">тест</span>`;
        } else {
          fillBtn.textContent = "Заполнить и сохранить ПЛ";
        }
      }
      if (createBtn) {
        setSoftButtonContent(createBtn, ICON_PLUS_SVG, "Создать ПЛ", isDry ? "тест" : "");
      }
      if (closePlBtn) {
        setSoftButtonContent(
          closePlBtn,
          ICON_CHECK_CIRCLE_SVG,
          "Закрыть ПЛ",
          CLOSE_PL_TEST_NO_CONFIRM || isDry ? "тест" : ""
        );
      }
      return;
    }

    if (activeTab === "settings") {
      btn.className = "ets-p-btn ets-p-btn-gray";
      btn.textContent = "← Вернуться к работе";
      return;
    }

    if (isRunning) {
      btn.className = "ets-p-btn ets-p-btn-red";
      btn.textContent = "■ Остановить";
      return;
    }

    if (activeTab === "tasks") {
      btn.className = "ets-p-btn ets-p-btn-dark";
      btn.textContent = "Отфильтровать просроченные";
    }
  }

  function applyLayout(mode) {
    layoutMode = mode === "wizard" ? "wizard" : "classic";
    try {
      localStorage.setItem(STORAGE_KEY_LAYOUT, layoutMode);
    } catch (_) {}

    const panel = document.getElementById("ets-auto-panel");
    const layoutBtn = document.getElementById("ets-layout-btn");
    const wizardPinned = document.getElementById("ets-wizard-pinned");
    const bodyEl = panel && panel.querySelector(".ets-p-body");
    const workCommon = document.getElementById("ets-work-common");
    const secPl = document.getElementById("ets-sec-pl");
    const dateFields = document.getElementById("ets-date-fields");
    const dryWrap = document.getElementById("ets-dry-wrap");
    const wizStep1Dates = document.getElementById("ets-wiz-step1-dates");
    const footerRowMain = document.getElementById("ets-footer-row-main");
    const footerCloseBtn = document.getElementById("ets-footer-close-btn");
    const progressWrap = document.getElementById("ets-progress-wrap");
    const countersRow = document.getElementById("ets-counters-row");
    const logEl = document.getElementById("ets-log");

    if (panel) panel.classList.toggle("ets-layout-wizard", layoutMode === "wizard");
    if (layoutBtn) {
      layoutBtn.innerHTML = layoutMode === "wizard" ? ICON_LAYOUT_CLASSIC_SVG : ICON_LAYOUT_WIZARD_SVG;
      layoutBtn.title =
        layoutMode === "wizard"
          ? "Переключить на классический вид (вкладки)"
          : "Переключить на пошаговый вид (Вариант B)";
    }

    if (layoutMode === "wizard") {
      if (wizardPinned && workCommon) wizardPinned.appendChild(workCommon);
      if (wizardPinned && dryWrap) wizardPinned.appendChild(dryWrap);
      if (wizStep1Dates && dateFields) wizStep1Dates.appendChild(dateFields);
      if (footerRowMain && countersRow && footerCloseBtn) {
        footerRowMain.insertBefore(countersRow, footerCloseBtn);
      }
      openWizardStep(wizardOpenStep);
    } else {
      if (bodyEl && workCommon) bodyEl.insertBefore(workCommon, bodyEl.firstChild);
      if (secPl && dateFields) secPl.insertBefore(dateFields, secPl.firstChild);
      if (secPl && dryWrap && dateFields) {
        dateFields.insertAdjacentElement("afterend", dryWrap);
      }
      if (progressWrap && countersRow && logEl) {
        progressWrap.insertBefore(countersRow, logEl);
      }
    }

    syncVisibleSections();
    updateMainActionButton();
  }

  function switchTab(tab) {
    if (tab === "pl" || tab === "tasks") {
      prevWorkTab = tab;
    }
    activeTab = tab;

    const segPl = document.getElementById("ets-seg-pl");
    const segTasks = document.getElementById("ets-seg-tasks");
    const verBtn = document.getElementById("ets-ver-btn");

    if (segPl) segPl.classList.toggle("active", tab === "pl");
    if (segTasks) segTasks.classList.toggle("active", tab === "tasks");
    if (verBtn) verBtn.classList.toggle("active", tab === "settings");

    syncVisibleSections();
    updateMainActionButton();
  }

  const pillDetailsState = {
    okTitle: "Выполнено",
    skipTitle: "Пропущено",
    errTitle: "Не выполнены / Ошибки",
    ok: [],
    skip: [],
    err: [],
  };
  let activePillTipKey = null;
  let pillTipHideTimer = null;

  function renderPillTooltipContent(key) {
    const tip = document.getElementById("ets-pill-tooltip");
    if (!tip) return;
    const isOk = key === "ok";
    const isSkip = key === "skip";
    const items = isOk ? pillDetailsState.ok : isSkip ? pillDetailsState.skip : pillDetailsState.err;
    const baseTitle = isOk
      ? pillDetailsState.okTitle
      : isSkip
        ? pillDetailsState.skipTitle
        : pillDetailsState.errTitle;

    tip.classList.remove("ets-ptip-ok", "ets-ptip-warn", "ets-ptip-err");
    tip.classList.add(isOk ? "ets-ptip-ok" : isSkip ? "ets-ptip-warn" : "ets-ptip-err");

    tip.innerHTML = "";
    const head = document.createElement("div");
    head.className = "ets-ptip-head";
    head.textContent = `${baseTitle} (${items.length})`;
    tip.appendChild(head);

    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "ets-ptip-empty";
      empty.textContent = "Список пуст";
      tip.appendChild(empty);
      return;
    }

    const ul = document.createElement("ul");
    ul.className = "ets-ptip-list";
    items.forEach((txt) => {
      const li = document.createElement("li");
      li.textContent = txt;
      ul.appendChild(li);
    });
    tip.appendChild(ul);
  }

  function showPillTooltip(key, anchorEl) {
    const tip = document.getElementById("ets-pill-tooltip");
    if (!tip || !anchorEl) return;
    if (pillTipHideTimer) {
      clearTimeout(pillTipHideTimer);
      pillTipHideTimer = null;
    }
    activePillTipKey = key;
    renderPillTooltipContent(key);
    tip.classList.add("visible");

    const rect = anchorEl.getBoundingClientRect();
    const tipW = tip.offsetWidth || 240;
    const tipH = tip.offsetHeight || 80;

    let left = rect.left;
    const maxLeft = window.innerWidth - tipW - 10;
    if (left > maxLeft) left = maxLeft;
    if (left < 10) left = 10;

    let top = rect.top - tipH - 8;
    if (top < 10) top = rect.bottom + 8;

    tip.style.left = `${Math.round(left)}px`;
    tip.style.top = `${Math.round(top)}px`;
  }

  function scheduleHidePillTooltip() {
    if (pillTipHideTimer) clearTimeout(pillTipHideTimer);
    pillTipHideTimer = setTimeout(() => {
      const tip = document.getElementById("ets-pill-tooltip");
      if (tip) tip.classList.remove("visible");
      activePillTipKey = null;
    }, 130);
  }

  function updateProgressUI(done, total, okCount, skipCount, errCount, details = null) {
    const box = document.getElementById("ets-prog-box");
    const fill = document.getElementById("ets-prog-fill");
    const pctEl = document.getElementById("ets-prog-pct");
    const labelEl = document.getElementById("ets-prog-label");
    const cOk = document.getElementById("ets-cnt-ok");
    const cSkip = document.getElementById("ets-cnt-skip");
    const cErr = document.getElementById("ets-cnt-err");

    if (details) {
      if (details.okTitle) pillDetailsState.okTitle = details.okTitle;
      if (details.skipTitle) pillDetailsState.skipTitle = details.skipTitle;
      if (details.errTitle) pillDetailsState.errTitle = details.errTitle;
      if (Array.isArray(details.ok)) pillDetailsState.ok = details.ok.slice();
      if (Array.isArray(details.skip)) pillDetailsState.skip = details.skip.slice();
      if (Array.isArray(details.err)) pillDetailsState.err = details.err.slice();
    }

    if (box) box.style.display = total > 0 ? "block" : "none";
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    if (fill) fill.style.width = `${pct}%`;
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (labelEl) labelEl.textContent = `${done} / ${total}`;
    if (cOk) cOk.textContent = `✓ ${okCount}`;
    if (cSkip) cSkip.textContent = `⏭ ${skipCount}`;
    if (cErr) cErr.textContent = `✕ ${errCount}`;

    if (activePillTipKey) {
      renderPillTooltipContent(activePillTipKey);
    }
  }

  function createPanelUI() {
    if (document.getElementById("ets-auto-panel")) return;

    // Круглая кнопка над чатом (Вариант A: 56x56, фирменный зелёный ЕТС #7ab839)
    const fabWrap = document.createElement("div");
    fabWrap.id = "ets-auto-fab-wrap";
    fabWrap.innerHTML = `
      <div id="ets-auto-fab-tip">Автозаполнение ПЛ · v${CURRENT_VERSION}</div>
      <button id="ets-auto-fab" type="button" aria-label="Открыть панель Автозаполнение ПЛ">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
          <polyline points="14 2 14 8 20 8"></polyline>
          <path d="M13 11l-3 5h4l-2 4" stroke-width="2.1"></path>
        </svg>
        <span id="ets-fab-dot"></span>
      </button>
    `;
    document.body.appendChild(fabWrap);

    // Боковая панель (Сайдбар ЕТС, Вариант 2)
    const panel = document.createElement("div");
    panel.id = "ets-auto-panel";
    panel.innerHTML = `
      <div class="ets-p-header">
        <div class="ets-p-title">
          <span class="ets-p-badge">ЕТС</span>
          <span>Автозаполнение ПЛ</span>
        </div>
        <div class="ets-p-header-actions">
          <button class="ets-p-theme-btn" id="ets-layout-btn" type="button" title="Переключить на пошаговый вид (Вариант B)" aria-label="Сменить оформление">
            ${ICON_LAYOUT_WIZARD_SVG}
          </button>
          <button class="ets-p-theme-btn" id="ets-theme-btn" type="button" title="Включить тёмную тему (бета)" aria-label="Сменить тему">
            <span id="ets-theme-icon" class="ets-theme-icon">${ICON_MOON_SVG}</span>
            <span class="ets-theme-beta">β</span>
          </button>
          <button class="ets-p-ver-btn" id="ets-ver-btn" type="button" title="Обновление и настройки">
            <span>v${CURRENT_VERSION}</span>
            <span class="ets-ver-dot" id="ets-ver-dot"></span>
          </button>
        </div>
      </div>

      <div class="ets-p-beta-banner" id="ets-beta-banner">
        <span class="ets-beta-tag">β</span>
        <span>Тёмная тема находится в разработке — часть информации может отображаться некорректно.</span>
      </div>

      <div class="ets-p-update-banner" id="ets-update-banner">
        <span id="ets-update-text" style="font-weight:700;"></span>
        <div class="ets-p-update-actions">
          <button class="ets-p-btn ets-p-btn-green" id="ets-update-reload-btn" type="button" style="padding:4px 10px; font-size:12px;">
            Подробнее
          </button>
          <button class="ets-p-update-close" id="ets-update-close-btn" type="button" title="Скрыть уведомление" aria-label="Скрыть уведомление">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>

      <div class="ets-p-tabs-bar">
        <div class="ets-p-seg">
          <button class="ets-p-seg-btn active" id="ets-seg-pl" type="button">Путевые листы</button>
          <button class="ets-p-seg-btn" id="ets-seg-tasks" type="button">Задания</button>
        </div>
      </div>

      <!-- Закреплённый верх для пошагового вида (Вариант B) -->
      <div class="ets-wizard-pinned" id="ets-wizard-pinned"></div>

      <div class="ets-p-body">
        <!-- Общий блок гаражных номеров (для ПЛ и Заданий) -->
        <div id="ets-work-common" class="ets-p-field">
          <div class="ets-p-row" style="justify-content: space-between; flex-wrap: nowrap;">
            <div class="ets-p-row" style="gap:6px; flex-wrap: nowrap; min-width: 0;">
              <span class="ets-p-label">Гаражные номера</span>
              <span class="ets-p-count-badge" id="ets-garage-count">0/${MAX_VEHICLES}</span>
            </div>
            <div class="ets-p-row" style="gap:5px; flex-wrap: nowrap; flex-shrink: 0;">
              <label class="ets-p-mini-btn" title="Загрузить список из .txt">
                Загрузить .txt
                <input type="file" id="ets-file-input" accept=".txt,text/plain" style="display:none;" />
              </label>
              <button class="ets-p-mini-btn" id="ets-btn-download" type="button" title="Сохранить чистый garages.txt">
                Скачать
              </button>
            </div>
          </div>
          <textarea class="ets-p-textarea" id="ets-garages" placeholder="6244&#10;6245&#10;12284&#10;13447"></textarea>
        </div>

        <!-- Вкладка: Путевые листы (поля дат и времени оставлены как прежде) -->
        <div id="ets-sec-pl" style="display:flex; flex-direction:column; gap:10px;">
          <div id="ets-date-fields" style="display:flex; flex-direction:column; gap:8px;">
            <div class="ets-p-field">
              <label class="ets-p-label">Выезд факт. (дата и время):</label>
              <div class="ets-p-row">
                <select class="ets-p-input" id="ets-dep-mode" style="flex:1.4;">
                  <option value="same">День открытия</option>
                  <option value="next">След. день (+1)</option>
                  <option value="prev">Пред. день (-1)</option>
                  <option value="custom">Своя дата</option>
                </select>
                <input class="ets-p-input" id="ets-dep-date" type="date" style="flex:1.2; display:none;" />
                <input class="ets-p-input" id="ets-dep-time" value="08:00" style="width:68px; flex:none;" placeholder="08:00" />
              </div>
            </div>

            <div class="ets-p-field">
              <label class="ets-p-label">Возврат факт. (дата и время):</label>
              <div class="ets-p-row">
                <select class="ets-p-input" id="ets-ret-mode" style="flex:1.4;">
                  <option value="same">День открытия</option>
                  <option value="next">След. день (+1)</option>
                  <option value="prev">Пред. день (-1)</option>
                  <option value="custom">Своя дата</option>
                </select>
                <input class="ets-p-input" id="ets-ret-date" type="date" style="flex:1.2; display:none;" />
                <input class="ets-p-input" id="ets-ret-time" value="21:00" style="width:68px; flex:none;" placeholder="21:00" />
              </div>
            </div>
          </div>

          <label class="ets-p-check-row" id="ets-dry-wrap" title="Пауза для проверки без сохранения, выдачи и закрытия ПЛ">
            <input type="checkbox" id="ets-dry-check" />
            <span>Тестовый режим</span>
          </label>

          <details class="ets-p-guide" open>
            <summary>Порядок закрытия дежурных ПЛ</summary>
            <ol class="ets-p-guide-steps">
              <li>Укажите гаражные номера и даты/время выше.</li>
              <li>Нажмите <b>«Заполнить и сохранить ПЛ»</b> — заполнятся время, счётчики, топливо и «Заправок не было».</li>
              <li>Перейдите в <b>«Задания → Журнал заданий»</b> и закройте просроченные задания на вкладке <b>«Задания»</b>.</li>
              <li>Вернитесь в <b>«Журнал ПЛ»</b> → нажмите <b>«Закрыть ПЛ»</b>, затем при необходимости <b>«Создать ПЛ»</b>.</li>
            </ol>
          </details>
        </div>

        <!-- Вкладка: Задания -->
        <div id="ets-sec-tasks" class="ets-p-section-hidden">
          <details class="ets-p-guide" open>
            <summary>Шаг 3 — закрытие просроченных заданий</summary>
            <ol class="ets-p-guide-steps">
              <li>Откройте в ЕТС <b>«Задания → Журнал заданий»</b>.</li>
              <li>Нажмите <b>«Отфильтровать просроченные»</b> — выставится статус «Просрочено» и добавятся все авто (<b id="ets-tasks-count">0</b> шт.).</li>
              <li>Вручную отметьте нужные задания галочками и нажмите <b>«Выполнено»</b>.</li>
              <li>Вернитесь в <b>«Журнал путевых листов»</b> (вкладка «Путевые листы»), чтобы закрыть готовые ПЛ.</li>
            </ol>
          </details>
        </div>

        <!-- Пошаговый мастер (Вариант B: Аккордеон на одном экране) -->
        <div id="ets-sec-wizard" class="ets-sec-wizard ets-p-section-hidden">
          <div class="ets-acc-item open" data-acc="1">
            <div class="ets-acc-head" data-acc-toggle="1">
              <div class="ets-acc-head-left">
                <span class="ets-step-num active">1</span>
                <span class="ets-acc-title">Заполнить и сохранить ПЛ</span>
              </div>
              <span class="ets-acc-chev">▾</span>
            </div>
            <div class="ets-acc-body">
              <div class="ets-wiz-muted">Заполнит фактические выезд/возврат, все счётчики, топливо и «Заправок не было» без закрытия ПЛ.</div>
              <div id="ets-wiz-step1-dates"></div>
              <button class="ets-p-btn ets-p-btn-green" id="ets-wiz-btn-1" type="button" style="width:100%;">
                Заполнить и сохранить ПЛ
              </button>
            </div>
          </div>

          <div class="ets-acc-item" data-acc="2">
            <div class="ets-acc-head" data-acc-toggle="2">
              <div class="ets-acc-head-left">
                <span class="ets-step-num">2</span>
                <span class="ets-acc-title">Просроченные задания</span>
              </div>
              <span class="ets-acc-chev">▾</span>
            </div>
            <div class="ets-acc-body">
              <div class="ets-wiz-muted">В «Задания → Журнал заданий» выставит «Просрочено» и добавит все авто (<b id="ets-wiz-tasks-count">0</b> шт.). Галочки и «Выполнено» вручную.</div>
              <button class="ets-p-btn ets-p-btn-dark" id="ets-wiz-btn-2" type="button" style="width:100%;">
                Отфильтровать просроченные
              </button>
            </div>
          </div>

          <div class="ets-acc-item" data-acc="3">
            <div class="ets-acc-head" data-acc-toggle="3">
              <div class="ets-acc-head-left">
                <span class="ets-step-num">3</span>
                <span class="ets-acc-title">Закрыть готовые ПЛ</span>
              </div>
              <span class="ets-acc-chev">▾</span>
            </div>
            <div class="ets-acc-body">
              <div class="ets-wiz-muted">В «Журнале ПЛ» откроет каждый активный ПЛ из списка, нажмёт «Закрыть ПЛ» и подтвердит «Да».</div>
              <button class="ets-p-btn ets-p-btn-soft ets-p-btn-soft-close" id="ets-wiz-btn-3" type="button" style="width:100%;">
                <span class="ets-btn-ico">${ICON_CHECK_CIRCLE_SVG}</span><span>Закрыть ПЛ</span>
              </button>
            </div>
          </div>

          <div class="ets-acc-item" data-acc="4">
            <div class="ets-acc-head" data-acc-toggle="4">
              <div class="ets-acc-head-left">
                <span class="ets-step-num">4</span>
                <span class="ets-acc-title">Создать новые дежурные ПЛ</span>
              </div>
              <span class="ets-acc-chev">▾</span>
            </div>
            <div class="ets-acc-body">
              <div class="ets-wiz-muted">Создаст ПЛ (городской + вид перевозки по own_needs_garages.txt), выдаст, соберёт все PDF и скачает общий PDF + ZIP-архив по файлам.</div>
              <button class="ets-p-btn ets-p-btn-soft ets-p-btn-soft-create" id="ets-wiz-btn-4" type="button" style="width:100%;">
                <span class="ets-btn-ico">${ICON_PLUS_SVG}</span><span>Создать ПЛ</span>
              </button>
            </div>
          </div>
        </div>

        <!-- Вкладка: Обновление (открывается по клику на версию) -->
        <div id="ets-sec-settings" class="ets-p-section-hidden" style="display:flex; flex-direction:column; gap:10px;">
          <div class="ets-p-info-card" style="display:flex; flex-direction:column; gap:8px;">
            <div class="ets-p-row" style="justify-content: space-between;">
              <span class="ets-p-label">Обновление</span>
              <span id="ets-upd-remote-ver" style="font-size:12px; font-weight:700; color:#387c35; display:none;"></span>
            </div>
            <div id="ets-upd-status" style="font-size:12px; color:#555;">Нажмите «Проверить обновления».</div>
            <div class="ets-upd-changelog" id="ets-upd-changelog"></div>
            <div class="ets-p-row">
              <button class="ets-p-btn ets-p-btn-dark" id="ets-btn-check-update" type="button" style="flex:1; padding:6px 8px; font-size:12px;">
                Проверить обновления
              </button>
              <button class="ets-p-btn ets-p-btn-gray" id="ets-btn-reload-ext" type="button" style="padding:6px 10px; font-size:12px;" title="Перезапустить расширение">
                Перезапуск
              </button>
            </div>
          </div>
        </div>

        <!-- Пауза для тестового режима -->
        <div class="ets-p-drybar" id="ets-drybar">
          <div id="ets-drybar-text" style="font-size:12px; font-weight:600; color:#bf360c;"></div>
          <button class="ets-p-btn ets-p-btn-amber" id="ets-btn-continue" type="button" style="padding:6px 10px; font-size:12px;">
            Продолжить (закрыть окно без изменений)
          </button>
        </div>

        <!-- Прогресс, статус и сворачиваемый журнал -->
        <div id="ets-progress-wrap" class="ets-p-progress-wrap">
          <div id="ets-prog-box" style="display:none;">
            <div class="ets-p-row" style="justify-content: space-between; font-size:11.5px; margin-bottom:4px;">
              <span id="ets-prog-label" style="font-weight:600; color:#333;">0 / 0</span>
              <span id="ets-prog-pct" style="font-weight:700; color:#387c35;">0%</span>
            </div>
            <div class="ets-p-prog-track"><div class="ets-p-prog-fill" id="ets-prog-fill"></div></div>
          </div>

          <div class="ets-p-counters" id="ets-counters-row">
            <div class="ets-p-pills">
              <span class="ets-pill ets-pill-ok" id="ets-cnt-ok">✓ 0</span>
              <span class="ets-pill ets-pill-warn" id="ets-cnt-skip">⏭ 0</span>
              <span class="ets-pill ets-pill-err" id="ets-cnt-err">✕ 0</span>
            </div>
            <button class="ets-p-link-btn" id="ets-toggle-log-btn" type="button">Показать журнал</button>
          </div>

          <div id="ets-pill-tooltip" role="tooltip"></div>

          <div class="ets-p-log" id="ets-log"></div>
        </div>
      </div>

      <!-- Закреплённый футер сайдбара (кнопка закрытия × внизу справа — прямо рядом с кнопкой открытия) -->
      <div class="ets-p-footer" id="ets-p-footer">
        <div class="ets-p-footer-row" id="ets-footer-row-fill">
          <button class="ets-p-btn ets-p-btn-green" id="ets-fill-pl-btn" type="button" style="flex:1;">
            Заполнить и сохранить ПЛ
          </button>
        </div>
        <div class="ets-p-footer-row" id="ets-footer-row-main">
          <button class="ets-p-btn ets-p-btn-soft ets-p-btn-soft-create" id="ets-create-pl-btn" type="button" style="flex:1; padding:7px 8px; font-size:12px; white-space:nowrap;">
            <span class="ets-btn-ico">${ICON_PLUS_SVG}</span><span>Создать ПЛ</span>
          </button>
          <button class="ets-p-btn ets-p-btn-soft ets-p-btn-soft-close" id="ets-close-pl-btn" type="button" style="flex:1.18; padding:7px 8px; font-size:12px; white-space:nowrap;">
            <span class="ets-btn-ico">${ICON_CHECK_CIRCLE_SVG}</span><span>Закрыть ПЛ</span>${CLOSE_PL_TEST_NO_CONFIRM ? `<span class="ets-btn-tag">тест</span>` : ""}
          </button>
          <button class="ets-p-btn ets-p-btn-dark" id="ets-main-action-btn" type="button" style="flex:1; display:none;">
            Отфильтровать просроченные
          </button>
          <button class="ets-p-btn ets-p-btn-gray" id="ets-footer-close-btn" type="button" title="Закрыть панель" aria-label="Закрыть панель" style="width:38px; height:34px; padding:0; flex:none;">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(panel);

    // Всплывающие подсказки со списком машин при наведении на счётчики (✓ / ⏭ / ✕)
    const pillTipEl = document.getElementById("ets-pill-tooltip");
    [
      ["ok", document.getElementById("ets-cnt-ok")],
      ["skip", document.getElementById("ets-cnt-skip")],
      ["err", document.getElementById("ets-cnt-err")],
    ].forEach(([key, el]) => {
      if (!el) return;
      el.addEventListener("mouseenter", () => showPillTooltip(key, el));
      el.addEventListener("mouseleave", scheduleHidePillTooltip);
    });
    if (pillTipEl) {
      pillTipEl.addEventListener("mouseenter", () => {
        if (pillTipHideTimer) {
          clearTimeout(pillTipHideTimer);
          pillTipHideTimer = null;
        }
      });
      pillTipEl.addEventListener("mouseleave", scheduleHidePillTooltip);
    }

    // Восстановление сохранённых данных
    const garagesEl = document.getElementById("ets-garages");
    const depModeEl = document.getElementById("ets-dep-mode");
    const depDateEl = document.getElementById("ets-dep-date");
    const depEl = document.getElementById("ets-dep-time");
    const retModeEl = document.getElementById("ets-ret-mode");
    const retDateEl = document.getElementById("ets-ret-date");
    const retEl = document.getElementById("ets-ret-time");
    const dryCheckEl = document.getElementById("ets-dry-check");

    const syncCustomDateVisibility = () => {
      const depCustom = depModeEl.value === "custom";
      depDateEl.style.display = depCustom ? "block" : "none";
      if (depCustom && !depDateEl.value) depDateEl.value = todayIso(0);

      const retCustom = retModeEl.value === "custom";
      retDateEl.style.display = retCustom ? "block" : "none";
      if (retCustom && !retDateEl.value) retDateEl.value = todayIso(1);
    };

    try {
      const savedGarages = localStorage.getItem(STORAGE_KEY_GARAGES);
      if (savedGarages) garagesEl.value = savedGarages;
      const savedOpts = JSON.parse(localStorage.getItem(STORAGE_KEY_OPTS) || "{}");
      if (savedOpts.departureDateMode) depModeEl.value = savedOpts.departureDateMode;
      if (savedOpts.departureCustomDate) depDateEl.value = savedOpts.departureCustomDate;
      if (savedOpts.departureTime) depEl.value = savedOpts.departureTime;
      if (savedOpts.returnDateMode) retModeEl.value = savedOpts.returnDateMode;
      if (savedOpts.returnCustomDate) retDateEl.value = savedOpts.returnCustomDate;
      if (savedOpts.returnTime) retEl.value = savedOpts.returnTime;
    } catch (_) {}
    syncCustomDateVisibility();
    updateGarageCounterUI();

    const saveInputs = () => {
      syncCustomDateVisibility();
      updateGarageCounterUI();
      try {
        localStorage.setItem(STORAGE_KEY_GARAGES, garagesEl.value);
        localStorage.setItem(
          STORAGE_KEY_OPTS,
          JSON.stringify({
            departureDateMode: depModeEl.value || "same",
            departureCustomDate: depDateEl.value || "",
            departureTime: depEl.value.trim() || "08:00",
            returnDateMode: retModeEl.value || "same",
            returnCustomDate: retDateEl.value || "",
            returnTime: retEl.value.trim() || "21:00",
          })
        );
      } catch (_) {}
    };
    garagesEl.addEventListener("input", saveInputs);
    depModeEl.addEventListener("change", saveInputs);
    depDateEl.addEventListener("change", saveInputs);
    depEl.addEventListener("input", saveInputs);
    retModeEl.addEventListener("change", saveInputs);
    retDateEl.addEventListener("change", saveInputs);
    retEl.addEventListener("input", saveInputs);
    dryCheckEl.addEventListener("change", updateMainActionButton);

    // Загрузка конфигурации обновлений из github.json
    (async () => {
      try {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL) {
          const resp = await fetch(chrome.runtime.getURL("github.json"));
          if (resp.ok) {
            const parsed = await resp.json();
            ghConfigCache = { ...ghConfigCache, ...parsed };
          }
        }
      } catch (_) {}
    })();

    // Загрузка .txt (поддержка UTF-8 и Windows-1251)
    document.getElementById("ets-file-input").addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      let text = "";
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      } catch (_) {
        text = new TextDecoder("windows-1251").decode(buf);
      }
      garagesEl.value = text.replace(/^\uFEFF/, "").trim();
      saveInputs();
      const cnt = parseGarages(garagesEl.value).length;
      setStatus(`Загружен файл ${file.name} (${cnt} авто).`);
      appendLog(`Загружен файл ${file.name} (${cnt} авто)`, "info");
      e.target.value = "";
    });

    // Открытие/закрытие боковой панели
    document.getElementById("ets-auto-fab").addEventListener("click", () => setPanelOpen(true));
    document.getElementById("ets-footer-close-btn").addEventListener("click", () => setPanelOpen(false));

    // Переключение вкладок
    document.getElementById("ets-seg-pl").addEventListener("click", () => switchTab("pl"));
    document.getElementById("ets-seg-tasks").addEventListener("click", () => switchTab("tasks"));
    document.getElementById("ets-ver-btn").addEventListener("click", () => {
      dismissUpdateBanner();
      switchTab(activeTab === "settings" ? prevWorkTab : "settings");
    });

    // Сворачивание/разворачивание журнала
    const toggleLog = () => {
      const logEl = document.getElementById("ets-log");
      if (!logEl) return;
      const isOpen = logEl.classList.toggle("open");
      const b1 = document.getElementById("ets-toggle-log-btn");
      if (b1) b1.textContent = isOpen ? "Скрыть журнал" : "Показать журнал";
    };
    document.getElementById("ets-toggle-log-btn").addEventListener("click", toggleLog);

    // Кнопка «Заполнить и сохранить ПЛ»
    document.getElementById("ets-fill-pl-btn").addEventListener("click", () => {
      if (isRunning) return;
      runBatch(Boolean(dryCheckEl.checked));
    });

    // Кнопка «Создать ПЛ»
    document.getElementById("ets-create-pl-btn").addEventListener("click", () => {
      if (isRunning) return;
      runCreateBatch(Boolean(dryCheckEl.checked));
    });

    // Кнопка «Закрыть ПЛ»
    document.getElementById("ets-close-pl-btn").addEventListener("click", () => {
      if (isRunning) return;
      runCloseBatch(Boolean(dryCheckEl.checked));
    });

    // Кнопка для «Заданий», «Настроек» и «■ Остановить»
    document.getElementById("ets-main-action-btn").addEventListener("click", () => {
      if (activeTab === "settings") {
        switchTab(prevWorkTab);
        return;
      }
      if (isRunning) {
        stopRequested = true;
        setStatus("Остановка...");
        if (dryRunContinueResolver) {
          dryRunContinueResolver();
          dryRunContinueResolver = null;
        }
        return;
      }
      if (activeTab === "tasks") {
        runTasksFilter();
      }
    });

    document.getElementById("ets-btn-continue").addEventListener("click", () => {
      if (dryRunContinueResolver) {
        dryRunContinueResolver();
        dryRunContinueResolver = null;
      }
    });
    document.getElementById("ets-btn-download").addEventListener("click", downloadGarages);
    document.getElementById("ets-btn-check-update").addEventListener("click", () => {
      if (updateAvailable) {
        runOneClickUpdate();
      } else {
        checkForUpdates(false);
      }
    });
    document.getElementById("ets-btn-reload-ext").addEventListener("click", reloadExtensionAndPage);
    document.getElementById("ets-update-reload-btn").addEventListener("click", () => {
      dismissUpdateBanner();
      switchTab("settings");
    });
    document.getElementById("ets-update-close-btn").addEventListener("click", dismissUpdateBanner);

    // Кнопки шагов и аккордеон пошагового вида (Вариант B)
    document.querySelectorAll("#ets-sec-wizard [data-acc-toggle]").forEach((head) => {
      head.addEventListener("click", () => {
        openWizardStep(head.getAttribute("data-acc-toggle"));
      });
    });
    document.getElementById("ets-wiz-btn-1").addEventListener("click", () => {
      if (isRunning) return;
      runBatch(Boolean(dryCheckEl.checked));
    });
    document.getElementById("ets-wiz-btn-2").addEventListener("click", () => {
      if (isRunning) return;
      runTasksFilter();
    });
    document.getElementById("ets-wiz-btn-3").addEventListener("click", () => {
      if (isRunning) return;
      runCloseBatch(Boolean(dryCheckEl.checked));
    });
    document.getElementById("ets-wiz-btn-4").addEventListener("click", () => {
      if (isRunning) return;
      runCreateBatch(Boolean(dryCheckEl.checked));
    });

    // Переключение оформления (Классический вид / Пошаговый мастер Вариант B)
    applyLayout(getSavedLayout());
    document.getElementById("ets-layout-btn").addEventListener("click", () => {
      if (isRunning) return;
      applyLayout(layoutMode === "wizard" ? "classic" : "wizard");
    });

    // Переключение темы (сохраняется между перезагрузками)
    applyTheme(getSavedTheme());
    document.getElementById("ets-theme-btn").addEventListener("click", () => {
      const next = document.documentElement.classList.contains("ets-dark-theme") ? "light" : "dark";
      applyTheme(next);
    });

    // Автовыравнивание относительно шапки ЕТС, футера и виджета чата (чат может догрузиться позже)
    syncLayoutGeometry();
    let resizeTimer = null;
    window.addEventListener("resize", () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(syncLayoutGeometry, 150);
    });
    window.addEventListener("hashchange", () =>
      setTimeout(() => {
        syncLayoutGeometry();
        if (document.documentElement.classList.contains("ets-dark-theme")) {
          refreshDarkNavbarAndFooter();
        }
      }, 250)
    );
    let alignAttempts = 0;
    const alignTimer = setInterval(() => {
      syncLayoutGeometry();
      alignAttempts++;
      const fabWrap = document.getElementById("ets-auto-fab-wrap");
      const aligned = Boolean(fabWrap && fabWrap.style.bottom && cachedEtsLogo);
      if (aligned || alignAttempts >= 12) clearInterval(alignTimer);
    }, 500);
  }

  function reloadExtensionAndPage() {
    try {
      sessionStorage.removeItem(SESSION_KEY_BANNER_DISMISSED);
    } catch (_) {}
    setStatus("Перезапуск расширения...");
    const updStatus = document.getElementById("ets-upd-status");
    if (updStatus) updStatus.textContent = "Перезапуск расширения...";
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({ type: "ETS_RELOAD_EXTENSION" }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    }
    setTimeout(() => {
      window.location.reload();
    }, 750);
  }

  function runOneClickUpdate() {
    const settingsBtn = document.getElementById("ets-btn-check-update");
    const updStatus = document.getElementById("ets-upd-status");
    const bannerTxt = document.getElementById("ets-update-text");

    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      return;
    }

    const setUpdateBtnsState = (busy) => {
      if (settingsBtn && updateAvailable) {
        settingsBtn.disabled = busy;
        settingsBtn.textContent = busy ? "Обновление..." : "Обновить";
      }
    };

    setUpdateBtnsState(true);
    if (updStatus) updStatus.textContent = "Скачивание и установка обновления...";

    chrome.runtime.sendMessage(
      {
        type: "ETS_RUN_NATIVE_UPDATE",
        repo: ghConfigCache.repo,
        branch: ghConfigCache.branch,
        path: ghConfigCache.path,
      },
      (resp) => {
        if (chrome.runtime.lastError || !resp) {
          const msg = chrome.runtime.lastError ? chrome.runtime.lastError.message : "нет ответа";
          setUpdateBtnsState(false);
          if (updStatus) updStatus.textContent = `Ошибка обновления: ${msg}`;
          appendLog(`[ОШИБКА] Обновление: ${msg}`, "err");
          openLogPanel();
          return;
        }

        if (!resp.ok) {
          setUpdateBtnsState(false);
          const hint = resp.needsInstall
            ? "Запустите 1 раз install_updater.bat (Windows) или install_updater_mac.sh (Mac)."
            : resp.error;
          if (updStatus) updStatus.textContent = hint;
          appendLog(`[ОБНОВЛЕНИЕ] ${hint}`, "warn");
          openLogPanel();
          return;
        }

        const verStr = resp.version ? `v${resp.version}` : "новой версии";
        if (bannerTxt) bannerTxt.textContent = `Обновлено до ${verStr}! Перезагрузка...`;
        if (updStatus) updStatus.textContent = `Обновлено до ${verStr}! Перезагрузка страницы...`;
        setTimeout(() => {
          window.location.reload();
        }, 900);
      }
    );
  }

  function renderUpdateChangelog(remoteVersion, changelog) {
    const box = document.getElementById("ets-upd-changelog");
    if (!box) return;
    box.innerHTML = "";
    if (!remoteVersion) {
      box.classList.remove("visible");
      return;
    }

    const titleEl = document.createElement("div");
    titleEl.className = "ets-upd-changelog-title";
    titleEl.textContent =
      changelog && changelog.title
        ? `Что нового — ${changelog.title}:`
        : "Что нового:";
    box.appendChild(titleEl);

    const listEl = document.createElement("ul");
    listEl.className = "ets-upd-changelog-list";
    const items =
      changelog && Array.isArray(changelog.changes) && changelog.changes.length
        ? changelog.changes
        : ["Улучшения стабильности и исправления ошибок."];
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = String(item);
      listEl.appendChild(li);
    }
    box.appendChild(listEl);
    box.classList.add("visible");
  }

  function setUpdateIndicators(hasUpdate, remoteVersion, changelog = null) {
    updateAvailable = Boolean(hasUpdate);
    const banner = document.getElementById("ets-update-banner");
    const txt = document.getElementById("ets-update-text");
    const fabDot = document.getElementById("ets-fab-dot");
    const verDot = document.getElementById("ets-ver-dot");
    const settingsBtn = document.getElementById("ets-btn-check-update");
    const remoteVerEl = document.getElementById("ets-upd-remote-ver");

    if (remoteVerEl) {
      if (hasUpdate && remoteVersion) {
        remoteVerEl.textContent = `v${remoteVersion}`;
        remoteVerEl.style.display = "inline";
      } else {
        remoteVerEl.textContent = "";
        remoteVerEl.style.display = "none";
      }
    }

    if (banner && txt) {
      if (hasUpdate) {
        txt.textContent = `Доступно обновление v${remoteVersion}`;
        if (!updateBannerDismissed) {
          banner.classList.add("visible");
        }
      } else {
        banner.classList.remove("visible");
      }
    }
    renderUpdateChangelog(hasUpdate ? remoteVersion : "", hasUpdate ? changelog : null);
    if (settingsBtn) {
      if (hasUpdate) {
        settingsBtn.textContent = "Обновить";
        settingsBtn.className = "ets-p-btn ets-p-btn-green";
      } else {
        settingsBtn.textContent = "Проверить обновления";
        settingsBtn.className = "ets-p-btn ets-p-btn-dark";
      }
    }
    if (fabDot) fabDot.classList.toggle("visible", hasUpdate);
    if (verDot) verDot.classList.toggle("visible", hasUpdate);
  }

  async function checkForUpdates(silent = false) {
    const updStatus = document.getElementById("ets-upd-status");
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id || !chrome.runtime.sendMessage) {
      if (!silent && updStatus) updStatus.textContent = "Доступно только в установленном расширении.";
      return;
    }

    if (!silent && updStatus) updStatus.textContent = "Проверка обновлений...";

    try {
      chrome.runtime.sendMessage(
        {
          type: "ETS_CHECK_UPDATE",
          repo: ghConfigCache.repo,
          branch: ghConfigCache.branch,
          path: ghConfigCache.path,
        },
        (resp) => {
          if (chrome.runtime.lastError || !resp) {
            if (!silent && updStatus) updStatus.textContent = "Не удалось проверить обновления.";
            return;
          }
          if (!resp.ok) {
            if (!silent && updStatus) updStatus.textContent = `Ошибка проверки: ${resp.error}`;
            return;
          }

          if (resp.hasUpdate) {
            setUpdateIndicators(true, resp.remoteVersion, resp.changelog || null);
            if (updStatus) {
              updStatus.textContent = "Доступно обновление.";
            }
          } else {
            setUpdateIndicators(false, "", null);
            if (!silent && updStatus) {
              updStatus.textContent = "У вас установлена актуальная версия.";
            }
          }
        }
      );
    } catch (_) {
      if (!silent && updStatus) updStatus.textContent = "Обновите страницу (F5) после перезапуска расширения.";
    }
  }

  function openLogPanel() {
    const logEl = document.getElementById("ets-log");
    const btn = document.getElementById("ets-toggle-log-btn");
    if (logEl && !logEl.classList.contains("open")) {
      logEl.classList.add("open");
      if (btn) btn.textContent = "Скрыть журнал";
    }
  }

  function setStatus(_text) {
    // Под иконками текст не выводим — все сообщения пишутся только в окно журнала
  }

  function appendLog(msg, level = "info") {
    const now = new Date().toTimeString().slice(0, 8);
    const line = `${now} | ${msg}`;
    logLines.push(line);

    const logEl = document.getElementById("ets-log");
    if (!logEl) return;
    const span = document.createElement("div");
    span.className = `ets-log-${level}`;
    span.textContent = line;
    logEl.appendChild(span);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function clearLog() {
    logLines = [];
    const logEl = document.getElementById("ets-log");
    if (logEl) logEl.innerHTML = "";
  }

  function downloadGarages() {
    const garages = parseGarages(document.getElementById("ets-garages").value);
    if (!garages.length) {
      appendLog("Поле с гаражными номерами пусто.", "warn");
      openLogPanel();
      return;
    }
    const blob = new Blob([garages.join("\r\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "garages.txt";
    a.click();
    URL.revokeObjectURL(url);
    appendLog(`Файл garages.txt сохранён (${garages.length} номеров).`, "ok");
  }

  async function waitForDryRunContinue(garage, wbNumber, mode = "fill", extra = "") {
    const bar = document.getElementById("ets-drybar");
    const txt = document.getElementById("ets-drybar-text");
    txt.textContent =
      mode === "create"
        ? `ТЕСТ (создание): Гаражный № ${garage} подготовлен (городской, ${extra}). Кнопка «Выдать» НЕ нажата!`
        : mode === "close_confirm"
          ? `ТЕСТ (закрытие): Гаражный № ${garage} (ПЛ № ${wbNumber}) — нажата «Закрыть ПЛ», подтверждение «Да» НЕ нажато.`
          : mode === "close"
            ? `ТЕСТ (закрытие): Гаражный № ${garage} (ПЛ № ${wbNumber}) готов к закрытию. Проверьте карточку!`
            : `ТЕСТ: Гаражный № ${garage} (ПЛ № ${wbNumber}) заполнен. Проверьте поля на экране!`;
    bar.classList.add("visible");
    setStatus(`Пауза проверки: ПЛ № ${wbNumber || garage}`);
    await new Promise((resolve) => {
      dryRunContinueResolver = resolve;
    });
    bar.classList.remove("visible");
  }

  function setControlsRunning(running) {
    const segPl = document.getElementById("ets-seg-pl");
    const segTasks = document.getElementById("ets-seg-tasks");
    const layoutBtn = document.getElementById("ets-layout-btn");
    if (segPl) segPl.disabled = running;
    if (segTasks) segTasks.disabled = running;
    if (layoutBtn) layoutBtn.disabled = running;
    ["ets-wiz-btn-1", "ets-wiz-btn-2", "ets-wiz-btn-3", "ets-wiz-btn-4"].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.disabled = running;
    });
    updateMainActionButton();
  }

  function parseGarages(raw) {
    const seen = new Set();
    const list = [];
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith("#")) continue;
      if (!seen.has(s)) {
        seen.add(s);
        list.push(s);
      }
    }
    return list;
  }

  // ---------------------------------------------------------------------------
  // Основной цикл обработки списка
  // ---------------------------------------------------------------------------

  async function runBatch(dryRun) {
    if (isRunning) return;
    unlockCompletionAudio();

    const allGarages = parseGarages(document.getElementById("ets-garages").value);
    if (!allGarages.length) {
      appendLog("Введите хотя бы один гаражный номер или загрузите .txt файл.", "warn");
      openLogPanel();
      return;
    }
    const truncated = allGarages.length > MAX_VEHICLES;
    const garages = truncated ? allGarages.slice(0, MAX_VEHICLES) : allGarages;

    const opts = {
      departureDateMode: document.getElementById("ets-dep-mode").value || "same",
      departureCustomDate: document.getElementById("ets-dep-date").value || "",
      departureTime: normalizeTime(document.getElementById("ets-dep-time").value, "08:00"),
      returnDateMode: document.getElementById("ets-ret-mode").value || "same",
      returnCustomDate: document.getElementById("ets-ret-date").value || "",
      returnTime: normalizeTime(document.getElementById("ets-ret-time").value, "21:00"),
      delayMs: DEFAULT_DELAY_MS,
      dryRun,
    };

    if (opts.departureDateMode === "custom" && !isoDateToRu(opts.departureCustomDate)) {
      appendLog("Выберите дату для поля «Выезд факт.» (режим «Своя дата»).", "warn");
      openLogPanel();
      return;
    }
    if (opts.returnDateMode === "custom" && !isoDateToRu(opts.returnCustomDate)) {
      appendLog("Выберите дату для поля «Возврат факт.» (режим «Своя дата»).", "warn");
      openLogPanel();
      return;
    }

    isRunning = true;
    stopRequested = false;
    setControlsRunning(true);
    clearLog();

    const modeLabel = dryRun ? "ТЕСТ (без сохранения)" : "СОХРАНЕНИЕ (без закрытия ПЛ)";
    const depDesc = `${formatDateModeLabel(opts.departureDateMode, opts.departureCustomDate)} ${opts.departureTime}`;
    const retDesc = `${formatDateModeLabel(opts.returnDateMode, opts.returnCustomDate)} ${opts.returnTime}`;
    appendLog(`Старт: ${garages.length} шт. | Выезд: ${depDesc} → Возврат: ${retDesc} | ${modeLabel}`, "info");
    if (truncated) {
      appendLog(
        `[ВНИМАНИЕ] В списке ${allGarages.length} машин — сработало ограничение: будет обработано максимум ${MAX_VEHICLES} машин за запуск.`,
        "warn"
      );
    }

    const okList = [];
    const skippedList = [];
    const errorList = [];
    const syncFillProgress = (done) =>
      updateProgressUI(done, garages.length, okList.length, skippedList.length, errorList.length, {
        okTitle: dryRun ? "Проверено" : "Заполнено",
        skipTitle: "Пропущено",
        errTitle: "Ошибки",
        ok: okList,
        skip: skippedList,
        err: errorList,
      });
    syncFillProgress(0);

    for (let i = 0; i < garages.length; i++) {
      if (stopRequested) {
        appendLog("Остановлено пользователем.", "warn");
        break;
      }

      const garage = garages[i];
      setStatus(`[${i + 1}/${garages.length}] Обработка гаражного № ${garage}...`);
      appendLog(`[${i + 1}/${garages.length}] Гаражный № ${garage} — поиск активного ПЛ...`, "info");

      try {
        const foundInFilter = await filterByGarage(garage);
        if (!foundInFilter) {
          const msg = `Гаражный № ${garage} — не найден в фильтре (нет активного ПЛ)`;
          appendLog(`[ПРОПУСК] ${msg}`, "warn");
          skippedList.push(msg);
          syncFillProgress(i + 1);
          continue;
        }

        const activeRows = findActiveRows();
        if (activeRows.length === 0) {
          const msg = `Гаражный № ${garage} — нет активного ПЛ`;
          appendLog(`[ПРОПУСК] ${msg}`, "warn");
          skippedList.push(msg);
          syncFillProgress(i + 1);
          continue;
        }
        if (activeRows.length > 1) {
          const msg = `Гаражный № ${garage} — найдено ${activeRows.length} активных ПЛ, пропущен для безопасности`;
          appendLog(`[ВНИМАНИЕ] ${msg}`, "warn");
          skippedList.push(msg);
          syncFillProgress(i + 1);
          continue;
        }

        const row = activeRows[0];
        const wbNumber = extractWaybillNumber(row);
        const modal = await openWaybillFromRow(row);
        const res = await fillActiveWaybill(modal, garage, wbNumber, opts);

        const tag = dryRun ? "[ТЕСТ]" : "[OK]";
        appendLog(
          `${tag} № ${garage} | ПЛ ${wbNumber} | ${res.factDeparture}–${res.factReturn} | ${res.countersText} | Топливо: ${res.fuelVal} | Заправок не было: ${res.noRefuel ? "да" : "нет"}`,
          "ok"
        );
        okList.push(`${garage} (ПЛ ${wbNumber})`);
      } catch (err) {
        const errMsg = `Гаражный № ${garage} — ${err.message || err}`;
        appendLog(`[ОШИБКА] ${errMsg}`, "err");
        errorList.push(errMsg);
        try {
          await closeModalIfOpen();
        } catch (_) {}
      }

      syncFillProgress(i + 1);

      if (i < garages.length - 1 && !stopRequested && opts.delayMs > 0) {
        await sleep(opts.delayMs);
      }
    }

    appendLog("----------------------------------------", "info");
    appendLog(
      `ИТОГИ: Успешно: ${okList.length} | Нет активного ПЛ: ${skippedList.length} | Ошибки: ${errorList.length}`,
      errorList.length ? "warn" : "ok"
    );
    if (skippedList.length) {
      appendLog(`Пропущены (${skippedList.length}):`, "warn");
      skippedList.forEach((s) => appendLog(`  - ${s}`, "warn"));
    }
    if (errorList.length) {
      appendLog(`Ошибки (${errorList.length}):`, "err");
      errorList.forEach((e) => appendLog(`  - ${e}`, "err"));
    }

    setStatus("");
    isRunning = false;
    setControlsRunning(false);
    if (!stopRequested) {
      notifyWorkCompleted(
        dryRun ? "ЕТС — Тест заполнения ПЛ завершён" : "ЕТС — Заполнение ПЛ завершено",
        `Успешно: ${okList.length} | Пропущено: ${skippedList.length} | Ошибки: ${errorList.length}`
      );
      if (okList.length > 0 && !dryRun) {
        markWizardStepDone(1);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Закрытие готовых активных ПЛ (открыть → «Закрыть ПЛ» → подтвердить «Да»)
  // ---------------------------------------------------------------------------

  async function runCloseBatch(dryRun) {
    if (isRunning) return;
    unlockCompletionAudio();

    const allGarages = parseGarages(document.getElementById("ets-garages").value);
    if (!allGarages.length) {
      appendLog("Введите хотя бы один гаражный номер или загрузите .txt файл.", "warn");
      openLogPanel();
      return;
    }
    const truncated = allGarages.length > MAX_VEHICLES;
    const garages = truncated ? allGarages.slice(0, MAX_VEHICLES) : allGarages;

    isRunning = true;
    stopRequested = false;
    setControlsRunning(true);
    clearLog();

    const effectiveTest = CLOSE_PL_TEST_NO_CONFIRM || dryRun;
    const modeLabel = effectiveTest ? "ТЕСТ (без подтверждения «Да»)" : "ЗАКРЫТИЕ ПЛ";
    appendLog(`Старт закрытия ПЛ: ${garages.length} шт. | ${modeLabel}`, "info");
    if (truncated) {
      appendLog(
        `[ВНИМАНИЕ] В списке ${allGarages.length} машин — сработало ограничение: будет обработано максимум ${MAX_VEHICLES} машин за запуск.`,
        "warn"
      );
    }

    const okList = [];
    const skippedList = [];
    const errorList = [];
    const syncCloseProgress = (done) =>
      updateProgressUI(done, garages.length, okList.length, skippedList.length, errorList.length, {
        okTitle: effectiveTest ? "Проверено" : "Закрыто",
        skipTitle: "Пропущено",
        errTitle: "Ошибки",
        ok: okList,
        skip: skippedList,
        err: errorList,
      });
    syncCloseProgress(0);

    for (let i = 0; i < garages.length; i++) {
      if (stopRequested) {
        appendLog("Остановлено пользователем.", "warn");
        break;
      }

      const garage = garages[i];
      appendLog(`[${i + 1}/${garages.length}] Гаражный № ${garage} — поиск активного ПЛ для закрытия...`, "info");

      try {
        const foundInFilter = await filterByGarage(garage);
        if (!foundInFilter) {
          const msg = `Гаражный № ${garage} — не найден в фильтре (нет активного ПЛ)`;
          appendLog(`[ПРОПУСК] ${msg}`, "warn");
          skippedList.push(msg);
          syncCloseProgress(i + 1);
          continue;
        }

        const activeRows = findActiveRows();
        if (activeRows.length === 0) {
          const msg = `Гаражный № ${garage} — нет активного ПЛ`;
          appendLog(`[ПРОПУСК] ${msg}`, "warn");
          skippedList.push(msg);
          syncCloseProgress(i + 1);
          continue;
        }
        if (activeRows.length > 1) {
          const msg = `Гаражный № ${garage} — найдено ${activeRows.length} активных ПЛ, пропущен для безопасности`;
          appendLog(`[ВНИМАНИЕ] ${msg}`, "warn");
          skippedList.push(msg);
          syncCloseProgress(i + 1);
          continue;
        }

        const row = activeRows[0];
        const wbNumber = extractWaybillNumber(row);
        const modal = await openWaybillFromRow(row);
        await closeActiveWaybill(modal, garage, wbNumber, dryRun);

        const tag = effectiveTest ? "[ТЕСТ]" : "[OK]";
        const verb = effectiveTest ? "окно подтверждения открыто (без нажатия «Да»)" : "ПЛ закрыт";
        appendLog(`${tag} № ${garage} | ПЛ ${wbNumber} | ${verb}`, "ok");
        okList.push(`${garage} (ПЛ ${wbNumber})`);
      } catch (err) {
        const errMsg = `Гаражный № ${garage} — ${err.message || err}`;
        appendLog(`[ОШИБКА] ${errMsg}`, "err");
        errorList.push(errMsg);
        try {
          await dismissWaybillCloseConfirmIfPresent();
          await closeModalIfOpen();
        } catch (_) {}
      }

      syncCloseProgress(i + 1);

      if (i < garages.length - 1 && !stopRequested) {
        await sleep(DEFAULT_DELAY_MS);
      }
    }

    appendLog("----------------------------------------", "info");
    appendLog(
      `ИТОГИ (Закрытие ПЛ): ${effectiveTest ? "Проверено" : "Закрыто"}: ${okList.length} | Пропущено: ${skippedList.length} | Ошибки: ${errorList.length}`,
      errorList.length ? "warn" : "ok"
    );
    if (skippedList.length) {
      appendLog(`Пропущены (${skippedList.length}):`, "warn");
      skippedList.forEach((s) => appendLog(`  - ${s}`, "warn"));
    }
    if (errorList.length) {
      appendLog(`Ошибки (${errorList.length}):`, "err");
      errorList.forEach((e) => appendLog(`  - ${e}`, "err"));
    }

    setStatus("");
    isRunning = false;
    setControlsRunning(false);
    if (!stopRequested) {
      notifyWorkCompleted(
        effectiveTest ? "ЕТС — Тест закрытия ПЛ завершён" : "ЕТС — Закрытие ПЛ завершено",
        `${effectiveTest ? "Проверено" : "Закрыто"}: ${okList.length} | Пропущено: ${skippedList.length} | Ошибки: ${errorList.length}`
      );
      if (okList.length > 0 && !effectiveTest) {
        markWizardStepDone(3);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Создание и выдача новых ПЛ (+ скачивание через «Просмотр» и выход)
  // ---------------------------------------------------------------------------

  async function runCreateBatch(dryRun) {
    if (isRunning) return;
    unlockCompletionAudio();

    const allGarages = parseGarages(document.getElementById("ets-garages").value);
    if (!allGarages.length) {
      appendLog("Введите хотя бы один гаражный номер или загрузите .txt файл.", "warn");
      openLogPanel();
      return;
    }
    const truncated = allGarages.length > MAX_VEHICLES;
    const garages = truncated ? allGarages.slice(0, MAX_VEHICLES) : allGarages;

    isRunning = true;
    stopRequested = false;
    setControlsRunning(true);
    clearLog();

    const ownNeedsSet = await loadOwnNeedsGarages();
    const modeLabel = dryRun ? "ТЕСТ (без нажатия «Выдать»)" : "СОЗДАНИЕ + СКАЧИВАНИЕ + ОБЩИЙ PDF";
    appendLog(
      `Старт создания ПЛ: ${garages.length} шт. | ${modeLabel} | Список «для собств. нужд»: ${ownNeedsSet.size} авто`,
      "info"
    );
    if (truncated) {
      appendLog(
        `[ВНИМАНИЕ] В списке ${allGarages.length} машин — сработало ограничение: будет обработано максимум ${MAX_VEHICLES} машин за запуск.`,
        "warn"
      );
    }

    const okList = [];
    const skippedList = [];
    const errorList = [];
    const collectedPdfs = [];
    const pdfFailed = [];
    const syncCreateProgress = (done) =>
      updateProgressUI(done, garages.length, okList.length, skippedList.length, errorList.length, {
        okTitle: dryRun ? "Проверено" : "Выпущено",
        skipTitle: "Пропущено",
        errTitle: "Не выдались / Ошибки",
        ok: okList,
        skip: skippedList,
        err: errorList,
      });
    syncCreateProgress(0);

    for (let i = 0; i < garages.length; i++) {
      if (stopRequested) {
        appendLog("Остановлено пользователем.", "warn");
        for (let j = i; j < garages.length; j++) {
          skippedList.push(`Гаражный № ${garages[j]} — пропущен (остановлено)`);
        }
        syncCreateProgress(i);
        break;
      }

      const garage = garages[i];
      appendLog(`[${i + 1}/${garages.length}] Гаражный № ${garage} — создание нового ПЛ...`, "info");

      try {
        const res = await createAndIssueWaybill(garage, ownNeedsSet, dryRun);
        if (res && res.skipped) {
          const skipMsg = `Гаражный № ${garage} — ${res.reason}`;
          appendLog(`[ПРОПУСК] ${skipMsg}`, "warn");
          skippedList.push(skipMsg);
          syncCreateProgress(i + 1);
          if (i < garages.length - 1 && !stopRequested) {
            await sleep(DEFAULT_DELAY_MS);
          }
          continue;
        }
        const tag = dryRun ? "[ТЕСТ]" : "[OK]";
        const wbPart = res.wbNumber ? ` | ПЛ ${res.wbNumber}` : "";
        const itemLabel = res.wbNumber ? `${garage} (ПЛ ${res.wbNumber})` : garage;
        let tail = "форма проверена";
        if (!dryRun) {
          if (res.pdfBytes) {
            collectedPdfs.push({ garage, wbNumber: res.wbNumber, label: itemLabel, bytes: res.pdfBytes });
            const kb = (res.pdfBytes.byteLength / 1024).toFixed(0);
            tail = `выдан, PDF в памяти (${kb} КБ)`;
          } else {
            pdfFailed.push(itemLabel);
            tail = `выдан, но PDF не перехвачен (${res.pdfError || "нет данных"})`;
          }
        }
        appendLog(
          `${tag} № ${garage}${wbPart} | городской, ${res.transportLabel} | ${tail}`,
          !dryRun && !res.pdfBytes ? "warn" : "ok"
        );
        okList.push(itemLabel);
      } catch (err) {
        const errMsg = `Гаражный № ${garage} — ${err.message || err}`;
        appendLog(`[ОШИБКА] ${errMsg}`, "err");
        errorList.push(errMsg);
        try {
          await closeModalIfOpen();
        } catch (_) {}
      }

      syncCreateProgress(i + 1);

      if (i < garages.length - 1 && !stopRequested) {
        await sleep(DEFAULT_DELAY_MS);
      }
    }

    appendLog("----------------------------------------", "info");
    appendLog(
      `ИТОГИ (Создание ПЛ): ${dryRun ? "Проверено" : "Выдано"}: ${okList.length} | В PDF: ${collectedPdfs.length} | Пропущено: ${skippedList.length} | Не выдались: ${errorList.length}`,
      errorList.length || pdfFailed.length || skippedList.length ? "warn" : "ok"
    );
    if (okList.length) {
      appendLog(`${dryRun ? "Проверены" : "Выпущены"} (${okList.length}): ${okList.join(", ")}`, "ok");
    }
    if (skippedList.length) {
      appendLog(`Пропущены (${skippedList.length}):`, "warn");
      skippedList.forEach((s) => appendLog(`  - ${s}`, "warn"));
    }
    if (errorList.length) {
      appendLog(`Не выпустились / Ошибки (${errorList.length}):`, "err");
      errorList.forEach((e) => appendLog(`  - ${e}`, "err"));
    }

    if (!dryRun && collectedPdfs.length > 0) {
      try {
        appendLog(`Объединение ${collectedPdfs.length} PDF в один файл...`, "info");
        setStatus("Склейка PDF...");
        const merged = await mergeCollectedWaybillPdfs(collectedPdfs);
        const allFailed = [...pdfFailed, ...(merged.mergeFailed || [])];
        const now = new Date();
        const dd = String(now.getDate()).padStart(2, "0");
        const mm = String(now.getMonth() + 1).padStart(2, "0");
        const yyyy = now.getFullYear();
        const baseName = `ПЛ_дежурные_${dd}.${mm}.${yyyy}_${merged.docCount}шт`;
        const pdfFilename = `${baseName}.pdf`;
        const zipFilename = `${baseName}.zip`;

        // 1. Скачиваем общий объединённый PDF
        const pdfBlob = new Blob([merged.bytes], { type: "application/pdf" });
        triggerBlobDownload(pdfBlob, pdfFilename);
        appendLog(
          `[OK] Скачан общий PDF: ${pdfFilename} (${merged.docCount} ПЛ, ${merged.pageCount} стр., ${(merged.bytes.byteLength / 1024).toFixed(0)} КБ)`,
          "ok"
        );

        // 2. Собираем и скачиваем ZIP-архив с исходными отдельными PDF по машинам
        await sleep(450);
        const usedNames = new Map();
        const zipEntries = collectedPdfs.map((item) => {
          const safeGarage = String(item.garage || "auto").replace(/[^\wА-Яа-яЁё.-]/g, "_");
          const safeWb = item.wbNumber ? `_ПЛ_${String(item.wbNumber).replace(/[^\w.-]/g, "")}` : "";
          const rawBase = `${safeGarage}${safeWb}`;
          const cnt = (usedNames.get(rawBase) || 0) + 1;
          usedNames.set(rawBase, cnt);
          const finalName = cnt === 1 ? `${rawBase}.pdf` : `${rawBase}_${cnt}.pdf`;
          return { name: finalName, bytes: item.bytes };
        });
        const zipBlob = buildZipBlob(zipEntries);
        triggerBlobDownload(zipBlob, zipFilename);
        appendLog(
          `[OK] Скачан архив по файлам: ${zipFilename} (${zipEntries.length} файлов, ${(zipBlob.size / 1024).toFixed(0)} КБ)`,
          "ok"
        );

        if (allFailed.length > 0) {
          appendLog(
            `[ВНИМАНИЕ] Не попали в общий PDF (${allFailed.length} шт.): ${allFailed.join(", ")}`,
            "warn"
          );
        }
        if (!stopRequested) {
          notifyWorkCompleted(
            "ЕТС — Путевые листы скачаны (PDF + ZIP)",
            `Выдано: ${okList.length} | В PDF и архиве: ${merged.docCount} ПЛ (${merged.pageCount} стр.)`
          );
        }
      } catch (err) {
        appendLog(`[ОШИБКА PDF] Не удалось объединить/скачать файлы: ${err.message || err}`, "err");
      }
    } else if (!dryRun && okList.length > 0 && collectedPdfs.length === 0) {
      appendLog(
        "[ВНИМАНИЕ] Ни один PDF не был перехвачен. Обновите страницу ЕТС (F5) после перезагрузки расширения.",
        "warn"
      );
    }

    setStatus("");
    isRunning = false;
    setControlsRunning(false);
    if (!stopRequested) {
      if (dryRun || collectedPdfs.length === 0) {
        notifyWorkCompleted(
          dryRun ? "ЕТС — Тест создания ПЛ завершён" : "ЕТС — Создание ПЛ завершено",
          `${dryRun ? "Проверено" : "Выдано"}: ${okList.length} | Ошибки: ${errorList.length}`
        );
      }
      if (okList.length > 0 && !dryRun) {
        markWizardStepDone(4);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Фильтрация просроченных заданий на вкладке «Задания → Журнал заданий»
  // ---------------------------------------------------------------------------

  async function runTasksFilter() {
    if (isRunning) return;
    unlockCompletionAudio();

    const allGarages = parseGarages(document.getElementById("ets-garages").value);
    if (!allGarages.length) {
      appendLog("Введите хотя бы один гаражный номер или загрузите .txt файл.", "warn");
      openLogPanel();
      return;
    }
    const truncated = allGarages.length > MAX_VEHICLES;
    const garages = truncated ? allGarages.slice(0, MAX_VEHICLES) : allGarages;

    isRunning = true;
    stopRequested = false;
    setControlsRunning(true);
    clearLog();

    appendLog(`Задания: применяем фильтр «Просрочено» + ${garages.length} гар. номеров...`, "info");
    if (truncated) {
      appendLog(
        `[ВНИМАНИЕ] В списке ${allGarages.length} машин — сработало ограничение: будет добавлено максимум ${MAX_VEHICLES} машин.`,
        "warn"
      );
    }

    try {
      await ensureFilterPanelOpen();

      const statusContainer = findFilterContainerByLabel("Статус");
      const garageContainer = findFilterContainerByLabel("Гаражный номер");

      if (!statusContainer || !garageContainer) {
        throw new Error(
          "Не найдены фильтры «Статус» и «Гаражный номер». Перейдите в «Задания → Журнал заданий» и откройте панель фильтров."
        );
      }

      setStatus("Сброс текущих фильтров...");
      await resetFilters();

      // 1. Выставляем статус «Просрочено»
      setStatus("Выбор статуса «Просрочено»...");
      const statusRes = await selectOptionInReactSelect(statusContainer, "Просрочено", true);
      if (statusRes === "not_found") {
        throw new Error("Не найден пункт «Просрочено» в фильтре «Статус».");
      }
      const statusInput = statusContainer.querySelector("input");
      if (statusInput) {
        statusInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
      appendLog("[OK] Статус: Просрочено", "ok");

      // 2. Добавляем все гаражные номера из списка в мультиселект «Гаражный номер»
      const added = [];
      const notFound = [];
      updateProgressUI(0, garages.length, 0, 0, 0, {
        okTitle: "Добавлены в фильтр",
        skipTitle: "Не найдены в фильтре",
        errTitle: "Ошибки",
        ok: [],
        skip: [],
        err: [],
      });

      for (let i = 0; i < garages.length; i++) {
        if (stopRequested) {
          appendLog("Остановлено пользователем.", "warn");
          break;
        }
        const garage = garages[i];
        setStatus(`[${i + 1}/${garages.length}] Добавление гар. № ${garage} в фильтр...`);

        const res = await selectOptionInReactSelect(garageContainer, garage, false);
        if (res === "added" || res === "already") {
          added.push(garage);
          appendLog(`[OK] Добавлен гаражный № ${garage}`, "ok");
        } else {
          notFound.push(garage);
          appendLog(`[ПРОПУСК] Гаражный № ${garage} — не найден в фильтре «Задания»`, "warn");
        }
        updateProgressUI(i + 1, garages.length, added.length, notFound.length, 0, {
          okTitle: "Добавлены в фильтр",
          skipTitle: "Не найдены в фильтре",
          errTitle: "Ошибки",
          ok: added,
          skip: notFound,
          err: [],
        });
      }

      // Закрываем выпадающий список «Гаражный номер» перед нажатием «Применить»
      const garageInput = garageContainer.querySelector("input");
      if (garageInput) {
        garageInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        garageInput.blur();
      }
      await sleep(200);

      if (!stopRequested) {
        if (added.length === 0) {
          appendLog("Ни один гаражный номер не найден — кнопку «Применить» не нажимаем.", "warn");
          setStatus("Готово: ни один гаражный номер не найден в фильтре.");
        } else {
          setStatus("Применение фильтра...");
          const applyBtn =
            document.querySelector("button#submit") || findButtonByText(document, "Применить");
          if (!applyBtn) {
            throw new Error("Не найдена кнопка «Применить».");
          }
          applyBtn.click();
          await sleep(400);
          await waitUntilNotLoading();
          await sleep(400);

          const rowsCount = Array.from(document.querySelectorAll("tbody tr")).filter(
            (r) => !r.closest("#ets-auto-panel") && isVisible(r)
          ).length;

          appendLog("----------------------------------------", "info");
          appendLog(
            `ИТОГИ (Задания): добавлено авто: ${added.length} из ${garages.length} | не найдено: ${notFound.length} | строк в таблице: ${rowsCount}`,
            notFound.length ? "warn" : "ok"
          );
          if (notFound.length) {
            appendLog(`Не найдены в фильтре: ${notFound.join(", ")}`, "warn");
          }
          setStatus(
            `Фильтр применён! Авто: ${added.length}/${garages.length}, строк: ${rowsCount}. Отметьте задания вручную.`
          );
          notifyWorkCompleted(
            "ЕТС — Фильтр заданий применён",
            `Добавлено авто: ${added.length} из ${garages.length} | Строк в таблице: ${rowsCount}`
          );
          markWizardStepDone(2);
        }
      }
    } catch (err) {
      appendLog(`[ОШИБКА] ${err.message || err}`, "err");
      setStatus(`Ошибка: ${err.message || err}`);
    } finally {
      isRunning = false;
      setControlsRunning(false);
    }
  }

  // Слушаем клик по иконке расширения в панели браузера
  if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.type === "ETS_TOGGLE_PANEL") {
        createPanelUI();
        const panel = document.getElementById("ets-auto-panel");
        if (panel) setPanelOpen(!panel.classList.contains("open"));
      }
    });
  }

  createPanelUI();
})();
