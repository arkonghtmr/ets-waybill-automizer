(() => {
  if (window.__ETS_AUTO_EXTENSION_LOADED__) return;
  window.__ETS_AUTO_EXTENSION_LOADED__ = true;

  const STORAGE_KEY_GARAGES = "ets_auto_garages_v1";
  const STORAGE_KEY_OPTS = "ets_auto_opts_v1";
  const STORAGE_KEY_GH = "ets_auto_gh_v1";
  const DATE_RE = /\b(\d{2}\.\d{2}\.\d{4})\b/;
  const MAX_VEHICLES = 100;
  const CURRENT_VERSION =
    typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getManifest
      ? chrome.runtime.getManifest().version
      : "1.0.0";

  let isRunning = false;
  let stopRequested = false;
  let dryRunContinueResolver = null;
  let logLines = [];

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

  async function ensureFilterPanelOpen() {
    await waitUntilNotLoading();
    if (findButtonByText(document, "Применить")) return;
    const toggleBtn =
      document.getElementById("toggleFilterBtn") ||
      Array.from(document.querySelectorAll("button")).find(
        (b) => isVisible(b) && /фильтр/i.test((b.title || "") + " " + (b.textContent || ""))
      );
    if (toggleBtn) {
      toggleBtn.click();
      await waitFor(() => findButtonByText(document, "Применить"), 5000);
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
  // UI Панель расширения
  // ---------------------------------------------------------------------------

  function createPanelUI() {
    if (document.getElementById("ets-auto-panel")) return;

    const fab = document.createElement("button");
    fab.id = "ets-auto-fab";
    fab.type = "button";
    fab.textContent = "Авто ПЛ";
    fab.title = "Открыть панель автозаполнения дежурных путевых листов";
    document.body.appendChild(fab);

    const panel = document.createElement("div");
    panel.id = "ets-auto-panel";
    panel.innerHTML = `
      <div class="ets-p-header" id="ets-drag-handle">
        <div class="ets-p-title">
          <span class="ets-p-badge">ЕТС</span>
          <span>Дежурные ПЛ и Задания v${CURRENT_VERSION}</span>
        </div>
        <div class="ets-p-header-actions">
          <button class="ets-p-icon-btn" id="ets-reload-header-btn" type="button" title="Перезагрузить расширение и страницу (после update.bat)">↻</button>
          <button class="ets-p-close" id="ets-close-btn" type="button" title="Свернуть">×</button>
        </div>
      </div>
      <div class="ets-p-body">
        <div class="ets-p-row" style="justify-content: space-between;">
          <span class="ets-p-label">Гаражные номера (по одному в строке):</span>
          <label class="ets-p-btn ets-p-btn-gray" style="padding:4px 8px; font-size:11.5px;">
            Загрузить .txt
            <input type="file" id="ets-file-input" accept=".txt,text/plain" style="display:none;" />
          </label>
        </div>
        <textarea class="ets-p-textarea" id="ets-garages" placeholder="6244&#10;6245&#10;12284&#10;13447"></textarea>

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
            <input class="ets-p-input" id="ets-dep-time" value="08:00" style="width:72px; flex:none;" placeholder="08:00" />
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
            <input class="ets-p-input" id="ets-ret-time" value="21:00" style="width:72px; flex:none;" placeholder="21:00" />
          </div>
        </div>

        <div class="ets-p-row" style="justify-content: space-between;">
          <label class="ets-p-label" for="ets-delay" style="margin:0;">Пауза между ПЛ (сек):</label>
          <input class="ets-p-input" id="ets-delay" type="number" step="0.5" min="0" value="1.5" style="width:84px;" />
        </div>

        <div class="ets-p-row">
          <button class="ets-p-btn ets-p-btn-blue" id="ets-btn-dry" type="button" style="flex:1;">
            Тест ПЛ (без сохр.)
          </button>
          <button class="ets-p-btn ets-p-btn-green" id="ets-btn-run" type="button" style="flex:1;">
            Заполнить ПЛ
          </button>
        </div>

        <div class="ets-p-row">
          <button class="ets-p-btn ets-p-btn-purple" id="ets-btn-tasks" type="button" style="flex:1;">
            Задания (фильтр: Просрочено)
          </button>
        </div>

        <div class="ets-p-row">
          <button class="ets-p-btn ets-p-btn-red" id="ets-btn-stop" type="button" disabled style="flex:1;">
            Стоп
          </button>
          <button class="ets-p-btn ets-p-btn-gray" id="ets-btn-download" type="button" style="flex:1;">
            Скачать garages.txt
          </button>
        </div>

        <div class="ets-p-drybar" id="ets-drybar">
          <div id="ets-drybar-text" style="font-size:12px; font-weight:600; color:#bf360c;"></div>
          <button class="ets-p-btn ets-p-btn-amber" id="ets-btn-continue" type="button">
            Продолжить (закрыть окно без сохранения)
          </button>
        </div>

        <div class="ets-p-status" id="ets-status">Готов к работе. Откройте «Журнал путевых листов» или «Журнал заданий».</div>
        <div class="ets-p-log" id="ets-log"></div>

        <div class="ets-p-update-box">
          <div class="ets-p-row">
            <button class="ets-p-btn ets-p-btn-gray" id="ets-btn-check-update" type="button" style="flex:1; padding:5px 8px; font-size:11.5px;">
              Проверить обновления (GitHub)
            </button>
            <button class="ets-p-btn ets-p-btn-gray" id="ets-btn-reload-ext" type="button" style="padding:5px 8px; font-size:11.5px;" title="Перезагрузить расширение без входа в chrome://extensions">
              ↻ Перезагрузить
            </button>
            <button class="ets-p-btn ets-p-btn-gray" id="ets-btn-gh-cfg" type="button" style="padding:5px 7px; font-size:11.5px;" title="Настроить GitHub-репозиторий">
              ⚙
            </button>
          </div>
          <div id="ets-gh-cfg-wrap" style="display:none; flex-direction:column; gap:5px;">
            <input class="ets-p-input" id="ets-gh-repo" placeholder="GitHub: логин/репозиторий" style="height:26px; font-size:12px;" />
            <div class="ets-p-row">
              <input class="ets-p-input" id="ets-gh-branch" placeholder="Ветка (main)" value="main" style="height:26px; font-size:12px; flex:1;" />
              <input class="ets-p-input" id="ets-gh-path" placeholder="Папка (current)" value="current" style="height:26px; font-size:12px; flex:1;" />
            </div>
          </div>
          <div class="ets-p-update-banner" id="ets-update-banner">
            <div id="ets-update-text" style="font-weight:700;"></div>
            <div style="font-size:11px; color:#2e7d32;">
              1) Запустите <b>update.bat</b> (или скачайте ZIP) → 2) Нажмите «Перезагрузить».
            </div>
            <div class="ets-p-row">
              <a class="ets-p-btn ets-p-btn-gray" id="ets-update-zip-link" href="#" target="_blank" rel="noopener" style="flex:1; text-decoration:none; padding:5px 8px; font-size:11.5px;">
                Скачать ZIP
              </a>
              <button class="ets-p-btn ets-p-btn-green" id="ets-update-reload-btn" type="button" style="flex:1; padding:5px 8px; font-size:11.5px;">
                ↻ Перезагрузить
              </button>
            </div>
          </div>
        </div>

        <div class="ets-p-note">
          В ПЛ нажимает только <b>«Сохранить»</b> (без закрытия). В «Заданиях» только вбивает
          гаражные номера + статус <b>«Просрочено»</b> и жмёт «Применить».
        </div>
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
    const delayEl = document.getElementById("ets-delay");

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
      if (savedOpts.delaySec !== undefined) delayEl.value = String(savedOpts.delaySec);
    } catch (_) {}
    syncCustomDateVisibility();

    const saveInputs = () => {
      syncCustomDateVisibility();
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
            delaySec: parseFloat(delayEl.value) || 0,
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
    delayEl.addEventListener("input", saveInputs);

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
      appendLog(`Загружен файл ${file.name}`, "info");
      e.target.value = "";
    });

    // Открытие/закрытие панели
    const toggle = () => panel.classList.toggle("open");
    fab.addEventListener("click", toggle);
    document.getElementById("ets-close-btn").addEventListener("click", () => {
      panel.classList.remove("open");
    });

    // Перетаскивание панели за шапку
    const handle = document.getElementById("ets-drag-handle");
    let dragging = false;
    let startX = 0, startY = 0, origLeft = 0, origTop = 0;
    handle.addEventListener("mousedown", (e) => {
      if (e.target.id === "ets-close-btn" || e.target.id === "ets-reload-header-btn") return;
      dragging = true;
      const rect = panel.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      origLeft = rect.left;
      origTop = rect.top;
      panel.style.right = "auto";
      panel.style.left = `${origLeft}px`;
      panel.style.top = `${origTop}px`;
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      panel.style.left = `${Math.max(0, origLeft + (e.clientX - startX))}px`;
      panel.style.top = `${Math.max(0, origTop + (e.clientY - startY))}px`;
    });
    window.addEventListener("mouseup", () => {
      dragging = false;
    });

    // Кнопки управления
    document.getElementById("ets-btn-dry").addEventListener("click", () => runBatch(true));
    document.getElementById("ets-btn-run").addEventListener("click", () => runBatch(false));
    document.getElementById("ets-btn-tasks").addEventListener("click", () => runTasksFilter());
    document.getElementById("ets-btn-stop").addEventListener("click", () => {
      stopRequested = true;
      setStatus("Остановка...");
      if (dryRunContinueResolver) {
        dryRunContinueResolver();
        dryRunContinueResolver = null;
      }
    });
    document.getElementById("ets-btn-continue").addEventListener("click", () => {
      if (dryRunContinueResolver) {
        dryRunContinueResolver();
        dryRunContinueResolver = null;
      }
    });
    document.getElementById("ets-btn-download").addEventListener("click", downloadGarages);

    // GitHub-обновления и перезагрузка расширения прямо из панели
    const ghRepoEl = document.getElementById("ets-gh-repo");
    const ghBranchEl = document.getElementById("ets-gh-branch");
    const ghPathEl = document.getElementById("ets-gh-path");
    const ghCfgWrap = document.getElementById("ets-gh-cfg-wrap");

    const loadGhConfig = async () => {
      let defaults = { repo: "", branch: "main", path: "current" };
      try {
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.getURL) {
          const resp = await fetch(chrome.runtime.getURL("github.json"));
          if (resp.ok) defaults = { ...defaults, ...(await resp.json()) };
        }
      } catch (_) {}
      try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY_GH) || "{}");
        ghRepoEl.value = saved.repo || defaults.repo || "";
        ghBranchEl.value = saved.branch || defaults.branch || "main";
        ghPathEl.value = saved.path !== undefined ? saved.path : (defaults.path ?? "current");
      } catch (_) {
        ghRepoEl.value = defaults.repo || "";
        ghBranchEl.value = defaults.branch || "main";
        ghPathEl.value = defaults.path ?? "current";
      }
    };
    loadGhConfig();

    const saveGhConfig = () => {
      try {
        localStorage.setItem(
          STORAGE_KEY_GH,
          JSON.stringify({
            repo: ghRepoEl.value.trim(),
            branch: ghBranchEl.value.trim() || "main",
            path: ghPathEl.value.trim(),
          })
        );
      } catch (_) {}
    };
    ghRepoEl.addEventListener("input", saveGhConfig);
    ghBranchEl.addEventListener("input", saveGhConfig);
    ghPathEl.addEventListener("input", saveGhConfig);

    document.getElementById("ets-btn-gh-cfg").addEventListener("click", () => {
      ghCfgWrap.style.display = ghCfgWrap.style.display === "none" ? "flex" : "none";
    });
    document.getElementById("ets-btn-check-update").addEventListener("click", checkForGithubUpdate);
    document.getElementById("ets-btn-reload-ext").addEventListener("click", reloadExtensionAndPage);
    document.getElementById("ets-reload-header-btn").addEventListener("click", reloadExtensionAndPage);
    document.getElementById("ets-update-reload-btn").addEventListener("click", reloadExtensionAndPage);
  }

  function reloadExtensionAndPage() {
    setStatus("Перезагрузка расширения и обновление вкладки...");
    appendLog("Перезагружаем расширение (chrome.runtime.reload) и обновляем страницу...", "info");
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({ type: "ETS_RELOAD_EXTENSION" }, () => {
          // Игнорируем lastError, т.к. воркер сразу перезагружается
          void chrome.runtime.lastError;
        });
      } catch (_) {}
    }
    setTimeout(() => {
      window.location.reload();
    }, 750);
  }

  async function checkForGithubUpdate() {
    const repo = (document.getElementById("ets-gh-repo").value || "").trim();
    const branch = (document.getElementById("ets-gh-branch").value || "main").trim() || "main";
    const path = (document.getElementById("ets-gh-path").value || "").trim();
    const ghCfgWrap = document.getElementById("ets-gh-cfg-wrap");
    const banner = document.getElementById("ets-update-banner");

    if (!repo) {
      ghCfgWrap.style.display = "flex";
      setStatus("Укажите GitHub-репозиторий (например: user/ets-waybill-automation) и нажмите снова.");
      document.getElementById("ets-gh-repo").focus();
      return;
    }

    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
      setStatus("Проверка обновлений доступна только в установленном расширении.");
      return;
    }

    setStatus("Проверка обновлений на GitHub...");
    banner.classList.remove("visible");

    chrome.runtime.sendMessage(
      { type: "ETS_CHECK_UPDATE", repo, branch, path },
      (resp) => {
        if (chrome.runtime.lastError || !resp) {
          const msg = chrome.runtime.lastError ? chrome.runtime.lastError.message : "нет ответа";
          setStatus(`Ошибка проверки обновлений: ${msg}`);
          appendLog(`[ОШИБКА] Обновление: ${msg}`, "err");
          return;
        }
        if (!resp.ok) {
          setStatus(`Ошибка GitHub: ${resp.error}`);
          appendLog(`[ОШИБКА] GitHub: ${resp.error}`, "err");
          ghCfgWrap.style.display = "flex";
          return;
        }

        if (resp.hasUpdate) {
          document.getElementById("ets-update-text").textContent =
            `Доступна новая версия v${resp.remoteVersion} (у вас v${resp.localVersion})`;
          document.getElementById("ets-update-zip-link").href = resp.zipUrl;
          banner.classList.add("visible");
          setStatus(`Найдена новая версия v${resp.remoteVersion}! Запустите update.bat и нажмите «Перезагрузить».`);
          appendLog(`[ОБНОВЛЕНИЕ] Доступна v${resp.remoteVersion} (текущая v${resp.localVersion})`, "ok");
        } else {
          setStatus(`У вас актуальная версия (v${resp.localVersion}). Обновлений на GitHub нет.`);
          appendLog(`[OK] Установлена актуальная версия v${resp.localVersion} (на GitHub: v${resp.remoteVersion})`, "ok");
        }
      }
    );
  }

  function setStatus(text) {
    const el = document.getElementById("ets-status");
    if (el) el.textContent = text;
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
      setStatus("Поле с гаражными номерами пусто.");
      return;
    }
    const blob = new Blob([garages.join("\r\n")], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "garages.txt";
    a.click();
    URL.revokeObjectURL(url);
    setStatus(`Файл garages.txt сохранён (${garages.length} номеров).`);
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
    document.getElementById("ets-btn-dry").disabled = running;
    document.getElementById("ets-btn-run").disabled = running;
    document.getElementById("ets-btn-tasks").disabled = running;
    document.getElementById("ets-btn-stop").disabled = !running;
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
      setStatus("Введите хотя бы один гаражный номер или загрузите .txt файл.");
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
      delayMs: Math.max(0, (parseFloat(document.getElementById("ets-delay").value) || 0) * 1000),
      dryRun,
    };

    if (opts.departureDateMode === "custom" && !isoDateToRu(opts.departureCustomDate)) {
      setStatus("Выберите дату для поля «Выезд факт.» (режим «Своя дата»).");
      return;
    }
    if (opts.returnDateMode === "custom" && !isoDateToRu(opts.returnCustomDate)) {
      setStatus("Выберите дату для поля «Возврат факт.» (режим «Своя дата»).");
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
          continue;
        }

        const activeRows = findActiveRows();
        if (activeRows.length === 0) {
          const msg = `Гаражный № ${garage} — нет активного ПЛ`;
          appendLog(`[ПРОПУСК] ${msg}`, "warn");
          skippedList.push(msg);
          continue;
        }
        if (activeRows.length > 1) {
          const msg = `Гаражный № ${garage} — найдено ${activeRows.length} активных ПЛ, пропущен для безопасности`;
          appendLog(`[ВНИМАНИЕ] ${msg}`, "warn");
          skippedList.push(msg);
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

    setStatus(`Готово! Успешно: ${okList.length}, пропущено: ${skippedList.length}, ошибок: ${errorList.length}`);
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
      setStatus("Введите хотя бы один гаражный номер или загрузите .txt файл.");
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
        if (panel) panel.classList.toggle("open");
      }
    });
  }

  createPanelUI();
})();
