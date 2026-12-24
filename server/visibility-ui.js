import { t, locale, fmtNumber } from "./i18n.js?v=gsap-1";
import { icon } from "./icons.js?v=social-1";

const escape = value => String(value ?? "").replace(/[&<>"']/g, ch => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
));

export function mountTitleVisibility(container, {
  loadItems,
  setTitleVisible,
  coverHtml,
  durationText,
  onStatus,
  onItemsReady,
  onUnauthorized,
}) {
  let alive = true;
  let filter = "all";
  let query = "";
  let items = [];
  let hiddenIds = new Set();
  const stickyToggled = new Set();
  const controller = new AbortController();
  let saveQueue = Promise.resolve();
  let pendingCount = 0;

  function fold(text) {
    return String(text || "").normalize("NFKC").toLocaleLowerCase(locale());
  }

  function filteredItems() {
    const q = fold(query.trim());
    return items.filter(item => {
      const id = String(item.titleId || "").toUpperCase();
      const hidden = hiddenIds.has(id);
      if (filter === "visible" && hidden && !stickyToggled.has(id)) return false;
      if (filter === "hidden" && !hidden && !stickyToggled.has(id)) return false;
      if (!q) return true;
      return fold(item.name).includes(q) || fold(item.titleId).includes(q) || fold(item.npwr).includes(q);
    });
  }

  function counts() {
    const total = items.length;
    const hidden = items.reduce((n, item) => n + (hiddenIds.has(String(item.titleId || "").toUpperCase()) ? 1 : 0), 0);
    return { total, hidden, visible: total - hidden };
  }

  function updateSegments() {
    const { total, visible, hidden } = counts();
    for (const [key, labelKey, count] of [
      ["all", "visibility.filterAll", total],
      ["visible", "visibility.filterVisible", visible],
      ["hidden", "visibility.filterHidden", hidden],
    ]) {
      const btn = container.querySelector(`[data-vis-filter="${key}"]`);
      if (!btn) continue;
      btn.textContent = t(labelKey, { count });
      btn.setAttribute("aria-pressed", String(filter === key));
    }
  }

  function renderRows() {
    const listBox = container.querySelector("[data-visibility-list]");
    if (!listBox) return;
    const rows = filteredItems();
    if (!rows.length) {
      let emptyKey = "visibility.emptyAll";
      if (query.trim()) emptyKey = "visibility.emptySearch";
      else if (filter === "hidden") emptyKey = "visibility.emptyHidden";
      else if (filter === "visible") emptyKey = "visibility.emptyVisible";
      listBox.innerHTML = `<div class="empty">${icon(query.trim() ? "search" : "sliders", 32)}<p>${escape(t(emptyKey))}</p></div>`;
      return;
    }
    listBox.innerHTML = `<div class="inset-group"><div class="row-list">${rows.map(item => {
      const id = String(item.titleId || "").toUpperCase();
      const shown = !hiddenIds.has(id);
      const meta = [
        String(item.platform || "").toUpperCase(),
        id,
        item.playtimeSec > 0 ? durationText(item.playtimeSec) : "",
      ].filter(Boolean).join(" · ");
      return `<label class="visibility-row${shown ? "" : " is-hidden"}" data-vis-row="${escape(id)}">
        <span class="visibility-identity">
          ${coverHtml(item)}
          <span class="row-copy">
            <strong dir="auto">${escape(item.name)}</strong>
            <small dir="ltr">${escape(meta)}</small>
          </span>
        </span>
        <input class="privacy-switch" type="checkbox" role="switch" data-vis-toggle="${escape(id)}" ${shown ? "checked" : ""} aria-label="${escape(item.name)}">
      </label>`;
    }).join("")}</div></div>`;
    onItemsReady?.();
  }

  function drawShell() {
    const { total, visible, hidden } = counts();
    container.innerHTML = `<section class="visibility-page" aria-labelledby="visibility-title">
      <div class="page-heading"><h1 id="visibility-title">${escape(t("visibility.title"))}</h1></div>
      <p class="muted visibility-note">${escape(t("visibility.note"))}</p>
      <div class="search-row${query ? " focused" : ""}">
        <label class="search-box">
          ${icon("search", 18)}
          <input type="search" autocomplete="off" id="visibility-search" value="${escape(query)}" placeholder="${escape(t("visibility.searchPlaceholder"))}" aria-label="${escape(t("visibility.searchPlaceholder"))}">
          <button type="button" class="search-clear" data-vis-clear aria-label="${escape(t("ui.clear"))}"${query ? "" : " hidden"}>${icon("close", 13)}</button>
        </label>
      </div>
      <div class="segments" role="group" aria-label="${escape(t("visibility.filterLabel"))}">
        <button type="button" data-vis-filter="all" aria-pressed="${filter === "all"}">${escape(t("visibility.filterAll", { count: total }))}</button>
        <button type="button" data-vis-filter="visible" aria-pressed="${filter === "visible"}">${escape(t("visibility.filterVisible", { count: visible }))}</button>
        <button type="button" data-vis-filter="hidden" aria-pressed="${filter === "hidden"}">${escape(t("visibility.filterHidden", { count: hidden }))}</button>
      </div>
      <div data-visibility-list aria-live="polite"></div>
    </section>`;
    renderRows();
  }

  async function init() {
    container.innerHTML = `<div class="status-view" role="status"><span class="spinner"></span><p>${escape(t("ui.loadingProfile"))}</p></div>`;
    try {
      const data = await loadItems(controller.signal);
      if (!alive || controller.signal.aborted) return;
      items = Array.isArray(data?.items) ? data.items : [];
      hiddenIds = new Set((data?.hiddenTitles || []).map(id => String(id).toUpperCase()));
      drawShell();
    } catch (err) {
      if (!alive || controller.signal.aborted) return;
      if (err?.status === 401) { onUnauthorized?.(); return; }
      container.innerHTML = `<div class="empty">${icon("sync", 34)}<h2>${escape(t("visibility.loadError"))}</h2><button type="button" class="primary-button" data-vis-retry>${escape(t("ui.retry"))}</button></div>`;
    }
  }

  function applyToggleUI(id, shown) {
    const row = container.querySelector(`[data-vis-row="${CSS.escape(id)}"]`);
    if (row) row.classList.toggle("is-hidden", !shown);
    const input = container.querySelector(`[data-vis-toggle="${CSS.escape(id)}"]`);
    if (input) input.checked = shown;
    updateSegments();
  }

  function handleClick(e) {
    if (e.target.closest("[data-vis-retry]")) {
      init();
      return;
    }
    if (e.target.closest("[data-vis-clear]")) {
      query = "";
      const inp = container.querySelector("#visibility-search");
      if (inp) { inp.value = ""; inp.focus({ preventScroll: true }); }
      const clearBtn = container.querySelector("[data-vis-clear]");
      if (clearBtn) clearBtn.hidden = true;
      renderRows();
      return;
    }
    const filterBtn = e.target.closest("[data-vis-filter]");
    if (filterBtn) {
      const next = filterBtn.dataset.visFilter;
      if (next && next !== filter) {
        filter = next;
        stickyToggled.clear();
        updateSegments();
        renderRows();
        filterBtn.focus({ preventScroll: true });
      }
    }
  }

  function handleInput(e) {
    if (e.target.id === "visibility-search") {
      query = e.target.value;
      const clearBtn = container.querySelector("[data-vis-clear]");
      if (clearBtn) clearBtn.hidden = !query;
      renderRows();
    }
  }

  function handleChange(e) {
    const input = e.target;
    if (!input.matches?.("[data-vis-toggle]")) return;
    const id = String(input.dataset.visToggle || "").toUpperCase();
    const shown = input.checked;
    if (shown) hiddenIds.delete(id);
    else hiddenIds.add(id);
    if (filter !== "all") stickyToggled.add(id);
    applyToggleUI(id, shown);
    const item = items.find(entry => String(entry.titleId || "").toUpperCase() === id);
    const name = item?.name || id;
    onStatus?.(t(shown ? "visibility.shownToast" : "visibility.hiddenToast", { name }));

    pendingCount++;
    saveQueue = saveQueue.then(async () => {
      try {
        const nextHidden = await setTitleVisible(id, shown);
        pendingCount = Math.max(0, pendingCount - 1);
        if (!alive) return;
        if (pendingCount === 0 && Array.isArray(nextHidden)) {
          hiddenIds = new Set(nextHidden.map(v => String(v).toUpperCase()));
          for (const row of container.querySelectorAll("[data-vis-toggle]")) {
            const rowId = String(row.dataset.visToggle || "").toUpperCase();
            applyToggleUI(rowId, !hiddenIds.has(rowId));
          }
        }
      } catch (err) {
        pendingCount = Math.max(0, pendingCount - 1);
        if (!alive) return;
        if (err?.status === 401) { onUnauthorized?.(); return; }
        if (shown) hiddenIds.add(id);
        else hiddenIds.delete(id);
        applyToggleUI(id, !shown);
        onStatus?.(t("visibility.saveFailed"));
      }
    });
  }

  container.addEventListener("click", handleClick);
  container.addEventListener("input", handleInput);
  container.addEventListener("change", handleChange);
  init();

  return () => {
    alive = false;
    controller.abort();
    container.removeEventListener("click", handleClick);
    container.removeEventListener("input", handleInput);
    container.removeEventListener("change", handleChange);
  };
}
