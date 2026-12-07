import { t, locale, fmtNumber } from "./i18n.js?v=gsap-1";
import { icon } from "./icons.js?v=social-1";

const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const MAX = 1000;
const topics = ["sync", "friends", "privacy", "trophies", "chat", "report"];
const categories = ["sync", "friends", "trophies", "account", "other"];

async function api(body) {
  const options = {credentials: "same-origin", cache: "no-store"};
  if (body) Object.assign(options, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  const response = await fetch("/api/member/feedback", options);
  if (!response.ok) throw Object.assign(new Error("feedback request failed"), {status: response.status});
  return response.json();
}

// In-app help centre and feedback form. Everything stays on this site's own backend.
export function mountHelp(container, {onUnauthorized}) {
  let alive = true, busy = false;
  const faq = topics.map(key => `<details class="help-item"><summary><span>${escape(t(`help.q_${key}`))}</span>${icon("down", 16)}</summary><div class="help-answer"><p>${escape(t(`help.a_${key}`))}</p></div></details>`).join("");
  container.innerHTML = `<section class="help-page"><a class="back-link" href="#/friends">${icon("back", 18)}${escape(t("discover.social"))}</a>
    <div class="page-heading"><h1>${escape(t("help.title"))}</h1></div><p class="help-intro">${escape(t("help.intro"))}</p>
    <h2 class="help-heading">${escape(t("help.faq"))}</h2><div class="help-faq">${faq}</div>
    <h2 class="help-heading" id="help-feedback">${escape(t("help.feedback"))}</h2>
    <form class="help-form" novalidate>
      <label>${escape(t("help.category"))}<select name="category">${categories.map(c => `<option value="${c}">${escape(t(`help.cat_${c}`))}</option>`).join("")}</select></label>
      <label>${escape(t("help.message"))}<textarea name="message" rows="5" maxlength="${MAX}" dir="auto" placeholder="${escape(t("help.message_placeholder"))}" required></textarea>
        <small class="help-count" data-count>0 / ${fmtNumber(MAX)}</small></label>
      <label>${escape(t("help.contact"))}<input name="contact" maxlength="120" dir="auto" autocomplete="off" placeholder="${escape(t("help.contact_placeholder"))}"></label>
      <p class="help-status" role="status" aria-live="polite"></p>
      <button class="primary-button" type="submit">${escape(t("help.submit"))}</button>
    </form>
    <div class="help-success" hidden>${icon("check", 34)}<h2>${escape(t("help.sent"))}</h2><p>${escape(t("help.sent_note"))}</p><button type="button" class="friends-secondary" data-again>${escape(t("help.another"))}</button></div>
    <h2 class="help-heading">${escape(t("help.history"))}</h2><div class="help-history"><p class="muted">${escape(t("friends.loading"))}</p></div></section>`;
  const form = container.querySelector(".help-form"), success = container.querySelector(".help-success"), status = container.querySelector(".help-status");
  const history = container.querySelector(".help-history"), counter = container.querySelector("[data-count]");
  const when = iso => new Intl.DateTimeFormat(locale(), {dateStyle: "medium", timeStyle: "short"}).format(new Date(iso));
  async function loadHistory() {
    try {
      const data = await api();
      if (!alive) return;
      history.innerHTML = data.items.length ? '<ul class="help-tickets">' + data.items.map(item => `<li><div><strong>${escape(t(`help.cat_${item.category}`))}</strong>
        <span class="help-ticket-status">${escape(t("help.status_received"))}</span></div><p dir="auto">${escape(item.message)}</p><time datetime="${escape(item.at)}">${escape(when(item.at))}</time></li>`).join("") + "</ul>"
        : `<p class="muted">${escape(t("help.history_empty"))}</p>`;
    } catch (error) {
      if (!alive) return;
      if (error.status === 401) return onUnauthorized();
      history.innerHTML = `<p class="muted">${escape(t("ui.loadError"))}</p>`;
    }
  }
  function setStatus(text, error = true) { status.textContent = text; status.dataset.kind = error ? "error" : ""; }
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    const message = form.elements.message.value.trim();
    if ([...message].length < 5) { setStatus(t("help.too_short")); form.elements.message.focus(); return; }
    busy = true; form.querySelector("button[type=submit]").disabled = true; setStatus(t("help.sending"), false);
    try {
      await api({category: form.elements.category.value, message, contact: form.elements.contact.value.trim()});
      if (!alive) return;
      form.reset(); counter.textContent = "0 / " + fmtNumber(MAX); setStatus("");
      form.hidden = true; success.hidden = false; success.classList.add("help-pop");
      loadHistory();
    } catch (error) {
      if (!alive) return;
      if (error.status === 401) return onUnauthorized();
      setStatus(error.status === 429 ? t("help.rate_limited") : t("help.failed"));
    } finally { busy = false; if (alive) form.querySelector("button[type=submit]").disabled = false; }
  }
  const input = event => { if (event.target.name === "message") counter.textContent = fmtNumber([...event.target.value].length) + " / " + fmtNumber(MAX); };
  const click = event => {
    if (event.target.closest("[data-again]")) { success.hidden = true; form.hidden = false; form.elements.message.focus(); }
  };
  form.addEventListener("submit", submit); form.addEventListener("input", input); container.addEventListener("click", click);
  loadHistory();
  return () => { alive = false; container.removeEventListener("click", click); };
}
