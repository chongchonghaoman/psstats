import {t, locale, languagePicker, appearancePicker, stamp} from "./i18n.js?v=landing-1";
import {startPairScanner} from "./pair-scanner.js?v=psapp-5";
import {icon} from "./icons.js?v=psapp-5";

const REPO_URL = "https://github.com/chongchonghaoman/psstats";
const GITHUB_SVG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>';

const LIMIT = 2 * 1024 * 1024;
const escape = value => String(value ?? "").replace(/[&<>"']/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const msg = key => t(`member.${key}`);
function consoleDownloadLink(className) {
  return `<a class="${className}" href="/downloads/psstats-connect.elf" download="psstats-connect.elf">${msg("download_console")}</a>`;
}
const knownErrors = new Set(["username_taken","invalid_username","invalid_password","invalid_credentials","rate_limited","invalid_profile","invalid_capture_time","older_profile","invalid_or_expired_code","code_already_used","binding_inactive","unauthorized","no_profile","payload_too_large","google_unavailable","google_expired","auth_unavailable"]);
function requestError(code) {
  const messageKey = "member." + (knownErrors.has(code) ? code : "request_failed");
  return Object.assign(new Error(t(messageKey)), {messageKey, code});
}
async function api(path, body) {
  const options = {credentials:"same-origin", cache:"no-store"};
  if (body !== undefined) Object.assign(options, {method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify(body)});
  let response;
  try { response = await fetch("/api/"+path, options); } catch { throw requestError(); }
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw requestError(data.error);
  return data;
}
function status(el, message, error=false) {
  el.textContent = message; el.dataset.kind = error ? "error" : "";
}

let googleScript, googleOptions, googleOptionsUntil = 0, googleInit, receiveGoogleCredential;
function loadGoogle() {
  if (window.google?.accounts?.id) return Promise.resolve(window.google.accounts.id);
  if (googleScript) return googleScript;
  googleScript = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const fail = () => {
      clearTimeout(timer);
      script.remove(); googleScript = null;
      reject(requestError("google_unavailable"));
    };
    const timer = setTimeout(fail, 10000);
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.referrerPolicy = "strict-origin-when-cross-origin";
    script.onerror = fail;
    script.onload = () => {
      clearTimeout(timer);
      if (window.google?.accounts?.id) resolve(window.google.accounts.id);
      else fail();
    };
    document.head.append(script);
  });
  return googleScript;
}

function getGoogleOptions() {
  if (googleOptions && Date.now() < googleOptionsUntil) return googleOptions;
  googleOptionsUntil = Infinity;
  googleOptions = api("auth/google").then(options => {
    googleOptionsUntil = Date.now() + (options.enabled ? Math.max(0, options.expiresIn - 60) : 30) * 1000;
    return options;
  }).catch(error => { googleOptions = null; throw error; });
  return googleOptions;
}

function mountGoogle(panel, submitCredential) {
  const button = panel.querySelector("[data-google-button]"), info = panel.querySelector("[role=status]");
  const retry = panel.querySelector("[data-google-retry]");
  let mounting = false, observer;
  function feedback(key) {
    observer?.disconnect();
    info.textContent = t(key);
    retry.hidden = false;
  }
  async function showButton() {
    if (mounting || !panel.isConnected) return;
    mounting = true; retry.hidden = true; info.textContent = ""; button.replaceChildren();
    try {
      const options = await getGoogleOptions();
      if (!panel.isConnected || !options.enabled) return;
      const gis = await loadGoogle();
      if (!panel.isConnected) return;
      panel.hidden = false;
      receiveGoogleCredential = async ({credential}) => {
        if (!panel.isConnected || !credential) return;
        const error = await submitCredential(credential);
        if (error && panel.isConnected) {
          button.replaceChildren();
          feedback(error);
        }
      };
      if (googleInit !== options.nonce) {
        gis.initialize({client_id: options.clientId, nonce: options.nonce, auto_select: false,
          ux_mode: "popup", callback: response => receiveGoogleCredential?.(response)});
        googleInit = options.nonce;
      }
      let lastWidth = 0;
      function fitButton() {
        if (!panel.isConnected) { observer?.disconnect(); return; }
        const width = Math.min(400, Math.floor(button.getBoundingClientRect().width));
        if (width <= 0 || width === lastWidth) return;
        lastWidth = width;
        button.replaceChildren();
        gis.renderButton(button, {type: "standard", size: "large", theme: "outline", text: "continue_with",
          shape: "pill", locale: locale(), width: String(width)});
      }
      fitButton();
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(fitButton);
        observer.observe(button);
      }
    } catch {
      if (panel.isConnected) {
        panel.hidden = false;
        feedback("member.google_unavailable");
      }
    } finally { mounting = false; }
  }
  retry.addEventListener("click", () => { googleOptions = null; showButton(); });
  showButton();
}

function previewCardMarkup() {
  return `<div class="landing-preview" aria-hidden="true">
    <div class="landing-preview-head">
      <div class="landing-preview-user"><img src="./icons/icon-32.png?v=blue-logo-1" width="22" height="22" alt=""><span>User1</span></div>
      <span class="landing-preview-badge">PS5</span>
    </div>
    <div class="landing-preview-game">
      <img src="./icons/games/astro.webp" width="60" height="60" alt="">
      <div class="landing-preview-meta">
        <strong>ASTRO BOT</strong>
        <span>${msg("preview_playtime")}</span>
      </div>
    </div>
    <div class="landing-preview-trophies">
      <span class="lp-cup is-zero"><img src="./icons/psapp/platinum.svg" width="18" height="18" alt=""><span>0</span></span>
      <span class="lp-cup"><img src="./icons/psapp/gold.svg" width="18" height="18" alt=""><span>0</span></span>
      <span class="lp-cup"><img src="./icons/psapp/silver.svg" width="18" height="18" alt=""><span>0</span></span>
      <span class="lp-cup"><img src="./icons/psapp/bronze.svg" width="18" height="18" alt=""><span>2</span></span>
    </div>
  </div>`;
}

export function mountAuth(container, {mode="login", pendingCode="", authUnavailable=false, onAuthenticated}) {
  const register = mode === "register";
  const tail = pendingCode ? "/"+encodeURIComponent(pendingCode) : "";
  const target = page => "#/"+page+tail;
  container.innerHTML = `<main class="auth-screen"><div class="auth-shell${pendingCode ? " is-pending-code" : ""}">
    <section class="auth-showcase" aria-label="${t("ui.title")}">
      <div class="showcase-brand">
        <img class="member-logo" src="./icons/icon-192.png?v=blue-logo-1" width="52" height="52" alt="">
        <div class="showcase-brand-copy">
          <strong>${t("ui.title")}</strong>
          <span class="auth-pill">${msg("landing_badge")}</span>
        </div>
      </div>
      <p class="landing-headline">${msg("landing_headline")}</p>
      <p class="landing-sub">${msg("landing_sub")}</p>
      ${previewCardMarkup()}
      <ul class="landing-steps">
        <li>${msg("landing_step_qr")}</li>
        <li>${msg("landing_step_sync")}</li>
        <li>${msg("landing_step_themes")}</li>
      </ul>
      <div class="landing-actions">
        <a class="github-link-pill" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${GITHUB_SVG}<span>${msg("github")}</span><span aria-hidden="true">↗</span></a>
        ${pendingCode ? "" : consoleDownloadLink("landing-dl-link")}
      </div>
    </section>
    <section class="member-card member-auth" aria-labelledby="auth-title">
      <div class="member-auth-toolbar">
        <div class="auth-mobile-brand">
          <img class="member-logo" src="./icons/icon-192.png?v=blue-logo-1" width="44" height="44" alt="">
          <span class="member-product">${t("ui.title")}</span>
        </div>
        <div class="auth-preferences">${appearancePicker(true)}${languagePicker()}</div>
      </div>
      <h1 id="auth-title">${register?msg("register_title"):msg("login_title")}</h1>
      ${authUnavailable ? `<p class="member-intro" role="status">${msg("auth_unavailable")} <button type="button" class="member-text-button" data-action="retry">${t("ui.retry")}</button></p>` : ""}
      ${pendingCode ? `<p class='member-intro'>${msg("pending_intro")}</p>` : ""}
      ${!register ? `<section class="google-auth" data-google hidden><div data-google-button></div>
        <p role="status" aria-live="polite"></p><button type="button" class="member-text-button" data-google-retry hidden>${msg("google_retry")}</button>
        <div class="auth-divider">${msg("or")}</div></section>` : ""}
      <form class="member-form" novalidate>
      <label>${register ? msg("username") : msg("identity")}<input name="identity" dir="auto" maxlength="64" autocomplete="username" required></label>
      <label>${msg("password")}<input name="password" id="passInput" type="password" autocomplete="${register?"new-password":"current-password"}" ${register?`minlength="8" maxlength="256" placeholder="${msg("password_hint")}"`:""} required></label>
      <p class="member-status" role="alert" aria-live="polite"></p><button type="submit" class="member-primary">${register?msg("register_submit"):msg("login_submit")}</button>
      ${!register ? `<div data-identity-choice hidden><button type="submit" class="member-secondary" data-identity-kind="username">${msg("login_by_username")}</button>
        <button type="submit" class="member-secondary" data-identity-kind="loginId">${msg("login_by_id")}</button></div>` : ""}</form>
      ${!register ? `<a class="member-secondary auth-register" href="${target("register")}">${msg("create_account")}</a>` : ""}
      ${register ? `<nav class="member-auth-links" aria-label="${msg("account_options")}"><a href="${target("login")}">${msg("go_login")}</a></nav>` : ""}
      ${pendingCode ? "" : `<div class="member-auth-links member-auth-dl">${consoleDownloadLink("text-link")}</div>`}
      <footer class="public-links">
        <a class="public-github" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">${GITHUB_SVG}<span>${msg("github")}</span></a>
        <a href="/about.html">${msg("about")}</a><a href="/privacy.html">${msg("privacy")}</a><a href="/terms.html">${msg("terms")}</a>
      </footer>
    </section>
  </div></main>`;
  const form = container.querySelector("form"), display = form.querySelector("[role=alert]");
  const submit = form.querySelector("[type=submit]"), picker = container.querySelector("[data-language]");
  function busy(value) {
    submit.disabled = value;
    if (picker) picker.disabled = value;
  }
  const google = container.querySelector("[data-google]");
  if (google) mountGoogle(google, async credential => {
    if (submit.disabled) return;
    busy(true);
    try {
      const result = await api("auth/google", {credential});
      googleOptions = null;
      if (form.isConnected) { form.reset(); await onAuthenticated(result); }
    } catch (error) {
      googleOptions = null;
      return error.messageKey || "member.google_unavailable";
    } finally { busy(false); }
  });
  const choices = container.querySelector("[data-identity-choice]");
  const showAuthError = key => {
    display.dataset.message = key;
    status(display, t(key), true);
  };
  form.addEventListener("input", () => {
    delete display.dataset.message; status(display,"");
    if (choices) { choices.hidden = true; submit.hidden = false; }
  });
  form.addEventListener("submit", async event=>{
    event.preventDefault();
    if (submit.disabled) return;
    const identity = form.elements.identity, password = form.elements.password;
    if (!identity.value.trim()) {
      showAuthError(register ? "member.enter_username" : "member.enter_identity"); identity.focus(); return;
    }
    if (!password.value || (register && password.value.length < 8)) {
      showAuthError(register ? "member.invalid_password" : "member.enter_password"); password.focus(); return;
    }
    busy(true); status(display, "");
    try {
      const field = register ? "username" : event.submitter?.dataset.identityKind || "identity";
      const input = {[field]: identity.value.trim(), password: password.value};
      const result = await api(register ? "auth/register" : "auth/login", input);
      if (form.isConnected) { form.reset(); await onAuthenticated(result); }
    } catch (e) {
      if (e.code === "choose_identity_kind" && choices) {
        choices.hidden = false; submit.hidden = true; choices.querySelector("button").focus();
      } else showAuthError(e.messageKey || "member.request_failed");
    }
    finally { busy(false); }
  });
}
function pairingPanel(account, code) {
  return `<section class="pair-panel">
    <div class="pair-account"><span>${msg("account_for_pair")}</span> <strong><bdi>${escape(account.displayName || account.username)}</bdi></strong>
    ${code ? `<button type="button" class="member-text-button" data-action="switch-pair-account">${msg("switch_player")}</button>` : ""}</div>
    <div data-pair-start ${code ? "hidden" : ""}><p class="pair-lead">${msg("pair_intro")}</p>
      <button type="button" class="member-primary scan-button" data-scan>${icon("scan",20)}${msg("scan_qr")}</button>
      <p class="pair-hint">${msg("camera_native")}</p>
      <div data-camera hidden><div class="camera-frame"><video muted autoplay playsinline aria-label="${msg("scan_label")}"></video></div>
        <p>${msg("scan_hint")}</p><button type="button" class="member-text-button" data-stop-camera>${msg("stop_scanning")}</button></div></div>
    <details class="pair-code${code ? " scanned-code" : ""}" data-code-wrap ${code ? "open" : ""}><summary>${msg("enter_code")}</summary>
      <form class="member-code-row" novalidate>
        <label>${msg("console_code")}<input name="code" dir="ltr" maxlength="10" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABCD-EFGH" value="${escape(code)}" ${code ? "readonly" : ""} required></label>
        <p>${msg("pair_scope")}</p><button class="member-primary" type="submit">${msg("confirm_console")}</button>
      </form></details>
    <p class="member-status" data-pair role="status"></p>
    <button type="button" class="member-secondary" data-open-library hidden>${t("ui.games")}</button>
    <div class="pair-state"><span class="device-state" data-device role="status">${msg("loading_status")}</span>
      <button type="button" class="member-text-button" data-unlink hidden>${msg("unlink")}</button></div>
  </section>`;
}

export function mountConnect(container, {account, code="", lastSyncAt, onImported}) {
  container.innerHTML = `<section class="connection-page"><div class="page-heading"><h1>${msg("pair_title")}</h1></div>
    ${pairingPanel(account, code)}
    <section class="console-download"><h2>${msg("console_app")}</h2><p>${msg("console_app_hint")}</p>
      <div class="download-file">${consoleDownloadLink("member-secondary")}<bdi dir="ltr">psstats-connect.elf</bdi></div></section>
    <details class="connection-more" ${code ? "hidden" : ""}><summary>${msg("profile_files")}</summary>
    <p class="member-id">${msg("player_id")} <code dir="ltr">${escape(account.loginId)}</code></p>
    <section class="connection-section"><p>${msg("import_desc")}</p>
    <div class="profile-buttons"><label class="member-secondary file-picker">${msg("choose_file")}<input type="file" name="profile" accept=".json,application/json"></label>
    <button class="member-secondary" data-export>${msg("export_json")}</button></div><div data-preview></div><p class="member-status" data-file-status role="status"></p></section></details></section>`;
  const fileStatus = container.querySelector("[data-file-status]");
  let syncTimer, watchGeneration = 0;
  const pairStatus = container.querySelector("[data-pair]"), device = container.querySelector("[data-device]");
  const unlink = container.querySelector("[data-unlink]"), form = container.querySelector("form");
  const scan = container.querySelector("[data-scan]"), camera = container.querySelector("[data-camera]");
  const codeWrap = container.querySelector("[data-code-wrap]");
  let stopMedia;
  const stopCamera = () => {
    stopMedia?.(); stopMedia = null; camera.hidden = true; scan.hidden = false;
  };
  scan.onclick = () => {
    scan.hidden = true; camera.hidden = false; status(pairStatus, "");
    stopMedia = startPairScanner(camera.querySelector("video"), {
      onCode(scanned) { stopCamera(); location.hash = "#/connect/" + scanned; },
      onError(reason) {
        status(pairStatus, msg(reason), true);
        if (reason !== "invalid_qr") {stopCamera(); codeWrap.open = true;}
      }
    });
  };
  container.querySelector("[data-stop-camera]").onclick = () => { stopCamera(); scan.focus(); };
  let linked = false;
  async function loadStatus() {
    const result = await api("device/status");
    linked = result.linked === true;
    device.textContent = linked ? msg("connected")+" · "+stamp(result.pairedAt) : msg("not_connected");
    unlink.hidden = !linked;
    container.querySelector("[data-open-library]").hidden = !linked;
  }
  loadStatus().catch(e=>status(device, e.message, true));
  function watchFirstSync() {
    const generation = ++watchGeneration;
    const delays = [4000,8000,12000,20000,30000];
    const check = async index => {
      if (!container.isConnected || generation !== watchGeneration) return;
      let summary;
      try { summary = await api("view/summary"); } catch {}
      if (!container.isConnected || generation !== watchGeneration) return;
      if (summary?.lastSyncAt && summary.lastSyncAt !== lastSyncAt) {
        lastSyncAt = summary.lastSyncAt;
        status(pairStatus, t("ui.lastSync") + " · " + stamp(lastSyncAt));
      } else if (index+1 < delays.length) syncTimer = setTimeout(()=>check(index+1), delays[index+1]);
    };
    syncTimer = setTimeout(()=>check(0), delays[0]);
  }
  form.addEventListener("submit", async e=>{
    e.preventDefault();
    const userCode = form.elements.code.value.replace(/[\s-]/g,"").toUpperCase();
    if (!/^[A-HJ-NP-Z2-9]{8}$/.test(userCode)) return status(pairStatus,msg("invalid_pair_code"),true);
    const button = form.querySelector("button"); button.disabled = true;
    try {
      await loadStatus();
      if (linked && !window.confirm(msg("replace_connection"))) return;
      await api("device/approve",{userCode});
      stopCamera(); form.elements.code.value = ""; codeWrap.open = false;
      codeWrap.classList.remove("scanned-code"); form.elements.code.readOnly = false;
      container.querySelector("[data-pair-start]").hidden = false;
      if (code) { history.replaceState(null, "", "#/connect"); container.querySelector("[data-action='switch-pair-account']")?.remove(); }
      status(pairStatus,msg("paired_hint"));
      container.querySelector(".connection-more").hidden = false;
      watchFirstSync();
      await loadStatus().catch(err=>status(device,err.message,true));
    }
    catch (err) {status(pairStatus,err.code === "invalid_or_expired_code" ? msg("start_again") : err.message,true);}
    finally { button.disabled = false; }
  });
  container.querySelector("[data-open-library]").onclick = async e => {
    const button = e.currentTarget; button.disabled = true;
    try { await onImported(null,"games"); } catch { status(pairStatus, msg("request_failed"), true); }
    finally { button.disabled = false; }
  };
  unlink.addEventListener("click", async ()=>{
    if (!window.confirm(msg("unlink_confirm"))) return;
    unlink.disabled = true;
    try { await api("device/unlink",{}); ++watchGeneration; clearTimeout(syncTimer); await loadStatus(); status(pairStatus,msg("unlinked")); }
    catch(e){ status(pairStatus,e.message,true); }
    finally {unlink.disabled = false;}
  });
  const preview = container.querySelector("[data-preview]");
  let selection = 0;
  container.querySelector("input[type=file]").addEventListener("change", async e=>{
    const version = ++selection, file = e.target.files[0];
    preview.replaceChildren(); status(fileStatus,""); if (!file) return;
    try {
      if (file.size > LIMIT) throw Error(msg("payload_too_large"));
      const data = JSON.parse(await file.text());
      if (version !== selection) return;
      if (data.schema !== "ps5stats.profile/1" || !Array.isArray(data.games)) throw Error(msg("invalid_profile"));
      preview.innerHTML = '<p><bdi>'+escape(file.name)+'</bdi> · '+t("games.count",{count:data.games.length})+'</p><button class="member-primary">'+msg("confirm_import")+'</button>';
      const button = preview.querySelector("button");
      button.scrollIntoView({block:"center", behavior:"instant"});
      button.addEventListener("click", async ()=>{
        button.disabled = true;
        try { await api("member/profile",data); status(fileStatus,msg("import_success")); await onImported(data); }
        catch(err){status(fileStatus,err.message,true);button.disabled=false;}
      });
    } catch(err){ if(version===selection) status(fileStatus,err instanceof SyntaxError ? msg("invalid_profile") : err.message,true); }
  });
  const download = container.querySelector("[data-export]");
  download.addEventListener("click", async ()=>{
    download.disabled = true;
    try {
      const data = await api("member/profile");
      const url = URL.createObjectURL(new Blob([JSON.stringify(data)],{type:"application/json"}));
      const a = document.createElement("a"); a.href=url; a.download="ps5-profile.json"; a.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000); status(fileStatus,msg("export_success"));
    } catch(e){status(fileStatus,e.message,true);}
    finally {download.disabled=false;}
  });
  return () => { ++watchGeneration; clearTimeout(syncTimer); stopCamera(); };
}
