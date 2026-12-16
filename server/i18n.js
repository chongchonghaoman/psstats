import english from "./locales/en.json" with { type: "json" };

export const languages = Object.freeze({
  en: "English", es: "Español", "pt-BR": "Português (Brasil)", "zh-CN": "简体中文",
  ru: "Русский", ar: "العربية", tr: "Türkçe", id: "Bahasa Indonesia",
  fr: "Français", de: "Deutsch", it: "Italiano", fa: "فارسی"
});
export const languageStorageKey = "ps5stats.language";
export const locale = () => current;
export const direction = code => code === "ar" || code === "fa" ? "rtl" : "ltr";
const supported = code => Object.hasOwn(languages, code) ? code : "en";
const packs = new Map([["en", english]]);
const formatters = new Map();
let current = "en", messages = english, requestVersion = 0;

function loadPack(code) {
  if (!packs.has(code)) {
    const url = new URL("./locales/" + code + ".json?v=social-1", import.meta.url);
    const early = globalThis.psstatsBootLanguage;
    delete globalThis.psstatsBootLanguage;
    const loading = (early?.code === code ? early.response : fetch(url)).then(async response => {
      if (!response?.ok) throw Error("Language file unavailable");
      const pack = await response.json();
      if (!pack["ui.title"] || !pack["ui.language"]) throw Error("Incomplete language file");
      return pack;
    }).catch(error => { packs.delete(code); throw error; });
    packs.set(code, loading);
  }
  return packs.get(code);
}
export async function setLanguage(choice, persist = true) {
  const code = supported(choice), version = ++requestVersion;
  const pack = await loadPack(code);
  if (version !== requestVersion) return false;
  current = code;
  messages = pack;
  formatters.clear();
  document.documentElement.lang = code;
  document.documentElement.dir = direction(code);
  document.title = pack["ui.title"];
  if (persist) {
    try { localStorage.setItem(languageStorageKey, code); } catch {}
  }
  return true;
}
export async function initLanguage() {
  let choice = "en";
  try { choice = supported(localStorage.getItem(languageStorageKey)); } catch {}
  try { return await setLanguage(choice, false); }
  catch (error) {
    if (choice === "en") throw error;
    return setLanguage("en", false);
  }
}
export const hasMessage = key => Object.hasOwn(messages, key);
export function t(key, values = {}) {
  const template = hasMessage(key) ? messages[key] : key;
  return template.replace(/\{(\w+)\}/g, (original, name) => {
    if (!Object.hasOwn(values, name)) return original;
    return typeof values[name] === "number" ? fmtNumber(values[name]) : String(values[name] ?? "");
  });
}
export function languagePicker() {
  // Autonyms stay recognizable even if the player cannot read the active language.
  const options = Object.entries(languages).map(([code, name]) =>
    `<option value="${code}" lang="${code}" dir="${direction(code)}" ${current === code ? "selected" : ""}>${name}</option>`
  ).join("");
  return `<label class="language-picker" for="app-language"><span>${t("ui.language")}</span><select id="app-language" data-language>${options}</select></label><span class="language-status" data-language-status role="status" hidden></span>`;
}
export function appearancePicker(compact = false, theme = document.documentElement.dataset.theme) {
  const choices = [["light", t("ui.light")], ["dark", t("ui.dark")], ["playstation", "PlayStation App"]];
  if (compact) return `<label class="auth-preference"><span>${t("ui.appearance")}</span><select data-appearance>
    ${choices.map(([id, label]) => `<option value="${id}" ${theme === id ? "selected" : ""}>${label}</option>`).join("")}</select></label>`;
  return `<fieldset class="theme-picker"><legend>${t("ui.appearance")}</legend><div class="theme-options">
    ${choices.map(([id, label]) => `<label><input class="visually-hidden" type="radio" name="appearance" data-appearance value="${id}" ${theme === id ? "checked" : ""}>
      <span class="theme-option"><span class="theme-preview preview-${id}" aria-hidden="true"></span><span>${label}</span></span></label>`).join("")}
    </div></fieldset>`;
}
function formatter(kind, options) {
  const key = kind + JSON.stringify(options);
  if (!formatters.has(key)) {
    const language = current === "ar" ? "ar-u-nu-arab" : current;
    formatters.set(key, new Intl[kind](language, options));
  }
  return formatters.get(key);
}
export const fmtNumber = value => formatter("NumberFormat", {}).format(Number(value) || 0);
export const percent = value => formatter("NumberFormat", {style:"percent", maximumFractionDigits:0})
  .format(Math.min(100, Math.max(0, Number(value) || 0)) / 100);
export function duration(seconds, compact = false) {
  const total = Math.max(0, Number(seconds) || 0);
  if (total > 0 && total < 60) return t("ui.underMinute");
  const minutes = Math.floor(total / 60);
  const hours = Math.floor(minutes / 60);
  const parts = [];
  const unit = (n, name) => formatter("NumberFormat", {style:"unit", unit:name, unitDisplay:compact ? "narrow" : "short"}).format(n);
  if (hours) parts.push(unit(hours, "hour"));
  if (!hours || minutes % 60) parts.push(unit(minutes % 60, "minute"));
  return compact ? parts.join(" ") : parts.length === 1 ? parts[0] : formatter("ListFormat", {style:"short", type:"unit"}).format(parts);
}
export function formatDate(value, options = {dateStyle:"medium"}) {
  if (value == null || value === "") return t("ui.noRecord");
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return t("ui.noRecord");
  return formatter("DateTimeFormat", {timeZone:"Asia/Shanghai", ...options, calendar:"gregory"}).format(date);
}
export const stamp = value => formatDate(value, {dateStyle:"medium", timeStyle:"short"});
export const gradeLabel = grade => t(["platinum","gold","silver","bronze"].includes(grade) ? "ui." + grade : "ui.unknownGrade");
