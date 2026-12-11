// Publications: a preview of Echo's social layer (POC). Self-contained: main.js imports this file if it is
// there and adds a tab; deleting web/app/social/ removes everything. Nothing here leaves the device: the
// posts are examples, and what you post stays in memory until the page is reloaded.
//
// What it shows (the social layer brief, as revised with Gaël):
// - one feed, from people you follow and your groups only, newest first, no suggestions, no algorithm;
// - post types chosen by the author, filtered by the reader;
// - no likes and no counts: opinions in words, from people you follow only; a post they found aggressive or
//   dubious is folded on one line, which you can open (like "show dead" on Hacker News);
// - a cap per person per day, and an end: "You're all caught up";
// - sharing is one gesture, but a share of a share reaches people later (1 h, then 3 h): no snowball;
// - "why am I seeing this?", reporting, and a group admin deleting a post from the group everywhere.

const SVGNS = "http://www.w3.org/2000/svg";
// Lucide icons (ISC licence, like icons/sprite.svg) that the app's sprite does not have.
const PATHS = {
  newspaper: ["M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2", "M18 14h-8", "M15 18h-5", "M10 6h8v4h-8V6Z"],
  sparkles: ["M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"],
  flag: ["M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z", "M4 22v-7"],
  sliders: ["M21 4h-7", "M10 4H3", "M21 12h-9", "M8 12H3", "M21 20h-5", "M12 20H3", "M14 2v4", "M8 10v4", "M16 18v4"],
  repeat: ["m2 9 3-3 3 3", "M13 18H7a2 2 0 0 1-2-2V6", "m22 15-3 3-3-3", "M11 6h6a2 2 0 0 1 2 2v10"],
  chat: ["M7.9 20A9 9 0 1 0 4 16.1L2 22Z"],
  dots: ["M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z", "M19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z", "M5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2z"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  eye: ["M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
  clock: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "M12 6v6l4 2"],
  trash: ["M3 6h18", "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6", "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"],
  info: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z", "M12 16v-4", "M12 8h.01"],
  check: ["M20 6 9 17l-5-5"],
  pen: ["M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7", "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"],
};
function ic(name, cls = "") {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", `i so-i${cls ? ` ${cls}` : ""}`);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of PATHS[name] || []) {
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

// --- words (English and French for the preview) ------------------------------------------------------
const WORDS = {
  en: {
    tab: "Posts", title: "Posts", sub: "From people you follow and your groups. Newest first, nothing else.",
    preview: "Preview: these posts are examples and nothing leaves this device.",
    whatsNew: "What's new, {name}?", post: "Post", cancel: "Cancel", to: "To", followers: "My followers",
    typeQ: "What kind of post?", placeholder: "Write something…",
    caught: "You're all caught up", caughtSub: "That's every post since yesterday from the people you follow. Nothing more to scroll: see you tomorrow.",
    folded: "Folded: {word} for {who}", show: "Show", hide: "Fold again",
    more: "{name} posted {n} more times today", seeAll: "See them",
    opinion: "Your take", yourTake: "You: {word}", by: "{word} for {who}",
    share: "Share", shared: "You shared it", reply: "Reply", why: "Why am I seeing this?",
    whyFollow: "You follow {name}.", whyGroup: "You are a member of {group}.", whyShare: "{name}, whom you follow, shared it.",
    whyNo: "Echo never picks posts for you: no algorithm, no suggestions, no counts.",
    sharedBy: "Shared by {name}", inGroup: "in {group}",
    shareTitle: "Share with your followers", shareNow: "They will see it right away.",
    shareLater: "This is already a share: your followers will see it in {delay}. Sharing stays easy, snowballs do not.",
    shareGo: "Share", sharedToast: "Shared. Your followers see it {when}.", now: "now", inDelay: "in {delay}",
    report: "Report", reportTitle: "Report this post", reportSub: "Your report goes to the admins of {group}. They can delete it for everyone.",
    reportSubFollow: "Your report goes to the author's contacts who moderate, and you stop seeing it.",
    reasons: ["Sexual content involving minors", "Selling sex", "Weapons trafficking", "Money laundering, fraud, corruption", "Harassment or threats", "Spam or scam", "Something else"],
    reported: "Thank you. The post is hidden for you and the report was sent.",
    adminDelete: "Delete for the whole group", deleted: "Deleted from {group} on every device.", deletedLine: "Deleted by an admin of {group}",
    filters: "My filters", filterTypes: "Show these kinds of posts", showFolded: "Show folded posts open",
    cap: "At most 2 posts per person per day", done: "Done",
    hour: "1 h", hours: "{n} h",
    min: "{n} min", h: "{n} h", d: "{n} d", justNow: "now",
  },
  fr: {
    tab: "Publications", title: "Publications", sub: "Des gens que vous suivez et de vos groupes. Du plus récent au plus ancien, rien d'autre.",
    preview: "Aperçu : ces publications sont des exemples, rien ne quitte cet appareil.",
    whatsNew: "Quoi de neuf, {name} ?", post: "Publier", cancel: "Annuler", to: "Pour", followers: "Mes abonnés",
    typeQ: "Quel genre de publication ?", placeholder: "Écrivez quelque chose…",
    caught: "Vous êtes à jour", caughtSub: "C'est tout ce qu'ont publié les gens que vous suivez depuis hier. Rien de plus à faire défiler : à demain.",
    folded: "Repliée : {word} pour {who}", show: "Afficher", hide: "Replier",
    more: "{name} a publié {n} autres fois aujourd'hui", seeAll: "Voir",
    opinion: "Votre avis", yourTake: "Vous : {word}", by: "{word} pour {who}",
    share: "Partager", shared: "Partagé", reply: "Répondre", why: "Pourquoi je vois ça ?",
    whyFollow: "Vous suivez {name}.", whyGroup: "Vous êtes membre de {group}.", whyShare: "{name}, que vous suivez, l'a partagée.",
    whyNo: "Echo ne choisit jamais pour vous : ni algorithme, ni suggestions, ni compteurs.",
    sharedBy: "Partagé par {name}", inGroup: "dans {group}",
    shareTitle: "Partager avec vos abonnés", shareNow: "Ils la verront tout de suite.",
    shareLater: "C'est déjà un partage : vos abonnés la verront dans {delay}. Partager reste facile, l'effet boule de neige non.",
    shareGo: "Partager", sharedToast: "Partagé. Vos abonnés la verront {when}.", now: "tout de suite", inDelay: "dans {delay}",
    report: "Signaler", reportTitle: "Signaler cette publication", reportSub: "Le signalement va aux admins de {group}. Ils peuvent la supprimer pour tout le monde.",
    reportSubFollow: "Le signalement va aux modérateurs que l'auteur a choisis, et vous ne la voyez plus.",
    reasons: ["Contenu sexuel impliquant des mineurs", "Prostitution", "Trafic d'armes", "Blanchiment, fraude, corruption", "Harcèlement ou menaces", "Spam ou arnaque", "Autre chose"],
    reported: "Merci. La publication est masquée pour vous et le signalement est parti.",
    adminDelete: "Supprimer pour tout le groupe", deleted: "Supprimée de {group} sur tous les appareils.", deletedLine: "Supprimée par un admin de {group}",
    filters: "Mes filtres", filterTypes: "Afficher ces genres de publications", showFolded: "Ouvrir les publications repliées",
    cap: "Au plus 2 publications par personne et par jour", done: "OK",
    hour: "1 h", hours: "{n} h",
    min: "{n} min", h: "{n} h", d: "{n} j", justNow: "à l'instant",
  },
};
const TYPES = {
  news: { emoji: "📰", en: "News", fr: "Actualité" },
  opinion: { emoji: "💬", en: "Opinion", fr: "Opinion" },
  humour: { emoji: "😄", en: "Humour", fr: "Humour" },
  photo: { emoji: "📷", en: "Photo", fr: "Photo" },
  question: { emoji: "❓", en: "Question", fr: "Question" },
  good: { emoji: "🎉", en: "Good news", fr: "Bonne nouvelle" },
  help: { emoji: "🤝", en: "Helping hand", fr: "Coup de main" },
};
// Opinions in words, never counted. The last two fold a post (for people who follow those who chose them).
const TAKES = {
  insightful: { emoji: "💡", en: "insightful", fr: "instructif" },
  funny: { emoji: "😄", en: "funny", fr: "drôle" },
  touching: { emoji: "💛", en: "touching", fr: "touchant" },
  useful: { emoji: "🧰", en: "useful", fr: "utile" },
  aggressive: { emoji: "😠", en: "aggressive", fr: "agressif", folds: true },
  dubious: { emoji: "🤨", en: "dubious", fr: "douteux", folds: true },
};

const H = 3600000, M = 60000;
function samplePosts(fr) {
  const now = Date.now();
  const p = (o) => ({ id: Math.random().toString(36).slice(2), takes: {}, ...o, at: now - o.ago });
  const T = (en, f) => (fr ? f : en);
  return [
    p({ who: "Léa", av: "🌻", type: "good", ago: 14 * M, text: T("The community garden got the green light! 🌱 First planting Saturday at 10, bring gloves and good humour.", "Le jardin partagé a eu le feu vert ! 🌱 Première plantation samedi à 10 h, venez avec des gants et de la bonne humeur."), art: { hue: "sage", big: "🌱🌻🥕", cap: T("Rue des Lilas, Saturday 10:00", "Rue des Lilas, samedi 10 h") }, takes: { touching: ["Marc", "Sofia"] } }),
    p({ who: "Marc", av: "🎸", type: "opinion", ago: 52 * M, text: T("Hot take: the best way to learn an instrument is to play badly in front of friends. Every week. No exceptions.", "Avis tranché : la meilleure façon d'apprendre un instrument, c'est de jouer mal devant des amis. Toutes les semaines. Sans exception."), takes: { insightful: ["Léa"], funny: ["Tom"] } }),
    p({ who: "Club vélo", av: "🚲", group: "Club vélo", type: "news", ago: 1.6 * H, text: T("Sunday's ride moves to 9:00 because of the heat. Route unchanged: 42 km, two stops, one bakery.", "La sortie de dimanche passe à 9 h à cause de la chaleur. Parcours inchangé : 42 km, deux pauses, une boulangerie."), author: "Nadia", authorAv: "🐝", link: { title: T("Route: Lakes loop (42 km)", "Parcours : boucle des lacs (42 km)"), site: "cartes.example.org" } }),
    p({ who: "Paul", av: "🚀", type: "humour", ago: 2.1 * H, text: T("My code works and I don't know why. My code doesn't work and I don't know why. Same energy.", "Mon code marche et je ne sais pas pourquoi. Mon code ne marche pas et je ne sais pas pourquoi. Même énergie."), takes: { funny: ["Marc", "Léa", "Tom"] } }),
    p({ who: "Sofia", av: "🦉", type: "photo", ago: 2.8 * H, text: T("Sunrise from the ridge this morning. Worth the 5:30 alarm.", "Lever de soleil depuis la crête ce matin. Ça valait le réveil à 5 h 30."), art: { hue: "dawn", big: "🏔️☀️", cap: T("Col de la Croix, 6:42", "Col de la Croix, 6 h 42") }, sharedBy: "Léa", takes: { touching: ["Léa"] } }),
    p({ who: "Kevin", av: "😤", type: "opinion", ago: 3.2 * H, text: T("Anyone who disagrees with me on this is an idiot, period.", "Ceux qui ne sont pas d'accord avec moi là-dessus sont des idiots, point."), sharedBy: "Tom", takes: { aggressive: ["Marc", "Sofia"] } }),
    p({ who: "Paul", av: "🚀", type: "humour", ago: 3.6 * H, text: T("Day 3 of saying I'll go to bed early.", "Jour 3 où je dis que je vais me coucher tôt.") }),
    p({ who: "Voisins du 12", av: "🏠", group: "Voisins du 12", admin: true, type: "help", ago: 4.1 * H, text: T("Who can lend a ladder this weekend? I'll return it with a cake. 🍰", "Quelqu'un peut prêter une échelle ce week-end ? Je la rends avec un gâteau. 🍰"), author: "Tom", authorAv: "🐻", takes: { useful: ["Léa"] } }),
    p({ who: "Paul", av: "🚀", type: "photo", ago: 4.9 * H, text: T("The cat has claimed the keyboard. Productivity: 0.", "Le chat a pris le clavier. Productivité : 0."), art: { hue: "sea", big: "🐈⌨️", cap: "" } }),
    p({ who: "Paul", av: "🚀", type: "question", ago: 5.5 * H, text: T("Best pizza in town? Asking for a friend (me).", "Meilleure pizza de la ville ? C'est pour un ami (moi).") }),
    p({ who: "Paul", av: "🚀", type: "humour", ago: 6.2 * H, text: T("Coffee number four. Still not awake.", "Quatrième café. Toujours pas réveillé.") }),
    p({ who: "Nadia", av: "🐝", type: "question", ago: 7.4 * H, text: T("Does anyone know a good repair shop for an old film camera? It's my grandfather's Pentax.", "Quelqu'un connaît un bon réparateur d'appareil argentique ? C'est le Pentax de mon grand-père."), takes: { touching: ["Sofia"] } }),
    p({ who: "Info Express", av: "📢", type: "news", ago: 9 * H, text: T("SHOCKING: scientists HATE this one trick! Doctors are speechless!!!", "INCROYABLE : les scientifiques DÉTESTENT cette astuce ! Les médecins sont sans voix !!!"), sharedBy: "Paul", takes: { dubious: ["Léa", "Nadia", "Marc"] } }),
    p({ who: "Tom", av: "🐻", type: "news", ago: 11 * H, text: T("The library opens late on Thursdays from next month (until 21:00). Finally.", "La médiathèque ouvre en nocturne le jeudi à partir du mois prochain (jusqu'à 21 h). Enfin."), takes: { useful: ["Nadia", "Léa"] } }),
  ];
}

export function mount(ctx) {
  const { h, avatar } = ctx;
  const lang = () => (String(ctx.lang?.() || navigator.language || "en").startsWith("fr") ? "fr" : "en");
  const w = (k, vars = {}) => String(WORDS[lang()][k] ?? WORDS.en[k]).replace(/\{(\w+)\}/g, (_, x) => vars[x] ?? "");
  const typeName = (t) => TYPES[t][lang()];
  const takeName = (t) => TAKES[t][lang()];
  const people = (list) => {
    const and = lang() === "fr" ? " et " : " and ";
    return list.length <= 2 ? list.join(and) : `${list.slice(0, -1).join(", ")}${and}${list.at(-1)}`;
  };
  const ago = (ts) => {
    const d = Date.now() - ts;
    if (d < M) return w("justNow");
    if (d < H) return w("min", { n: Math.round(d / M) });
    if (d < 24 * H) return w("h", { n: Math.round(d / H) });
    return w("d", { n: Math.round(d / (24 * H)) });
  };

  // Load the module's stylesheet once.
  if (!document.querySelector("link[data-social]")) {
    document.head.append(h("link", { rel: "stylesheet", href: new URL("./social.css", import.meta.url).href, "data-social": "1" }));
  }

  let posts = null, postsLang = null;
  const st = { composing: false, draftType: "opinion", draftTo: "followers", hiddenTypes: new Set(), openFolded: false, cap: true, unfolded: new Set(), uncapped: new Set(), sheet: null, toast: null, takeFor: null };
  const screen = h("div", { class: "so-screen" });

  const toast = (text) => {
    st.toast = text;
    refresh();
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { st.toast = null; refresh(); }, 3200);
  };

  function composer() {
    const me = ctx.me?.() || {};
    const first = (me.name || "").split(" ")[0] || "";
    if (!st.composing) {
      return h("button", { class: "so-compose-closed", onclick: () => { st.composing = true; refresh(); queueMicrotask(() => screen.querySelector("#so-text")?.focus()); } },
        avatar(me.name || "?", me.avatar, { small: true }), h("span", {}, w("whatsNew", { name: first })), ic("pen"));
    }
    const groups = (ctx.groups?.() || []).slice(0, 4);
    const send = () => {
      const text = screen.querySelector("#so-text")?.value.trim();
      if (!text) return;
      const g = st.draftTo === "followers" ? null : st.draftTo;
      posts.unshift({ id: Math.random().toString(36).slice(2), who: g || me.name || "Moi", av: g ? "👥" : me.avatar, group: g, author: g ? me.name : null, authorAv: me.avatar, type: st.draftType, at: Date.now(), text, takes: {}, mine: true, admin: !!g });
      st.composing = false;
      refresh();
    };
    return h("section", { class: "so-compose" },
      h("div", { class: "so-compose-top" }, avatar(me.name || "?", me.avatar, { small: true }),
        h("textarea", { id: "so-text", rows: 3, placeholder: w("placeholder"), "aria-label": w("placeholder") })),
      h("p", { class: "so-label" }, w("typeQ")),
      h("div", { class: "so-chips" }, Object.keys(TYPES).map((t) => h("button", { class: `so-chip so-type-chip t-${t}${st.draftType === t ? " on" : " off"}`, type: "button", "aria-pressed": st.draftType === t ? "true" : "false", onclick: () => { st.draftType = t; refresh(); } }, `${TYPES[t].emoji} ${typeName(t)}`))),
      h("div", { class: "so-compose-foot" },
        h("label", { class: "so-to" }, w("to"), " ",
          h("select", { onchange: (e) => { st.draftTo = e.target.value; } },
            h("option", { value: "followers", selected: st.draftTo === "followers" }, w("followers")),
            groups.map((g) => h("option", { value: g, selected: st.draftTo === g }, g)))),
        h("span", { class: "so-grow" }),
        h("button", { class: "so-btn ghost", onclick: () => { st.composing = false; refresh(); } }, w("cancel")),
        h("button", { class: "so-btn primary", onclick: send }, w("post"))));
  }

  function takesLine(p) {
    const entries = Object.entries(p.takes).filter(([k, who]) => who.length && !TAKES[k].folds);
    const out = entries.map(([k, who]) => h("span", { class: "so-take-line" }, `${TAKES[k].emoji} `, w("by", { word: takeName(k), who: people(who) })));
    if (p.myTake) out.unshift(h("span", { class: "so-take-line mine" }, `${TAKES[p.myTake].emoji} `, w("yourTake", { word: takeName(p.myTake) })));
    return out.length ? h("div", { class: "so-takes" }, out) : null;
  }

  function card(p) {
    if (p.deleted) return h("article", { class: "so-gone" }, ic("trash"), w("deletedLine", { group: p.group }));
    const folding = Object.entries(p.takes).find(([k, who]) => TAKES[k].folds && who.length);
    if (folding && !st.openFolded && !st.unfolded.has(p.id)) {
      return h("article", { class: "so-folded" },
        h("span", { class: "so-folded-text" }, `${TAKES[folding[0]].emoji} `, w("folded", { word: takeName(folding[0]), who: people(folding[1]) })),
        h("button", { class: "so-link", onclick: () => { st.unfolded.add(p.id); refresh(); } }, w("show")));
    }
    const author = p.author ? h("span", { class: "so-author-sub" }, `${p.author} · `, w("inGroup", { group: p.group })) : null;
    return h("article", { class: `so-card t-${p.type}${p.fresh ? " fresh" : ""}` },
      p.sharedBy ? h("p", { class: "so-shared" }, ic("repeat"), w("sharedBy", { name: p.sharedBy })) : null,
      h("header", { class: "so-head" },
        avatar(p.who, p.av, { small: true, group: !!p.group }),
        h("div", { class: "so-who" },
          h("span", { class: "so-name" }, p.who),
          author || h("span", { class: "so-author-sub" }, ago(p.at))),
        h("span", { class: `so-type t-${p.type}` }, `${TYPES[p.type].emoji} ${typeName(p.type)}`),
        h("button", { class: "so-icon-btn", "aria-label": w("why"), title: w("why"), onclick: () => { st.sheet = { kind: "menu", p }; refresh(); } }, ic("dots"))),
      h("p", { class: "so-text" }, p.text),
      p.art ? h("figure", { class: `so-art hue-${p.art.hue}` }, h("span", { class: "so-art-big" }, p.art.big), p.art.cap ? h("figcaption", {}, p.art.cap) : null) : null,
      p.link ? h("div", { class: "so-linkcard" }, h("span", { class: "so-link-title" }, p.link.title), h("span", { class: "so-link-site" }, p.link.site)) : null,
      takesLine(p),
      st.takeFor === p.id ? h("div", { class: "so-take-pick" }, Object.keys(TAKES).map((k) => h("button", { class: `so-chip${p.myTake === k ? " on" : ""}${TAKES[k].folds ? " warn" : ""}`, onclick: () => { p.myTake = p.myTake === k ? null : k; st.takeFor = null; refresh(); } }, `${TAKES[k].emoji} ${takeName(k)}`))) : null,
      h("footer", { class: "so-actions" },
        h("button", { class: `so-act${p.myTake ? " on" : ""}`, onclick: () => { st.takeFor = st.takeFor === p.id ? null : p.id; refresh(); } }, h("span", { class: "so-act-emoji" }, p.myTake ? TAKES[p.myTake].emoji : "💭"), w("opinion")),
        h("button", { class: "so-act", onclick: () => toast(lang() === "fr" ? "Dans l'aperçu, la réponse n'est pas encore branchée." : "Replies are not wired up in this preview.") }, ic("chat"), w("reply")),
        h("button", { class: `so-act${p.sharedByMe ? " on" : ""}`, onclick: () => { if (!p.sharedByMe) { st.sheet = { kind: "share", p }; refresh(); } } }, ic("repeat"), p.sharedByMe ? w("shared") : w("share"))));
  }

  function feed() {
    if (!posts || postsLang !== lang()) { posts = [...(posts || []).filter((p) => p.mine), ...samplePosts(lang() === "fr")]; postsLang = lang(); }
    const visible = posts.filter((p) => !p.reported && !st.hiddenTypes.has(p.type)).sort((a, b) => b.at - a.at);
    const out = [], perDay = {};
    for (const p of visible) {
      const key = p.group ? `g:${p.group}` : p.who;
      perDay[key] = (perDay[key] || 0) + 1;
      if (st.cap && !p.mine && perDay[key] > 2 && !st.uncapped.has(key)) {
        if (perDay[key] === 3) {
          const rest = visible.filter((x) => (x.group ? `g:${x.group}` : x.who) === key).length - 2;
          out.push(h("div", { class: "so-capped" }, h("span", {}, w("more", { name: p.who, n: rest })), h("button", { class: "so-link", onclick: () => { st.uncapped.add(key); refresh(); } }, w("seeAll"))));
        }
        continue;
      }
      out.push(card(p));
    }
    out.push(h("section", { class: "so-end" },
      h("div", { class: "so-end-badge" }, ic("check")),
      h("h2", {}, w("caught")),
      h("p", {}, w("caughtSub"))));
    return out;
  }

  function typeBar() {
    return h("div", { class: "so-typebar", role: "toolbar", "aria-label": w("filterTypes") },
      Object.keys(TYPES).map((t) => h("button", { class: `so-chip so-type-chip t-${t}${st.hiddenTypes.has(t) ? " off" : " on"}`, "aria-pressed": st.hiddenTypes.has(t) ? "false" : "true",
        onclick: () => { st.hiddenTypes.has(t) ? st.hiddenTypes.delete(t) : st.hiddenTypes.add(t); refresh(); } }, `${TYPES[t].emoji} ${typeName(t)}`)));
  }

  function sheet() {
    const s = st.sheet;
    if (!s) return null;
    const close = () => { st.sheet = null; refresh(); };
    let body;
    if (s.kind === "menu") {
      const p = s.p;
      const why = p.sharedBy ? w("whyShare", { name: p.sharedBy }) : p.group ? w("whyGroup", { group: p.group }) : w("whyFollow", { name: p.who });
      body = [
        h("h2", {}, ic("info"), w("why")),
        h("p", { class: "so-why" }, why),
        h("p", { class: "so-why muted" }, w("whyNo")),
        h("div", { class: "so-menu" },
          p.group && p.admin ? h("button", { class: "so-menu-item danger", onclick: () => { p.deleted = true; st.sheet = null; toast(w("deleted", { group: p.group })); } }, ic("trash"), w("adminDelete")) : null,
          p.mine ? null : h("button", { class: "so-menu-item", onclick: () => { st.sheet = { kind: "report", p }; refresh(); } }, ic("flag"), w("report"))),
      ];
    } else if (s.kind === "report") {
      const p = s.p;
      body = [
        h("h2", {}, ic("flag"), w("reportTitle")),
        h("p", { class: "so-why muted" }, p.group ? w("reportSub", { group: p.group }) : w("reportSubFollow")),
        h("div", { class: "so-menu" }, WORDS[lang()].reasons.map((r) => h("button", { class: "so-menu-item", onclick: () => { p.reported = true; st.sheet = null; toast(w("reported")); } }, r))),
      ];
    } else if (s.kind === "share") {
      const p = s.p;
      const hops = p.sharedBy ? 1 : 0;
      const delay = hops ? w("hour") : null;
      body = [
        h("h2", {}, ic("repeat"), w("shareTitle")),
        h("div", { class: "so-share-preview" }, avatar(p.who, p.av, { small: true }), h("span", {}, p.text.length > 90 ? `${p.text.slice(0, 90)}…` : p.text)),
        h("p", { class: `so-why${hops ? " so-delay" : ""}` }, hops ? [ic("clock"), w("shareLater", { delay })] : w("shareNow")),
        h("div", { class: "so-sheet-foot" },
          h("button", { class: "so-btn ghost", onclick: close }, w("cancel")),
          h("button", { class: "so-btn primary", onclick: () => { p.sharedByMe = true; st.sheet = null; toast(w("sharedToast", { when: hops ? w("inDelay", { delay }) : w("now") })); } }, w("shareGo"))),
      ];
    } else if (s.kind === "filters") {
      const toggle = (label, on, flip) => h("label", { class: "so-toggle" }, h("span", {}, label),
        h("input", { type: "checkbox", checked: on, onchange: () => { flip(); refresh(); } }));
      body = [
        h("h2", {}, ic("sliders"), w("filters")),
        h("p", { class: "so-label" }, w("filterTypes")),
        typeBar(),
        toggle(w("showFolded"), st.openFolded, () => { st.openFolded = !st.openFolded; }),
        toggle(w("cap"), st.cap, () => { st.cap = !st.cap; }),
        h("div", { class: "so-sheet-foot" }, h("button", { class: "so-btn primary", onclick: close }, w("done"))),
      ];
    }
    return h("div", { class: "so-scrim", onclick: (e) => { if (e.target === e.currentTarget) close(); } },
      h("div", { class: "so-sheet", role: "dialog", "aria-modal": "true" },
        h("button", { class: "so-icon-btn so-close", "aria-label": w("cancel"), onclick: close }, ic("x")), body));
  }

  function refresh() {
    const draft = screen.querySelector("#so-text")?.value; // kept while chips are tapped
    screen.replaceChildren(...[
      h("header", { class: "so-bar" },
        h("div", { class: "so-titles" }, h("h1", {}, ic("sparkles", "so-title-ic"), w("title")), h("p", {}, w("sub"))),
        h("button", { class: "so-icon-btn", "aria-label": w("filters"), title: w("filters"), onclick: () => { st.sheet = { kind: "filters" }; refresh(); } }, ic("sliders"))),
      h("p", { class: "so-preview" }, ic("eye"), w("preview")),
      typeBar(),
      composer(),
      h("div", { class: "so-feed" }, feed()),
      sheet(),
      st.toast ? h("div", { class: "so-toast", role: "status" }, st.toast) : null,
    ].filter(Boolean));
    const ta = screen.querySelector("#so-text");
    if (ta && draft) ta.value = draft;
  }

  return {
    name: "social",
    icon: () => ic("newspaper"),
    label: () => w("tab"),
    view: () => { refresh(); return [screen, ctx.tabBar("social")]; },
  };
}
