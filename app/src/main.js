// Echo (OpenContact) web client UI. Plain DOM, no framework, no build step.
import { Client, decodeInvite, encodeInvite, decodeLinkOffer, b64u, DEFAULT_RELAYS, REACTIONS, isDomain, verifyBotOperator, looksOfficial, EPHEMERAL_TTLS, normIban, ibanOk, PAY_MAX_CENTS } from "./proto.js";
import { openStore } from "./store.js";
import { prepareFile, MAX_FILE_BYTES, avatarPhoto } from "./media.js";
import { t, setLang, getLang, detectLang, locale, LANGS, formatLocale, hourCycle, setClock, setRegion, REGIONS } from "./i18n.js";
import { newVapid, PUSH_FORWARDERS, DIRECT_PUSH_HOSTS, newWebPushKeys, validPushEndpoint } from "./push.js";
import { Calls, RINGTONE_NAMES, DEFAULT_RINGTONE, previewRingtone, GROUP_MAX } from "./call.js";
import { updateSigned } from "./update-sig.js";
import { parseVCards } from "./vcard.js";
import { Scanner, echoFragment, canScan } from "./scan.js";
import { createTransfer, markApk, cancelTransfer, transferState, takeTransfer } from "./transfer.js";

const params = new URLSearchParams(location.search);
const profile = params.get("p") || "default"; // dev only: several identities in one browser
const root = document.getElementById("app");
const INVITE_KEY = `oc-invite-${profile}`;
const LINK_KEY = `oc-link-${profile}`;
const LANG_KEY = "oc-lang"; // copy of the language preference, readable before unlocking (boot.js reads it too)

let client;
let view = { name: "home" };
let social = null; // the Posts tab (web/app/social/), if that folder is there
let relayStatus = [];
let lastSig = ""; // what the screen showed last (render: nothing rebuilt when it is the same)
let notices = [];
const peeks = new Map(); // invite secret -> { entry, started } while an invitation is being looked at

// --- tiny DOM helper ---------------------------------------------------------------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
const fmtTime = (ts) => new Date(ts).toLocaleTimeString(formatLocale(), { hour: "numeric", minute: "2-digit", hourCycle: hourCycle() });
const go = (v) => { view = v; render(); };
const back = (v = { name: "home" }) => h("button", { class: "back icon-btn", "aria-label": t("common.back"), onclick: () => go(v) }, icon("arrow-left"));
const convTitle = (c) => (c.kind === "group" ? c.name : c.label || c.peerName);
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
const canShare = typeof navigator.share === "function";
// The Echo Android app, and the website it comes from (links opened outside the app point there).
const inApp = window.OC_APP === "android";
const androidBrowser = /Android/.test(navigator.userAgent) && !inApp;
const ECHO_WEB = "https://elixirecho.org/app/";
// Where Echo was before (December 2026): links made there still work, and a browser that holds its data
// there hands it over to the app on that same address (a browser's data stays with the site's address).
const OLD_WEB = "https://leag1234.github.io/echo-app/app/";
const onOldWeb = location.href.startsWith(OLD_WEB);
const APP_PACKAGE = "io.github.leag1234.echo";
const APK_URL = new URL("../echo.apk", ECHO_WEB).href;
const STORE_LISTED = false; // the store button appears once the app is in a store (App Lounge, F-Droid)
// Opens the app. With fallback: the APK when the app is not installed (only on a tap: without one,
// Android does not open the app and the browser would start downloading instead).
const appIntent = (query = "", fallback = false) => `intent://elixirecho.org/app/${query}${query && onOldWeb ? "&from=old" : ""}#Intent;scheme=https;package=${APP_PACKAGE};${fallback ? `S.browser_fallback_url=${encodeURIComponent(fallback === true ? APK_URL : fallback)};` : ""}end`;
const mobile = /Android|iPhone|iPad|iPod/.test(navigator.userAgent) || isIOS;
// Some browsers announce the contact picker but cannot open it (the /e/OS browser: "Unable to open a
// contact selector"): after such a failure, remembered on this device, the button is no longer shown.
const pickerBroken = () => { try { return localStorage.getItem("echo-no-picker") === "1"; } catch { return false; } };
const canPickApi = "contacts" in navigator && typeof navigator.contacts?.select === "function";
let canPick = canPickApi && !pickerBroken();
const startedAt = Date.now();
const OFFLINE_AFTER_MS = 15000; // the "Offline" banner: no relay connected for this long
let wokeAt = 0; // last time Echo came back to the front (or the network came back)

// --- icons (Lucide subset in icons/sprite.svg, see tools/icons.py) and the seal -------------------------
const SVGNS = "http://www.w3.org/2000/svg";
function svgUse(id, cls) {
  const u = document.createElementNS(SVGNS, "use");
  u.setAttribute("href", `icons/sprite.svg#${id}`);
  if (cls) u.setAttribute("class", cls);
  return u;
}
function icon(name, cls = "") {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", `i${cls ? ` ${cls}` : ""}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.append(svgUse(name));
  return svg;
}
// The seal: scallop in --seal, envelope in --on-seal (two symbols, each takes its colour from CSS).
function seal(cls = "") {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", `seal${cls ? ` ${cls}` : ""}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.append(svgUse("seal-shape", "seal-bg"), svgUse("seal-mark", "seal-fg"));
  return svg;
}
// Ephemeral messages erased by the protocol: their decrypted files go from memory too.
function onErase(gone) {
  for (const x of gone) {
    const f = x.file?.x;
    if (f && blobUrls.has(f)) { URL.revokeObjectURL(blobUrls.get(f)); blobUrls.delete(f); blobFiles.delete(f); blobLoads.delete(f); waveforms.delete(f); }
  }
}
// The app's logo (the dragonfly icon): welcome, invitations, empty states.
const appLogo = (cls = "") => h("img", { class: `app-logo${cls ? ` ${cls}` : ""}`, src: "img/echo-icon.svg", alt: "", width: 64, height: 64 });
// Prairie theme: one hue per conversation, from a hash of the conversation tag (the same on every
// device of every member), unless chosen on this device. Ignored by the other themes (CSS only).
const HUES = ["cornflower", "poppy", "buttercup", "sage", "lavender", "sea"];
const hashHue = (x) => { let n = 0; for (const ch of String(x || "")) n = (n * 31 + ch.codePointAt(0)) >>> 0; return HUES[n % HUES.length]; };
const hueOf = (c) => (c ? client.prefs.hues?.[c.id] || hashHue(c.tag || c.id) : null);

// --- look and feel: avatars, dates, little moments -------------------------------------------------
const EMOJIS = "😀 😂 🥲 😊 😍 🥰 😘 😉 😎 🤔 😮 😢 😭 😡 🥳 😴 🤗 🙃 👍 👎 👏 🙏 💪 🤝 👋 ✌️ 👀 ❤️ 🧡 💛 💚 💙 💜 🔥 ✨ 🎉 🎂 🎁 ☀️ 🌙 ⭐ 🌈 🍕 ☕ 🍷 ⚽ 🚗 ✈️ 🏠 📷 🎵 ✅ ❌ ❓ 💯".split(" ");
const AVATARS = "🦊 🐻 🐼 🦁 🐸 🐙 🦉 🐝 🌻 🚀 🎸 ☕".split(" ");
const colorIdx = (s) => { let x = 0; for (const ch of String(s || "?")) x = (x * 31 + ch.codePointAt(0)) >>> 0; return x % 8; };
// Sizes: default 52 (list), small 40 (headers, members), big 64 (invitation, profile), huge 96 (group details).
function avatar(name, emoji, { group = false, small = false, big = false, huge = false, verified = false, bot = false, pending = false, hue = null } = {}) {
  const photo = typeof emoji === "string" && emoji.startsWith("data:image/png;base64,"); // a profile photo
  const cls = ["avatar", `av-${colorIdx(name) + 1}`, group && "group", small && "small", big && "big", huge && "huge", emoji && !photo && "emoji", photo && "photo", bot && "bot", pending && "pending", hue && "hued"].filter(Boolean).join(" ");
  const el = h("span", { class: cls, "aria-hidden": "true", "data-hue": hue }, photo ? h("img", { src: emoji, alt: "" }) : emoji || [...(name || "?").trim()][0]?.toUpperCase() || "?");
  const wrap = verified || group ? h("span", { class: `avatar-wrap${small ? " small" : ""}${big ? " big" : ""}${huge ? " huge" : ""}` }, el) : el;
  if (verified) wrap.append(h("span", { class: "verified-dot", title: t("verify.verified") }, icon("check")));
  return wrap;
}
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
function fmtWhen(ts) {
  const now = Date.now();
  if (sameDay(ts, now)) return fmtTime(ts);
  if (sameDay(ts, now - 86400000)) return t("date.yesterdayShort");
  if (now - ts < 6 * 86400000) return new Date(ts).toLocaleDateString(formatLocale(), { weekday: "short" });
  return new Date(ts).toLocaleDateString(formatLocale(), { day: "numeric", month: "short" });
}
// A time to come (scheduled messages): "Today 18:00", "Tomorrow 09:00", "Tue 3 Dec 09:00".
function fmtFuture(ts) {
  const now = Date.now();
  const day = sameDay(ts, now) ? t("date.today") : sameDay(ts, now + 86400000) ? t("date.tomorrow")
    : new Date(ts).toLocaleDateString(formatLocale(), { weekday: "short", day: "numeric", month: "short" });
  return `${day} ${fmtTime(ts)}`;
}
function dayLabel(ts) {
  const now = Date.now();
  if (sameDay(ts, now)) return t("date.today");
  if (sameDay(ts, now - 86400000)) return t("date.yesterday");
  return new Date(ts).toLocaleDateString(formatLocale(), { weekday: "long", day: "numeric", month: "long" });
}
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const buzz = (p) => { try { navigator.vibrate?.(p); } catch {} };
// The seal pressed onto the screen (verify success): quiet, short, a still seal under reduced motion.
function sealMoment() {
  const s = seal("seal-press");
  document.body.append(s);
  setTimeout(() => s.remove(), 1700);
}
function confetti() {
  if (reducedMotion()) return;
  const box = h("div", { class: "confetti", "aria-hidden": "true" });
  for (let i = 0; i < 36; i++) {
    const p = h("span", { class: `piece c${i % 8}` });
    p.style.setProperty("--x", `${Math.round((Math.random() - 0.5) * 340)}px`);
    p.style.setProperty("--y", `${Math.round(-180 - Math.random() * 260)}px`);
    p.style.setProperty("--r", `${Math.round(Math.random() * 720 - 360)}deg`);
    p.style.setProperty("--d", `${(Math.random() * 0.25).toFixed(2)}s`);
    box.append(p);
  }
  document.body.append(box);
  setTimeout(() => box.remove(), 1900);
}
const snippet = (x) => (x?.deleted ? t("chat.deleted") : x?.kind === "dm-invite" ? t("dm.snippet") : x?.poll ? x.poll.q : x?.pay ? t("pay.snippet", { amount: fmtMoney(x.pay.amt) }) : x?.loc ? t("loc.title") : x?.file?.voice ? t("voice.message") : x?.file ? (x.file.mime?.startsWith("image/") ? t("chat.photo") : x.file.mime?.startsWith("video/") ? t("chat.video") : x.file.name) : (x?.text || "").slice(0, 90));
const snippetIcon = (x) => (x?.poll ? "chart-bar" : x?.pay ? "banknote" : x?.loc ? "map-pin" : x?.file?.voice ? "mic" : x?.file ? (x.file.mime?.startsWith("image/") ? "camera" : x.file.mime?.startsWith("video/") ? "camera" : "paperclip") : null);
// State that lives across re-renders (the DOM is rebuilt on every change).
// System lines from proto.js carry a key: shown in the current language (old ones only have text).
const sysText = (m) => (m.key ? t(m.key, m.params) : m.text);
// Errors from store.js / media.js carry a key; others are shown as they are.
const errText = (e) => (e?.key ? t(e.key, e.params) : String(e?.message || e));
const ui = { seen: new Set(), shown: new Set(), celebrated: new Set(), status: new Map(), emoji: false, reply: new Map(), editing: null, sheet: null, atBottom: true, unread: 0 };

// Android app: the system back button goes back inside Echo (menu, then chats), then leaves the app.
window.echoBack = () => {
  if (closeViewer()) return true;
  if (ui.ask) { const a = ui.ask; ui.ask = null; render(); a.resolve(false); return true; } // as "Cancel"
  if (ui.linkAsk) { ui.linkAsk = null; render(); return true; }
  if (ui.sheet) { ui.sheet = null; render(); return true; }
  if (view.name === "home") return false;
  if (view.name === "write" && view.from) { go(view.from); return true; } // back to "To whom?"
  go({ name: "home" });
  return true;
};

// --- invite in the URL fragment ---------------------------------------------------------------
function takeInviteFromUrl() {
  const m = location.hash.match(/[#&]i=([A-Za-z0-9_-]+)/);
  if (m) {
    try { sessionStorage.setItem(INVITE_KEY, m[1]); } catch {}
    history.replaceState(null, "", location.pathname + location.search); // drop the secret from the address bar
  }
  let raw = null;
  try { raw = sessionStorage.getItem(INVITE_KEY); } catch {}
  if (!raw) return null;
  try { return decodeInvite(raw); } catch (e) { notices.push(errText(e)); return null; }
}
const forgetUrlInvite = () => { try { sessionStorage.removeItem(INVITE_KEY); } catch {} };

// Linked-device offer (QR shown by a new device), same handling as invitations.
function takeLinkFromUrl() {
  const m = location.hash.match(/[#&]l=([A-Za-z0-9_-]+)/);
  if (m) {
    try { sessionStorage.setItem(LINK_KEY, m[1]); sessionStorage.setItem(`${LINK_KEY}-h`, /[#&]h=1/.test(location.hash) ? "1" : ""); } catch {}
    history.replaceState(null, "", location.pathname + location.search);
  }
  let raw = null;
  try { raw = sessionStorage.getItem(LINK_KEY); } catch {}
  if (!raw) return null;
  let handoff = false;
  try { handoff = sessionStorage.getItem(`${LINK_KEY}-h`) === "1"; } catch {}
  try { return { ...decodeLinkOffer(raw), handoff }; } catch (e) { notices.push(errText(e)); forgetUrlLink(); return null; }
}
const forgetUrlLink = () => { try { sessionStorage.removeItem(LINK_KEY); } catch {} };
const defaultDeviceLabel = () => (/iPad|Tablet/.test(navigator.userAgent) ? t("link.deviceTablet") : /Android|iPhone|Mobile/.test(navigator.userAgent) ? t("link.devicePhone") : t("link.deviceComputer"));

// Where links sent to others lead: this page, except in the Android app, whose own address
// (https://appassets.androidplatform.net/app/) exists only inside the app.
const shareBase = () => (inApp ? ECHO_WEB : location.origin + location.pathname);
function inviteLink(rec) {
  // The code hash lets the invitee's browser refuse a different (possibly tampered) version.
  const base = shareBase();
  return `${base}#i=${encodeInvite(rec.invite)}${window.OC_CODE_HASH ? `&c=${window.OC_CODE_HASH.slice(0, 24)}` : ""}`;
}

const GSM_CHAR = /[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà]/;
// One character outside the GSM-7 alphabet (ë, ç, an emoji…) turns the whole SMS into Unicode: 70
// characters per part instead of 160. Accents are folded, emoji and symbols dropped. Letters of other
// scripts (Chinese, Greek, Cyrillic…) are kept: without them the text would be gone (Unicode SMS then).
const gsmSafe = (text) => [...text].map((ch) => (GSM_CHAR.test(ch) ? ch : ch.normalize("NFD").replace(/[̀-ͯ]/g, ""))).filter((ch) => GSM_CHAR.test(ch) || /\p{L}/u.test(ch)).join("");
function smsSegments(text) {
  const gsm = /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà]*$/;
  if (gsm.test(text)) return text.length <= 160 ? 1 : Math.ceil(text.length / 153);
  return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
}

// What goes in the SMS / email around the link. The message itself is never in clear there:
// it is encrypted and read by opening the link.
function inviteTexts(rec) {
  const me = client.me.name;
  const link = inviteLink(rec);
  const group = rec.groupConvId ? client.convs.find((c) => c.id === rec.groupConvId)?.name : null;
  const hi = rec.contact?.name ? t("email.helloName", { name: rec.contact.name }) : t("email.hello");
  const mail = (body, sign = "") => `${hi}\n\n${body}\n\n${link}\n\n${t("email.footer")}\n${sign}`;
  // Plain quotes in the SMS texts: « » are outside the GSM-7 alphabet and would turn a 2-part SMS into 5.
  const kind = group ? "group" : rec.outbox?.some((m) => m.status === "link") ? "message" : "chat";
  const p = { me, group };
  return {
    sms: `${gsmSafe(t(`sms.${kind}`, p))} ${link}`,
    subject: t(`email.${kind}Subject`, p),
    mail: mail(t(`email.${kind}Body`, p), kind === "chat" ? me : ""),
  };
}

// A phone number in international form (+33612345678) for wa.me / signal.me, or null when it cannot be
// told: a number written with + or 00 is kept; a national one gets the calling code of the person's region
// (Settings, or the browser's), without the trunk "0" where the country uses one.
const CALLING = { US: [1], CA: [1], GB: [44, 0], AU: [61, 0], IE: [353, 0], FR: [33, 0], BE: [32, 0], CH: [41, 0], DE: [49, 0], AT: [43, 0], NL: [31, 0], ES: [34], MX: [52], AR: [54, 0], IT: [39], CN: [86, 0], TW: [886, 0] };
// A browser set to "fr" alone says no country: its time zone tells it.
const TZ_COUNTRY = { "Europe/Paris": "FR", "Europe/Brussels": "BE", "Europe/Zurich": "CH", "Europe/Berlin": "DE", "Europe/Vienna": "AT", "Europe/Amsterdam": "NL", "Europe/Madrid": "ES", "Europe/Rome": "IT", "Europe/London": "GB", "Europe/Dublin": "IE", "America/Toronto": "CA", "America/Montreal": "CA", "America/Vancouver": "CA", "America/Mexico_City": "MX", "America/Argentina/Buenos_Aires": "AR", "Australia/Sydney": "AU", "Australia/Melbourne": "AU", "Asia/Shanghai": "CN", "Asia/Taipei": "TW" };
const timeZoneName = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; } };
function intlPhone(tel) {
  const raw = String(tel || "").replace(/[^\d+]/g, "");
  if (/^\+\d{7,15}$/.test(raw)) return raw;
  if (/^00\d{7,15}$/.test(raw)) return `+${raw.slice(2)}`;
  if (!/^\d{6,14}$/.test(raw)) return null;
  const cc = CALLING[(formatLocale().split("-")[1] || "").toUpperCase() || TZ_COUNTRY[timeZoneName()]];
  if (!cc) return null;
  const [code, trunk] = cc;
  if (code === 1) return raw.length === 10 ? `+1${raw}` : raw.length === 11 && raw[0] === "1" ? `+${raw}` : null;
  if (trunk === 0) return raw[0] === "0" ? `+${code}${raw.slice(1)}` : null;
  return `+${code}${raw}`;
}

// The SMS or email carrying an invitation's link, ready in the person's app; null when the contact has
// both a number and an address, or neither (then the send screen offers the ways).
function linkHref(rec) {
  const c = rec.contact || {}, txt = inviteTexts(rec);
  if (rec.via === "other" || rec.via === "copy") return null; // another app, chosen in the Share menu: the send screen
  if (rec.via === "wa") return { how: "wa", href: `https://wa.me/${c.tel ? (intlPhone(c.tel) || c.tel).replace(/\D/g, "") : ""}?text=${encodeURIComponent(txt.sms)}` };
  // Signal takes no text: it is copied, to paste in the person's chat.
  if (rec.via === "signal" && c.tel && intlPhone(c.tel)) return { how: "signal", href: `https://signal.me/#p/${intlPhone(c.tel)}`, text: txt.sms };
  const sms = rec.via === "sms" || (!rec.via && c.tel && !c.email), mail = rec.via === "email" || (!rec.via && c.email && !c.tel);
  if (sms) return { how: "sms", href: `sms:${c.tel || ""}${isIOS ? "&" : "?"}body=${encodeURIComponent(txt.sms)}`, text: txt.sms };
  if (mail) return { how: "mail", href: `mailto:${encodeURIComponent(c.email || "")}?subject=${encodeURIComponent(txt.subject)}&body=${encodeURIComponent(txt.mail)}` };
  return null;
}
// Echo cannot send an SMS or email itself (Android refuses the SMS permission to an app installed from
// its APK): the person sends the first message from the app they choose. Coming back to Echo from that
// app counts as sent (see watchReturn); until then the waiting conversation says it has not gone
// ("linkSent: false", set when the invitation is made here).
async function setLinkSent(ids, sent) {
  for (const id of [ids].flat()) { const rec = client.invites.find((i) => i.id === id); if (rec) rec.linkSent = sent; }
  await client.save();
}
// Echo cannot see the SMS (or email, WhatsApp message) go. Once it has opened the app that sends it,
// coming back to Echo (it went to the background, then to the front again) means the person did what
// they went there for: the link counts as sent, without asking. Left without opening that app, or the
// app never opened, the "not sent yet" card stays.
let returnWatch = null; // { ids, away, until }
function watchReturn(ids) { returnWatch = { ids: [ids].flat(), away: false, until: Date.now() + 3600000 }; }
async function backInEcho(force = false) {
  const w = returnWatch;
  if (!w || (!w.away && !force)) return;
  returnWatch = null;
  if (Date.now() > w.until) return;
  await setLinkSent(w.ids, true);
  if (!ui.sheet && !ui.panel) render();
}
const leftEcho = () => { if (returnWatch) returnWatch.away = true; };
document.addEventListener("visibilitychange", () => (document.hidden ? leftEcho() : backInEcho()));
window.addEventListener("blur", leftEcho); // a computer's mail app, a new tab for WhatsApp
window.addEventListener("focus", () => backInEcho());

// --- views: first contact ---------------------------------------------------------------
function renderOnboarding() {
  const input = h("input", { id: "name", autocomplete: "given-name", placeholder: t("welcome.namePlaceholder"), maxlength: 40, required: true });
  const picks = avatarPicker(ui.avatarPick, (a) => { ui.avatarPick = a; });
  const form = h("form", { class: "card", onsubmit: async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    await client.setName(name, ui.avatarPick);
    client.store.persist();
    go(!androidBrowser && contactsWay() && !client.prefs.contactsAsked ? { name: "contactsAsk" } : { name: "home" });
  } },
    h("label", { for: "name" }, t("welcome.nameLabel")),
    input,
    h("p", { class: "label" }, t("welcome.avatarLabel")),
    picks,
    h("button", { class: "primary big", type: "submit" }, t("welcome.start")),
    h("p", { class: "hint" }, t("welcome.nameHint")),
  );
  const other = h("section", { class: "card soft" },
    h("p", {}, t("welcome.otherDevice")),
    h("button", { onclick: () => go({ name: "linknew" }) }, t("welcome.recover")));
  return [
    h("header", { class: "hero welcome" },
      appLogo(),
      h("h1", { class: "t-display" }, t("welcome.title")),
      h("p", { class: "lede" }, t("welcome.lede")),
      h("ul", { class: "perks" },
        h("li", {}, icon("lock"), t("common.e2e")),
        h("li", {}, icon("user-x"), t("welcome.perkNoAccount")),
        inApp || androidBrowser ? null : h("li", {}, icon("package-x"), t("welcome.perkNoInstall")))),
    form,
    other,
  ];
}

// Emoji avatars: updated in place (a re-render would lose what is being typed next to it).
// A camera to take a selfie: the Android app, or a phone's browser (an <input capture> opens it).
const canCamera = () => inApp || mobile;
// A group's picture (photo or emoji, set by its creator), else nothing: the initial.
const groupPic = (c) => (c?.pic?.d ? `data:image/png;base64,${c.pic.d}` : c?.pic?.a || null);
const convPic = (c, peer) => (c?.kind === "group" ? groupPic(c) : peer?.avatar);
// One's own avatar: the photo if there is one, else the emoji (or the initial).
const myAvatar = () => (client.me.photo ? `data:image/png;base64,${client.me.photo}` : client.me.avatar);
function avatarPicker(current, onPick, { none = false } = {}) {
  const box = h("div", { class: "avatar-picks", role: "radiogroup", "aria-label": t("common.avatar") });
  const choices = none ? [null, ...AVATARS] : AVATARS;
  for (const a of choices) {
    const b = h("button", { type: "button", class: `pick${a === current ? " on" : ""}`, role: "radio", "aria-checked": a === current ? "true" : "false", "aria-label": a || t("common.initial"), onclick: () => {
      box.querySelectorAll(".pick").forEach((x) => { x.classList.remove("on"); x.setAttribute("aria-checked", "false"); });
      b.classList.add("on");
      b.setAttribute("aria-checked", "true");
      onPick(a);
    } }, a || "Aa");
    box.append(b);
  }
  return box;
}

// --- attachments ----------------------------------------------------------------------------
const blobUrls = new Map(); // file hash -> object URL of the decrypted file
// file hash -> the decrypted file itself: read from here, never by fetching its object URL (the page's
// Content-Security-Policy has no "blob:" in connect-src, so such a fetch fails in the real app).
const blobFiles = new Map();
const fileBytes = async (f) => { await fileUrl(f); return new Uint8Array(await blobFiles.get(f.x).arrayBuffer()); };
const blobLoads = new Map(); // file hash -> pending load
const fmtSize = (n) => (n > 1048576
  ? t("common.sizeMB", { n: new Intl.NumberFormat(formatLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n / 1048576) })
  : t("common.sizeKB", { n: Math.max(1, Math.round(n / 1024)) }));
function fileUrl(f) {
  if (!blobLoads.has(f.x)) blobLoads.set(f.x, client.loadFile(f).then((bytes) => {
    const blob = new Blob([bytes], { type: f.mime });
    const url = URL.createObjectURL(blob);
    blobUrls.set(f.x, url);
    blobFiles.set(f.x, blob);
    return url;
  }).catch((e) => { blobLoads.delete(f.x); throw e; }));
  return blobLoads.get(f.x);
}

const INLINE_IMAGES = ["image/jpeg", "image/png", "image/webp", "image/gif"]; // never SVG (scripts)
const INLINE_VIDEO = ["video/mp4", "video/webm", "video/quicktime"];

function attachment(m) {
  const f = m.file;
  const note = h("span", { class: "att-note" },
    m.status === "uploading" ? `${t("chat.uploading")}${m.progress ? ` ${Math.round(m.progress * 100)} %` : ""}` : m.status === "failed" && m.error ? m.error : "");
  const ready = f.x && m.status !== "uploading";
  if (INLINE_IMAGES.includes(f.mime)) {
    const img = h("img", { class: "att-img", alt: f.name, src: blobUrls.get(f.x) || f.preview || f.thumb || "", width: f.w, height: f.h });
    const link = h("a", { class: `att-link${m.status === "uploading" ? " uploading" : ""}`, target: "_blank", rel: "noopener", href: blobUrls.get(f.x) || null, "aria-label": t("chat.openPhoto"),
      onclick: (e) => { e.preventDefault(); if (link.href && !link.classList.contains("uploading")) openViewer(f, link.href, "image"); } }, img);
    if (ready && !blobUrls.has(f.x) && f.size <= 8 * 1048576) {
      note.textContent = t("chat.downloading");
      fileUrl(f).then((u) => { img.src = u; link.href = u; note.textContent = ""; }, (e) => { note.textContent = errText(e); });
    }
    return [link, note];
  }
  if (f.mime?.startsWith("audio/")) {
    // Voice messages and audio files: small, fetched right away, played inline.
    const audio = h("audio", { preload: "metadata", src: blobUrls.get(f.x) || null });
    if (ready && !blobUrls.has(f.x) && f.size <= 8 * 1048576) {
      note.textContent = t("chat.downloading");
      fileUrl(f).then((u) => { audio.src = u; note.textContent = ""; }, (e) => { note.textContent = errText(e); });
    }
    return [voicePlayer(f, audio), note];
  }
  const isVideo = INLINE_VIDEO.includes(f.mime);
  // "Open" opens it, in one tap: in the Android app, with the app the person picks (a PDF reader…); on a
  // computer, a document the browser shows (PDF, text) in a new tab; elsewhere, it is saved.
  const open = h("button", { type: "button", class: "button", disabled: !ready, onclick: async (e) => {
    const b = e.currentTarget;
    const viewable = /^(application\/pdf|text\/plain)$/.test(f.mime || "");
    const win = !isVideo && !inApp && !mobile && viewable ? window.open("", "_blank") : null; // at the tap: later, it would be blocked
    if (win) win.opener = null; // the page shown there cannot reach back to Echo
    b.disabled = true;
    note.textContent = t("chat.downloadingDecrypting");
    try {
      const u = await fileUrl(f);
      note.textContent = "";
      if (isVideo) { b.disabled = false; openViewer(f, u, "video"); return; }
      if (inApp && window.EchoAndroid?.fileStart) { await openInApp(f); b.disabled = false; return; }
      if (win) win.location.href = u;
      else { const a = h("a", { href: u, download: f.name }); document.body.append(a); a.click(); a.remove(); }
      b.replaceWith(h("span", { class: "actions" },
        viewable ? h("a", { class: "button", href: u, target: "_blank", rel: "noopener" }, t("common.open")) : null,
        h("a", { class: "button", href: u, download: f.name }, t("chat.saveFile"))));
    } catch (err) { win?.close(); note.textContent = errText(err); b.disabled = false; }
  } }, isVideo ? t("chat.playVideo") : t("common.open"));
  return [h("span", { class: "att-file" }, h("span", { class: "att-name" }, f.name), h("span", { class: "hint" }, fmtSize(f.size))),
    f.x ? open : null, note]; // not uploaded yet (on its way, or failed): nothing to open
}

// A photo or a video, large, over the conversation: "Download" (in the app: "Open with…", the phone's apps),
// closed by a tap beside it, the close button, Escape or Android's back. Kept out of render(): a message
// arriving meanwhile does not restart the video.
let viewerEl = null;
function closeViewer() { if (!viewerEl) return false; viewerEl.querySelector("video")?.pause(); viewerEl.remove(); viewerEl = null; return true; }
function openViewer(f, url, kind) {
  closeViewer();
  const media = kind === "video"
    ? h("video", { class: "viewer-media", src: url, controls: true, autoplay: true, playsinline: true })
    : h("img", { class: "viewer-media", src: url, alt: f.name || "" });
  const save = inApp && window.EchoAndroid?.fileStart
    ? h("button", { type: "button", class: "button", onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { await openInApp(f); } catch (x) { notices.push(errText(x)); render(); } finally { b.disabled = false; } } }, t("viewer.openWith"))
    : h("a", { class: "button", href: url, download: f.name || (kind === "video" ? "video" : "photo") }, t("viewer.download"));
  viewerEl = h("div", { class: "viewer", role: "dialog", "aria-modal": "true", "aria-label": f.name || "",
    onclick: (e) => { if (e.target === viewerEl || e.target.classList.contains("viewer-stage")) closeViewer(); } },
    h("div", { class: "viewer-bar" }, h("span", { class: "viewer-name" }, f.name || ""), save,
      h("button", { type: "button", class: "icon-btn viewer-close", "aria-label": t("common.close"), onclick: closeViewer }, icon("x"))),
    h("div", { class: "viewer-stage" }, media));
  document.body.append(viewerEl);
  viewerEl.querySelector(".viewer-close").focus();
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && viewerEl) { e.stopImmediatePropagation(); closeViewer(); } }, true);

// The Android app: a received file goes, decrypted, to Echo's cache in pieces through the bridge, then
// opens with the app the person picks (MainActivity.fileOpen).
async function openInApp(f) {
  const bytes = await fileBytes(f);
  const A = window.EchoAndroid;
  if (!A.fileStart(f.name || "file")) throw new Error(t("chat.openFailed"));
  const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
  for (let i = 0; i < bytes.length; i += 512 * 1024) {
    if (!A.fileChunk(b64(bytes.subarray(i, i + 512 * 1024)))) throw new Error(t("chat.openFailed"));
    await new Promise((r) => setTimeout(r, 0)); // let the screen breathe on a big file
  }
  A.fileOpen(f.mime || "");
}

// Voice: play button, 32 bars computed from the decoded sound (cached per file), duration.
const waveforms = new Map(); // file hash -> 32 levels 0..1
async function waveform(f, url) {
  if (waveforms.has(f.x)) return waveforms.get(f.x);
  const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const buf = blobFiles.has(f.x) ? await blobFiles.get(f.x).arrayBuffer() : (await fileBytes(f)).buffer;
  const audio = await new Ctx(1, 1, 44100).decodeAudioData(buf);
  const data = audio.getChannelData(0), step = Math.max(1, Math.floor(data.length / 32));
  const levels = Array.from({ length: 32 }, (_, i) => {
    let sum = 0;
    for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j++) sum += data[j] * data[j];
    return Math.sqrt(sum / step);
  });
  const max = Math.max(...levels, 0.0001);
  const out = levels.map((v) => Math.max(0.12, v / max));
  waveforms.set(f.x, out);
  return out;
}
function voicePlayer(f, audio) {
  const bars = h("span", { class: "wave", "aria-hidden": "true" }, Array.from({ length: 32 }, () => h("span", { class: "wbar" })));
  const time = h("span", { class: "t-meta voice-time" }, f.dur ? fmtDur(f.dur) : "");
  const btn = h("button", { type: "button", class: "play", "aria-label": t("voice.play") }, icon("play"));
  const draw = (levels) => [...bars.children].forEach((b, i) => b.style.setProperty("--h", `${Math.round((levels?.[i] ?? 0.3) * 100)}%`));
  draw(waveforms.get(f.x));
  const load = () => { if (audio.src && !waveforms.has(f.x)) waveform(f, audio.src).then(draw).catch(() => {}); };
  audio.addEventListener("loadedmetadata", load);
  if (audio.src) queueMicrotask(load);
  audio.addEventListener("timeupdate", () => {
    const p = audio.duration ? audio.currentTime / audio.duration : 0;
    [...bars.children].forEach((b, i) => b.classList.toggle("played", i / 32 < p));
    time.textContent = fmtDur(audio.currentTime || 0);
  });
  const set = (playing) => { btn.replaceChildren(icon(playing ? "pause" : "play")); btn.setAttribute("aria-label", t(playing ? "voice.pause" : "voice.play")); };
  audio.addEventListener("play", () => set(true));
  audio.addEventListener("pause", () => set(false));
  audio.addEventListener("ended", () => { set(false); time.textContent = f.dur ? fmtDur(f.dur) : ""; [...bars.children].forEach((b) => b.classList.remove("played")); });
  btn.addEventListener("click", (e) => { e.stopPropagation(); if (!audio.src) return; audio.paused ? audio.play() : audio.pause(); });
  return h("span", { class: "att-voice" }, btn, bars, time, audio);
}

function ticks(m) {
  if (m.from !== "me") return null;
  const prev = ui.status.get(m.id);
  ui.status.set(m.id, m.status);
  if (m.status === "other-device") return h("span", { class: "ticks dev" }, ` · ${m.device || t("chat.otherDevice")}`);
  if (m.status === "sending" || m.status === "uploading") return h("span", { class: "ticks sealing", role: "img", "aria-label": t("chat.sending"), title: t("chat.sending") }, icon("seal-ring"));
  if (m.status === "failed") return h("span", { class: "ticks fail", role: "img", "aria-label": t("chat.notSent"), title: m.error || t("chat.notSent") }, icon("triangle-alert"));
  if (m.status === "queued") return h("span", { class: "ticks", role: "img", "aria-label": t("chat.queued"), title: t("chat.queued") }, icon("clock"));
  // The first message of an invitation: read when the link is opened, so not "sent" in the usual sense.
  if (m.status === "link") return h("span", { class: "ticks", role: "img", "aria-label": t("chat.withLink"), title: t("chat.withLink") }, icon("clock"));
  if (m.status === "undelivered") return h("span", { class: "ticks fail", role: "img", "aria-label": t("strict.notDelivered"), title: t("strict.notDelivered") }, icon("triangle-alert"));
  const read = m.delivery === "r", got = read || m.delivery === "d";
  const stamp = (prev === "sending" || prev === "uploading") && !reducedMotion();
  const label = read ? t("chat.read") : got ? t("chat.delivered") : t("chat.sent");
  return h("span", { class: `ticks${read ? " read" : ""}${stamp ? " stamp" : ""}`, role: "img", "aria-label": label, title: label }, icon(got ? "check-check" : "check"));
}

function bubble(m, o = {}) {
  if (m.kind === "system") {
    // The icon replaces the emoji some older system lines start with.
    if (m.bot) return h("li", { class: "system bot-note" }, icon("bot"), h("span", {}, sysText(m).replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, "")));
    if (m.moment) {
      const fresh = !ui.celebrated.has(m.id) && Date.now() - (m.at || m.ts) < 120000;
      if (fresh) {
        ui.celebrated.add(m.id);
        setTimeout(() => { confetti(); buzz([20, 60, 30]); }, 120);
      }
      return h("li", { class: `moment${fresh ? " new" : ""}` }, seal("moment-seal"), h("span", {}, sysText(m)));
    }
    return h("li", { class: "system" }, sysText(m));
  }
  if (m.kind === "group-invite") return renderGroupInviteMsg(m);
  if (m.kind === "dm-invite") return renderDmInviteMsg(m);
  const conv = o.conv;
  const animate = conv && ui.shown.has(conv.id) && !ui.seen.has(m.id) && !reducedMotion();
  const target = m.re && conv ? client.findByRef(conv, m.re) : null;
  const quote = m.re ? h("button", { type: "button", class: "quote", onclick: () => target && scrollToMsg(target.id) },
    h("span", { class: "quote-who" }, target ? (target.from === "me" ? t("chat.you") : target.sender) : ""),
    h("span", { class: "quote-text" }, target ? snippet(target) : t("chat.quoteMissing"))) : null;
  const left = m.eph?.seen ? Math.max(0, m.eph.seen + m.eph.ttl * 1000 - Date.now()) : null;
  const eph = m.eph ? h("span", { class: "eph", title: t("strict.ephemeral") }, icon("timer"), left != null ? fmtLeft(left) : null) : null;
  const meta = h("span", { class: "meta" }, eph, m.edited ? `${t("chat.edited")} · ` : null, fmtTime(m.ts), ticks(m));
  const btns = m.buttons?.length ? h("div", { class: "card-btns" }, m.buttons.map(([label, data]) => h("button", {
    type: "button", class: `card-btn${m.pressed === data ? " on" : ""}`, disabled: m.from === "me" || !conv,
    onclick: (e) => { e.stopPropagation(); e.currentTarget.classList.add("on"); buzz(8); client.press(conv.id, m.id, data); },
  }, label))) : null;
  const content = m.deleted ? [h("span", { class: "text deleted" }, icon("ban"), t(m.from === "me" ? "chat.deletedByYou" : "chat.deleted"))]
    : m.poll && conv ? [pollView(conv, m)] : m.pay && conv ? [payView(conv, m)] : m.loc ? [locView(conv, m)]
    : m.file ? [attachment(m), m.text ? h("span", { class: "caption" }, linkify(m.text)) : null] : [h("span", { class: "text" }, richText(o.group ? conv : null, m.text))];
  // In a group, the sender's name heads their first bubble (inside it, as in other messaging apps).
  const who = o.group && m.from === "peer" && o.first ? senderName(conv, m) : null;
  const fw = m.fw && !m.deleted ? h("span", { class: "fw t-label" }, icon("forward", "inline"), t("chat.forwarded")) : null;
  const box = h("div", { class: `bubble${m.file ? " media" : ""}${m.mentionsMe ? " mentions-me" : ""}${m.deleted ? " deleted" : ""}${ui.editing?.msgId === m.id ? " editing" : ""}` }, who, fw, quote, ...content, btns, meta);
  // A long press (right click on a computer) opens the message's actions; a deleted message keeps
  // only "Delete for me".
  const actionable = conv && (client.refOf(conv, m) || m.from === "me");
  const reactable = actionable && !m.deleted && client.refOf(conv, m);
  let timer = null;
  const cancel = () => { clearTimeout(timer); timer = null; };
  if (actionable) {
    box.addEventListener("contextmenu", (e) => { e.preventDefault(); openSheet(conv, m); });
    // The text is not selectable on a touch screen (the sheet has "Copy"); a selection the browser
    // starts anyway goes away when the sheet opens.
    box.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse") timer = setTimeout(() => { getSelection()?.removeAllRanges(); openSheet(conv, m); }, 450); });
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) box.addEventListener(ev, cancel);
  }
  if (reactable) {
    box.addEventListener("dblclick", (e) => { e.preventDefault(); box.classList.remove("pop"); void box.offsetWidth; box.classList.add("pop"); client.react(conv.id, m.id, "❤️"); });
    // Swiping a message to the right answers it (as in other messaging apps); a vertical move scrolls.
    let sx = null, sy = 0, dx = 0, swiping = false;
    box.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse") { sx = e.clientX; sy = e.clientY; dx = 0; swiping = false; } });
    box.addEventListener("pointermove", (e) => {
      if (sx == null) return;
      const mx = e.clientX - sx, my = e.clientY - sy;
      if (!swiping && Math.abs(my) > 10 && Math.abs(my) > Math.abs(mx)) { sx = null; return; }
      if (!swiping && mx > 12 && mx > Math.abs(my)) { swiping = true; cancel(); li.classList.add("swiping"); }
      if (swiping) { dx = Math.max(0, Math.min(mx, 80)); li.style.transform = `translateX(${dx}px)`; li.classList.toggle("swipe-ready", dx > 56); }
    });
    const endSwipe = () => {
      if (swiping) {
        li.style.transform = "";
        li.classList.remove("swiping", "swipe-ready");
        if (dx > 56) replyTo(conv, m);
      }
      sx = null; swiping = false;
    };
    box.addEventListener("pointerup", endSwipe);
    box.addEventListener("pointercancel", endSwipe);
  }
  const reactions = m.reactions && conv ? h("div", { class: "reactions" }, Object.entries(m.reactions).map(([e, who]) =>
    h("button", { type: "button", class: `reaction${who.includes(conv.myPerson) ? " mine" : ""}`, "aria-label": `${e} ${who.length}`, onclick: () => client.react(conv.id, m.id, e) },
      e, who.length > 1 ? h("span", { class: "n" }, who.length) : null))) : null;
  const failed = m.from === "me" && m.status === "undelivered" && conv
    ? h("button", { type: "button", class: "failed-note link t-label", onclick: () => client.resend(conv.id, m.id) }, icon("rotate-ccw"), t("strict.undelivered", { name: convTitle(conv) }))
    : m.from === "me" && m.status === "failed" && m.file && !m.file.x && conv // an upload that failed: send it again
      ? h("button", { type: "button", class: "failed-note link t-label", onclick: async (e) => {
        e.currentTarget.disabled = true;
        if (!(await client.retryFile(conv.id, m.id))) { notices.push(t("chat.retryGone")); render(); }
      } }, icon("rotate-ccw"), t("chat.notSentRetry"))
    : m.from === "me" && m.status === "failed" ? h("span", { class: "failed-note t-label" }, icon("triangle-alert"), t("chat.notSentRetry")) : null;
  // A computer: "Reply" and "More" (the actions: edit, delete…) next to the message under the mouse.
  const hover = actionable ? h("span", { class: "msg-hover" },
    reactable ? h("button", { type: "button", class: "icon-btn", "aria-label": t("chat.reply"), title: t("chat.reply"), onclick: () => replyTo(conv, m) }, icon("reply")) : null,
    h("button", { type: "button", class: "icon-btn", "aria-label": t("chat.more"), title: t("chat.more"), onclick: () => openSheet(conv, m) }, icon("ellipsis"))) : null;
  const li = h("li", { class: `msg ${m.from}${o.first ? " first" : ""}${o.last ? " last" : ""}${animate ? " appear" : ""}${actionable ? " side-tap" : ""}${ui.sheet?.msgId === m.id ? " menu-on" : ""}`, "data-id": m.id },
    reactable ? h("span", { class: "swipe-hint", "aria-hidden": "true" }, icon("reply")) : null, box, reactions, failed, hover);
  // On a touch screen, a tap in the empty space beside a message opens its actions at once
  // (the row's ::before covers that space; see .side-tap in app.css).
  if (actionable) li.addEventListener("click", (e) => {
    if (e.target !== li) return;
    const r = li.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right) { buzz(8); openSheet(conv, m); }
  });
  return li;
}
function replyTo(conv, m) {
  ui.reply.set(conv.id, m.id);
  buzz(10);
  render();
  setTimeout(() => document.getElementById("msg")?.focus(), 50);
}

// "@Name" of a group member, set off in the text.
function withMentions(conv, text) {
  const names = (conv.people || []).map((p) => p.name).filter(Boolean).sort((a, b) => b.length - a.length);
  if (!names.length || !text?.includes("@")) return text;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`@(?:${names.map(esc).join("|")})(?![\\p{L}\\p{N}])`, "gu");
  const out = [];
  let last = 0;
  for (const mt of text.matchAll(re)) { out.push(text.slice(last, mt.index), h("span", { class: "mention" }, mt[0])); last = mt.index + mt[0].length; }
  out.push(text.slice(last));
  return out;
}

// Links in a message: http(s) and www. addresses become clickable. No preview is ever fetched (it would
// tell the site who reads the conversation, and when).
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
const countOf = (s, ch) => s.split(ch).length - 1;
function linkify(text) {
  if (typeof text !== "string" || !/https?:\/\/|www\./i.test(text)) return [text];
  const out = [];
  let last = 0;
  for (const mt of text.matchAll(URL_RE)) {
    let u = mt[0];
    // Punctuation after an address belongs to the sentence; a closing bracket only if it opens nowhere.
    while (/[.,;:!?'"»”’)\]}*]$/.test(u)) {
      const ch = u.at(-1);
      if (ch === ")" && countOf(u, "(") >= countOf(u, ")")) break;
      if (ch === "]" && countOf(u, "[") >= countOf(u, "]")) break;
      u = u.slice(0, -1);
    }
    let url;
    try { url = new URL(/^www\./i.test(u) ? `https://${u}` : u); } catch { continue; }
    if (!/^https?:$/.test(url.protocol) || !url.hostname.includes(".")) continue;
    out.push(text.slice(last, mt.index), h("a", { class: "msg-link", href: url.href, target: "_blank", rel: "noopener noreferrer nofollow", onclick: (e) => openLink(e, url) }, u));
    last = mt.index + u.length;
  }
  out.push(text.slice(last));
  return out;
}
const richText = (conv, text) => [conv ? withMentions(conv, text) : text].flat().flatMap((p) => (typeof p === "string" ? linkify(p) : [p]));
// An Echo link opens here. A name written with letters of other alphabets (which can imitate a known
// site: "аpple.com" with a Cyrillic "а") and, in Tor mode, any link (the site would see this address) ask first.
function openLink(e, url) {
  e.stopPropagation();
  const frag = url.host === location.host || url.hostname === "elixirecho.org" ? echoFragment(url.hash) : null;
  if (frag) { e.preventDefault(); view = { name: "home" }; location.hash = frag; return; }
  const idn = url.hostname.split(".").some((l) => l.startsWith("xn--"));
  if (idn || client.tor) { e.preventDefault(); ui.linkAsk = { href: url.href, host: url.hostname, idn, tor: client.tor }; render(); }
}
// A question before an action, in Echo's own sheet: window.confirm shows the page's address above the
// question, which in the Android app is an internal one ("appassets.androidplatform.net").
function ask({ title, lines = [], ok, danger = false }) {
  return new Promise((resolve) => { ui.ask = { title, lines, ok, danger, resolve }; render(); });
}
function renderAsk() {
  const a = ui.ask;
  if (!a) return null;
  const done = (yes) => { ui.ask = null; render(); a.resolve(yes); };
  return h("div", { class: "sheet-backdrop", onclick: (e) => { if (e.target === e.currentTarget) done(false); } },
    h("div", { class: "sheet ask", role: "alertdialog", "aria-label": a.title },
      h("p", { class: "ask-title" }, a.title),
      a.lines.map((l) => h("p", { class: "ask-line" }, l)),
      h("button", { type: "button", class: `primary ask-ok${a.danger ? " ask-danger" : ""}`, onclick: () => done(true) }, a.ok),
      h("button", { type: "button", class: "muted", onclick: () => done(false) }, t("common.cancel"))));
}
function renderLinkAsk() {
  const a = ui.linkAsk;
  if (!a) return null;
  const close = () => { ui.linkAsk = null; render(); };
  const openIt = () => { h("a", { href: a.href, target: "_blank", rel: "noopener noreferrer nofollow" }).click(); close(); };
  return h("div", { class: "sheet-backdrop", onclick: (e) => { if (e.target === e.currentTarget) close(); } },
    h("div", { class: "sheet link-ask", role: "dialog", "aria-label": t("url.title") },
      h("p", { class: "sheet-preview" }, t("url.title")),
      h("p", { class: "link-host" }, a.host),
      a.idn ? h("p", { class: "pay-alert" }, icon("triangle-alert", "inline"), t("url.idn")) : null,
      a.tor ? h("p", { class: "sheet-note" }, icon("shield", "inline"), t("url.tor")) : null,
      h("button", { type: "button", onclick: openIt }, icon("external-link"), t("url.open")),
      h("button", { type: "button", class: "muted", onclick: close }, t("common.cancel"))));
}

// The sender's name above their messages in a group: a tap opens their page.
function senderName(conv, m) {
  const who = conv ? Object.values(conv.memberByIndex || {}).find((x) => m.uid?.startsWith(`${x.key}:`)) : null;
  const tag = who?.bot ? botTag() : null;
  if (!who || who.bot) return h("span", { class: `sender t${colorIdx(m.sender)}` }, m.sender, tag);
  return h("button", { type: "button", class: `sender link-like t${colorIdx(m.sender)}`, "aria-label": t("member.open", { name: m.sender }),
    onclick: () => go({ name: "member", id: conv.id, person: who.person }) }, m.sender);
}

function scrollToMsg(id) {
  const el = document.querySelector(`li[data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  el.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "center" });
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 1200);
}

// --- polls, location, send later, voice ------------------------------------------------------------
// Time left before an ephemeral message disappears: "4 min", "35 s".
const fmtLeft = (ms) => (ms >= 60000 ? t("strict.leftMin", { n: Math.ceil(ms / 60000) }) : t("strict.leftSec", { n: Math.ceil(ms / 1000) }));
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const canRecord = typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

// A poll: tap an option to vote (again to remove; several if allowed). Results are live.
function pollView(conv, m) {
  const p = m.poll;
  const mine = p.votes?.[conv.myPerson] || [];
  const counts = p.opts.map((_, i) => Object.values(p.votes || {}).filter((v) => v.includes(i)).length);
  const voters = Object.keys(p.votes || {}).length;
  const total = Math.max(1, voters);
  // Results show once you have voted, or when the poll is closed (no herding before choosing).
  const reveal = p.closed || mine.length > 0;
  const author = m.from === "me" ? t("chat.you") : m.sender;
  const best = Math.max(...counts);
  const winners = p.opts.filter((_, i) => counts[i] === best && best > 0);
  return h("div", { class: "poll" },
    h("p", { class: "poll-head t-label" }, icon("chart-bar"), t("poll.from", { name: author }), " · ", p.multi ? t("poll.multiShort") : t("poll.singleShort")),
    h("p", { class: "poll-q t-title-m" }, p.q),
    h("div", { class: "poll-opts", role: p.multi ? "group" : "radiogroup", "aria-label": p.q }, p.opts.map((o, i) => {
      const bar = h("span", { class: "poll-bar", "aria-hidden": "true" });
      bar.style.setProperty("--w", reveal ? `${Math.round((counts[i] / total) * 100)}%` : "0%");
      const on = mine.includes(i);
      return h("button", { type: "button", class: `poll-opt${on ? " on" : ""}`, disabled: p.closed, role: p.multi ? "checkbox" : "radio", "aria-checked": on ? "true" : "false",
        onclick: (e) => {
          e.stopPropagation();
          const next = p.multi ? (on ? mine.filter((x) => x !== i) : [...mine, i]) : (on ? [] : [i]);
          buzz(8);
          client.vote(conv.id, m.id, next);
        } }, bar, h("span", { class: `poll-mark${p.multi ? " multi" : ""}`, "aria-hidden": "true" }, on ? icon("check") : null), h("span", { class: "poll-label" }, o), reveal ? h("span", { class: "poll-count" }, counts[i]) : null);
    })),
    h("p", { class: "poll-foot t-label" }, p.closed
      ? (winners.length === 1 ? t("poll.closedWon", { option: winners[0] }) : t("poll.closed"))
      : [t("poll.voters", { n: voters }), " · ", t("poll.visible")],
      m.from === "me" && !m.uid && !p.closed ? h("button", { type: "button", class: "link", onclick: (e) => { e.stopPropagation(); client.closePoll(conv.id, m.id); } }, t("poll.close")) : null));
}

// --- payment requests (euros) ------------------------------------------------------------------
const fmtMoney = (cents) => new Intl.NumberFormat(formatLocale(), { style: "currency", currency: "EUR" }).format(cents / 100);
const groupIban = (iban) => iban.replace(/(.{4})(?=.)/g, "$1 ");
// "12", "12,5", "12.50", "1 234,56", "1.234,56", "1,234.56" → cents; null if not an amount.
function parseCents(v) {
  let s = String(v || "").replace(/[\s\u00A0\u202F€]/g, "");
  if (!/^\d[\d.,]*$/.test(s)) return null;
  const last = Math.max(s.lastIndexOf(","), s.lastIndexOf("."));
  const dec = last >= 0 && s.length - last - 1 <= 2 ? s.slice(last + 1) : "";
  const int = (last >= 0 && s.length - last - 1 <= 2 ? s.slice(0, last) : s).replace(/[.,]/g, "");
  if (!/^\d+$/.test(int) || int.length > 9) return null;
  const c = Number(int) * 100 + Number(dec.padEnd(2, "0") || 0);
  return c >= 1 && c <= PAY_MAX_CENTS ? c : null;
}
// The EPC QR code ("girocode", SEPA credit transfer, EPC069-12 v2): banking apps fill in the transfer.
function epcText(p) {
  const amount = `EUR${Math.floor(p.amt / 100)}.${String(p.amt % 100).padStart(2, "0")}`;
  const lines = ["BCD", "002", "1", "SCT", "", p.name, p.iban, amount, "", "", p.why || ""];
  while (lines.at(-1) === "") lines.pop();
  return lines.join("\n");
}
const copyText = async (text, btn) => {
  try { await navigator.clipboard.writeText(text); } catch { return; }
  buzz(8);
  if (btn) { const was = btn.textContent; btn.textContent = t("pay.copied"); btn.classList.add("on"); setTimeout(() => { btn.textContent = was; btn.classList.remove("on"); }, 1500); }
};
// A request card. The payer copies the details or scans the QR code from another device, pays in their
// own banking app, then may say "I paid" (their word: Echo sees no bank). The requester settles or cancels.
function payView(conv, m) {
  const p = m.pay;
  const mineReq = m.from === "me";
  // Who else said they paid (this device's own word is on its button).
  const paidBy = Object.keys(p.paid || {}).filter((k) => k !== conv.myPerson);
  const iPaid = !!p.paid?.[conv.myPerson];
  const names = paidBy.map((k) => Object.values(conv.memberByIndex || {}).find((x) => x.person === k)?.name || "?");
  const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };
  const line = (label, value) => t("pay.copyLine", { label, value });
  const all = [line(t("pay.payee"), p.name), line("IBAN", groupIban(p.iban)), line(t("pay.amountLabel"), fmtMoney(p.amt)), p.why ? line(t("pay.reason"), p.why) : null].filter(Boolean).join("\n");
  return h("div", { class: `pay${p.st ? ` closed ${p.st}` : ""}` },
    h("p", { class: "pay-head t-label" }, icon("banknote"), mineReq ? t("pay.fromMe") : t("pay.from", { name: m.sender })),
    h("p", { class: "pay-amount" }, fmtMoney(p.amt)),
    p.why ? h("p", { class: "pay-why" }, p.why) : null,
    p.changed && !p.st ? h("p", { class: "pay-alert", role: "alert" }, icon("triangle-alert", "inline"), t("pay.changed", { name: m.sender, last: p.changed })) : null,
    h("dl", { class: "pay-details" },
      h("dt", {}, t("pay.payee")), h("dd", {}, p.name),
      h("dt", {}, "IBAN"), h("dd", { class: "pay-iban" }, h("span", { class: "num" }, groupIban(p.iban)),
        h("button", { type: "button", class: "icon-btn small", "aria-label": t("pay.copyIban"), title: t("pay.copyIban"), onclick: stop((e) => copyText(p.iban, null)) }, icon("copy")))),
    p.st ? null : h("div", { class: "pay-actions" },
      h("button", { type: "button", class: "pay-btn", onclick: stop((e) => copyText(all, e.currentTarget)) }, t("pay.copyAll")),
      h("button", { type: "button", class: "pay-btn", onclick: stop(() => { ui.panel = { kind: "payqr", convId: conv.id, msgId: m.id }; render(); }) }, icon("qr-code"), t("pay.qr")),
      mineReq ? null : h("button", { type: "button", class: `pay-btn paid${iPaid ? " on" : ""}`, "aria-pressed": iPaid ? "true" : "false",
        onclick: stop(() => { buzz(8); client.markPaid(conv.id, m.id, !iPaid); }) }, icon("check"), t(iPaid ? "pay.youPaid" : "pay.iPaid"))),
    h("p", { class: "pay-foot t-label" },
      p.st === "done" ? [icon("check-check", "inline"), t("pay.settled")] : p.st === "cancel" ? t("pay.cancelled")
        : paidBy.length ? (conv.kind === "group" ? t("pay.paidBy", { n: paidBy.length, names: names.join(", ") }) : t("pay.paidOne", { name: names[0] }))
        : t("pay.safe"),
      mineReq && !m.uid && !p.st ? h("span", { class: "pay-own" },
        h("button", { type: "button", class: "link", onclick: stop(() => client.closePay(conv.id, m.id, "done")) }, t("pay.markSettled")),
        h("button", { type: "button", class: "link danger", onclick: stop(() => client.closePay(conv.id, m.id, "cancel")) }, t("pay.cancel"))) : null));
}

// A shared position: no map tiles are loaded (they would tell a map server where you are); the
// "Open in Maps" button does that only when tapped.
function locView(conv, m) {
  const L = m.loc;
  const live = L.until && L.until > Date.now();
  const url = /Android/.test(navigator.userAgent) ? `geo:${L.lat},${L.lon}?q=${L.lat},${L.lon}`
    : isIOS ? `https://maps.apple.com/?ll=${L.lat},${L.lon}&q=${encodeURIComponent(t("loc.title"))}`
    : `https://www.openstreetmap.org/?mlat=${L.lat}&mlon=${L.lon}#map=16/${L.lat}/${L.lon}`;
  const left = live ? Math.max(1, Math.round((L.until - Date.now()) / 60000)) : 0;
  return h("div", { class: "loc" },
    h("div", { class: `loc-map${live ? " live" : ""}`, "aria-hidden": "true" }, mapArt(L.lat, L.lon), h("span", { class: "loc-pin" }, icon("map-pin"))),
    h("div", { class: "loc-body" },
      h("p", { class: "loc-title t-title-s" }, live ? [h("span", { class: "live-dot" }), t("loc.liveLeft", { n: left })] : t("loc.title")),
      h("p", { class: "t-label muted" }, `${L.lat.toFixed(5)}, ${L.lon.toFixed(5)}${L.acc ? ` · ±${L.acc} m` : ""}${L.updated ? ` · ${t("loc.updated", { time: fmtTime(L.updated) })}` : ""}`),
      h("div", { class: "loc-actions" },
        h("a", { class: "link", href: url, target: "_blank", rel: "noopener noreferrer" }, t("loc.open")),
        conv && m.from === "me" && !m.uid && live ? h("button", { type: "button", class: "link danger", onclick: (e) => { e.stopPropagation(); stopLive(conv.id, m.id); } }, t("loc.stop")) : null)));
}

// A stylised map drawn here (soft blocks, no tiles): the same place always gets the same drawing.
function mapArt(lat, lon) {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("viewBox", "0 0 280 140");
  svg.setAttribute("preserveAspectRatio", "xMidYMid slice");
  svg.setAttribute("class", "map-art");
  let seed = Math.abs(Math.round(lat * 1e4) * 31 + Math.round(lon * 1e4)) || 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 14; i++) {
    const r = document.createElementNS(SVGNS, "rect");
    const w = 30 + rnd() * 70, hh = 18 + rnd() * 40;
    r.setAttribute("x", (rnd() * 280 - 20).toFixed(0)); r.setAttribute("y", (rnd() * 140 - 10).toFixed(0));
    r.setAttribute("width", w.toFixed(0)); r.setAttribute("height", hh.toFixed(0)); r.setAttribute("rx", "8");
    r.setAttribute("class", i % 3 ? "blk" : "blk2");
    svg.append(r);
  }
  return svg;
}

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error(t("loc.denied")));
    navigator.geolocation.getCurrentPosition((p) => resolve(p.coords), () => reject(new Error(t("loc.denied"))), { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
  });
}
// Live location: this app sends an update every 20 s at most while it is open, until the end time.
const liveWatches = new Map(); // message id -> { watch, last }
function startLive(convId, msgId, until) {
  if (liveWatches.has(msgId) || !navigator.geolocation || until <= Date.now()) return;
  const st = { last: Date.now(), watch: null };
  st.watch = navigator.geolocation.watchPosition((p) => {
    if (Date.now() > until) return stopLive(convId, msgId, true);
    if (Date.now() - st.last < 20000) return;
    st.last = Date.now();
    client.updateLocation(convId, msgId, { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy });
  }, () => {}, { enableHighAccuracy: true, maximumAge: 10000 });
  liveWatches.set(msgId, st);
  setTimeout(() => stopLive(convId, msgId, true), until - Date.now() + 1000);
}
function stopLive(convId, msgId, expired = false) {
  const st = liveWatches.get(msgId);
  if (st) navigator.geolocation.clearWatch(st.watch);
  liveWatches.delete(msgId);
  if (!expired) client.updateLocation(convId, msgId, { stop: true });
}
function resumeLive() {
  for (const c of client.convs) for (const m of c.messages) if (m.loc && m.from === "me" && !m.uid && m.loc.until > Date.now()) startLive(c.id, m.id, m.loc.until);
}

// Messages written to be sent later, shown at the end of the chat until they go.
function scheduledItems(conv) {
  return (conv.scheduled || []).map((s) => h("li", { class: "msg me last scheduled" },
    h("div", { class: "bubble" }, h("span", { class: "text" }, s.text),
      h("span", { class: "meta" }, icon("calendar-clock"), t("later.scheduledFor", { when: fmtFuture(s.at) })),
      h("div", { class: "card-btns" },
        h("button", { type: "button", class: "card-btn", onclick: () => client.sendScheduledNow(conv.id, s.id) }, t("later.sendNow")),
        h("button", { type: "button", class: "card-btn", onclick: () => client.cancelScheduled(conv.id, s.id) }, t("later.cancel"))))));
}

// Voice messages: tap the microphone, talk, then send or cancel.
async function startRecording(conv) {
  if (!conv || ui.rec) return;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { notices.push(t("voice.denied")); return render(); }
  const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"].find((x) => MediaRecorder.isTypeSupported?.(x)) || "";
  const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.start(250);
  ui.rec = { convId: conv.id, rec, stream, chunks, start: Date.now(), timer: setInterval(() => {
    const el = document.getElementById("rectime");
    if (el) el.textContent = fmtDur((Date.now() - ui.rec.start) / 1000);
    if (Date.now() - ui.rec.start > 5 * 60000) stopRecording(true); // 5 minutes at most
  }, 250) };
  buzz(15);
  render();
}
async function stopRecording(send) {
  const r = ui.rec;
  if (!r) return;
  ui.rec = null;
  clearInterval(r.timer);
  const done = new Promise((res) => { r.rec.onstop = res; });
  r.rec.stop();
  await done;
  r.stream.getTracks().forEach((tr) => tr.stop());
  render();
  if (!send || !r.chunks.length) return;
  const blob = new Blob(r.chunks, { type: r.rec.mimeType || "audio/webm" });
  const mime = blob.type.startsWith("audio/mp4") ? "audio/mp4" : "audio/webm";
  const dur = Math.round((Date.now() - r.start) / 1000);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  await client.sendFile(r.convId, { bytes, name: `voice-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${mime === "audio/mp4" ? "m4a" : "webm"}`, mime, dur, voice: true }, "");
}
function recordingBar() {
  return h("div", { class: "recording", role: "status" },
    h("span", { class: "rec-dot", "aria-hidden": "true" }),
    h("span", { class: "rec-label" }, t("voice.recording")),
    h("span", { id: "rectime", class: "rec-time" }, fmtDur((Date.now() - (ui.rec?.start || Date.now())) / 1000)),
    h("button", { type: "button", class: "icon-btn", "aria-label": t("voice.cancel"), onclick: () => stopRecording(false) }, icon("x")),
    h("button", { type: "button", class: "send has-text", "aria-label": t("voice.send"), onclick: () => stopRecording(true) }, icon("send-horizontal")));
}

// Bottom panels: the "+" menu, a new poll, sharing a position, sending later.
// --- views: scan a QR code (an invitation, or a new device to link) ------------------------------
let scan = null; // { video, scanner, state: "starting" | "on" | "denied" | "nodecoder" | "error", wrong }
function stopScan() { scan?.scanner.stop(); scan = null; }
function openScanned(text) {
  const frag = echoFragment(text);
  if (!frag) return false;
  stopScan();
  buzz(20);
  view = { name: "home" };
  location.hash = frag; // handled like a link opened from outside (hashchange)
  return true;
}
function renderScan() {
  if (!scan) {
    // The same video element is kept across re-renders: the stream keeps playing.
    const video = document.createElement("video");
    video.className = "scan-video";
    video.muted = true;
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    scan = { video, state: "starting", wrong: false };
    const mine = scan;
    scan.scanner = new Scanner((text) => {
      if (openScanned(text)) return true;
      if (scan === mine && !mine.wrong) { mine.wrong = true; render(); }
      return false;
    });
    scan.scanner.start(video).then(() => { if (scan === mine) { mine.state = "on"; render(); } }, (e) => {
      if (scan !== mine) return;
      mine.state = e?.key === "scan.noDecoder" ? "nodecoder" : /NotAllowed|Security/.test(e?.name || "") ? "denied" : "error";
      mine.scanner.stop();
      render();
    });
  }
  const failed = ["denied", "nodecoder", "error"].includes(scan.state);
  const paste = h("input", { id: "scanpaste", type: "text", inputmode: "url", autocomplete: "off", placeholder: "https://…" });
  const pasteNote = h("p", { class: "warn", role: "status", hidden: true }, t("scan.notEcho"));
  return [
    h("header", { class: "bar" }, back(), h("h1", {}, t("scan.title"))),
    failed
      ? h("p", { class: "notice" }, t(scan.state === "denied" ? "scan.denied" : scan.state === "nodecoder" ? "scan.noDecoder" : "scan.error"))
      : h("div", { class: "scan-frame" }, scan.video, h("span", { class: "scan-aim", "aria-hidden": "true" })),
    failed ? null : h("p", { class: scan.wrong ? "warn" : "hint", role: "status" },
      scan.wrong ? t("scan.notEcho") : scan.state === "starting" ? t("scan.starting") : t("scan.aim")),
    h("details", { class: "known", open: failed },
      h("summary", {}, icon("chevron-right", "inline chev"), t("scan.pasteLabel")),
      h("form", { class: "scan-paste", onsubmit: (e) => {
        e.preventDefault();
        if (!openScanned(paste.value)) pasteNote.hidden = false;
      } }, paste, h("button", { type: "submit" }, t("scan.open"))),
      pasteNote),
  ];
}

function renderPanel() {
  const p = ui.panel;
  if (!p) { ui.panelShown = false; return null; }
  const conv = client.convs.find((c) => c.id === p.convId);
  if (!conv) { ui.panel = null; return null; }
  const close = () => { ui.panel = null; ui.panelShown = false; render(); };
  const open = (kind, extra = {}) => { ui.panel = { kind, convId: conv.id, ...extra }; render(); };
  const still = ui.panelShown; // already on screen: switching content must not replay the slide-in
  ui.panelShown = true;
  let body;
  if (p.kind === "attach") {
    // camera: the camera app at once (<input capture>: phones' browsers, and MainActivity.takePhoto in the app).
    const pick = (accept, camera = false) => {
      const el = document.getElementById("filepick"); ui.panel = null;
      window.EchoAndroid?.frontCamera?.(false); // the back camera, here
      if (el) { el.accept = accept; if (camera) el.setAttribute("capture", "environment"); else el.removeAttribute("capture"); el.click(); }
      render();
    };
    const tile = (ic, label, onclick) => h("button", { type: "button", class: "tile", onclick }, h("span", { class: "tile-icon" }, icon(ic)), h("span", { class: "t-label" }, label));
    body = [
      h("p", { class: "panel-title t-title-m" }, t("chat.attach")),
      filesOffTor() ? h("p", { class: "hint" }, icon("shield", "inline"), t("tor.filesOff")) : null,
      h("div", { class: "tiles" },
        filesOffTor() || !(mobile || inApp) ? null : tile("camera", t("attach.camera"), () => pick("image/*", true)),
        filesOffTor() ? null : tile("image", t("attach.media"), () => pick("image/*,video/*")),
        filesOffTor() ? null : tile("file", t("attach.document"), () => pick("")),
        tile("chart-bar", t("attach.poll"), () => open("poll", { n: 2 })),
        tile("map-pin", t("attach.location"), () => open("location")),
        tile("banknote", t("attach.pay"), () => open("pay")),
        tile("calendar-clock", t("attach.later"), () => open("later", { text: document.getElementById("msg")?.value.trim() || "" }))),
    ];
  } else if (p.kind === "poll") {
    const q = h("input", { id: "pq", maxlength: 300, placeholder: t("poll.questionPlaceholder"), "aria-label": t("poll.question") });
    const opts = Array.from({ length: p.n }, (_, i) => h("input", { id: `po${i}`, maxlength: 80, placeholder: t("poll.option", { n: i + 1 }) }));
    const multi = h("input", { type: "checkbox", id: "pmulti", class: "switch" });
    const err = h("p", { class: "warn", hidden: true }, t("poll.needTwo"));
    body = [
      h("p", { class: "panel-title t-title-m" }, t("poll.new")),
      q, ...opts,
      p.n < 10 ? h("button", { type: "button", class: "link", onclick: () => open("poll", { n: p.n + 1 }) }, t("poll.addOption")) : null,
      h("div", { class: "pref" }, h("label", { for: "pmulti", class: "pref-label" }, h("span", {}, t("poll.allowMulti"))), multi),
      h("p", { class: "hint" }, t("poll.notAnonymous")),
      err,
      h("button", { type: "button", class: "primary big", onclick: async (e) => {
        const values = opts.map((o) => o.value.trim()).filter(Boolean);
        if (!q.value.trim() || values.length < 2) { err.hidden = false; return; }
        e.target.disabled = true;
        ui.panel = null;
        ui.atBottom = true;
        await client.sendPoll(conv.id, { q: q.value.trim(), opts: values, multi: multi.checked });
      } }, t("poll.create")),
    ];
  } else if (p.kind === "location") {
    const status = h("p", { class: "hint" }, t("loc.privacy"));
    const share = async (e, minutes) => {
      e.target.disabled = true;
      status.textContent = t("loc.locating");
      try {
        const c = await getPosition();
        const until = minutes ? Date.now() + minutes * 60000 : undefined;
        ui.panel = null;
        ui.atBottom = true;
        const id = await client.sendLocation(conv.id, { lat: c.latitude, lon: c.longitude, acc: c.accuracy, until });
        if (until && id) startLive(conv.id, id, until);
      } catch (x) { status.textContent = errText(x); e.target.disabled = false; }
    };
    body = [
      h("p", { class: "panel-title t-title-m" }, t("loc.share")),
      h("button", { type: "button", class: "panel-item", onclick: (e) => share(e, 0) }, icon("map-pin"), t("loc.current")),
      h("button", { type: "button", class: "panel-item", onclick: (e) => share(e, 15) }, icon("navigation"), t("loc.live15")),
      h("button", { type: "button", class: "panel-item", onclick: (e) => share(e, 60) }, icon("navigation"), t("loc.live60")),
      status,
    ];
  } else if (p.kind === "pay") {
    // The requester's account: remembered on this device only if they want (local, encrypted store).
    const saved = client.prefs.payee || {};
    const field = (id, label, attrs) => [h("label", { for: id }, label), h("input", { id, ...attrs })];
    const [amtL, amt] = field("payamt", t("pay.amount"), { inputmode: "decimal", autocomplete: "off", placeholder: t("pay.amountPlaceholder"), maxlength: 16 });
    const [whyL, why] = field("paywhy", t("pay.reason"), { maxlength: 140, placeholder: t("pay.reasonPlaceholder") });
    const [nameL, name] = field("payname", t("pay.name"), { maxlength: 70, autocomplete: "name", value: saved.name || client.me?.name || "" });
    const [ibanL, iban] = field("payiban", t("pay.iban"), { maxlength: 42, autocomplete: "off", autocapitalize: "characters", spellcheck: "false", value: saved.iban ? groupIban(saved.iban) : "", placeholder: "FR76 …" });
    const keep = h("input", { type: "checkbox", id: "paykeep", class: "switch", checked: saved.iban ? true : !saved.off });
    const err = h("p", { class: "warn", hidden: true, role: "alert" });
    const fail = (key, el) => { err.textContent = t(key); err.hidden = false; el.focus(); };
    body = [
      h("p", { class: "panel-title t-title-m" }, t("pay.new")),
      amtL, amt, whyL, why, nameL, name, ibanL, iban,
      h("div", { class: "pref" }, h("label", { for: "paykeep", class: "pref-label" }, h("span", {}, t("pay.remember"))), keep),
      h("p", { class: "hint" }, icon("shield-check", "inline"), t("pay.hintNew")),
      err,
      h("button", { type: "button", class: "primary big", onclick: async (e) => {
        const cents = parseCents(amt.value);
        const ib = normIban(iban.value);
        if (!cents) return fail("pay.badAmount", amt);
        if (!name.value.trim()) return fail("pay.badName", name);
        if (!ibanOk(ib)) return fail("pay.badIban", iban);
        e.target.disabled = true;
        await client.setPrefs({ payee: keep.checked ? { name: name.value.trim(), iban: ib } : { off: true } });
        ui.panel = null;
        ui.atBottom = true;
        try { await client.sendPay(conv.id, { amt: cents, iban: ib, name: name.value.trim(), why: why.value.trim() }); }
        catch (x) { ui.panel = { kind: "pay", convId: conv.id }; render(); return; }
        render();
      } }, t("pay.send")),
    ];
  } else if (p.kind === "payqr") {
    const m = conv.messages.find((x) => x.id === p.msgId);
    if (!m?.pay) { ui.panel = null; return null; }
    body = [
      h("p", { class: "panel-title t-title-m" }, t("pay.qrTitle")),
      h("div", { class: "pay-qr" }, qrNode(epcText(m.pay))),
      h("p", { class: "pay-qr-sum t-title-s" }, fmtMoney(m.pay.amt), " · ", m.pay.name),
      h("p", { class: "hint" }, t("pay.qrHint")),
    ];
  } else if (p.kind === "mode") {
    body = [strictCard(conv)];
  } else if (p.kind === "later") {
    const pad = (n) => String(n).padStart(2, "0");
    const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const at = (h0, addDays = 0) => { const d = new Date(); d.setDate(d.getDate() + addDays); d.setHours(h0, 0, 0, 0); return d; };
    const inOneHour = new Date(Date.now() + 3600000);
    const tonight = at(20); const tomorrow = at(9, 1);
    const when = h("input", { type: "datetime-local", id: "laterwhen", value: local(inOneHour), min: local(new Date()) });
    const text = h("textarea", { id: "latertext", rows: 2, placeholder: t("chat.placeholder") });
    text.value = p.text || "";
    const err = h("p", { class: "warn", hidden: true });
    const chip = (label, d) => h("button", { type: "button", class: "cmd-chip", onclick: () => { when.value = local(d); } }, label);
    body = [
      h("p", { class: "panel-title t-title-m" }, t("later.title")),
      text,
      h("div", { class: "cmd-chips static" }, chip(t("later.in1h"), inOneHour), tonight > new Date() ? chip(t("later.tonight"), tonight) : null, chip(t("later.tomorrow"), tomorrow)),
      h("label", { for: "laterwhen" }, t("later.when")), when,
      h("p", { class: "hint" }, t("later.hint")),
      err,
      h("button", { type: "button", class: "primary big", onclick: async () => {
        const ts = new Date(when.value).getTime();
        if (!text.value.trim()) { err.textContent = t("later.needText"); err.hidden = false; return; }
        if (!(ts > Date.now())) { err.textContent = t("later.mustBeFuture"); err.hidden = false; return; }
        const msg = document.getElementById("msg");
        if (msg && msg.value.trim() === text.value.trim()) msg.value = "";
        ui.panel = null;
        await client.scheduleMessage(conv.id, text.value.trim(), ts);
        render();
      } }, t("later.schedule")),
    ];
  }
  return h("div", { class: `sheet-backdrop${still ? " still" : ""}`, "data-hue": hueOf(conv), onclick: (e) => { if (e.target === e.currentTarget) close(); } },
    h("div", { class: "sheet panel", role: "dialog", "aria-label": t("chat.attach") }, ...body,
      h("button", { type: "button", class: "muted", onclick: close }, t("common.cancel"))));
}

// Long press, right click: react, reply, copy… in a small menu next to the message itself (above it
// when there is no room below), the message raised above the dimmed screen. A tap beside closes it.
// Lifting the finger after a long press "taps" what is now under it, the menu's backdrop: that tap must
// not close the menu it just opened.
const justOpened = () => Date.now() - (ui.sheetAt || 0) < 700;
function openSheet(conv, m) {
  ui.sheet = { convId: conv.id, msgId: m.id };
  ui.sheetAt = Date.now();
  buzz(10);
  render();
}
function renderSheet() {
  if (!ui.sheet) return null;
  const conv = client.convs.find((c) => c.id === ui.sheet.convId);
  const m = conv?.messages.find((x) => x.id === ui.sheet.msgId);
  if (!m) { ui.sheet = null; return null; }
  const close = () => { ui.sheet = null; render(); };
  const live = !m.deleted && client.refOf(conv, m);
  const writer = m.from === "peer" ? memberOf(conv, m) : null; // in a group: who wrote it
  const sent = m.from === "me" && !["uploading", "failed", "link", "queued"].includes(m.status);
  // Our own messages, once sent: text, a caption, a message with buttons (not polls, not locations).
  const editable = live && sent && !m.poll && !m.loc && (m.text || m.file);
  const deletable = m.status !== "uploading";
  const backdrop = (...items) => h("div", { class: "sheet-backdrop msg-menu-backdrop", "data-hue": hueOf(conv), onclick: (e) => { if ((e.target === e.currentTarget || e.target.classList.contains("msg-menu-spot")) && !justOpened()) close(); } },
    h("div", { class: "msg-menu-spot", "aria-hidden": "true" }), // the screen dimmed around the message, not over it
    h("div", { class: "sheet msg-menu", role: "dialog", "aria-label": `${t("chat.messageActions")}: ${snippet(m) || t("chat.placeholder")}` }, ...items));
  if (ui.sheet.del) return backdrop(
    h("p", { class: "sheet-note" }, sent && !m.deleted ? t("chat.deleteAsk") : t("chat.deleteAskMe")),
    sent && !m.deleted ? h("button", { type: "button", class: "danger", onclick: () => { if (ui.editing?.msgId === m.id) stopEditing(); client.deleteMessage(conv.id, m.id, { everyone: true }); close(); } }, icon("trash-2"), t("chat.deleteEveryone")) : null,
    h("button", { type: "button", class: "danger", onclick: () => { if (ui.editing?.msgId === m.id) stopEditing(); client.deleteMessage(conv.id, m.id); close(); } }, icon("trash-2"), t("chat.deleteMe")),
    h("button", { type: "button", class: "muted", onclick: close }, t("common.cancel")));
  return backdrop(
    live ? h("div", { class: "sheet-reactions" }, REACTIONS.map((e) => h("button", { type: "button", class: `react-btn${m.reactions?.[e]?.includes(conv.myPerson) ? " on" : ""}`, "aria-label": t("chat.react", { emoji: e }),
      onclick: () => { client.react(conv.id, m.id, e); close(); } }, e))) : null,
    live ? h("button", { type: "button", onclick: () => { ui.reply.set(conv.id, m.id); close(); setTimeout(() => document.getElementById("msg")?.focus(), 50); } }, icon("reply"), t("chat.reply")) : null,
    m.text && !m.deleted ? h("button", { type: "button", onclick: async () => { try { await navigator.clipboard.writeText(m.text); } catch {} close(); } }, icon("copy"), t("chat.copyText")) : null,
    !conv.strict?.active && client.forwardable(m) ? h("button", { type: "button", onclick: () => { ui.sheet = null; ui.fwq = ""; go({ name: "forward", id: conv.id, msg: m.id }); } }, icon("forward"), t("chat.forward")) : null,
    // To another app (the system's share sheet): text only, never from a strict conversation.
    canShare && !conv.strict?.active && client.forwardable(m) && m.text && !m.file ? h("button", { type: "button", onclick: async () => { close(); try { await navigator.share({ text: m.text }); } catch {} } }, icon("share-2"), t("chat.share")) : null,
    writer && !writer.bot && writer.person !== conv.myPerson && !conv.removed && !conv.left
      ? h("button", { type: "button", onclick: () => { ui.sheet = null; privateChat(conv, writer.person); } }, icon("lock"), t("dm.writeTo", { name: writer.name })) : null,
    editable ? h("button", { type: "button", onclick: () => { ui.sheet = null; startEditing(conv, m); } }, icon("pencil"), t("chat.edit")) : null,
    deletable ? h("button", { type: "button", class: "danger", onclick: () => { ui.sheet.del = true; ui.sheetAt = Date.now(); render(); } }, icon("trash-2"), t("chat.delete")) : null);
}
// The menu next to its message: below it, else above it, else at the bottom of the screen; on the
// message's side (ours on the right), kept inside the screen.
function placeMsgMenu() {
  const menu = document.querySelector(".msg-menu");
  if (!menu || !ui.sheet) return;
  const pad = 8, gap = 6, vw = document.documentElement.clientWidth, vh = window.visualViewport?.height || window.innerHeight;
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const li = [...document.querySelectorAll(".msg[data-id]")].find((x) => x.dataset.id === ui.sheet.msgId);
  const b = li?.querySelector(".bubble");
  const r = b?.getBoundingClientRect();
  const spot = document.querySelector(".msg-menu-spot");
  if (spot && r) Object.assign(spot.style, { top: `${r.top}px`, left: `${r.left}px`, width: `${r.width}px`, height: `${r.height}px`, borderRadius: getComputedStyle(b).borderRadius });
  spot?.classList.toggle("placed", !!r);
  let top, left;
  if (!r || r.bottom < 0 || r.top > vh) { top = vh - mh - pad; left = (vw - mw) / 2; }
  else {
    top = r.bottom + gap + mh <= vh - pad ? r.bottom + gap : r.top - gap - mh >= pad ? r.top - gap - mh : vh - mh - pad;
    left = li.classList.contains("me") ? r.right - mw : r.left;
  }
  menu.style.top = `${Math.max(pad, top)}px`;
  menu.style.left = `${Math.min(Math.max(pad, left), vw - mw - pad)}px`;
  menu.classList.add("placed");
}
// Editing one of our messages: its text goes back in the field (what was being typed is kept aside,
// and comes back afterwards); sending saves the change.
function startEditing(conv, m) {
  const field = document.getElementById("msg");
  ui.editing = { convId: conv.id, msgId: m.id, draft: ui.editing ? ui.editing.draft : field?.value || "" };
  ui.reply.delete(conv.id);
  render();
  const input = document.getElementById("msg");
  if (input) { input.value = m.text || ""; input.dispatchEvent(new Event("input")); input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
}
function stopEditing() {
  const draft = ui.editing?.draft || "";
  ui.editing = null;
  render();
  const input = document.getElementById("msg");
  if (input) { input.value = draft; input.dispatchEvent(new Event("input")); }
}

function messageList(items, opts = {}) {
  const out = [];
  let prevDay = null;
  const groupable = (x) => x && !x.nodeType && x.kind !== "system" && x.kind !== "group-invite" && x.kind !== "dm-invite";
  const together = (a, b) => groupable(a) && groupable(b) && a.from === b.from && a.sender === b.sender && Math.abs(b.ts - a.ts) < 5 * 60000 && sameDay(a.ts, b.ts);
  items.forEach((m, i) => {
    if (m.nodeType) { out.push(m); return; }
    if (m.ts && (!prevDay || !sameDay(prevDay, m.ts))) { out.push(h("li", { class: "day" }, h("span", {}, dayLabel(m.ts)))); prevDay = m.ts; }
    const prev = items[i - 1], next = items[i + 1];
    out.push(bubble(m, { ...opts, first: !together(prev, m) || !sameDay(prev.ts, m.ts), last: !together(m, next) }));
  });
  const conv = opts.conv;
  if (conv) { for (const m of items) if (m.id) ui.seen.add(m.id); ui.shown.add(conv.id); }
  if (conv && ui.preparingFile === conv.id) // the file just chosen, being made ready
    out.push(h("li", { class: "msg me first last preparing", role: "status" }, h("div", { class: "bubble" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("span", { class: "att-note" }, t("chat.preparing")))));
  const list = h("ol", { class: "messages", role: "log", "aria-live": "polite", "aria-label": t("chat.messages") }, ...out);
  const stick = ui.atBottom;
  queueMicrotask(() => {
    list.style.setProperty("--sb", `${list.offsetWidth - list.clientWidth}px`); // 0 where scroll bars lie over the page
    if (stick) list.scrollTop = list.scrollHeight;
  });
  // Photos and videos get their height once loaded (after this): while the person has not scrolled up,
  // the latest message stays at the bottom, in view.
  // Only the person's own scrolling counts (the browser also moves it when a photo above gets its height).
  let pinned = stick, touched = false;
  for (const e of ["touchstart", "wheel", "pointerdown", "keydown"]) list.addEventListener(e, () => { touched = true; }, { passive: true });
  list.addEventListener("scroll", () => { if (touched) pinned = list.scrollHeight - list.scrollTop - list.clientHeight < 80; }, { passive: true });
  const follow = () => { if (pinned) list.scrollTop = list.scrollHeight; };
  list.addEventListener("load", follow, true);
  list.addEventListener("loadedmetadata", follow, true);
  return list;
}

function composer(onText, placeholder = t("chat.placeholder"), onFile = null, conv = null) {
  const sendBtn = h("button", { class: "send", type: "submit", "aria-label": t("chat.send"), onclick: (e) => {
    if (sendBtn.type === "button") { e.preventDefault(); startRecording(conv); }
  } }, icon("send-horizontal"));
  const input = h("textarea", { id: "msg", rows: 1, placeholder, "aria-label": placeholder, oninput: () => grow(), onkeydown: (e) => {
    if (!pop.hidden && (e.key === "Enter" || e.key === "Tab") && !e.isComposing) { e.preventDefault(); pop.querySelector("button")?.click(); return; }
    if (!pop.hidden && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); pop.hidden = true; return; }
    if (ui.editing && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); stopEditing(); return; }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  } });
  // In a group, "@" lists the members, narrowed as letters follow; a tap puts "@Name " in the text. The
  // people named this way are told (each one's Echo marks the message and says so in its notification).
  const others = conv?.kind === "group" ? (conv.people || []).filter((p) => !p.me) : [];
  const pop = h("ul", { class: "mention-list", hidden: true, role: "listbox", "aria-label": t("mention.list") });
  const fold = (x) => String(x || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const suggest = () => {
    if (!others.length) return;
    const caret = input.selectionStart ?? input.value.length;
    const mt = input.value.slice(0, caret).match(/(?:^|\s)@([\p{L}\p{N}_.-]{0,30})$/u);
    const q = mt ? fold(mt[1]) : null;
    const list = q == null ? [] : others.filter((p) => fold(p.name).startsWith(q) || fold(p.name).split(/\s+/).some((w) => w.startsWith(q))).slice(0, 8);
    pop.hidden = !list.length;
    pop.replaceChildren(...list.map((p) => h("li", {}, h("button", { type: "button", class: "mention-pick", role: "option",
      onpointerdown: (e) => e.preventDefault(), // keeps the keyboard up
      onclick: () => {
        const start = caret - mt[1].length - 1, ins = `@${p.name} `;
        input.value = input.value.slice(0, start) + ins + input.value.slice(caret);
        input.focus();
        input.setSelectionRange(start + ins.length, start + ins.length);
        pop.hidden = true;
        grow(); sendBtn_update();
      } }, avatar(p.name, p.avatar, { small: true }), h("span", {}, p.name)))));
  };
  input.addEventListener("input", suggest);
  input.addEventListener("click", suggest);
  const mentionsIn = (text) => others.filter((p) => new RegExp(`@${p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(text)).map((p) => p.person);
  const grow = () => {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 150)}px`;
    input.style.overflowY = input.scrollHeight > 150 ? "auto" : "hidden";
  };
  const editing = conv && ui.editing?.convId === conv.id ? conv.messages.find((x) => x.id === ui.editing.msgId && !x.deleted) : null;
  const editBar = editing ? h("div", { class: "reply-bar edit-bar" },
    icon("pencil"),
    h("span", { class: "quote" }, h("span", { class: "quote-who" }, t("chat.editing")), h("span", { class: "quote-text" }, snippet(editing))),
    h("button", { type: "button", class: "icon-btn", "aria-label": t("chat.cancelEdit"), onclick: () => stopEditing() }, icon("x"))) : null;
  const replyId = conv && ui.reply.get(conv.id);
  const target = replyId ? conv.messages.find((x) => x.id === replyId) : null;
  const replyBar = target ? h("div", { class: "reply-bar" },
    h("span", { class: "quote" }, h("span", { class: "quote-who" }, target.from === "me" ? t("chat.replyingToSelf") : t("chat.replyingTo", { name: target.sender })), h("span", { class: "quote-text" }, snippet(target))),
    h("button", { type: "button", class: "icon-btn", "aria-label": t("chat.cancelReply"), onclick: () => { ui.reply.delete(conv.id); render(); } }, icon("x"))) : null;
  const panel = ui.emoji ? h("div", { class: "emoji-panel" }, EMOJIS.map((e) => h("button", { type: "button", class: "emoji", "aria-label": e, onclick: () => {
    const a = input.selectionStart ?? input.value.length, b = input.selectionEnd ?? a;
    input.value = input.value.slice(0, a) + e + input.value.slice(b);
    input.focus();
    input.setSelectionRange(a + e.length, a + e.length);
    grow();
  } }, e))) : null;
  const form = h("form", { class: `composer${editing ? " editing" : ""}`, onsubmit: async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (editing) {
      if (!text && !editing.file) return;
      input.value = ui.editing.draft || ""; // the field gets back what was being typed before
      ui.editing = null;
      grow();
      client.editMessage(conv.id, editing.id, { text }).then(() => render());
      render();
      document.getElementById("msg")?.focus();
      return;
    }
    if (!text) return;
    input.value = "";
    grow();
    const re = target ? client.refOf(conv, target) : undefined;
    if (conv) ui.reply.delete(conv.id);
    ui.atBottom = true;
    ui.emoji = false;
    pop.hidden = true;
    const mn = mentionsIn(text);
    await onText(text, re || undefined, mn.length ? mn : undefined);
    document.getElementById("msg")?.focus();
  } },
    h("div", { class: "field" },
      h("button", { type: "button", class: `icon-btn emoji-toggle${ui.emoji ? " on" : ""}`, "aria-label": t("chat.emojis"), "aria-pressed": ui.emoji ? "true" : "false", onclick: () => { ui.emoji = !ui.emoji; render(); } }, icon("smile")),
      input,
      onFile ? attachButton(input, onFile, conv) : null),
    sendBtn);
  // Empty field: the round button records a voice message; with text: it sends.
  function sendBtn_update() {
    const voice = conv && onFile && canRecord && !filesOffTor() && !input.value.trim();
    sendBtn.type = voice ? "button" : "submit";
    sendBtn.classList.toggle("has-text", !voice);
    sendBtn.replaceChildren(icon(voice ? "mic" : "send-horizontal"));
    sendBtn.setAttribute("aria-label", voice ? t("voice.record") : t("chat.send"));
  }
  input.addEventListener("input", sendBtn_update);
  queueMicrotask(() => { grow(); sendBtn_update(); });
  if (conv && ui.rec?.convId === conv.id) return h("div", { class: "composer-wrap" }, recordingBar(conv));
  return h("div", { class: `composer-wrap${conv?.strict?.active ? " strict" : ""}` }, editBar || replyBar, panel, pop, form);
}

// The text being typed, if any, becomes the caption of the photo or file.
function attachButton(input, onFile, conv = null) {
  const picker = h("input", { type: "file", id: "filepick", hidden: true, onchange: async () => {
    const file = picker.files[0];
    picker.value = "";
    if (!file) return;
    ui.preparingFile = conv?.id || true; render(); // something shows at once
    try {
      const prepared = await prepareFile(file);
      if (prepared.mime?.startsWith("image/")) prepared.preview = URL.createObjectURL(new Blob([prepared.bytes], { type: prepared.mime }));
      if (prepared.bytes.length > MAX_FILE_BYTES) throw new Error(t("chat.fileTooBig", { size: fmtSize(prepared.bytes.length), max: fmtSize(MAX_FILE_BYTES) }));
      const caption = input.value.trim();
      input.value = "";
      ui.preparingFile = null;
      await onFile(prepared, caption);
    } catch (e) { ui.preparingFile = null; notices.push(errText(e)); render(); }
  } });
  return h("span", { class: "attach-wrap" }, picker,
    h("button", { type: "button", class: "icon-btn attach", "aria-label": t("chat.attachLabel"), title: t("chat.attach"),
      onclick: () => { if (!conv) { picker.accept = ""; return picker.click(); } ui.panel = { kind: "attach", convId: conv.id }; render(); } }, icon("plus")));
}

// Someone opened a link: read the first message, answer it, join. Also the "waiting" screen.
function renderJoin() {
  const inv = view.invite || null;
  const join = inv ? client.joins.find((j) => b64u.enc(j.secret) === inv.s) : client.joins.find((j) => j.id === view.joinId);
  if (!inv && !join) return go({ name: "home" });
  if (join?.status === "joined") {
    forgetUrlInvite();
    view = { name: "chat", id: join.convId };
    return renderChat();
  }
  const mismatch = inv && !join ? client.networkMismatch(inv) : null;
  if (mismatch) return [
    h("header", { class: "hero" }, appLogo(), h("p", { class: "eyebrow" }, icon("shield"), t("tor.title")),
      h("h1", { class: "t-title-l" }, t(mismatch === "needsTor" ? "tor.landingNeedsTor" : "tor.landingNeedsClearnet", { name: inv.n }))),
    h("section", { class: "card" }, h("p", {}, t(mismatch === "needsTor" ? "tor.landingNeedsTorHow" : "tor.landingNeedsClearnetHow")),
      // One tap: Tor mode on, then the same invitation again (it is kept for this tab across the reload).
      mismatch === "needsTor" ? h("button", { class: "primary big", onclick: async () => { await client.setPrefs({ tor: true }); location.reload(); } }, t("tor.turnOnContinue")) : null,
      h("button", { class: "text", onclick: () => { forgetUrlInvite(); go({ name: "home" }); } }, t("common.backToChats"))),
  ];
  let peek = inv && peeks.get(inv.s);
  if (inv && !peek && !join) {
    peek = { entry: null, started: Date.now() };
    peeks.set(inv.s, peek);
    client.peekInvite(inv).then((entry) => { peek.entry = entry; render(); });
    setTimeout(() => view.name === "join" && render(), 9000);
  }
  const hello = join?.hello || peek?.entry?.hello || null;
  const inviter = inv?.n || join.inviterName;
  const group = hello?.g?.name;
  const isBot = !!(inv?.bot || join?.bot);
  const title = isBot ? inviter : group ? t("join.titleGroup", { name: inviter, group }) : hello?.m ? t("join.titleMessage", { name: inviter }) : t("join.titleChat", { name: inviter });
  const items = [];
  if (hello?.m) items.push({ ...hello.m, from: "peer", sender: inviter, via: "link" });
  else if (isBot && !join) items.push(botIntro(inviter, hello?.b, inv?.f));
  else if (!hello && !join) items.push(h("li", { class: "system pulse" },
    peek && Date.now() - peek.started > 8000 ? t("join.notArrived") : t("join.decrypting")));
  items.push(...(join?.outbox || []));

  const body = [];
  if (!join) {
    const fields = [];
    if (!client.me) fields.push(
      h("label", { for: "name" }, group ? t("join.nameLabelGroup") : t("join.nameLabel", { name: inviter })),
      h("input", { id: "name", autocomplete: "given-name", maxlength: 40, required: true }));
    if (!group && !isBot) fields.push(
      h("label", { for: "reply" }, t("join.replyLabel")),
      h("textarea", { id: "reply", rows: 2, placeholder: t("join.replyPlaceholder") }));
    body.push(h("form", { class: "card", onsubmit: async (e) => {
      e.preventDefault();
      e.submitter && (e.submitter.disabled = true);
      if (!client.me) {
        const name = document.getElementById("name").value.trim();
        if (!name) return;
        await client.setName(name);
        client.store.persist();
      }
      const reply = document.getElementById("reply")?.value.trim();
      await client.acceptInvite(inv, { reply: reply || undefined });
      render();
    } },
      ...fields,
      h("button", { class: "primary", type: "submit" }, isBot ? t("join.startBot") : group ? t("join.joinGroup") : t("join.reply")),
      h("p", { class: "hint" }, t("join.hint")),
      h("button", { type: "button", class: "link", onclick: () => { forgetUrlInvite(); go({ name: "home" }); } }, t("common.later"))));
  } else if (join.status === "refused") {
    body.push(h("p", { class: "notice" }, t("join.refused", { name: inviter })));
  } else if (join.status === "rejected") {
    body.push(h("p", { class: "notice" }, t("join.rejected", { name: inviter })));
  } else {
    body.push(
      h("p", { class: "hint pulse" }, t("join.waiting", { name: inviter })),
      composer((text) => client.queueMessage({ joinId: join.id }, text), t("join.writeWhileWaiting")));
  }
  return [
    h("header", { class: inv && !join ? "hero" : "bar" },
      inv && !join ? appLogo() : back(),
      inv && !join ? h("p", { class: "eyebrow" }, icon(isBot ? "bot" : "lock"), isBot ? t("join.eyebrowBot") : group ? t("join.eyebrowGroup") : t("join.eyebrowMessage")) : null,
      h("h1", { class: inv && !join ? "t-display" : "" }, title, isBot ? h("span", { class: "bot-tag big" }, t("common.bot")) : null)),
    messageList(items, { peerLabel: inviter }),
    ...body,
  ];
}

// --- bots ---------------------------------------------------------------------------------------
const botTag = (b, fpr) => {
  const ok = b && fpr && isDomain(b.op) && botChecks[fpr]?.ok && botChecks[fpr].domain === b.op.toLowerCase();
  return [h("span", { class: "bot-tag" }, t("common.bot")), ok ? h("span", { class: "verified-tag", title: t("bot.verifiedExplain", { domain: b.op }) }, icon("shield-check"), b.op) : null];
};
// Operator checks done on this device: fingerprint -> { domain, ok, reason, at }.
let botChecks = {};
async function checkOperator(b, fpr) {
  const res = await verifyBotOperator(b.op, fpr);
  botChecks = { ...botChecks, [fpr]: { domain: String(b.op).toLowerCase(), ok: res.ok, reason: res.reason, at: Date.now() } };
  try { await client.store.set("botChecks", botChecks); } catch {}
  return res;
}
// Who runs this bot: a domain that can be checked, or a free text that cannot.
function operatorBlock(b, fpr, name) {
  if (!b?.op) return h("p", { class: "hint" }, t("bot.noOperator"));
  if (!isDomain(b.op)) return h("p", { class: "hint" }, t("bot.operatorDeclared", { op: b.op }));
  if (client.tor) return h("div", { class: "operator" }, h("p", {}, t("bot.operator", { op: b.op })), h("p", { class: "hint" }, t("tor.botCheckOff")));
  const chk = botChecks[fpr];
  const status = h("p", { class: chk?.ok ? "ok-text" : chk ? "warn" : "hint" },
    chk?.ok ? t("bot.verified", { domain: b.op }) : chk ? t(`bot.check.${chk.reason || "notListed"}`, { domain: b.op }) : t("bot.checkPrivacy", { domain: b.op }));
  return h("div", { class: "operator" },
    h("p", {}, t("bot.operator", { op: b.op })),
    status,
    chk?.ok ? null : h("button", { type: "button", onclick: async (e) => {
      e.stopPropagation();
      e.target.disabled = true;
      e.target.textContent = t("bot.checking");
      await checkOperator(b, fpr);
      render();
    } }, t("bot.check")),
    looksOfficial(name) && !chk?.ok ? h("p", { class: "warn" }, t("bot.looksOfficial")) : null);
}
// Shown before starting a conversation with a bot: what it says it does, who runs it, its commands.
function botIntro(name, b, fpr) {
  return h("li", { class: "bot-intro" },
    b?.d ? h("p", {}, b.d) : h("p", { class: "hint pulse" }, t("bot.loading")),
    h("p", { class: "bot-warn" }, icon("triangle-alert"), h("span", {}, t("bot.warn", { name }))),
    b ? operatorBlock(b, fpr, name) : null,
    b?.cmds?.length ? h("div", { class: "cmd-chips static" }, b.cmds.map((c) => h("span", { class: "cmd-chip", title: c.d }, `/${c.c}`))) : null);
}
// Commands of the bots in a conversation, as chips above the composer (a tap writes "/command ").
function commandChips(conv) {
  const cmds = (conv.people || []).filter((p) => p.bot && !p.me).flatMap((p) => p.bot.cmds.map((c) => ({ ...c, bot: p.name })));
  if (!cmds.length) return null;
  return h("div", { class: "cmd-chips", role: "toolbar", "aria-label": t("bot.commands") }, cmds.map((c) => h("button", { type: "button", class: "cmd-chip", title: c.d || c.bot, onclick: () => {
    const input = document.getElementById("msg");
    if (!input) return;
    input.value = `/${c.c} `;
    input.focus();
    input.dispatchEvent(new Event("input"));
  } }, `/${c.c}`)));
}

// --- views: home ---------------------------------------------------------------------------
// A long press (or a right click) on a conversation of the list: archive it, or delete it.
function holdFor(onHold) {
  let timer = null;
  const stop = () => { clearTimeout(timer); timer = null; };
  return {
    oncontextmenu: (e) => { e.preventDefault(); stop(); ui.held = true; onHold(); },
    // A new press starts afresh: a right click, or a long press no click followed, must not swallow the next tap.
    onpointerdown: (e) => { ui.held = false; if (e.pointerType === "mouse") return; stop(); timer = setTimeout(() => { timer = null; ui.held = true; onHold(); }, 450); },
    onpointerup: stop, onpointercancel: stop, onpointerleave: stop, onpointermove: (e) => { if (Math.abs(e.movementY) > 4) stop(); },
  };
}
const unlessHeld = (fn) => () => { if (ui.held) { ui.held = false; return; } fn(); };
function renderConvSheet() {
  if (!ui.convSheet) { ui.held = false; return null; } // closed: the press that opened it is over
  const c = client.convs.find((x) => x.id === ui.convSheet.id);
  if (!c) { ui.convSheet = null; return null; }
  const close = () => { ui.convSheet = null; ui.held = false; render(); };
  const name = convTitle(c);
  const group = c.kind === "group";
  const body = ui.convSheet.rename ? renameForm(c, close) : ui.convSheet.confirm ? [
    h("p", { class: "sheet-preview" }, t(group ? "conv.deleteGroupConfirm" : "conv.deleteConfirm", { name })),
    h("button", { type: "button", class: "danger", onclick: async () => { ui.convSheet = null; if (view.id === c.id) view = { name: "home" }; await client.deleteConv(c.id); render(); } }, icon("trash-2"), t("conv.deleteYes")),
    h("button", { type: "button", class: "muted", onclick: close }, t("common.cancel")),
  ] : [
    h("p", { class: "sheet-preview" }, name),
    ...(client.isMuted(c)
      ? [h("button", { type: "button", onclick: async () => { ui.convSheet = null; await client.setMuted(c.id, undefined); render(); } }, icon("bell"), t("conv.unmute"))]
      : ui.convSheet.mute
      ? [["conv.mute1h", 3600e3], ["conv.mute8h", 8 * 3600e3], ["conv.muteAlways", null]].map(([k, ms]) =>
          h("button", { type: "button", onclick: async () => { ui.convSheet = null; await client.setMuted(c.id, ms == null ? null : Date.now() + ms); render(); } }, icon("bell-off"), t(k)))
      : [h("button", { type: "button", onclick: () => { ui.convSheet.mute = true; render(); } }, icon("bell-off"), t("conv.mute"))]),
    client.canRename(c) ? h("button", { type: "button", onclick: () => { ui.convSheet.rename = true; render(); } }, icon("pencil"), t("conv.rename")) : null,
    h("button", { type: "button", onclick: () => { ui.convSheet = null; ui.searchQ = ""; go({ name: "search", id: c.id }); } }, icon("search"), t("conv.search")),
    h("button", { type: "button", onclick: async () => { ui.convSheet = null; await client.setArchived(c.id, !c.archived); render(); } }, icon("archive"), t(c.archived ? "conv.unarchive" : "conv.archive")),
    h("button", { type: "button", class: "danger", onclick: () => { ui.convSheet.confirm = true; render(); } }, icon("trash-2"), t("conv.delete")),
    h("button", { type: "button", class: "muted", onclick: close }, t("common.cancel")),
  ];
  return h("div", { class: "sheet-backdrop", onclick: (e) => { if (e.target === e.currentTarget && !justOpened()) close(); } },
    h("div", { class: "sheet", role: "dialog", "aria-label": t("conv.actions") }, ...body));
}
// Renaming, in the conversation's sheet: a group for everyone (its creator only), a 1:1 on this device.
function renameForm(c, close) {
  const group = c.kind === "group";
  const draft = ui.convSheet.draft ?? (group ? c.name : convTitle(c)) ?? "";
  const input = h("input", { id: "rename-input", type: "text", maxlength: 60, value: draft, autocomplete: "off", "aria-label": t("conv.renameLabel"),
    placeholder: group ? "" : c.peerName || "", oninput: (e) => { ui.convSheet.draft = e.target.value; },
    onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } } });
  const save = async () => {
    const v = input.value.trim();
    if (group && !v) { input.focus(); return; }
    await client.renameConv(c.id, v);
    close();
  };
  if (!ui.convSheet.focused) { ui.convSheet.focused = true; setTimeout(() => { input.focus(); input.select(); }, 0); }
  return [
    h("p", { class: "t-title-s" }, t(group ? "conv.renameGroup" : "conv.renameDirect")),
    input,
    h("p", { class: "hint" }, group ? t("conv.renameGroupHint") : t("conv.renameDirectHint", { name: c.peerName || "?" })),
    h("button", { type: "button", class: "primary", onclick: save }, t("settings.save")),
    h("button", { type: "button", class: "muted", onclick: close }, t("common.cancel")),
  ];
}
function renderArchived() { return renderHome({ archived: true }); }
function renderHome({ archived = false } = {}) {
  const lastOf = (c) => c.messages.filter((m) => m.kind !== "system").at(-1);
  const all = client.convs.slice().sort((a, b) => (b.messages.at(-1)?.ts || b.created) - (a.messages.at(-1)?.ts || a.created));
  const items = all.filter((c) => !!c.archived === archived);
  const archivedCount = archived ? 0 : all.length - items.length;
  const pending = archived ? [] : client.invites.filter((i) => i.status === "pending" && i.kind !== "group");
  const waiting = archived ? [] : client.joins.filter((j) => j.status === "waiting");
  const preview = (c) => {
    const m = lastOf(c);
    if (!m) { const last = c.messages.at(-1); return [(last && sysText(last)) || t("home.convOpened")]; }
    const who = c.kind === "group" && m.from === "peer" ? t("home.senderPrefix", { name: m.sender }) : "";
    const tick = m.from === "me" && m.status !== "other-device" ? h("span", { class: `ticks${m.delivery === "r" ? " read" : ""}` }, icon(m.delivery ? "check-check" : "check")) : null;
    if (m.kind === "group-invite") return [tick, t("home.groupInvitePreview", { group: m.g })];
    if (m.kind === "dm-invite") return [who, icon("lock", "inline"), t("dm.snippet")];
    const ic = snippetIcon(m);
    return [tick, who, ic ? icon(ic, "inline") : null, m.file || m.poll || m.loc || m.pay ? snippet(m) : m.text];
  };
  const empty = items.length === 0 && pending.length === 0 && waiting.length === 0 && !archivedCount;
  if (archived) return [
    h("header", { class: "bar" }, back(), h("h1", {}, t("archived.title"))),
    items.length ? null : h("p", { class: "hint" }, t("archived.empty")),
    h("ul", { class: "list" }, items.map((c) => convRow(c))),
    h("p", { class: "hint" }, t("archived.hint")),
  ];
  function convRow(c) {
    const peer = c.kind === "group" ? null : c.people?.find((p) => !p.me);
    const last = lastOf(c);
    return h("li", {}, h("button", { class: `row${c.unread ? " unread" : ""}${view.id === c.id ? " active" : ""}`, "aria-current": view.id === c.id ? "true" : null,
      onclick: unlessHeld(() => go({ name: "chat", id: c.id })), ...holdFor(() => { buzz(10); ui.convSheet = { id: c.id }; ui.sheetAt = Date.now(); render(); }) },
      avatar(convTitle(c), convPic(c, peer), { group: c.kind === "group", verified: c.verified, bot: !!peer?.bot, hue: hueOf(c) }),
      h("span", { class: "row-main" },
        h("span", { class: "row-top" }, h("span", { class: "row-title" }, convTitle(c), peer?.bot ? botTag(peer.bot, peer.fpr) : null, client.isMuted(c) ? h("span", { class: "muted-mark", title: t("conv.muted"), "aria-label": t("conv.muted") }, icon("bell-off", "inline")) : null), h("span", { class: "row-time" }, fmtWhen(last?.ts || c.created))),
        h("span", { class: "row-bottom" }, h("span", { class: "row-sub" }, ...preview(c)),
          c.mentions ? h("span", { class: "count mention-count", title: t("mention.badge") }, "@") : null,
          c.unread ? h("span", { class: "count" }, c.unread) : null))));
  }
  return [
    h("header", { class: "bar home-bar" },
      h("button", { class: "me-btn", "aria-label": t("settings.title"), title: t("settings.title"), onclick: () => go({ name: "security" }) }, avatar(client.me.name, myAvatar(), { small: true })),
      h("h1", { class: "t-title-l" }, t("home.title")),
      client.tor ? h("span", { class: "tor-badge t-label", title: t("tor.badgeTitle") }, icon("shield"), "Tor") : null,
      empty ? null : h("button", { class: "icon-btn", "aria-label": t("search.title"), title: t("search.title"), onclick: () => { ui.searchQ = ""; go({ name: "search" }); } }, icon("search")),
      canScan() ? h("button", { class: "icon-btn", "aria-label": t("scan.title"), title: t("scan.title"), onclick: () => go({ name: "scan" }) }, icon("qr-code")) : null),
    updateBanner(),
    !empty && notifSuggestion(),
    empty
      ? h("section", { class: "empty-state" },
          appLogo("empty-illu"),
          h("p", { class: "empty-title" }, t("home.emptyTitle")),
          h("p", { class: "hint" }, t("home.emptyHint")),
          h("button", { class: "primary big", onclick: () => go(writeTarget()) }, t("home.writeSomeone")))
      : null,
    h("ul", { class: "list" },
      items.map((c) => convRow(c)),
      pending.map((i) => h("li", {}, h("button", { class: "row muted", onclick: () => go({ name: "pending", id: i.id }) },
        avatar(i.label, null, { pending: true }),
        h("span", { class: "row-main" },
          h("span", { class: "row-top" }, h("span", { class: "row-title" }, i.label || t("default.invitation")), h("span", { class: "row-time" }, fmtWhen(i.created))),
          i.dm ? h("span", { class: "row-sub" }, icon("lock", "inline"), t("dm.waiting", { group: i.dm.group }))
          : i.linkSent === false ? h("span", { class: "row-sub warn" }, icon("triangle-alert", "inline"), t("pending.notSentTitle"))
            : h("span", { class: "row-sub" }, icon("clock", "inline"), t("home.notOpened")))))),
      waiting.map((j) => h("li", {}, h("button", { class: "row muted", onclick: () => go({ name: "join", joinId: j.id }) },
        avatar(j.inviterName, j.hello?.a),
        h("span", { class: "row-main" },
          h("span", { class: "row-top" }, h("span", { class: "row-title" }, j.hello?.g ? j.hello.g.name : j.inviterName), h("span", { class: "row-time" }, fmtWhen(j.created))),
          h("span", { class: "row-sub" }, icon("clock", "inline"), t("home.waitingFor", { name: j.inviterName })))))),
      archivedCount ? h("li", {}, h("button", { class: "row muted archived-row", onclick: () => go({ name: "archived" }) },
        h("span", { class: "avatar archived-icon", "aria-hidden": "true" }, icon("archive")),
        h("span", { class: "row-main" }, h("span", { class: "row-title" }, t("home.archived", { n: archivedCount }))))) : null,
    ),
    empty ? null : h("button", { class: "fab", "aria-label": t("home.writeLabel"), onclick: () => go(writeTarget()) }, icon("pencil"), t("home.write")),
    tabBar(["contacts", "person", "write"].includes(view.name) ? "contacts" : "home"),
  ];
}

// --- views: write to someone (or invite into a group) -----------------------------------------
function renderCompose() {
  const group = view.groupId ? client.convs.find((c) => c.id === view.groupId) : null;
  const picked = view.picked || (view.picked = []); // several people at once, group mode only
  const name = h("input", { id: "rname", autocomplete: "off", maxlength: 40, placeholder: t("compose.namePlaceholder") });
  const tel = h("input", { id: "rtel", type: "tel", autocomplete: "off", placeholder: t("compose.phonePlaceholder") });
  const email = h("input", { id: "remail", type: "email", autocomplete: "off", placeholder: t("compose.emailPlaceholder") });
  const text = h("textarea", { id: "ctext", rows: 4, placeholder: group ? t("compose.notePlaceholder") : t("compose.messagePlaceholder"), required: !group });
  const pickedList = h("ul", { class: "chips" });
  const drawPicked = () => pickedList.replaceChildren(...picked.map((p, i) => h("li", { class: "chip" }, p.name || p.tel || p.email,
    h("button", { type: "button", class: "link", "aria-label": t("compose.removePerson", { name: p.name || p.tel || p.email }), onclick: () => { picked.splice(i, 1); drawPicked(); } }, "×"))));
  drawPicked();
  // People found in a contact card (imported here, or shared from the Contacts app): one fills the
  // fields; several become chips when inviting into a group, otherwise the first one is used.
  const cardNote = h("p", { class: "hint", role: "status" });
  const fill = (people) => {
    cardNote.textContent = !people.length ? t("compose.cardEmpty") : !group && people.length > 1 ? t("compose.cardMany") : "";
    if (!people.length) return;
    if (group && people.length > 1) { picked.push(...people); drawPicked(); return; }
    const p = people[0];
    name.value = p.name; tel.value = p.tel; email.value = p.email;
    if (p.tel || p.email) known.open = view.known = true;
  };
  const cardInput = h("input", { type: "file", hidden: true, multiple: !!group, accept: ".vcf,.vcard,text/vcard,text/x-vcard,text/directory",
    onchange: async () => {
      const texts = await Promise.all([...cardInput.files].slice(0, 20).filter((f) => f.size < 1_000_000).map((f) => f.text().catch(() => "")));
      cardInput.value = "";
      fill(texts.flatMap((x) => parseVCards(x)));
    } });
  const pick = async () => {
    try {
      // Ask only for what this browser can give: asking for an unsupported field fails the whole call.
      const can = await navigator.contacts.getProperties?.().catch(() => null) || ["name", "tel", "email"];
      const props = ["name", "tel", "email"].filter((p) => can.includes(p));
      const res = await navigator.contacts.select(props, { multiple: !!group });
      const people = res.map((c) => ({ name: c.name?.[0] || "", tel: c.tel?.[0] || "", email: c.email?.[0] || "" }));
      if (group && people.length > 1) { picked.push(...people); drawPicked(); return; }
      if (people[0]) fill([people[0]]);
    } catch (e) {
      console.warn(e);
      if (e?.name !== "AbortError") {
        canPick = false;
        try { localStorage.setItem("echo-no-picker", "1"); } catch {}
        if (!notices.includes(t("compose.pickUnavailable"))) notices.push(t("compose.pickUnavailable"));
        render();
      }
    }
  };
  // Number and address are optional: by default the person is chosen in the messaging app at the last
  // step (the phone's Share menu), where the contacts already are.
  const known = h("details", { class: "known", open: !!view.known, ontoggle: () => { view.known = known.open; } },
    h("summary", {}, icon("chevron-right", "inline chev"), t("compose.known")),
    h("label", { for: "rtel" }, t("compose.phone")), tel,
    h("label", { for: "remail" }, t("compose.email")), email,
    h("div", { class: "actions" },
      h("button", { type: "button", class: "link", onclick: () => cardInput.click() }, icon("user-plus", "inline"), t("compose.importCard")),
      // The browser has the contacts list but failed once (remembered): let the person try again, e.g.
      // after allowing the browser to read contacts in Android's settings.
      canPickApi && !canPick ? h("button", { type: "button", class: "link", onclick: () => {
        try { localStorage.removeItem("echo-no-picker"); } catch {}
        canPick = true;
        notices = notices.filter((n) => n !== t("compose.pickUnavailable"));
        pick().then(() => render());
      } }, t("compose.retryPicker")) : null),
    cardInput, cardNote);
  const directs = client.convs.filter((c) => c.kind === "direct");
  const form = h("form", { class: "card", onsubmit: async (e) => {
    e.preventDefault();
    const typed = { name: name.value.trim(), tel: tel.value.replace(/[^\d+]/g, ""), email: email.value.trim() };
    const people = [...picked, ...(typed.name || typed.tel || typed.email ? [typed] : [])];
    if (!people.length || (!picked.length && !typed.name && !known.open)) { name.focus(); return; }
    if (!group && !text.value.trim()) { text.focus(); return; }
    if (e.submitter) { e.submitter.disabled = true; e.submitter.textContent = t("write.preparing"); }
    const ids = [];
    for (const p of people) {
      const r = await client.createInvite({ label: p.name || p.tel || p.email, contact: p, text: text.value.trim() || undefined, groupConvId: group?.id });
      if (r) ids.push(r.id);
    }
    await setLinkSent(ids, false);
    go({ name: "send", ids, after: group ? { name: "chat", id: group.id } : { name: "pending", id: ids[0] } });
  } },
    canPick ? h("button", { type: "button", class: "primary", onclick: pick }, icon("users", "inline"), t("compose.pickContact")) : null,
    pickedList,
    h("label", { for: "rname" }, group ? t("compose.whoInvite") : t("compose.toWhom")), name,
    h("label", { for: "ctext" }, t("compose.message")), text,
    known,
    h("button", { class: "primary", type: "submit" }, group ? t("compose.prepareInvites") : t("compose.send")),
    h("p", { class: "hint" }, group ? t("compose.hintGroup") : t("compose.hint")),
  );
  // Filled in from a share (another app's Share menu), once.
  const pre = view.prefill;
  if (pre) {
    delete view.prefill;
    if (pre.text) text.value = pre.text;
    if (pre.people?.length || !pre.text) fill(pre.people || []);
  }
  return [
    h("header", { class: "bar" }, back(group ? { name: "group", id: group.id } : undefined),
      h("h1", {}, group ? t("compose.titleGroup", { group: group.name }) : t("compose.title"))),
    !group && directs.length ? h("section", { class: "card" },
      h("p", { class: "hint" }, t("compose.existing")),
      h("div", { class: "actions" }, directs.map((c) => h("button", { type: "button", onclick: () => go({ name: "chat", id: c.id }) }, convTitle(c))))) : null,
    form,
  ];
}

// Last step: hand the link to the phone's SMS / mail app (a web page cannot send them itself).
function renderSend() {
  const recs = view.ids.map((id) => client.invites.find((i) => i.id === id)).filter(Boolean);
  const cards = recs.map((rec) => {
    const txt = inviteTexts(rec);
    const tel = rec.contact?.tel || "";
    const mail = rec.contact?.email || "";
    // sms: body parameters are honoured unevenly (iOS wants "&body=", RFC 5724 / Android "?body=",
    // and some Android SMS apps ignore the body entirely). So the text is also copied to the clipboard
    // whenever a button is used, and the system share sheet is offered where it exists.
    const smsHref = `sms:${tel}${isIOS ? "&" : "?"}body=${encodeURIComponent(txt.sms)}`;
    const mailHref = `mailto:${encodeURIComponent(mail)}?subject=${encodeURIComponent(txt.subject)}&body=${encodeURIComponent(txt.mail)}`;
    const copied = h("p", { class: "hint", hidden: true }, t("send.copiedHint"));
    const copy = async () => { try { await navigator.clipboard.writeText(txt.sms); copied.hidden = false; } catch {} };
    const done = h("span", { class: "ok-text", hidden: true }, " ✓");
    const mark = () => { done.hidden = false; };
    // On a computer, where there is no SMS app: WhatsApp (web or app) takes a prefilled text, straight in
    // the person's conversation when the number is known; Signal opens the conversation but cannot be
    // given a text, so it is copied first, to paste.
    const desk = !mobile;
    const intl = tel ? intlPhone(tel) : null;
    const waHref = `https://wa.me/${intl ? intl.slice(1) : ""}?text=${encodeURIComponent(txt.sms)}`;
    const signalCopied = h("p", { class: "hint", hidden: true }, t("send.signalCopied"));
    const smsHere = tel && (!desk || /Macintosh/.test(navigator.userAgent)); // Messages on a Mac sends SMS through the iPhone
    const deskMain = desk ? (tel || !mail ? "wa" : "mail") : null;
    return h("section", { class: "card" },
      h("p", { class: "row-title" }, rec.label, done),
      h("div", { class: "actions" },
        desk || intl ? h("a", { class: `button${deskMain === "wa" ? " primary" : ""}`, href: waHref, target: "_blank", rel: "noopener noreferrer", onclick: mark }, t("send.whatsapp")) : null,
        desk && intl ? h("a", { class: "button", href: `https://signal.me/#p/${intl}`, target: "_blank", rel: "noopener noreferrer", onclick: async () => {
          try { await navigator.clipboard.writeText(txt.sms); signalCopied.hidden = false; } catch {}
          mark();
        } }, t("send.signal")) : null,
        smsHere ? h("a", { class: `button${desk ? "" : " primary"}`, href: smsHref, onclick: () => { copy(); mark(); } }, t("send.sms", { tel })) : null,
        mail ? h("a", { class: `button${(desk ? deskMain === "mail" : !tel) ? " primary" : ""}`, href: mailHref, onclick: mark }, t("send.email", { email: mail })) : null,
        // No number or address: the person is chosen in the app picked from the Share menu.
        canShare ? h("button", { type: "button", class: tel || mail || desk ? "button" : "button primary big", onclick: async () => {
          try { await navigator.share({ text: txt.sms }); mark(); } catch (e) { if (e.name !== "AbortError") await copy(); }
        } }, tel || mail || desk ? t("send.share") : t("send.shareMain")) : null,
        // No Share menu (Firefox on a computer): the mail app, or the SMS app on a phone, without a recipient.
        !canShare && !tel && !mail ? h("a", { class: `button${desk ? "" : " primary"}`, href: mailHref, onclick: () => { copy(); mark(); } }, t("send.emailAny")) : null,
        !canShare && !tel && mobile ? h("a", { class: "button", href: smsHref, onclick: () => { copy(); mark(); } }, t("send.smsAny")) : null,
        h("button", { type: "button", class: "button", onclick: async (ev) => { await copy(); ev.target.textContent = t("send.copied"); } }, t("send.copy"))),
      copied, signalCopied,
      h("details", {}, h("summary", {}, t("send.showText", { chars: t("send.chars", { n: txt.sms.length }), parts: t("send.smsParts", { n: smsSegments(txt.sms) }) })), h("p", { class: "invite-text" }, txt.sms)),
      h("details", {}, h("summary", {}, t("send.showQr")), qrNode(inviteLink(rec))));
  });
  return [
    h("header", { class: "bar" }, h("h1", {}, t("send.title"))),
    h("p", { class: "hint" }, !mobile ? t("send.hintDesktop") : recs.some((r) => !r.contact?.tel && !r.contact?.email)
      ? t(canShare ? "send.hintPick" : "send.hintPickNoShare")
      : recs.length > 1 ? t("send.hintMany") : t("send.hintOne")),
    ...cards,
    h("button", { type: "button", class: "primary", onclick: async () => { await setLinkSent(recs.map((r) => r.id), true); go(view.after || { name: "home" }); } }, t("common.done")),
  ];
}

function notSentCard(rec) {
  const way = linkHref(rec);
  return h("li", { class: "not-sent", role: "status" },
    h("p", { class: "row-title" }, icon("triangle-alert", "inline"), t("pending.notSentTitle")),
    h("p", {}, t(way?.how === "sms" ? "pending.notSentSms" : way?.how === "wa" ? "pending.notSentWa" : way?.how === "mail" ? "pending.notSentMail" : "pending.notSentOther", { name: rec.label })),
    h("div", { class: "actions" },
      way ? h("a", { class: "button primary", href: way.href, target: !mobile && /^https:/.test(way.href) ? "_blank" : null, rel: "noopener noreferrer",
        onclick: () => { if (way.text) navigator.clipboard?.writeText(way.text).catch(() => {}); watchReturn(rec.id); } },
        t(way.how === "sms" ? "pending.openSms" : way.how === "wa" ? "pending.openWa" : way.how === "signal" ? "pending.openSignal" : "pending.openMail"))
        : h("button", { class: "primary", onclick: () => go({ name: "send", ids: [rec.id], after: { name: "pending", id: rec.id } }) }, t("pending.sendLink")),
      h("button", { onclick: async () => { await setLinkSent(rec.id, true); render(); } }, t("pending.sentIt"))));
}

// "Send the link again": the app it went through the first time, else the send screen.
function resendLink(rec) {
  const way = linkHref(rec);
  if (!way) return h("button", { class: "link", onclick: () => go({ name: "send", ids: [rec.id], after: { name: "pending", id: rec.id } }) }, t("pending.resend"));
  return h("a", { class: "link", href: way.href, target: !mobile && /^https:/.test(way.href) ? "_blank" : null, rel: "noopener noreferrer",
    onclick: () => { if (way.text) navigator.clipboard?.writeText(way.text).catch(() => {}); } }, t("pending.resend"));
}

// A message written to someone who has not opened the link yet.
function renderPending() {
  const rec = client.invites.find((i) => i.id === view.id);
  if (!rec) return go({ name: "home" });
  if (rec.convId) { view = { name: "chat", id: rec.convId }; return renderChat(); }
  return [
    h("header", { class: "bar chat-bar" }, back(),
      h("span", { class: "title-button static" }, avatar(rec.label, null, { small: true }),
        h("span", { class: "tb-text" }, h("span", { class: "title" }, rec.label), h("span", { class: "hint" }, rec.dm ? t("dm.waiting", { group: rec.dm.group }) : t(rec.linkSent === false ? "pending.notSentTitle" : "home.notOpened"))))),
    messageList([
      rec.dm ? h("li", { class: "system" }, t("dm.pending", { name: rec.label, group: rec.dm.group }))
        : rec.linkSent === false ? null : h("li", { class: "system" }, `${t("pending.notOpened", { name: rec.label })} `, resendLink(rec)),
      ...(rec.outbox || []),
      rec.linkSent === false ? notSentCard(rec) : null,
    ].filter(Boolean), { peerLabel: rec.label }),
    composer((text) => client.queueMessage({ inviteId: rec.id }, text)),
  ];
}

// --- views: groups -------------------------------------------------------------------------------
function renderNewGroup() {
  const directs = client.convs.filter((c) => c.kind === "direct");
  const name = h("input", { id: "gname", maxlength: 40, required: true, placeholder: t("group.namePlaceholder") });
  const boxes = directs.map((c) => ({ c, box: h("input", { type: "checkbox", id: `m-${c.id}` }) }));
  let picEmoji = null, picPhoto = null;
  const picture = h("details", { class: "new-group-pic" }, h("summary", {}, t("group.addPicture")),
    ...picChooser(null, null, (a, d) => { picEmoji = a; picPhoto = d; }, { selfie: false }));
  const form = h("form", { class: "card", onsubmit: async (e) => {
    e.preventDefault();
    if (!name.value.trim()) return;
    e.submitter && (e.submitter.disabled = true);
    const conv = await client.createGroupConv(name.value.trim());
    if (picEmoji || picPhoto) await client.setGroupPic(conv.id, { avatar: picEmoji, photo: picPhoto });
    const chosen = boxes.filter((b) => b.box.checked).map((b) => b.c.id);
    if (chosen.length) await client.inviteContactsToGroup(conv.id, chosen);
    go(e.submitter?.dataset.next === "invite" ? { name: "compose", groupId: conv.id } : { name: "chat", id: conv.id });
  } },
    h("label", { for: "gname" }, t("group.nameLabel")), name,
    picture,
    directs.length ? h("fieldset", { class: "people" },
      h("legend", {}, t("group.addContacts")),
      boxes.map(({ c, box }) => h("label", { class: "check", for: box.id }, box, convTitle(c)))) : null,
    h("div", { class: "actions" },
      h("button", { class: "primary", type: "submit" }, t("group.create")),
      h("button", { type: "submit", "data-next": "invite" }, t("group.createAndInvite"))),
    h("p", { class: "hint" }, t("group.newHint")),
  );
  return [h("header", { class: "bar" }, back(), h("h1", {}, t("home.newGroup"))), form];
}

// The group's picture, for its creator: an emoji, a photo, or the initial; every member sees it.
function groupPicCard(c) {
  let chosen = c.pic?.d ? null : c.pic?.a || null, photo = c.pic?.d || null;
  const saved = h("p", { class: "ok-text", hidden: ui.picSaved !== c.id }, t("settings.saved"));
  const chooser = picChooser(chosen, photo, (a, d) => { chosen = a; photo = d; ui.picSaved = null; saved.hidden = true; }, { selfie: false });
  return h("section", { class: "card group-pic" },
    h("p", { class: "section-title" }, t("group.picture")),
    ...chooser,
    h("button", { type: "button", class: "primary", onclick: async (e) => {
      e.target.disabled = true;
      const ok = await client.setGroupPic(c.id, { avatar: chosen, photo });
      e.target.disabled = false;
      if (ok) { ui.picSaved = c.id; render(); }
    } }, t("settings.save")),
    saved,
    h("p", { class: "hint" }, t("group.pictureHint")));
}

function renderGroup() {
  const c = client.convs.find((c) => c.id === view.id);
  if (!c) return go({ name: "home" });
  const people = c.people || c.members.map((name, i) => ({ name, devices: [], me: i === c.myIndex, creator: i === 0 }));
  const creator = (people.find((p) => p.creator) || people[0]).name;
  const mine = client.isAdmin(c); // this device manages the group (adds, removes)
  const pendingInv = client.invites.filter((i) => i.groupConvId === c.id && i.status === "pending");
  const isBotConv = (d) => d.people?.some((p) => p.bot && !p.me);
  const directs = client.convs.filter((d) => d.kind === "direct" && !isBotConv(d) && !pendingInv.some((i) => i.label === convTitle(d)) && !c.members.includes(d.peerName));
  const botConvs = client.convs.filter((d) => d.kind === "direct" && !d.removed && isBotConv(d));
  const boxes = directs.map((d) => ({ d, box: h("input", { type: "checkbox", id: `a-${d.id}` }) }));
  return [
    h("header", { class: "bar" }, back({ name: "chat", id: c.id })),
    h("div", { class: "details-head" }, avatar(c.name, groupPic(c), { group: true, huge: true }), h("h1", { class: "t-title-l" }, c.name,
      client.canRename(c) ? h("button", { type: "button", class: "icon-btn rename-btn", "aria-label": t("conv.rename"), title: t("conv.rename"),
        onclick: () => { ui.convSheet = { id: c.id, rename: true }; ui.sheetAt = Date.now(); render(); } }, icon("pencil")) : null),
      h("p", { class: "t-body-s muted" }, t("group.members", { n: c.members.length }))),
    !c.removed && !c.left && c.myPerson && c.myPerson === client.creatorPerson(c) ? groupPicCard(c) : null,
    h("section", { class: "card" },
      h("p", { class: "section-title" }, t("group.membersTitle")),
      h("ul", { class: "people-list" }, people.map((p) => h("li", {},
        // A tap on someone: their page (the number or address the invitation went to, the phone's contact).
        h(p.me || p.bot ? "span" : "button", { class: "member-btn", type: p.me || p.bot ? null : "button", "aria-label": p.me || p.bot ? null : t("member.open", { name: p.name }),
          onclick: p.me || p.bot ? null : () => go({ name: "member", id: c.id, person: p.person }) },
        avatar(p.name, p.avatar, { small: true }),
        h("span", { class: "row-main" }, h("span", { class: "row-title" }, p.name, p.me ? ` ${t("group.you")}` : "", p.bot ? botTag(p.bot, p.fpr) : null),
          h("span", { class: "hint" }, [p.creator ? t("group.creator") : null, p.devices.length ? t("group.devices", { n: p.devices.length + 1 }) : null, !p.me && !p.bot ? memberLine(c, p) : null].filter(Boolean).join(" · ")))),
        h("span", { class: "row-main member-actions" },
          p.bot || (mine && !p.me) ? h("span", { class: "row-actions" },
            p.bot ? h("button", { type: "button", class: "link", onclick: () => go({ name: "botinfo", id: c.id, person: p.person }) }, t("bot.info")) : null,
            mine && !p.me ? h("button", { type: "button", class: "link danger", onclick: async (e) => {
              if (!(await ask({ title: t("group.removeConfirm", { name: p.name }), ok: t("group.remove"), danger: true }))) return;
              e.target.disabled = true;
              await client.removeMember(c.id, p.person);
              render();
            } }, t("group.remove")) : null) : null)))),
      pendingInv.length ? [h("p", { class: "hint" }, t("group.pendingTitle")),
        h("ul", { class: "plain" }, pendingInv.map((i) => h("li", {}, i.label, " ",
          i.contact ? h("button", { class: "link", onclick: () => go({ name: "send", ids: [i.id], after: { name: "group", id: c.id } }) }, t("group.resend")) : h("span", { class: "hint" }, t("group.invitedInChat")))))] : null,
      h("button", { class: "link", onclick: () => go({ name: "verify", id: c.id }) }, c.verified ? t("verify.verified") : t("verify.check"))),
    mine ? h("form", { class: "card", onsubmit: async (e) => {
      e.preventDefault();
      const chosen = boxes.filter((b) => b.box.checked).map((b) => b.d.id);
      if (!chosen.length) return;
      e.submitter && (e.submitter.disabled = true);
      await client.inviteContactsToGroup(c.id, chosen);
      render();
    } },
      h("p", { class: "row-title" }, t("group.addPeople")),
      boxes.length ? [h("fieldset", { class: "people" }, boxes.map(({ d, box }) => h("label", { class: "check", for: box.id }, box, convTitle(d)))),
        h("button", { type: "submit" }, t("group.inviteContacts"))] : null,
      h("button", { type: "button", class: "primary", onclick: () => go({ name: "compose", groupId: c.id }) }, t("group.inviteBySms")))
      : null,
    colourCard(c),
    c.removed || c.left ? null : h("section", { class: "card" },
      mine
        ? [client.canHandOver(c) ? h("button", { type: "button", onclick: () => go({ name: "handover", id: c.id }) }, t("group.handOver")) : null,
          h("p", { class: "hint" }, t("group.creatorCannotLeave")),
          client.canHandOver(c) ? h("button", { type: "button", class: "danger-btn", onclick: () => go({ name: "handover", id: c.id, leave: true }) }, t("group.handOverAndLeave")) : null]
        : h("button", { class: "danger-btn", onclick: async () => {
            if (!(await ask({ title: t("group.leaveConfirm", { group: c.name }), ok: t("group.leave"), danger: true }))) return;
            await client.leaveGroup(c.id);
            go({ name: "chat", id: c.id });
          } }, t("group.leave"))),
    mine ? h("section", { class: "card" },
      h("p", { class: "section-title" }, t("group.addBot")),
      botConvs.length ? h("ul", { class: "people-list" }, botConvs.map((d) => {
        const b = d.people.find((p) => p.bot && !p.me);
        const already = c.people?.some((p) => p.bot && p.name === b.name) || pendingInv.some((i) => i.label === convTitle(d));
        return h("li", {}, avatar(b.name, b.avatar, { small: true }),
          h("span", { class: "row-main" }, h("span", { class: "row-title" }, b.name, botTag(b.bot, b.fpr)), h("span", { class: "hint" }, b.bot.d)),
          already ? h("span", { class: "hint" }, t("group.botAdded")) : h("button", { type: "button", onclick: async (e) => { e.target.disabled = true; await client.inviteContactsToGroup(c.id, [d.id]); render(); } }, t("group.add")));
      })) : null,
      h("p", { class: "hint" }, botConvs.length
        ? t("group.botHint")
        : t("group.botHintNone")))
      : h("p", { class: "hint" }, people.find((p) => p.creator)?.me
        ? t("group.creatorOtherDevice")
        : t("group.onlyCreator", { name: creator })),
  ];
}

// The invitation a group member came in with (its number or address), and the phone's contact it matches.
function memberInvite(c, p) { return client.invites.find((i) => i.groupConvId === c.id && i.person && i.person === p.person) || null; }
function bookMatch(contact) {
  const tel = telTail(contact?.tel), mail = contact?.email?.toLowerCase();
  if (!tel && !mail) return null;
  return book.find((b) => (tel && b.tels.some((x) => telTail(x) === tel)) || (mail && b.emails.includes(mail))) || null;
}
function memberLine(c, p) {
  const inv = memberInvite(c, p);
  if (!inv) return null;
  const known = bookMatch(inv.contact);
  const name = known?.name || inv.contact?.name || inv.label;
  return name && name !== p.name ? t("member.is", { name }) : null;
}
function renderMember() {
  const c = client.convs.find((x) => x.id === view.id);
  const p = c?.people?.find((x) => x.person === view.person);
  if (!c || !p) return go(c ? { name: "group", id: c.id } : { name: "home" });
  const inv = memberInvite(c, p);
  const known = inv ? bookMatch(inv.contact) : null;
  const line = (label, value) => h("li", {}, h("span", { class: "t-label muted" }, label), h("span", {}, value));
  // Invitations of this group that someone used, not yet tied to a member (made before Echo noted who
  // came in with which): the person says which one this was.
  const unlinked = inv || !client.isAdmin(c) ? [] : client.invites.filter((i) => i.groupConvId === c.id && i.status === "used" && !i.person);
  const dm = privateRec(c, p.person);
  const dmOpen = dm?.convId && client.convs.some((x) => x.id === dm.convId);
  const canDm = !p.me && !p.bot && !c.removed && !c.left;
  const canGive = !p.me && !p.bot && client.canHandOver(c);
  return [
    h("header", { class: "bar" }, back({ name: "group", id: c.id })),
    h("div", { class: "details-head" }, avatar(p.name, p.avatar, { huge: true }), h("h1", { class: "t-title-l" }, p.name),
      h("p", { class: "t-body-s muted" }, t("member.of", { group: c.name }))),
    canDm || dmOpen ? h("section", { class: "card" },
      h("button", { class: "primary", onclick: (e) => { e.currentTarget.disabled = true; privateChat(c, p.person); } },
        icon("lock"), dmOpen ? t("dm.open") : dm?.status === "pending" ? t("dm.seeInvite") : t("dm.write")),
      h("p", { class: "hint" }, dm?.status === "pending" ? t("dm.sentHint", { name: p.name }) : dmOpen ? null : t("dm.hint", { name: p.name }))) : null,
    inv ? h("section", { class: "card" },
      h("p", { class: "section-title" }, t("member.invitedTitle")),
      h("ul", { class: "plain member-facts" },
        line(t("member.invitedAs"), inv.contact?.name || inv.label),
        inv.contact?.tel ? line(t("member.phone"), inv.contact.tel) : null,
        inv.contact?.email ? line(t("member.email"), inv.contact.email) : null,
        known ? line(t("member.inContacts"), [known.name, ...known.tels, ...known.emails].join(" · ")) : null),
      !inv.contact?.tel && !inv.contact?.email ? h("p", { class: "hint" }, t("member.noAddress")) : null,
      h("button", { class: "link", onclick: async () => { delete inv.person; await client.save(); render(); } }, t("member.unlink")))
    : h("section", { class: "card" },
      h("p", { class: "hint" }, unlinked.length ? t("member.whoHint", { name: p.name }) : t("member.unknown", { name: p.name })),
      unlinked.length ? h("ul", { class: "list member-pick" }, unlinked.map((i) => {
        const k = bookMatch(i.contact);
        return h("li", {}, h("button", { class: "row", onclick: async () => { i.person = p.person; await client.save(); render(); } },
          avatar(k?.name || i.label, null, { small: true }),
          h("span", { class: "row-main" }, h("span", { class: "row-title" }, k?.name || i.contact?.name || i.label),
            h("span", { class: "row-sub" }, [i.contact?.tel, i.contact?.email].filter(Boolean).join(" · ") || t("group.invitedInChat")))));
      })) : null),
    canGive ? h("section", { class: "card" },
      h("button", { type: "button", onclick: async (e) => { if (await handOverTo(c, p, false, e.currentTarget)) go({ name: "group", id: c.id }); } }, t("member.handOver", { name: p.name })),
      h("p", { class: "hint" }, t("group.handOverHint"))) : null,
  ];
}

// --- handing a group over (its admin) ----------------------------------------------------------
// To someone else, who then adds and removes members; optionally leaving the group afterwards.
async function handOverTo(c, p, leave, btn) {
  const waiting = client.invites.some((i) => i.groupConvId === c.id && i.status === "pending");
  if (!(await ask({ title: t(leave ? "group.handOverLeaveConfirm" : "group.handOverConfirm", { group: c.name, name: p.name }),
    lines: [t("group.handOverWhat", { name: p.name }), waiting ? t("group.handOverInvites") : null].filter(Boolean),
    ok: t(leave ? "group.handOverAndLeave" : "group.handOver"), danger: leave }))) return false;
  if (btn) btn.disabled = true;
  try {
    return await client.handOver(c.id, p.person, { leave });
  } catch (e) {
    notices.push(errText(e));
    render();
    return false;
  } finally { if (btn) btn.disabled = false; }
}
function renderHandOver() {
  const c = client.convs.find((x) => x.id === view.id);
  if (!c || !client.canHandOver(c)) return go(c ? { name: "group", id: c.id } : { name: "home" });
  const others = (c.people || []).filter((p) => !p.me && !p.bot);
  const leave = !!view.leave; // read now: once handed over, this page gives way to the group's
  return [
    h("header", { class: "bar" }, back({ name: "group", id: c.id })),
    h("div", { class: "details-head" }, h("h1", { class: "t-title-l" }, t("group.handOverTitle")),
      h("p", { class: "t-body-s muted" }, t(leave ? "group.handOverLeaveHint" : "group.handOverHint"))),
    h("section", { class: "card" }, others.length
      ? h("ul", { class: "people-list handover-list" }, others.map((p) => h("li", {},
        h("button", { type: "button", class: "member-btn", onclick: async (e) => {
          if (!(await handOverTo(c, p, leave, e.currentTarget))) return;
          go({ name: leave ? "chat" : "group", id: c.id });
        } }, avatar(p.name, p.avatar, { small: true }),
          h("span", { class: "row-main" }, h("span", { class: "row-title" }, p.name),
            p.devices.length ? h("span", { class: "hint" }, t("group.devices", { n: p.devices.length + 1 })) : null)))))
      : h("p", { class: "hint" }, t("group.handOverNobody"))),
  ];
}

// A private invitation from a group member: shown to its recipient only (sealed for their devices).
function renderDmInviteMsg(m) {
  const join = client.joins.find((j) => b64u.enc(j.secret) === m.inv.s);
  const state = !join ? null : join.status === "joined" ? t("dm.accepted") : join.status === "waiting" ? t("dm.waitingFor", { name: m.sender }) : t("group.inviteRefused");
  return h("li", { class: "invite-card dm-card" },
    h("p", {}, icon("lock", "inline"), " ", t("dm.card", { name: m.sender })),
    h("p", { class: "hint" }, t("dm.cardHint")),
    state ? h("p", { class: "hint" }, state, join?.status === "joined" ? [" ", h("button", { class: "link", onclick: () => go({ name: "chat", id: join.convId }) }, t("common.open"))] : null)
      : h("button", { class: "primary", onclick: async (e) => {
        e.target.disabled = true;
        try { const j = await client.acceptInvite(m.inv); if (j?.convId) return go({ name: "chat", id: j.convId }); } catch (err) { notices.push(errText(err)); }
        render();
      } }, t("dm.accept")));
}
// The private conversation with a group member: the one already started from this group, or the
// invitation waiting for them, or a new private invitation (sealed for that person's devices).
const privateRec = (conv, person) => client.invites.filter((i) => i.dm?.conv === conv.id && i.dm.person === person).at(-1);
async function privateChat(conv, person) {
  const rec = privateRec(conv, person);
  if (rec?.convId && client.convs.some((c) => c.id === rec.convId)) return go({ name: "chat", id: rec.convId });
  if (rec && rec.status === "pending") return go({ name: "pending", id: rec.id });
  // The client's queue logs a failure and gives back nothing: said here.
  const r = await client.dmInvite(conv.id, person).catch(() => null);
  if (r?.id) return go({ name: "pending", id: r.id });
  notices.push(t("error.dmInvite"));
  render();
}
// Who wrote a message in a group (their entry in the member list), or null.
const memberOf = (conv, m) => (conv?.kind === "group" ? Object.values(conv.memberByIndex || {}).find((x) => m.uid?.startsWith(`${x.key}:`)) : null) || null;

function renderGroupInviteMsg(m) {
  if (m.from === "me") return h("li", { class: "system" }, t("group.inviteSentMsg", { group: m.g }));
  const join = client.joins.find((j) => b64u.enc(j.secret) === m.inv.s);
  const state = !join ? null : join.status === "joined" ? t("group.inviteJoined") : join.status === "waiting" ? t("group.inviteWaiting", { name: m.sender }) : t("group.inviteRefused");
  return h("li", { class: "invite-card" },
    h("p", {}, t("group.inviteCard", { name: m.sender, group: m.g })),
    state ? h("p", { class: "hint" }, state, join?.status === "joined" ? [" ", h("button", { class: "link", onclick: () => go({ name: "chat", id: join.convId }) }, t("common.open"))] : null)
      : h("button", { class: "primary", onclick: async (e) => { e.target.disabled = true; await client.acceptInvite(m.inv); render(); } }, t("join.joinGroup")));
}

// --- views: conversation ------------------------------------------------------------------------
function qrNode(text) {
  const box = h("div", { class: "qr", role: "img", "aria-label": t("common.qrLabel") });
  const draw = () => {
    const qr = window.qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount(), q = 4, size = n + 2 * q, NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
    svg.setAttribute("shape-rendering", "crispEdges");
    const bg = document.createElementNS(NS, "rect");
    bg.setAttribute("width", size); bg.setAttribute("height", size); bg.setAttribute("class", "qr-bg");
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + q} ${r + q}h1v1h-1z`;
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d); p.setAttribute("class", "qr-fg");
    svg.append(bg, p);
    box.append(svg);
  };
  if (window.qrcode) draw();
  else document.head.append(h("script", { src: "vendor/qrcode-generator-1.4.4.js", onload: draw }));
  return box;
}

function renderChat() {
  const c = client.convs.find((c) => c.id === view.id);
  if (!c) return go({ name: "home" });
  if (document.visibilityState === "visible") client.markRead(c.id);
  const group = c.kind === "group";
  const peer = group ? null : c.people?.find((p) => !p.me);
  const n = c.members.length;
  const bots = (c.people || []).filter((p) => p.bot && !p.me).length;
  const titleGo = () => go(group ? { name: "group", id: c.id } : peer?.bot ? { name: "botinfo", id: c.id, person: peer.person } : { name: "verify", id: c.id });
  const bot1 = !!peer?.bot;
  const s = c.strict || {};
  const strictOn = !!s.active;
  const pending = !strictOn && (s.me || s.peer) || strictOn && (!s.me || !s.peer);
  const modeLabel = strictOn ? t("mode.strict", { n: Math.round(s.ttl / 60) }) : t("mode.standard");
  const modeLine = group || bot1
    ? h("span", { class: "mode-line" }, icon("lock"), h("span", {}, `${group ? `${t("group.members", { n })}${bots ? t("chat.botsAmong", { n: bots }) : ""} · ` : `${t("common.bot")} · `}${t("chat.e2eLower")}`))
    : h("button", { type: "button", class: "mode-line", "aria-label": `${t("mode.label")}: ${modeLabel}${pending ? ` (${t("mode.pending")})` : ""}`, onclick: () => { ui.panel = { kind: "mode", convId: c.id }; render(); } },
      icon(strictOn ? "lock-keyhole" : "lock"), h("span", {}, modeLabel), pending ? h("span", { class: "mode-dot", "aria-hidden": "true" }) : null);
  return [
    h("header", { class: "bar chat-bar" },
      back(),
      h("div", { class: "chat-head" },
        h("button", { class: "title-button chat-avatar", onclick: titleGo }, avatar(convTitle(c), convPic(c, peer), { group, small: true, verified: c.verified, bot: bot1 })),
        h("button", { class: "title-button chat-name", onclick: titleGo },
          h("span", { class: "title t-title-m" }, convTitle(c), peer?.bot ? botTag(peer.bot, peer.fpr) : null),
          c.verified ? h("span", { class: "shield", "aria-label": t("verify.verified"), title: t("verify.verified") }, icon("shield-check")) : null),
        // The call buttons on the name's line: the state line under it gets the whole width.
        h("span", { class: "chat-calls" }, callButtons(c)),
        modeLine)),
    strictBanner(c),
    ongoingCallBanner(c),
    messageList([...c.messages, ...scheduledItems(c)], { group, conv: c }),
    c.removed || c.blocked ? null : commandChips(c),
    !client.onNet(c)
      ? h("p", { class: "hint removed off-net" }, t(client.tor ? "tor.pausedClear" : "tor.pausedTor"))
      : c.left && !c.removed
      ? h("p", { class: "hint removed" }, t("group.youLeft"))
      : c.blocked
      ? h("p", { class: "hint removed" }, t("bot.blocked"), " ", h("button", { class: "link", onclick: async () => { await client.setBlocked(c.id, false); render(); } }, t("bot.unblock")))
      : c.removed
      ? h("p", { class: "hint removed" }, t("chat.removed"))
      : composer((text, re, mn) => client.send(c.id, text, { re, mn }), c.strict?.active ? t("strict.placeholder", { n: Math.round(c.strict.ttl / 60) }) : t("chat.placeholder"), (prepared, caption) => client.sendFile(c.id, prepared, caption), c),
  ];
}

// --- views: forwarding a message ---------------------------------------------------------------
function renderForward() {
  const from = client.convs.find((c) => c.id === view.id);
  const m = from?.messages.find((x) => x.id === view.msg);
  if (!m || !client.forwardable(m)) return go(from ? { name: "chat", id: from.id } : { name: "home" });
  const q = fold((ui.fwq || "").trim());
  const targets = client.convs.filter((c) => !c.left && !c.removed && !c.blocked && (!q || fold(convTitle(c)).includes(q)))
    .sort((a, b) => (b.messages.at(-1)?.ts || b.created) - (a.messages.at(-1)?.ts || a.created));
  const ic = snippetIcon(m);
  return [
    h("header", { class: "bar" }, back({ name: "chat", id: from.id }), h("h1", {}, t("forward.title"))),
    h("p", { class: "fw-preview" }, ic ? icon(ic, "inline") : null, snippet(m)),
    h("input", { id: "fwq", type: "search", class: "search-field", autocomplete: "off", placeholder: t("forward.search"), "aria-label": t("forward.search"), oninput: (e) => { ui.fwq = e.target.value; render(); } }),
    targets.length ? null : h("p", { class: "hint" }, t("search.none")),
    h("ul", { class: "list" }, targets.map((c) => {
      const peer = c.kind === "group" ? null : c.people?.find((p) => !p.me);
      return h("li", {}, h("button", { class: "row", onclick: (e) => {
        e.currentTarget.disabled = true;
        ui.fwq = "";
        ui.atBottom = true;
        go({ name: "chat", id: c.id });
        client.forward(c.id, from.id, m.id).catch((x) => client.onNotice?.(errText(x)));
      } },
        avatar(convTitle(c), convPic(c, peer), { group: c.kind === "group", verified: c.verified, bot: !!peer?.bot, hue: hueOf(c) }),
        h("span", { class: "row-main" },
          h("span", { class: "row-top" }, h("span", { class: "row-title" }, convTitle(c))),
          c.strict?.active ? h("span", { class: "row-bottom" }, h("span", { class: "row-sub" }, icon("timer", "inline"), t("forward.strict"))) : null)));
    })),
  ];
}

// --- views: search (on this device only: nothing is sent anywhere) -------------------------------
// Case and accents do not matter ("cafe" finds "Café").
const fold = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const searchable = (m) => (m.deleted || m.kind ? "" : [m.text, m.file?.name, m.poll?.q, ...(m.poll?.opts || []), m.pay?.why, m.pay?.name].filter(Boolean).join(" · "));
function excerpt(s, q) {
  const one = s.replace(/\s+/g, " ");
  const f = fold(one), i = f.indexOf(q);
  if (i < 0 || f.length !== one.length) return one.slice(0, 140);
  const start = Math.max(0, i - 32);
  return [start ? "…" : "", one.slice(start, i), h("mark", {}, one.slice(i, i + q.length)), one.slice(i + q.length, i + q.length + 100)];
}
function renderSearch() {
  const only = view.id ? client.convs.find((c) => c.id === view.id) : null;
  const q = fold((ui.searchQ || "").trim());
  const hits = [];
  if (q.length >= 2) for (const c of only ? [only] : client.convs) for (const m of c.messages) { const s = searchable(m); if (s && fold(s).includes(q)) hits.push({ c, m, s }); }
  hits.sort((a, b) => b.m.ts - a.m.ts);
  const input = h("input", { id: "searchq", type: "search", class: "search-field", autocomplete: "off", enterkeyhint: "search",
    placeholder: only ? t("search.inConv", { name: convTitle(only) }) : t("search.placeholder"), "aria-label": t("search.title"),
    oninput: (e) => { ui.searchQ = e.target.value; render(); } });
  if (!ui.searchQ) setTimeout(() => { if (document.activeElement?.id !== "searchq") document.getElementById("searchq")?.focus(); }, 0);
  return [
    h("header", { class: "bar" }, back(only ? { name: "chat", id: only.id } : { name: "home" }), h("h1", {}, only ? t("search.inConvTitle") : t("search.title"))),
    input,
    h("p", { class: "hint", role: "status" }, q.length < 2 ? t("search.local") : hits.length ? t("search.count", { n: hits.length }) : t("search.none")),
    h("ul", { class: "list search-hits" }, hits.slice(0, 200).map(({ c, m, s }) => {
      const who = m.from === "me" ? t("chat.you") : m.sender || convTitle(c);
      return h("li", {}, h("button", { class: "row", onclick: () => { go({ name: "chat", id: c.id }); setTimeout(() => scrollToMsg(m.id), 150); } },
        only ? null : avatar(convTitle(c), c.kind === "group" ? groupPic(c) : null, { group: c.kind === "group", small: true, hue: hueOf(c) }),
        h("span", { class: "row-main" },
          h("span", { class: "row-top" }, h("span", { class: "row-title" }, only ? who : convTitle(c)), h("span", { class: "row-time" }, fmtWhen(m.ts))),
          h("span", { class: "row-bottom" }, h("span", { class: "row-sub search-sub" }, only || c.kind !== "group" ? null : `${who} · `, excerpt(s, q))))));
    })),
  ];
}

function renderVerify() {
  const c = client.convs.find((c) => c.id === view.id);
  if (!c) return go({ name: "home" });
  const group = c.kind === "group";
  const others = (c.people || []).filter((p) => !p.me).map((p) => p.name);
  const emojis = c.codeEmoji || [];
  return [
    h("header", { class: "bar" }, back({ name: "chat", id: c.id }), h("h1", {}, t("verify.title"))),
    h("p", { class: "pq-line t-label" }, icon(c.pq ? "shield-check" : "shield", "inline"), c.pq ? t("pq.on") : t("pq.off")),
    h("section", { class: "card verify" },
      h("p", {}, group
        ? t("verify.compareGroup", { names: others.join(", ") })
        : t("verify.compareDirect", { name: c.peerName || others[0] || t("verify.yourContact") })),
      ui.digits
        ? h("p", { class: "code t-title-m", role: "img", "aria-label": c.code }, c.code)
        : h("div", { class: "emoji-code", role: "img", "aria-label": t("verify.codeLabel", { code: emojis.join(" ") }) }, emojis.map((e) => h("span", { class: "ec", "aria-hidden": "true" }, e))),
      h("button", { type: "button", class: "link", onclick: () => { ui.digits = !ui.digits; render(); } }, ui.digits ? t("verify.showEmojis") : t("verify.showDigits")),
      c.verified
        ? h("p", { class: "ok-text" }, icon("shield-check", "inline"), t("verify.confirmed"))
        : h("div", { class: "actions stack" },
            h("button", { class: "primary big", onclick: async () => { await client.markVerified(c.id); sealMoment(); buzz(20); go({ name: "chat", id: c.id }); } }, t("verify.same")),
            h("button", { class: "text", onclick: () => { ui.codeDiffers = c.id; render(); } }, t("verify.different"))),
      ui.codeDiffers === c.id && !c.verified ? h("p", { class: "notice" },
        t("verify.mitmWarning")) : null,
      h("p", { class: "hint" }, group
        ? t("verify.hintGroup")
        : t("verify.hintDirect"))),
    group ? null : strictCard(c),
    group ? null : colourCard(c),
  ];
}

// Strict privacy (1:1, people only): on when both asked, off when both asked.
function strictCard(c) {
  if (c.kind !== "direct" || c.people?.some((p) => p.bot && !p.me) || c.removed) return null;
  const s = c.strict || {};
  const name = convTitle(c);
  ui.strictTtl ||= s.ttl || 300;
  const timer = h("div", { class: "segmented", role: "radiogroup", "aria-label": t("strict.timer") }, EPHEMERAL_TTLS.map((sec) =>
    h("button", { type: "button", role: "radio", "aria-checked": ui.strictTtl === sec ? "true" : "false", class: ui.strictTtl === sec ? "on" : "", onclick: () => { ui.strictTtl = sec; render(); } },
      sec === 60 ? t("strict.onceRead") : t("strict.minutes", { n: sec / 60 }))));
  const set = async (on, ttl) => { await client.setStrict(c.id, on, ttl); render(); };
  let body;
  if (s.active && s.me && s.peer) body = [
    h("p", { class: "ok-text" }, icon("lock-keyhole", "inline"), t("strict.isOn", { n: Math.round(s.ttl / 60) })),
    h("p", { class: "label" }, t("strict.timer")), timer,
    ui.strictTtl !== s.ttl ? h("button", { class: "text", onclick: () => set(true, ui.strictTtl) }, t("strict.changeTimer")) : null,
    h("button", { class: "danger-btn", onclick: () => set(false) }, t("strict.turnOff"))];
  else if (s.active && !s.me) body = [h("p", {}, t("strict.waitingOff", { name })), h("button", { class: "text", onclick: () => set(true) }, t("strict.keepOn"))];
  else if (s.active && !s.peer) body = [h("p", {}, t("strict.peerWantsOff", { name })), h("button", { class: "danger-btn", onclick: () => set(false) }, t("strict.turnOff"))];
  else if (s.me) body = [h("p", {}, t("strict.waitingOn", { name })), h("button", { class: "text", onclick: () => set(false) }, t("common.cancel"))];
  else body = [
    h("p", { class: "label" }, t("strict.timer")), timer,
    h("button", { class: "primary", onclick: () => set(true, s.peer ? null : ui.strictTtl) }, s.peer ? t("strict.accept") : t("strict.turnOn"))];
  return h("section", { class: "card" },
    h("p", { class: "section-title" }, icon("lock-keyhole", "inline"), t("strict.title")),
    h("ul", { class: "plain strict-list" },
      h("li", {}, t("strict.point1")), h("li", {}, t("strict.point2")), h("li", {}, t("strict.point3"))),
    ...body,
    h("p", { class: "hint" }, t("strict.limits")));
}
// --- calls (1:1 and small groups, peer to peer; see call.js) --------------------------------------------
let calls = null;
function callButtons(c) {
  if (c.removed || c.left || !window.RTCPeerConnection) return null;
  if (c.kind === "direct" ? c.people?.some((p) => p.bot && !p.me) : c.kind !== "group" || !c.people || c.people.length < 2 || c.people.length > GROUP_MAX) return null;
  if (client.tor || !client.onNet(c)) return null; // a direct connection would reveal the IP address
  const busy = !!calls?.call;
  return [
    h("button", { type: "button", class: "icon-btn call-btn", disabled: busy, "aria-label": t("call.audio"), title: t("call.audio"), onclick: () => calls.start(c.id, false) }, icon("phone")),
    h("button", { type: "button", class: "icon-btn call-btn", disabled: busy, "aria-label": t("call.videoCall"), title: t("call.videoCall"), onclick: () => calls.start(c.id, true) }, icon("video")),
  ];
}
// Android app: the call's state, so that it keeps Echo running during a call (and stops ringing its own
// notification once the page rings); its notification's "Hang up" comes back here.
let appCallState = "idle";
function tellAppCall() {
  if (!inApp || !window.EchoCall) return;
  const c = calls?.call;
  const s = !c ? "idle" : c.status === "incoming" ? (quietCall(c.convId) ? "silent" : "ringing") : "active";
  if (s === appCallState) return;
  appCallState = s;
  try { window.EchoCall.state(s, !!c?.video); } catch {}
}
if (inApp) window.addEventListener("echo-call", (e) => { if (e.detail.type === "hangup") calls?.hangup(); });
// The call screen lives in its own layer, outside the app's re-rendered tree: the video elements stay
// put (a media element removed from the page stops playing).
const callLayer = { root: null, remote: null, local: null, audio: null, ui: null, cid: null, timer: null };
function renderCall() {
  const c = calls?.call;
  if (!c) {
    if (callLayer.root) { callLayer.root.remove(); Object.assign(callLayer, { root: null, cid: null }); clearInterval(callLayer.timer); }
    return;
  }
  if (c.group) return renderGroupCall(c);
  if (callLayer.cid !== c.cid) {
    callLayer.root?.remove();
    callLayer.cid = c.cid;
    callLayer.remote = h("video", { class: "call-remote", autoplay: true, playsinline: true });
    callLayer.local = h("video", { class: "call-local", autoplay: true, playsinline: true, muted: true });
    callLayer.local.muted = true;
    callLayer.audio = h("audio", { autoplay: true });
    callLayer.ui = h("div", { class: "call-ui" });
    callLayer.root = h("div", { class: "call-screen", role: "dialog", "aria-label": c.video ? t("call.videoCall") : t("call.audio") }, callLayer.remote, callLayer.local, callLayer.audio, callLayer.ui);
    document.body.append(callLayer.root);
    clearInterval(callLayer.timer);
    callLayer.timer = setInterval(() => {
      const el = document.getElementById("call-status"), cc = calls.call;
      if (el && cc?.status === "connected") el.textContent = fmtDur((Date.now() - cc.connected) / 1000);
    }, 1000);
  }
  if (c.remote && callLayer.remote.srcObject !== c.remote) { callLayer.remote.srcObject = c.remote; callLayer.audio.srcObject = c.remote; }
  if (c.local && callLayer.local.srcObject !== c.local) callLayer.local.srcObject = c.local;
  const showVideo = c.video && !!c.remote?.getVideoTracks().length;
  callLayer.root.classList.toggle("has-video", showVideo);
  callLayer.local.hidden = !c.video || !c.local || c.cameraOff;
  const conv = client.convs.find((x) => x.id === c.convId);
  const peer = conv?.people?.find((p) => !p.me);
  const status = c.status === "incoming" ? (c.video ? t("call.incomingVideo") : t("call.incoming"))
    : c.status === "starting" || c.status === "ringing" ? t("call.calling")
    : c.status === "connecting" ? t("call.connecting")
    : fmtDur((Date.now() - (c.connected || Date.now())) / 1000);
  const round = (cls, ic, label, onclick, on = false) => h("button", { type: "button", class: `call-round ${cls}${on ? " on" : ""}`, "aria-label": label, title: label, onclick }, icon(ic));
  callLayer.ui.replaceChildren(
    h("div", { class: "call-top" },
      showVideo ? null : avatar(c.peerName, peer?.avatar, { huge: true }),
      h("p", { class: "call-name" }, c.peerName),
      h("p", { class: "call-status", id: "call-status", "aria-live": "polite" }, status),
      c.status === "ringing" || c.status === "incoming" ? h("p", { class: "call-note" }, t("call.ipNote", { name: c.peerName })) : null),
    h("div", { class: "call-controls" }, c.status === "incoming"
      ? [round("decline", "phone-off", t("call.decline"), () => calls.decline()), round("accept", c.video ? "video" : "phone", t("call.accept"), () => calls.accept())]
      : [round("", c.muted ? "mic-off" : "mic", c.muted ? t("call.unmute") : t("call.mute"), () => calls.toggleMute(), c.muted),
         c.video ? round("", c.cameraOff ? "video-off" : "video", c.cameraOff ? t("call.cameraOn") : t("call.cameraOff"), () => calls.toggleCamera(), c.cameraOff) : null,
         round("decline", "phone-off", t("call.hangup"), () => calls.hangup())]));
  callLayer.remote.play?.().catch(() => {});
  callLayer.audio.play?.().catch(() => {});
  // Incoming while Echo is in the background: a notification (the ring only plays while it is open).
  if (c.status === "incoming" && document.visibilityState !== "visible" && canNotify && Notification.permission === "granted" && !c.notified) {
    c.notified = true;
    if (!inApp && notifyLevel() !== "none" && !client.isMuted(client.convs.find((x) => x.id === c.convId)))
      navigator.serviceWorker?.getRegistration().then((reg) => reg?.showNotification("Echo", { body: notifyLevel() === "discreet" ? t("call.incomingShort") : t("call.incomingNotif", { name: c.peerName }), tag: "echo-call", renotify: true, silent: quietCall(c.convId), icon: "img/icon-192.png" }));
  }
}

// A group call: one tile per participant (their video, or their avatar), ours last. The tiles' video
// elements are kept from one render to the next and only added or removed, never moved (a media element
// taken out of the page stops playing). Video is shown for the last people who spoke (calls.chooseShown),
// the others' picture otherwise; someone relayed by another participant has audio only, and says by whom.
function renderGroupCall(c) {
  const conv = client.convs.find((x) => x.id === c.convId);
  const avatarOf = (key) => Object.values(conv?.memberByIndex || {}).find((m) => m.key === key)?.avatar;
  if (callLayer.cid !== c.cid) {
    callLayer.root?.remove();
    callLayer.cid = c.cid;
    callLayer.tiles = new Map();
    callLayer.local = h("video", { class: "call-tile-video", autoplay: true, playsinline: true, muted: true });
    callLayer.local.muted = true;
    callLayer.self = h("div", { class: "call-tile self" }, avatar(client.me?.name || "", myAvatar()), callLayer.local, h("span", { class: "call-tile-name" }, t("call.you")));
    callLayer.grid = h("div", { class: "call-grid" });
    callLayer.top = h("div", { class: "call-top" });
    callLayer.ui = h("div", { class: "call-controls" });
    callLayer.root = h("div", { class: "call-screen group", role: "dialog", "aria-label": t("call.group") }, callLayer.top, callLayer.grid, callLayer.ui);
    document.body.append(callLayer.root);
    clearInterval(callLayer.timer);
    callLayer.timer = setInterval(() => {
      const el = document.getElementById("call-status"), cc = calls.call;
      if (el && cc?.status === "connected") el.textContent = groupStatus(cc);
    }, 1000);
  }
  if (c.local && callLayer.local.srcObject !== c.local) callLayer.local.srcObject = c.local;
  const relayed = c.relayed || new Map();
  for (const [key, tile] of callLayer.tiles) if (!c.peers.has(key) && !relayed.has(key)) { tile.root.remove(); callLayer.tiles.delete(key); }
  for (const p of [...c.peers.values(), ...relayed.values()]) {
    const direct = c.peers.has(p.key);
    let tile = callLayer.tiles.get(p.key);
    if (!tile) {
      const video = h("video", { class: "call-tile-video", autoplay: true, playsinline: true });
      const via = h("span", { class: "call-tile-via" });
      tile = { video, via, root: h("div", { class: "call-tile", "data-key": p.key }, avatar(p.name, avatarOf(p.key)), video, via, h("span", { class: "call-tile-name" }, p.name)) };
      callLayer.tiles.set(p.key, tile);
      callLayer.grid.insertBefore(tile.root, callLayer.self.isConnected ? callLayer.self : null);
    }
    if (tile.video.srcObject !== p.remote) tile.video.srcObject = p.remote;
    tile.via.textContent = direct ? "" : t("call.relayedBy", { name: p.viaName });
    tile.root.classList.toggle("waiting", direct && !p.connected);
    tile.root.classList.toggle("relayed", !direct);
    tile.root.classList.toggle("no-video", !direct || !c.video || p.show === false || !p.remote.getVideoTracks().length);
    tile.video.play?.().catch(() => {});
  }
  if (c.status !== "incoming" && !callLayer.self.isConnected) callLayer.grid.append(callLayer.self);
  callLayer.self.classList.toggle("no-video", !c.video || !c.local || !!c.cameraOff);
  const n = callLayer.tiles.size;
  callLayer.grid.dataset.n = String(n + (callLayer.self.isConnected ? 1 : 0));
  const status = c.status === "incoming" ? t("call.groupIncoming", { name: c.from })
    : c.status === "starting" || c.status === "waiting" ? t("call.groupWaiting")
    : c.status === "joining" ? t("call.connecting")
    : groupStatus(c);
  const round = (cls, ic, label, onclick, on = false) => h("button", { type: "button", class: `call-round ${cls}${on ? " on" : ""}`, "aria-label": label, title: label, onclick }, icon(ic));
  callLayer.top.replaceChildren(...[
    c.status === "incoming" ? avatar(c.peerName, conv?.avatar, { big: true }) : null,
    h("p", { class: "call-name" }, c.peerName),
    h("p", { class: "call-status", id: "call-status", "aria-live": "polite" }, status),
    c.status === "incoming" || c.status === "waiting" ? h("p", { class: "call-note" }, t("call.groupNote")) : null].filter(Boolean));
  callLayer.ui.replaceChildren(...(c.status === "incoming"
    ? [round("decline", "phone-off", t("call.decline"), () => calls.decline()), round("accept", c.video ? "video" : "phone", t("call.join"), () => calls.accept())]
    : [round("", c.muted ? "mic-off" : "mic", c.muted ? t("call.unmute") : t("call.mute"), () => calls.toggleMute(), c.muted),
       c.video ? round("", c.cameraOff ? "video-off" : "video", c.cameraOff ? t("call.cameraOn") : t("call.cameraOff"), () => calls.toggleCamera(), c.cameraOff) : null,
       round("decline", "phone-off", t("call.leave"), () => calls.hangup())]).filter(Boolean));
  callLayer.local.play?.().catch(() => {});
  if (c.status === "incoming" && document.visibilityState !== "visible" && canNotify && Notification.permission === "granted" && !c.notified) {
    c.notified = true;
    if (!inApp && notifyLevel() !== "none" && !client.isMuted(client.convs.find((x) => x.id === c.convId)))
      navigator.serviceWorker?.getRegistration().then((reg) => reg?.showNotification("Echo", { body: notifyLevel() === "discreet" ? t("call.incomingShort") : t("call.groupIncomingNotif", { name: c.from, group: c.peerName }), tag: "echo-call", renotify: true, silent: quietCall(c.convId), icon: "img/icon-192.png" }));
  }
}
function groupStatus(c) {
  const n = [...c.peers.values()].filter((p) => p.connected).length + (c.relayed?.size || 0) + 1;
  return `${fmtDur((Date.now() - (c.connected || Date.now())) / 1000)} · ${t("call.groupPeople", { n })}`;
}

// A group call going on that we are not in (missed the ringing, declined it, or opened Echo later).
function ongoingCallBanner(c) {
  const o = c.kind === "group" && !c.left && !c.removed && calls?.ongoingIn(c.id);
  if (!o) return null;
  return h("div", { class: "call-banner", role: "status" },
    icon(o.video ? "video" : "phone", "inline"),
    h("span", { class: "call-banner-text" }, t("call.ongoing", { names: o.names.join(", ") })),
    h("button", { type: "button", class: "primary", disabled: !!calls.call, onclick: () => calls.joinOngoing(c.id) }, t("call.join")));
}

function strictBanner(c) {
  const s = c.strict;
  if (!s || c.kind !== "direct") return null;
  const name = convTitle(c);
  const set = async (on) => { await client.setStrict(c.id, on); render(); };
  if (!s.active && s.peer && !s.me) return h("div", { class: "notice strict-ask" },
    h("p", {}, t("strict.askBanner", { name, n: Math.round(s.ttl / 60) })),
    h("div", { class: "actions" }, h("button", { class: "primary", onclick: () => set(true) }, t("strict.accept")), h("button", { class: "text", onclick: () => go({ name: "verify", id: c.id }) }, t("strict.more"))));
  if (s.active && !s.peer && s.me) return h("div", { class: "notice strict-ask" },
    h("p", {}, t("strict.peerWantsOff", { name })),
    h("div", { class: "actions" }, h("button", { class: "primary", onclick: () => set(false) }, t("strict.turnOff")), h("button", { class: "text", onclick: () => go({ name: "verify", id: c.id }) }, t("strict.more"))));
  return null;
}

// Prairie only: the conversation's colour, chosen on this device (stored with the encrypted prefs).
function colourCard(c) {
  if (window.echoTheme?.get().theme !== "prairie") return null;
  const current = hueOf(c);
  return h("section", { class: "card" },
    h("p", { class: "section-title" }, t("colour.title")),
    h("div", { class: "swatches", role: "radiogroup", "aria-label": t("colour.title") }, HUES.map((hue) =>
      h("button", { type: "button", class: `swatch${hue === current ? " on" : ""}`, "data-hue": hue, role: "radio", "aria-checked": hue === current ? "true" : "false", "aria-label": t(`colour.${hue}`),
        onclick: async () => { await client.setPrefs({ hues: { ...(client.prefs.hues || {}), [c.id]: hue } }); render(); } }))));
}

// --- bot info -----------------------------------------------------------------------------------
function renderBotInfo() {
  const c = client.convs.find((x) => x.id === view.id);
  const p = c?.people?.find((x) => x.person === view.person && x.bot);
  if (!c || !p) return go({ name: "home" });
  const group = c.kind === "group";
  return [
    h("header", { class: "bar" }, back({ name: group ? "group" : "chat", id: c.id }), h("h1", {}, t("bot.info"))),
    h("section", { class: "card" },
      h("div", { class: "profile-head" }, avatar(p.name, p.avatar, { big: true }),
        h("div", {}, h("p", { class: "row-title" }, p.name, botTag(p.bot, p.fpr)), h("p", { class: "hint" }, p.bot.d))),
      operatorBlock(p.bot, p.fpr, p.name),
      p.bot.cmds?.length ? [h("p", { class: "label" }, t("bot.commands")),
        h("ul", { class: "plain cmds" }, p.bot.cmds.map((x) => h("li", {}, h("code", {}, `/${x.c}`), x.d ? ` · ${x.d}` : "")))] : null,
      h("p", { class: "hint" }, group ? t("bot.readsGroup") : t("bot.readsChat")),
      h("button", { class: "link", onclick: () => go({ name: "verify", id: c.id }) }, c.verified ? t("verify.verified") : t("verify.check"))),
    h("section", { class: "card" },
      !group ? h("button", { type: "button", class: c.blocked ? "" : "danger-btn", onclick: async () => { await client.setBlocked(c.id, !c.blocked); go({ name: "chat", id: c.id }); } },
        c.blocked ? t("bot.unblock") : t("bot.block")) : null,
      group && client.isAdmin(c) ? h("button", { type: "button", class: "danger-btn", onclick: async (e) => {
        if (!(await ask({ title: t("group.removeConfirm", { name: p.name }), ok: t("bot.removeFromGroup"), danger: true }))) return;
        e.target.disabled = true;
        await client.removeMember(c.id, p.person);
        go({ name: "group", id: c.id });
      } }, t("bot.removeFromGroup")) : null,
      group && !client.isAdmin(c) ? h("p", { class: "hint" }, t("bot.onlyCreatorRemoves")) : null),
  ];
}

// --- views: linked devices ------------------------------------------------------------------
// On the new device: show a QR code, then follow the conversations arriving.
function renderLinkNew() {
  const link = view.id ? client.links.find((l) => l.id === view.id) : null;
  if (!link) {
    const input = h("input", { id: "devlabel", maxlength: 30, value: defaultDeviceLabel() });
    return [
      h("header", { class: "bar" }, back(), h("h1", {}, t("link.title"))),
      h("section", { class: "card" },
        h("p", {}, t("link.newIntro")),
        h("label", { for: "devlabel" }, t("link.deviceNameLabel")), input,
        h("button", { class: "primary", onclick: async (e) => {
          e.target.disabled = true;
          const { id } = await client.startLink(input.value.trim() || defaultDeviceLabel());
          go({ name: "linknew", id });
        } }, t("link.showCode"))),
    ];
  }
  const url = `${shareBase()}#l=${link.offer}`;
  const got = client.convs.filter((c) => c.viaLink === link.id).length;
  const waiting = link.pending?.length || 0;
  const field = h("input", { id: "linkurl", readonly: true, value: url, onfocus: (e) => e.target.select() });
  return [
    h("header", { class: "bar" }, back(), h("h1", {}, t("link.title"))),
    link.status !== "active"
      ? h("section", { class: "card" },
          h("p", {}, t("link.scanThis")),
          qrNode(url),
          h("details", {}, h("summary", {}, t("link.noCamera")),
            h("p", { class: "hint" }, t("link.linkHint")),
            field, h("button", { onclick: () => navigator.clipboard?.writeText(url) }, t("common.copyLink"))),
          h("p", { class: "hint" }, t("link.waitingOther")))
      : h("section", { class: "card" },
          h("p", { class: "row-title" }, t("link.connectedTo", { device: link.label, name: link.peerName || client.me?.name })),
          h("p", {}, t("link.codeIntro")),
          h("p", { class: "code" }, link.code),
          link.confirmed
            ? h("p", { class: "ok-text" }, t("link.codesOk"))
            : h("div", {},
                h("p", { class: "warn" }, t("link.codeQuestion")),
                h("div", { class: "actions" },
                  h("button", { class: "primary", onclick: async (e) => { e.target.disabled = true; await client.confirmLink(link.id); syncBook(); render(); } }, t("link.yesSame")),
                  h("button", { onclick: async () => {
                    await client.unlink(link.id);
                    notices.push(t("link.cancelled"));
                    go({ name: "home" });
                  } }, t("link.noDifferent")))),
          h("p", {}, got || waiting
            ? (waiting ? t("link.receivedWaiting", { n: got, waiting }) : t("link.received", { n: got }))
            : t("link.receiving")),
          h("p", { class: "hint" }, t("link.futureHint")),
          h("button", { class: "primary", onclick: () => go({ name: "home" }) }, t("link.seeConvs"))),
  ];
}

// On the existing device: the QR was scanned (link opened). Confirm, then share everything.
function renderLinkConfirm() {
  const offer = view.offer;
  const done = view.linkId ? client.links.find((l) => l.id === view.linkId) : null;
  if (offer.handoff && !client.me) { // nothing here to hand over: back to the app, which starts afresh
    forgetUrlLink();
    setTimeout(() => { location.href = appIntent("?handoff=none"); }, 50);
    return [h("header", { class: "hero" }, appLogo(), h("p", { class: "hint pulse", role: "status" }, t("handoff.back")))];
  }
  if (!client.me) return [
    h("header", { class: "hero" }, h("p", { class: "eyebrow" }, "Echo"), h("h1", {}, t("link.linkTitle"))),
    h("section", { class: "card" }, h("p", {}, t("link.noConvsHere")),
      h("button", { onclick: () => { forgetUrlLink(); go({ name: "home" }); } }, t("common.close")))];
  if (done) {
    const shared = done.shared?.length || 0;
    return [
      h("header", { class: "bar" }, h("h1", {}, t("link.linked", { device: done.label }))),
      h("section", { class: "card" },
        h("p", {}, t("link.codeIntro")),
        h("p", { class: "code" }, done.code),
        done.sharing ? h("p", { class: "hint pulse", role: "status" }, t("link.sending"))
          : h("p", {}, t("link.sent", { n: shared, name: client.me.name, device: done.label })),
        h("p", { class: "hint" }, t("link.sentHint")),
        h("button", { class: "primary", onclick: () => go({ name: "home" }) }, t("common.done"))),
    ];
  }
  // Always the warning, and one tap: a link sent by someone else must never take the conversations, nor
  // look like the expected next step.
  if (offer.handoff) return [
    h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("handoff.title"))),
    h("section", { class: "card" },
      h("p", {}, t("handoff.intro")),
      h("p", { class: "warn" }, t("handoff.warn")),
      h("button", { class: "primary big", onclick: async (e) => {
        e.target.disabled = true;
        e.target.textContent = t("link.sending");
        const tapped = Date.now();
        try {
          await client.acceptLink(offer, t("handoff.browserLabel"), { handoff: true });
          forgetUrlLink();
          go({ name: "home" }); // the install screen, now saying it is done
          // Back to the app at once: Android lets a page open an app only shortly after a tap (about 5 s).
          // Later, the screen says it is done, with "Open the Echo app".
          if (Date.now() - tapped < 4500) location.href = appIntent();
        } catch (x) { e.target.disabled = false; e.target.textContent = t("handoff.confirm"); notices.push(errText(x)); render(); }
      } }, t("handoff.confirm")),
      h("button", { class: "text", onclick: () => { forgetUrlLink(); go({ name: "home" }); location.href = appIntent("?handoff=none"); } }, t("common.cancel"))),
  ];
  const input = h("input", { id: "mylabel", maxlength: 30, value: defaultDeviceLabel() });
  return [
    h("header", { class: "bar" }, h("h1", {}, t("link.confirmTitle", { device: offer.d }))),
    h("section", { class: "card" },
      h("p", {}, t("link.confirmIntro", { device: offer.d })),
      h("p", { class: "warn" }, t("link.confirmWarn")),
      h("label", { for: "mylabel" }, t("link.thisDeviceName")), input,
      h("div", { class: "actions" },
        h("button", { class: "primary", onclick: async (e) => {
          e.target.disabled = true;
          e.target.textContent = t("link.sending");
          try {
            const link = await client.acceptLink(offer, input.value.trim() || defaultDeviceLabel());
            forgetUrlLink();
            go({ name: "linkconfirm", offer, linkId: link.id });
            syncBook();
          } catch (x) { e.target.disabled = false; notices.push(errText(x)); render(); }
        } }, t("link.linkThis")),
        h("button", { onclick: () => { forgetUrlLink(); go({ name: "home" }); } }, t("common.cancel")))),
  ];
}


// --- address book: the person's contacts, on this device only ------------------------------------
// Read once with their agreement ("Use my contacts") and kept in Echo's storage on this device; sent
// only to the person's own linked devices, end to end encrypted (syncBook). The Android app re-reads
// them at start when already allowed (no question then).
let book = []; // [{ name, tels, emails }], sorted by name
const contactsWay = () => (inApp ? "app" : canPickApi && !pickerBroken() ? "picker" : mobile ? "none" : null);
const usingContacts = () => client.prefs.contacts === "on";
// "Write": first "To whom?", the contacts with a search, and "New contact" / "New group" on top.
const writeTarget = () => ({ name: "contacts", pick: true });
const telTail = (x) => String(x || "").replace(/\D/g, "").slice(-9);
// Mobile numbers first, for an SMS. In the Android app the order is Android's own (MainActivity puts the
// numbers the contact marks as mobile first, whatever the country), and is kept as is. Only a browser's
// contact picker, which gives no type, falls back on the shape of a few countries' mobile numbers.
const looksMobile = (x) => /^(?:\+33|0033|0)[67]\d{8}$/.test(x) || /^(?:\+32|0)4\d{8}$/.test(x) || /^(?:\+41|0)7\d{8}$/.test(x) || /^(?:\+44|0)7\d{9}$/.test(x) || /^(?:\+49|0)1[5-7]\d{8,9}$/.test(x);
function cleanBook(list) {
  const mailOk = (x) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x);
  const mobileFirst = (tels) => (inApp ? tels : [...tels.filter(looksMobile), ...tels.filter((x) => !looksMobile(x))]);
  return (Array.isArray(list) ? list : []).slice(0, 20000).map((c) => ({
    name: String(c?.name || "").trim().slice(0, 80),
    tels: mobileFirst([...new Set((Array.isArray(c?.tels) ? c.tels : []).map((x) => String(x).replace(/[^\d+]/g, "")).filter((x) => x.length >= 6))]).slice(0, 6),
    emails: [...new Set((Array.isArray(c?.emails) ? c.emails : []).map((x) => String(x).trim().toLowerCase()).filter(mailOk))].slice(0, 6),
  })).filter((c) => c.name && (c.tels.length || c.emails.length)).sort((a, b) => a.name.localeCompare(b.name, formatLocale()));
}
async function readContacts() {
  if (inApp) return window.EchoContacts.all(); // null when refused
  const res = await navigator.contacts.select(["name", "tel", "email"], { multiple: true });
  return res.map((c) => ({ name: c.name?.[0], tels: c.tel, emails: c.email }));
}
async function useContacts() {
  let list;
  try { list = await readContacts(); } catch (e) { if (e?.name === "AbortError") return false; console.warn(e); list = null; }
  if (!list) {
    await client.setPrefs({ contacts: "off", contactsAsked: true });
    notices.push(t("contacts.refused"));
    return false;
  }
  book = cleanBook(list);
  await client.store.set("addressBook", book);
  await client.setPrefs({ contacts: "on", contactsAsked: true });
  syncBook();
  return true;
}
// The Echo app sends the phone's contacts to the devices linked to it (a computer's browser cannot read
// contacts), end to end encrypted through the link, and again whenever they change. A browser takes
// them; the app keeps reading its own phone's. Unlinked: they go.
function syncBook() { if (inApp && usingContacts() && book.length) client.sendBook(book); }
async function onBookFromLink(list, link) {
  if (inApp) return;
  if (list === null) {
    if (client.prefs.bookFrom !== link.id) return;
    book = [];
    await client.store.set("addressBook", []);
    await client.setPrefs({ contacts: "off", bookFrom: null, bookFromLabel: null });
    return;
  }
  book = cleanBook(list);
  await client.store.set("addressBook", book);
  await client.setPrefs({ contacts: "on", contactsAsked: true, bookFrom: link.id, bookFromLabel: link.label });
}

// The phone's contacts, read again whenever Echo comes back to the front (a contact added or changed in
// the Contacts app shows here), at most every 10 seconds.
let bookReadAt = 0;
// Back to the front, or the network is back: the relays reconnect at once.
function wake() {
  wokeAt = Date.now();
  client?.wake();
  setTimeout(() => document.getElementById("netbar")?.replaceWith(renderFooter()), OFFLINE_AFTER_MS + 500); // the banner, if still offline
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });
window.addEventListener("online", wake);
window.echoResumed = () => {
  wake();
  backInEcho(true); // the Android app comes back to the front: it was in the background meanwhile
  if (client?.me && Date.now() - bookReadAt > 10000) loadBook();
};
async function loadBook() {
  if (!book.length) { try { book = cleanBook(await client.store.get("addressBook")); } catch { book = []; } }
  if (inApp && usingContacts() && window.EchoAndroid?.contactsAllowed?.()) {
    bookReadAt = Date.now();
    window.EchoContacts.all().then(async (list) => {
      if (!list) return;
      book = cleanBook(list);
      await client.store.set("addressBook", book);
      syncBook(); // to the linked devices, if they changed
      if (["contacts", "home", "person", "write"].includes(view.name) && !document.activeElement?.matches?.("textarea, input")) render();
    });
  }
}

function tabBar(current) {
  const tab = (name, ic, label, dot = false) => h("button", { type: "button", "aria-current": current === name ? "page" : null, onclick: () => go({ name }) },
    typeof ic === "string" ? icon(ic) : ic, h("span", {}, label), dot ? h("span", { class: "tab-dot", "aria-label": t("posts.new") }) : null);
  return h("nav", { class: "tabbar", "aria-label": t("tabs.label") },
    tab("home", "message-square", t("tabs.chats")), tab("contacts", "users", t("tabs.contacts")),
    social ? tab("social", social.icon(), social.label(), current !== "social" && social.hasNew()) : null);
}

// Second welcome screen: use the contacts of this phone (or say simply why not).
function renderContactsAsk() {
  const way = contactsWay();
  const skip = async () => { await client.setPrefs({ contacts: "off", contactsAsked: true }); go({ name: "home" }); };
  const use = async (e) => {
    e.target.disabled = true;
    const ok = await useContacts();
    go(ok ? { name: "contacts" } : { name: "home" });
  };
  if (way === "none") return [
    h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("contacts.unavailableTitle"))),
    h("section", { class: "card" }, h("p", {}, t("contacts.unavailable")),
      h("button", { class: "primary big", onclick: async () => { await client.setPrefs({ contactsAsked: true }); go({ name: "home" }); } }, t("contacts.understood"))),
  ];
  return [
    h("header", { class: "hero" }, appLogo(),
      h("h1", { class: "t-title-l" }, t("contacts.askTitle")),
      h("p", { class: "lede" }, t("contacts.askText"))),
    h("section", { class: "card" },
      h("p", { class: "promise" }, icon("lock", "inline"), h("span", {}, t("contacts.promise"))),
      h("button", { class: "primary big", onclick: use }, t("contacts.use")),
      h("button", { class: "text", onclick: () => { view.skipping = true; render(); } }, t("contacts.skip"))),
    view.skipping ? h("section", { class: "card", role: "alertdialog", "aria-labelledby": "skipt" },
      h("p", { class: "row-title", id: "skipt" }, t("contacts.skipTitle")),
      h("p", {}, t("contacts.skipText")),
      h("div", { class: "actions stack" },
        h("button", { class: "primary", onclick: use }, t("contacts.use")),
        h("button", { onclick: skip }, t("contacts.skip")))) : null,
  ];
}

// The Contacts tab: people already on Echo with you, invitations sent, then the address book.
function renderContacts() {
  const q = (view.q || "").trim().toLowerCase();
  const has = (v) => !q || String(v || "").toLowerCase().includes(q);
  const directs = client.convs.filter((c) => c.kind === "direct" && !c.removed);
  const echoTels = new Set(directs.map((c) => telTail(c.contact?.tel)).filter(Boolean));
  const echoMails = new Set(directs.map((c) => c.contact?.email?.toLowerCase()).filter(Boolean));
  const onEcho = directs.filter((c) => has(convTitle(c))).sort((a, b) => convTitle(a).localeCompare(convTitle(b), formatLocale()));
  const invited = client.invites.filter((i) => i.status === "pending" && i.kind !== "group" && has(i.label));
  const others = book.filter((p) => !p.tels.some((x) => echoTels.has(telTail(x))) && !p.emails.some((x) => echoMails.has(x)))
    .filter((p) => has(p.name) || (q && (p.tels.some((x) => x.includes(q.replace(/[^\d+]/g, "") || "~")) || p.emails.some(has))));
  const MAX = 400;
  const way = contactsWay();
  const search = h("input", { id: "csearch", type: "search", autocomplete: "off", placeholder: t("contacts.search"), "aria-label": t("contacts.search"), value: view.q || "",
    // Only the results are redrawn: re-creating the field on each letter would put the caret back at the
    // start (letters typed backwards) and break the keyboard's word in progress.
    oninput: (e) => {
      view.q = e.target.value;
      const fresh = h("div", {}, ...[renderContacts()].flat().filter(Boolean)).querySelector("#contacts-results");
      const old = document.getElementById("contacts-results");
      if (fresh && old) old.replaceWith(fresh); else render();
    } });
  const row = (title, sub, av, onclick, extra) => h("li", {}, h("button", { class: "row", onclick }, av,
    h("span", { class: "row-main" }, h("span", { class: "row-top" }, h("span", { class: "row-title" }, title, extra || null)), sub ? h("span", { class: "row-sub" }, sub) : null)));
  // "Write" opens this list as "To whom?" (view.pick): a person goes straight to the message.
  const pick = !!view.pick;
  const here = { name: "contacts", pick: view.pick, q: view.q };
  const toolRow = (ic, label, onclick) => h("li", {}, h("button", { class: "row tool-row", onclick }, h("span", { class: "avatar tool-icon", "aria-hidden": "true" }, icon(ic)),
    h("span", { class: "row-main" }, h("span", { class: "row-title" }, label))));
  if (pick && !ui.pickFocused) { ui.pickFocused = true; queueMicrotask(() => document.getElementById("csearch")?.focus()); }
  if (!pick) ui.pickFocused = false;
  return [
    pick ? h("header", { class: "bar" }, back(), h("h1", {}, t("compose.title"))) : h("header", { class: "bar home-bar" },
      h("button", { class: "me-btn", "aria-label": t("settings.title"), title: t("settings.title"), onclick: () => go({ name: "security" }) }, avatar(client.me.name, myAvatar(), { small: true })),
      h("h1", { class: "t-title-l" }, t("contacts.title"))),
    !usingContacts() && androidBrowser ? h("section", { class: "card" },
      h("p", { class: "row-title" }, t("contacts.useCardTitle")), h("p", { class: "hint" }, t("contacts.inApp")),
      h("button", { class: "primary", onclick: () => go({ name: "getApp", next: "write" }) }, icon("smartphone", "inline"), t("contacts.installApp"))) : null,
    !usingContacts() && !androidBrowser && way && way !== "none" ? h("section", { class: "card" },
      h("p", { class: "row-title" }, t("contacts.useCardTitle")), h("p", { class: "hint" }, t("contacts.useCardText")),
      h("button", { class: "primary", onclick: async (e) => { e.target.disabled = true; await useContacts(); render(); } }, t("contacts.use"))) : null,
    !usingContacts() && !androidBrowser && way === "none" ? h("p", { class: "hint" }, t("contacts.unavailable")) : null,
    usingContacts() && book.length && !pick ? h("p", { class: "promise small" }, icon("lock", "inline"), h("span", {},
      client.prefs.bookFrom ? t("contacts.synced", { n: book.length, device: client.prefs.bookFromLabel || "?" }) : t("contacts.kept", { n: book.length }))) : null,
    search,
    pick ? h("ul", { class: "list tools" },
      toolRow("user-plus", t("contacts.new"), () => go({ name: "write", from: here })),
      toolRow("users", t("home.newGroup"), () => go({ name: "newgroup" })),
      canScan() ? toolRow("qr-code", t("contacts.scan"), () => go({ name: "scan" })) : null)
    : h("div", { class: "actions contact-actions" },
      canScan() ? h("button", { type: "button", onclick: () => go({ name: "scan" }) }, icon("qr-code", "inline"), t("contacts.scan")) : null,
      h("button", { type: "button", onclick: () => go({ name: "write", from: here }) }, icon("user-plus", "inline"), t("contacts.new"))),
    h("div", { id: "contacts-results" },
    onEcho.length ? h("p", { class: "section-title" }, t("contacts.onEcho", { n: onEcho.length })) : null,
    onEcho.length ? h("ul", { class: "list" }, onEcho.map((c) => {
      const peer = c.people?.find((p) => !p.me);
      return row(convTitle(c), null, avatar(convTitle(c), peer?.avatar, { verified: c.verified, bot: !!peer?.bot, hue: hueOf(c) }), () => go({ name: "chat", id: c.id }),
        c.verified ? h("span", { class: "verified-tag", title: t("contacts.verified") }, icon("shield-check")) : null);
    })) : null,
    invited.length ? h("p", { class: "section-title" }, t("contacts.invited", { n: invited.length })) : null,
    invited.length ? h("ul", { class: "list" }, invited.map((i) => row(i.label || t("default.invitation"), i.dm ? t("dm.waiting", { group: i.dm.group }) : t(i.linkSent === false ? "pending.notSentTitle" : "home.notOpened"), avatar(i.label, null, { pending: true }), () => go({ name: "pending", id: i.id })))) : null,
    others.length ? h("p", { class: "section-title" }, t("contacts.notYet", { n: others.length })) : null,
    others.length ? h("ul", { class: "list" }, others.slice(0, MAX).map((p) => row(p.name, [p.tels[0], p.emails[0]].filter(Boolean).join(" · "), avatar(p.name, null),
      () => go(pick ? { name: "write", p, from: here } : { name: "person", p })))) : null,
    others.length > MAX ? h("p", { class: "hint" }, t("contacts.tooMany", { n: others.length - MAX })) : null,
    q && !onEcho.length && !invited.length && !others.length ? h("p", { class: "hint" }, t("contacts.none")) : null),
    pick ? null : tabBar("contacts"),
  ];
}

// Someone from the address book who is not on Echo with you yet.
function renderPerson() {
  const p = view.p;
  if (!p) return go({ name: "contacts" });
  return [
    h("header", { class: "bar" }, back({ name: "contacts", q: view.q }), h("h1", {}, p.name)),
    h("section", { class: "card person" },
      avatar(p.name, null, { big: true }),
      h("p", { class: "row-title" }, p.name),
      h("ul", { class: "plain" }, [...p.tels, ...p.emails].map((x) => h("li", { class: "hint" }, x))),
      h("p", { class: "hint" }, t("contacts.notOnEcho", { name: p.name })),
      h("div", { class: "actions stack" },
        h("button", { class: "primary big", onclick: () => go({ name: "write", p }) }, t("contacts.writeTo", { name: p.name })),
        canScan() ? h("button", { onclick: () => go({ name: "scan" }) }, icon("qr-code", "inline"), t("contacts.scanTheirs")) : null)),
  ];
}

// The one screen to start a conversation: with someone from the address book (view.p), or someone new
// (their name, and a number or an address if known). Echo prepares the message with its link; the person
// sends it from the app they choose (the text message or email only carries a link; everything after
// stays in Echo). view.from: where "back" goes.
function renderWrite() {
  const known = view.p || null;
  const pre = view.prefill;
  if (pre) delete view.prefill;
  const choose = (id, list) => (list.length > 1 ? h("select", { id }, list.map((x) => h("option", { value: x }, x))) : null);
  const telSel = known ? choose("wtel", known.tels) : null, mailSel = known ? choose("wmail", known.emails) : null;
  const text = h("textarea", { id: "wtext", rows: 4, maxlength: 2000, placeholder: t("write.placeholder"), "aria-label": t("write.placeholder") });
  if (pre?.text) text.value = pre.text;
  // Someone new: the fields; the ways to send follow what is typed (a number: SMS, WhatsApp…).
  const name = known ? null : h("input", { id: "wname", autocomplete: "off", maxlength: 40, placeholder: t("compose.namePlaceholder"), oninput: () => draw() });
  const tel = known ? null : h("input", { id: "wphone", type: "tel", autocomplete: "off", placeholder: t("compose.phonePlaceholder"), oninput: () => draw() });
  const email = known ? null : h("input", { id: "wemail", type: "email", autocomplete: "off", placeholder: t("compose.emailPlaceholder"), oninput: () => draw() });
  const fill = (people) => {
    const q = people?.[0];
    if (!q || known) return;
    name.value = q.name || ""; tel.value = q.tel || ""; email.value = q.email || "";
    draw();
  };
  const person = () => {
    if (known) return { name: known.name, tels: telSel ? [telSel.value] : known.tels, emails: mailSel ? [mailSel.value] : known.emails };
    const tv = tel.value.replace(/[^\d+]/g, ""), ev = email.value.trim();
    return { name: name.value.trim(), tels: tv.length >= 6 ? [tv] : [], emails: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ev) ? [ev] : [] };
  };
  // The ways offered: on a phone, its SMS app first (when there is a number), WhatsApp, email, the Share
  // menu; on a computer, which has no SMS app, WhatsApp (web or app), Signal, email, or the link copied.
  const ways = (p) => {
    const t0 = p.tels[0], m0 = p.emails[0], intl = t0 ? intlPhone(t0) : null;
    if (mobile) return [t0 && "sms", intl && "wa", m0 && "email", canShare && "other",
      !t0 && !m0 && !canShare && "sms", !t0 && !m0 && !canShare && "email"].filter(Boolean);
    const mac = /Macintosh/.test(navigator.userAgent); // Messages on a Mac sends SMS through the iPhone
    return [...(m0 && !t0 ? ["email", "wa"] : ["wa"]), intl && "signal", t0 && mac && "sms", !t0 && !m0 && "email", "copy"].filter(Boolean);
  };
  const LABEL = { sms: "write.startSms", wa: "write.startWa", email: "write.startEmail", other: "write.startOther", signal: "write.startSignal", copy: "write.startCopy" };
  const start = async (how, e) => {
    const p = person();
    if (!known && !p.name && !p.tels.length && !p.emails.length) { name.focus(); return; }
    const msg = text.value.trim();
    if (!msg) { text.focus(); return; }
    // A computer opens WhatsApp or Signal in a new tab: opened now, at the tap (later, it would be blocked).
    const win = !mobile && (how === "wa" || how === "signal") ? window.open("", "_blank") : null;
    if (win) win.opener = null; // WhatsApp or Signal's page cannot redirect Echo's tab
    const b = e.currentTarget, label = b.textContent;
    b.disabled = true;
    b.textContent = t("write.preparing"); // at once: the link takes a moment (keys, a relay)
    const contact = { name: p.name || p.tels[0] || p.emails[0] };
    if (how !== "email" && p.tels[0]) contact.tel = p.tels[0];
    if ((how === "email" || !p.tels[0] || !known) && p.emails[0]) contact.email = p.emails[0];
    const r = await client.createInvite({ label: contact.name, contact, text: msg });
    if (!r) { win?.close(); b.disabled = false; b.textContent = label; return; }
    const rec = client.invites.find((i) => i.id === r.id);
    rec.via = how; // the app chosen to send it: "send again" reopens that one
    await setLinkSent(r.id, false);
    go({ name: "pending", id: r.id });
    const txt = inviteTexts(rec);
    if (how === "other" || how === "copy") {
      try {
        if (how === "other") await navigator.share({ text: txt.sms });
        else { await navigator.clipboard.writeText(txt.sms); notices.push(t("write.copied")); }
        await setLinkSent(r.id, true); // shared, or copied to paste: done here
        render();
      } catch {}
      return;
    }
    const way = linkHref(rec);
    if (!way) return;
    if (way.text) { try { await navigator.clipboard.writeText(way.text); } catch {} } // some SMS apps ignore the body
    watchReturn(r.id);
    if (win) win.location.href = way.href; else location.href = way.href;
  };
  const actions = h("div", { class: "actions stack" });
  function draw() {
    const list = ways(person());
    actions.replaceChildren(...list.map((how, i) => [
      how === "email" && mailSel ? [h("label", { for: "wmail" }, t("write.address")), mailSel] : null,
      h("button", { type: "button", class: i === 0 ? "primary big" : "button", onclick: (e) => start(how, e) }, t(LABEL[how]))]).flat(2).filter(Boolean));
  }
  draw();
  if (!known) queueMicrotask(draw); // after a re-render has put back what was typed
  const pick = !known && !inApp && canPick && !usingContacts() ? h("button", { type: "button", onclick: async () => {
    try {
      const can = await navigator.contacts.getProperties?.().catch(() => null) || ["name", "tel", "email"];
      const res = await navigator.contacts.select(["name", "tel", "email"].filter((x) => can.includes(x)), { multiple: false });
      fill(res.map((c) => ({ name: c.name?.[0] || "", tel: c.tel?.[0] || "", email: c.email?.[0] || "" })));
    } catch (x) { if (x?.name !== "AbortError") console.warn(x); }
  } }, icon("users", "inline"), t("compose.pickContact")) : null;
  if (pre?.people?.length) queueMicrotask(() => fill(pre.people));
  return [
    h("header", { class: "bar chat-bar" }, back(view.from || (known ? { name: "person", p: known } : { name: "home" })),
      known
        ? h("span", { class: "title-button static" }, avatar(known.name, null, { small: true }), h("span", { class: "tb-text" }, h("span", { class: "title" }, known.name)))
        : h("h1", {}, t("compose.title"))),
    h("section", { class: "card write" },
      pick,
      known ? null : [h("label", { for: "wname" }, t("compose.toWhom")), name,
        h("label", { for: "wphone" }, t("compose.phone")), tel,
        h("label", { for: "wemail" }, t("compose.email")), email,
        h("label", { for: "wtext" }, t("compose.message"))],
      telSel ? [h("label", { for: "wtel" }, t("write.number")), telSel] : null,
      text,
      h("p", { class: "you-send" }, t("write.youSend")),
      actions,
      h("p", { class: "hint" }, t("write.hint"))),
  ];
}

// --- Android: the browser hands over to the Echo app -----------------------------------------------
// In an Android browser, once the person has written (a reply, an invitation): Echo continues in the
// app only (contacts, reliable notifications). The conversations follow through a device link.
const needsApp = () => androidBrowser && client.me && !client.tor
  && (client.convs.length || client.joins.length || client.invites.length || client.links.some((l) => l.handoff));
// "Install the app" in the Android browser, with a profile: the state goes into the APK (transfer.js), and
// this copy keeps still from now on. Without a profile: the plain APK. next: where the person was going.
const apkHere = () => new URL("../echo.apk", location.href).href; // same site (elixirecho.org, its mirror)
async function downloadApk(mark) {
  const apk = await (await fetch(apkHere(), { cache: "no-store" })).arrayBuffer();
  const url = URL.createObjectURL(new Blob([markApk(apk, mark)], { type: "application/vnd.android.package-archive" }));
  const a = h("a", { href: url, download: "echo.apk" });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120000);
}
async function startTransfer(next, { open = false } = {}) {
  const { mark, transfer } = await createTransfer(client.store, { next, web: onOldWeb ? "old" : "" });
  await client.save();
  await client.pause(transfer);
  if (open) location.href = appIntent(`?transfer=${encodeURIComponent(mark)}`); // the app is there already
  else await downloadApk(mark);
  go({ name: "home" });
}
function installButton(cls, label, next, { open = false } = {}) {
  if (!client?.me || client.tor) return h("a", { class: cls, href: APK_URL, download: "echo.apk" }, icon("smartphone", "inline"), label);
  return h("button", { class: cls, onclick: async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = t("moved.preparing");
    try { await startTransfer(next, { open }); } catch (x) { b.disabled = false; b.textContent = label; notices.push(errText(x)); render(); }
  } }, icon("smartphone", "inline"), label);
}
// This browser's state went to the app (or is on its way): nothing goes on here.
function renderMoved() {
  const tr = client.moved;
  if (tr.status === "claimed") return [
    h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("wall.doneTitle"))),
    h("section", { class: "card" }, h("p", {}, t("wall.doneText")),
      h("a", { class: "button primary big", href: appIntent() }, t("wall.open"))),
  ];
  if (!ui.movedChecked) { // taken by the app meanwhile?
    ui.movedChecked = true;
    transferState(client.pool.relays.map((r) => r.url), tr.seed).then(async (st) => {
      if (st === "taken") { await client.pause({ ...tr, status: "claimed" }); render(); }
    });
  }
  return [
    h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("moved.title"))),
    h("section", { class: "card" },
      h("p", {}, t("moved.text")),
      h("button", { class: "primary big", onclick: async (e) => { e.currentTarget.disabled = true; try { await downloadApk(tr.mark); } catch (x) { notices.push(errText(x)); } render(); } }, icon("smartphone", "inline"), t("moved.again")),
      h("a", { class: "button", href: appIntent(`?transfer=${encodeURIComponent(tr.mark)}`) }, t("moved.open")),
      h("button", { class: "text", onclick: async (e) => {
        e.currentTarget.disabled = true;
        const relays = client.pool.relays.map((r) => r.url);
        if ((await transferState(relays, tr.seed)) === "taken") { await client.pause({ ...tr, status: "claimed" }); return render(); }
        await cancelTransfer(relays, tr.seed);
        await client.store.set("transfer", { ...tr, status: "cancelled" });
        location.reload(); // starts again, with the relays
      } }, t("moved.stay"))),
  ];
}
function renderWall() {
  // Done once everything went to the app; a new invitation answered here since then goes too.
  const moved = client.links.some((l) => l.handoff && l.status === "active") && !client.joins.some((j) => j.status === "waiting");
  if (moved) return [
    h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("wall.doneTitle"))),
    h("section", { class: "card" }, h("p", {}, t("wall.doneText")),
      // One button: the app if it is there; else Android comes back here (#reinstall), which installs it
      // with the conversations in it.
      h("a", { class: "button primary big", href: appIntent("", `${location.origin}${location.pathname}#reinstall`) }, t("wall.open"))),
  ];
  return [
    h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("wall.title"))),
    h("section", { class: "card" },
      h("p", {}, t(client.joins.length || client.convs.length ? "wall.textReplied" : "wall.text")),
      installButton("button primary big", t("wall.install"), ""),
      h("p", { class: "hint" }, t("wall.installHint")),
      installButton("button", t("wall.continue"), "", { open: true }),
      h("p", { class: "hint" }, t("wall.continueHint"))),
  ];
}

// Android browser: Echo is used in its app (contacts, reliable notifications, the scanner), offered from the
// first screen. The browser stays possible ("Continue in the browser", remembered on this device); an
// invitation is still read and answered here first, then renderWall.
const webChosen = () => { try { return localStorage.getItem("echo-web-ok") === "1"; } catch { return false; } };
function renderGetApp() {
  const fresh = !client.me;
  return [
    h("header", { class: "hero welcome" }, appLogo(),
      h("h1", { class: "t-title-l" }, t("getapp.title")),
      h("p", { class: "lede" }, t("getapp.lede")),
      h("ul", { class: "perks" },
        h("li", {}, icon("users"), t("getapp.contacts")),
        h("li", {}, icon("bell"), t("getapp.notify")),
        h("li", {}, icon("qr-code"), t("getapp.scan")))),
    h("section", { class: "card" },
      installButton("button primary big", t("wall.install"), view.next),
      h("p", { class: "hint" }, t("wall.installHint")),
      // Already installed: open it (a new profile there), or move this one there with its conversations.
      fresh ? h("a", { class: "button", href: appIntent("", true) }, t("getapp.open"))
        : installButton("button", t("wall.continue"), view.next, { open: true }),
      fresh ? null : h("p", { class: "hint" }, t("wall.continueHint"))),
    fresh
      ? h("button", { class: "text", onclick: () => { try { localStorage.setItem("echo-web-ok", "1"); } catch {} ui.webOk = true; render(); } }, t("getapp.browser"))
      : h("button", { class: "text", onclick: () => go({ name: "home" }) }, t("getapp.later")),
  ];
}

// In the app: take the conversations from the browser of this phone (a device link, without QR code:
// the offer goes to the browser directly).
async function startHandoff(from) {
  if (!client.me) go({ name: "handoff" }); // the waiting screen at once, not the welcome screen meanwhile
  const { fragment, id } = await client.startLink(t("handoff.appLabel"), { sameDevice: true });
  const web = from === "old" ? OLD_WEB : ECHO_WEB; // "first": the app's first launch, see above
  go({ name: "handoff", id, web });
  window.EchoAndroid?.openInBrowser(`${web}#l=${fragment}&h=1`);
}
// The one conversation the app just took from the browser, if there is only one: a conversation, or an
// invitation answered there whose sender has not come back yet (still a "join").
const onlyOne = () => {
  const waiting = client.joins.filter((j) => j.status === "waiting");
  if (client.convs.length === 1 && !waiting.length) return { name: "chat", id: client.convs[0].id };
  if (!client.convs.length && waiting.length === 1 && !client.invites.length) return { name: "join", joinId: waiting[0].id };
  if (!client.convs.length && !waiting.length && client.invites.length === 1) return { name: "pending", id: client.invites[0].id };
  return null;
};
// Where the app goes once it has everything: the person was about to write to someone → the contacts
// (asked first), else the one conversation taken, else the list.
const afterHandoff = (link) => {
  if (link.handoffNext === "write") return usingContacts() ? writeTarget() : contactsWay() === "app" ? { name: "contactsAsk" } : { name: "write" };
  return onlyOne() || { name: "home" };
};
function renderTransferIn() {
  return [h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("transfer.title"))),
    h("section", { class: "card" }, h("p", { class: "hint pulse", role: "status" }, t(view.checking ? "transfer.checking" : "transfer.taking")),
      // The browser did not answer (closed, or it could not open the app): again, or a new profile here.
      view.checking ? h("button", { type: "button", onclick: () => window.EchoAndroid?.openInBrowser(view.url) }, t("transfer.retry")) : null,
      view.checking ? h("button", { type: "button", class: "text", onclick: () => go({ name: "home" }) }, t("transfer.startFresh")) : null)];
}
function renderHandoff() {
  if (!view.id) return [h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("handoff.title"))),
    h("section", { class: "card" }, h("p", { class: "hint pulse", role: "status" }, t("handoff.waiting")))];
  const link = client.links.find((l) => l.id === view.id);
  if (!link) return go({ name: "home" });
  const done = !!link.handoffDone;
  if (done) { link.handoffSeen = true; client.save(); return go(afterHandoff(link)); } // nothing to tap: the next step at once
  return [
    h("header", { class: "hero" }, appLogo(), h("h1", { class: "t-title-l" }, t("handoff.title"))),
    h("section", { class: "card" },
      h("p", { class: done ? "ok-text" : "hint pulse", role: "status" },
        done ? t("handoff.done") : link.status === "active" ? t("handoff.receiving") : t("handoff.waiting")),
      done
        ? h("button", { class: "primary big", onclick: () => go(afterHandoff(link)) }, t("handoff.see"))
        : h("button", { class: "text", onclick: () => window.EchoAndroid?.openInBrowser(`${view.web || ECHO_WEB}#l=${link.offer}&h=1`) }, t("handoff.reopen")),
      done || client.me ? null : h("button", { class: "text", onclick: () => go({ name: "home" }) }, t("handoff.skip"))),
  ];
}

function renderFooter() {
  const open = relayStatus.filter((r) => r.state === "open").length;
  // Not during the first seconds, nor right after coming back to the front (the relays reconnect, and the
  // system often gives the network back a few seconds late).
  const offline = relayStatus.length > 0 && open === 0 && Date.now() - Math.max(startedAt, wokeAt) > OFFLINE_AFTER_MS;
  return h("div", { class: `netbar${offline ? " off" : ""}`, id: "netbar", role: "status" },
    offline ? (client?.tor ? [icon("shield", "inline"), t("tor.notConnected")] : [icon("wifi-off", "inline"), t("common.offline")]) : null);
}

const wide = matchMedia("(min-width: 900px)");
const SPLIT_VIEWS = ["home", "chat", "pending", "group", "verify", "contacts", "person", "write"];
const VIEWS = {
  home: renderHome, archived: renderArchived, compose: renderCompose, send: renderSend, pending: renderPending, join: renderJoin,
  newgroup: renderNewGroup, group: renderGroup, chat: renderChat, verify: renderVerify, security: renderSecurity,
  member: renderMember, handover: renderHandOver, forward: renderForward, search: renderSearch, linknew: renderLinkNew, linkconfirm: renderLinkConfirm, scan: renderScan, handoff: renderHandoff, transferIn: renderTransferIn, appearance: renderAppearance, contactsAsk: renderContactsAsk, getApp: renderGetApp, contacts: renderContacts, person: renderPerson, write: renderWrite, botinfo: renderBotInfo, about: renderAbout,
};

// The "Posts" tab (web/app/social/): short posts inside one's groups. Deleting that folder removes the tab.
social = await import("../social/social.js").then((m) => m.mount({
  h, avatar, icon, t, client: () => client, render, ask, attachment, prepareFile,
  openGroup: (id) => go({ name: "chat", id }), newGroup: () => go({ name: "newgroup" }),
  linkify, list: (names) => new Intl.ListFormat(getLang(), { type: "conjunction" }).format(names), ago: fmtWhen, tabBar, me: () => client?.me ? { ...client.me, avatar: myAvatar() } : null,
})).catch((e) => { console.error(e); return null; });
if (social) VIEWS.social = social.view;
let postsTimer = null; // a share of a share shows up later: draw the screen again then
const armPostsTimer = () => {
  clearTimeout(postsTimer);
  const at = social?.nextAt?.();
  if (!at) return;
  postsTimer = setTimeout(render, Math.min(Math.max(at - Date.now() + 20, 0), 3600000));
};

let lastViewKey = "";
const viewKey = () => [view.name, view.id, view.joinId, view.invite?.s, view.groupId, view.offer?.s, view.linkId, view.person, view.pick, view.p?.name].join("|");

// The open conversation's hue (Prairie) for the screens that belong to it.
function viewHue() {
  if (!["chat", "group", "verify", "botinfo"].includes(view.name)) return null;
  return hueOf(client.convs.find((c) => c.id === view.id));
}
function render() {
  // Leaving the conversation gives up an edit in progress (the message stays as it was).
  if (ui.editing && !(view.name === "chat" && view.id === ui.editing.convId)) ui.editing = null;
  // Keep what is being typed across re-renders triggered by incoming events (same screen only).
  const active = document.activeElement?.id;
  let caret = null;
  try { const a = document.activeElement; if (a && typeof a.selectionStart === "number") caret = [a.selectionStart, a.selectionEnd]; } catch {}
  const values = {};
  root.querySelectorAll("input[id]:not([type=checkbox]), textarea[id], select[id]").forEach((el) => { if (el.value) values[el.id] = el.value; });
  const before = lastViewKey;
  const oldList = root.querySelector(".messages");
  ui.atBottom = !oldList || lastViewKey !== viewKey() || oldList.scrollHeight - oldList.scrollTop - oldList.clientHeight < 80;
  if (scan && view.name !== "scan") stopScan(); // leaving the scanner turns the camera off
  const pending = takeInviteFromUrl();
  // In the app: what the browser handed over is all here. Go on to the next step once, from the waiting
  // screen or from the list (Android may have reloaded the app in the background meanwhile).
  const moved = inApp && client?.me && ["home", "handoff"].includes(view.name) ? client.links.find((l) => l.role === "new" && l.handoffDone && !l.handoffSeen) : null;
  if (moved) { moved.handoffSeen = true; client.save(); view = afterHandoff(moved); }
  let content;
  if (pending && view.name !== "chat" && !(view.name === "join" && view.invite?.s === pending.s)) view = { name: "join", invite: pending };
  const linkOffer = takeLinkFromUrl();
  if (linkOffer && !(view.name === "linkconfirm" && view.offer?.s === linkOffer.s)) view = { name: "linkconfirm", offer: linkOffer };
  let wallClass = ["chat", "group", "pending", "write"].includes(view.name) ? " wall" : "";
  let mainClass = `view-${view.name}${wallClass}`;
  try {
    if (!client.me && !["join", "linknew", "linkconfirm", "handoff", "transferIn"].includes(view.name)) content = androidBrowser && !ui.webOk && !webChosen() ? renderGetApp() : renderOnboarding();
    // A new invitation can always be read and answered here; then the install screen.
    else if (!inApp && client.isMoved()) content = renderMoved();
    else if (needsApp() && view.name !== "linkconfirm" && !(view.name === "join" && view.invite && !client.joins.some((j) => b64u.enc(j.secret) === view.invite.s))) content = renderWall();
    else content = (VIEWS[view.name] || renderHome)();
    // A view that handed over to another while rendering (an invitation waiting for someone, become a
    // conversation): the page is named after the one shown.
    if (mainClass.split(" ")[0] !== `view-${view.name}`) {
      wallClass = ["chat", "group", "pending", "write"].includes(view.name) ? " wall" : "";
      mainClass = `view-${view.name}${wallClass}`;
    }
    // Wide screen: the conversation list stays on the left, the open conversation on the right.
    if (content !== undefined && client.me && wide.matches && SPLIT_VIEWS.includes(view.name)) {
      const right = view.name === "home"
        ? [h("div", { class: "pane-empty" }, appLogo(), h("p", {}, t("home.pickOne")))]
        : [content].flat();
      content = h("div", { class: "split" },
        h("aside", { class: "pane-list", "aria-label": t("home.title") }, ...[renderHome()].flat()),
        h("section", { class: `pane-main view-${view.name}${wallClass}`, "data-hue": viewHue() }, ...right));
      mainClass = "view-split";
    }
  } catch (e) {
    // A bad record must never lock the user out of the app: show the error, keep the app usable.
    console.error(e);
    view = { name: "home" };
    content = h("section", { class: "card" }, h("p", { class: "warn" }, t("common.renderError", { error: String(e.message || e) })),
      h("button", { onclick: () => render() }, t("common.backToChats")));
  }
  if (content === undefined) return; // the view redirected and rendered already
  const noticeEls = notices.map((n, i) => h("div", { class: "notice", role: "alert" }, n,
    h("button", { class: "link", onclick: () => { notices.splice(i, 1); render(); } }, t("common.ok"))));
  const kids = [topBar(), h("main", { class: mainClass, "data-hue": mainClass === "view-split" ? null : viewHue() }, ...noticeEls, ...[content].flat()), renderFooter(), renderSheet(), renderConvSheet(), renderPanel(), renderLinkAsk(), renderAsk()].filter(Boolean);
  // Most data changes (receipts, keys, profiles, a save) change nothing on screen: then the screen is left
  // as it is. Rebuilding it anyway reset what the browser holds there (the mouse's hover, which shows a
  // message's buttons on a computer; scrolling; a selection), and made the page flicker every few seconds.
  const sig = kids.map((k) => k.outerHTML).join("");
  if (sig === lastSig && root.childElementCount === kids.length) {
    lastViewKey = viewKey();
    armPostsTimer();
    return;
  }
  lastSig = sig;
  root.replaceChildren(...kids);
  if (ui.sheet) queueMicrotask(() => { placeMsgMenu(); document.querySelector(".msg-menu .react-btn, .msg-menu button")?.focus({ preventScroll: true }); }); // keyboard users land in the menu
  const unread = client.convs.reduce((a, c) => a + (c.unread || 0), 0);
  document.title = unread ? `(${unread}) Echo` : "Echo";
  if (unread > ui.unread) buzz(15); // a new message elsewhere
  ui.unread = unread;
  lastViewKey = viewKey();
  armPostsTimer();
  if (lastViewKey !== before) return;
  for (const [id, v] of Object.entries(values)) { const el = document.getElementById(id); if (el && !el.value) el.value = v; }
  if (active) {
    const el = document.getElementById(active);
    el?.focus();
    if (caret) try { el.setSelectionRange(...caret); } catch {} // focus() alone may put the caret at the start
  }
}

// Re-render on data changes, except on the screens where the user is filling a form or sending links.
function onChange() {
  if (background) return; // woken in the background: nothing is drawn
  if (ui.sheet || ui.panel) return; // a menu or form is open: do not rebuild the screen under the finger
  if (["compose", "send", "newgroup", "security", "write"].includes(view.name)) return;
  if ((view.name === "linkconfirm" && !view.linkId) || (view.name === "linknew" && !view.id)) return; // being filled in
  render();
}

// Stored data is encrypted; with a passcode set, nothing can be read before it is entered.
function unlockScreen(store) {
  return new Promise((resolve) => {
    const input = h("input", { id: "pass", type: "password", autocomplete: "current-password", required: true });
    const err = h("p", { class: "warn", hidden: true });
    const form = h("form", { class: "card", onsubmit: async (e) => {
      e.preventDefault();
      e.submitter && (e.submitter.disabled = true);
      err.hidden = true;
      try { await store.unlock(input.value); resolve(); }
      catch (x) { err.textContent = errText(x); err.hidden = false; e.submitter && (e.submitter.disabled = false); input.select(); }
    } },
      h("label", { for: "pass" }, t("unlock.label")), input, err,
      h("button", { class: "primary", type: "submit" }, t("unlock.button")),
      h("p", { class: "hint" }, t("unlock.hint")));
    root.replaceChildren(h("main", {}, h("header", { class: "hero" }, h("p", { class: "eyebrow" }, "Echo"), h("h1", {}, t("unlock.title"))), form));
    input.focus();
  });
}

function renderSecurity() {
  const store = client.store;
  const p1 = h("input", { id: "p1", type: "password", autocomplete: "new-password", minlength: 6 });
  const p2 = h("input", { id: "p2", type: "password", autocomplete: "new-password", minlength: 6 });
  const msg = h("p", { class: "hint" });
  return [
    h("header", { class: "bar" }, back(), h("h1", {}, t("settings.title"))),
    profileCard(),
    installCard(),
    appearanceCard(),
    versionCard(),
    prefsCard(),
    ringtoneCard(),
    torCard(),
    h("section", { class: "card" },
      h("p", { class: "section-title" }, t("settings.dataTitle")),
      h("p", {}, store.mode === "passcode"
        ? t("settings.dataPasscode")
        : t("settings.dataBrowserKey")),
      h("form", { onsubmit: async (e) => {
        e.preventDefault();
        if (p1.value.length < 6) { msg.textContent = t("settings.passTooShort"); return; }
        if (p1.value !== p2.value) { msg.textContent = t("settings.passMismatch"); return; }
        e.submitter && (e.submitter.disabled = true);
        await store.setPasscode(p1.value);
        go({ name: "security" });
      } },
        h("label", { for: "p1" }, store.mode === "passcode" ? t("settings.newPass") : t("settings.choosePass")), p1,
        h("label", { for: "p2" }, t("settings.confirmPass")), p2, msg,
        h("div", { class: "actions" }, h("button", { class: "primary", type: "submit" }, store.mode === "passcode" ? t("settings.changePass") : t("settings.setPass")))),
      store.mode === "passcode" ? h("div", { class: "actions" },
        h("button", { onclick: () => { store.lock(); location.reload(); } }, t("settings.lockNow")),
        h("button", { onclick: async () => { await store.setPasscode(null); go({ name: "security" }); } }, t("settings.removePass"))) : null,
      h("p", { class: "hint" }, t("settings.passHint"))),
    h("section", { class: "card" },
      h("p", { class: "section-title" }, t("settings.devicesTitle")),
      client.links.length
        ? h("ul", { class: "plain" }, client.links.map((l) => h("li", {},
            l.status === "active" ? `${t("settings.deviceLinkedOn", { device: l.label, date: new Date(l.created).toLocaleDateString(formatLocale()) })} ` : `${t("settings.deviceWaiting")} `,
            h("button", { class: "link", onclick: async () => {
              if (l.status === "active" && !(await ask({ title: t("settings.removeDeviceConfirm", { device: l.label }), ok: t("settings.removeDevice"), danger: true }))) return;
              await client.unlink(l.id);
              go({ name: "security" });
            } }, l.status === "active" ? t("settings.removeDevice") : t("common.cancel")))))
        : h("p", { class: "hint" }, t("settings.noDevices")),
      h("p", {}, t("settings.devicesHow")),
      h("div", { class: "actions" },
        canScan() ? h("button", { class: "primary", onclick: () => go({ name: "scan" }) }, icon("qr-code", "inline"), t("settings.scanCode")) : null,
        h("button", { onclick: () => go({ name: "linknew" }) }, t("settings.showCode"))),
      h("p", { class: "hint" }, t("settings.devicesHint"))),
    h("section", { class: "card" },
      h("p", { class: "section-title" }, t("settings.keysTitle")),
      h("p", {}, t("settings.keysText")),
      h("p", { class: "hint" }, window.OC_CODE_HASH ? t("settings.codeVerified", { hash: window.OC_CODE_HASH.slice(0, 16) }) : t("settings.codeUnverified"))),
    howItWorks(),
  ];
}

// Install as an app (PWA): from the browser's own prompt where there is one (Chrome, Edge, Android),
// with instructions elsewhere (iPhone/iPad: Safari's Share menu). Hidden once Echo runs installed.
// The event itself is caught by theme.js, which runs before anything else (see there).
let installPrompt = window.echoInstallPrompt || null;
window.addEventListener("echo-installable", () => { installPrompt = window.echoInstallPrompt; render(); });
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; render(); });
window.addEventListener("appinstalled", () => { installPrompt = null; render(); });
const installed = () => inApp || matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
function installCard() {
  if (installed()) return null;
  const notSafari = /CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent);
  const how = installPrompt ? null
    : isIOS ? (notSafari ? t("install.iosSafari") : t("install.ios"))
    : /Android/.test(navigator.userAgent) ? t("install.android") : t("install.other");
  return h("section", { class: "card" },
    h("p", { class: "section-title" }, icon("smartphone", "inline"), t("install.title")),
    h("p", {}, t("install.why")),
    installPrompt
      ? h("button", { class: "primary", onclick: async () => { await installPrompt.prompt(); await installPrompt.userChoice.catch(() => {}); installPrompt = null; render(); } }, t("install.button"))
      : h("p", { class: "hint" }, how));
}

// The bar at the top: a new version to restart into, else a standing invitation to install Echo
// (shown to everyone who uses it in a browser tab, once they have a profile: not dismissible).
function topBar() {
  if (ui.updateReady) return h("div", { class: "topbar", role: "status" },
    icon("rotate-ccw"), h("span", { class: "topbar-text" }, t("update.ready")),
    h("button", { class: "primary", onclick: () => location.reload() }, t("update.restart")));
  if (!client?.me || installed() || ["join", "linknew", "linkconfirm", "getApp"].includes(view.name)) return null;
  if (needsApp() || client.isMoved()) return null; // the screen itself is about the app already
  if (androidBrowser) return h("div", { class: "topbar", role: "region", "aria-label": t("getapp.title") }, // Android: the app, not a web app
    h("img", { class: "topbar-icon", src: "img/icon-192.png", alt: "" }),
    h("span", { class: "topbar-text" }, t("install.barApp")),
    h("button", { class: "primary", onclick: () => go({ name: "getApp" }) }, t("install.button")));
  const how = isIOS ? (/CriOS|FxiOS|EdgiOS|OPiOS/.test(navigator.userAgent) ? t("install.iosSafari") : t("install.ios"))
    : /Android/.test(navigator.userAgent) ? t("install.android") : t("install.other");
  return h("div", { class: "topbar", role: "region", "aria-label": t("install.title") },
    h("img", { class: "topbar-icon", src: "img/icon-192.png", alt: "" }),
    h("span", { class: "topbar-text" }, ui.installHelp ? how : [t("install.bar"), " ", h("button", { class: "link", onclick: () => go({ name: "about" }) }, t("install.more"))]),
    installPrompt
      ? h("button", { class: "primary", onclick: async () => { await installPrompt.prompt(); await installPrompt.userChoice.catch(() => {}); installPrompt = null; render(); } }, t("install.button"))
      : h("button", { class: "primary", onclick: () => { ui.installHelp = !ui.installHelp; render(); } }, ui.installHelp ? t("common.ok") : t("install.button")));
}

// What Echo does not do: the page behind "Learn more" of the install bar.
function renderAbout() {
  const point = (ic, title, text) => h("li", {}, h("span", { class: "about-icon" }, icon(ic)), h("span", {}, h("span", { class: "t-title-s" }, title), h("span", { class: "t-body-s muted" }, text)));
  return [
    h("header", { class: "bar" }, back(), h("h1", {}, t("about.title"))),
    h("section", { class: "card" },
      h("ul", { class: "about-list" },
        point("ban", t("about.adsTitle"), t("about.ads")),
        point("eye-off", t("about.trackingTitle"), t("about.tracking")),
        point("lock", t("about.dataTitle"), t("about.data")),
        point("shield-check", t("about.installTitle"), t("about.install")),
        point("triangle-alert", t("about.scamTitle"), t("about.scam")))),
    installed() ? null : installCard(),
  ];
}

// Updates. Every launch of the app is a navigation: the service worker then fetches the release
// manifest and moves to a newer signed version by itself. An installed app can however stay open for
// days: when it comes back to the foreground (and every 6 hours) ask for the current release and
// offer to restart into it.
async function checkUpdate() {
  const sw = navigator.serviceWorker?.controller;
  if (!sw || !window.OC_CODE_HASH || ui.updateReady) return;
  navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {}); // sw.js itself
  const res = await new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = (e) => resolve(e.data);
    sw.postMessage({ type: "status" }, [ch.port2]);
    setTimeout(() => resolve(null), 15000);
  });
  if (res?.ok && res.hash && res.hash !== window.OC_CODE_HASH) { ui.updateReady = true; render(); }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkUpdate(); });
setInterval(checkUpdate, 6 * 3600 * 1000);

// Theme (four palettes) and light/dark: stored on this device, applied at once (theme.js).
const THEME_INFO = { prairie: "appearance.prairie", pop: "appearance.pop", jardin: "appearance.jardin", terrasse: "appearance.terrasse" };
function appearanceCard() {
  if (!window.echoTheme) return null;
  return h("section", { class: "card" },
    h("button", { class: "row", type: "button", onclick: () => go({ name: "appearance" }) },
      h("span", { class: "row-main" }, h("span", { class: "row-title" }, t("appearance.title")), h("span", { class: "row-sub" }, t("look.row"))),
      icon("chevron-right", "inline")));
}

// --- Appearance: theme, light or dark, accent colour, chat wallpaper, bubbles, text size --------
const ACCENT_DOT = { bleuet: "#3E5AA8", ocean: "#0B6A9E", lagon: "#0B6E63", prairie: "#2F6E24", moutarde: "#7A5600", abricot: "#A2461A", coquelicot: "#B0322A", framboise: "#A32A5E", lavande: "#6446B0", ardoise: "#4A5562" };
function renderAppearance() {
  const T = window.echoTheme;
  if (!T) return go({ name: "security" });
  const L = T.get();
  const look = (next) => { T.look(next); render(); };
  // A small conversation on the current wallpaper, with the real bubbles.
  const msg = (from, text, time, first) => h("li", { class: `msg ${from}${first ? " first" : ""} last` },
    h("div", { class: "bubble" }, h("span", { class: "text" }, text), h("span", { class: "meta" }, time, from === "me" ? h("span", { class: "ticks read" }, icon("check-check")) : null)));
  const preview = h("div", { class: "look-preview wall", "aria-hidden": "true" },
    h("ul", { class: "messages" }, msg("me", t("look.preview.out1"), "09:18", true), msg("peer", t("look.preview.in1"), "09:20", true), msg("me", t("look.preview.out2"), "09:22", true)));
  const radio = (on, label, onclick, attrs = {}, ...children) => h("button", { type: "button", role: "radio", "aria-checked": on ? "true" : "false", "aria-label": label, title: label, onclick, ...attrs }, ...children);
  const accents = h("div", { class: "accent-dots", role: "radiogroup", "aria-label": t("look.accent") },
    radio(L.accent === "auto", t("look.accent.auto"), () => look({ accent: "auto" }), { class: "accent-dot auto" }),
    Object.entries(ACCENT_DOT).map(([n, c]) => radio(L.accent === n, t(`look.accent.${n}`), () => look({ accent: n }), { class: "accent-dot", style: `--dot:${c}` })));
  const walls = h("div", { class: "wall-grid", role: "radiogroup", "aria-label": t("look.wall") },
    T.WALLS.map((w) => {
      const shown = w === "auto" ? ({ prairie: "prairie", jardin: "menthe", pop: "aube", terrasse: "abricot" })[L.theme] : w;
      return radio(L.wall === w, t(`look.wall.${w}`), () => look({ wall: w }), { class: "wall-pick" },
        h("span", { class: "wall-swatch", "data-wall-preview": shown }), h("span", {}, t(`look.wall.${w}`)));
    }));
  const steps = Object.keys(T.TEXT);
  const size = h("input", { id: "look-text", type: "range", min: 0, max: steps.length - 1, step: 1, value: steps.indexOf(L.text), "aria-label": t("look.text"),
    oninput: (e) => look({ text: steps[Number(e.target.value)] }) });
  const colored = toggle("look-bubbles", t("look.bubbles"), t("look.bubblesHint"), L.bubbles !== "plain", (on) => look({ bubbles: on ? "colored" : "plain" }));
  return [
    h("header", { class: "bar" }, back({ name: "security" }), h("h1", {}, t("appearance.title"))),
    preview,
    themeCards(),
    h("section", { class: "card" }, h("p", { class: "label" }, t("look.accent")), accents, colored),
    h("section", { class: "card" }, h("p", { class: "label" }, t("look.wall")), walls),
    h("section", { class: "card" }, h("p", { class: "label" }, t("look.text")),
      h("div", { class: "text-size" }, h("span", { style: "font-size:.8rem" }, "A"), size, h("span", { style: "font-size:1.3rem" }, "A"))),
  ];
}

function themeCards() {
  const T = window.echoTheme;
  const { theme, mode } = T.get();
  const choose = (next) => { T.set(next, T.get().mode); render(); };
  const cards = h("div", { class: "theme-cards", role: "radiogroup", "aria-label": t("appearance.theme") }, T.THEMES.map((name) => {
    const on = name === theme;
    // Each card previews the theme itself: its own data-theme on the card.
    return h("button", { type: "button", class: `theme-card${on ? " on" : ""}`, role: "radio", "aria-checked": on ? "true" : "false", tabindex: on ? "0" : "-1",
      "data-theme-preview": name, onclick: () => choose(name),
      onkeydown: (e) => {
        const i = T.THEMES.indexOf(name), d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        choose(T.THEMES[(i + d + T.THEMES.length) % T.THEMES.length]);
        queueMicrotask(() => document.querySelector(".theme-card.on")?.focus());
      } },
      h("span", { class: "mini", "aria-hidden": "true" }, h("span", { class: "mini-theirs" }), h("span", { class: "mini-mine" })),
      h("span", { class: "theme-name t-title-s" }, name[0].toUpperCase() + name.slice(1)),
      h("span", { class: "t-label muted" }, t(THEME_INFO[name])));
  }));
  const seg = h("div", { class: "segmented", role: "radiogroup", "aria-label": t("appearance.mode") }, T.MODES.map((md) =>
    h("button", { type: "button", role: "radio", "aria-checked": md === mode ? "true" : "false", class: md === mode ? "on" : "", onclick: () => { T.set(T.get().theme, md); render(); } },
      icon(md === "system" ? "monitor" : md === "light" ? "sun" : "moon"), t(`appearance.${md}`))));
  return h("section", { class: "card" },
    h("p", { class: "label" }, t("appearance.theme")), cards,
    h("p", { class: "label" }, t("appearance.mode")), seg);
}

// An avatar: an emoji (or the initial), or a photo, made tiny (64 px, 16 colours, 1.5 KB at most) to
// travel in messages. Used for one's profile and for a group's picture. onChange(emoji, photo).
// For a group, the camera is the back one ("Take a photo") rather than a selfie.
function picChooser(chosen, photo, onChange, { selfie = true } = {}) {
  const note = h("p", { class: "hint", role: "status" });
  const take = async (input) => {
    const f = input.files[0];
    input.value = "";
    ways.hidden = true;
    if (!f) return;
    note.textContent = t("profile.photoPreparing");
    try {
      photo = await avatarPhoto(f);
      note.textContent = "";
      picks.querySelectorAll(".pick").forEach((x) => { x.classList.remove("on"); x.setAttribute("aria-checked", "false"); });
      photoTile.classList.add("on"); photoTile.setAttribute("aria-checked", "true");
      drawPhotoTile(); onChange(chosen, photo);
    } catch (e) { note.textContent = errText(e); }
  };
  // Two ways: the camera (a selfie for one's profile) or a picture of the phone.
  const pickFile = h("input", { type: "file", accept: "image/*", hidden: true, onchange: () => take(pickFile) });
  const selfieFile = h("input", { type: "file", accept: "image/*", capture: selfie ? "user" : "environment", hidden: true, onchange: () => take(selfieFile) });
  const ways = h("div", { class: "actions photo-ways", hidden: true },
    canCamera() ? h("button", { type: "button", onclick: () => { window.EchoAndroid?.frontCamera?.(selfie); selfieFile.click(); } }, icon("camera", "inline"), t(selfie ? "profile.selfie" : "group.takePhoto")) : null,
    h("button", { type: "button", onclick: () => { window.EchoAndroid?.frontCamera?.(false); pickFile.click(); } }, icon("image", "inline"), t("profile.choosePhoto")));
  const photoTile = h("button", { type: "button", class: `pick photo-pick${photo ? " on" : ""}`, role: "radio", "aria-checked": photo ? "true" : "false", "aria-label": t("profile.photo"),
    onclick: () => { if (canCamera()) ways.hidden = !ways.hidden; else pickFile.click(); } });
  const drawPhotoTile = () => photoTile.replaceChildren(...(photo ? [h("img", { src: `data:image/png;base64,${photo}`, alt: "" })] : [icon("camera"), h("span", { class: "photo-pick-label" }, t("profile.photo"))]));
  drawPhotoTile();
  const picks = avatarPicker(photo ? undefined : chosen, (a) => { chosen = a; photo = null; photoTile.classList.remove("on"); photoTile.setAttribute("aria-checked", "false"); drawPhotoTile(); onChange(chosen, photo); }, { none: true });
  picks.prepend(photoTile);
  return [picks, ways, pickFile, selfieFile, note];
}

function profileCard() {
  const name = h("input", { id: "pname", maxlength: 40, value: client.me.name, autocomplete: "given-name" });
  let chosen = client.me.avatar || null;
  let photo = client.me.photo || null; // base64 PNG, or null
  const saved = h("p", { class: "ok-text", hidden: true }, t("settings.saved"));
  const head = h("span", {});
  const drawHead = () => head.replaceChildren(avatar(client.me.name, photo ? `data:image/png;base64,${photo}` : chosen, { big: true }));
  drawHead();
  const chooser = picChooser(chosen, photo, (a, d) => { chosen = a; photo = d; drawHead(); });
  return h("section", { class: "card profile" },
    h("div", { class: "profile-head" }, head,
      h("div", {}, h("p", { class: "row-title" }, client.me.name), h("p", { class: "hint" }, t("settings.profileHint")))),
    h("label", { for: "pname" }, t("settings.firstName")), name,
    h("p", { class: "label" }, t("common.avatar")),
    ...chooser,
    h("button", { class: "primary", onclick: async () => { await client.setProfile({ name: name.value.trim(), avatar: chosen, photo }); saved.hidden = false; go({ name: "security" }); } }, t("settings.save")),
    saved,
    h("p", { class: "hint" }, t("settings.profileChangeHint")));
}

// Notifications without any server: shown while the app is open in the background (a tab, or a phone
// that has not frozen the page yet). Closed app = nothing, until a push service exists.
const canNotify = "Notification" in window;
// The Android app, woken while closed (BackgroundFetch.java): the page runs unseen for a few seconds, to post
// real notifications in place of the generic "New message", then says it is done.
const background = location.hash === "#bg";
async function enableNotifications() {
  if (!canNotify) return false;
  const perm = await Notification.requestPermission();
  await client.setPrefs({ notify: perm === "granted" });
  if (perm === "granted") await enablePush();
  return perm === "granted";
}

// Notifications when Echo is closed: this device subscribes to its browser's push service with its
// own VAPID key, and gives the address to its contacts inside each conversation (see push.js). What
// arrives is a content-free wake-up: the service worker shows "New message", nothing else.
const canPush = "PushManager" in window && "serviceWorker" in navigator;
async function enablePush() {
  if (inApp && !client.tor && Notification.permission === "granted") return enableUnifiedPush();
  if (!canPush || client.tor || !canNotify || Notification.permission !== "granted") return;
  try {
    const reg = await navigator.serviceWorker.ready;
    let vapid = await client.store.get("vapid");
    if (!vapid) { vapid = await newVapid(); await client.store.set("vapid", vapid); }
    let sub = await reg.pushManager.getSubscription();
    const subKey = sub?.options?.applicationServerKey ? b64u.enc(new Uint8Array(sub.options.applicationServerKey)) : null;
    if (sub && subKey !== vapid.pub) { await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64u.dec(vapid.pub) });
    const direct = DIRECT_PUSH_HOSTS.includes(new URL(sub.endpoint).hostname);
    const via = direct ? null : PUSH_FORWARDERS[0] || null;
    ui.pushState = direct || via ? "ok" : "noForwarder";
    const cur = client.pushTarget;
    if (!cur || cur.e !== sub.endpoint || cur.vp !== vapid.pub || cur.via !== via) await client.setPushTarget({ e: sub.endpoint, vp: vapid.pub, vk: vapid.priv, via });
  } catch (e) { console.warn("push", e); ui.pushState = "failed"; }
}
// Android app: the UnifiedPush distributor of the phone (ntfy, built into /e/OS) gives the address;
// the app adds its RFC 8291 keys, since UnifiedPush only carries encrypted messages (push.js).
async function enableUnifiedPush() {
  const P = window.EchoPush;
  try {
    const ds = P.distributors();
    if (!ds.length) { ui.pushState = "noDistributor"; return; }
    let vapid = await client.store.get("vapid");
    if (!vapid) { vapid = await newVapid(); await client.store.set("vapid", vapid); }
    let keys = await client.store.get("webpushKeys");
    if (!keys) { keys = await newWebPushKeys(); await client.store.set("webpushKeys", keys); }
    try { window.EchoPush.keys?.(keys.priv.d, keys.auth, keys.p256dh); } catch {} // so that a call rings while Echo is closed
    const st = P.state();
    const pkg = ds.some((d) => d.pkg === st.pkg) ? st.pkg : ds[0].pkg;
    let endpoint = st.pkg === pkg && st.endpoint ? st.endpoint : null;
    if (!endpoint) {
      const r = await P.register(pkg, vapid.pub);
      endpoint = r.type === "endpoint" ? r.value : null;
    }
    if (!endpoint) { ui.pushState = "failed"; return; }
    if (!validPushEndpoint(endpoint)) { ui.pushState = "serverNotListed"; return; }
    ui.pushState = "ok";
    const cur = client.pushTarget;
    if (!cur || cur.e !== endpoint || cur.vp !== vapid.pub || cur.k !== keys.p256dh) {
      await client.setPushTarget({ e: endpoint, vp: vapid.pub, vk: vapid.priv, via: null, k: keys.p256dh, a: keys.auth });
    }
  } catch (e) { console.warn("unifiedpush", e); ui.pushState = "failed"; }
}
// Android app: a newer APK on the website (checked by the app at start), installed on request or, once
// approved, by the app itself in the background. Only an announcement signed by Echo's update key
// (update-sig.js, post-quantum) is offered and approved: the app installs nothing else.
let update = null; // { info, state: "idle" | "busy" | "allow" | "failed", error }
function signedInfo(info) {
  if (!info?.latest) return info || {};
  if (!updateSigned(info.latest)) { console.warn("update: announcement not signed by Echo's key, ignored"); return { ...info, latest: undefined, unsigned: true }; }
  try { window.EchoUpdate.approve(info.latest.sha256); } catch {}
  return info;
}
function updateInfo() {
  if (!inApp || !window.EchoUpdate) return null;
  if (!update) { try { update = { info: signedInfo(window.EchoUpdate.info()), state: "idle" }; } catch { update = { info: {}, state: "idle" }; } }
  return update;
}
async function installUpdate() {
  update.state = "busy";
  render();
  // Read android.json again (a newer APK may have been published since) and check its signature first.
  try { update.info = signedInfo(await window.EchoUpdate.check()); } catch {}
  if (!update.info.latest) { update.state = "failed"; update.error = "not signed"; render(); return; }
  const r = await window.EchoUpdate.install();
  update.state = r === "ok" ? "idle" : r === "permission" ? "allow" : "failed";
  update.error = r;
  render();
}
// Settings (app): the installed version, and a check on request. "Update" reads android.json again
// before downloading (Updater.install): the one read at the last check may describe an older APK.
function versionCard() {
  const u = updateInfo();
  if (!u) return null;
  const note = u.info.latest ? t("update.version", { v: u.info.latest.versionName }) : u.checked ? t("update.upToDate") : null;
  return h("section", { class: "card" },
    h("p", { class: "section-title" }, t("update.title")),
    h("p", { class: "hint" }, t("update.current", { v: u.info.currentName || "?" })),
    note ? h("p", {}, note) : null,
    u.info.latest ? h("p", { class: "hint" }, t("update.willClose")) : null,
    u.info.latest
      ? h("button", { class: "primary", disabled: u.state === "busy", onclick: installUpdate }, u.state === "busy" ? t("update.downloading") : t("update.install"))
      : h("button", { onclick: async (e) => { e.target.disabled = true; e.target.textContent = t("update.checking"); update = { info: signedInfo(await window.EchoUpdate.check()), state: "idle", checked: true }; render(); } }, t("update.check")));
}
function updateBanner() {
  const u = updateInfo();
  if (!u?.info?.latest) return null;
  return h("section", { class: "tip" },
    h("span", { class: "tip-icon" }, icon("rotate-ccw")),
    h("span", { class: "tip-text" }, h("span", { class: "t-title-s" }, t("update.available")),
      h("span", { class: "t-body-s" }, u.state === "allow" ? t("update.allow") : u.state === "failed" ? t("update.failed", { error: u.error || "" }) : `${t("update.version", { v: u.info.latest.versionName })}. ${t("update.willClose")}`)),
    h("div", { class: "actions" },
      h("button", { class: "primary", disabled: u.state === "busy", onclick: installUpdate }, u.state === "busy" ? t("update.downloading") : t("update.install"))));
}
if (inApp) {
  window.addEventListener("echo-update", (e) => {
    try { update = { info: signedInfo(window.EchoUpdate.info()), state: e.detail.type === "failed" ? "failed" : "idle", error: e.detail.type === "failed" ? e.detail.value : null }; } catch {}
    render();
  });
  // A new address from the distributor (it may change), or the registration ended there.
  window.addEventListener("echo-push", (e) => {
    if (!client?.prefs?.notify) return;
    if (e.detail.type === "endpoint" || e.detail.type === "unregistered") enablePush().then(() => render());
  });
  window.echoOpenConv = (id) => { if (client?.convs.some((c) => c.id === id)) go({ name: "chat", id }); };
  updateInfo(); // checks the signature of an update already announced, whatever screen comes first
  setTimeout(tellAppNotify, 2000); // the notification choices, for when the page is not running
}
async function disablePush() {
  if (inApp) { try { window.EchoPush.unregister(); } catch {} }
  try { (await (await navigator.serviceWorker.ready).pushManager.getSubscription())?.unsubscribe(); } catch {}
  if (client.pushTarget) await client.setPushTarget(null);
  ui.pushState = null;
}
// What a message's notification shows (Settings → Notifications): "full" who and what, "sender" who
// only, "discreet" neither who nor which group, "none" nothing. A muted conversation shows nothing.
const notifyLevel = () => client.prefs.notifyLevel || "full";
async function notify(conv, m) {
  if (!canNotify || !client.prefs.notify || Notification.permission !== "granted" || (document.visibilityState === "visible" && !background)) return;
  const level = notifyLevel();
  if (level === "none" || client.isMuted(conv)) return;
  const who = conv.kind === "group" ? (m.mentionsMe ? t("mention.notify", { name: m.sender, group: conv.name }) : `${m.sender} · ${conv.name}`) : convTitle(conv);
  const title = level === "discreet" ? "Echo" : who;
  const body = level === "full" ? (m.file || !m.text ? snippet(m) : m.text) : t("notify.newMessage");
  const opts = { body, tag: level === "discreet" ? "echo-message" : conv.id, renotify: true, icon: "img/icon-192.png", badge: "img/badge-96.png", data: { conv: conv.id } };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) return reg.showNotification(title, opts);
    const n = new Notification(title, opts);
    n.onclick = () => { window.focus(); go({ name: "chat", id: conv.id }); };
  } catch (e) { console.warn(e); }
}
// Not a message: someone joined a group, someone accepted our invitation. The conversation, and the line.
async function notifyAlert(conv, key, params) {
  if (!canNotify || !client.prefs.notify || Notification.permission !== "granted" || (document.visibilityState === "visible" && !background)) return;
  const level = notifyLevel();
  if (level === "none" || client.isMuted(conv)) return;
  const title = level === "discreet" ? "Echo" : convTitle(conv);
  const body = level === "full" || level === "sender" ? t(key, params) : t("notify.newMessage");
  const opts = { body, tag: level === "discreet" ? "echo-message" : conv.id, renotify: true, icon: "img/icon-192.png", badge: "img/badge-96.png", data: { conv: conv.id } };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) return reg.showNotification(title, opts);
    new Notification(title, opts);
  } catch (e) { console.warn(e); }
}
function notifSuggestion() {
  if (!canNotify || Notification.permission !== "default" || client.prefs.notify || ui.notifDismissed) return null;
  return h("section", { class: "tip" },
    h("span", { class: "tip-icon" }, icon("bell")),
    h("span", { class: "tip-text" }, h("span", { class: "t-title-s" }, t("home.notifTitle")), h("span", { class: "t-body-s" }, t("home.notifAsk"))),
    h("div", { class: "actions" },
      h("button", { class: "text", onclick: () => { ui.notifDismissed = true; render(); } }, t("home.notifNotNow")),
      h("button", { class: "primary", onclick: async () => { await enableNotifications(); render(); } }, t("home.notifEnable"))));
}
function toggle(id, label, hint, checked, onChange) {
  const box = h("input", { type: "checkbox", id, role: "switch", class: "switch", onchange: (e) => onChange(e.target.checked, e.target) });
  box.checked = checked;
  return h("div", { class: "pref" }, h("label", { for: id, class: "pref-label" }, h("span", {}, label), hint ? h("span", { class: "hint" }, hint) : null), box);
}
function prefsCard() {
  const p = client.prefs;
  return h("section", { class: "card" },
    h("p", { class: "section-title" }, t("settings.prefsTitle")),
    languagePicker(),
    regionPicker(),
    clockPicker(),
    canNotify ? toggle("p-notify", t("settings.notif"), t(inApp ? "settings.notifHintApp" : "settings.notifHint"), p.notify && Notification.permission === "granted",
      async (on, el) => { if (on) { el.checked = await enableNotifications(); if (!el.checked) notices.push(t("settings.notifDenied")); } else { await client.setPrefs({ notify: false }); await disablePush(); } tellAppNotify(); render(); }) : null,
    canNotify && p.notify && ui.pushState ? h("p", { class: "hint" }, t(`settings.push.${ui.pushState}`)) : null,
    inApp && p.notify && ui.pushState === "noDistributor" ? h("a", { class: "button", href: "market://details?id=io.heckel.ntfy" }, t("settings.push.installNtfy")) : null,
    canNotify && p.notify ? notifyChoices() : null,
    toggle("p-read", t("settings.readReceipts"), t("settings.readReceiptsHint"), p.readReceipts !== false, (on) => client.setPrefs({ readReceipts: on })));
}

// Notifications in detail: what a message shows, the lock screen (Android app), calls.
function choices(label, name, options, current, onPick) {
  return h("div", { class: "choices-block" },
    h("p", { class: "choices-label", id: `lbl-${name}` }, label),
    h("div", { class: "choices", role: "radiogroup", "aria-labelledby": `lbl-${name}` }, options.map(([value, text, hint]) =>
      h("button", { type: "button", role: "radio", class: "choice", "aria-checked": value === current ? "true" : "false",
        onclick: async () => { await onPick(value); render(); } },
        h("span", { class: "dot", "aria-hidden": "true" }),
        h("span", { class: "choice-text" }, h("span", {}, text), hint ? h("span", { class: "choice-hint" }, hint) : null)))));
}
function notifyChoices() {
  const p = client.prefs;
  const set = async (patch) => { await client.setPrefs(patch); tellAppNotify(); };
  return h("div", { class: "notify-choices" },
    choices(t("settings.notifShow"), "level", ["full", "sender", "discreet", "none"].map((v) => [v, t(`notif.${v}`), t(`notif.${v}Hint`)]), notifyLevel(), (v) => set({ notifyLevel: v })),
    inApp ? choices(t("settings.notifLock"), "lock", ["same", "discreet", "none"].map((v) => [v, t(`lock.${v}`), t(`lock.${v}Hint`)]), p.lockLevel || "same", (v) => set({ lockLevel: v })) : null,
    window.RTCPeerConnection ? choices(t("settings.notifCalls"), "calls", (inApp ? ["fullscreen", "notify", "silent", "open"] : ["ring", "silent"]).map((v) => [v, t(`callMode.${v}`), t(`callMode.${v}Hint`)]),
      callMode(), (v) => set({ callMode: v })) : null,
    inApp ? h("button", { type: "button", class: "text", onclick: () => { try { window.EchoNotify?.sounds(); } catch {} } }, icon("volume-2", "inline"), t("settings.notifSounds")) : null,
    inApp ? h("p", { class: "hint" }, t("settings.notifClosed")) : null);
}
const callMode = () => { const m = client.prefs.callMode || (inApp ? "fullscreen" : "ring"); return !inApp && m !== "silent" ? "ring" : m; };
// A call that must not ring here: calls set to silent, or a muted conversation.
const quietCall = (convId) => callMode() === "silent" || client.isMuted(client.convs.find((c) => c.id === convId));
// The Android app decides by itself while the page is not running: it gets these three choices.
function tellAppNotify() {
  if (!inApp || !window.EchoNotify) return;
  try { window.EchoNotify.prefs(client.prefs.notify ? notifyLevel() : "none", client.prefs.lockLevel || "same", callMode()); } catch {}
}

// The ringtone for incoming calls (each one plays when chosen).
function ringtoneCard() {
  if (!window.RTCPeerConnection) return null;
  const cur = client.prefs.ringtone || DEFAULT_RINGTONE;
  return h("section", { class: "card" },
    h("p", { class: "section-title" }, icon("phone", "inline"), t("ring.title")),
    h("div", { class: "ringtones", role: "radiogroup", "aria-label": t("ring.title") }, RINGTONE_NAMES.map((name) =>
      h("button", { type: "button", role: "radio", "aria-checked": name === cur ? "true" : "false", class: `ringtone${name === cur ? " on" : ""}`,
        onclick: async () => { previewRingtone(name); await client.setPrefs({ ringtone: name }); render(); } },
        icon(name === cur ? "volume-2" : "play"), t(`ring.${name}`)))));
}

// Files, photos and voice messages are off in Tor mode, except when every request goes through Tor
// (the Android app with Tor inside).
const filesOffTor = () => client.tor && !client.torProxied;
// Tor mode. In the Android app, Tor runs inside Echo and the whole page goes through it (onion relays and
// ordinary ones, through Tor); in a browser, it is meant for Tor Browser (onion relays only).
function torCard() {
  const on = client.tor;
  const app = inApp && !!window.EchoTor;
  const k = (key) => (app ? key.replace("tor.", "tor.app.") : key);
  return h("section", { class: "card" },
    h("p", { class: "section-title" }, icon("shield", "inline"), t("tor.title")),
    h("p", {}, on ? t(k("tor.isOn")) : t(k("tor.explain"))),
    h("ul", { class: "plain strict-list" }, h("li", {}, t(k("tor.point1"))), h("li", {}, t(k("tor.point2"))), h("li", {}, t(k("tor.point3")))),
    h("button", { class: on ? "danger-btn" : "", onclick: async () => {
      const yes = await ask(on ? { title: t("tor.askOffTitle"), lines: [t("tor.askOff1"), t("tor.askOff2")], ok: t("tor.turnOff"), danger: true }
        : { title: t("tor.askOnTitle"), lines: [t("tor.askOn1"), t(k("tor.askOn2"))], ok: t("tor.turnOn") });
      if (!yes) return;
      await client.setPrefs({ tor: !on });
      if (app) window.EchoTor.mode(!on); // the app starts or stops Tor, then reloads the page
      else location.reload();
    } }, on ? t("tor.turnOff") : t("tor.turnOn")));
}
// The Android app keeps its own copy of the choice (it must start Tor before the page loads): in step.
function syncAppTor() {
  if (!inApp || !window.EchoTor || !client) return;
  if (client.tor && !globalThis.OC_TOR_PROXIED) window.EchoTor.mode(true);
  else if (!client.tor && globalThis.OC_TOR_PROXIED) window.EchoTor.mode(false);
}

// Language of the interface: saved with the other preferences (encrypted store), applied at once.
function languagePicker() {
  const select = h("select", { id: "p-lang", onchange: async (e) => {
    const lang = e.target.value;
    setLang(lang);
    try { localStorage.setItem(LANG_KEY, lang); } catch {} // for boot.js and the unlock screen, which run before the store is open
    await client.setPrefs({ lang });
    render();
  } }, Object.entries(LANGS).map(([code, name]) => h("option", { value: code, lang: code, selected: code === getLang() }, name)));
  return h("div", { class: "pref" }, h("label", { for: "p-lang", class: "pref-label" }, h("span", {}, t("settings.language"))), select);
}

// Region format (dates, times, numbers): automatic, or forced. Each choice shows how a time and a date look.
function regionPicker() {
  const sample = (loc) => { try { const d = new Date(2026, 11, 7, 16, 30); return `${d.toLocaleTimeString(loc, { hour: "numeric", minute: "2-digit" })} · ${d.toLocaleDateString(loc, { day: "numeric", month: "short" })}`; } catch { return ""; } };
  const name = (loc) => { try { return new Intl.DisplayNames([getLang()], { type: "language" }).of(loc); } catch { return loc; } };
  const cur = client.prefs.region || "auto";
  const select = h("select", { id: "p-region", onchange: async (e) => { setRegion(e.target.value); await client.setPrefs({ region: e.target.value }); render(); } },
    h("option", { value: "auto", selected: cur === "auto" }, `${t("settings.clockAuto")} (${sample(formatLocale())})`),
    REGIONS.map((r) => h("option", { value: r, selected: r === cur }, `${name(r)} · ${sample(r)}`)));
  return h("div", { class: "pref pref-stack" }, h("label", { for: "p-region", class: "pref-label" }, h("span", {}, t("settings.region"))), select);
}

// 24 h or 12 h clock (automatic: from the region and time zone).
function clockPicker() {
  const cur = client.prefs.clock || "auto";
  return h("div", { class: "pref pref-stack" }, h("span", { class: "pref-label" }, h("span", {}, t("settings.clock"))),
    h("div", { class: "segmented", role: "radiogroup", "aria-label": t("settings.clock") }, ["auto", "24", "12"].map((c) =>
      h("button", { type: "button", role: "radio", "aria-checked": c === cur ? "true" : "false", class: c === cur ? "on" : "",
        onclick: async () => { setClock(c); await client.setPrefs({ clock: c }); render(); } },
        c === "auto" ? t("settings.clockAuto") : c === "24" ? "16:30" : t("settings.clock12")))));
}

// For the curious: what travels where. Nothing of this is needed to use the app.
function howItWorks() {
  const open = relayStatus.filter((r) => r.state === "open").length;
  return h("details", { class: "card how" },
    h("summary", {}, t("settings.howTitle")),
    h("p", {}, t("settings.howText")),
    h("p", { class: "hint" }, t("settings.relays", { open, total: relayStatus.length || DEFAULT_RELAYS.length })),
    h("p", { class: "hint" }, window.OC_CODE_HASH ? t(window.OC_SIGNED ? "settings.codeVersionSigned" : "settings.codeVersion", { hash: window.OC_CODE_HASH.slice(0, 12) }) : t("settings.codeNoCheck")),
    window.OC_UNVERIFIED ? h("p", { class: "warn" }, t("settings.codeUnverifiedWarn")) : null);
}

async function start() {
  let hint = null;
  try { hint = localStorage.getItem(LANG_KEY); } catch {}
  setLang(detectLang(hint)); // until the saved preference can be read (after unlocking)
  root.replaceChildren(h("p", { class: "loading" }, t("common.loading")));
  const store = await openStore(profile);
  if (store.locked) {
    if (background) { window.EchoAndroid?.bgDone?.(); return; } // locked by a passcode: the generic notification stays
    await unlockScreen(store);
  }
  const lang = (await store.get("prefs"))?.lang;
  setLang(detectLang(lang || hint)); // the saved choice, before anything is drawn
  root.replaceChildren(h("p", { class: "loading" }, t("common.loading")));
  client = new Client(store, {
    onChange,
    onRelayStatus: (s) => { relayStatus = s; document.getElementById("netbar")?.replaceWith(renderFooter()); },
    onNotice: (n) => { if (!notices.includes(n)) notices = [...notices, n].slice(-4); render(); },
    onMessage: (conv, m) => { if (conv.archived) client.setArchived(conv.id, false); notify(conv, m); },
    onAlert: (conv, key, params) => notifyAlert(conv, key, params),
  });
  client.t = t; // notices and chat lines from the protocol client, in the interface language
  client.onBook = onBookFromLink;
  client.onErase = onErase;
  calls = new Calls(client, { onChange: () => { renderCall(); render(); tellAppCall(); }, onLine: (id, key, params) => client.addCallLine(id, key, params), quiet: quietCall,
    onNotice: (key, params) => { const n = t(key, params); if (!notices.includes(n)) notices = [...notices, n].slice(-4); render(); }, t });
  if (globalThis.OC_TEST_RELAY || globalThis.OC_DEBUG_HOOK) window.__echo = { client, calls, go, t }; // tests and remote debugging only (set before the page loads)
  // Countdowns of ephemeral messages on the open conversation: refreshed every 5 s.
  setInterval(() => {
    const c = view.name === "chat" && client.convs.find((x) => x.id === view.id);
    if (c && c.messages?.some((m) => m.eph?.seen) && !document.activeElement?.matches?.("textarea, input")) render();
  }, 5000);
  navigator.serviceWorker?.addEventListener("message", (e) => {
    if (e.data?.type === "open" && client.convs.some((c) => c.id === e.data.conv)) go({ name: "chat", id: e.data.conv });
  });
  wide.addEventListener("change", () => render());
  await client.init();
  if (background) return backgroundRun();
  tellAppNotify(); // the app decides alone while the page is not running: it gets the current choices
  syncAppTor(); // only now does the client know whether Tor mode is on
  setClock(client.prefs.clock);
  setRegion(client.prefs.region);
  // The service worker shows the wake-up notification in the interface language.
  navigator.serviceWorker?.controller?.postMessage({ type: "notify-text", text: t("notify.newMessage") });
  if (client.prefs.notify && canNotify && Notification.permission === "granted") setTimeout(() => (client.tor ? disablePush() : enablePush()), 2000);
  try { botChecks = (await client.store.get("botChecks")) || {}; } catch {}
  await loadBook();
  // In the app, "#handoff": opened from the browser's "I installed the app" button. "#handoff=none": the
  // browser had nothing to hand over (its answer to the first-launch check below): start afresh.
  const handoffAsked = () => {
    const m = inApp && location.hash.match(/^#handoff(?:=(old|none))?$/);
    if (!m) return false;
    history.replaceState(null, "", location.pathname);
    if (m[1] === "none") { if (!client.me && view.name === "handoff") go({ name: "home" }); return true; }
    startHandoff(m[1]);
    return true;
  };
  // In the app: what the browser of this phone wrote into the APK when downloading it (or passed with
  // "continue in the app"): its profile and conversations, taken at the first launch.
  // Taken only once that browser confirms it made this transfer: anyone can write a mark into a copy of
  // the APK, or send an app link with one, and a profile planted that way (with its keys and a "linked
  // device") would let its maker read everything. The app opens the browser with the transfer's seed and
  // a one-time code (#tv=<seed>.<code>); the browser sends the code back (?transfer-ok=<code>) only if the
  // seed is the transfer it made and still holds, else "no".
  let pendingTransfer = null;
  const takeIn = async (mark) => {
    let seed = "", web = ECHO_WEB;
    try { const j = JSON.parse(mark); seed = typeof j.s === "string" ? j.s : ""; if (j.w === "old") web = OLD_WEB; } catch {}
    try { if (!seed || localStorage.getItem("echo-transfer-done") === seed) return; } catch {}
    if (client.me) return; // a profile here already: one only
    const code = b64u.enc(crypto.getRandomValues(new Uint8Array(18)));
    pendingTransfer = { mark, seed, code };
    const url = `${web}#tv=${encodeURIComponent(seed)}.${code}`;
    go({ name: "transferIn", checking: true, url });
    window.EchoAndroid?.openInBrowser(url);
  };
  const transferConfirmed = async (answer) => {
    const p = pendingTransfer;
    if (!p || client.me) return;
    pendingTransfer = null;
    const { mark, seed } = p;
    if (answer !== p.code) { // not made by this phone's browser, or taken already: nothing taken
      try { localStorage.setItem("echo-transfer-done", seed); } catch {}
      notices.push(t(answer === "taken" ? "transfer.taken" : "transfer.notConfirmed"));
      go({ name: "home" });
      return;
    }
    try {
      await takeTransfer(client.store, mark, DEFAULT_RELAYS);
      try { localStorage.setItem("echo-transfer-done", seed); } catch {}
      location.replace(location.pathname); // starts again with the state taken
    } catch (x) {
      if (x?.key) { try { localStorage.setItem("echo-transfer-done", seed); } catch {} } // final: not again
      notices.push(errText(x));
      go({ name: "home" });
    }
  };
  const fromHash = () => { const m = inApp && location.hash.match(/^#transfer=(.+)$/); if (!m) return null; history.replaceState(null, "", location.pathname); try { return decodeURIComponent(m[1]); } catch { return null; } };
  // The browser's answer (the app may have been restarted meanwhile: then the check starts again).
  const answerHash = () => { const m = inApp && location.hash.match(/^#transfer-ok=([A-Za-z0-9_-]{1,64})$/); if (!m) return false; history.replaceState(null, "", location.pathname); transferConfirmed(m[1]); return true; };
  // Browser side: the app asks whether this browser made the transfer it found (answer: the code, "taken"
  // when the app has it already, or "no").
  const transferAsked = () => {
    const m = !inApp && location.hash.match(/^#tv=([^.]{1,200})\.([A-Za-z0-9_-]{16,64})$/);
    if (!m) return false;
    history.replaceState(null, "", location.pathname);
    let seed = ""; try { seed = decodeURIComponent(m[1]); } catch {}
    const tr = client.moved;
    const ours = !!tr && tr.seed === seed && tr.status !== "cancelled";
    location.href = appIntent(`?transfer-ok=${!ours ? "no" : tr.status === "claimed" ? "taken" : m[2]}`);
    return true;
  };
  answerHash();
  transferAsked();
  if (inApp && !client.me) { const mark = fromHash() || window.EchoAndroid?.transferMark?.() || ""; if (mark) takeIn(mark); }
  else fromHash();
  // Browser: "Open the Echo app" found no app (Android came back here, often the same page: only the
  // hash changes): install it, the conversations in it.
  const reinstallAsked = () => {
    if (inApp || location.hash !== "#reinstall") return false;
    history.replaceState(null, "", location.pathname);
    if (androidBrowser && client.me && !client.isMoved()) {
      notices.push(t("moved.preparing")); render();
      startTransfer("").then(() => { notices = notices.filter((n) => n !== t("moved.preparing")); render(); },
        (x) => { notices = [errText(x)]; render(); });
    }
    return true;
  };
  reinstallAsked();
  // Just taken: on to where the person was going.
  if (inApp && client.me) {
    const tin = await client.store.get("transferIn").catch(() => null);
    if (tin) {
      await client.store.del("transferIn");
      go(tin.next === "write" ? (usingContacts() ? writeTarget() : { name: "contactsAsk" }) : onlyOne() || { name: "home" });
    }
  }
  window.addEventListener("hashchange", () => { if (reinstallAsked() || answerHash() || transferAsked()) return; const tm = fromHash(); if (tm) { if (!client.me) takeIn(tm); return; } if (handoffAsked()) return; if (/[#&][il]=/.test(location.hash)) render(); else takeShared(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && view.name === "chat") render(); });
  window.addEventListener("resize", () => { if (ui.sheet) placeMsgMenu(); }); // the keyboard closing, the phone turned
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && (ui.sheet || ui.emoji || ui.panel)) { ui.sheet = null; ui.emoji = false; ui.panel = null; render(); } });
  render();
  takeShared();
  handoffAsked();
  resumeLive();
}

// Woken in the background: what the relays kept for us, its notifications, saved; then done. echoBgStop: the
// app is being opened (BackgroundFetch stops this page first: never two pages on the same data).
async function backgroundRun() {
  window.echoBgStop = async () => { await client.queue; await client.save(); };
  try { await client.caughtUp(15000); await client.save(); } catch (e) { console.warn(e); }
  window.EchoAndroid?.bgDone?.();
}

// Something shared to Echo from another app's Share menu (a contact card from Contacts, or text):
// the service worker keeps it for a single read, and "New message" opens filled in.
async function takeShared() {
  if (!/^#share\b/.test(location.hash)) return;
  history.replaceState(null, "", location.pathname + location.search);
  let s = null;
  try {
    const c = await caches.open("oc-share-v1");
    const r = await c.match("shared");
    await caches.delete("oc-share-v1");
    if (r) s = await r.json();
  } catch {}
  if (!s) return;
  const cards = [s.card, s.text].filter((x) => typeof x === "string" && /BEGIN:VCARD/i.test(x)).join("\n");
  const words = [s.title, s.text, s.url].filter((x) => typeof x === "string" && x && !/BEGIN:VCARD/i.test(x));
  const people = parseVCards(cards);
  go({ name: "write", prefill: { people, text: [...new Set(words)].join("\n").slice(0, 2000) } });
}

start().catch((e) => {
  root.replaceChildren(h("section", { class: "card" }, h("h1", {}, t("common.startError")), h("p", {}, errText(e))));
  console.error(e);
});
