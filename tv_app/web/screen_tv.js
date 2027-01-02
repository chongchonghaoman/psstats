function node(tag, className, text) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  if (text != null) item.textContent = text;
  return item;
}

function button(key, text, action, className) {
  const item = node("button", className, text);
  item.type = "button";
  item.dataset.nav = key;
  item.addEventListener("click", action);
  return item;
}

function graphic(markup) {
  const element = node("span", "glyph");
  element.innerHTML = markup;
  element.setAttribute("aria-hidden", "true");
  return element;
}

function raster(bytes) {
  return typeof bytes === "string" && bytes.length < 4 * 1024 * 1024 &&
    (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(bytes) ||
     /^\/api\/cover\/[A-Z0-9_]+$/.test(bytes));
}

const grades = ["platinum", "gold", "silver", "bronze"];

function startDisplay(root, makeLibrary, qrcode, bundle) {
  const { images, packs, languages, version } = bundle;
  let lang = "en";
  try {
    const saved = localStorage.getItem("ps5stats.language");
    if (saved && Object.prototype.hasOwnProperty.call(languages, saved)) {
      lang = saved;
    } else if (typeof navigator !== "undefined" && navigator.language && navigator.language.toLowerCase().startsWith("zh")) {
      lang = "zh-CN";
    }
  } catch (e) {}

  let library = makeLibrary(), art = new Map(), player = "", selected = null;
  let tab = "games", screen = "browse", previousScreen = "browse", filter = "all";
  let pairing = null, pairingTimer, badData = false, demo = false;
  let syncInfo = { state: "unpaired", linked: false, lastSyncAt: 0, lastSyncGames: 0, lastError: "", busy: false };
  let sysInfo = { ip: "", port: 7788, pid: 0, fw: "" };
  let revealed = new Set(), hero, shelf;
  let pollTimer = null;
  let owner = 0, scan = "", stateRequest = 0, checkingPlayer = false;
  let activity = "", estimatedGames = 0, unknownTimes = 0;
  let reviewSeconds = 0, reviewTicket = "", confirmChoice = null;
  let updateInfo = { mode: "off", state: "disabled", build: 0, latestBuild: 0, latestVersion: "", local: false };
  let updateRequest = 0, updateBusy = false, updateAutoConfirm = false;

  const t = (key, args = {}) => (packs[lang][key] || packs.en[key] || key)
    .replace(/\{(\w+)\}/g, (_, name) => String(args[name]));
  const number = val => {
    try { return new Intl.NumberFormat(lang).format(val); }
    catch (e) { return String(val); }
  };
  const rtl = () => lang === "ar" || lang === "fa";
  const isZh = () => lang === "zh-CN";
  function formatSyncError(raw) {
    if (!raw) return "";
    const msg = String(raw);
    if (msg.indexOf("dns_") === 0) {
      return isZh()
        ? "提示：域名解析失败（" + msg + "）。客户端已内置防ban DNS（127.0.0.1 / 127.0.0.2）绕过；若仍失败，请检查路由器网络能否连接外网。"
        : "DNS resolution failed (" + msg + "). Anti-ban DNS (127.0.0.1 / 127.0.0.2) bypass is built in; check your router's internet access.";
    }
    if (msg.indexOf("tls_53") === 0 || msg.indexOf("tls_54") === 0) {
      return isZh()
        ? "提示：安全证书校验失败（" + msg + "）。请检查 PS5 系统「日期与时间」是否正确，或网络是否被代理拦截。"
        : "TLS certificate error (" + msg + "). Check your PS5 Date & Time settings or network proxy.";
    }
    if (msg.indexOf("connect:") === 0 || msg.indexOf("socket:") === 0 || msg === "send_error") {
      return isZh()
        ? "提示：无法连接到 ps.metrolabs.mobi（" + msg + "）。请确认 PS5 已接入可联网的 Wi-Fi 或网线。"
        : "Unable to reach ps.metrolabs.mobi (" + msg + "). Please verify your PS5 has internet access.";
    }
    if (msg === "invalid_capture_time") {
      return isZh()
        ? "提示：采集时间戳异常（invalid_capture_time），通常是 PS5 系统日期与时间未校准，点「重新扫描本机数据」或更新到最新官网客户端即可自动对齐。"
        : "Capture timestamp rejected (invalid_capture_time) due to uncalibrated PS5 system clock. Rescan or update psstats-connect.elf to sync automatically.";
    }
    if (msg === "older_profile") {
      return isZh()
        ? "提示：服务端已有更新版本的同步记录（older_profile），请点「重新扫描本机数据」后再试。"
        : "Server already has a newer snapshot (older_profile). Tap Refresh and sync again.";
    }
    return (isZh() ? "提示：" : "") + msg;
  }
  const currentGames = () => tab === "trophies" ? library.trophyGames : library.games;
  const current = () => library.byId.get(selected);
  const hasAwards = g => !!g.trophies && g.trophies.supported !== false && g.trophies.total > 0;
  const fraction = g => number(g.trophies.earned) + " / " + number(g.trophies.total);
  const shortDate = raw => {
    if (!raw) return "";
    const date = new Date(raw);
    return Number.isNaN(+date) ? "" : date.toLocaleDateString(lang, { year: "numeric", month: "short", day: "numeric" });
  };
  function duration(game) {
    const value = game.playtimeSec;
    if (value == null) return "—";
    const prefix = game.playtimeEstimated ? (isZh() ? "约 " : "≈ ") : "";
    const minutes = Math.floor(Math.max(0, value || 0) / 60);
    if (!minutes && value > 0) return prefix + t("ui.underMinute");
    const unit = (n, type) => {
      try { return new Intl.NumberFormat(lang, { style: "unit", unit: type, unitDisplay: "short" }).format(n); }
      catch (e) { return number(n) + (type === "hour" ? " h" : " min"); }
    };
    const hrs = Math.floor(minutes / 60);
    return prefix + [hrs ? unit(hrs, "hour") : "", minutes % 60 || !hrs ? unit(minutes % 60, "minute") : ""].filter(Boolean).join(" ");
  }
  function artwork(g, cls) {
    const wrapper = node("div", cls);
    const fallback = () => {
      wrapper.textContent = "";
      wrapper.classList.add("cover-fallback");
      wrapper.append(node("span", "initials", Array.from(g.name.trim()).slice(0, 2).join("")));
    };
    const src = art.get(g.titleId);
    if (src) {
      const image = node("img");
      image.addEventListener("error", fallback, { once: true });
      image.alt = "";
      image.src = src;
      image.draggable = false;
      wrapper.append(image);
    } else fallback();
    return wrapper;
  }
  function focus(key) {
    const controls = [...root.querySelectorAll("[data-nav]")];
    const target = controls.find(el => el.dataset.nav === key) || controls[0];
    if (!target) return;
    target.focus({ preventScroll: true });
    const box = target.getBoundingClientRect();
    if (shelf && shelf === target.parentElement) {
      const row = shelf.getBoundingClientRect();
      if (box.left < row.left + 8) shelf.scrollLeft += box.left - row.left - 8;
      else if (box.right > row.right - 8) shelf.scrollLeft += box.right - row.right + 8;
    }
    if (box.top < 8) window.scrollBy(0, box.top - 8);
    else if (box.bottom > window.innerHeight - 8) window.scrollBy(0, box.bottom - window.innerHeight + 8);
  }
  function metric(label, value) {
    const set = node("div", "metric");
    set.append(node("dt", "", label), node("dd", "", value));
    return set;
  }
  function goDetails(g) {
    selected = g.titleId; screen = "detail"; filter = "all"; revealed.clear();
    render("detail-back");
  }
  function switchTab(next) {
    const changes = tab !== next;
    tab = next; screen = "browse";
    if (changes) selected = null;
    render("tab-" + next);
  }
  function back() {
    if (screen === "review") {
      if (confirmChoice !== null) { confirmChoice = null; render("review-add"); }
      else { screen = "account"; render("review-open"); }
      return;
    }
    if (screen === "languages") { screen = previousScreen; render("language"); }
    else if (screen === "pair" || screen === "account") { screen = "browse"; render("pair"); }
    else if (screen === "detail") { screen = "browse"; render("game-" + selected); }
    else if (tab === "trophies") switchTab("games");
  }

  function apiPost(url, onDone, review) {
    const xhr = new XMLHttpRequest();
    const requestedBy = owner;
    xhr.open("POST", url, true);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.setRequestHeader("X-PSStats-Owner", String(requestedBy));
    if (review) {
      xhr.setRequestHeader("X-PSStats-Review", review.ticket);
      xhr.setRequestHeader("X-PSStats-Seconds", String(review.seconds));
    }
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status === 409 || requestedBy !== owner) {
        syncInfo.busy = false;
        fetchState();
        return;
      }
      let parsed = null;
      try { parsed = JSON.parse(xhr.responseText); } catch (e) {}
      onDone(xhr.status, parsed);
    };
    xhr.send("{}");
  }

  function fetchState(onDone) {
    const request = ++stateRequest;
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/api/state", true);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || request !== stateRequest) return;
      if (xhr.status === 200) {
        try {
          const data = JSON.parse(xhr.responseText);
          applyState(data);
        } catch (e) {}
      }
      if (onDone) onDone();
      else render();
    };
    xhr.send();
  }

  // Update status is deliberately independent from pairing/state polling. A LAN failure
  // must never delay or reset the pairing countdown.
  function fetchUpdate() {
    if (updateBusy || updateAutoConfirm) return;
    const old = JSON.stringify(updateInfo);
    const request = ++updateRequest;
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/api/update", true);
    xhr.timeout = 6000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || request !== updateRequest) return;
      if (xhr.status === 200) {
        try {
          const data = JSON.parse(xhr.responseText);
          if (data && typeof data === "object") {
            updateInfo = {
              mode: ["off", "notify", "auto"].includes(data.mode) ? data.mode : "off",
              state: typeof data.state === "string" ? data.state : "disabled",
              build: Number(data.build) || 0,
              latestBuild: Number(data.latestBuild) || 0,
              latestVersion: typeof data.latestVersion === "string" ? data.latestVersion : "",
              local: data.local === true
            };
          }
        } catch (e) {}
      }
      if (old !== JSON.stringify(updateInfo) && screen === "account" && !document.hidden && !updateAutoConfirm) {
        render(document.activeElement && document.activeElement.dataset.nav);
      }
    };
    xhr.send();
  }

  function setUpdateMode(mode, confirmed) {
    if (!updateInfo.local || updateBusy) return;
    if (mode === "auto" && !confirmed) {
      updateAutoConfirm = true;
      if (screen === "account") render("update-auto-cancel");
      return;
    }
    ++updateRequest;
    updateBusy = true;
    updateAutoConfirm = false;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/update", true);
    xhr.timeout = 6000;
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      updateBusy = false;
      if (xhr.status !== 200) updateInfo.state = "storage";
      if (xhr.status === 200) {
        try {
          const data = JSON.parse(xhr.responseText);
          if (data && typeof data === "object") {
            updateInfo.mode = ["off", "notify", "auto"].includes(data.mode) ? data.mode : updateInfo.mode;
            updateInfo.state = typeof data.state === "string" ? data.state : updateInfo.state;
            updateInfo.build = Number(data.build) || updateInfo.build;
            updateInfo.latestBuild = Number(data.latestBuild) || 0;
            updateInfo.latestVersion = typeof data.latestVersion === "string" ? data.latestVersion : "";
            updateInfo.local = data.local === true;
          }
        } catch (e) {}
      }
      if (screen === "account") render("update-" + mode);
    };
    xhr.send(JSON.stringify({ mode: mode }));
  }

  function updateStateLabel() {
    const labels = isZh()
      ? { disabled: "已关闭", waiting: "等待检查", checking: "正在检查", current: "已是最新", available: "有新版本", downloading: "正在下载", ready: "下次启动生效", offline: "更新源暂不可用", invalid: "更新信息无效", unsupported: "无法核实内置安装，请检查 ELF 和配套清单", storage: "写入失败", incompatible: "不兼容", paused: "已暂停" }
      : { disabled: "Off", waiting: "Waiting", checking: "Checking", current: "Up to date", available: "Update available", downloading: "Downloading", ready: "Ready for next launch", offline: "Update source unavailable", invalid: "Invalid update", unsupported: "Unsupported", storage: "Could not save", incompatible: "Incompatible", paused: "Paused" };
    return labels[updateInfo.state] || updateInfo.state;
  }

  // Poll just the generation, not the entire library. Also check on TV resume.
  function checkPlayer() {
    if (checkingPlayer || demo || document.hidden || syncInfo.busy) return;
    checkingPlayer = true;
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/health", true);
    xhr.timeout = 6000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      checkingPlayer = false;
      if (xhr.status !== 200 || demo || syncInfo.busy) return;
      try {
        const health = JSON.parse(xhr.responseText);
        if (health.owner !== owner || health.scan !== scan || health.linked !== syncInfo.linked ||
            (health.activity || "") !== activity || (health.activity_games || 0) !== estimatedGames ||
            health.last_sync !== syncInfo.lastSyncAt || (syncInfo.review && syncInfo.review.sending)) fetchState();
      } catch (e) {}
    };
    xhr.send();
  }

  function startPairFlow() {
    syncInfo.busy = true;
    syncInfo.lastError = "";
    render("pair");
    apiPost("/api/pair/start", (status, data) => {
      syncInfo.busy = false;
      if (status === 200 && data && data.ok && data.code) {
        pairing = { code: data.code, expiresAt: Date.now() + Number(data.expiresIn || 600) * 1000 };
        screen = "pair";
        render("pair-back");
        ensurePairingPoll();
      } else {
        syncInfo.lastError = (data && data.error) || ("HTTP " + status);
        screen = "account";
        render("account-pair");
      }
    });
  }

  function triggerRescan() {
    syncInfo.busy = true;
    render("rescan");
    apiPost("/api/rescan", () => {
      syncInfo.busy = false;
      fetchState(() => render(screen === "account" ? "account-rescan" : undefined));
    });
  }

  function triggerSyncNow() {
    if (syncInfo.busy) return;
    syncInfo.busy = true;
    render("account-sync");
    apiPost("/api/sync", () => {
      syncInfo.busy = false;
      fetchState(() => render("account-sync"));
    });
  }

  function triggerUnlink() {
    syncInfo.busy = true;
    render("account-unlink");
    apiPost("/api/pair/unlink", () => {
      syncInfo.busy = false;
      pairing = null;
      fetchState(() => render("account-pair"));
    });
  }

  function ensurePairingPoll() {
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (!pairing || pairing.expiresAt <= Date.now()) {
        clearInterval(pollTimer);
        pollTimer = null;
        return;
      }
      fetchState();
    }, 2500);
  }

  function applyState(data) {
    if (!data) return;
    if (owner && data.owner !== owner) {
      reviewTicket = ""; confirmChoice = null;
      selected = null;
      pairing = null;
      revealed.clear();
      filter = "all";
      tab = "games";
      screen = screen === "pair" || screen === "account" ? "account" : "browse";
      syncInfo.busy = false;
    }
    owner = data.owner;
    scan = data.scan || "";
    activity = data.activity || "";
    estimatedGames = Number(data.activityGames || 0);
    unknownTimes = Number(data.unknownTimes || 0);
    const prevScreen = screen;
    const prevSelected = selected;
    const prevTab = tab;

    if (data.profile) {
      try {
        library = makeLibrary(data.profile.games || []);
        player = typeof data.profile.profileName === "string" ? data.profile.profileName.slice(0, 120) : "";
        art = new Map();
        const pics = data.artwork || {};
        for (const g of library.byId.values()) {
          if (raster(pics[g.titleId])) art.set(g.titleId, pics[g.titleId]);
        }
        badData = false;
      } catch (e) {
        library = makeLibrary(); art.clear(); player = "";
        badData = true;
      }
    } else {
      library = makeLibrary(); art.clear(); player = ""; selected = null;
      badData = false;
    }
    if (data.sync) {
      syncInfo = {
        state: data.sync.state || "unpaired",
        linked: Boolean(data.sync.linked),
        lastSyncAt: Number(data.sync.lastSyncAt || 0),
        lastSyncGames: Number(data.sync.lastSyncGames || 0),
        review: data.sync.linked && data.sync.review || null,
        lastError: data.sync.lastError || "",
        busy: syncInfo.busy
      };
      const ticket = syncInfo.review && syncInfo.review.ticket || "";
      if (ticket !== reviewTicket) {
        reviewTicket = ticket;
        reviewSeconds = syncInfo.review ? syncInfo.review.seconds : 0;
        confirmChoice = null;
      }
      if (!ticket && screen === "review") screen = "account";
      if (data.sync.code && data.sync.expiresIn > 0) {
        pairing = { code: data.sync.code, expiresAt: Date.now() + Number(data.sync.expiresIn) * 1000 };
        ensurePairingPoll();
      } else {
        pairing = null;
        if (prevScreen === "pair") {
          screen = "account";
        }
      }
    }
    if (data.system) {
      sysInfo = data.system;
    }
    tab = prevTab;
    if (prevSelected && library.byId.has(prevSelected)) selected = prevSelected;
    if (prevScreen !== "pair" && prevScreen !== "languages") {
      render();
    } else if (!pairing && prevScreen === "pair") {
      screen = "account";
      render("account-back");
    }
  }

  function heading() {
    const head = node("header", "mast"), brand = node("div", "brand");
    const logo = node("img"); logo.alt = ""; logo.src = images.logo;
    brand.append(logo, node("strong", "", "PSStats"));
    if (version) brand.append(node("span", "ver-badge", "v" + version));
    const nav = node("nav", "tabs"); nav.setAttribute("aria-label", t("games.primaryNav"));
    for (const key of ["games", "trophies"]) {
      const control = button("tab-" + key, t("ui." + key), () => switchTab(key), "tab");
      if (key === tab && !["pair", "languages", "account"].includes(screen)) control.setAttribute("aria-current", "page");
      nav.append(control);
    }
    const account = node("div", "tools");
    if (player && !demo) {
      const id = node("bdi", "player", player); account.append(id);
    }
    const pairLabel = syncInfo.review ? (isZh() ? "核对旧时长" : "Review playtime") : syncInfo.linked
      ? (isZh() ? "已连接 · 同步" : t("member.connected"))
      : (pairing && pairing.expiresAt > Date.now()
          ? (isZh() ? "继续扫码配对" : t("member.pair_title"))
          : (isZh() ? "扫码配对 / 登录" : t("member.pair_title")));
    const pairCls = "sync-pill" + (syncInfo.linked ? " linked" : "") + (syncInfo.busy ? " busy" : "");
    account.append(button("pair", pairLabel, () => {
      if (pairing && pairing.expiresAt > Date.now()) {
        screen = "pair";
        render("pair-back");
      } else {
        screen = "account";
        render(syncInfo.review ? "review-open" : syncInfo.linked ? "account-sync" : "account-pair");
      }
    }, pairCls));
    account.append(button("rescan", isZh() ? "刷新数据" : t("ui.refresh"), triggerRescan, "utility"));
    const language = button("language", languages[lang], () => {
      if (screen === "languages") return back();
      previousScreen = screen; screen = "languages"; render("lang-" + lang);
    }, "utility language");
    language.setAttribute("aria-label", t("ui.language") + " · " + languages[lang]);
    account.append(language);
    head.append(brand, nav, account); root.append(head);
  }
  function progress(g) {
    const p = node("progress"); p.max = g.trophies.total; p.value = g.trophies.earned;
    p.setAttribute("aria-label", t("games.trophyProgress")); return p;
  }
  function updateHero(g) {
    if (!g) return;
    selected = g.titleId;
    hero.textContent = "";
    hero.classList.toggle("no-cover", !art.has(g.titleId));
    const picture = artwork(g, "hero-art");
    const copy = node("div", "hero-copy");
    const context = node("div", "context");
    context.append(node("b", "platform", g.platform.toUpperCase()),
      node("span", "", t(tab === "games" ? "games.recentlyPlayed" : "games.gameTrophiesTitle")));
    const name = node("h1", "", g.name); name.dir = "auto";
    const metrics = node("dl", "metrics");
    if (!g.trophyOnly) metrics.append(metric(t("ui.playtime"), duration(g)));
    if (hasAwards(g)) metrics.append(metric(t("ui.trophies"), fraction(g)));
    const action = button("details", t("games.gameDetails"), () => goDetails(g), "primary");
    action.append(graphic(images.glyphs.right));
    copy.append(context, name, metrics, action); hero.append(picture, copy);
    for (const card of shelf.querySelectorAll(".game-card")) {
      card.setAttribute("aria-pressed", String(card.dataset.title === selected));
    }
  }
  function scanMessage() {
    switch (scan) {
      case "no_user": return isZh() ? "暂时无法确认玩家，请选好 PS5 用户后刷新" : "Select your PS5 user, then refresh.";
      case "no_user_table": return isZh() ? "找不到当前玩家的游戏库，请启动一款游戏后刷新" : "No library for this player. Start a game and refresh.";
      case "database_unavailable":
      case "read_error": return isZh() ? "暂时无法读取本机游戏库，请稍后刷新" : "Could not read the local library. Refresh to retry.";
      case "empty": return isZh() ? "当前玩家还没有可同步的游戏" : "No games to sync for this player.";
      default: return "";
    }
  }

  function browse(main) {
    const games = currentGames();
    if (!games.length) {
      main.append(node("h1", "blank", scanMessage() || t(badData ? "ui.loadError" : tab === "games" ? "games.emptyLibrary" : "ui.noTrophies")));
      return;
    }
    const selection = games.find(g => g.titleId === selected) || games[0];
    hero = node("section", "hero");
    const panel = node("section", "collection");
    const title = node("div", "section-title");
    title.append(node("h2", "", t(tab === "games" ? "games.allGames" : "ui.myTrophies")), node("span", "count", number(games.length)));
    shelf = node("div", "shelf");
    for (const g of games) {
      const card = button("game-" + g.titleId, "", () => goDetails(g), "game-card");
      card.dataset.title = g.titleId;
      const meta = node("div", "card-copy"), gtitle = node("strong", "", g.name);
      gtitle.dir = "auto";
      meta.append(node("span", "card-platform", g.platform.toUpperCase()), gtitle,
        node("span", "card-time", tab === "games" ? duration(g) : fraction(g)));
      card.append(artwork(g, "thumb"), meta);
      card.addEventListener("focus", () => { if (selected !== g.titleId) updateHero(g); });
      shelf.append(card);
    }
    panel.append(title, shelf); main.append(hero, panel); updateHero(selection);
  }
  function gradeCounts(g) {
    const row = node("div", "medals");
    for (const grade of grades) {
      const count = g.trophies.counts && g.trophies.counts[grade];
      if (!Number.isInteger(count)) continue;
      const box = node("span", "medal");
      box.setAttribute("aria-label", t("ui." + grade) + " " + number(count));
      box.append(graphic(images.cups[grade]), node("span", "", number(count)));
      row.append(box);
    }
    return row;
  }
  function awardRow(award) {
    const hidden = award.hidden && !award.earned && !revealed.has(award.id);
    const row = node("li", "award" + (award.earned ? " earned" : ""));
    const grade = grades.includes(award.grade) ? award.grade : null;
    row.tabIndex = 0; row.dataset.nav = "award-" + award.id;
    if (grade) row.append(graphic(images.cups[grade]));
    const info = node("div", "award-copy");
    const title = node("strong", "", hidden ? t("ui.hiddenTrophy") : (award.name || t("games.namePending")));
    title.dir = "auto"; info.append(title);
    if (!hidden && award.detail) { const detail = node("p", "", award.detail); detail.dir = "auto"; info.append(detail); }
    const when = award.earned && shortDate(award.earnedAt);
    info.append(node("small", "", [
      t(grade ? "ui." + grade : "ui.unknownGrade"),
      when ? t("games.earnedAt", { date: when }) : t(award.earned ? "ui.earned" : "ui.unearned")
    ].join(" · ")));
    row.append(info);
    if (hidden && (award.name || award.detail)) {
      const reveal = button("reveal-" + award.id, t("ui.show"), () => {
        revealed.add(award.id); render("award-" + award.id);
      }, "utility");
      row.append(reveal);
    }
    return row;
  }
  function details(main) {
    const g = current(); if (!g) return;
    const previous = button("detail-back", t("ui." + tab), back, "back"); previous.prepend(graphic(images.glyphs.back));
    const intro = node("section", "game-intro"), text = node("div", "detail-title");
    const name = node("h1", "", g.name); name.dir = "auto";
    text.append(node("span", "platform", g.platform.toUpperCase()), name);
    const fields = [!g.trophyOnly && duration(g), shortDate(g.lastPlayed) && t("games.lastPlayed") + " · " + shortDate(g.lastPlayed)];
    text.append(node("p", "quiet", fields.filter(Boolean).join("   /   ")));
    intro.append(artwork(g, "detail-cover"), text); main.append(previous, intro);
    if (!hasAwards(g)) {
      main.append(node("h2", "", t("ui.trophies")), node("p", "quiet", t("games.noTrophyData")));
      return;
    }
    const score = node("section", "trophy-bar");
    const total = node("div", "total"), title = node("h2", "", t("ui.trophies"));
    total.append(title, node("strong", "", fraction(g)), progress(g));
    score.append(total, gradeCounts(g)); main.append(score);
    const choices = node("div", "choices"); choices.setAttribute("role", "group"); choices.setAttribute("aria-label", t("games.trophyFilter"));
    for (const key of ["all", "earned", "unearned"]) {
      const opt = button("filter-" + key, t("ui." + key), () => { filter = key; render("filter-" + key); }, "filter");
      opt.setAttribute("aria-pressed", String(key === filter)); choices.append(opt);
    }
    main.append(choices);
    const list = node("ul", "awards");
    let unnamed = 0;
    for (const award of g.trophies.list || []) {
      if ((filter === "earned" && !award.earned) || (filter === "unearned" && award.earned)) continue;
      if (!award.earned && !award.hidden && !award.name) { unnamed++; continue; }
      list.append(awardRow(award));
    }
    if (unnamed) list.append(node("li", "pending", t("games.unnamedTrophies", { count: number(unnamed) })));
    if (!list.children.length) list.append(node("li", "pending", t("games.noTrophiesFilter")));
    main.append(list);
  }
  function chooseLanguage(main) {
    const previous = button("lang-back", t("ui.close"), back, "back"); previous.prepend(graphic(images.glyphs.back));
    main.append(previous, node("h1", "", t("ui.language")));
    const grid = node("div", "language-grid");
    for (const [code, label] of Object.entries(languages)) {
      const entry = button("lang-" + code, label, () => {
        lang = code;
        try { localStorage.setItem("ps5stats.language", code); } catch (e) {}
        screen = previousScreen; render("language");
      }, "filter");
      entry.lang = code; entry.dir = "auto"; entry.setAttribute("aria-pressed", String(code === lang)); grid.append(entry);
    }
    main.append(grid);
  }
  function pairView(main) {
    const prev = button("pair-back", t("ui.close"), back, "back");
    prev.prepend(graphic(images.glyphs.back)); main.append(prev);
    if (!pairing || pairing.expiresAt <= Date.now()) {
      main.append(node("h1", "", t("tv.expired")));
      main.append(button("pair-retry", isZh() ? "重新生成配对码" : t("member.pair_title"), startPairFlow, "primary"));
      return;
    }
    const section = node("section", "pair-view"), copy = node("div");
    copy.append(
      node("h1", "", t("member.pair_title")),
      node("p", "", t("tv.scan")),
      node("small", "quiet", t("tv.code"))
    );
    const code = node("strong", "pair-code", pairing.code.slice(0, 4) + " " + pairing.code.slice(4)); code.dir = "ltr";
    copy.append(code, node("p", "quiet", "ps.metrolabs.mobi/#/connect"),
      node("p", "pair-sub", isZh() ? "请在手机或电脑上登录 / 注册 PSStats 账号，扫码或输入上方 8 位码即可同步。" : t("member.pending_intro")));
    const qr = qrcode(0, "M"); qr.addData("https://ps.metrolabs.mobi/#/connect/" + pairing.code); qr.make();
    const panel = node("div", "qr"), timeEl = node("p", "quiet");
    panel.append(graphic(qr.createSvgTag(6, 24)), timeEl);
    section.append(copy, panel); main.append(section);
    const tick = () => {
      const left = Math.ceil((pairing.expiresAt - Date.now()) / 1000);
      if (left <= 0) { pairing = null; render("pair-back"); return; }
      timeEl.textContent = t("tv.remaining") + " · " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
    };
    tick(); pairingTimer = setInterval(tick, 1000);
  }
  function accountView(main) {
    const prev = button("account-back", t("ui.close"), back, "back");
    prev.prepend(graphic(images.glyphs.back)); main.append(prev);
    const box = node("section", "sync-panel");
    box.append(node("h1", "", isZh() ? "PSStats 账号与云端同步" : t("member.pair_title")));
    const untimed = scan === "missing_playtime" || estimatedGames > 0;
    const activityNote = estimatedGames
      ? (isZh() ? number(estimatedGames) + " 款游戏按前台计时或活动日志估算，可能不完整。" : "Playtime estimated from foreground time or sessions for " + number(estimatedGames) + " games. ")
      : activity === "no_user_fields"
        ? (isZh() ? "活动日志无法区分玩家，已跳过。" : "Skipped activity without player identifiers. ")
        : "";
    const missingNote = unknownTimes
      ? (isZh() ? number(unknownTimes) + " 款时长未知，保留云端已有时长。" : "Saved hours are kept for " + number(unknownTimes) + " games with unknown times. ")
      : "";
    const warning = activityNote + missingNote + (syncInfo.linked
      ? (isZh() ? "游戏结束后自动同步到手机，保留已有记录。" : "Auto-sync keeps your saved progress when you close a game.")
      : (isZh() ? "绑定后自动同步到手机。" : "Pair to sync automatically."));
    box.append(node("p", "", scanMessage() || (untimed ? warning : syncInfo.linked
      ? (isZh() ? "当前 PS5 已绑定到你的 ps.metrolabs.mobi 账号，游戏时长与奖杯进度可直接同步到手机与网页端。" : t("tv.synced"))
      : (isZh() ? "可直接在电视上查看本机游戏与奖杯。想同步到手机，请用手机扫描下方生成的配对码。" : t("member.pair_intro")))));

    const grid = node("dl", "sync-grid");
    const addCard = (k, v) => {
      const c = node("div", "sync-card");
      c.append(node("dt", "", k), node("dd", "", v));
      grid.append(c);
    };
    addCard(isZh() ? "当前玩家" : t("ui.player"), player || "PS5");
    addCard(isZh() ? "同步状态" : t("ui.lastSync"), syncInfo.linked
      ? (syncInfo.lastSyncAt ? new Date(syncInfo.lastSyncAt * 1000).toLocaleString(lang) : t("member.connected"))
      : (isZh() ? "未绑定" : t("member.not_connected")));
    addCard(isZh() ? "本地采集游戏" : t("games.gameCount"), number(library.games.length));
    addCard(isZh() ? "本机地址 / 版本" : "PS5", "http://" + (sysInfo.ip || "127.0.0.1") + ":" + (sysInfo.port || 7788) + (version ? " · v" + version : ""));
    box.append(grid);

    const update = node("section", "update-panel");
    update.append(node("h2", "", isZh() ? "更新设置" : "Update settings"));
    const updateLine = updateInfo.latestBuild > updateInfo.build
      ? (isZh() ? "发现 v" + (updateInfo.latestVersion || "新版本") + "（构建 " + updateInfo.latestBuild + "）" : "v" + (updateInfo.latestVersion || "new version") + " (build " + updateInfo.latestBuild + ") available")
      : (isZh() ? "当前版本 · 构建 " + (updateInfo.build || "—") : "Current version · build " + (updateInfo.build || "—"));
    update.append(node("p", "update-status", updateLine + " · " + updateStateLabel()));
    const updateHint = updateInfo.local
      ? (isZh() ? "仅更新内置硬盘上的 PSStats 插件。游戏中暂停下载，下次启动生效。" : "Internal storage only. Downloads pause during gameplay. Changes take effect on next launch.")
      : (isZh() ? "请在 PS5 上打开 PSStats 修改设置。局域网页面仅供查看。" : "Change settings on the PS5. LAN access is read-only.");
    update.append(node("small", "quiet", updateHint));
    const updateActions = node("div", "sync-actions");
    [["off", isZh() ? "关闭" : "Off"], ["notify", isZh() ? "仅提醒" : "Notify only"], ["auto", isZh() ? "自动更新" : "Automatic"]].forEach(pair => {
      const control = button("update-" + pair[0], pair[1], () => setUpdateMode(pair[0], false), "filter");
      control.setAttribute("aria-pressed", String(updateInfo.mode === pair[0]));
      if (!updateInfo.local) control.disabled = true;
      updateActions.append(control);
    });
    if (updateAutoConfirm) {
      updateActions.textContent = "";
      update.append(node("p", "update-confirm", isZh()
        ? "允许替换内置硬盘上已验证的 psstats-connect.elf 和配套清单吗？"
        : "Allow replacement of the verified psstats-connect.elf and its manifest on internal storage?"));
      updateActions.insertBefore(button("update-auto-cancel", isZh() ? "取消" : "Cancel", () => { updateAutoConfirm = false; render("update-auto"); }, "utility"), updateActions.firstChild);
      const confirm = button("update-auto-confirm", isZh() ? "确认开启" : "Enable", () => setUpdateMode("auto", true), "primary");
      updateActions.append(confirm);
    }
    update.append(updateActions);

    if (syncInfo.lastError) {
      box.append(node("p", "pair-sub", formatSyncError(syncInfo.lastError)));
    }

    const acts = node("div", "sync-actions");
    if (!syncInfo.linked && scan !== "no_user") {
      acts.append(button("account-pair", syncInfo.busy ? (isZh() ? "正在获取配对码…" : "...") : (isZh() ? "生成扫码配对码" : t("member.pair_title")), startPairFlow, "primary"));
    } else if (syncInfo.linked) {
      if (syncInfo.review) acts.append(button("review-open",isZh() ? "核对旧时长" : "Review playtime",()=>{
        screen = "review"; confirmChoice = null; render("review-back");
      },"primary"));
      const syncLabel = isZh() ? "立即同步到手机" : "Sync Now";
      if (!scanMessage()) acts.append(button("account-sync", syncInfo.busy ? (isZh() ? "正在同步…" : "...") : syncLabel, triggerSyncNow, "primary"));
      acts.append(button("account-pair", isZh() ? "换绑账号" : t("member.switch_player"), startPairFlow, "utility"));
      acts.append(button("account-unlink", isZh() ? "解除绑定" : t("member.unlink"), triggerUnlink, "utility danger-btn"));
    }
    acts.append(button("account-rescan", isZh() ? "重新扫描本机数据" : t("ui.refresh"), triggerRescan, "utility"));
    box.append(acts);
    main.append(box, update);
  }

  function reviewDuration(sec) {
    const h=Math.floor(sec/3600), m=Math.floor(sec/60)%60, s=sec%60;
    return [h ? h+(isZh() ? " 小时" : " h") : "",m ? m+(isZh() ? " 分钟" : " min") : "",
      s || !sec ? s+(isZh() ? " 秒" : " s") : ""].filter(Boolean).join(" ");
  }
  function reviewView(main) {
    const r=syncInfo.review;
    if (!r) { screen="account"; accountView(main); return; }
    const game=library.byId.get(r.titleId);
    const panel=node("section","sync-panel review-panel");
    main.append(button("review-back",isZh() ? "返回" : "Back",back,"back"),panel);
    panel.append(node("h1","",isZh() ? "核对旧时长" : "Review previous playtime"));
    panel.append(node("h2","",game ? game.name : r.titleId));
    const acts=node("div","sync-actions");
    if (syncInfo.busy || r.sending) {
      panel.append(node("p","",syncInfo.lastError ? formatSyncError(syncInfo.lastError) :
        isZh() ? "正在同步，网络恢复后会自动重试。" : "Saving. We will retry if the connection drops."));
      return;
    }
    if (confirmChoice !== null) {
      const choice=confirmChoice, ticket=r.ticket;
      panel.append(node("p","",choice ? (isZh() ? "给当前绑定的 PSStats 账号补记 " + reviewDuration(choice) + "。确认后，这款游戏的旧计时将核对完毕。" :
        "Add " + reviewDuration(choice) + " to your linked PSStats account and finish this review.") :
        (isZh() ? "这段时间已经计入云端。确认后将保留现有总时长，不再提示这条记录。" : "Keep the existing time and dismiss this entry.")));
      acts.append(button("review-cancel",isZh() ? "返回核对" : "Go back",back,"utility"));
      acts.append(button("review-submit",isZh() ? "确认" : "Confirm",()=>{
        if (syncInfo.busy || ticket!==reviewTicket) return;
        syncInfo.busy=true; confirmChoice=null; render("review-back");
        apiPost("/api/review",()=>{syncInfo.busy=false; fetchState();},{ticket,seconds:choice});
      },"primary"));
    } else {
      panel.append(node("p","",isZh() ? "旧版记录中有 " + reviewDuration(r.seconds) + " 无法确认是否同步。只补记尚未计入云端的部分。拿不准时可返回，之后再核对。" :
        "Up to " + reviewDuration(r.seconds) + " may be missing. Add only time not yet counted. Go back to decide later."));
      panel.append(node("strong","review-total",(isZh() ? "补记 " : "Add ") + reviewDuration(reviewSeconds)));
      const adjust=(key,label,by)=>button(key,label,()=>{
        reviewSeconds=Math.max(0,Math.min(r.seconds,reviewSeconds+by));
        render(key);
      },"utility");
      if (r.seconds>=3600) acts.append(adjust("review-h-minus",isZh() ? "−1 小时" : "−1 h",-3600));
      if (r.seconds>=60) acts.append(adjust("review-m-minus",isZh() ? "−1 分钟" : "−1 min",-60),
        adjust("review-m-plus",isZh() ? "+1 分钟" : "+1 min",60));
      acts.append(adjust("review-s-minus",isZh() ? "−1 秒" : "−1 s",-1),
        adjust("review-s-plus",isZh() ? "+1 秒" : "+1 s",1));
      if (r.seconds>=3600) acts.append(adjust("review-h-plus",isZh() ? "+1 小时" : "+1 h",3600));
      acts.append(button("review-reset",isZh() ? "全部" : "All",()=>{reviewSeconds=r.seconds;render("review-reset");},"utility"));
      acts.append(button("review-add",isZh() ? "下一步" : "Continue",()=>{confirmChoice=reviewSeconds;render("review-cancel");},"primary"),
        button("review-skip",isZh() ? "已经算过" : "Already counted",()=>{confirmChoice=0;render("review-cancel");},"utility"));
    }
    panel.append(acts);
  }

  function render(focusKey) {
    if (screen !== "account") updateAutoConfirm = false;
    clearInterval(pairingTimer);
    hero = null; shelf = null;
    document.documentElement.lang = lang; document.documentElement.dir = rtl() ? "rtl" : "ltr";
    root.textContent = ""; heading();
    const main = node("main", "page " + screen); root.append(main);
    if (screen === "browse") browse(main);
    else if (screen === "detail") details(main);
    else if (screen === "languages") chooseLanguage(main);
    else if (screen === "account") accountView(main);
    else if (screen === "review") reviewView(main);
    else pairView(main);
    if (demo) main.append(node("small", "demo", t("ui.demo")));
    focus(focusKey || (selected ? "game-" + selected : "tab-games"));
  }
  function move(key) {
    const active = document.activeElement;
    const all = [...root.querySelectorAll("[data-nav]")].filter(control => !control.disabled);
    if (!all.includes(active)) { focus("tab-" + tab); return; }
    const horizontal = key === "left" || key === "right";
    if (horizontal && active.classList.contains("game-card")) {
      const cards = [...shelf.children];
      const step = (key === "right") !== rtl() ? 1 : -1;
      const next = cards[cards.indexOf(active) + step];
      if (next) focus(next.dataset.nav);
      return;
    }
    const center = el => { const b = el.getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; };
    const [x, y] = center(active); let best, score = Infinity;
    for (const target of all) {
      if (target === active || !target.getClientRects().length) continue;
      const [nx, ny] = center(target), dx = nx - x, dy = ny - y;
      const ahead = key === "left" ? -dx : key === "right" ? dx : key === "up" ? -dy : dy;
      const cross = Math.abs(horizontal ? dy : dx);
      if (ahead < 4 || (horizontal && cross > 72)) continue;
      const cost = ahead + 2.5 * cross;
      if (cost < score) { score = cost; best = target; }
    }
    if (best) focus(best.dataset.nav);
  }
  const arrows = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
  document.addEventListener("keydown", event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (arrows[event.key]) { event.preventDefault(); move(arrows[event.key]); }
    else if (event.key === "Escape" || event.key === "Backspace") { event.preventDefault(); back(); }
  });

  let last = "", nextRepeat = 0, frame = 0;
  function poll(now) {
    frame = 0;
    if (document.hidden) return;
    let pads;
    try { pads = navigator.getGamepads && navigator.getGamepads(); } catch (e) { return; }
    const pad = pads && Array.from(pads).find(p => p && p.mapping === "standard");
    if (!pad) { last = ""; return; }
    const hit = index => pad.buttons[index] && pad.buttons[index].pressed;
    const key = hit(0) ? "select" : hit(1) ? "back" :
      hit(12) || pad.axes[1] < -.6 ? "up" : hit(13) || pad.axes[1] > .6 ? "down" :
      hit(14) || pad.axes[0] < -.6 ? "left" : hit(15) || pad.axes[0] > .6 ? "right" : "";
    if (key && (key !== last || (key !== "back" && key !== "select" && now >= nextRepeat))) {
      if (key === "back") back();
      else if (key === "select") { const target = document.activeElement; if (root.contains(target) && target.tagName === "BUTTON") target.click(); }
      else move(key);
      nextRepeat = now + (key === last ? 150 : 410);
    }
    last = key; frame = requestAnimationFrame(poll);
  }
  function startPad() { if (!frame && !document.hidden) frame = requestAnimationFrame(poll); }
  window.addEventListener("gamepadconnected", startPad);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) startPad(); });

  function setProfile(data, pictures = {}) {
    screen = "browse"; tab = "games"; selected = null; revealed.clear(); pairing = null;
    art = new Map(); player = ""; library = makeLibrary(); badData = false; demo = false;
    try {
      if (data != null) {
        if (data.schema !== "ps5stats.profile/1" || !Array.isArray(data.games) || data.games.length > 500 ||
            !data.games.every(g => g && typeof g.name === "string" && typeof g.titleId === "string" &&
              (g.platform === "ps4" || g.platform === "ps5") &&
              (!g.trophies || (Array.isArray(g.trophies.list) && g.trophies.list.length <= 400 &&
                g.trophies.list.every(row => row && Number.isInteger(row.id) && typeof row.earned === "boolean"))))) throw Error();
        library = makeLibrary(data.games);
        player = typeof data.profileName === "string" ? data.profileName.slice(0, 120) : "";
        for (const g of library.byId.values()) if (pictures && raster(pictures[g.titleId])) art.set(g.titleId, pictures[g.titleId]);
      }
    } catch (e) { library = makeLibrary(); art.clear(); player = ""; badData = true; }
    render(); return !badData;
  }
  function setPairing(value) {
    pairing = null;
    const now = Date.now();
    if (value && typeof value.code === "string" && /^[A-HJ-NP-Z2-9]{8}$/.test(value.code) &&
        Number.isFinite(value.expiresAt) && value.expiresAt > now && value.expiresAt <= now + 600000) {
      pairing = { code: value.code, expiresAt: value.expiresAt }; screen = "pair";
    } else if (screen === "pair") screen = "browse";
    render(pairing ? "pair-back" : undefined); return Boolean(pairing);
  }
  window.PSStatsTV = Object.freeze({ setProfile, setPairing, refresh: () => fetchState() });
  document.addEventListener("visibilitychange", checkPlayer);
  window.addEventListener("focus", checkPlayer);
  setInterval(checkPlayer, 3000);
  setInterval(() => { if (screen === "account" && !document.hidden) fetchUpdate(); }, 4000);
  render();
  fetchState();
  fetchUpdate();
  startPad();
}
