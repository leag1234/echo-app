// Posts: short publications inside the groups one belongs to (docs/technical.md §5.1). This is the screen;
// what travels is in src/posts.js. main.js imports this file if it is there and adds a tab. view() makes new
// elements each time, like the app's other screens: render() compares them with what is shown, and keeps what
// is being typed in the fields that have an id.
import { POST_TYPES, POST_TAKES, FOLDING_TAKES, REPORT_REASONS, POST_MAX, REPLY_MAX, shareDelay } from "../src/posts.js";

const SVGNS = "http://www.w3.org/2000/svg";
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
const TYPE_EMOJI = { news: "📰", opinion: "💬", humour: "😄", photo: "📷", question: "❓", good: "🎉", help: "🤝" };
const TAKE_EMOJI = { insightful: "💡", funny: "😄", touching: "💛", useful: "🧰", aggressive: "😠", dubious: "🤨" };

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

export function mount(ctx) {
  const { h, avatar, t } = ctx;
  const client = () => ctx.client();
  const st = {
    composing: false, draftType: "news", draftTo: null, shareable: false, prepared: null, photoUrl: null, sending: false, error: null,
    openFolded: false, cap: true, unfolded: new Set(), uncapped: new Set(), allReplies: new Set(),
    sheet: null, sheetShown: null, toast: null, takeFor: null, replyFor: null,
  };

  if (!document.querySelector("link[data-social]")) {
    document.head.append(h("link", { rel: "stylesheet", href: new URL("./social.css", import.meta.url).href, "data-social": "1" }));
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && st.sheet) { st.sheet = null; ctx.render(); }
  });

  const toast = (text) => {
    st.toast = text;
    ctx.render();
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { st.toast = null; ctx.render(); }, 3200);
  };
  const person = (conv, key) => conv?.people?.find((p) => p.person === key) || null;
  const avatarOf = (conv, post) => {
    const p = person(conv, post.by);
    return avatar(post.name, p?.pic || p?.avatar, { small: true });
  };
  const people = (names) => ctx.list([...new Set(names)]);
  const delayText = (ms) => t("posts.hours", { n: Math.round(ms / 3600000) });
  const dropPhoto = () => { if (st.photoUrl) URL.revokeObjectURL(st.photoUrl); st.prepared = null; st.photoUrl = null; };
  const closeComposer = () => { dropPhoto(); st.composing = false; st.error = null; st.draftType = "news"; st.shareable = false; };
  const hiddenTypes = () => new Set(client().prefs?.postsHiddenTypes || []);
  const muted = () => new Set(client().prefs?.postsMuted || []);

  function composer(groups) {
    const me = ctx.me() || {};
    if (!st.composing) {
      return h("button", { class: "so-compose-closed", type: "button", onclick: () => {
        st.composing = true; st.error = null;
        if (!st.draftTo || !groups.some((g) => g.id === st.draftTo)) st.draftTo = groups[0]?.id;
        ctx.render(); queueMicrotask(() => document.getElementById("so-text")?.focus());
      } }, avatar(me.name || "?", me.avatar, { small: true }), h("span", {}, t("posts.whatsNew", { name: (me.name || "").split(" ")[0] || "" })), ic("pen"));
    }
    const pickPhoto = async (file) => {
      if (!file) return;
      try {
        const prepared = await ctx.prepareFile(file);
        dropPhoto();
        st.prepared = prepared;
        st.photoUrl = URL.createObjectURL(new Blob([prepared.bytes], { type: prepared.mime }));
        st.error = null;
        if (st.draftType === "news") st.draftType = "photo";
      } catch { st.error = t("posts.photoFailed"); }
      ctx.render();
    };
    const send = async () => {
      const text = document.getElementById("so-text")?.value.trim() || "";
      if ((!text && !st.prepared) || st.sending) return;
      st.sending = true; st.error = null; ctx.render();
      try {
        const p = await client().publishPost(st.draftTo, { type: st.draftType, text, prepared: st.prepared, shareable: st.shareable });
        if (!p) throw new Error("not posted");
        closeComposer();
      } catch { st.error = st.prepared ? t("posts.photoFailed") : t("posts.failed"); }
      st.sending = false; ctx.render();
    };
    return h("section", { class: "so-compose" },
      h("div", { class: "so-compose-top" }, avatar(me.name || "?", me.avatar, { small: true }),
        h("textarea", { id: "so-text", rows: 3, maxlength: POST_MAX, placeholder: t("posts.placeholder"), "aria-label": t("posts.placeholder") })),
      h("p", { class: "so-label" }, t("posts.typeQ")),
      h("div", { class: "so-chips" }, POST_TYPES.map((type) =>
        h("button", { class: `so-chip so-type-chip t-${type}${st.draftType === type ? " on" : " off"}`, type: "button", "aria-pressed": st.draftType === type ? "true" : "false",
          onclick: () => { st.draftType = type; ctx.render(); } }, `${TYPE_EMOJI[type]} ${t(`posts.type.${type}`)}`))),
      st.photoUrl ? h("figure", { class: "so-photo" },
        h("img", { src: st.photoUrl, alt: t("posts.type.photo") }),
        h("button", { class: "so-icon-btn so-photo-remove", type: "button", "aria-label": t("posts.photoRemove"), title: t("posts.photoRemove"),
          onclick: () => { dropPhoto(); ctx.render(); } }, ic("x"))) : null,
      h("div", { class: "so-compose-foot" },
        h("label", { class: "so-photo-btn" }, ctx.icon("image"), t("posts.photoAdd"),
          h("input", { type: "file", accept: "image/*", "aria-label": t("posts.photoAdd"), onchange: (e) => pickPhoto(e.target.files?.[0]) })),
        h("label", { class: "so-to" }, t("posts.to"), " ",
          h("select", { id: "so-to", onchange: (e) => { st.draftTo = e.target.value; } },
            groups.map((g) => h("option", { value: g.id, selected: st.draftTo === g.id }, g.name)))),
        h("label", { class: "so-check" }, h("input", { id: "so-shareable", type: "checkbox", checked: st.shareable, onchange: (e) => { st.shareable = e.target.checked; } }), t("posts.shareable"))),
      st.error ? h("p", { class: "so-error", role: "alert" }, st.error) : null,
      h("div", { class: "so-compose-foot" },
        h("span", { class: "so-grow" }),
        h("button", { class: "so-btn ghost", type: "button", disabled: st.sending, onclick: () => { closeComposer(); ctx.render(); } }, t("posts.cancel")),
        h("button", { class: "so-btn primary", type: "button", disabled: st.sending, onclick: send }, st.sending ? t("posts.sending") : t("posts.post"))));
  }

  // Who thinks what, in words. The harsh ones are not listed (they fold the post), except one's own.
  function takesLine(conv, post) {
    const mine = post.takes?.[conv.myPerson]?.e, others = new Map();
    for (const [who, x] of Object.entries(post.takes || {})) {
      if (who !== conv.myPerson && x.e && !FOLDING_TAKES.includes(x.e)) others.set(x.e, [...(others.get(x.e) || []), x.n]);
    }
    const line = (take, text, cls = "") => h("span", { class: `so-take-line${cls}` }, `${TAKE_EMOJI[take]} `, text);
    const out = [...others].map(([take, names]) => line(take, t("posts.by", { word: t(`posts.take.${take}`), who: people(names) })));
    if (mine) out.unshift(line(mine, t("posts.yourTake", { word: t(`posts.take.${mine}`) }), " mine"));
    return out.length ? h("div", { class: "so-takes" }, out) : null;
  }

  function replies(conv, post) {
    const all = post.replies, shown = st.allReplies.has(post.id) ? all : all.slice(-3);
    const admin = client().isGroupAdmin(conv);
    const out = shown.map((r) => h("div", { class: "so-reply" },
      h("span", { class: "so-reply-name" }, r.name), h("span", { class: "so-reply-time" }, ctx.ago(r.ts)),
      h("p", { class: "so-reply-text" }, ctx.linkify(r.text)),
      r.mine || admin ? h("button", { class: "so-reply-delete", type: "button", "aria-label": t("posts.delete"), title: t("posts.delete"),
        onclick: () => client().deletePost(conv.id, post.id, r.id).then(() => ctx.render()) }, ic("trash")) : null));
    if (all.length > 3 && !st.allReplies.has(post.id)) {
      out.push(h("button", { class: "so-link", type: "button", onclick: () => { st.allReplies.add(post.id); ctx.render(); } }, t("posts.allReplies")));
    }
    return out.length ? h("div", { class: "so-replies" }, out) : null;
  }

  function replyInput(conv, post) {
    if (st.replyFor !== post.id) return null;
    const send = () => {
      const input = document.getElementById(`so-reply-${post.ref.i}`);
      const text = input?.value.trim();
      if (!text) return;
      st.replyFor = null;
      client().replyPost(conv.id, post.id, text);
    };
    return h("div", { class: "so-reply-input" },
      h("input", { id: `so-reply-${post.ref.i}`, maxlength: REPLY_MAX, autocomplete: "off", enterkeyhint: "send", placeholder: t("posts.replyPh"), "aria-label": t("posts.replyPh"),
        onkeydown: (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); send(); } } }),
      h("button", { class: "so-icon-btn", type: "button", "aria-label": t("posts.send"), title: t("posts.send"), onclick: send }, ctx.icon("send-horizontal")));
  }

  function card({ conv, post }) {
    if (post.deleted === "admin") return h("article", { class: "so-gone" }, ic("trash"), t("posts.deletedAdmin", { group: conv.name }));
    const folded = client().foldedBy(conv, post);
    if (folded && !post.reports?.length && !st.openFolded && !st.unfolded.has(post.id)) {
      return h("article", { class: "so-folded" },
        h("span", { class: "so-folded-text" }, `${TAKE_EMOJI[folded.take]} `, t("posts.folded", { word: t(`posts.take.${folded.take}`), who: people(folded.who) })),
        h("button", { class: "so-link", type: "button", onclick: () => { st.unfolded.add(post.id); ctx.render(); } }, t("posts.show")));
    }
    const admin = client().isGroupAdmin(conv);
    const myTake = post.takes?.[conv.myPerson]?.e;
    return h("article", { class: `so-card t-${post.type}` },
      post.reports?.length ? h("div", { class: "so-reports" },
        post.reports.map((r) => h("p", {}, t("posts.reports", { who: r.name, reason: t(`posts.reason.${r.r}`) }))),
        h("div", { class: "so-report-actions" },
          h("button", { class: "so-btn danger", type: "button", onclick: async () => {
            if (await ctx.ask({ title: t("posts.deleteAsk"), lines: post.shareable ? [t("posts.deleteAskShared")] : [], ok: t("posts.delete"), danger: true })) {
              await client().deletePost(conv.id, post.id); ctx.render();
            }
          } }, t("posts.delete")),
          h("button", { class: "so-btn ghost", type: "button", onclick: () => client().dismissReports(conv.id, post.id).then(() => ctx.render()) }, t("posts.keep")))) : null,
      post.share ? h("p", { class: "so-shared" }, ic("repeat"), t("posts.sharedBy", { name: post.name, author: post.share.n })) : null,
      h("header", { class: "so-head" }, avatarOf(conv, post),
        h("div", { class: "so-who" }, h("span", { class: "so-name" }, post.name),
          h("button", { class: "so-author-sub", type: "button", onclick: () => ctx.openGroup(conv.id) }, t("posts.inGroup", { group: conv.name }), " · ", ctx.ago(post.ts))),
        h("span", { class: `so-type t-${post.type}` }, `${TYPE_EMOJI[post.type]} ${t(`posts.type.${post.type}`)}`),
        h("button", { class: "so-icon-btn", type: "button", "aria-label": t("posts.menu"), title: t("posts.menu"),
          onclick: () => { st.sheet = { kind: "menu", conv, post }; ctx.render(); } }, ic("dots"))),
      post.mine && ["sending", "failed"].includes(post.status) ? h("p", { class: `so-status ${post.status}` }, post.status === "failed"
        ? h("button", { class: "so-link", type: "button", onclick: () => client().retryPost(conv.id, post.id).then(() => ctx.render()) }, t("posts.failed"))
        : t("posts.sending")) : null,
      post.text ? h("p", { class: "so-text" }, ctx.linkify(post.text)) : null,
      post.file ? ctx.attachment({ file: post.file }) : null,
      takesLine(conv, post),
      st.takeFor === post.id ? h("div", { class: "so-take-pick" }, POST_TAKES.map((take) =>
        h("button", { class: `so-chip${myTake === take ? " on" : ""}${FOLDING_TAKES.includes(take) ? " warn" : ""}`, type: "button",
          onclick: () => { st.takeFor = null; client().takePost(conv.id, post.id, take).then(() => ctx.render()); } }, `${TAKE_EMOJI[take]} ${t(`posts.take.${take}`)}`))) : null,
      replies(conv, post), replyInput(conv, post),
      h("footer", { class: "so-actions" },
        post.mine ? null : h("button", { class: `so-act${myTake ? " on" : ""}`, type: "button",
          onclick: () => { st.takeFor = st.takeFor === post.id ? null : post.id; ctx.render(); } }, h("span", { class: "so-act-emoji" }, myTake ? TAKE_EMOJI[myTake] : "💭"), t("posts.opinion")),
        h("button", { class: "so-act", type: "button", onclick: () => { st.replyFor = st.replyFor === post.id ? null : post.id; ctx.render();
          queueMicrotask(() => document.getElementById(`so-reply-${post.ref.i}`)?.focus()); } }, ic("chat"), t("posts.reply")),
        client().canShare(post) ? h("button", { class: "so-act", type: "button", onclick: () => { st.sheet = { kind: "share", conv, post }; ctx.render(); } }, ic("repeat"), t("posts.share")) : null));
  }

  function feed(groups) {
    const hidden = hiddenTypes();
    const items = client().postFeed().filter(({ post }) => !hidden.has(post.type));
    if (!items.length && !groups.length) return [];
    if (!items.length) {
      return [h("section", { class: "so-empty" }, h("h2", {}, t("posts.empty")), h("p", {}, t("posts.emptySub")))];
    }
    const out = [], perDay = new Map();
    for (const item of items) {
      const key = `${item.conv.id}:${item.post.by}:${new Date(item.post.ts).toDateString()}`;
      perDay.set(key, (perDay.get(key) || 0) + 1);
      if (st.cap && perDay.get(key) > 2 && !st.uncapped.has(key)) {
        if (perDay.get(key) === 3) {
          const rest = items.filter((x) => `${x.conv.id}:${x.post.by}:${new Date(x.post.ts).toDateString()}` === key).length - 2;
          out.push(h("div", { class: "so-capped" }, h("span", {}, t("posts.more", { name: item.post.name, n: rest })),
            h("button", { class: "so-link", type: "button", onclick: () => { st.uncapped.add(key); ctx.render(); } }, t("posts.seeAll"))));
        }
        continue;
      }
      out.push(card(item));
    }
    out.push(h("section", { class: "so-end" }, h("div", { class: "so-end-badge" }, ic("check")), h("h2", {}, t("posts.caught")), h("p", {}, t("posts.caughtSub"))));
    return out;
  }

  function typeBar() {
    const hidden = hiddenTypes();
    return h("div", { class: "so-typebar", role: "toolbar", "aria-label": t("posts.filterTypes") },
      POST_TYPES.map((type) =>
        h("button", { class: `so-chip so-type-chip t-${type}${hidden.has(type) ? " off" : " on"}`, type: "button",
          "aria-pressed": hidden.has(type) ? "false" : "true",
          onclick: () => {
            const next = new Set(hidden);
            hidden.has(type) ? next.delete(type) : next.add(type);
            client().setPrefs({ postsHiddenTypes: [...next] }).then(() => ctx.render());
          } }, `${TYPE_EMOJI[type]} ${t(`posts.type.${type}`)}`)));
  }

  function sheet(groups) {
    const s = st.sheet;
    if (!s) return null;
    const close = () => { st.sheet = null; ctx.render(); };
    let body;
    if (s.kind === "menu") {
      const { conv, post } = s, admin = client().isGroupAdmin(conv), off = muted().has(`${conv.id}:${post.by}`);
      body = [
        h("h2", {}, ic("info"), t("posts.why")),
        h("p", { class: "so-why" }, t("posts.whyGroup", { group: conv.name })),
        h("p", { class: "so-why muted" }, t("posts.whyNo")),
        h("div", { class: "so-menu" },
          post.mine || admin ? h("button", { class: "so-menu-item danger", type: "button", onclick: async () => {
            const lines = post.shareable ? [t("posts.deleteAskShared")] : [];
            if (await ctx.ask({ title: t("posts.deleteAsk"), lines, ok: t("posts.delete"), danger: true })) {
              await client().deletePost(conv.id, post.id); st.sheet = null; ctx.render();
            }
          } }, ic("trash"), t("posts.delete")) : null,
          h("button", { class: "so-menu-item", type: "button", onclick: () => client().hidePost(conv.id, post.id).then(() => { st.sheet = null; ctx.render(); }) }, ic("eye"), t("posts.hide")),
          post.mine ? null : h("button", { class: "so-menu-item", type: "button", onclick: () => client().mutePoster(conv.id, post.by, !off).then(() => { st.sheet = null; ctx.render(); }) },
            ic("eye"), off ? t("posts.unmute") : t("posts.mute", { name: post.name })),
          post.mine || admin ? null : h("button", { class: "so-menu-item", type: "button", onclick: () => { st.sheet = { kind: "report", conv, post }; ctx.render(); } }, ic("flag"), t("posts.report"))),
      ];
    } else if (s.kind === "report") {
      const { conv, post } = s, owner = person(conv, client().creatorPerson(conv));
      body = [
        h("h2", {}, ic("flag"), t("posts.reportTitle")),
        h("p", { class: "so-why muted" }, t("posts.reportSub", { name: owner?.name || client().me?.name || "?", group: conv.name })),
        h("div", { class: "so-menu" }, REPORT_REASONS.map((reason) =>
          h("button", { class: "so-menu-item", type: "button", onclick: async () => {
            const ok = await client().reportPost(conv.id, post.id, reason);
            st.sheet = null;
            if (ok) toast(t("posts.reported", { name: owner?.name || client().me?.name || "?" }));
            ctx.render();
          } }, t(`posts.reason.${reason}`)))),
      ];
    } else if (s.kind === "share") {
      const { conv, post } = s, delay = shareDelay((post.share?.h || 0) + 1);
      const targets = groups.filter((g) => g.id !== conv.id);
      body = [
        h("h2", {}, ic("repeat"), t("posts.shareTitle")),
        h("div", { class: "so-share-preview" }, avatarOf(conv, post), h("span", {}, post.text.length > 90 ? `${post.text.slice(0, 90)}…` : post.text || t("posts.type.photo"))),
        h("p", { class: `so-why${delay ? " so-delay" : ""}` }, delay ? [ic("clock"), t("posts.shareLater", { delay: delayText(delay) })] : targets.length ? t("posts.shareNow") : t("posts.shareNone")),
        h("div", { class: "so-menu" }, targets.map((g) => h("button", { class: "so-menu-item", type: "button", onclick: async () => {
          st.sheet = null;
          const shared = await client().sharePost(conv.id, post.id, g.id);
          toast(shared ? t("posts.sharedToast", { when: delay ? t("posts.inDelay", { delay: delayText(delay) }) : t("posts.now") }) : t("posts.already"));
        } }, ic("repeat"), g.name))),
      ];
    } else if (s.kind === "filters") {
      const off = muted();
      const toggle = (label, on, flip) => h("label", { class: "so-toggle" }, h("span", {}, label),
        h("input", { type: "checkbox", checked: on, onchange: () => { flip(); ctx.render(); } }));
      body = [
        h("h2", {}, ic("sliders"), t("posts.filters")),
        h("p", { class: "so-label" }, t("posts.filterTypes")), typeBar(),
        toggle(t("posts.showFolded"), st.openFolded, () => { st.openFolded = !st.openFolded; }),
        toggle(t("posts.cap"), st.cap, () => { st.cap = !st.cap; }),
        off.size ? h("p", { class: "so-label" }, t("posts.muted")) : null,
        h("div", { class: "so-menu" }, [...off].map((id) => {
          const [convId, who] = id.split(":"), conv = client().convs.find((c) => c.id === convId);
          const p = person(conv, who);
          return conv && h("button", { class: "so-menu-item", type: "button", onclick: () => client().mutePoster(convId, who, false).then(() => ctx.render()) },
            ic("eye"), `${p?.name || "?"} (${conv.name}) · ${t("posts.unmute")}`);
        })),
        h("div", { class: "so-sheet-foot" }, h("button", { class: "so-btn primary", type: "button", onclick: close }, t("posts.done"))),
      ];
    }
    return h("div", { class: "so-scrim", onclick: (e) => { if (e.target === e.currentTarget) close(); } },
      h("div", { class: "so-sheet", role: "dialog", "aria-modal": "true" },
        h("button", { class: "so-icon-btn so-close", type: "button", "aria-label": t("posts.cancel"), title: t("posts.cancel"), onclick: close }, ic("x")), body));
  }

  function view() {
    const groups = client().postGroups();
    if (!document.querySelector(".so-screen")) { st.sheet = null; st.takeFor = null; st.replyFor = null; } // coming (back) to the tab
    if (document.visibilityState === "visible" && client().hasNewPosts()) queueMicrotask(() => client().setPrefs({ postsSeen: Date.now() })); // the dot goes
    if (st.sheet && st.sheet !== st.sheetShown) queueMicrotask(() => document.querySelector(".so-sheet .so-menu-item, .so-sheet button")?.focus({ preventScroll: true }));
    st.sheetShown = st.sheet;
    const screen = h("div", { class: "so-screen" },
      h("header", { class: "so-bar" },
        h("div", { class: "so-titles" }, h("h1", {}, ic("sparkles", "so-title-ic"), t("posts.tab")), h("p", {}, t("posts.sub"))),
        groups.length ? h("button", { class: "so-icon-btn", type: "button", "aria-label": t("posts.filters"), title: t("posts.filters"),
          onclick: () => { st.sheet = { kind: "filters" }; ctx.render(); } }, ic("sliders")) : null),
      groups.length ? typeBar() : null,
      groups.length ? composer(groups) : h("section", { class: "so-empty" },
        h("h2", {}, t("posts.noGroup")), h("p", {}, t("posts.noGroupSub")),
        h("button", { class: "so-btn primary", type: "button", onclick: () => ctx.newGroup() }, t("home.newGroup"))),
      h("div", { class: "so-feed" }, feed(groups)),
      sheet(groups),
      st.toast && !st.sheet ? h("div", { class: "so-toast", role: "status" }, st.toast) : null);
    return [screen, ctx.tabBar("social")];
  }

  return {
    name: "social", icon: () => ic("newspaper"), label: () => t("posts.tab"), view,
    hasNew: () => client().hasNewPosts(), nextAt: () => client().nextPostAt(),
  };
}
