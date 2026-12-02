import qrcode from "./vendor/qrcode.js";
import {languages, languageStorageKey, setLanguage, t} from "./i18n.js?v=profile-1";

const panel = document.querySelector("#panel"), status = document.querySelector("#status");
const codePattern = /^[A-HJ-NP-Z2-9]{8}$/;
const states = new Set(["linked","synced","session","source","expired","error"]);
const timerKey = "psstats.tv.challenge";
let timer;

function tvLanguage() {
  let saved;
  try { saved = localStorage.getItem(languageStorageKey); } catch {}
  if (Object.hasOwn(languages, saved)) return saved;
  for (const tag of navigator.languages || [navigator.language || "en"]) {
    const code = Object.keys(languages).find(key => key.split("-")[0] === tag.toLowerCase().split("-")[0]);
    if (code) return code;
  }
  return "en";
}

function deadline(code) {
  const now = Date.now();
  try {
    const stored = JSON.parse(sessionStorage.getItem(timerKey));
    if (stored?.code === code && Number.isFinite(stored.end)) return Math.min(stored.end,now+600000);
    sessionStorage.setItem(timerKey, JSON.stringify({code,end:now+600000}));
  } catch {}
  return now+600000;
}

function render() {
  clearInterval(timer);
  const fragment = location.hash.slice(1);
  panel.hidden = true;
  panel.querySelector(".qr").replaceChildren();
  if (!codePattern.test(fragment)) {
    status.textContent = t("tv." + (states.has(fragment) ? fragment : "error"));
    return;
  }
  const end = deadline(fragment);
  const tick = () => {
    const left = Math.max(0,Math.ceil((end-Date.now())/1000));
    if (!left) { location.replace("#expired"); return false; }
    panel.querySelector("time").textContent = Math.floor(left/60)+":"+String(left%60).padStart(2,"0");
    return true;
  };
  if (!tick()) return;
  const qr = qrcode(0,"M");
  qr.addData("https://ps.metrolabs.mobi/#/connect/" + fragment);
  qr.make();
  panel.querySelector(".qr").innerHTML = qr.createSvgTag(6,24);
  panel.querySelector("h1").textContent = t("member.pair_title");
  panel.querySelector(".lead").textContent = t("tv.scan");
  panel.querySelector(".code-label").textContent = t("tv.code");
  panel.querySelector(".code").textContent = fragment.slice(0,4)+" "+fragment.slice(4);
  panel.querySelector(".expires span").textContent = t("tv.remaining");
  status.textContent = "";
  panel.hidden = false;
  timer = setInterval(tick,1000);
}

async function start() {
  try { await setLanguage(tvLanguage(),false); }
  catch { await setLanguage("en",false); }
  document.title = "PSStats Connect";
  window.addEventListener("hashchange",render);
  window.addEventListener("pageshow",render);
  render();
}
start().catch(() => { status.textContent = "PSStats Connect · Unable to load. Please reopen the app."; });
