(() => {
  if (window.__ETS_AUTO_EXTENSION_LOADED__) return;
  window.__ETS_AUTO_EXTENSION_LOADED__ = true;

  const STORAGE_KEY_GARAGES = "ets_auto_garages_v1";
  const STORAGE_KEY_OPTS = "ets_auto_opts_v1";
  const STORAGE_KEY_GH = "ets_auto_gh_v1";
  const STORAGE_KEY_THEME = "ets_auto_theme_v1";
  const DATE_RE = /\b(\d{2}\.\d{2}\.\d{4})\b/;
  const MAX_VEHICLES = 100;
  const DEFAULT_DELAY_MS = 1500;
  const CURRENT_VERSION =
    typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
      ? chrome.runtime.getManifest().version
      : "1.3.1";

  let isRunning = false;
  let stopRequested = false;
  let dryRunContinueResolver = null;
  let logLines = [];
  let activeTab = "pl"; // "pl" | "tasks" | "settings"
  let prevWorkTab = "pl";
  let updateCheckedOnce = false;
  let updateAvailable = false;
  let updateBannerDismissed = false;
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

  async function waitUntilNotLoading(timeoutMs = 20000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (stopRequested) throw new Error("Остановлено пользователем");
      const loader = document.getElementById("loadingOverlay");
      if (!loader || !isVisible(loader)) return;
      await sleep(150);
    }
  }

  function findButtonByText(root, exactText) {
    const buttons = Array.from(root.querySelectorAll("button"));
    return buttons.find((b) => isVisible(b) && b.textContent.trim() === exactText) || null;
  }

  function findModal() {
    const real = document.getElementById("modal-waybill");
    if (real && isVisible(real)) return real;
    const dialogs = Array.from(document.querySelectorAll("[role='dialog'], .modal, .modal-dialog"));
    return (
      dialogs.find(
        (d) => isVisible(d) && /путевой лист/i.test(d.textContent || "") && d.id !== "ets-auto-panel"
      ) || null
    );
  }

  function findInputByIdOrLabel(root, id, labelText) {
    if (id) {
      const byId = root.querySelector(`#${CSS.escape(id)}`);
      if (byId) return byId;
    }
    // 1. По <label for="...">
    const labels = Array.from(root.querySelectorAll("label, span, div"));
    for (const el of labels) {
      if (!isVisible(el)) continue;
      // Проверяем прямой текст или текст без вложенных инпутов
      const ownText = el.textContent ? el.textContent.trim() : "";
      if (ownText !== labelText) continue;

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
    const candidates = Array.from(root.querySelectorAll("label, span, div"));
    const results = [];
    const seenInputs = new Set();

    for (const el of candidates) {
      if (!isVisible(el)) continue;
      // Берём максимально глубокий элемент с нужным текстом (например <span> внутри <label>)
      const hasChildWithSameText = Array.from(el.children).some(
        (ch) => (ch.textContent || "").trim().startsWith(prefix)
      );
      if (hasChildWithSameText) continue;

      const text = (el.textContent || "").trim();
      if (!text.startsWith(prefix)) continue;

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
    // 1. По id / title / aria-label / тексту (подходит для разных версий и тестового стенда)
    const direct =
      document.getElementById("toggleFilterBtn") ||
      Array.from(document.querySelectorAll("button")).find((b) => {
        if (!isVisible(b) || b.closest("#ets-auto-panel")) return false;
        const meta = `${b.id || ""} ${b.title || ""} ${b.getAttribute("aria-label") || ""} ${b.textContent || ""}`;
        return /filter|фильтр/i.test(meta);
      });
    if (direct) return direct;

    // 2. По иконке воронки (glyphicon-filter / svg)
    const byIcon = Array.from(document.querySelectorAll("button")).find((b) => {
      if (!isVisible(b) || b.closest("#ets-auto-panel")) return false;
      return Boolean(b.querySelector("[class*='filter' i], .glyphicon-filter"));
    });
    if (byIcon) return byIcon;

    // 3. По расположению в тулбаре ЕТС: кнопка фильтра [▽] всегда стоит прямо слева от «+ Создать...»
    const createBtn = Array.from(document.querySelectorAll("button")).find((b) => {
      if (!isVisible(b) || b.closest("#ets-auto-panel")) return false;
      return /^\+?\s*создать/i.test((b.textContent || "").trim());
    });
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

    const titles = Array.from(document.querySelectorAll("span, label")).filter(
      (s) => isVisible(s) && !s.closest("#ets-auto-panel") && (s.textContent || "").trim() === labelText
    );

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
      modal = await waitFor(findModal, 12000, 200);
      if (modal) return modal;
    }
    throw new Error("Не удалось открыть окно путевого листа.");
  }

  function findConfirmCloseYesButton() {
    // Проверяем, отображается ли на странице окно подтверждения закрытия карточки ПЛ
    const bodyText = document.body ? document.body.innerText || "" : "";
    if (!/закрыть карточку пл|не сохраненные/i.test(bodyText)) {
      return null;
    }

    // 1. Ищем любую видимую кнопку/ссылку/инпут с текстом «Да» (независимо от вложенности div)
    const primary = Array.from(
      document.querySelectorAll("button, [role='button'], a, input[type='button'], input[type='submit']")
    ).filter((el) => {
      if (!isVisible(el) || el.disabled || el.closest("#ets-auto-panel")) return false;
      const label = (el.tagName === "INPUT" ? el.value : el.textContent || "").trim();
      return label === "Да";
    });

    // Предпочитаем «Да», рядом с которым есть «Нет»
    for (const el of primary) {
      let p = el.parentElement;
      for (let d = 0; d < 5 && p && p !== document.body; d++) {
        if (/\bНет\b/.test(p.textContent || "")) return el;
        p = p.parentElement;
      }
    }
    if (primary.length > 0) return primary[primary.length - 1];

    // 2. Резерв: конечный элемент div/span с текстом «Да» рядом с «Нет»
    const leaves = Array.from(document.querySelectorAll("div, span")).filter((el) => {
      if (el.children.length > 0 || !isVisible(el) || el.closest("#ets-auto-panel")) return false;
      return (el.textContent || "").trim() === "Да";
    });
    for (const el of leaves) {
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
  }

  function polishDarkThemeDOM() {
    if (!document.documentElement.classList.contains("ets-dark-theme")) return;

    // 1. Шапка навигации и активная светлая вкладка в ней («Рабочий стол», «Путевые листы», «НСИ»...)
    const etsLogo = Array.from(document.querySelectorAll("a, div, span")).find((el) => {
      if (el.closest("#ets-auto-panel") || !isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.top <= 4 && r.left <= 20 && r.height >= 38 && r.height <= 80 && (el.textContent || "").trim() === "ЕТС";
    });
    if (etsLogo) {
      etsLogo.setAttribute("data-ets-logo", "1");
      etsLogo.querySelectorAll("*").forEach((ch) => ch.setAttribute("data-ets-logo", "1"));
      let cur = etsLogo;
      let navBar = null;
      for (let d = 0; d < 6 && cur && cur !== document.body; d++) {
        const r = cur.getBoundingClientRect();
        if (r.top <= 4 && r.height >= 38 && r.height <= 85 && r.width >= window.innerWidth * 0.5) {
          navBar = cur;
        }
        cur = cur.parentElement;
      }
      if (navBar) {
        navBar.setAttribute("data-ets-dark-navbar", "1");
        // Сбрасываем старый маркер активной вкладки, чтобы при переходах подсвечивалась только текущая
        navBar.querySelectorAll("[data-ets-dark-nav-active]").forEach((el) => {
          el.removeAttribute("data-ets-dark-nav-active");
        });
        const navChildren = navBar.querySelectorAll("a, li, div, span, button");
        for (const ch of navChildren) {
          if (ch === etsLogo || ch.contains(etsLogo) || etsLogo.contains(ch)) continue;
          const rgb = parseRgb(window.getComputedStyle(ch).backgroundColor);
          if (!rgb) continue;
          if (rgb.r > 180 && rgb.g > 180 && rgb.b > 180) {
            ch.setAttribute("data-ets-dark-nav-active", "1");
          } else if (rgb.r >= 32 && rgb.r <= 95 && Math.abs(rgb.r - rgb.g) <= 10 && Math.abs(rgb.g - rgb.b) <= 10) {
            // Кнопка «Выйти» и тёмно-серые блоки в шапке — в тон новой палитры #1c2026
            ch.setAttribute("data-ets-nav-subbox", "1");
          }
        }
      }
    }

    // 2. Нижний футер ЕТС
    const footerEl = Array.from(document.querySelectorAll("footer, div")).find((el) => {
      if (el.closest("#ets-auto-panel") || !isVisible(el)) return false;
      const r = el.getBoundingClientRect();
      return (
        r.height >= 20 &&
        r.height <= 56 &&
        Math.abs(r.bottom - window.innerHeight) <= 4 &&
        r.width >= window.innerWidth * 0.5 &&
        /версия|техническая поддержка/i.test(el.textContent || "")
      );
    });
    if (footerEl) {
      footerEl.setAttribute("data-ets-dark-footer", "1");
    }

    // 3. Строки таблиц (распознаём оригинальный оттенок: голубые активные ПЛ, коралловые в Реестре ТС, зелёные, обычные)
    const rows = document.querySelectorAll("tbody tr");
    for (const tr of rows) {
      if (tr.closest("#ets-auto-panel") || tr.hasAttribute("data-ets-row-tint")) continue;
      let rgb = parseRgb(window.getComputedStyle(tr).backgroundColor);
      if (!rgb) {
        const firstTd = tr.querySelector("td");
        if (firstTd) rgb = parseRgb(window.getComputedStyle(firstTd).backgroundColor);
      }
      if (rgb) {
        if (rgb.b > rgb.r + 18 && rgb.b > 150) {
          tr.setAttribute("data-ets-row-tint", "blue");
        } else if (rgb.r > 200 && rgb.g > 190 && rgb.b < 185 && rgb.r - rgb.b > 35) {
          tr.setAttribute("data-ets-row-tint", "yellow");
        } else if (rgb.r > rgb.b + 18 && rgb.r > 160) {
          tr.setAttribute("data-ets-row-tint", "red");
        } else if (rgb.g > rgb.r + 12 && rgb.g > rgb.b + 12 && rgb.g > 150) {
          tr.setAttribute("data-ets-row-tint", "green");
        } else {
          tr.setAttribute("data-ets-row-tint", "default");
        }
      } else {
        tr.setAttribute("data-ets-row-tint", "default");
      }
    }

    // 4. Кнопки ЕТС: сохраняем зелёные/красные, прозрачные иконки оставляем прозрачными, остальные — в цвет сайдбара
    const buttons = document.querySelectorAll("button");
    for (const btn of buttons) {
      if (
        btn.closest("#ets-auto-panel") ||
        btn.closest("#ets-auto-fab-wrap") ||
        btn.closest("#chat21-container") ||
        btn.closest("[data-ets-dark-navbar]")
      ) {
        continue;
      }
      if (
        !btn.hasAttribute("data-ets-btn-dark") &&
        !btn.hasAttribute("data-ets-btn-ghost") &&
        !btn.hasAttribute("data-ets-btn-green") &&
        !btn.hasAttribute("data-ets-btn-red")
      ) {
        const rgb = parseRgb(window.getComputedStyle(btn).backgroundColor);
        if (!rgb) {
          btn.setAttribute("data-ets-btn-ghost", "1");
        } else if (rgb.g > rgb.r + 18 && rgb.g > rgb.b + 18) {
          btn.setAttribute("data-ets-btn-green", "1");
        } else if (rgb.r > rgb.g + 35 && rgb.r > rgb.b + 35) {
          btn.setAttribute("data-ets-btn-red", "1");
        } else {
          btn.setAttribute("data-ets-btn-dark", "1");
        }
      }
      // Осветляем чёрные SVG-иконки (например, «Данные по ДУТ») внутри тёмных кнопок
      if (btn.hasAttribute("data-ets-btn-dark") || btn.hasAttribute("data-ets-btn-ghost")) {
        const svgs = btn.querySelectorAll("svg");
        for (const svg of svgs) {
          if (svg.hasAttribute("data-ets-dark-svg-fill") || svg.hasAttribute("data-ets-dark-svg-stroke")) continue;
          const shape = svg.querySelector("path, rect, circle, polygon, line, polyline") || svg;
          const st = window.getComputedStyle(shape);
          const fillRgb = parseRgb(st.fill);
          const strokeRgb = parseRgb(st.stroke);
          if (fillRgb && fillRgb.r < 90 && fillRgb.g < 90 && fillRgb.b < 90) {
            svg.setAttribute("data-ets-dark-svg-fill", "1");
          }
          if (strokeRgb && strokeRgb.r < 90 && strokeRgb.g < 90 && strokeRgb.b < 90) {
            svg.setAttribute("data-ets-dark-svg-stroke", "1");
          }
        }
      }
    }

    // 5. Светлые фоны страниц, карточки, модалки и всплывающие подменю (НЕ трогаем прозрачные оверлеи .modal!)
    const containers = document.querySelectorAll("div, section, article, form, fieldset, main, aside, ul, nav, header, footer");
    for (const el of containers) {
      if (
        el.closest("#ets-auto-panel") ||
        el.closest("#ets-auto-fab-wrap") ||
        el.closest("#chat21-container") ||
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
        el.id === "modal_container"
      ) {
        continue;
      }
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w < 16 || h < 16) continue;
      const st = window.getComputedStyle(el);
      const rgb = parseRgb(st.backgroundColor);
      if (!rgb || rgb.a < 0.85) continue;
      // Только светлые нейтральные поверхности (не трогаем цветные бейджи/графики/зелёный логотип)
      const spread = Math.max(rgb.r, rgb.g, rgb.b) - Math.min(rgb.r, rgb.g, rgb.b);
      if (rgb.r > 185 && rgb.g > 185 && rgb.b > 185 && spread <= 28) {
        const isFloating = st.position === "absolute" || st.position === "fixed" || el.tagName === "UL";
        if (!isFloating && w >= window.innerWidth * 0.52) {
          el.setAttribute("data-ets-dark-bg", "1");
        } else {
          el.setAttribute("data-ets-dark-surface", "1");
        }
      }
    }

    // 6. Остаточный тёмный текст по всей странице (включая порталы «Справка», заголовки виджетов на Рабочем столе, <b> и <a>)
    const textEls = document.querySelectorAll(
      "h1, h2, h3, h4, h5, h6, header, span, div, b, strong, li, p, a, label, dt, dd, small"
    );
    for (const el of textEls) {
      if (
        el.closest("#ets-auto-panel") ||
        el.closest("#ets-auto-fab-wrap") ||
        el.closest("#chat21-container") ||
        el.closest("table") ||
        el.hasAttribute("data-ets-dark-text") ||
        el.hasAttribute("data-ets-logo")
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
      const rgb = parseRgb(window.getComputedStyle(el).color);
      if (rgb && rgb.r < 115 && rgb.g < 115 && rgb.b < 115) {
        el.setAttribute("data-ets-dark-text", "1");
      }
    }
  }

  function scheduleDarkPolish() {
    if (!document.documentElement.classList.contains("ets-dark-theme")) return;
    if (darkPolishTimer) clearTimeout(darkPolishTimer);
    darkPolishTimer = setTimeout(polishDarkThemeDOM, 80);
  }

  function handleDarkInteraction() {
    if (!document.documentElement.classList.contains("ets-dark-theme")) return;
    scheduleDarkPolish();
  }

  function startDarkObserver() {
    if (darkObserver) return;
    darkObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const t = m.target;
        if (t && t.closest && (t.closest("#ets-auto-panel") || t.closest("#ets-auto-fab-wrap"))) continue;
        scheduleDarkPolish();
        return;
      }
    });
    darkObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    document.addEventListener("click", handleDarkInteraction, true);
  }

  function stopDarkObserver() {
    if (darkObserver) {
      darkObserver.disconnect();
      darkObserver = null;
    }
    document.removeEventListener("click", handleDarkInteraction, true);
    if (darkPolishTimer) {
      clearTimeout(darkPolishTimer);
      darkPolishTimer = null;
    }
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

  function markDarkThemeExemptElements() {
    if (document.documentElement.classList.contains("ets-dark-theme")) {
      polishDarkThemeDOM();
    }
  }

  function syncLayoutGeometry() {
    const panel = document.getElementById("ets-auto-panel");
    const fabWrap = document.getElementById("ets-auto-fab-wrap");
    markDarkThemeExemptElements();

    // 1. Подгоняем высоту шапки сайдбара точно вровень с высотой шапки навигации ЕТС (панель всегда от top: 0 до bottom: 0, без скачков!)
    if (panel) {
      const headerEl = panel.querySelector(".ets-p-header");
      if (headerEl) {
        const etsLogo = Array.from(document.querySelectorAll("a, div, span")).find((el) => {
          if (el.closest("#ets-auto-panel") || !isVisible(el)) return false;
          const r = el.getBoundingClientRect();
          return r.top <= 4 && r.left <= 20 && r.height >= 38 && r.height <= 80 && (el.textContent || "").trim() === "ЕТС";
        });
        if (etsLogo) {
          const h = Math.round(etsLogo.getBoundingClientRect().height);
          headerEl.style.height = `${h}px`;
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
        const fabSize = 58;
        const gap = 8;
        const rightPx = Math.max(2, Math.round(window.innerWidth - chatRect.right + (chatRect.width - fabSize) / 2));
        const bottomPx = Math.round(window.innerHeight - chatRect.top + gap);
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
    if (!garagesEl || !badge) return;
    const count = parseGarages(garagesEl.value).length;
    badge.textContent = `${count}/${MAX_VEHICLES}`;
    if (tasksHintCount) tasksHintCount.textContent = String(Math.min(count, MAX_VEHICLES));
  }

  function updateMainActionButton() {
    const btn = document.getElementById("ets-main-action-btn");
    const dryCheck = document.getElementById("ets-dry-check");
    if (!btn) return;

    if (activeTab === "settings") {
      btn.className = "ets-p-btn ets-p-btn-gray";
      btn.style.flex = "1";
      btn.textContent = "← Вернуться к работе";
      return;
    }

    if (isRunning) {
      btn.className = "ets-p-btn ets-p-btn-red";
      btn.style.flex = "1";
      btn.textContent = "■ Остановить";
      return;
    }

    if (activeTab === "tasks") {
      btn.className = "ets-p-btn ets-p-btn-dark";
      btn.style.flex = "1";
      btn.textContent = "Отфильтровать просроченные";
    } else {
      const isDry = dryCheck && dryCheck.checked;
      btn.className = isDry ? "ets-p-btn ets-p-btn-dark" : "ets-p-btn ets-p-btn-green";
      btn.style.flex = "1";
      btn.textContent = isDry ? "Запустить тест ПЛ (без сохр.)" : "Заполнить и сохранить ПЛ";
    }
  }

  function switchTab(tab) {
    if (tab === "pl" || tab === "tasks") {
      prevWorkTab = tab;
    }
    activeTab = tab;

    const segPl = document.getElementById("ets-seg-pl");
    const segTasks = document.getElementById("ets-seg-tasks");
    const verBtn = document.getElementById("ets-ver-btn");
    const workCommon = document.getElementById("ets-work-common");
    const secPl = document.getElementById("ets-sec-pl");
    const secTasks = document.getElementById("ets-sec-tasks");
    const secSettings = document.getElementById("ets-sec-settings");
    const progressWrap = document.getElementById("ets-progress-wrap");

    if (segPl) segPl.classList.toggle("active", tab === "pl");
    if (segTasks) segTasks.classList.toggle("active", tab === "tasks");
    if (verBtn) verBtn.classList.toggle("active", tab === "settings");

    const isSettings = tab === "settings";
    if (workCommon) workCommon.classList.toggle("ets-p-section-hidden", isSettings);
    if (secPl) secPl.classList.toggle("ets-p-section-hidden", tab !== "pl");
    if (secTasks) secTasks.classList.toggle("ets-p-section-hidden", tab !== "tasks");
    if (secSettings) secSettings.classList.toggle("ets-p-section-hidden", !isSettings);
    if (progressWrap) progressWrap.classList.toggle("ets-p-section-hidden", isSettings);

    updateMainActionButton();
  }

  function updateProgressUI(done, total, okCount, skipCount, errCount) {
    const box = document.getElementById("ets-prog-box");
    const fill = document.getElementById("ets-prog-fill");
    const pctEl = document.getElementById("ets-prog-pct");
    const labelEl = document.getElementById("ets-prog-label");
    const cOk = document.getElementById("ets-cnt-ok");
    const cSkip = document.getElementById("ets-cnt-skip");
    const cErr = document.getElementById("ets-cnt-err");
    const pillsRow = document.getElementById("ets-counters-row");

    if (box) box.style.display = total > 0 ? "block" : "none";
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    if (fill) fill.style.width = `${pct}%`;
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (labelEl) labelEl.textContent = `${done} / ${total}`;
    if (cOk) cOk.textContent = `✓ ${okCount}`;
    if (cSkip) cSkip.textContent = `⏭ ${skipCount}`;
    if (cErr) cErr.textContent = `✕ ${errCount}`;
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
            Обновить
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

          <label class="ets-p-check-row">
            <input type="checkbox" id="ets-dry-check" />
            <span>Тестовый режим (без нажатия «Сохранить»)</span>
          </label>
        </div>

        <!-- Вкладка: Задания -->
        <div id="ets-sec-tasks" class="ets-p-section-hidden">
          <div class="ets-p-info-card">
            На вкладке <b>«Задания → Журнал заданий»</b> выставит статус <b>«Просрочено»</b>,
            добавит все номера из списка (<b id="ets-tasks-count">0</b> авто) в фильтр «Гаражный номер»
            и нажмёт <b>«Применить»</b>. Отмечать галочки и «Выполнено» нужно вручную.
          </div>
        </div>

        <!-- Вкладка: Обновление (открывается по клику на версию) -->
        <div id="ets-sec-settings" class="ets-p-section-hidden" style="display:flex; flex-direction:column; gap:10px;">
          <div class="ets-p-info-card" style="display:flex; flex-direction:column; gap:8px;">
            <div class="ets-p-row" style="justify-content: space-between;">
              <span class="ets-p-label">Обновление</span>
              <span style="font-size:12px; font-weight:700; color:#387c35;">v${CURRENT_VERSION}</span>
            </div>
            <div id="ets-upd-status" style="font-size:12px; color:#555;">Нажмите «Проверить обновления».</div>
            <div class="ets-p-row">
              <button class="ets-p-btn ets-p-btn-dark" id="ets-btn-check-update" type="button" style="flex:1; padding:6px 8px; font-size:12px;">
                Проверить обновления
              </button>
              <button class="ets-p-btn ets-p-btn-gray" id="ets-btn-reload-ext" type="button" style="padding:6px 10px; font-size:12px;" title="Перезапустить расширение">
                ↻ Перезапуск
              </button>
            </div>
          </div>
        </div>

        <!-- Пауза для тестового режима -->
        <div class="ets-p-drybar" id="ets-drybar">
          <div id="ets-drybar-text" style="font-size:12px; font-weight:600; color:#bf360c;"></div>
          <button class="ets-p-btn ets-p-btn-amber" id="ets-btn-continue" type="button" style="padding:6px 10px; font-size:12px;">
            Продолжить (закрыть окно без сохранения)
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
              <span class="ets-pill ets-pill-ok" id="ets-cnt-ok" title="Успешно">✓ 0</span>
              <span class="ets-pill ets-pill-warn" id="ets-cnt-skip" title="Пропущено">⏭ 0</span>
              <span class="ets-pill ets-pill-err" id="ets-cnt-err" title="Ошибки">✕ 0</span>
            </div>
            <button class="ets-p-link-btn" id="ets-toggle-log-btn" type="button">Показать журнал</button>
          </div>

          <div class="ets-p-log" id="ets-log"></div>
        </div>
      </div>

      <!-- Закреплённый футер сайдбара (кнопка закрытия × внизу справа — прямо рядом с кнопкой открытия) -->
      <div class="ets-p-footer" id="ets-p-footer">
        <button class="ets-p-btn ets-p-btn-green" id="ets-main-action-btn" type="button" style="flex:1;">
          Заполнить и сохранить ПЛ
        </button>
        <button class="ets-p-btn ets-p-btn-gray" id="ets-footer-close-btn" type="button" title="Закрыть панель" aria-label="Закрыть панель" style="width:38px; padding:0; flex:none;">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
    `;
    document.body.appendChild(panel);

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

    // Главная кнопка в футере: запуск, остановка или возврат из настроек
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
      } else {
        runBatch(Boolean(dryCheckEl.checked));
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
    document.getElementById("ets-update-reload-btn").addEventListener("click", runOneClickUpdate);
    document.getElementById("ets-update-close-btn").addEventListener("click", () => {
      updateBannerDismissed = true;
      const banner = document.getElementById("ets-update-banner");
      if (banner) banner.classList.remove("visible");
    });

    // Переключение темы (сохраняется между перезагрузками)
    applyTheme(getSavedTheme());
    document.getElementById("ets-theme-btn").addEventListener("click", () => {
      const next = document.documentElement.classList.contains("ets-dark-theme") ? "light" : "dark";
      applyTheme(next);
    });

    // Автовыравнивание относительно шапки ЕТС, футера и виджета чата (чат может догрузиться позже)
    syncLayoutGeometry();
    window.addEventListener("resize", syncLayoutGeometry);
    window.addEventListener("hashchange", () => setTimeout(syncLayoutGeometry, 250));
    let alignAttempts = 0;
    const alignTimer = setInterval(() => {
      syncLayoutGeometry();
      alignAttempts++;
      if (alignAttempts >= 12) clearInterval(alignTimer);
    }, 500);
  }

  function reloadExtensionAndPage() {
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
    const btn = document.getElementById("ets-update-reload-btn");
    const settingsBtn = document.getElementById("ets-btn-check-update");
    const updStatus = document.getElementById("ets-upd-status");
    const bannerTxt = document.getElementById("ets-update-text");

    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      return;
    }

    const setUpdateBtnsState = (busy) => {
      if (btn) {
        btn.disabled = busy;
        btn.textContent = busy ? "Обновление..." : "Обновить";
      }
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

  function setUpdateIndicators(hasUpdate, remoteVersion) {
    updateAvailable = Boolean(hasUpdate);
    const banner = document.getElementById("ets-update-banner");
    const txt = document.getElementById("ets-update-text");
    const fabDot = document.getElementById("ets-fab-dot");
    const verDot = document.getElementById("ets-ver-dot");
    const settingsBtn = document.getElementById("ets-btn-check-update");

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
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      if (!silent && updStatus) updStatus.textContent = "Доступно только в установленном расширении.";
      return;
    }

    if (!silent && updStatus) updStatus.textContent = "Проверка обновлений...";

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
          setUpdateIndicators(true, resp.remoteVersion);
          if (updStatus) {
            updStatus.textContent = `Доступно обновление v${resp.remoteVersion}.`;
          }
        } else {
          setUpdateIndicators(false, "");
          if (!silent && updStatus) {
            updStatus.textContent = "У вас установлена актуальная версия.";
          }
        }
      }
    );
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

  async function waitForDryRunContinue(garage, wbNumber) {
    const bar = document.getElementById("ets-drybar");
    const txt = document.getElementById("ets-drybar-text");
    txt.textContent = `ТЕСТ: Гаражный № ${garage} (ПЛ № ${wbNumber}) заполнен. Проверьте поля на экране!`;
    bar.classList.add("visible");
    setStatus(`Пауза проверки: ПЛ № ${wbNumber}`);
    await new Promise((resolve) => {
      dryRunContinueResolver = resolve;
    });
    bar.classList.remove("visible");
  }

  function setControlsRunning(running) {
    const segPl = document.getElementById("ets-seg-pl");
    const segTasks = document.getElementById("ets-seg-tasks");
    if (segPl) segPl.disabled = running;
    if (segTasks) segTasks.disabled = running;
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
    updateProgressUI(0, garages.length, 0, 0, 0);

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
          updateProgressUI(i + 1, garages.length, okList.length, skippedList.length, errorList.length);
          continue;
        }

        const activeRows = findActiveRows();
        if (activeRows.length === 0) {
          const msg = `Гаражный № ${garage} — нет активного ПЛ`;
          appendLog(`[ПРОПУСК] ${msg}`, "warn");
          skippedList.push(msg);
          updateProgressUI(i + 1, garages.length, okList.length, skippedList.length, errorList.length);
          continue;
        }
        if (activeRows.length > 1) {
          const msg = `Гаражный № ${garage} — найдено ${activeRows.length} активных ПЛ, пропущен для безопасности`;
          appendLog(`[ВНИМАНИЕ] ${msg}`, "warn");
          skippedList.push(msg);
          updateProgressUI(i + 1, garages.length, okList.length, skippedList.length, errorList.length);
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

      updateProgressUI(i + 1, garages.length, okList.length, skippedList.length, errorList.length);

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
      appendLog("Пропущены:", "warn");
      skippedList.forEach((s) => appendLog(`  - ${s}`, "warn"));
    }

    setStatus("");
    isRunning = false;
    setControlsRunning(false);
  }

  // ---------------------------------------------------------------------------
  // Фильтрация просроченных заданий на вкладке «Задания → Журнал заданий»
  // ---------------------------------------------------------------------------

  async function runTasksFilter() {
    if (isRunning) return;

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
      updateProgressUI(0, garages.length, 0, 0, 0);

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
        updateProgressUI(i + 1, garages.length, added.length, notFound.length, 0);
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
