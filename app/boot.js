// Boot: install the integrity guard (sw.js), make sure it controls this page, check that the
// code version is the pinned one, then load the app. Part of the trust root: keep it short.
const root = document.getElementById("app");
const say = (html) => { root.innerHTML = html; }; // audit-ok: fixed markup, every value passed through esc() or T()

// The few texts shown here, before the app (and its translations) can be trusted and loaded.
// Same language choice as the app: the one picked in its settings (mirrored in localStorage),
// else the browser's first supported language. Add a language by adding a block with the same keys.
const TEXTS = {
  en: {
    checking: "Checking the code…",
    howIos: "If nothing happens: tap <b>⋯</b> or <b>⇪</b>, then <b>Open in Safari</b>.",
    howAndroid: "If nothing happens: tap <b>⋮</b>, then <b>Open in browser</b>.",
    howOther: "Copy the link and open it in your usual browser.",
    openTitle: "Open Echo in your browser",
    openWhy: "You opened this link inside {app}. To keep your conversations on this phone, Echo needs your phone's browser.",
    copy: "Copy link",
    goOn: "Continue here",
    torNote: "In Tor Browser? You can continue: Echo works there, but cannot check its own code in this browser.",
    copied: "Link copied: paste it into your browser.",
    details: "Technical details",
    versionTitle: "Unrecognized code version",
    rollback: "This site is serving an older version than the one you already use: refused by default (rollback).",
    notInviter: "The code served by this site isn't the version used by the person who invited you, and it isn't signed by the project.",
    changed: "The code served by this site has changed since your last visit and isn't signed by the project.",
    expected: "Expected <code>{pin}…</code>, received <code>{hash}…</code>. A legitimate update is possible; so is a compromised site. If in doubt, ask your contact which version they use.",
    trust: "Trust this version",
    startError: "Startup error: {error}",
    anotherApp: "another app",
    openButton: "Open in my browser",
  },
  fr: {
    checking: "Vérification du code…",
    howIos: "Si rien ne se passe : touchez <b>⋯</b> ou <b>⇪</b>, puis <b>Ouvrir dans Safari</b>.",
    howAndroid: "Si rien ne se passe : touchez <b>⋮</b>, puis <b>Ouvrir dans le navigateur</b>.",
    howOther: "Copiez le lien et ouvrez-le dans votre navigateur habituel.",
    openTitle: "Ouvrez Echo dans votre navigateur",
    openWhy: "Vous avez ouvert ce lien dans {app}. Pour garder vos conversations sur ce téléphone, Echo a besoin du navigateur de votre téléphone.",
    copy: "Copier le lien",
    goOn: "Continuer ici",
    torNote: "Dans Tor Browser ? Vous pouvez continuer : Echo y fonctionne, mais ne peut pas y vérifier son propre code.",
    copied: "Lien copié : collez-le dans votre navigateur.",
    details: "Détail technique",
    versionTitle: "Version du code non reconnue",
    rollback: "Le site sert une version plus ancienne que celle que vous utilisez déjà : refusé par défaut (retour arrière).",
    notInviter: "Le code servi par ce site n'est pas la version utilisée par la personne qui vous invite, et il n'est pas signé par le projet.",
    changed: "Le code servi par ce site a changé depuis votre dernière visite et n'est pas signé par le projet.",
    expected: "Attendu <code>{pin}…</code>, reçu <code>{hash}…</code>. Une mise à jour légitime est possible ; un site compromis aussi. Dans le doute, demandez à votre contact quelle version il utilise.",
    trust: "Faire confiance à cette version",
    startError: "Erreur au démarrage : {error}",
    anotherApp: "une autre application",
    openButton: "Ouvrir dans mon navigateur",
  },
  de: {
    checking: "Code wird überprüft …",
    howIos: "Wenn nichts passiert: Tippe auf <b>⋯</b> oder <b>⇪</b>, dann auf <b>In Safari öffnen</b>.",
    howAndroid: "Wenn nichts passiert: Tippe auf <b>⋮</b>, dann auf <b>Im Browser öffnen</b>.",
    howOther: "Kopiere den Link und öffne ihn in deinem gewohnten Browser.",
    openTitle: "Öffne Echo in deinem Browser",
    openWhy: "Du hast diesen Link in {app} geöffnet. Damit deine Unterhaltungen auf diesem Handy bleiben, braucht Echo den Browser deines Handys.",
    copy: "Link kopieren",
    goOn: "Hier weitermachen",
    torNote: "Im Tor Browser? Du kannst fortfahren: Echo funktioniert dort, kann aber seinen eigenen Code nicht prüfen.",
    copied: "Link kopiert: Füg ihn in deinen Browser ein.",
    details: "Technische Details",
    versionTitle: "Unbekannte Code-Version",
    rollback: "Diese Website liefert eine ältere Version als die, die du schon nutzt: standardmäßig abgelehnt (Rollback).",
    notInviter: "Der Code dieser Website ist nicht die Version, die die Person nutzt, die dich eingeladen hat, und er ist nicht vom Projekt signiert.",
    changed: "Der Code dieser Website hat sich seit deinem letzten Besuch geändert und ist nicht vom Projekt signiert.",
    expected: "Erwartet <code>{pin}…</code>, erhalten <code>{hash}…</code>. Das kann ein legitimes Update sein, aber auch eine kompromittierte Website. Frag im Zweifel deinen Kontakt, welche Version er nutzt.",
    trust: "Dieser Version vertrauen",
    startError: "Fehler beim Start: {error}",
    anotherApp: "einer anderen App",
    openButton: "In meinem Browser öffnen",
  },
  nl: {
    checking: "Code controleren…",
    howIos: "Gebeurt er niets? Tik op <b>⋯</b> of <b>⇪</b> en dan op <b>Open in Safari</b>.",
    howAndroid: "Gebeurt er niets? Tik op <b>⋮</b> en dan op <b>Openen in browser</b>.",
    howOther: "Kopieer de link en open hem in je gewone browser.",
    openTitle: "Open Echo in je browser",
    openWhy: "Je hebt deze link geopend in {app}. Om je gesprekken op deze telefoon te bewaren, heeft Echo de browser van je telefoon nodig.",
    copy: "Link kopiëren",
    goOn: "Hier doorgaan",
    torNote: "In Tor Browser? Je kunt doorgaan: Echo werkt daar, maar kan zijn eigen code niet controleren.",
    copied: "Link gekopieerd: plak hem in je browser.",
    details: "Technische details",
    versionTitle: "Onbekende codeversie",
    rollback: "Deze site levert een oudere versie dan die je al gebruikt: standaard geweigerd (rollback).",
    notInviter: "De code van deze site is niet de versie die gebruikt wordt door degene die je heeft uitgenodigd, en hij is niet ondertekend door het project.",
    changed: "De code van deze site is veranderd sinds je laatste bezoek en is niet ondertekend door het project.",
    expected: "Verwacht <code>{pin}…</code>, ontvangen <code>{hash}…</code>. Het kan een normale update zijn, maar ook een gehackte site. Twijfel je? Vraag je contact welke versie die gebruikt.",
    trust: "Deze versie vertrouwen",
    startError: "Fout bij het starten: {error}",
    anotherApp: "een andere app",
    openButton: "Openen in mijn browser",
  },
  es: {
    checking: "Verificando el código…",
    howIos: "Si no pasa nada: toca <b>⋯</b> o <b>⇪</b> y luego <b>Abrir en Safari</b>.",
    howAndroid: "Si no pasa nada: toca <b>⋮</b> y luego <b>Abrir en el navegador</b>.",
    howOther: "Copia el enlace y ábrelo en tu navegador habitual.",
    openTitle: "Abre Echo en tu navegador",
    openWhy: "Abriste este enlace dentro de {app}. Para conservar tus conversaciones en este teléfono, Echo necesita el navegador de tu teléfono.",
    copy: "Copiar enlace",
    goOn: "Seguir aquí",
    torNote: "¿En Tor Browser? Puedes continuar: Echo funciona allí, pero no puede verificar su propio código.",
    copied: "Enlace copiado: pégalo en tu navegador.",
    details: "Detalles técnicos",
    versionTitle: "Versión del código no reconocida",
    rollback: "Este sitio ofrece una versión más antigua que la que ya usas: rechazada por defecto (reversión).",
    notInviter: "El código que ofrece este sitio no es la versión que usa la persona que te invitó, y no está firmado por el proyecto.",
    changed: "El código que ofrece este sitio ha cambiado desde tu última visita y no está firmado por el proyecto.",
    expected: "Se esperaba <code>{pin}…</code>, se recibió <code>{hash}…</code>. Puede ser una actualización legítima, o un sitio comprometido. Si tienes dudas, pregúntale a tu contacto qué versión usa.",
    trust: "Confiar en esta versión",
    startError: "Error al iniciar: {error}",
    anotherApp: "otra aplicación",
    openButton: "Abrir en mi navegador",
  },
  it: {
    checking: "Verifica del codice…",
    howIos: "Se non succede nulla: tocca <b>⋯</b> o <b>⇪</b>, poi <b>Apri in Safari</b>.",
    howAndroid: "Se non succede nulla: tocca <b>⋮</b>, poi <b>Apri nel browser</b>.",
    howOther: "Copia il link e aprilo nel tuo browser abituale.",
    openTitle: "Apri Echo nel tuo browser",
    openWhy: "Hai aperto questo link dentro {app}. Per conservare le tue conversazioni su questo telefono, Echo ha bisogno del browser del telefono.",
    copy: "Copia link",
    goOn: "Continua qui",
    torNote: "In Tor Browser? Puoi continuare: Echo funziona, ma non può verificare il proprio codice.",
    copied: "Link copiato: incollalo nel tuo browser.",
    details: "Dettagli tecnici",
    versionTitle: "Versione del codice non riconosciuta",
    rollback: "Questo sito fornisce una versione più vecchia di quella che usi già: rifiutata per impostazione predefinita (rollback).",
    notInviter: "Il codice fornito da questo sito non è la versione usata dalla persona che ti invita, e non è firmato dal progetto.",
    changed: "Il codice fornito da questo sito è cambiato dalla tua ultima visita e non è firmato dal progetto.",
    expected: "Atteso <code>{pin}…</code>, ricevuto <code>{hash}…</code>. Potrebbe essere un aggiornamento legittimo, ma anche un sito compromesso. Nel dubbio, chiedi al tuo contatto quale versione usa.",
    trust: "Fidati di questa versione",
    startError: "Errore all'avvio: {error}",
    anotherApp: "un'altra app",
    openButton: "Apri nel mio browser",
  },
  zh: {
    checking: "正在验证代码…",
    howIos: "如果没有反应：点按 <b>⋯</b> 或 <b>⇪</b>，然后选择<b>在 Safari 中打开</b>。",
    howAndroid: "如果没有反应：点按 <b>⋮</b>，然后选择<b>在浏览器中打开</b>。",
    howOther: "复制链接并在常用浏览器中打开。",
    openTitle: "请在浏览器中打开 Echo",
    openWhy: "你是在 {app} 中打开此链接的。为了把对话保存在这部手机上，Echo 需要使用手机自带的浏览器。",
    copy: "复制链接",
    goOn: "在此继续",
    torNote: "在 Tor Browser 中？可以继续：Echo 能正常使用，但无法在此浏览器中校验自身代码。",
    copied: "链接已复制：请粘贴到浏览器中。",
    details: "技术详情",
    versionTitle: "无法识别的代码版本",
    rollback: "此网站提供的版本比你已在使用的版本更旧：默认拒绝（版本回退）。",
    notInviter: "此网站提供的代码不是邀请你的人所用的版本，也没有经过项目签名。",
    changed: "此网站提供的代码自你上次访问后已更改，且未经过项目签名。",
    expected: "应为 <code>{pin}…</code>，实际收到 <code>{hash}…</code>。这可能是正常更新，也可能是网站已被攻破。如有疑问，请询问你的联系人使用的是哪个版本。",
    trust: "信任此版本",
    startError: "启动出错：{error}",
    anotherApp: "其他应用",
    openButton: "在我的浏览器中打开",
  },
};
const lang = (() => {
  let saved = null;
  try { saved = localStorage.getItem("oc-lang"); } catch {}
  if (saved in TEXTS) return saved;
  for (const l of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const primary = String(l || "").toLowerCase().split(/[-_]/)[0];
    if (primary in TEXTS) return primary;
  }
  return "en";
})();
const T = (k, p = {}) => (TEXTS[lang][k] ?? TEXTS.en[k]).replace(/\{(\w+)\}/g, (m, x) => p[x] ?? m);
const esc = (v) => String(v).replace(/[<>&"]/g, "");
document.documentElement.lang = lang;
if (root.querySelector(".loading")) root.querySelector(".loading").textContent = T("checking");

async function ask(msg) {
  const ch = new MessageChannel();
  const answer = new Promise((r) => { ch.port1.onmessage = (e) => r(e.data); });
  navigator.serviceWorker.controller.postMessage(msg, [ch.port2]);
  return answer;
}

// No service worker: usually the browser built into another app (WhatsApp, Instagram, Gmail…), or a
// private mode. Explain kindly, help to open the link in the real browser, allow going on anyway.
function unverified(reason) {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua));
  const android = /Android/.test(ua);
  const go = () => {
    window.OC_UNVERIFIED = true; // the app says it calmly in Settings
    import("./src/main.js").catch((e) => say(`<p class='loading'>${T("startError", { error: esc(e.message || e) })}</p>`));
  };
  // Inside another app (WhatsApp, Instagram…): its built-in browser may lose what Echo keeps on the
  // phone. Only then ask to open the real browser; anywhere else (a normal browser, Tor Browser, a
  // private window), just start: the missing code check is shown in Settings, not as a barrier.
  const apps = [[/WhatsApp/, "WhatsApp"], [/Instagram/, "Instagram"], [/FB_IAB|FBAN|FBAV|Messenger/, "Facebook"], [/LinkedInApp/, "LinkedIn"],
    [/Snapchat/, "Snapchat"], [/Line\//, "LINE"], [/MicroMessenger/, "WeChat"], [/Twitter/, "X"], [/musical_ly|BytedanceWebview|TikTok/, "TikTok"], [/Telegram/, "Telegram"]];
  const app = apps.find(([re]) => re.test(ua))?.[1];
  const inApp = !!app || (android && /; wv\)/.test(ua)) || (ios && !/Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua));
  if (!inApp || location.hostname.endsWith(".onion")) { go(); return; }
  const here = `${location.host}${location.pathname}${location.search}${location.hash}`;
  // Android: an intent opens the default browser; iOS 17+: x-safari-https opens Safari.
  const open = android ? `intent://${here}#Intent;scheme=https;end` : ios ? `x-safari-https://${here}` : null;
  say(`<main><section class="card welcome-card">
    <img class="app-logo" src="img/echo-icon.svg" alt="" width="64" height="64">
    <h1>${T("openTitle")}</h1>
    <p>${T("openWhy", { app: app || T("anotherApp") })}</p>
    ${open ? `<a class="button primary big" id="open" href="${esc(open)}">${T("openButton")}</a>` : ""}
    <p class="hint">${T(ios ? "howIos" : android ? "howAndroid" : "howOther")}</p>
    <div class="actions"><button class="text" id="copy">${T("copy")}</button><button class="text" id="go">${T("goOn")}</button></div>
    <p class="hint" id="copied" hidden>${T("copied")}</p>
  </section></main>`);
  document.getElementById("copy").onclick = async () => {
    try { await navigator.clipboard.writeText(location.href); document.getElementById("copied").hidden = false; } catch {}
  };
  document.getElementById("go").onclick = go;
}

// Inside the Echo Android app: the code comes from the signed APK (no service worker needed to check
// it). The app gives what its WebView lacks: the Share menu, the phone's contact picker, the contacts.
async function bootAndroid() {
  const A = window.EchoAndroid;
  const calls = new Map();
  let next = 1;
  window.EchoAndroidDone = (id, json) => { const r = calls.get(id); calls.delete(id); r?.(json ? JSON.parse(json) : null); };
  const call = (method, ...args) => new Promise((resolve) => { const id = next++; calls.set(id, resolve); A[method](id, ...args); });
  // Defined on the object itself: the WebView has read-only "contacts" and "share" of its own.
  const own = (name, value) => Object.defineProperty(navigator, name, { value, configurable: true });
  own("share", async (data) => { A.share(String([data?.text, data?.url].filter(Boolean).join(" "))); });
  own("contacts", {
    getProperties: async () => ["name", "tel", "email"],
    // One person, chosen in the phone's own contact picker. Shape of the Contact Picker API.
    select: async () => {
      const c = await call("pickContact");
      return c ? [{ name: [c.name].filter(Boolean), tel: c.tels || [], email: c.emails || [] }] : [];
    },
  });
  // Every contact, after the system's "Allow" (null if refused): [{ name, tels, emails }].
  window.EchoContacts = { all: () => call("allContacts") };
  // Notifications: Android's own, behind the Notification API the app already uses.
  function AppNotification(title, opts = {}) { A.notify(String(title), String(opts.body || ""), String(opts.data?.conv || "")); }
  Object.defineProperty(AppNotification, "permission", { get: () => (A.notificationsAllowed() ? "granted" : "default") });
  AppNotification.requestPermission = async () => ((await call("requestNotifications")) ? "granted" : "denied");
  Object.defineProperty(window, "Notification", { value: AppNotification, configurable: true, writable: true });
  // UnifiedPush (Push.java): the distributor's answers arrive as events.
  const pushWaiters = [];
  window.EchoPushEvent = (type, value) => {
    for (const w of pushWaiters.splice(0)) w({ type, value });
    window.dispatchEvent(new CustomEvent("echo-push", { detail: { type, value } }));
  };
  // Updates of the APK (Updater.java): info now, events when a check finds one or an install fails.
  window.EchoUpdateEvent = (type, value) => window.dispatchEvent(new CustomEvent("echo-update", { detail: { type, value } }));
  window.EchoUpdate = {
    info: () => JSON.parse(A.updateInfo()),
    check: async () => JSON.parse(await call("updateCheck")),
    install: () => call("updateInstall"),
    approve: (sha256) => A.updateApprove(String(sha256)),
  };
  window.EchoPush = {
    distributors: () => JSON.parse(A.pushDistributors()),
    state: () => JSON.parse(A.pushState()),
    register: (pkg, vapid) => new Promise((resolve) => {
      pushWaiters.push(resolve);
      setTimeout(() => resolve({ type: "timeout" }), 30000);
      A.pushRegister(pkg, vapid);
    }),
    unregister: () => A.pushUnregister(),
    keys: (d, auth, pub) => A.pushKeys(String(d), String(auth), String(pub)),
  };
  // Calls (CallService.java): the page's call state, and "Hang up" from the call notification.
  window.EchoCallEvent = (type) => window.dispatchEvent(new CustomEvent("echo-call", { detail: { type } }));
  window.EchoCall = { state: (s, video) => A.callState(String(s), !!video) };
  // Tor mode (EchoTor.java): Tor inside the app; "proxied" once every request of this page goes through it.
  window.EchoTor = { mode: (on) => A.torMode(!!on) };
  try { window.OC_TOR_PROXIED = typeof A.torState === "function" && A.torState() === "proxied"; } catch {}
  // Onion relays: the WebView refuses onion addresses, so in Tor mode the app opens these WebSockets
  // itself, through Tor (OnionSocket.java); nostr.js uses this for ws://….onion only.
  if (window.OC_TOR_PROXIED && typeof A.wsOpen === "function") {
    const socks = new Map();
    let next = 1;
    window.EchoWsEvent = (id, type, data) => {
      const s = socks.get(id);
      if (!s) return;
      if (type === "open") { s.readyState = 1; s.onopen?.({}); }
      else if (type === "text") s.onmessage?.({ data });
      else { s.readyState = 3; socks.delete(id); s.onerror?.({}); s.onclose?.({}); }
    };
    window.OC_ONION_WS = class {
      constructor(url) { this.readyState = 0; this.id = next++; socks.set(this.id, this); A.wsOpen(this.id, String(url)); }
      send(text) { if (this.readyState === 1) A.wsSend(this.id, String(text)); }
      close() { if (this.readyState === 3) return; this.readyState = 3; socks.delete(this.id); A.wsClose(this.id); setTimeout(() => this.onclose?.({}), 0); }
    };
  }
  // Notification choices (Settings), for when the page is not running; Android's own sound settings.
  window.EchoNotify = { prefs: (level, lock, call) => A.notifyPrefs(String(level), String(lock), String(call)), sounds: () => A.notificationSettings() };
  window.OC_APP = "android";
  try {
    // The code hash, as the service worker computes it on the web: SHA-256 of manifest.json.
    const buf = await (await fetch("manifest.json")).arrayBuffer();
    window.OC_CODE_HASH = [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("");
    window.OC_SIGNED = true;
  } catch {}
  await import("./src/main.js");
}

async function boot() {
  if (window.EchoAndroid) return bootAndroid();
  if (!("serviceWorker" in navigator)) return unverified("no service worker");
  try {
    await navigator.serviceWorker.register("sw.js", { scope: "./" });
  } catch (e) {
    return unverified(String(e.message || e).slice(0, 120));
  }
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) { location.reload(); return; } // first visit: let the guard see every request

  // Code version of the person who sent the link (prefix of its hash): pinned on a first visit.
  const invitedPin = (location.hash.match(/[#&]c=([0-9a-f]{24,64})/) || [])[1];
  const st = await ask({ type: "status", pin: invitedPin });
  if (!st.ok) {
    const why = T(st.rollback ? "rollback" : st.invited && !st.hash.startsWith(st.invited) ? "notInviter" : "changed");
    say(`<main><section class="card"><h1>${T("versionTitle")}</h1>
      <p>${why}</p>
      <p class="hint">${T("expected", { pin: esc(st.pin.slice(0, 16)), hash: esc(st.hash.slice(0, 16)) })}</p>
      <button class="primary" id="accept">${T("trust")}</button></section></main>`);
    document.getElementById("accept").onclick = async () => { await ask({ type: "accept", hash: st.hash }); location.reload(); };
    return;
  }
  window.OC_CODE_HASH = st.hash;
  window.OC_SIGNED = !!st.signed;
  await import("./src/main.js");
}

boot().catch((e) => say(`<p class='loading'>${T("startError", { error: esc(e.message || e) })}</p>`));
