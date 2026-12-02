// Apply the saved palette before styles paint, including when the PWA opens offline.
(() => {
  const key = "ps5stats.appearance";
  const colors = { light: "#f2f2f7", dark: "#0b0c0e", playstation: "#ffffff" };

  function save(theme) {
    try { localStorage.setItem(key, theme); } catch {}
  }
  function apply(choice) {
    let theme = Object.hasOwn(colors, choice) ? choice : "dark";
    if (choice === "system") {
      theme = matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
      save(theme);
    }
    const previous = document.documentElement.dataset.theme;
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]').content = colors[theme];
    for (const control of document.querySelectorAll("[data-appearance]")) {
      if (control.type === "radio") control.checked = control.value === theme;
      else control.value = theme;
    }
    if (previous !== theme) window.dispatchEvent(new Event("psstats:appearance"));
  }

  let saved;
  try { saved = localStorage.getItem(key); } catch {}
  apply(saved);
  document.addEventListener("change", ({ target }) => {
    if (!target.matches("[data-appearance]") || !Object.hasOwn(colors, target.value)) return;
    apply(target.value);
    save(target.value);
  });
  window.addEventListener("storage", event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
