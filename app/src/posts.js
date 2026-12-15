// Posts: short publications inside the groups one belongs to, shown together in the "Posts" tab.
//
// A post is an MLS application message of its group ({t: "post"}), like any message: same encryption, same
// relays, no server. It is kept apart from the conversation (conv.posts), for POST_KEEP_MS. What goes with it:
//   post        a post: kind, text, photo; "sh" when shared from another group (its author's name, and how
//               many times it was passed on); "os": its author lets members share it in their other groups
//   post-reply  a reply under a post
//   post-take   one's opinion of a post, in a word (one per person, null takes it back); never counted
//   post-del    a post or a reply deleted, by its author or by the group's admin
//   post-report a report, sealed for the admin's devices: the other members see that a report exists
//               in the traffic, not its content (post-restale: the admin's key had changed, seal it again)
// Nothing ranks or promotes a post: the feed is in date order, and opinions can only fold one.
// These are methods of Client (proto.js adds them to its prototype).
import { cleanRef, cleanFile, str, nameStr, newId } from "./proto.js";

export const POST_TYPES = ["news", "opinion", "humour", "photo", "question", "good", "help"];
export const POST_TAKES = ["insightful", "funny", "touching", "useful", "aggressive", "dubious"];
export const FOLDING_TAKES = ["aggressive", "dubious"];
export const REPORT_REASONS = ["minors", "prostitution", "weapons", "fraud", "harassment", "spam", "other"];
export const POST_KEEP_MS = 30 * 86400000; // as long as the relays keep the events
export const POST_MAX = 4000, REPLY_MAX = 2000;
const MAX_POSTS = 500, MAX_REPLIES = 500, MAX_HOPS = 3;
const FOLD_AT = 3; // members who find a post aggressive or dubious before it folds (the admin's word is enough)
const HOUR = 3600000;
// A share of a share reaches people later: no snowball. Applied by each reader's app.
export const shareDelay = (hops) => (hops >= 3 ? 3 * HOUR : hops === 2 ? HOUR : 0);
export const POST_KINDS = ["post", "post-reply", "post-take", "post-del", "post-report", "post-restale"];

const key16 = (s) => typeof s === "string" && /^[0-9a-f]{16}$/.test(s);
const cleanShare = (s) => {
  const n = nameStr(s?.n, 40);
  return n && Number.isInteger(s.h) && s.h >= 1 && s.h <= MAX_HOPS ? { n, h: s.h } : null;
};
const cleanPhoto = (f) => { const x = cleanFile(f); return x?.mime?.startsWith("image/") ? x : null; };

// What others send, checked (called by cleanPayload). null: dropped.
export function cleanPostPayload(m, ts) {
  const base = { id: m.id, ts, t: m.t };
  if (m.t === "post") {
    const text = (str(m.text, POST_MAX) || "").trim(), file = m.file ? cleanPhoto(m.file) : null;
    if (!text && !file) return null;
    if (m.sh && !cleanShare(m.sh)) return null;
    return { ...base, p: POST_TYPES.includes(m.p) ? m.p : "news", text, file: file || undefined, sh: cleanShare(m.sh) || undefined, os: m.os === true || undefined };
  }
  if (m.t === "post-restale") return cleanRef({ k: "0".repeat(16), i: m.r }) && key16(m.to) ? { ...base, r: m.r, to: m.to } : null;
  const to = cleanRef(m.to);
  if (!to) return null;
  if (m.t === "post-reply") { const text = (str(m.text, REPLY_MAX) || "").trim(); return text ? { ...base, to, text } : null; }
  if (m.t === "post-take") return { ...base, to, e: POST_TAKES.includes(m.e) ? m.e : null };
  if (m.t === "post-del") return { ...base, to };
  if (m.t === "post-report") return Array.isArray(m.b) ? { ...base, to, b: m.b } : null; // boxes checked by openSealed
  return null;
}

// Posts in the history our other device sends when linking: known fields only, each checked.
export function cleanArchivedPosts(list, now = Date.now()) {
  const out = [];
  for (const p of Array.isArray(list) ? list.slice(-MAX_POSTS) : []) {
    const ref = cleanRef(p?.ref), c = ref && cleanPostPayload({ t: "post", id: ref.i, p: p.type, text: p.text, file: p.file, sh: p.share, os: p.shareable }, p.ts);
    if (!ref || !key16(p.by) || !Number.isFinite(p.ts) || p.ts > now + 300000 || (!c && !p.deleted)) continue;
    const takes = {};
    for (const [who, x] of Object.entries(p.takes && typeof p.takes === "object" ? p.takes : {}).slice(0, 1000)) {
      if (key16(who) && POST_TAKES.includes(x?.e) && Number.isFinite(x.ts)) takes[who] = { e: x.e, ts: x.ts, n: nameStr(x.n, 40) || "?" };
    }
    const replies = (Array.isArray(p.replies) ? p.replies.slice(-MAX_REPLIES) : [])
      .map((r) => ({ r, ref: cleanRef(r?.ref), text: str(r?.text, REPLY_MAX) }))
      .filter((x) => x.ref && x.text && key16(x.r.by) && Number.isFinite(x.r.ts))
      .map((x) => ({ id: `${x.ref.k}:${x.ref.i}`, ref: x.ref, by: x.r.by, name: nameStr(x.r.name, 40) || "?", mine: x.r.mine === true, ts: x.r.ts, text: x.text }));
    const base = { id: `${ref.k}:${ref.i}`, ref, by: p.by, name: nameStr(p.name, 40) || "?", mine: p.mine === true, ts: p.ts, at: Number.isFinite(p.at) ? p.at : p.ts };
    out.push(p.deleted ? { ...base, deleted: p.deleted === "admin" ? "admin" : "author", takes: {}, replies: [] }
      : { ...base, type: c.p, text: c.text, file: c.file, share: c.sh, shareable: c.os, takes, replies, ...(p.hidden === true ? { hidden: true } : {}) });
  }
  return out;
}

export const postMethods = {
  // Groups one can post to. Not a strict conversation: its messages are never stored by the relays.
  canPost(conv) { return !!conv && conv.kind === "group" && !conv.removed && !conv.left && !conv.strict?.active && this.onNet(conv); },
  postGroups() { return this.convs.filter((c) => this.canPost(c)); },
  isGroupAdmin(conv) { return !!conv?.myPerson && conv.myPerson === this.creatorPerson(conv); },
  findPost(conv, id) { return conv?.posts?.find((p) => p.id === id); },

  // --- the feed: every group's posts, newest first, nothing else ------------------------------------------
  visibleAt(p) { return p.mine ? p.ts : p.ts + shareDelay(p.share?.h); },
  postFeed(now = Date.now()) {
    const off = new Set(this.prefs?.postsMuted || []);
    const out = [];
    for (const conv of this.convs) {
      if (conv.kind !== "group" || conv.removed || conv.left) continue;
      for (const post of conv.posts || []) {
        if (post.hidden || post.deleted === "author" || now - post.ts > POST_KEEP_MS || this.visibleAt(post) > now) continue;
        if (!post.mine && off.has(`${conv.id}:${post.by}`)) continue;
        out.push({ conv, post });
      }
    }
    return out.sort((a, b) => this.visibleAt(b.post) - this.visibleAt(a.post));
  },
  // When the next delayed share shows up (for the screen to draw itself again), or null.
  nextPostAt(now = Date.now()) {
    const t = this.convs.flatMap((c) => c.posts || []).map((p) => this.visibleAt(p)).filter((x) => x > now);
    return t.length ? Math.min(...t) : null;
  },
  // Something new since the tab was last open (a dot on the tab, no number).
  hasNewPosts() {
    const seen = this.prefs?.postsSeen || 0;
    return this.postFeed().some(({ post }) => !post.mine && !post.deleted && Math.max(post.at, this.visibleAt(post)) > seen);
  },
  // Why a post is folded: {take, who: [names]}, or null. Only the members' own words, the admin's alone
  // being enough; as many kind words as harsh ones keep it open.
  foldedBy(conv, p) {
    const all = Object.entries(p.takes || {}), bad = all.filter(([, x]) => FOLDING_TAKES.includes(x.e));
    if (p.mine || !bad.length) return null;
    const admin = bad.find(([who]) => who === this.creatorPerson(conv));
    if (!admin && !(bad.length >= FOLD_AT && bad.length > all.length - bad.length)) return null;
    const n = (e) => bad.filter(([, x]) => x.e === e).length;
    const take = admin ? admin[1].e : n("dubious") > n("aggressive") ? "dubious" : "aggressive";
    return { take, who: (admin ? [admin] : bad.filter(([, x]) => x.e === take)).map(([, x]) => x.n) };
  },

  // --- publishing --------------------------------------------------------------------------------------------
  // prepared: a photo from media.prepareFile(). Throws when the photo could not be sent (nothing was posted).
  async publishPost(convId, { type, text = "", prepared = null, shareable = false } = {}) {
    const conv = this.convs.find((c) => c.id === convId);
    text = text.trim().slice(0, POST_MAX);
    if (!this.canPost(conv) || (!text && !prepared)) return null;
    let file;
    if (prepared) {
      if (this.tor && !this.torProxied) throw new Error(this.t("tor.filesOff"));
      const { bytes, preview, ...info } = prepared;
      file = await this.uploadFile(bytes, info);
      await this.store.set(`file-${file.x}`, bytes);
    }
    return this.enqueue(() => this._publishPost(conv, { p: POST_TYPES.includes(type) ? type : "news", text, file, os: shareable || undefined }));
  },
  // Into another of one's groups, when the author allowed it (off by default: a post stays in its group).
  // One's own can always be. The photo is not sent again: the new post carries its key.
  canShare(p) { return !!p && !p.deleted && (p.shareable || (p.mine && !p.share)) && (p.share?.h || 0) < MAX_HOPS; },
  async sharePost(convId, postId, toConvId) {
    return this.enqueue(async () => {
      const from = this.convs.find((c) => c.id === convId), to = this.convs.find((c) => c.id === toConvId);
      const p = this.findPost(from, postId);
      if (!this.canShare(p) || !this.canPost(to) || from === to) return null;
      if (to.posts?.some((x) => x.src?.id === p.id && x.src.c === from.id && !x.deleted)) return null; // already there
      const name = p.share?.n || (p.mine ? this.me?.name : p.name) || "?";
      return this._publishPost(to, { p: p.type, text: p.text, file: p.file, sh: { n: name, h: (p.share?.h || 0) + 1 }, os: p.shareable }, { src: { c: from.id, id: p.id } });
    });
  },
  async _publishPost(conv, m, extra = {}) {
    const id = newId(), ts = Date.now(), ref = { k: this.myKey(conv), i: id };
    const p = { id: `${ref.k}:${id}`, ref, by: conv.myPerson, name: this.me?.name || "?", mine: true, ts, at: ts, type: m.p, text: m.text, file: m.file, share: m.sh, shareable: m.os, takes: {}, replies: [], ...extra };
    conv.posts = [...(conv.posts || []), p];
    await this._sendPost(conv, p);
    return p;
  },
  // Same id when sent again: those who already have it ignore the second one.
  async _sendPost(conv, p) {
    p.status = "sending";
    const sent = await this._sendControl(conv, { t: "post", id: p.ref.i, ts: p.ts, p: p.type, text: p.text, file: p.file, sh: p.share, os: p.shareable });
    sent?.acks.then((acks) => this.enqueue(async () => { p.status = acks.some((a) => a.ok) ? "sent" : "failed"; await this.save(); }));
  },
  async retryPost(convId, postId) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId), p = this.findPost(conv, postId);
      if (p?.mine && p.status === "failed" && this.canPost(conv)) await this._sendPost(conv, p);
    });
  },

  // --- replies, opinions ---------------------------------------------------------------------------------------
  async replyPost(convId, postId, text) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId), p = this.findPost(conv, postId);
      text = String(text || "").trim().slice(0, REPLY_MAX);
      if (!p || p.deleted || !text || !this.canPost(conv)) return null;
      const id = newId(), ts = Date.now(), ref = { k: this.myKey(conv), i: id };
      const r = { id: `${ref.k}:${id}`, ref, by: conv.myPerson, name: this.me?.name || "?", mine: true, ts, text };
      p.replies = [...p.replies, r].slice(-MAX_REPLIES);
      await this._sendControl(conv, { t: "post-reply", id, ts, to: p.ref, text });
      return r;
    });
  },
  // One word per person; the same one again takes it back. Not on one's own posts.
  async takePost(convId, postId, take) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId), p = this.findPost(conv, postId);
      if (!p || p.deleted || p.mine || !POST_TAKES.includes(take) || !this.canPost(conv)) return;
      const ts = Date.now(), e = p.takes[conv.myPerson]?.e === take ? null : take;
      p.takes = { ...p.takes, [conv.myPerson]: { e, ts, n: this.me?.name || "?" } };
      await this._sendControl(conv, { t: "post-take", ts, to: p.ref, e });
    });
  },

  // --- deleting, hiding, reporting ------------------------------------------------------------------------------
  // For everyone: one's own post or reply, or any of them for the group's admin. replyId: a reply of that post.
  async deletePost(convId, postId, replyId = null) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId), p = this.findPost(conv, postId);
      const x = replyId ? p?.replies.find((r) => r.id === replyId) : p;
      if (!x || x.deleted || conv.removed || conv.left || !(x.mine || this.isGroupAdmin(conv))) return false;
      await this._deletePost(conv, x.ref);
      return true;
    });
  },
  async _deletePost(conv, ref) {
    this.erasePost(conv, ref, (conv.posts.find((p) => p.ref.k === ref.k && p.ref.i === ref.i) || {}).mine ? "author" : "admin");
    await this._sendControl(conv, { t: "post-del", to: ref });
  },
  // Here: the content goes, and so do the shares this device made of it in other groups (each device that
  // shared a post withdraws its own share, so a deletion follows the shares, step by step).
  erasePost(conv, ref, who) {
    const is = (x) => x.ref.k === ref.k && x.ref.i === ref.i;
    const p = conv.posts?.find(is);
    if (!p) {
      const q = conv.posts?.find((x) => x.replies?.some(is));
      if (q) q.replies = q.replies.filter((r) => !is(r));
      return;
    }
    if (p.deleted) return;
    const gone = { ...p };
    for (const k of ["text", "file", "share", "shareable", "reports", "hidden", "status"]) delete p[k];
    p.takes = {}; p.replies = []; p.deleted = who;
    if (gone.file?.x && !this.convs.some((c) => c.posts?.some((x) => x.file?.x === gone.file.x))) this.store.del?.(`file-${gone.file.x}`);
    this.onErase?.([gone]);
    for (const c of this.convs) for (const s of c.posts || []) {
      if (s.src?.c === conv.id && s.src.id === p.id && !s.deleted && !c.removed && !c.left) this.enqueue(() => (s.deleted ? null : this._deletePost(c, s.ref)));
    }
  },
  async hidePost(convId, postId) {
    const p = this.findPost(this.convs.find((c) => c.id === convId), postId);
    if (p) { p.hidden = true; await this.enqueue(() => this.save()); }
  },
  // Someone's posts in one group, on this device only (a person has another key in each group).
  async mutePoster(convId, person, on = true) {
    const id = `${convId}:${person}`, rest = (this.prefs?.postsMuted || []).filter((x) => x !== id);
    await this.setPrefs({ postsMuted: on ? [...rest, id] : rest });
  },
  // To the group's admin only, sealed for their devices; the post is hidden here.
  async reportPost(convId, postId, reason) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId), p = this.findPost(conv, postId);
      if (!p || p.deleted || p.mine || !REPORT_REASONS.includes(reason) || this.isGroupAdmin(conv) || !this.canPost(conv)) return false;
      const id = newId();
      if (!(await this._sendReport(conv, id, p.ref, reason))) return false;
      p.hidden = true;
      p.reported = { id, r: reason, tries: 0 };
      await this.save();
      return true;
    });
  },
  async _sendReport(conv, id, to, reason) {
    const b = await this.sealFor(conv, this.creatorPerson(conv), "post-report", { r: reason, k: to.k, i: to.i });
    if (b.length) await this._sendControl(conv, { t: "post-report", id, to, b });
    return b.length > 0;
  },
  async dismissReports(convId, postId) {
    const p = this.findPost(this.convs.find((c) => c.id === convId), postId);
    if (p) { delete p.reports; await this.enqueue(() => this.save()); }
  },

  // --- receiving ------------------------------------------------------------------------------------------------
  // `admin`: the sender was the group's admin when the message was read.
  async onPost(conv, sender, m, state, admin = sender?.person === this.creatorPerson(conv)) {
    if (conv.kind !== "group" || !sender?.key || !sender.person) return;
    const mine = sender.person === conv.myPerson, ref = { k: sender.key, i: m.id }, now = Date.now();
    if (m.t === "post") {
      const id = `${ref.k}:${ref.i}`;
      if (now - m.ts > POST_KEEP_MS || this.findPost(conv, id)) return;
      conv.posts = [...(conv.posts || []), { id, ref, by: sender.person, name: sender.name || "?", mine, ts: m.ts, at: now, type: m.p, text: m.text, file: m.file, share: m.sh, shareable: m.os, takes: {}, replies: [] }];
      this.prunePosts(conv, now);
      return this.replayEarly(conv, ref);
    }
    if (m.t === "post-restale") {
      const p = !mine && admin && m.to === conv.myPerson && conv.posts?.find((x) => x.reported?.id === m.r);
      if (p && !p.deleted && p.reported.tries < 3) { p.reported.tries++; await this._sendReport(conv, m.r, p.ref, p.reported.r); }
      return;
    }
    const at = (x) => x.ref.k === m.to.k && x.ref.i === m.to.i;
    const p = conv.posts?.find((x) => at(x) || (m.t === "post-del" && x.replies.some(at)));
    if (!p) return this.keepEarly(conv, sender, m, admin); // relays send the newest first: the post comes later
    if (p.deleted) return;
    if (m.t === "post-take") {
      if (sender.person === p.by || (p.takes[sender.person]?.ts || 0) >= m.ts) return;
      p.takes = { ...p.takes, [sender.person]: { e: m.e, ts: m.ts, n: sender.name || "?" } };
    } else if (m.t === "post-reply") {
      const id = `${ref.k}:${ref.i}`;
      if (p.replies.some((r) => r.id === id)) return;
      p.replies = [...p.replies, { id, ref, by: sender.person, name: sender.name || "?", mine, ts: m.ts, text: m.text }].sort((a, b) => a.ts - b.ts).slice(-MAX_REPLIES);
      if (p.mine && !mine) try { this.onAlert(conv, "notify.postReply", { name: sender.name || "?" }); } catch (e) { console.warn(e); }
      this.replayEarly(conv, ref);
    } else if (m.t === "post-del") {
      const x = at(p) ? p : p.replies.find(at);
      if (sender.person === x.by) this.erasePost(conv, m.to, "author");
      else if (admin) this.erasePost(conv, m.to, "admin");
    } else if (m.t === "post-report") {
      if (mine || !this.isGroupAdmin(conv)) return;
      const r = await this.openSealed(conv, sender, "post-report", m.b, state);
      if (!r) {
        if (this.isAdmin(conv)) await this._sendControl(conv, { t: "post-restale", r: m.id, to: sender.person });
        return;
      }
      if (r.k !== m.to.k || r.i !== m.to.i || !REPORT_REASONS.includes(r.r) || p.reports?.some((y) => y.by === sender.person)) return;
      p.reports = [...(p.reports || []), { by: sender.person, name: sender.name || "?", r: r.r }].slice(-100);
    }
  },
  prunePosts(conv, now = Date.now()) {
    if (!conv.posts?.length) return;
    const keep = conv.posts.filter((p) => now - p.ts <= POST_KEEP_MS).sort((a, b) => a.ts - b.ts).slice(-MAX_POSTS);
    if (keep.length === conv.posts.length) return;
    const gone = conv.posts.filter((p) => !keep.includes(p));
    conv.posts = keep;
    for (const p of gone) if (p.file?.x && !this.convs.some((c) => c.posts?.some((x) => x.file?.x === p.file.x))) this.store.del?.(`file-${p.file.x}`);
    this.onErase?.(gone);
  },
};
