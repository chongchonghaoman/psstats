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
  // Only SVG produced by the app's own icons and QR library reaches this template.
  element.innerHTML = markup;
  element.setAttribute("aria-hidden", "true");
  return element;
}

function raster(bytes) {
  return typeof bytes === "string" && bytes.length < 4 * 1024 * 1024 &&
    /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(bytes);
}

const grades = ["platinum","gold","silver","bronze"];

export function startDisplay(root, makeLibrary, qrcode, bundle) {
  const {images, packs, languages} = bundle;
  let lang = "en";
  try {
    const saved = localStorage.getItem("ps5stats.language");
    if (Object.prototype.hasOwnProperty.call(languages,saved)) lang = saved;
  } catch {}
  let library = makeLibrary(), art = new Map(), player = "", selected = null;
  let tab = "games", screen = "browse", previousScreen = "browse", filter = "all";
  let pairing = null, pairingTimer, badData = false, demo = false;
  let revealed = new Set(), hero, shelf;

  const t = (key, args = {}) => (packs[lang][key] || packs.en[key] || key)
    .replace(/\{(\w+)\}/g, (_, name) => String(args[name]));
  const number = val => new Intl.NumberFormat(lang).format(val);
  const rtl = () => lang === "ar" || lang === "fa";
  const currentGames = () => tab === "trophies" ? library.trophyGames : library.games;
  const current = () => library.byId.get(selected);
  const hasAwards = g => !!g.trophies && g.trophies.supported !== false && g.trophies.total > 0;
  const fraction = g => number(g.trophies.earned) + " / " + number(g.trophies.total);
  const shortDate = raw => {
    if (!raw) return "";
    const date = new Date(raw);
    return Number.isNaN(+date) ? "" : date.toLocaleDateString(lang,{year:"numeric",month:"short",day:"numeric"});
  };
  function duration(value) {
    const minutes = Math.floor(Math.max(0,value || 0)/60);
    if (!minutes && value > 0) return t("ui.underMinute");
    const unit = (n,type) => {
      try { return new Intl.NumberFormat(lang,{style:"unit",unit:type,unitDisplay:"short"}).format(n); }
      catch { return number(n) + (type === "hour" ? " h" : " min"); }
    };
    const hrs = Math.floor(minutes/60);
    return [hrs ? unit(hrs,"hour") : "", minutes % 60 || !hrs ? unit(minutes%60,"minute") : ""].filter(Boolean).join(" ");
  }
  function artwork(g, cls) {
    const wrapper = node("div",cls);
    const fallback = () => {
      wrapper.textContent = "";
      wrapper.classList.add("cover-fallback");
      wrapper.append(node("span","initials",Array.from(g.name.trim()).slice(0,2).join("")));
    };
    const src = art.get(g.titleId);
    if (src) {
      const image = node("img");
      image.addEventListener("error",fallback,{once:true});
      image.alt = ""; image.src = src; image.draggable = false;
      wrapper.append(image);
    } else fallback();
    return wrapper;
  }
  function focus(key) {
    const controls = [...root.querySelectorAll("[data-nav]")];
    const target = controls.find(el => el.dataset.nav === key) || controls[0];
    if (!target) return;
    target.focus({preventScroll:true});
    const box = target.getBoundingClientRect();
    // Keep the focus ring visible without moving a card already on screen.
    if (shelf && shelf === target.parentElement) {
      const row = shelf.getBoundingClientRect();
      if (box.left < row.left + 8) shelf.scrollLeft += box.left - row.left - 8;
      else if (box.right > row.right - 8) shelf.scrollLeft += box.right - row.right + 8;
    }
    if (box.top < 8) window.scrollBy(0,box.top - 8);
    else if (box.bottom > window.innerHeight - 8) window.scrollBy(0,box.bottom - window.innerHeight + 8);
  }
  function metric(label,value) {
    const set = node("div","metric");
    set.append(node("dt","",label),node("dd","",value));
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
    if (screen === "languages") {screen = previousScreen; render("language");}
    else if (screen === "pair") {screen = "browse"; render("pair");}
    else if (screen === "detail") {screen = "browse"; render("game-" + selected);}
    else if (tab === "trophies") switchTab("games");
  }
  function heading() {
    const head = node("header","mast"), brand = node("div","brand");
    const logo = node("img"); logo.alt = ""; logo.src = images.logo;
    brand.append(logo,node("strong","","PSStats"));
    const nav = node("nav","tabs"); nav.setAttribute("aria-label",t("games.primaryNav"));
    for (const key of ["games","trophies"]) {
      const control = button("tab-"+key,t("ui."+key),()=>switchTab(key),"tab");
      if (key === tab && !["pair","languages"].includes(screen)) control.setAttribute("aria-current","page");
      nav.append(control);
    }
    const account = node("div","tools");
    if (player && !demo) {
      const id = node("bdi","player",player); account.append(id);
    }
    if (pairing && pairing.expiresAt > Date.now()) {
      account.append(button("pair",t("member.pair_title"),()=>{screen="pair"; render("pair-back");},"utility"));
    }
    const language = button("language",languages[lang],()=>{
      if (screen === "languages") return back();
      previousScreen = screen; screen = "languages"; render("lang-"+lang);
    },"utility language");
    language.setAttribute("aria-label", t("ui.language")+" · "+languages[lang]);
    account.append(language);
    head.append(brand,nav,account); root.append(head);
  }
  function progress(g) {
    const p = node("progress"); p.max = g.trophies.total; p.value = g.trophies.earned;
    p.setAttribute("aria-label",t("games.trophyProgress")); return p;
  }
  function updateHero(g) {
    if (!g) return;
    selected = g.titleId;
    hero.textContent = "";
    hero.classList.toggle("no-cover",!art.has(g.titleId));
    const picture = artwork(g,"hero-art");
    const copy = node("div","hero-copy");
    const context = node("div","context");
    context.append(node("b","platform",g.platform.toUpperCase()),
      node("span","",t(tab === "games" ? "games.recentlyPlayed" : "games.gameTrophiesTitle")));
    const name = node("h1","",g.name); name.dir = "auto";
    const metrics = node("dl","metrics");
    if (!g.trophyOnly) metrics.append(metric(t("ui.playtime"),duration(g.playtimeSec)));
    if (hasAwards(g)) metrics.append(metric(t("ui.trophies"),fraction(g)));
    const action = button("details",t("games.gameDetails"),()=>goDetails(g),"primary");
    action.append(graphic(images.glyphs.right));
    copy.append(context,name,metrics,action); hero.append(picture,copy);
    for (const card of shelf.querySelectorAll(".game-card")) {
      card.setAttribute("aria-pressed",String(card.dataset.title === selected));
    }
  }
  function browse(main) {
    const games = currentGames();
    if (!games.length) {
      main.append(node("h1","blank",t(badData ? "ui.loadError" : tab === "games" ? "games.emptyLibrary" : "ui.noTrophies")));
      return;
    }
    const selection = games.find(g => g.titleId === selected) || games[0];
    hero = node("section","hero");
    const panel = node("section","collection");
    const title = node("div","section-title");
    title.append(node("h2","",t(tab === "games" ? "games.allGames" : "ui.myTrophies")),node("span","count",number(games.length)));
    shelf = node("div","shelf");
    for (const g of games) {
      const card = button("game-"+g.titleId,"",()=>goDetails(g),"game-card");
      card.dataset.title = g.titleId;
      const meta = node("div","card-copy"), title = node("strong","",g.name);
      title.dir = "auto";
      meta.append(node("span","card-platform",g.platform.toUpperCase()),title,
        node("span","card-time",tab === "games" ? duration(g.playtimeSec) : fraction(g)));
      card.append(artwork(g,"thumb"),meta);
      card.addEventListener("focus",()=>{if (selected !== g.titleId) updateHero(g);});
      shelf.append(card);
    }
    panel.append(title,shelf); main.append(hero,panel); updateHero(selection);
  }
  function gradeCounts(g) {
    const row = node("div","medals");
    for (const grade of grades) {
      const count = g.trophies.counts && g.trophies.counts[grade];
      if (!Number.isInteger(count)) continue;
      const box = node("span","medal");
      box.setAttribute("aria-label",t("ui."+grade)+" "+number(count));
      box.append(graphic(images.cups[grade]),node("span","",number(count)));
      row.append(box);
    }
    return row;
  }
  function awardRow(award) {
    const hidden = award.hidden && !award.earned && !revealed.has(award.id);
    const row = node("li","award"+(award.earned ? " earned" : ""));
    const grade = grades.includes(award.grade) ? award.grade : null;
    row.tabIndex = 0; row.dataset.nav = "award-"+award.id;
    if (grade) row.append(graphic(images.cups[grade]));
    const info = node("div","award-copy");
    const title = node("strong","",hidden ? t("ui.hiddenTrophy") : (award.name || t("games.namePending")));
    title.dir = "auto"; info.append(title);
    if (!hidden && award.detail) {const detail = node("p","",award.detail); detail.dir = "auto"; info.append(detail);}
    const when = award.earned && shortDate(award.earnedAt);
    info.append(node("small","",[
      t(grade ? "ui."+grade : "ui.unknownGrade"),
      when ? t("games.earnedAt",{date:when}) : t(award.earned ? "ui.earned" : "ui.unearned")
    ].join(" · ")));
    row.append(info);
    if (hidden && (award.name || award.detail)) {
      const reveal = button("reveal-"+award.id,t("ui.show"),()=>{
        revealed.add(award.id); render("award-"+award.id);
      },"utility");
      row.append(reveal);
    }
    return row;
  }
  function details(main) {
    const g = current(); if (!g) return;
    const previous = button("detail-back",t("ui."+tab),back,"back"); previous.prepend(graphic(images.glyphs.back));
    const intro = node("section","game-intro"), text = node("div","detail-title");
    const name = node("h1","",g.name); name.dir = "auto";
    text.append(node("span","platform",g.platform.toUpperCase()),name);
    const fields = [!g.trophyOnly && duration(g.playtimeSec),shortDate(g.lastPlayed) && t("games.lastPlayed")+" · "+shortDate(g.lastPlayed)];
    text.append(node("p","quiet",fields.filter(Boolean).join("   /   ")));
    intro.append(artwork(g,"detail-cover"),text); main.append(previous,intro);
    if (!hasAwards(g)) {
      main.append(node("h2","",t("ui.trophies")),node("p","quiet",t("games.noTrophyData")));
      return;
    }
    const score = node("section","trophy-bar");
    const total = node("div","total"), title = node("h2","",t("ui.trophies"));
    total.append(title,node("strong","",fraction(g)),progress(g));
    score.append(total,gradeCounts(g)); main.append(score);
    const choices = node("div","choices"); choices.setAttribute("role","group"); choices.setAttribute("aria-label",t("games.trophyFilter"));
    for (const key of ["all","earned","unearned"]) {
      const opt = button("filter-"+key,t("ui."+key),()=>{filter=key; render("filter-"+key);},"filter");
      opt.setAttribute("aria-pressed",String(key === filter)); choices.append(opt);
    }
    main.append(choices);
    const list = node("ul","awards");
    let unnamed = 0;
    for (const award of g.trophies.list || []) {
      if ((filter === "earned" && !award.earned) || (filter === "unearned" && award.earned)) continue;
      if (!award.earned && !award.hidden && !award.name) {unnamed++; continue;}
      list.append(awardRow(award));
    }
    if (unnamed) list.append(node("li","pending",t("games.unnamedTrophies",{count:number(unnamed)})));
    if (!list.children.length) list.append(node("li","pending",t("games.noTrophiesFilter")));
    main.append(list);
  }
  function chooseLanguage(main) {
    const previous = button("lang-back",t("ui.close"),back,"back"); previous.prepend(graphic(images.glyphs.back));
    main.append(previous,node("h1","",t("ui.language")));
    const grid = node("div","language-grid");
    for (const [code,label] of Object.entries(languages)) {
      const entry = button("lang-"+code,label,()=>{
        lang = code;
        try { localStorage.setItem("ps5stats.language",code); } catch {}
        screen = previousScreen; render("language");
      },"filter");
      entry.lang = code; entry.dir = "auto"; entry.setAttribute("aria-pressed",String(code === lang)); grid.append(entry);
    }
    main.append(grid);
  }
  function pairView(main) {
    const prev = button("pair-back",t("ui.close"),back,"back");
    prev.prepend(graphic(images.glyphs.back)); main.append(prev);
    if (!pairing || pairing.expiresAt <= Date.now()) {
      main.append(node("h1","",t("tv.expired"))); return;
    }
    const section = node("section","pair-view"), copy = node("div");
    copy.append(node("h1","",t("member.pair_title")),node("p","",t("tv.scan")),node("small","quiet",t("tv.code")));
    const code = node("strong","pair-code",pairing.code.slice(0,4)+" "+pairing.code.slice(4)); code.dir="ltr";
    copy.append(code,node("p","quiet","ps.metrolabs.mobi"));
    const qr = qrcode(0,"M"); qr.addData("https://ps.metrolabs.mobi/#/connect/"+pairing.code); qr.make();
    const panel = node("div","qr"), time = node("p","quiet");
    panel.append(graphic(qr.createSvgTag(6,24)),time);
    section.append(copy,panel); main.append(section);
    const tick = () => {
      const left = Math.ceil((pairing.expiresAt - Date.now())/1000);
      if (left <= 0) {pairing = null; render("pair-back"); return;}
      time.textContent = t("tv.remaining")+" · "+Math.floor(left/60)+":"+String(left%60).padStart(2,"0");
    };
    tick(); pairingTimer = setInterval(tick,1000);
  }
  function render(focusKey) {
    clearInterval(pairingTimer);
    hero = null; shelf = null;
    document.documentElement.lang = lang; document.documentElement.dir = rtl() ? "rtl" : "ltr";
    root.textContent = ""; heading();
    const main = node("main","page "+screen); root.append(main);
    if (screen === "browse") browse(main);
    else if (screen === "detail") details(main);
    else if (screen === "languages") chooseLanguage(main);
    else pairView(main);
    if (demo) main.append(node("small","demo",t("ui.demo")));
    focus(focusKey || (selected ? "game-"+selected : "tab-games"));
  }
  function move(key) {
    const active = document.activeElement;
    const all = [...root.querySelectorAll("[data-nav]")];
    if (!all.includes(active)) {focus("tab-"+tab); return;}
    const horizontal = key === "left" || key === "right";
    if (horizontal && active.classList.contains("game-card")) {
      const cards = [...shelf.children];
      const step = (key === "right") !== rtl() ? 1 : -1;
      const next = cards[cards.indexOf(active)+step];
      if (next) focus(next.dataset.nav);
      return;
    }
    const center = el => {const b = el.getBoundingClientRect(); return [b.left+b.width/2,b.top+b.height/2];};
    const [x,y] = center(active); let best, score = Infinity;
    for (const target of all) {
      if (target === active || !target.getClientRects().length) continue;
      const [nx,ny] = center(target), dx = nx-x, dy = ny-y;
      const ahead = key === "left" ? -dx : key === "right" ? dx : key === "up" ? -dy : dy;
      const cross = Math.abs(horizontal ? dy : dx);
      if (ahead < 4 || (horizontal && cross > 72)) continue;
      const cost = ahead + 2.5*cross;
      if (cost < score) {score = cost; best = target;}
    }
    if (best) focus(best.dataset.nav);
  }
  const arrows = {ArrowLeft:"left",ArrowRight:"right",ArrowUp:"up",ArrowDown:"down"};
  document.addEventListener("keydown",event=>{
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (arrows[event.key]) {event.preventDefault(); move(arrows[event.key]);}
    else if (event.key === "Escape" || event.key === "Backspace") {event.preventDefault(); back();}
  });
  // Browsers which expose standard-mapped gamepads can drive the same focus model.
  let last = "", nextRepeat = 0, frame = 0;
  function poll(now) {
    frame = 0;
    if (document.hidden) return;
    let pads;
    try { pads = navigator.getGamepads && navigator.getGamepads(); } catch { return; }
    const pad = pads && Array.from(pads).find(p=>p && p.mapping === "standard");
    if (!pad) {last=""; return;}
    const hit = index => pad.buttons[index] && pad.buttons[index].pressed;
    const key = hit(0) ? "select" : hit(1) ? "back" :
      hit(12) || pad.axes[1]<-.6 ? "up" : hit(13) || pad.axes[1]>.6 ? "down" :
      hit(14) || pad.axes[0]<-.6 ? "left" : hit(15) || pad.axes[0]>.6 ? "right" : "";
    if (key && (key !== last || (key !== "back" && key !== "select" && now >= nextRepeat))) {
      if (key === "back") back();
      else if (key === "select") {const target = document.activeElement; if (root.contains(target) && target.tagName === "BUTTON") target.click();}
      else move(key);
      nextRepeat = now + (key === last ? 150 : 410);
    }
    last = key; frame = requestAnimationFrame(poll);
  }
  function startPad() { if (!frame && !document.hidden) frame = requestAnimationFrame(poll); }
  window.addEventListener("gamepadconnected",startPad);
  document.addEventListener("visibilitychange",()=>{if (!document.hidden) startPad();});
  function setProfile(data, pictures = {}) {
    screen = "browse"; tab = "games"; selected = null; revealed.clear(); pairing = null;
    art = new Map(); player = ""; library = makeLibrary(); badData = false; demo = false;
    try {
      if (data != null) {
        if (data.schema !== "ps5stats.profile/1" || !Array.isArray(data.games) || data.games.length > 500 ||
            !data.games.every(g=>g && typeof g.name === "string" && typeof g.titleId === "string" &&
              (g.platform === "ps4" || g.platform === "ps5") &&
              (!g.trophies || (Array.isArray(g.trophies.list) && g.trophies.list.length <= 400 &&
                g.trophies.list.every(row=>row && Number.isInteger(row.id) && typeof row.earned === "boolean"))))) throw Error();
        library = makeLibrary(data.games);
        player = typeof data.profileName === "string" ? data.profileName.slice(0,120) : "";
        for (const g of library.byId.values()) if (pictures && raster(pictures[g.titleId])) art.set(g.titleId,pictures[g.titleId]);
      }
    } catch {library=makeLibrary(); art.clear(); player=""; badData=true;}
    render(); return !badData;
  }
  function setPairing(value) {
    pairing = null;
    const now = Date.now();
    if (value && typeof value.code === "string" && /^[A-HJ-NP-Z2-9]{8}$/.test(value.code) &&
        Number.isFinite(value.expiresAt) && value.expiresAt > now && value.expiresAt <= now+600000) {
      pairing = {code:value.code,expiresAt:value.expiresAt}; screen = "pair";
    } else if (screen === "pair") screen = "browse";
    render(pairing ? "pair-back" : undefined); return Boolean(pairing);
  }
  window.PSStatsTV = Object.freeze({setProfile,setPairing});
  setProfile(bundle.profile,bundle.artwork);
  if (bundle.demo && !badData) {demo=true; render();}
  startPad();
}
