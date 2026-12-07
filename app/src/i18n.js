// Translations. English is the source: every key exists in i18n/en.js; another language may miss
// keys, which then fall back to English. Values are strings with {name} placeholders, or plural
// objects { one, other, ... } chosen by Intl.PluralRules on params.n.
import en from "./i18n/en.js";
import fr from "./i18n/fr.js";
import de from "./i18n/de.js";
import nl from "./i18n/nl.js";
import es from "./i18n/es.js";
import it from "./i18n/it.js";
import zh from "./i18n/zh.js";

export const LANGS = { en: "English", de: "Deutsch", nl: "Nederlands", fr: "Français", es: "Español", it: "Italiano", zh: "简体中文" };
const DICTS = { en, de, nl, fr, es, it, zh };
const LOCALES = { en: "en", de: "de", nl: "nl", fr: "fr", es: "es", it: "it", zh: "zh-CN" };

let lang = "en";
let plurals = null;
const warned = new Set();

// Saved preference if supported, else the browser's first language we have, else English.
export function detectLang(saved) {
  if (saved && saved in LANGS) return saved;
  const prefs = (typeof navigator !== "undefined" && (navigator.languages?.length ? navigator.languages : [navigator.language])) || [];
  for (const l of prefs) {
    const primary = String(l || "").toLowerCase().split(/[-_]/)[0];
    if (primary in LANGS) return primary;
  }
  return "en";
}

export function setLang(code) {
  lang = code in LANGS ? code : "en";
  plurals = null;
  if (typeof document !== "undefined") document.documentElement.lang = locale();
}
export const getLang = () => lang;
export const locale = () => LOCALES[lang] || "en";

// Dates, times and numbers follow the person's region, not only the interface language: the first
// locale of the browser in that language ("fr-CA", "en-GB"…), else the language alone. English without
// a region on a device set to a European time zone gets European habits (en-GB: 24 h, day before month).
// The clock can also be chosen: "auto" (as above; any European time zone means 24 h), "24" or "12".
let clock = "auto";
export const setClock = (c) => { clock = ["24", "12"].includes(c) ? c : "auto"; };
// A region chosen in Settings wins over the browser's ("auto" or a BCP 47 tag such as "fr-CA").
let region = "auto";
export const REGIONS = ["en-US", "en-GB", "en-CA", "en-AU", "en-IE", "fr-FR", "fr-BE", "fr-CA", "fr-CH", "de-DE", "de-AT", "de-CH", "nl-NL", "nl-BE", "es-ES", "es-MX", "es-AR", "it-IT", "it-CH", "zh-CN", "zh-TW"];
export const setRegion = (r) => { region = REGIONS.includes(r) ? r : "auto"; };
export const getRegion = () => region;
const timeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; } };
export function formatLocale() {
  if (region !== "auto") return region;
  const base = LOCALES[lang] || "en";
  const prefs = (typeof navigator !== "undefined" && (navigator.languages?.length ? navigator.languages : [navigator.language])) || [];
  const regional = prefs.find((l) => /[-_]/.test(l || "") && String(l).toLowerCase().split(/[-_]/)[0] === base.split("-")[0]);
  let loc = regional ? String(regional).replace("_", "-") : base;
  if (/^en(-US)?$/i.test(loc) && timeZone().startsWith("Europe/")) loc = "en-GB";
  return loc;
}
export function hourCycle() {
  if (clock === "24") return "h23";
  if (clock === "12") return "h12";
  if (region !== "auto") return undefined; // the chosen region's own habit
  return timeZone().startsWith("Europe/") ? "h23" : undefined;
}

const fill = (s, params) => s.replace(/\{(\w+)\}/g, (m, k) => (params[k] != null ? String(params[k]) : m));

export function t(key, params = {}) {
  const v = DICTS[lang]?.[key] ?? en[key];
  if (v == null) {
    if (!warned.has(key)) { warned.add(key); console.warn(`i18n: missing key ${key}`); }
    return key;
  }
  if (typeof v === "string") return fill(v, params);
  plurals ||= new Intl.PluralRules(locale());
  const s = v[plurals.select(Number(params.n) || 0)] ?? v.other ?? Object.values(v)[0];
  return fill(String(s), params);
}
