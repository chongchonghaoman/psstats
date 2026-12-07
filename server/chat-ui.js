import { t, locale, fmtNumber } from "./i18n.js?v=gsap-1";
import { icon } from "./icons.js?v=social-1";

const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const name = friend => friend.displayName || friend.username || t("ui.player");
const MAX = 500;

async function api(query = "", body, signal) {
  const options = {credentials: "same-origin", cache: "no-store", signal};
  if (body) Object.assign(options, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  const response = await fetch("/api/member/chat" + query, options);
  if (!response.ok) throw Object.assign(new Error("chat request failed"), {status: response.status});
  return response.json();
}
const timeFormat = () => new Intl.DateTimeFormat(locale(), {hour: "2-digit", minute: "2-digit"});
const dayKey = iso => new Date(iso).toDateString();
function dayLabel(iso) {
  const date = new Date(iso), today = new Date(), yesterday = new Date(Date.now() - 86400000);
  if (date.toDateString() === today.toDateString()) return t("discover.today");
  if (date.toDateString() === yesterday.toDateString()) return t("discover.yesterday");
  return new Intl.DateTimeFormat(locale(), {month: "short", day: "numeric", ...(date.getFullYear() !== today.getFullYear() && {year: "numeric"})}).format(date);
}
function shortWhen(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(+date)) return "";
  return date.toDateString() === new Date().toDateString() ? timeFormat().format(date) : dayLabel(iso);
}

export function mountChatList(container, {onUnauthorized, onUnread, avatar}) {
  let alive = true, timer, controller;
  container.innerHTML = `<section class="chat-list-page"><a class="back-link" href="#/friends">${icon("back", 18)}${escape(t("discover.social"))}</a>
    <div class="page-heading"><h1>${escape(t("discover.chats"))}</h1></div><div class="chat-conversations" aria-live="polite"></div></section>`;
  const list = container.querySelector(".chat-conversations");
  list.innerHTML = `<div class="status-view" role="status"><span class="spinner"></span><p>${escape(t("friends.loading"))}</p></div>`;
  async function load() {
    controller?.abort(); const active = controller = new AbortController();
    try {
      const data = await api("", null, active.signal);
      if (!alive || active.signal.aborted) return;
      onUnread?.(data.unread);
      if (!data.conversations.length) {
        list.innerHTML = `<div class="empty">${icon("chat", 34)}<h2>${escape(t("chat.no_friends"))}</h2><p>${escape(t("chat.no_friends_note"))}</p><a class="primary-button" href="#/friends">${escape(t("friends.add_friend"))}</a></div>`;
        return;
      }
      list.innerHTML = '<ul class="chat-rows">' + data.conversations.map(({friend, last, unread}) => {
        const preview = last ? (last.from === friend.loginId ? "" : t("chat.you") + " ") + last.text.replace(/\s+/g, " ") : t("chat.start");
        return `<li><a class="chat-row tap-card" href="#/chat/${escape(friend.loginId)}">${avatar(friend)}<span class="chat-row-copy"><span class="chat-row-top"><strong dir="auto">${escape(name(friend))}</strong>
          <time>${last ? escape(shortWhen(last.at)) : ""}</time></span><span class="chat-row-bottom"><span class="chat-preview${unread ? " is-unread" : ""}" dir="auto">${escape(preview)}</span>
          ${unread ? `<b class="chat-unread" aria-label="${escape(t("chat.unread", {count: unread}))}">${escape(fmtNumber(unread))}</b>` : ""}</span></span></a></li>`;
      }).join("") + "</ul>";
    } catch (error) {
      if (!alive || active.signal.aborted) return;
      if (error.status === 401) return onUnauthorized();
      list.innerHTML = `<div class="empty">${icon("sync", 34)}<h2>${escape(t("ui.loadError"))}</h2><button type="button" class="primary-button" data-retry>${escape(t("ui.retry"))}</button></div>`;
    }
  }
  const click = event => { if (event.target.closest("[data-retry]")) load(); };
  const visible = () => { if (!document.hidden) load(); };
  container.addEventListener("click", click);
  document.addEventListener("visibilitychange", visible);
  timer = setInterval(visible, 15000);
  load();
  return () => { alive = false; controller?.abort(); clearInterval(timer); container.removeEventListener("click", click); document.removeEventListener("visibilitychange", visible); };
}

export function mountChat(container, {account, peer, onUnauthorized, onUnread, avatar}) {
  let alive = true, friend = {loginId: peer, username: ""}, messages = [], lastId = "", peerRead = "", sending = false, failures = 0, poller, composing = false;
  let pendingSeq = 0;
  container.innerHTML = `<section class="chat-page" aria-label="${escape(t("discover.chats"))}">
    <header class="chat-head"><a class="back-link" href="#/chat" aria-label="${escape(t("discover.chats"))}">${icon("back", 18)}</a>
      <a class="chat-head-who" href="#/friend/${escape(peer)}"><span data-chat-avatar></span><strong dir="auto" data-chat-name></strong></a></header>
    <p class="chat-status" role="status" aria-live="polite" hidden></p>
    <div class="chat-log" role="log" aria-live="polite" aria-relevant="additions"></div>
    <form class="chat-composer" autocomplete="off"><label class="visually-hidden" for="chat-input">${escape(t("chat.placeholder"))}</label>
      <textarea id="chat-input" rows="1" maxlength="${MAX}" dir="auto" placeholder="${escape(t("chat.placeholder"))}" enterkeyhint="send"></textarea>
      <button class="chat-send" type="submit" aria-label="${escape(t("chat.send"))}" disabled>${icon("send", 20)}</button></form></section>`;
  const log = container.querySelector(".chat-log"), status = container.querySelector(".chat-status");
  const form = container.querySelector(".chat-composer"), input = form.querySelector("textarea"), send = form.querySelector(".chat-send");
  const nearBottom = () => document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 140;
  const scrollDown = (smooth = true) => requestAnimationFrame(() => window.scrollTo({top: document.documentElement.scrollHeight, behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto"}));
  function setStatus(text = "", error = false) { status.hidden = !text; status.textContent = text; status.dataset.kind = error ? "error" : ""; }
  function header() {
    container.querySelector("[data-chat-name]").textContent = name(friend);
    const holder = container.querySelector("[data-chat-avatar]");
    if (friend.username || friend.displayName) holder.innerHTML = avatar(friend);
  }
  function bubble(m) {
    const mine = m.from === account.loginId;
    const state = m.pending ? "sending" : m.failed ? "failed" : "";
    return `<div class="chat-message ${mine ? "mine" : "theirs"}${state ? " is-" + state : ""}" data-id="${escape(m.id)}"><div class="chat-bubble" dir="auto">${escape(m.text)}</div>
      <div class="chat-meta">${m.failed ? `<button type="button" class="chat-retry" data-retry="${escape(m.id)}">${escape(t("chat.failed"))}</button>` :
        m.pending ? escape(t("chat.sending")) : `<time datetime="${escape(m.at)}">${escape(timeFormat().format(new Date(m.at)))}</time>`}${mine && !m.pending && !m.failed && peerRead && m.id <= peerRead ? ` · ${escape(t("chat.read"))}` : ""}</div></div>`;
  }
  function draw(animateLast = false) {
    if (!messages.length) { log.innerHTML = `<div class="chat-empty">${icon("chat", 30)}<p>${escape(t("chat.empty"))}</p></div>`; return; }
    let day = "", html = "";
    for (const m of messages) {
      const key = dayKey(m.at);
      if (key !== day) { day = key; html += `<div class="chat-day"><span>${escape(dayLabel(m.at))}</span></div>`; }
      html += bubble(m);
    }
    log.innerHTML = html;
    if (animateLast) log.lastElementChild?.classList.add("chat-new");
  }
  function merge(incoming) {
    const known = new Set(messages.map(m => m.id));
    let added = 0;
    for (const m of incoming) if (!known.has(m.id)) { messages.push(m); added++; }
    messages.sort((a, b) => (a.pending || a.failed ? 1 : 0) - (b.pending || b.failed ? 1 : 0) || a.id.localeCompare(b.id));
    const real = messages.filter(m => !m.pending && !m.failed);
    lastId = real.length ? real.at(-1).id : lastId;
    return added;
  }
  async function markRead() {
    const incoming = messages.filter(m => m.from !== account.loginId && !m.pending && !m.failed);
    if (!incoming.length || document.hidden) return;
    const upTo = incoming.at(-1).id;
    if (upTo <= markRead.done) return;
    markRead.done = upTo;
    try { await api("", {peer, read: true, upTo}); onUnread?.(undefined); } catch {}
  }
  markRead.done = "";
  async function poll(first = false) {
    try {
      const data = await api(`?peer=${encodeURIComponent(peer)}${!first && lastId ? "&after=" + encodeURIComponent(lastId) : ""}`);
      if (!alive) return;
      failures = 0; setStatus();
      if (data.friend) friend = data.friend;
      const changedRead = data.peerReadUpTo !== peerRead; peerRead = data.peerReadUpTo || "";
      const stick = first || nearBottom();
      const added = merge(data.messages);
      if (first || added || changedRead) { draw(!first && added > 0); header(); if (stick && (first || added)) scrollDown(!first); }
      else if (first) header();
      markRead();
    } catch (error) {
      if (!alive) return;
      if (error.status === 401) return onUnauthorized();
      if (error.status === 403) { setStatus(t("chat.not_friends"), true); clearInterval(poller); input.disabled = true; return; }
      if (++failures >= 2) setStatus(t("chat.offline"), true);
      if (first) log.innerHTML = `<div class="empty"><h2>${escape(t("ui.loadError"))}</h2><button type="button" class="primary-button" data-retry-load>${escape(t("ui.retry"))}</button></div>`;
    }
  }
  async function deliver(item) {
    sending = true;
    try {
      const data = await api("", {peer, text: item.text});
      if (!alive) return;
      messages = messages.filter(m => m !== item);
      merge([data.message]); setStatus(); draw(true); scrollDown();
    } catch (error) {
      if (!alive) return;
      if (error.status === 401) return onUnauthorized();
      item.pending = false; item.failed = true;
      setStatus(error.status === 429 ? t("member.rate_limited") : error.status === 403 ? t("chat.not_friends") : t("chat.send_failed"), true);
      draw(); scrollDown(false);
    } finally { sending = false; }
  }
  function submit(event) {
    event?.preventDefault();
    const text = input.value.replace(/\r\n?/g, "\n").trim();
    if (!text || [...text].length > MAX) return;
    const item = {id: "~" + (++pendingSeq), from: account.loginId, text, at: new Date().toISOString(), pending: true};
    messages.push(item); input.value = ""; resize(); update();
    draw(true); scrollDown(); deliver(item);
  }
  function update() { send.disabled = !input.value.trim(); }
  function resize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 120) + "px"; }
  const onInput = () => { update(); resize(); };
  const onKey = event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !composing && !matchMedia("(pointer: coarse)").matches) submit(event);
  };
  const onClick = event => {
    const retry = event.target.closest("[data-retry]")?.dataset.retry;
    if (retry) { const item = messages.find(m => m.id === retry); if (item) { item.failed = false; item.pending = true; draw(); deliver(item); } }
    if (event.target.closest("[data-retry-load]")) poll(true);
  };
  const onVisible = () => { if (!document.hidden) poll(); };
  form.addEventListener("submit", submit);
  input.addEventListener("input", onInput);
  input.addEventListener("keydown", onKey);
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });
  container.addEventListener("click", onClick);
  document.addEventListener("visibilitychange", onVisible);
  log.innerHTML = `<div class="status-view" role="status"><span class="spinner"></span><p>${escape(t("friends.loading"))}</p></div>`;
  header();
  poll(true);
  poller = setInterval(() => { if (!document.hidden && !sending) poll(); }, 4000);
  return () => {
    alive = false; clearInterval(poller);
    container.removeEventListener("click", onClick);
    document.removeEventListener("visibilitychange", onVisible);
  };
}
