import { t, fmtNumber } from "./i18n.js?v=gsap-1";
import { avatarImage } from "./profile-avatar.js?v=profile-1";
import { icon } from "./icons.js?v=social-1";

const label = key => t("friends." + key);
const escape = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const buckets = {friends:"friends", incoming:"incoming", outgoing:"outgoing"};
const statuses = {friends:"friends", incoming:"incoming_state", outgoing:"outgoing"};

function avatar(player, large = false) {
  const letters = (player.displayName || player.username).trim().split(/\s+/u).slice(0,2).map(word=>[...word][0]).join("").toLocaleUpperCase();
  const swatch = [...player.loginId].reduce((sum, c)=>sum+c.charCodeAt(0),0) % 5;
  return `<span aria-hidden="true" class="friends-avatar swatch-${swatch}${large ? " friends-avatar-large" : ""}">${escape(letters)}${avatarImage(player)}</span>`;
}
function actionButton(action, player, primary = false) {
  return `<button type="button" class="${primary ? "friends-primary" : "friends-secondary"}" data-action="${action}"
    data-login-id="${escape(player.loginId)}" data-request-id="${escape(player.requestId)}">${label(action)}</button>`;
}
function actions(player) {
  if (player.state === "incoming") return actionButton("accept",player,true) + actionButton("decline",player);
  if (player.state === "outgoing") return actionButton("cancel",player);
  if (player.state === "friends") return actionButton("remove",player);
  return actionButton("request",player,true);
}
function person(player, controls = "") {
  return `<li class="friends-person" data-login-id="${escape(player.loginId)}">
    <button class="friends-person-main" type="button" data-profile="${escape(player.loginId)}">
      ${avatar(player)}<span class="friends-person-name"><strong><bdi>${escape(player.displayName || player.username)}</bdi></strong><small dir="ltr">${escape(player.loginId)}</small></span>
    </button>${controls ? '<div class="friends-actions">' + controls + '</div>' : ""}</li>`;
}
async function requestFriends(query, body, signal) {
  const opts = {credentials:"same-origin", cache:"no-store", signal};
  if (body) Object.assign(opts,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  const response = await fetch("/api/member/friends" + query,opts);
  if (!response.ok) throw Object.assign(new Error("friend request failed"),{status:response.status});
  return response.json();
}

export function mountFriends(container, {account, friendGroups, chatSummary, onChanged, onUnauthorized}) {
  let view = "list", query = "", selected = null, rows = new Map();
  let groupData = {friends:[],incoming:[],outgoing:[]}, searchResults = [];
  let alive = true, busy = false, controller;
  const psApp = document.documentElement.dataset.theme === "playstation";
  const shareId = `<p class="friends-share">${label("your_id")} <code dir="ltr">${escape(account.loginId)}</code></p>`;
  const addFriend = `<button class="${psApp ? "ps-circle-action" : "friends-primary"}" type="button" data-view="search" aria-label="${label("add_friend")}" title="${label("add_friend")}">${icon(psApp ? "compose" : "search",17)}${psApp ? "" : `<span>${label("add_friend")}</span>`}</button>`;
  const requests = `<button type="button" data-view="requests" aria-pressed="false">${label("requests")} <span data-count="incoming"></span></button>`;
  const unreadBadge = '<span class="friends-chat-count" data-chat-count hidden></span>';
  const tabs = `<nav class="friends-tabs" aria-label="${label("sections")}"><a href="#/chat" class="friends-chat-tab" aria-label="${t("discover.chats")}">${psApp ? "" : icon("chat",16)}${t("discover.chats")}${unreadBadge}</a>
    <button type="button" data-view="list" aria-pressed="true">${label(psApp ? "friends" : "my_friends")} <span data-count="friends"></span></button>${psApp ? "" : requests}</nav>`;
  const tools = psApp ? `<div class="ps-social-toolbar">${tabs}<span class="ps-social-actions"><a class="ps-circle-action" href="#/help" aria-label="${t("help.title")}" title="${t("help.title")}">${icon("help",18)}</a>${addFriend}</span></div>` : tabs;
  container.innerHTML = `<section class="friends-page" aria-labelledby="friends-title">
    <header class="friends-header"><div><h1 id="friends-title">${psApp ? t("discover.social") : label("title")}</h1>
      ${psApp ? "" : shareId}</div>${psApp ? "" : `<div class="friends-header-actions"><a class="friends-secondary" href="#/help" aria-label="${t("help.title")}" title="${t("help.title")}">${icon("help",17)}</a>${addFriend}</div>`}</header>${tools}
    <p class="friends-status" role="status" aria-live="polite"></p><div class="friends-body"></div>
    ${psApp ? `<div class="ps-social-requests">${requests}</div><details class="ps-player-id"><summary>${label("your_id")}</summary><code dir="ltr">${escape(account.loginId)}</code></details>` : ""}</section>`;
  const body = container.querySelector(".friends-body"), status = container.querySelector(".friends-status");
  function message(text = "", error = false) {
    status.textContent = text;
    status.dataset.kind = error ? "error" : "";
  }
  function setControls() {
    for (const button of container.querySelectorAll("[data-action]")) button.disabled = busy;
    for (const button of container.querySelectorAll("[data-view]")) button.setAttribute("aria-pressed", String(button.dataset.view === view));
    for (const badge of container.querySelectorAll("[data-count]")) {
      const count = groupData[badge.dataset.count].length;
      badge.textContent = count ? fmtNumber(count) : "";
    }
  }
  function list(players, mode, emptyKey) {
    if (!players.length) return `<p class="friends-empty">${label(emptyKey)}</p>`;
    return '<ul class="friends-list">' + players.map(player=>{
      const control = mode === "request" ? actions(player) : mode === "search" && player.state === "none" ? actions(player) :
        mode === "search" && statuses[player.state] ? '<span class="friends-state">' + label(statuses[player.state]) + '</span>' : "";
      return person(player,control);
    }).join("") + "</ul>";
  }
  function render(keepSearchInput = false) {
    rows = new Map();
    for (const [group,state] of Object.entries(buckets)) {
      for (const player of groupData[group]) rows.set(player.loginId,{...player,state});
    }
    if (view === "search") for (const player of searchResults) rows.set(player.loginId,player);
    const player = selected && rows.get(selected);
    if (player) {
      body.innerHTML = `<button type="button" class="friends-back" data-back>${icon("back",16)}${label("back")}</button>
        <section class="friends-profile">${avatar(player,true)}<h2><bdi>${escape(player.displayName || player.username)}</bdi></h2>
        <code dir="ltr">${escape(player.loginId)}</code>${statuses[player.state] ? '<p class="friends-state">'+label(statuses[player.state])+'</p>' : ""}
        <div class="friends-actions">${actions(player)}</div></section>`;
    } else if (view === "search") {
      const resultList = query ? list(searchResults.map(p=>rows.get(p.loginId)),"search","no_results") : "";
      if (keepSearchInput && body.querySelector(".friends-search")) {
        body.querySelector(".friends-results").innerHTML = resultList;
        setControls();
        return;
      }
      body.innerHTML = `<form class="friends-search" role="search">
        <label for="friends-query">${label("search_label")}</label><div><input id="friends-query" name="q" dir="auto" type="search"
        maxlength="64" autocomplete="off" placeholder="${label("search_placeholder")}" value="${escape(query)}" required>
        <button class="friends-secondary" type="submit">${label("search")}</button></div></form>
        <div class="friends-results">${resultList}</div>`;
    } else if (view === "requests") {
      body.innerHTML = [["incoming","incoming","no_incoming"],["outgoing","sent","no_sent"]].map(([group,title,empty])=>
        '<section class="friends-section"><h2>'+label(title)+'</h2>'+list(groupData[group].map(p=>rows.get(p.loginId)),"request",empty)+'</section>').join("");
    } else {
      body.innerHTML = list(groupData.friends.map(p=>rows.get(p.loginId)),"list","no_friends");
    }
    setControls();
  }
  async function loadUnread(signal, fresh) {
    try {
      const data = await chatSummary(fresh);
      if (!alive || signal.aborted) return;
      const total = Number(data.unread) || 0;
      for (const badge of container.querySelectorAll("[data-chat-count]")) {
        badge.textContent = total ? fmtNumber(total) : ""; badge.hidden = !total;
      }
      for (const row of container.querySelectorAll(".friends-person")) {
        const info = data.conversations?.find(c => c.friend.loginId === row.dataset.loginId);
        row.querySelector(".friends-unread")?.remove();
        if (info?.unread) row.querySelector(".friends-person-main")?.insertAdjacentHTML("beforeend", `<span class="friends-unread">${fmtNumber(info.unread)}</span>`);
      }
    } catch {}
  }
  async function refresh(notice = "", fresh = false) {
    controller?.abort();
    const active = new AbortController(); controller = active;
    message(label("loading"));
    try {
      const lookup = view === "search" && query ? requestFriends("?q="+encodeURIComponent(query),null,active.signal) : null;
      const [groups, matches] = await Promise.all([friendGroups(fresh),lookup]);
      if (!alive || active.signal.aborted) return;
      groupData = groups; searchResults = matches?.players || [];
      render(true); message(notice);
      loadUnread(active.signal, fresh);
    } catch (e) {
      if (!alive || active.signal.aborted) return;
      if (e.status === 401) return onUnauthorized();
      message(label("load_failed"),true);
      body.innerHTML = `<button type="button" class="friends-secondary" data-retry>${label("retry")}</button>`;
    }
  }
  async function mutate(button) {
    const {action,loginId,requestId} = button.dataset;
    if (busy || (action === "remove" && !window.confirm(label("remove_confirm")))) return;
    busy = true; setControls();
    try {
      await requestFriends("",{action,loginId,requestId});
      onChanged();
      if (!alive) return;
      if (view !== "search") selected = null;
      await refresh(label("updated"), true);
    } catch (e) {
      if (!alive) return;
      if (e.status === 401) return onUnauthorized();
      await refresh("", true);
      if (alive) message(e.status === 429 ? t("member.rate_limited") : label("action_failed"),true);
    } finally { busy = false; if (alive) setControls(); }
  }
  function click(event) {
    const button=event.target.closest("button");
    if (!button || !container.contains(button)) return;
    if (button.dataset.view) {
      view = button.dataset.view; selected = null; controller?.abort(); message(); render();
      if (view === "search") body.querySelector("#friends-query")?.focus();
      if (view !== "search" || query) refresh();
    } else if (button.dataset.profile) {
      // Accepted friends open the full read-only profile; people who are not friends yet keep the small card.
      if (rows.get(button.dataset.profile)?.state === "friends") { location.hash = "#/friend/" + button.dataset.profile; return; }
      selected=button.dataset.profile; render(); body.querySelector("[data-back]")?.focus();
    } else if (button.hasAttribute("data-back")) {
      const previous = selected; selected = null; render();
      Array.from(body.querySelectorAll("[data-profile]")).find(el=>el.dataset.profile===previous)?.focus();
    } else if (button.dataset.action) mutate(button);
    else if (button.hasAttribute("data-retry")) refresh("", true);
  }
  function submit(event) {
    if (!event.target.matches(".friends-search")) return;
    event.preventDefault(); query = event.target.elements.q.value.trim(); selected = null;
    if (query) refresh();
  }
  function onVisible() {
    if (!document.hidden && !busy && view !== "search") refresh("", true);
  }
  container.addEventListener("click",click);
  container.addEventListener("submit",submit);
  document.addEventListener("visibilitychange",onVisible);
  refresh();
  return () => {
    alive=false; controller?.abort();
    container.removeEventListener("click",click);
    container.removeEventListener("submit",submit);
    document.removeEventListener("visibilitychange",onVisible);
  };
}
