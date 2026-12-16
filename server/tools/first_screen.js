// Inlined after the inert guest template. On a controlled visit the browser
// validates the public guest bit against its own Cookie header, including
// HttpOnly cookies that JavaScript cannot inspect.
(() => {
  const app = document.getElementById("app");
  const template = document.getElementById("guest-shell");
  let language;
  try { language = localStorage.getItem("ps5stats.language"); } catch {}
  if (language && language !== "en" && template.dataset.languages.split(" ").includes(language)) {
    const url = template.dataset.assets + "locales/" + language + ".json?v=social-1";
    window.psstatsBootLanguage = {code:language, response:fetch(url).catch(() => null)};
  }
  if (new URLSearchParams(location.search).get("demo") === "1") return;
  const fromEdge = template.dataset.entry === "guest";
  async function guestHint() {
    try {
      const response = await fetch("/shell-guest?v=2", {credentials: "same-origin", mode: "same-origin"});
      return response.ok && response.headers.get("X-PSStats-Guest") === "1" &&
        /(?:^|,\s*)cookie(?:\s*,|$)/i.test(response.headers.get("Vary") || "");
    } catch { return false; }
  }
  function reveal(guest) {
    if (!guest || !app.hasAttribute("data-booting")) return guest;
    // Other modes and saved translations reuse the normal renderer.
    if ((language && language !== "en") || /^#\/?(?:register|(?:login|owner|connect)\/[A-HJ-NP-Z2-9]{8}(?:$|\/))/i.test(location.hash)) return guest;
    app.setAttribute("data-prerendered", "");
    app.replaceChildren(template.content.cloneNode(true));
    for (const select of app.querySelectorAll("[data-appearance]")) select.value = document.documentElement.dataset.theme;
    // Retain early typing and submit once the same form has its real handler.
    const form = app.querySelector("form");
    form.onsubmit = event => { event.preventDefault(); form.dataset.submitPending = ""; };
    for (const button of app.querySelectorAll("[data-jump-auth]")) button.onclick = () => {
      if (app.hasAttribute("data-prerendered")) app.querySelector("#auth-panel").scrollIntoView({block: "center"});
    };
    return guest;
  }
  // Populate the cookie-keyed HTTP cache after a classified cold navigation.
  // Only the browser HTTP cache stores this bit; the SW never handles the URL.
  if (fromEdge) {
    window.psstatsGuestShell = Promise.resolve(reveal(true));
    window.addEventListener("load", guestHint, {once: true});
  } else {
    // Start the same authenticated GET the app needs while its modules load.
    // Only the active document holds the response. The guest shell stays synchronous.
    try { window.psstatsBootAccountChange = localStorage.getItem("ps5stats.account-change"); } catch {}
    window.psstatsBootMe = fetch("/api/auth/me?session=1", {
      credentials: "same-origin", mode: "same-origin", cache: "no-store"
    }).catch(() => null);
    let coverOwner = "";
    try { coverOwner = localStorage.getItem("ps5stats.cover-owner.v1") || ""; } catch {}
    window.psstatsBootWasGuest = coverOwner.startsWith("guest-");
    if (!window.psstatsBootWasGuest && /^#?\/?(?:play|login|register|owner)?\/?$/.test(location.hash)) {
      window.psstatsBootHome = fetch("/api/view/overview?home=1", {
        credentials: "same-origin", mode: "same-origin", cache: "no-store"
      }).catch(() => null);
    }
    if (!/^[a-f0-9]{32}-/.test(coverOwner)) window.psstatsGuestShell = guestHint().then(reveal);
  }
})();
