// OpenContact web protocol v1 — invitation (with a first message) → MLS group → chat, over Nostr relays.
//
//  Alice                                   relays                                   Bob
//  invite link (SMS/email/QR):  #i = {name, secret s, fpr f of Alice's MLS leaf key, relays}
//  hello  ──> [h=tag(s,"hello")]  seal(s,"hello", {name, first message, group name})  ──> read before joining
//                                            <── join   [h=tag(s,"join")]     seal(s,"join", {name, KeyPackage})
//  1:1: createGroup + add Bob + commit       group: add Bob to the existing group, commit to members [h=group tag]
//  join  ──> welcome [h=tag(s,"welcome")]  seal(s,"welcome", {name, Welcome+ratchet tree, group})  ──> joinGroup,
//                                                                               checks leaf 0 key == f
//  messages  <──> [h=conversation tag]  MLS PrivateMessage (X-Wing hybrid post-quantum ciphersuite)
//
// Zero wait (1:1, both sides recent): the hello also carries Alice's KeyPackage (key = fingerprint f).
//  Bob: createGroup + add Alice + commit (Bob is leaf 0), in the conversation at once
//                                          <── welcome back [h=tag(s,"join")]  seal(s,"join", {z, name, Welcome, Bob's key, sig})
//  Alice, whenever she comes online: joinGroup (she is leaf 1); a second welcome back gets the refusal.
//
// Relays only ever see random-looking tags, throw-away signing keys and ciphertext.
// The invite secret is single-use: a second join on the same link is refused and reported.
// Groups: only the creator (leaf 0) commits, so there are never concurrent commits to reconcile.
// Members invite existing contacts through their 1:1 MLS conversation, new people by link.
import {
  createApplicationMessage, createCommit, createGroup, decode, encode, generateKeyPackage, getCiphersuiteImpl,
  joinGroup, mlsExporter, mlsMessageDecoder, mlsMessageEncoder, processKeyPackage, processMessage,
  protocolVersions, unsafeTestingAuthenticationService, wireformats, zeroOutUint8Array, defaultCredentialTypes,
  clientStateEncoder, clientStateDecoder, keyPackageEncoder, keyPackageDecoder, privateKeyPackageEncoder,
  privateKeyPackageDecoder, getGroupMembers, getOwnLeafNode, getLeafNodeAt, contentTypes,
  generateKeyPackageWithKey, getOwnSignatureKeyPair, defaultProposalTypes, ciphersuites,
} from "ts-mls";
import { sha256 as sha256sync } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { Pool, signEvent, KIND, EPH_KIND } from "./nostr.js";
import { POST_KINDS, cleanPostPayload, cleanArchivedPosts, postMethods } from "./posts.js";
import { encryptAndUpload, downloadAndDecrypt, BLOSSOM_SERVERS, MAX_FILE_BYTES } from "./media.js";
import { cleanPushTarget, sendWake } from "./push.js";

// A conversation's MLS suite is fixed when it is created (it is part of the MLS group context, saved
// with the conversation). Conversations created before post-quantum signatures keep CIPHERSUITE (X-Wing
// + AES-128-GCM + Ed25519); new ones use PQ_CIPHERSUITE: X-Wing + AES-256-GCM + ML-DSA-65 (FIPS 204).
// Everything signed with a member's MLS signature key (hello, Welcome, refusals, requests to the creator,
// device certificates) follows the suite of the conversation it belongs to.
export const CIPHERSUITE = "MLS_256_XWING_AES128GCM_SHA256_Ed25519";
export const PQ_CIPHERSUITE = "MLS_256_XWING_AES256GCM_SHA256_MLDSA65";
const PQ_ID = ciphersuites[PQ_CIPHERSUITE];
// New groups are post-quantum unless created with { pq: false }. A post-quantum group is limited in
// size (see PQ_MAX_CONTENT): ML-DSA keys and signatures make every member's leaf about 7 KB.
export const PQ_GROUPS_DEFAULT = true; // groups are post-quantum too (classical in Tor mode, see below)
// Events too big for the relays (a post-quantum group's Welcomes and commits grow with the group) go
// to a file server like an attachment: the relays carry a small pointer ("~blob " + the file's
// metadata). The content was already encrypted (MLS, or sealed with a rendezvous key): the pointer's
// file key only gives back that same ciphertext. Not possible in Tor mode (file servers are outside
// Tor), where post-quantum groups keep the size limits below.
const BLOB_PREFIX = "~blob ";
const INLINE_MAX = 100000;
// Size limits. strfry relays (nos.lol, nostr.mom, bitcoiner.social) refuse WebSocket messages over
// 131,072 bytes (NIP-11 max_message_length); relay.primal.net accepts 1 MB. A Welcome carries the whole
// ratchet tree, so it grows with the group. In post-quantum conversations the creator never publishes an
// event whose content would not fit in every default relay: it refuses to add more people or devices.
const RELAY_MAX_MESSAGE = 131072;
const EVENT_OVERHEAD = 700; // ["EVENT", {id, pubkey, sig, kind, created_at, tags (h, expiration)}] around the content
const PQ_MAX_CONTENT = RELAY_MAX_MESSAGE - EVENT_OVERHEAD;
const b64Len = (n) => Math.ceil(n / 3) * 4;
// seal(): base64(IV ‖ AES-GCM(JSON) ‖ tag); an MLS message inside the JSON is base64 too.
const sealedLen = (jsonLen) => b64Len(12 + jsonLen + 16);
const PQ_SIG_FIELDS = b64Len(3309) + b64Len(1952) + 600; // sig + spk + kpHash, meta, keys of a sealed Welcome
const welcomeContentLen = (welcomeBytes) => sealedLen(b64Len(welcomeBytes) + PQ_SIG_FIELDS);
const leafBytes = (l) => 80 + l.signaturePublicKey.length + l.hpkePublicKey.length + l.signature.length + l.credential.identity.length + (l.extensions?.length || 0) * 8;
// Rough size of the ratchet tree (a Welcome is this plus a few KB), to refuse early what cannot fit.
function treeBytes(state) {
  let n = 0;
  for (const node of state.ratchetTree) {
    if (!node) { n += 1; continue; }
    if (node.nodeType === 1) n += leafBytes(node.leaf);
    else n += 40 + (node.parent?.hpkePublicKey?.length || 0) + (node.parent?.parentHash?.length || 0) + 4 * (node.parent?.unmergedLeaves?.length || 0);
  }
  return n;
}
// A typical new leaf in a post-quantum conversation (person: ~7 KB; linked device, with its certificate: ~11 KB).
const PQ_LEAF_BYTES = 7400;
const PQ_WELCOME_EXTRA = 6000; // GroupInfo (signed), group secrets for the newcomer, framing
const pqTreeFits = (bytes) => welcomeContentLen(bytes + PQ_WELCOME_EXTRA) <= PQ_MAX_CONTENT;
// Requests answered in one commit: each Add carries a whole KeyPackage (~11 KB with ML-DSA).
const PQ_MAX_ADDS_PER_COMMIT = 4;
// Six independent relays (tested December 8, 2026: stored events read back by tag, 110 KB events,
// ephemeral events delivered live, no account). With several, a relay that is down, or that blocks one
// network (rate limits), does not stop anyone: a message is out as soon as one relay has it.
const SUB_FILTERS = 20; // filters per subscription (REQ), the most some relays accept
const FIRST_RELAYS = ["wss://nos.lol", "wss://relay.primal.net", "wss://nostr.mom"];
const ADDED_RELAYS = ["wss://relay.snort.social", "wss://relay.nostr.net", "wss://nostr.girino.org"];
export const DEFAULT_RELAYS = [...FIRST_RELAYS, ...ADDED_RELAYS];
// Tor mode: only these onion relays (reachable only through Tor; tested December 2026: they accept and
// deliver stored and ephemeral events, no account or payment). An .onion address does not resolve
// outside Tor, so in Tor mode nothing can go out over the ordinary internet by mistake.
export const ONION_RELAYS = [
  "ws://bitcoinr6de5lkvx4tpwdmzrdfdpla5sya2afwpcabjup2xpi5dulbad.onion", // bitcoiner.social
  "ws://gnostr2jnapk72mnagq3cuykfon73temzp77hcbncn4silgt77boruid.onion", // nostr.girino.org
];
export const KNOWN_RELAYS = [...DEFAULT_RELAYS, ...ONION_RELAYS];
const hostOf = (u) => u.replace(/^wss?:\/\//, "");
const urlOfHost = (h) => (h.endsWith(".onion") ? `ws://${h}` : `wss://${h}`);
// An invitation made in Tor mode names onion relays only: it can only be answered from Tor mode.
export const inviteNeedsTor = (inv) => Array.isArray(inv?.r) && inv.r.length > 0 && inv.r.every((h) => h.endsWith(".onion"));
const te = new TextEncoder();
const td = new TextDecoder();

// User-visible text (notices, chat lines, fallback names, errors) is produced from translation keys.
// The app sets client.t to its translator; without one (bots, tests) the key and its parameters
// are used as they are. Chat lines keep { key, params } so that the app can show them in the
// language chosen later.
let tr = (k, p) => (p && Object.keys(p).length ? `${k} ${JSON.stringify(p)}` : k);
const errMsg = (e) => (e?.key ? tr(e.key, e.params) : String(e?.message || e));

// --- small helpers ---------------------------------------------------------------
export const b64u = {
  enc: (u8) => btoa(String.fromCharCode(...u8)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)),
};
// btoa(String.fromCharCode(...big)) overflows the call stack for large arrays (welcome ~ several KB).
function b64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhexBytes = (s) => Uint8Array.from(s.match(/../g) || [], (b) => parseInt(b, 16));
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const sha256 = async (u8) => new Uint8Array(await crypto.subtle.digest("SHA-256", u8));
export const newId = () => hex(rand(8));

async function hkdf(secret, label, len = 32) {
  const k = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: te.encode(`oc/v1/${label}`) }, k, len * 8);
  return new Uint8Array(bits);
}
async function seal(secret, label, obj) {
  const key = await crypto.subtle.importKey("raw", await hkdf(secret, `key/${label}`), "AES-GCM", false, ["encrypt"]);
  const iv = rand(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, te.encode(JSON.stringify(obj))));
  return b64(new Uint8Array([...iv, ...ct]));
}
async function unseal(secret, label, content) {
  const raw = unb64(content);
  const key = await crypto.subtle.importKey("raw", await hkdf(secret, `key/${label}`), "AES-GCM", false, ["decrypt"]);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, key, raw.slice(12));
  return JSON.parse(td.decode(pt));
}
const rendezvousTag = async (secret, label) => hex(await hkdf(secret, `tag/${label}`, 16));
export const helloTagFor = (inv) => rendezvousTag(b64u.dec(inv.s), "hello");

// --- invite links ------------------------------------------------------------------
// Compact binary form for links (v2): [2][secret 16][fingerprint 16][relay bitmask][name, UTF-8, <= 24 bytes].
// About 55 characters instead of 170: the SMS stays short and looks less like spam.
// Links of the first format (base64 JSON, starting with "ey") are still read.
// First byte: 2 = personal, 3 = bot link (Ed25519 conversation); 4 = personal, 5 = bot link, post-quantum
// (ML-DSA-65): the invitee makes its KeyPackage in the inviter's suite. Clients from before post-quantum
// signatures only know 2 and 3: they say the link cannot be read, and do nothing else.
// In an invitation object, v = 1 (Ed25519) or v = 2 (ML-DSA-65); older clients refuse v = 2.
export const inviteSuite = (inv) => (inv?.v === 2 ? PQ_CIPHERSUITE : CIPHERSUITE);
const inviteVersion = (suite) => (suite === PQ_CIPHERSUITE ? 2 : 1);
export function encodeInvite(inv) {
  let mask = 0;
  KNOWN_HOSTS.forEach((h, i) => { if (inv.r.includes(h)) mask |= 1 << i; });
  let name = te.encode(inv.n || "");
  if (name.length > 24) name = te.encode([...(inv.n || "")].slice(0, 12).join("")).slice(0, 24);
  return b64u.enc(new Uint8Array([(inv.bot ? 3 : 2) + (inv.v === 2 ? 2 : 0), ...b64u.dec(inv.s), ...b64u.dec(inv.f), mask, ...name]));
}
export function decodeInvite(raw) {
  let inv;
  try {
    if (raw.startsWith("ey")) inv = JSON.parse(td.decode(b64u.dec(raw)));
    else {
      const b = b64u.dec(raw);
      if (b[0] < 2 || b[0] > 5 || b.length < 34) throw new Error();
      const r = KNOWN_HOSTS.filter((_, i) => b[33] & (1 << i));
      let n = "";
      try { n = new TextDecoder("utf-8", { fatal: true }).decode(b.slice(34)); } catch { n = "?"; }
      inv = { v: b[0] >= 4 ? 2 : 1, n, s: b64u.enc(b.slice(1, 17)), f: b64u.enc(b.slice(17, 33)), r, bot: b[0] % 2 === 1 };
    }
  } catch { throw new Error(tr("error.inviteUnreadable")); }
  return validateInvite(inv);
}

// --- linked-device offer (QR shown by the new device) ------------------------------------------
// { v, s: one-time secret, k: the new device's ECDH public key (P-256), d: its label, r: relays }
export function encodeLinkOffer(o) {
  return b64u.enc(te.encode(JSON.stringify(o)));
}
export function decodeLinkOffer(raw) {
  let o;
  try { o = JSON.parse(td.decode(b64u.dec(raw))); } catch { throw new Error(tr("error.linkUnreadable")); }
  if (!o || o.v !== 1 || !B64U16.test(o.s) || typeof o.k !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(o.k)) throw new Error(tr("error.linkInvalid"));
  return { v: 1, s: o.s, k: o.k, d: nameStr(o.d, 30) || tr("default.otherDevice") };
}
async function ecdhKeys() {
  const k = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return { pub: new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey)), priv: await crypto.subtle.exportKey("jwk", k.privateKey) };
}
async function ecdhShared(privJwk, pubRaw) {
  const priv = await crypto.subtle.importKey("jwk", privJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const pub = await crypto.subtle.importKey("raw", pubRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256));
}
// Code shown on both screens: they match iff both devices share the same channel key.
async function linkCode(key) {
  const a = await hkdf(key, "link/code", 4);
  return [String(((a[0] << 8) | a[1]) % 10000).padStart(4, "0"), String(((a[2] << 8) | a[3]) % 10000).padStart(4, "0")].join(" ");
}

// --- validation of everything that comes from peers (links, sealed rendezvous, MLS payloads) ------
// Peers and relays are untrusted: wrong types must never reach the state or the screen.
export const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : null);
// Names (people, devices, groups, files): no control characters, no invisible direction marks (a file
// "invoice\u202Efdp.exe" would show as "invoiceexe.pdf"), no line breaks to fake a line of the app.
const INVISIBLE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]/g;
export const nameStr = (v, max) => { const x = str(v, max * 2)?.replace(INVISIBLE, "").trim().slice(0, max); return x || null; };
const DEFAULT_HOSTS = DEFAULT_RELAYS.map(hostOf);
const ONION_HOSTS = ONION_RELAYS.map(hostOf);
// Order = bits of the one-byte relay mask in links: append only (8 at most). The relays added later come
// after the onion ones, so older links keep their meaning; older apps ignore bits they do not know.
const KNOWN_HOSTS = [...FIRST_RELAYS.map(hostOf), ...ONION_HOSTS, ...ADDED_RELAYS.map(hostOf)];
const B64U16 = /^[A-Za-z0-9_-]{22}$/;
export function validateInvite(inv) {
  if (!inv || typeof inv !== "object" || (inv.v !== 1 && inv.v !== 2) || !B64U16.test(inv.s) || !B64U16.test(inv.f) || !Array.isArray(inv.r))
    throw new Error(tr("error.inviteInvalid"));
  // Only the relays this client knows: a link cannot add an attacker's relay that would then
  // see every subscription tag of this device.
  const r = inv.r.filter((h) => KNOWN_HOSTS.includes(h));
  return { v: inv.v, n: nameStr(inv.n, 40) || "?", s: inv.s, f: inv.f, r: r.length ? r : DEFAULT_HOSTS, ...(inv.bot === true ? { bot: true } : {}), ...(inv.v === 2 ? { pq: true } : {}) };
}
const MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/ogg", "audio/mp4", "audio/webm", "audio/aac", "application/pdf", "text/plain"];
export function cleanFile(f) {
  if (!f || typeof f !== "object" || !/^[0-9a-f]{64}$/.test(f.x) || typeof f.k !== "string" || typeof f.iv !== "string") return null;
  const num = (v, max) => (Number.isFinite(v) ? Math.max(0, Math.min(Math.floor(v), max)) : undefined);
  return {
    x: f.x, k: f.k.slice(0, 64), iv: f.iv.slice(0, 24),
    // Only known file servers: no tracking or attacker URL is ever fetched.
    urls: Array.isArray(f.urls) ? f.urls.filter((u) => typeof u === "string" && BLOSSOM_SERVERS.some((s) => u.startsWith(`${s}/`))).slice(0, 4) : [],
    size: num(f.size, MAX_FILE_BYTES) ?? 0,
    name: (nameStr(f.name, 120) || tr("default.file")).replace(/[\\/\0]/g, "_"),
    mime: MIMES.includes(f.mime) ? f.mime : "application/octet-stream",
    w: num(f.w, 10000), h: num(f.h, 10000), dur: num(f.dur, 3600), voice: f.voice === true || undefined,
    thumb: typeof f.thumb === "string" && f.thumb.length < 60000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(f.thumb) ? f.thumb : undefined,
  };
}
// A position: latitude/longitude rounded to ~10 cm, accuracy in metres.
function cleanPos(m) {
  if (!Number.isFinite(m.lat) || !Number.isFinite(m.lon) || Math.abs(m.lat) > 90 || Math.abs(m.lon) > 180) return null;
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  return { lat: r6(m.lat), lon: r6(m.lon), acc: Number.isFinite(m.acc) ? Math.max(0, Math.min(Math.round(m.acc), 100000)) : undefined };
}
// --- bot operators ---------------------------------------------------------------------------
// A bot may name its operator by a domain. The operator proves it by publishing the bot's key
// fingerprint at https://<domain>/.well-known/echo-bots.json  {"bots": [{"name": "…", "fingerprint": "…"}]}
// (served with "Access-Control-Allow-Origin: *"). No authority is involved: whoever controls the
// domain vouches for the bot. The check reveals the reader's IP address to that domain, so it is
// only done when the user asks for it.
export const isDomain = (d) => typeof d === "string" && /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(d);
export async function verifyBotOperator(domain, fpr) {
  if (!isDomain(domain) || !fpr) return { ok: false, reason: "notDomain" };
  try {
    const res = await fetch(`https://${domain.toLowerCase()}/.well-known/echo-bots.json`, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error" });
    if (!res.ok) return { ok: false, reason: "notFound" };
    const text = await res.text();
    if (text.length > 100000) return { ok: false, reason: "invalid" };
    let list;
    try { list = JSON.parse(text)?.bots; } catch { return { ok: false, reason: "invalid" }; }
    if (!Array.isArray(list)) return { ok: false, reason: "invalid" };
    return list.some((b) => b && b.fingerprint === fpr) ? { ok: true } : { ok: false, reason: "notListed" };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}
// Names that look official, suspicious on a bot nobody vouched for.
export const looksOfficial = (name) => /echo|support|official|officiel|offiziell|admin|security|s[ée]curit|bank|banque|service|team|[ée]quipe|help/i.test(String(name || ""));

// One person's choices in a poll (one choice unless the poll allows several).
function setVotes(poll, who, choices) {
  const c = [...new Set(choices.filter((n) => Number.isInteger(n) && n >= 0 && n < poll.opts.length))];
  const votes = { ...(poll.votes || {}) };
  if (c.length) votes[who] = poll.multi ? c : c.slice(0, 1); else delete votes[who];
  poll.votes = votes;
}
// Reference to a message: its sender's leaf key (16 hex) and the id the sender gave it.
export const cleanRef = (r) => (r && typeof r === "object" && /^[0-9a-f]{16}$/.test(r.k) && /^[0-9a-f]{1,32}$/.test(r.i) ? { k: r.k, i: r.i } : null);
export const REACTIONS = ["❤️", "👍", "😂", "😮", "😢", "🙏"];
// Buttons under a message: [label, data] pairs, drawn by the app (never code from the sender).
const cleanButtons = (bs) => (Array.isArray(bs)
  ? bs.slice(0, 12).map((b) => (Array.isArray(b) && typeof b[0] === "string" && typeof b[1] === "string" ? [b[0].slice(0, 40), b[1].slice(0, 64)] : null)).filter((b) => b && b[0] && b[1])
  : []);
// A bot's public description, carried in its MLS credential (every member sees it) and its link's first message.
export function cleanBotInfo(b) {
  if (!b || typeof b !== "object") return null;
  const cmds = Array.isArray(b.cmds) ? b.cmds.slice(0, 20).filter((c) => c && /^[a-z0-9_]{1,24}$/.test(c.c)).map((c) => ({ c: c.c, d: str(c.d, 80) || "" })) : [];
  return { d: str(b.d, 200) || "", op: str(b.op, 60) || "", cmds };
}
// Key and parameters of a chat line (from our own other device's archive): a known key format and
// short plain values only.
function cleanSysKey(m) {
  if (m.kind !== "system" || typeof m.key !== "string" || !/^system\.[A-Za-z]{1,40}$/.test(m.key)) return { key: undefined, params: undefined };
  const params = {};
  for (const [k, v] of Object.entries(m.params && typeof m.params === "object" ? m.params : {}).slice(0, 8))
    if (/^[a-z]{1,12}$/i.test(k) && (typeof v === "string" || Number.isFinite(v))) params[k] = typeof v === "string" ? v.slice(0, 400) : v;
  return { key: m.key, params };
}
// Avatar: one emoji (or a short emoji sequence), never text.
const cleanAvatar = (a) => (typeof a === "string" && a.length <= 16 && /^\p{Extended_Pictographic}/u.test(a) && !/[\p{L}\p{N}<>]/u.test(a) ? a : null);
export { cleanAvatar };
// Strict conversations: a message disappears this many seconds after it was displayed.
export const EPHEMERAL_TTLS = [60, 300, 600];
const EPH_MAX_MS = 24 * 3600000; // never displayed: gone after a day anyway
// Strict conversations: how long a device keeps the MLS keys of messages that have not arrived (skipped
// generations, past epochs). ts-mls keeps them for late messages (10 generations, 4 epochs: days in a quiet
// conversation), so a device that was offline when an ephemeral message was sent could decrypt a copy a
// relay kept (ProVerif ephemeral-3). 10 minutes covers relays delivering out of order and a member left
// behind asking to rejoin (after 2 minutes); content older than 20 s + 2 min is not shown anyway.
const STRICT_KEEP_KEYS_MS = 10 * 60000;
const CONTENT_TYPES = [undefined, "file", "card", "poll", "loc", "pay"];
// A payment request in euros (SEPA credit transfer): the requester's account, an amount (in cents) and a
// reason. Echo never touches the money: the payer's own bank makes the transfer. The request travels
// inside MLS, signed by the requester's key: nobody on the way can put another IBAN in it.
const ibanOk = (s) => {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  let mod = 0;
  for (const ch of s.slice(4) + s.slice(0, 4)) { const v = parseInt(ch, 36); mod = (v > 9 ? mod * 100 + v : mod * 10 + v) % 97; }
  return mod === 1;
};
export const normIban = (s) => (typeof s === "string" ? s.replace(/[\s.-]/g, "").toUpperCase() : "");
export { ibanOk };
export const PAY_MAX_CENTS = 99999999999; // EPC QR codes: 999 999 999,99 EUR at most
function cleanPay(p) {
  if (!p || typeof p !== "object") return null;
  const iban = normIban(p.iban), name = nameStr(p.name, 70), why = nameStr(p.why, 140) || "";
  const amt = Number.isSafeInteger(p.amt) && p.amt >= 1 && p.amt <= PAY_MAX_CENTS ? p.amt : null;
  return amt && name && p.cur === "EUR" && ibanOk(iban) ? { amt, cur: "EUR", iban, name, why } : null;
}
// Who said they paid (person key → when), and the request's end ("done": settled, "cancel").
function cleanPaid(o) {
  const r = {};
  if (o && typeof o === "object") for (const [k, v] of Object.entries(o).slice(0, 1000)) if (/^[0-9a-f]{16}$/.test(k) && Number.isFinite(v)) r[k] = v;
  return r;
}
// A profile photo: a small palette PNG in base64 (1.5 KB at most, a little more allowed), nothing else.
const cleanPic = (d) => (typeof d === "string" && d.length <= 2800 && d.startsWith("iVBORw0KGgo") && /^[A-Za-z0-9+/]+=*$/.test(d) ? d : null);
export { cleanPic };
// A group's picture: an emoji or a tiny PNG (like a profile photo), with a version number.
const cleanGroupPic = (g) => (g && typeof g === "object" && Number.isFinite(g.v) && g.v > 0 ? { a: cleanAvatar(g.a) || null, d: cleanPic(g.d), v: g.v } : null);
// People named with "@" in a group message: their person keys (16 hex), so each one's Echo can tell them.
const cleanMentions = (a) => { const x = Array.isArray(a) ? [...new Set(a.filter((k) => typeof k === "string" && /^[0-9a-f]{16}$/.test(k)))].slice(0, 50) : []; return x.length ? x : undefined; };
// A message deleted by its author: what it said, showed or carried goes; "Message deleted" stays in its place.
const tombstone = (x) => {
  for (const k of ["text", "file", "buttons", "poll", "loc", "pay", "fw", "reactions", "re", "mn", "edited", "mentionsMe", "pressed", "eph", "progress", "error"]) delete x[k];
  x.deleted = true;
};
// A message of the history our other device sends when linking: only the fields this app knows, each
// checked (the rest of the code trusts what is stored).
function cleanArchived(m) {
  const fin = Number.isFinite;
  const o = { id: m.id.slice(0, 80), ts: m.ts };
  if (typeof m.uid === "string" && /^[0-9a-f?]{1,64}:[0-9a-f]{1,32}$/.test(m.uid)) o.uid = m.uid;
  o.from = m.from === "me" ? "me" : "peer";
  for (const k of ["sender", "device"]) if (typeof m[k] === "string") o[k] = m[k].slice(0, 60);
  for (const k of ["receivedAt", "at"]) if (fin(m[k])) o[k] = m[k];
  if (typeof m.text === "string") o.text = m.text.slice(0, 10000);
  const file = m.file ? cleanFile(m.file) : null; if (file) o.file = file;
  const re = cleanRef(m.re); if (re) o.re = re;
  const mn = cleanMentions(m.mn); if (mn) o.mn = mn;
  const buttons = cleanButtons(m.buttons); if (buttons.length) o.buttons = buttons;
  if (typeof m.pressed === "string") o.pressed = m.pressed.slice(0, 64);
  if (m.poll && typeof m.poll === "object") {
    const q = str(m.poll.q, 300), opts = Array.isArray(m.poll.opts) ? m.poll.opts.slice(0, 10).map((x) => str(x, 80)).filter(Boolean) : [];
    const votes = {};
    if (m.poll.votes && typeof m.poll.votes === "object") for (const [who, c] of Object.entries(m.poll.votes).slice(0, 1000)) {
      if (/^[0-9a-f]{16}$/.test(who) && Array.isArray(c)) votes[who] = c.filter((i) => Number.isInteger(i) && i >= 0 && i < opts.length).slice(0, 10);
    }
    if (q && opts.length >= 2) o.poll = { q, opts, multi: m.poll.multi === true, closed: m.poll.closed === true, votes };
  }
  const pay = cleanPay(m.pay);
  if (pay) {
    o.pay = { ...pay, paid: cleanPaid(m.pay.paid) };
    if (typeof m.pay.pp === "string" && /^[0-9a-f]{16}$/.test(m.pay.pp)) o.pay.pp = m.pay.pp;
    if (m.pay.st === "done" || m.pay.st === "cancel") o.pay.st = m.pay.st;
    if (typeof m.pay.changed === "string" && /^[A-Z0-9]{4}$/.test(m.pay.changed)) o.pay.changed = m.pay.changed;
  }
  if (m.loc && typeof m.loc === "object" && fin(m.loc.lat) && fin(m.loc.lon) && Math.abs(m.loc.lat) <= 90 && Math.abs(m.loc.lon) <= 180) {
    o.loc = { lat: m.loc.lat, lon: m.loc.lon, acc: fin(m.loc.acc) ? m.loc.acc : undefined, until: fin(m.loc.until) ? m.loc.until : undefined };
  }
  if (m.reactions && typeof m.reactions === "object") {
    const r = {};
    for (const e of REACTIONS) if (Array.isArray(m.reactions[e])) { const who = m.reactions[e].filter((p) => typeof p === "string" && /^[0-9a-f]{16}$/.test(p)).slice(0, 1000); if (who.length) r[e] = who; }
    if (Object.keys(r).length) o.reactions = r;
  }
  if (m.eph && fin(m.eph.ttl) && fin(m.eph.at)) o.eph = { ttl: m.eph.ttl, at: m.eph.at, ...(fin(m.eph.seen) ? { seen: m.eph.seen } : {}) };
  for (const k of ["edited", "deleted", "mentionsMe", "bot", "moment", "fw"]) if (m[k] === true) o[k] = true;
  if (["sent", "failed", "other-device", "undelivered", "queued", "link"].includes(m.status)) o.status = m.status;
  if (m.delivery === "d" || m.delivery === "r") o.delivery = m.delivery;
  if (m.via === "link") o.via = "link";
  if (typeof m.vk === "string" && /^[0-9a-f]{16}$/.test(m.vk)) o.vk = m.vk;
  return o;
}
function cleanPayload(m, now) {
  const r = cleanPayloadOf(m, now);
  if (r && CONTENT_TYPES.includes(r.t) && EPHEMERAL_TTLS.includes(m.x)) r.x = m.x;
  return r;
}
function cleanPayloadOf(m, now) {
  if (!m || typeof m !== "object" || typeof m.id !== "string" || !/^[0-9a-f]{1,32}$/.test(m.id)) return null;
  // Timestamps are the sender's claim: never in the future, never before the conversation could exist.
  const ts = Number.isFinite(m.ts) && m.ts <= now + 300000 && m.ts > 1.7e12 ? m.ts : now;
  if (m.t === "group-invite") {
    try { return { id: m.id, ts, t: m.t, inv: validateInvite(m.inv), g: nameStr(m.g, 60) || tr("default.group") }; } catch { return null; }
  }
  // A private invitation inside a group, sealed for each device (leaf) of one person; asked again when
  // it was sealed for a key the device no longer has. See dmInvite.
  if (m.t === "dm-invite" || m.t === "dm-stale") {
    if (!/^[0-9a-f]{16}$/.test(m.to) || !/^[0-9a-f]{12}$/.test(m.i)) return null;
    if (m.t === "dm-stale") return { id: m.id, ts, t: m.t, to: m.to, i: m.i };
    const b = Array.isArray(m.b) ? m.b.slice(0, 10).filter((x) => x && Number.isInteger(x.l) && x.l >= 0 && x.l < 100000
      && typeof x.e === "string" && x.e.length < 3000 && typeof x.c === "string" && x.c.length < 3000) : [];
    return b.length ? { id: m.id, ts, t: m.t, to: m.to, i: m.i, b: b.map((x) => ({ l: x.l, e: x.e, c: x.c })) } : null;
  }
  if (m.t === "file") {
    const file = cleanFile(m.file);
    return file ? { id: m.id, ts, t: m.t, file, text: str(m.text, 4000) || "", re: cleanRef(m.re) || undefined, fw: m.fw === true || undefined } : null;
  }
  if (m.t === "react") {
    const to = cleanRef(m.to);
    return to ? { id: m.id, ts, t: m.t, to, e: REACTIONS.includes(m.e) ? m.e : null } : null;
  }
  if (m.t === "card") {
    const text = str(m.text, 4000);
    const buttons = cleanButtons(m.buttons);
    return text != null && buttons.length ? { id: m.id, ts, t: m.t, text, buttons, re: cleanRef(m.re) || undefined } : null;
  }
  if (m.t === "edit") {
    const to = cleanRef(m.to);
    const text = str(m.text, 4000);
    return to && text != null ? { id: m.id, ts, t: m.t, to, text, buttons: cleanButtons(m.buttons) } : null;
  }
  if (m.t === "del") { // the author deletes one of their messages, for everyone
    const to = cleanRef(m.to);
    return to ? { id: m.id, ts, t: m.t, to } : null;
  }
  if (m.t === "press") {
    const to = cleanRef(m.to);
    return to && typeof m.b === "string" && m.b ? { id: m.id, ts, t: m.t, to, b: m.b.slice(0, 64) } : null;
  }
  if (m.t === "poll") {
    const q = str(m.q, 300);
    const opts = Array.isArray(m.opts) ? m.opts.slice(0, 10).map((o) => str(o, 80)).filter(Boolean) : [];
    return q && opts.length >= 2 ? { id: m.id, ts, t: m.t, q, opts, multi: m.multi === true } : null;
  }
  if (m.t === "vote") {
    const to = cleanRef(m.to);
    const c = Array.isArray(m.c) ? [...new Set(m.c.filter((n) => Number.isInteger(n) && n >= 0 && n < 10))] : null;
    return to && c ? { id: m.id, ts, t: m.t, to, c } : null;
  }
  if (m.t === "poll-close") {
    const to = cleanRef(m.to);
    return to ? { id: m.id, ts, t: m.t, to } : null;
  }
  if (m.t === "pay") {
    const pay = cleanPay(m);
    return pay ? { id: m.id, ts, t: m.t, ...pay } : null;
  }
  if (m.t === "paid") { // a payer says they paid (or takes it back): their word, Echo sees no bank
    const to = cleanRef(m.to);
    return to && typeof m.on === "boolean" ? { id: m.id, ts, t: m.t, to, on: m.on } : null;
  }
  if (m.t === "pay-close") { // the requester: settled, or cancelled
    const to = cleanRef(m.to);
    return to && (m.st === "done" || m.st === "cancel") ? { id: m.id, ts, t: m.t, to, st: m.st } : null;
  }
  if (m.t === "loc" || m.t === "loc-update") {
    const pos = cleanPos(m);
    if (m.t === "loc") return pos ? { id: m.id, ts, t: m.t, ...pos, until: Number.isFinite(m.until) && m.until > ts && m.until <= ts + 8 * 3600000 ? m.until : undefined, fw: m.fw === true || undefined } : null;
    const to = cleanRef(m.to);
    return to && (pos || m.stop === true) ? { id: m.id, ts, t: m.t, to, ...(pos || {}), stop: m.stop === true } : null;
  }
  if (m.t === "strict") {
    return typeof m.on === "boolean" ? { id: m.id, ts, t: m.t, on: m.on, ttl: EPHEMERAL_TTLS.includes(m.ttl) ? m.ttl : 300 } : null;
  }
  if (m.t === "call") {
    // Calls (WebRTC). 1:1: offer and answer carry the session description, end carries a reason.
    // Groups: ring, join and leave carry nothing more; offer and answer name the device they are for
    // (to: its key), since everyone in the group receives them.
    const k = ["offer", "answer", "end", "ring", "join", "here", "leave"].includes(m.k) ? m.k : null;
    const cid = typeof m.cid === "string" && /^[0-9a-f]{16}$/.test(m.cid) ? m.cid : null;
    const sdp = k === "offer" || k === "answer" ? str(m.sdp, 30000) : undefined;
    const to = typeof m.to === "string" && /^[0-9a-f]{16}$/.test(m.to) ? m.to : undefined;
    if (!k || !cid || ((k === "offer" || k === "answer") && !sdp)) return null;
    return { id: m.id, ts, t: m.t, k, cid, sdp, to, video: m.video === true, r: str(m.r, 20) || undefined };
  }
  if (m.t === "rejoin") {
    // A member that fell behind (it missed a commit) asks the creator to take it in again: a fresh
    // KeyPackage, where to put the Welcome (wt) and the key to seal it with (wk), signed by its leaf key.
    const ok = typeof m.kp === "string" && m.kp.length < 60000 && /^[0-9a-f]{32}$/.test(m.wt) && typeof m.wk === "string" && m.wk.length === 44 && typeof m.sig === "string" && m.sig.length < 8000;
    return ok ? { id: m.id, ts, t: m.t, kp: m.kp, wt: m.wt, wk: m.wk, sig: m.sig } : null;
  }
  if (m.t === "push") {
    const target = cleanPushTarget(m.p);
    return target ? { id: m.id, ts, t: m.t, p: target } : null;
  }
  if (m.t === "prof") { // one's avatar (emoji or photo), for every conversation, existing ones included
    return Number.isFinite(m.v) && m.v > 0 ? { id: m.id, ts, t: m.t, a: cleanAvatar(m.a) || null, d: cleanPic(m.d), v: m.v } : null;
  }
  if (m.t === "gpic") { // a group's picture (emoji or tiny photo), set by its creator
    return Number.isFinite(m.v) && m.v > 0 ? { id: m.id, ts, t: m.t, ...cleanGroupPic(m) } : null;
  }
  if (m.t === "gname") { // a group's new name, set by its creator
    const n = nameStr(m.n, 60);
    return n && Number.isFinite(m.v) && m.v > 0 ? { id: m.id, ts, t: m.t, n, v: m.v } : null;
  }
  if (m.t === "gone") {
    const to = Array.isArray(m.to) ? m.to.slice(0, 200).map(cleanRef).filter(Boolean) : [];
    return to.length ? { id: m.id, ts, t: m.t, to } : null;
  }
  if (m.t === "rcpt") {
    const to = Array.isArray(m.to) ? m.to.slice(0, 200).map(cleanRef).filter(Boolean) : [];
    return to.length && (m.s === "d" || m.s === "r") ? { id: m.id, ts, t: m.t, s: m.s, to } : null;
  }
  if (POST_KINDS.includes(m.t)) return cleanPostPayload(m, ts);
  if (m.t) return null; // a kind this version does not know
  const text = str(m.text, 10000);
  return text == null ? null : { id: m.id, ts, text, re: cleanRef(m.re) || undefined, mn: cleanMentions(m.mn), fw: m.fw === true || undefined };
}

// Linked devices: a device's leaf carries, in its credential, the signature key of the leaf it belongs
// to ("o") and a certificate by that key ("c") over the group id and the device's own key. Every
// member checks it: neither a creator nor anyone else can pass off a stranger as someone's device.
const certCache = new Map();
const deviceCertData = (groupIdHex, devKeyHex) => te.encode(`oc/v1/device|${groupIdHex}|${devKeyHex}`);
function credentialOf(leaf) {
  try { const c = JSON.parse(td.decode(leaf.credential.identity)); return c && typeof c === "object" ? c : {}; } catch { return {}; }
}
const isPqState = (state) => state.groupContext.cipherSuite === PQ_ID;
// How a device's credential names its owner ("o"): the owner's signature key in hex (Ed25519, 32 bytes),
// or the SHA-256 of it in post-quantum conversations (an ML-DSA-65 key is 1,952 bytes).
const ownerRef = (state, pub) => (isPqState(state) ? hex(sha256sync(pub)) : hex(pub));
// Device certificates are checked synchronously (member lists, safety code), with the conversation's algorithm.
function verifyCert(state, sig, data, pub) {
  return isPqState(state) ? ml_dsa65.verify(sig, data, pub) : ed25519.verify(sig, data, pub);
}
// Key (hex) of the person a leaf belongs to: its owner's key for a certified device, else its own.
function personOf(state, leaf, leaves) {
  const own = hex(leaf.signaturePublicKey);
  const c = credentialOf(leaf);
  if (typeof c.o !== "string" || typeof c.c !== "string" || c.o === ownerRef(state, leaf.signaturePublicKey)) return own;
  const owner = leaves.find((l) => ownerRef(state, l.signaturePublicKey) === c.o);
  if (!owner || credentialOf(owner).o) return own; // owner not in the group, or a device of a device
  const gid = hex(state.groupContext.groupId);
  const id = `${gid}|${own}|${c.c}`;
  if (!certCache.has(id)) {
    let ok = false;
    try { ok = verifyCert(state, unb64(c.c), deviceCertData(gid, own), owner.signaturePublicKey); } catch {}
    certCache.set(id, ok);
  }
  return certCache.get(id) ? hex(owner.signaturePublicKey) : own;
}

// Human-comparable safety code: digest of the group id and of every person's signature key (sorted;
// a certified device counts as its owner). Same on every device iff everyone sees the same people
// with the same keys, so an impostor in the middle shows up. Stable across key updates and when
// someone links a device; changes when someone joins.
function safetyDigest(state) {
  const leaves = getGroupMembers(state);
  const keys = [...new Set(leaves.map((l) => personOf(state, l, leaves)))].sort();
  return sha256sync(te.encode(`oc/v1/safety|${hex(state.groupContext.groupId)}|${keys.join("|")}`));
}
// The same digest as 10 emojis (60 bits) from a list of 64 easy to name: friendlier to compare aloud
// or side by side than 20 digits. Both forms come from the same digest: comparing either is enough.
const SAFETY_EMOJIS = "🐶 🐱 🦊 🐻 🐼 🐨 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🦆 🦉 🐴 🦄 🐝 🦋 🐌 🐞 🐢 🐍 🐙 🦀 🐟 🐬 🐳 🦒 🐘 🦔 🌵 🌲 🌻 🍄 🌙 ⭐ ☀️ 🌈 ❄️ 🔥 💧 🍎 🍌 🍇 🍓 🥕 🌽 🍕 🎂 ☕ ⚽ 🎸 🎈 🎁 🔑 🔔 ✏️ 📚 🚲 🚗 ✈️ ⚓".split(" ");
function safetyEmojis(state) {
  const a = safetyDigest(state);
  let bits = 0n;
  for (let i = 0; i < 8; i++) bits = (bits << 8n) | BigInt(a[i]);
  const out = [];
  for (let i = 0; i < 10; i++) out.push(SAFETY_EMOJIS[Number((bits >> BigInt(58 - 6 * i)) & 63n)]);
  return out;
}
function safetyCode(state) {
  const a = safetyDigest(state);
  const groups = [];
  for (let i = 0; i < 10; i += 2) groups.push(String(((a[i] << 8) | a[i + 1]) % 10000).padStart(4, "0"));
  return groups.join(" ");
}

// Display name carried in the member's MLS credential (authenticated by the group, chosen by the member).
function leafName(leaf) {
  return nameStr(credentialOf(leaf).n, 40) || "?";
}
// Leaves with their index and person. A device shows its owner's name, never one of its own choosing.
// Names are chosen by each person, so duplicates get a key suffix.
// Context of a private invitation's seal: the group, the sender's leaf and the recipient's (signature keys,
// 16 hex): a sealed box cannot be replayed from another member or for another device.
const sealInfo = (label, gid, from, to) => te.encode(`oc/v1/${label}|${gid}|${from}|${to}`);
const dmInfo = (gid, from, to) => te.encode(`oc/v1/dm-invite|${gid}|${from}|${to}`);
function memberList(state) {
  const leaves = [];
  state.ratchetTree.forEach((node, i) => { if (i % 2 === 0 && node?.nodeType === 1) leaves.push({ index: i / 2, leaf: node.leaf }); });
  const all = leaves.map((l) => l.leaf);
  const byKey = new Map(all.map((l) => [hex(l.signaturePublicKey), l]));
  const list = leaves.map(({ index, leaf }) => {
    const key = hex(leaf.signaturePublicKey), person = personOf(state, leaf, all);
    const owner = credentialOf(byKey.get(person));
    return { index, key, person, dev: person !== key ? nameStr(credentialOf(leaf).dv, 30) || tr("default.device") : null, name: leafName(byKey.get(person)), avatar: cleanAvatar(owner.a), bot: cleanBotInfo(owner.b),
      fpr: owner.b ? b64u.enc(sha256sync(byKey.get(person).signaturePublicKey).slice(0, 16)) : undefined };
  });
  const names = new Map();
  for (const m of list) if (!names.has(m.person)) names.set(m.person, m.name);
  const dup = new Set([...names.values()].filter((n, i, a) => a.indexOf(n) !== i));
  for (const m of list) m.name = dup.has(m.name) ? `${m.name} (${m.person.slice(0, 4)})` : m.name;
  return list;
}
function leafIndexOfKey(state, keyHex) {
  let found = null;
  state.ratchetTree.forEach((node, i) => { if (i % 2 === 0 && node?.nodeType === 1 && hex(node.leaf.signaturePublicKey) === keyHex) found = i / 2; });
  return found;
}
// A leaf node, or null for an empty or missing seat (ts-mls throws).
function leafAt(state, i) { try { return getLeafNodeAt(state, i) || null; } catch { return null; } }
// The group's admin (the one device that commits) after a Welcome: its leaf, said by the Welcome (else 0),
// must hold the key that signed it.
function adminLeafIn(state, body, keyHex) {
  const a = Number.isInteger(body?.a) && body.a >= 0 ? body.a : 0;
  const leaf = leafAt(state, a);
  return leaf && hex(leaf.signaturePublicKey) === keyHex ? a : null;
}
// Hand-over certificates: { k: the new admin's key (hex), s: signed by the previous admin }.
const cleanCerts = (v) => (Array.isArray(v) ? v.filter((x) => typeof x?.k === "string" && /^([0-9a-f]{64}|[0-9a-f]{3904})$/.test(x.k) && typeof x.s === "string" && x.s.length < 8000).slice(-20).map((x) => ({ k: x.k, s: x.s })) : []);
function setReaction(msg, who, e) {
  const r = { ...(msg.reactions || {}) };
  for (const k of Object.keys(r)) { r[k] = r[k].filter((p) => p !== who); if (!r[k].length) delete r[k]; }
  if (e) r[e] = [...(r[e] || []), who];
  msg.reactions = Object.keys(r).length ? r : undefined;
}
const fingerprint = async (leaf) => b64u.enc((await sha256(leaf.signaturePublicKey)).slice(0, 16));

export class Client {
  constructor(store, { onChange, onRelayStatus, onNotice, onMessage, onAlert, onPress, onConv } = {}) {
    this.store = store;
    // Something worth a notification that is not a message (key and params of a line, in the interface
    // language): someone joined a group, someone accepted our invitation.
    this.onAlert = onAlert || (() => {});
    this.onPress = onPress || (() => {}); // someone pressed a button under one of our messages (bots)
    this.onConv = onConv || (() => {}); // a conversation was created or joined
    this.onMessage = onMessage || (() => {}); // a message from someone else arrived (notifications)
    this.onChange = onChange || (() => {});
    this.onNotice = onNotice || (() => {});
    this.onRelayStatus = onRelayStatus;
    this.queue = Promise.resolve(); // all state mutations are serialized
    this.peeks = new Map(); // helloTag -> { secret, hello } for invitations being looked at
    this.updateIntervalMs = 24 * 3600 * 1000; // key refresh period per conversation
    this.flushTimers = {}; // conv id -> timer of the creator's next batched commit
  }

  // Translator hook: (key, params) => text. Set by the app (client.t = t).
  get t() { return tr; }
  set t(fn) { tr = fn; }

  // A line in a conversation (not a message): kept as a key so it follows the interface language.
  sysMsg(key, params = {}, extra = {}) {
    return { id: newId(), kind: "system", ts: Date.now(), ...extra, key, params, text: this.t(key, params) };
  }

  // Suite by name (undefined: Ed25519, for records saved before post-quantum signatures).
  cs(name) {
    const s = this.suites[name || CIPHERSUITE];
    if (!s) throw new Error(`unsupported MLS suite ${name}`);
    return s;
  }
  // Suite of a group state, of a KeyPackage, or of a numeric suite id.
  csOf(x) {
    const id = typeof x === "number" ? x : x?.groupContext ? x.groupContext.cipherSuite : x?.cipherSuite;
    const s = Object.values(this.suites).find((s) => s.impl.id === id);
    if (!s) throw new Error(`unsupported MLS suite ${id}`);
    return s;
  }
  // Suite of new conversations: post-quantum, except groups created with { pq: false } (large groups)
  // and groups created in Tor Browser (no file servers there, so a post-quantum group would stop at 9).
  newSuite(kind = "direct", pq) {
    return (kind === "group" ? (pq ?? (PQ_GROUPS_DEFAULT && this.canBlobNet())) : pq ?? true) ? PQ_CIPHERSUITE : CIPHERSUITE;
  }

  async init() {
    // One implementation per suite; a conversation uses the one of its group context (csOf).
    this.suites = {};
    for (const name of [CIPHERSUITE, PQ_CIPHERSUITE]) {
      const impl = await getCiphersuiteImpl(name);
      this.suites[name] = { name, impl, ctx: { cipherSuite: impl, authService: unsafeTestingAuthenticationService } };
    }
    this.impl = this.suites[CIPHERSUITE].impl; // kept for callers from before post-quantum signatures
    this.ctx = this.suites[CIPHERSUITE].ctx;
    this.me = (await this.store.get("me")) || null;
    this.invites = (await this.store.get("invites")) || []; // as inviter
    this.joins = (await this.store.get("joins")) || []; // as invitee, waiting for welcome
    this.convs = (await this.store.get("convs")) || [];
    this.seen = new Set((await this.store.get("seen")) || []);
    this.links = (await this.store.get("links")) || []; // linked devices (see "linked devices" below)
    this.prefs = { notify: false, preview: false, readReceipts: true, ...((await this.store.get("prefs")) || {}) };
    this.pushTarget = (await this.store.get("pushTarget")) || null;
    // Data saved by the first version (1:1 only, no member list).
    for (const c of this.convs) {
      if (c.kind && c.members && c.codeVersion === 2 && c.codeEmoji && c.people) continue; // else: fields added later
      c.kind ||= "direct";
      if (c.codeVersion !== 2) c.verified = false; // the safety code changed definition: compare again
      c.codeVersion = 2;
      this.setState(c, this.loadState(c));
    }
    // Tor mode (conversations started outside Tor mode wait, see onNet).
    this.tor = this.prefs.tor === true;
    // In the Android app, Tor mode sends every request of the page through Tor (EchoTor.java): files can
    // then go to the file servers through Tor too. In Tor Browser as well, but there Echo cannot tell.
    this.torProxied = this.tor && globalThis.OC_TOR_PROXIED === true;
    // With every request through Tor (the Android app), Tor mode also uses the ordinary relays, reached
    // through Tor: the relays see a Tor exit, not the person. Elsewhere (Tor Browser), onion relays only.
    const known = [...this.convs.flatMap((c) => c.relays || []), ...this.joins.flatMap((j) => j.relays || [])];
    const relays = this.tor && !this.torProxied ? new Set(ONION_RELAYS)
      : this.tor ? new Set([...ONION_RELAYS, ...DEFAULT_RELAYS, ...known])
      : new Set([...DEFAULT_RELAYS, ...known].filter((u) => !u.endsWith(".onion")));
    this.pool = new Pool([...relays], {
      onEvent: (evt, from) => this.receive(evt, from),
      onStatus: (s) => this.onRelayStatus?.(s),
      onEose: (sub, url) => { if (/^oc\d*$/.test(sub)) { const m = (this.eose ||= new Map()); if (!m.has(url)) m.set(url, new Set()); m.get(url).add(sub); } },
    });
    // Nothing goes out for a conversation of the other network (see onNet): a relay must never see the
    // same connection use a conversation started in Tor mode and one started outside it.
    for (const fn of ["publish", "publishAny"]) {
      const orig = this.pool[fn].bind(this.pool);
      this.pool[fn] = (evt, ...rest) => (this.offNetEvent(evt) ? Promise.resolve([]) : orig(evt, ...rest));
    }
    // Through Tor, a relay's "OK" can take well over 8 s to come back (behind the backlog it sends).
    if (this.tor) { this.pool.okTimeoutMs = 45000; this.pool.connectTimeoutMs = 90000; } // a circuit takes its time
    // Moved to the Echo app (transfer.js): this copy stays still, the app goes on with the same keys.
    this.moved = (await this.store.get("transfer")) || null;
    if (this.isMoved()) return;
    this.pool.start();
    await this.resubscribe();
    // Zero wait: a welcome back that no relay confirmed (the app was closed too soon) goes out again.
    for (const j of this.joins.filter((j) => j.welcomeBack && this.onNet(j))) {
      this.pool.publishAny(j.welcomeBack).then((acks) => this.enqueue(async () => {
        if (!acks.some((a) => a.ok)) return;
        j.publishedOn = acks.filter((a) => a.ok).map((a) => a.relay);
        delete j.welcomeBack;
        await this.save();
      }));
    }
    for (const c of this.convs) if (this.isAdmin(c) && c.requests?.length && this.onNet(c)) this.scheduleFlush(c);
    // Key refresh once the backlog from the relays has been processed.
    this.maintenanceTimer = setTimeout(() => this.convs.forEach((c) => this.enqueue(() => this.maintainKeys(c))), 15000);
    // Messages written to be sent later: checked every 15 s (and right after the backlog).
    this.scheduleTimer = setInterval(() => this.enqueue(() => this.flushScheduled()), 15000);
    this.ephemeralTimer = setInterval(() => this.enqueue(() => this.sweepEphemeral()), 2000);
    setTimeout(() => this.enqueue(() => this.flushScheduled()), 3000);
    // Events kept until a relay took them (commits, Welcomes): again every minute, and right after start.
    this.keptTimer = setInterval(() => this.resendKept().catch((e) => console.warn("kept events", e)), 60000);
    setTimeout(() => this.resendKept().catch(() => {}), 5000);
  }

  isMoved() { return ["pending", "claimed"].includes(this.moved?.status); }
  // Back to the front, or the network is back: reconnect to the relays now (not after the retry delay).
  wake() {
    if (this.isMoved()) return;
    this.pool?.wake?.();
    setTimeout(() => this.resendKept().catch(() => {}), 3000); // once the relays are back
  }
  // Stops this copy at once (its state goes to the app): no relay, no timer, nothing sent.
  async pause(transfer) {
    this.moved = transfer;
    await this.store.set("transfer", transfer);
    clearTimeout(this.maintenanceTimer); clearInterval(this.scheduleTimer); clearInterval(this.ephemeralTimer); clearInterval(this.keptTimer);
    this.pool?.close();
    this.onChange();
  }

  // --- key updates (post-compromise security) and other requests to the creator -----------------
  // The creator (leaf 0) is the only committer, so there are never concurrent commits.
  // - The creator refreshes its own path with its commits.
  // - Any other member asks the creator, on the conversation's control tag, to replace its leaf by a
  //   fresh KeyPackage (key renewal, same signature key so the safety code is unchanged), to add one
  //   of its linked devices, or to remove one. Requests are signed with the member's leaf key and
  //   bound to the epoch. No proposal ever stays pending, so nobody is blocked from sending if the
  //   creator is offline: the member simply waits.
  // - The creator's app answers on its own (nobody clicks anything) and gathers the requests that
  //   arrive close together into ONE commit (Remove + Add for each): a group of 1,000 people
  //   renewing daily costs the creator a few dozen commits per day, not 1,000.
  async maintainKeys(conv) {
    if (!conv || conv.removed || !this.onNet(conv)) return; // the other network's: waits
    if (conv.buffer?.length) this.checkBehind(conv);
    if (Date.now() - (conv.keysRefreshed || conv.created) < this.updateIntervalMs) return;
    if (this.isAdmin(conv)) {
      await this._commit(conv); // also answers the requests waiting for the next batch
      return this.save();
    }
    const last = conv.rekeys?.at(-1);
    // A request goes stale when the group moves to another epoch without answering it (the creator
    // committed something else first): ask again at once rather than a day later.
    const stale = last && conv.epoch > Number(last.epoch);
    if (last && !stale && Date.now() - last.requested < Math.max(this.updateIntervalMs, 60000)) return;
    await this._requestRekey(conv);
    await this.save();
  }

  // Time the creator waits to gather requests: a few seconds in small groups, up to 15 minutes in big ones.
  batchDelay(conv) {
    return this.batchMs ?? Math.min(15 * 60000, 2000 * Math.max(1, conv.members?.length || 1));
  }
  scheduleFlush(conv) {
    if (this.flushTimers[conv.id]) return;
    this.flushTimers[conv.id] = setTimeout(() => {
      delete this.flushTimers[conv.id];
      this.enqueue(async () => { if (conv.requests?.length && !conv.removed && this.isAdmin(conv)) { await this._commit(conv); await this.save(); } });
    }, this.batchDelay(conv));
  }

  // The group's admin only: commits extraProposals plus every valid request waiting for this epoch.
  // handOver: { aad, admin, cert } for the commit that hands the admin role to another leaf (see handOver).
  async _commit(conv, extraProposals = [], handOver = null) {
    if (!this.isAdmin(conv)) throw new Error("only the group's admin changes the group");
    // Never commit proposals someone slipped in: only the ones we build here.
    const before = { ...this.loadState(conv), unappliedProposals: {} };
    const epoch = String(before.groupContext.epoch);
    // A hand-over commit carries nothing else: the requests are asked again of the new admin.
    const reqs = handOver ? [] : (conv.requests || []).filter((r) => r.epoch === epoch);
    conv.requests = []; // requests from older epochs are stale: their senders ask again
    const { ctx } = this.csOf(before);
    const pq = isPqState(before);
    const { proposals, used } = await this.requestProposals(before, reqs, this.adminLeaf(conv));
    const ctl = used.length ? await this.ctlSecret(before) : null; // the requesters still read the old epoch
    // Post-quantum conversations: never publish a commit or Welcome bigger than the relays accept.
    const tooBig = (r) => pq && !this.canBlob() && (b64Len(encode(mlsMessageEncoder, r.commit).length) > PQ_MAX_CONTENT
      || (r.welcome && welcomeContentLen(encode(mlsMessageEncoder, r.welcome).length) > PQ_MAX_CONTENT));
    let res;
    try {
      res = await createCommit({ context: ctx, state: before, extraProposals: [...extraProposals, ...proposals], ratchetTreeExtension: extraProposals.length + proposals.length > 0, ...(handOver ? { authenticatedData: handOver.aad } : {}) });
      if (used.length && tooBig(res)) throw new Error("commit too large for the relays");
    } catch (e) {
      if (!used.length) throw e;
      console.warn("batched requests dropped", e); // one bad request must never block the group
      used.length = 0;
      res = await createCommit({ context: ctx, state: before, extraProposals, ratchetTreeExtension: extraProposals.length > 0, ...(handOver ? { authenticatedData: handOver.aad } : {}) });
    }
    if (tooBig(res)) {
      conv.requests = reqs; // nothing was committed: the requests wait for the next commit
      throw Object.assign(new Error(this.t("error.pqGroupFull")), { code: "pqGroupFull" });
    }
    res.consumed.forEach(zeroOutUint8Array);
    const evt = await this.bigEvent({ tags: [["h", conv.tag]], content: b64(encode(mlsMessageEncoder, res.commit)) });
    this.seen.add(evt.id);
    if (handOver) this.setAdmin(conv, handOver.admin, handOver.cert);
    await this.applyState(conv, res.newState, before);
    conv.keysRefreshed = Date.now();
    // Kept until a relay has taken it: a commit lost on the way (published while the relays were still
    // reconnecting, and the app frozen before they did) left the other members behind for good.
    this.keep(conv, evt);
    await this.save(); // never publish a commit we could lose locally
    await this.publishKept(conv, evt);
    if (used.length && res.welcome) await this.publishRequestWelcomes(conv, used, res.welcome, ctl, before);
    return res;
  }

  // Removals first, so that a device removed in the same batch as its key renewal stays removed.
  async requestProposals(state, reqs, admin = 0) {
    const proposals = [], used = [], removed = new Set(), added = new Set();
    const order = { leave: 0, "device-remove": 0, rekey: 1, "device-add": 2 };
    const list = memberList(state);
    const { ctx } = this.csOf(state);
    // Post-quantum: a few Adds per commit (the others ask again in the next epoch), and no new device
    // once the Welcome would no longer fit in the relays.
    const pq = isPqState(state);
    let adds = 0, tree = pq ? treeBytes(state) : 0;
    for (const r of [...reqs].sort((x, y) => order[x.type] - order[y.type])) {
      if (pq && !this.canBlob() && r.kp && adds >= PQ_MAX_ADDS_PER_COMMIT) continue;
      try {
        const newLeaf = pq && r.type === "device-add" ? leafBytes(decode(mlsMessageDecoder, unb64(r.kp)).keyPackage.leafNode) : 0;
        if (newLeaf && !this.canBlob() && !pqTreeFits(tree + newLeaf)) { console.warn("device not added: conversation too large"); continue; }
        if (r.type === "leave") {
          const idxs = list.filter((m) => m.person === r.person && m.index !== admin && !removed.has(m.index)).map((m) => m.index);
          if (!idxs.length) continue;
          for (const i of idxs) { proposals.push({ proposalType: defaultProposalTypes.remove, remove: { removed: i } }); removed.add(i); }
          used.push(r);
          continue;
        }
        const idx = r.type === "rekey" ? r.leaf : r.type === "device-remove" ? leafIndexOfKey(state, r.target) : null;
        if (r.type === "device-remove" && idx == null) continue;
        if ((idx != null && removed.has(idx)) || (r.key && added.has(r.key))) continue;
        const p = [];
        if (idx != null) p.push({ proposalType: defaultProposalTypes.remove, remove: { removed: idx } });
        if (r.kp) p.push(await processKeyPackage({ context: ctx, state, keyPackage: decode(mlsMessageDecoder, unb64(r.kp)).keyPackage }));
        proposals.push(...p);
        used.push(r);
        if (r.kp) adds++;
        tree += newLeaf;
        if (idx != null) removed.add(idx);
        if (r.key) added.add(r.key);
      } catch (e) { console.warn("request ignored", e); }
    }
    return { proposals, used };
  }

  // One Welcome covers everybody added by the commit: on the control tag for key renewals (sealed
  // with the previous epoch's control secret), on the new device's own tag for linked devices. Signed by
  // the creator: every member knows the control secret (and sees the requests), and a Welcome's own
  // signature may come from any member, so one of them could otherwise lead the requester into a copy of
  // the group of their own.
  async publishRequestWelcomes(conv, used, welcome, ctl, state) {
    const w = b64(encode(mlsMessageEncoder, welcome));
    const sig = await this.signLabeled(this.csOf(state).impl, state.signaturePrivateKey, "request-welcome", `${hex(state.groupContext.groupId)}|${hex(await sha256(unb64(w)))}`);
    const outs = [];
    // Who changes the group now (its leaf), and the hand-overs since it was created: a device that does not
    // know the current admin yet (a new device, a member that fell behind) follows them from the one it knows.
    const adm = { ...(this.adminLeaf(conv) ? { a: this.adminLeaf(conv) } : {}), ...(conv.adminCerts?.length ? { c: conv.adminCerts } : {}) };
    if (used.some((r) => r.type === "rekey" && !r.wt)) outs.push(await this.bigEvent({ tags: [["h", this.ctlTag(conv)]], content: await seal(ctl, "rekey-welcome", { w, sig, ...adm }) }));
    for (const r of used.filter((r) => r.type === "device-add")) outs.push(await this.bigEvent({ tags: [["h", r.wt]], content: await seal(unb64(r.wk), "device-welcome", { w, sig, ...adm }) }));
    // A member that had fallen behind (rejoin): on the tag it gave, sealed with the key it gave.
    for (const r of used.filter((r) => r.type === "rekey" && r.wt)) outs.push(await this.bigEvent({ tags: [["h", r.wt]], content: await seal(unb64(r.wk), "rejoin-welcome", { w, sig, ...adm }) }));
    for (const out of outs) { this.seen.add(out.id); this.keep(conv, out); }
    if (outs.length) await this.save();
    for (const out of outs) await this.publishKept(conv, out);
  }

  // Events that must not be lost (commits, the Welcomes answering requests): kept with the conversation
  // until at least one relay has accepted them, and sent again when the relays are back (wake, and every
  // minute). A week at most.
  keep(conv, evt) {
    conv.kept = [...(conv.kept || []).filter((o) => Date.now() - o.at < 7 * 86400000), { evt, at: Date.now() }].slice(-50);
  }
  async publishKept(conv, evt) {
    const res = await this.pool.publish(evt);
    if (res.some((r) => r.ok)) {
      conv.kept = (conv.kept || []).filter((o) => o.evt.id !== evt.id);
      await this.save();
      return true;
    }
    return false;
  }
  async resendKept() {
    for (const conv of this.convs) {
      for (const o of [...(conv.kept || [])]) {
        if (Date.now() - o.at > 7 * 86400000) { conv.kept = conv.kept.filter((x) => x !== o); continue; }
        if (await this.publishKept(conv, o.evt)) console.info("kept event: sent again", o.evt.id.slice(0, 8));
      }
    }
  }

  // Ask the creator for a change (or do it at once when we are the creator).
  // r = { type: "device-add", kp, key, wt, wk } | { type: "device-remove", target }
  async request(conv, r) {
    const state = this.loadState(conv);
    if (this.isAdmin(conv)) {
      conv.requests = [...(conv.requests || []), { ...r, leaf: conv.myIndex, epoch: String(state.groupContext.epoch) }];
      await this._commit(conv);
      return;
    }
    conv.outbound = [...(conv.outbound || []), { ...r, at: Date.now() }];
    await this._publishRequest(conv, state, r);
  }

  requestSigned(state, type, epoch, leaf, r) {
    const gid = hex(state.groupContext.groupId);
    if (type === "device-add") return new Uint8Array([...te.encode(`oc/v1/device-add|${gid}|${epoch}|${leaf}|${r.wt}|${r.wk}|`), ...unb64(r.kp)]);
    if (type === "leave") return te.encode(`oc/v1/leave|${gid}|${epoch}|${leaf}`);
    return te.encode(`oc/v1/device-remove|${gid}|${epoch}|${leaf}|${r.target}`);
  }

  async _publishRequest(conv, state, r) {
    const epoch = String(state.groupContext.epoch), leaf = conv.myIndex;
    const sig = b64(await this.csOf(state).impl.signature.sign(state.signaturePrivateKey, this.requestSigned(state, r.type, epoch, leaf, r)));
    const content = await seal(await this.ctlSecret(state), "rekey", { type: r.type, leaf, epoch, kp: r.kp, wt: r.wt, wk: r.wk, target: r.target, sig });
    const evt = signEvent({ tags: [["h", this.ctlTag(conv)]], content });
    this.seen.add(evt.id);
    await this.pool.publish(evt);
  }

  // After an epoch change (member side): our requests not answered yet are sent again for the new epoch.
  async afterEpochChange(conv) {
    if (this.isAdmin(conv) || conv.removed) return;
    const state = this.loadState(conv);
    const keys = new Set(getGroupMembers(state).map((l) => hex(l.signaturePublicKey)));
    conv.outbound = (conv.outbound || []).filter((r) => Date.now() - r.at < 30 * 86400000 && (r.type === "device-add" ? !keys.has(r.key) : keys.has(r.target)));
    for (const r of conv.outbound) await this._publishRequest(conv, state, r);
    if (conv.rekeys?.length) await this.maintainKeys(conv);
  }

  // Signatures by the inviter's MLS leaf key (the key whose fingerprint is in the link): an
  // interceptor holding the link secret can read and re-seal rendezvous messages, not forge these.
  // impl: the suite of the conversation (or of the invitation) the key belongs to.
  async signLabeled(impl, signKey, label, data) {
    return b64(await impl.signature.sign(signKey, te.encode(`oc/v1/${label}|${data}`)));
  }
  async verifyLabeled(impl, pub, label, data, sig) {
    try { return await impl.signature.verify(pub, te.encode(`oc/v1/${label}|${data}`), unb64(sig)); } catch { return false; }
  }

  ctlTag(conv) {
    return hex(sha256sync(te.encode(`oc/v1/ctl|${conv.tag}`)).slice(0, 16));
  }

  async ctlSecret(state) {
    return mlsExporter(state.keySchedule.exporterSecret, "oc/v1/ctl", new Uint8Array(0), 32, this.csOf(state).impl);
  }

  rekeySigned(state, epoch, leaf, kpBytes) {
    return new Uint8Array([...te.encode(`oc/v1/rekey|${hex(state.groupContext.groupId)}|${epoch}|${leaf}|`), ...kpBytes]);
  }

  async _requestRekey(conv) {
    const state = this.loadState(conv);
    const own = getOwnLeafNode(state);
    const { impl } = this.csOf(state);
    const kp = await generateKeyPackageWithKey({ credential: own.credential, signatureKeyPair: getOwnSignatureKeyPair(state), cipherSuite: impl });
    const kpBytes = encode(mlsMessageEncoder, { keyPackage: kp.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 });
    const epoch = String(state.groupContext.epoch);
    const sig = await impl.signature.sign(state.signaturePrivateKey, this.rekeySigned(state, epoch, conv.myIndex, kpBytes));
    // Several requests may be in flight (creator offline, retries): any of them may be answered.
    conv.rekeys = [...(conv.rekeys || []), {
      requested: Date.now(), epoch,
      kp: encode(keyPackageEncoder, kp.publicPackage), priv: encode(privateKeyPackageEncoder, kp.privatePackage),
    }].slice(-3);
    const content = await seal(await this.ctlSecret(state), "rekey", { type: "rekey", leaf: conv.myIndex, epoch, kp: b64(kpBytes), sig: b64(sig) });
    const evt = signEvent({ tags: [["h", this.ctlTag(conv)]], content });
    this.seen.add(evt.id);
    await this.save();
    await this.pool.publish(evt);
  }

  // --- a member that fell behind ----------------------------------------------------------------
  // It missed a commit (lost on the way), so it cannot read the group any more, and its key renewal
  // requests (sealed with the control secret of its old epoch) cannot be read by the creator either. What
  // the creator can still read is a message from that old epoch (MLS keeps a few past epochs): the member
  // asks to be taken in again there, with a fresh KeyPackage and where to put the Welcome. The creator
  // replaces its leaf (Remove + Add, like a key renewal) and seals the Welcome for it alone.
  rejoinSigned(state, kpBytes, wt, wk) {
    return new Uint8Array([...te.encode(`oc/v1/rejoin|${hex(state.groupContext.groupId)}|${wt}|${wk}|`), ...kpBytes]);
  }
  // Called when messages from a later epoch wait unread: after a while (2 minutes), ask, at most every 10.
  checkBehind(conv) {
    if (this.isAdmin(conv) || conv.removed || conv.left || !conv.buffer?.length) return;
    conv.behindSince ||= Date.now();
    if (Date.now() - conv.behindSince < (this.behindMs ?? 120000)) return;
    if (conv.rejoin && Date.now() - conv.rejoin.requested < (this.rejoinEveryMs ?? 600000)) return;
    conv.rejoin = { requested: Date.now() }; // at once, so that a burst of messages asks once
    setTimeout(() => this.enqueue(() => this._requestRejoin(conv)).catch((e) => console.warn("rejoin", e)), 0);
  }
  async _requestRejoin(conv) {
    const state = this.loadState(conv);
    const own = getOwnLeafNode(state);
    const { impl } = this.csOf(state);
    const kp = await generateKeyPackageWithKey({ credential: own.credential, signatureKeyPair: getOwnSignatureKeyPair(state), cipherSuite: impl });
    const kpBytes = encode(mlsMessageEncoder, { keyPackage: kp.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 });
    const wt = hex(crypto.getRandomValues(new Uint8Array(16)));
    const wk = b64(crypto.getRandomValues(new Uint8Array(32)));
    const sig = await impl.signature.sign(state.signaturePrivateKey, this.rejoinSigned(state, kpBytes, wt, wk));
    conv.rejoin = { requested: Date.now(), wt, wk, kp: encode(keyPackageEncoder, kp.publicPackage), priv: encode(privateKeyPackageEncoder, kp.privatePackage) };
    console.info("rejoin: asking the creator to take us in again", conv.id);
    await this._sendControl(conv, { t: "rejoin", kp: b64(kpBytes), wt, wk, sig: b64(sig) });
    await this.resubscribe(); // the Welcome comes on wt
  }
  // Creator side: the request came from a past epoch; the member is identified by its signature key.
  async onRejoin(conv, sender, m) {
    if (Date.now() - m.ts > 2 * 3600000) return; // an old request (its time is inside the encryption)
    const state = this.loadState(conv);
    const kpBytes = unb64(m.kp);
    let kpMsg;
    try { kpMsg = decode(mlsMessageDecoder, kpBytes); } catch { return; }
    if (kpMsg?.wireformat !== wireformats.mls_key_package) return;
    const nl = kpMsg.keyPackage.leafNode;
    const key = hex(nl.signaturePublicKey);
    if (key.slice(0, 16) !== sender.key) return; // its own key only
    const idx = leafIndexOfKey(state, key);
    if (idx == null || idx === this.adminLeaf(conv)) return;
    const leaf = leafAt(state, idx);
    if (hex(leaf.credential.identity) !== hex(nl.credential.identity)) return; // same identity
    const { impl } = this.csOf(state);
    if (!(await impl.signature.verify(leaf.signaturePublicKey, this.rejoinSigned(state, kpBytes, m.wt, m.wk), unb64(m.sig)).catch(() => false))) return;
    const epoch = String(state.groupContext.epoch);
    const req = { type: "rekey", leaf: idx, epoch, kp: m.kp, key, wt: m.wt, wk: m.wk };
    conv.requests = [...(conv.requests || []).filter((r) => !(r.type === "rekey" && r.leaf === idx)), req].slice(-1000);
    console.info("rejoin: taking a member in again", idx);
    this.scheduleFlush(conv);
  }
  // Member side: the Welcome on our tag, signed by the creator of this group.
  async onRejoinWelcome(conv, evt) {
    const r = conv.rejoin;
    if (!r?.priv) return;
    let body;
    try { body = await unseal(unb64(r.wk), "rejoin-welcome", evt.content); } catch { return; }
    if (typeof body?.w !== "string" || typeof body.sig !== "string") return;
    const state = this.loadState(conv);
    const gid = hex(state.groupContext.groupId);
    // From the admin we knew, or from whom the role went to since (we may have missed the hand-over).
    const signer = await this.adminSigner(this.csOf(state).impl, gid, this.adminKeyHex(conv, state), body, hex(await sha256(unb64(body.w))));
    if (!signer) return;
    const msg = decode(mlsMessageDecoder, unb64(body.w));
    if (msg?.wireformat !== wireformats.mls_welcome) return;
    let next;
    try { next = await joinGroup({ context: this.csOf(state).ctx, welcome: msg.welcome, keyPackage: decode(keyPackageDecoder, r.kp), privateKeys: decode(privateKeyPackageDecoder, r.priv) }); } catch { return; }
    const a = adminLeafIn(next, body, signer.key);
    if (hex(next.groupContext.groupId) !== gid || a == null) return;
    this.followAdmin(conv, a, signer.certs);
    conv.rejoin = null;
    conv.rekeys = [];
    conv.keysRefreshed = Date.now();
    await this.applyState(conv, next, state);
    const buffered = this.takeBuffer(conv);
    for (const c of buffered) await this.onGroupMessage(conv, c); // the ones of the epoch we missed stay unreadable
    console.info("rejoin: back in the group", conv.id);
    await this.resubscribe();
  }

  // Control messages: a request (creator side) or the Welcome answering our key renewal (member side).
  async onControl(conv, evt) {
    const state = this.loadState(conv);
    let body;
    try { body = await unseal(await this.ctlSecret(state), this.isAdmin(conv) ? "rekey" : "rekey-welcome", evt.content); } catch { return; }
    if (this.isAdmin(conv)) return this.onRequest(conv, state, body);
    if (!conv.rekeys?.length || typeof body.w !== "string" || typeof body.sig !== "string") return;
    // From the group's admin only (see publishRequestWelcomes).
    const gid = hex(state.groupContext.groupId);
    const signer = await this.adminSigner(this.csOf(state).impl, gid, this.adminKeyHex(conv, state), body, hex(await sha256(unb64(body.w))));
    if (!signer) return;
    const msg = decode(mlsMessageDecoder, unb64(body.w));
    if (msg?.wireformat !== wireformats.mls_welcome) return;
    let next;
    for (const r of conv.rekeys) {
      try {
        next = await joinGroup({ context: this.csOf(state).ctx, welcome: msg.welcome, keyPackage: decode(keyPackageDecoder, r.kp), privateKeys: decode(privateKeyPackageDecoder, r.priv) });
        break;
      } catch {} // not for this pending KeyPackage
    }
    if (!next) return;
    // Same group, the same admin in its seat: otherwise refuse.
    const a = adminLeafIn(next, body, signer.key);
    if (hex(next.groupContext.groupId) !== gid || a == null) return;
    this.followAdmin(conv, a, signer.certs);
    conv.rekeys = [];
    conv.keysRefreshed = Date.now();
    await this.applyState(conv, next, state);
    const buffered = this.takeBuffer(conv);
    for (const c of buffered) await this.onGroupMessage(conv, c);
  }

  // Creator side: check a request now, commit it with the next batch.
  async onRequest(conv, state, body) {
    const epoch = String(state.groupContext.epoch);
    if (!body || typeof body !== "object" || body.epoch !== epoch) return; // stale or replayed
    if (!Number.isInteger(body.leaf) || body.leaf === this.adminLeaf(conv) || typeof body.sig !== "string") return;
    const leaf = leafAt(state, body.leaf);
    if (!leaf) return;
    const type = body.type || "rekey";
    const owner = hex(leaf.signaturePublicKey);
    const members = getGroupMembers(state);
    const req = { type, leaf: body.leaf, epoch };
    const { impl } = this.csOf(state);
    const verify = (data) => impl.signature.verify(leaf.signaturePublicKey, data, unb64(body.sig)).catch(() => false);
    if (type === "rekey" || type === "device-add") {
      if (typeof body.kp !== "string") return;
      const kpBytes = unb64(body.kp);
      if (type === "device-add" && (!/^[0-9a-f]{32}$/.test(body.wt) || typeof body.wk !== "string" || unb64(body.wk).length !== 32)) return;
      const data = type === "rekey" ? this.rekeySigned(state, epoch, body.leaf, kpBytes) : this.requestSigned(state, type, epoch, body.leaf, body);
      if (!(await verify(data))) return;
      const kpMsg = decode(mlsMessageDecoder, kpBytes);
      if (kpMsg?.wireformat !== wireformats.mls_key_package) return;
      const nl = kpMsg.keyPackage.leafNode;
      const key = hex(nl.signaturePublicKey);
      if (type === "rekey") {
        // The member keeps its identity: same signature key and same credential.
        if (key !== owner || hex(nl.credential.identity) !== hex(leaf.credential.identity)) return;
      } else {
        // A device of the requesting person, certified by its key, new to the group, at most 4 per person.
        const ref = ownerRef(state, leaf.signaturePublicKey);
        if (credentialOf(leaf).o || credentialOf(nl).o !== ref || members.some((l) => hex(l.signaturePublicKey) === key)) return;
        if (personOf(state, nl, members) !== owner) return;
        if (members.filter((l) => credentialOf(l).o === ref).length >= 4) return;
        req.wt = body.wt;
        req.wk = body.wk;
      }
      req.kp = body.kp;
      req.key = key;
    } else if (type === "device-remove") {
      if (typeof body.target !== "string" || !(await verify(this.requestSigned(state, type, epoch, body.leaf, body)))) return;
      const t = members.find((l) => hex(l.signaturePublicKey) === body.target);
      if (!t || body.target === owner || personOf(state, t, members) !== owner) return; // only one's own devices
      req.target = body.target;
    } else if (type === "leave") {
      // Leaving: the person goes, with all their devices (asked from any of them).
      if (!(await verify(this.requestSigned(state, type, epoch, body.leaf, body)))) return;
      req.person = personOf(state, leaf, members);
      req.key = undefined;
    } else return;
    // One request per subject; the newest wins.
    const subject = (r) => `${r.type}|${r.type === "rekey" ? r.leaf : r.type === "leave" ? r.person : r.key || r.target}`;
    conv.requests = [...(conv.requests || []).filter((r) => r.epoch === epoch && subject(r) !== subject(req)), req].slice(-1000);
    this.scheduleFlush(conv);
  }

  // --- linked devices ------------------------------------------------------------------------
  // The new device (say the PC) shows a QR code; the existing one (the phone) opens it. The QR carries
  // a one-time secret and the new device's ECDH key, so someone who only sees the QR (screen sharing,
  // over the shoulder) cannot read what goes through the channel. Then the existing device, for each
  // conversation:
  //  - makes a KeyPackage for the new device, certified by its own leaf key (same person, new device);
  //  - asks the creator to add it (or adds it itself when it is the creator);
  //  - sends the history and these keys in one archive, encrypted, through a file server.
  // The creator's app checks the certificate and adds the device with its next batch. The device
  // then has its own keys: both devices send and receive live. Conversations created or joined
  // later on either device are shared the same way.

  async linkTags(link) {
    const other = link.role === "new" ? "old" : "new";
    link.tagIn = await rendezvousTag(link.s, `link/to-${link.role}`);
    link.tagOut = await rendezvousTag(link.s, `link/to-${other}`);
    link.wtIn = await rendezvousTag(link.s, `link/welcome-${link.role}`);
    link.wtOut = await rendezvousTag(link.s, `link/welcome-${other}`);
  }
  async linkKeys(link, key) {
    const other = link.role === "new" ? "old" : "new";
    link.key = key;
    link.wkIn = b64(await hkdf(key, `link/wk-${link.role}`));
    link.wkOut = b64(await hkdf(key, `link/wk-${other}`));
    link.code = await linkCode(key);
    link.status = "active";
    // The existing device scanned the QR with its camera: it knows it talks to the right device. The new
    // device cannot know who answered first (someone who saw the QR could): it sends nothing until the
    // user has checked that both screens show the same code (found by the ProVerif model, link.pv.in).
    link.confirmed = link.role === "old";
  }

  // New device: the user saw the same code on both screens. Our own conversations now go to the other device.
  async confirmLink(linkId) {
    return this.enqueue(async () => {
      const link = this.links.find((l) => l.id === linkId && l.key);
      if (!link || link.confirmed) return;
      link.confirmed = true;
      if (!this.me && link.peerName) await this.setName(link.peerName); // a new device takes the same name
      // What the other device sent meanwhile, held until now.
      const held = link.held || [];
      link.held = [];
      for (const body of held) await this.onLinkBody(link, body);
      await this.save();
      await this.shareConvs(link, this.convs);
      await this.save();
    });
  }

  // New device: returns the fragment to show as a QR code.
  // sameDevice: the app asking the browser of the same phone (the offer goes there in an intent, never
  // shown): no code to compare, what comes back is taken at once.
  async startLink(label, { sameDevice = false } = {}) {
    return this.enqueue(async () => {
      const s = rand(16);
      const { pub, priv } = await ecdhKeys();
      const link = { id: hex(rand(6)), role: "new", created: Date.now(), status: "waiting", myLabel: str(label, 30) || this.t("default.device"), label: null, s, priv, shared: [], pending: [], welcomes: [], buffer: [], devices: {}, ...(sameDevice ? { sameDevice: true } : {}) };
      await this.linkTags(link);
      this.links.push(link);
      await this.save();
      await this.resubscribe();
      link.offer = encodeLinkOffer({ v: 1, s: b64u.enc(s), k: b64u.enc(pub), d: link.myLabel });
      return { fragment: link.offer, id: link.id };
    });
  }

  // Existing device, after the user confirmed: open the channel and share every conversation.
  // handoff: moving to the Echo app on this same phone (invitations still waiting move too).
  async acceptLink(offer, myLabel, { handoff = false, next = "" } = {}) {
    return this.enqueue(async () => {
      const existing = this.links.find((l) => b64u.enc(l.s) === offer.s);
      if (existing) return existing;
      const s = b64u.dec(offer.s);
      const eph = await ecdhKeys();
      const link = { id: hex(rand(6)), role: "old", created: Date.now(), myLabel: str(myLabel, 30) || this.t("default.device"), label: offer.d, s, shared: [], pending: [], welcomes: [], buffer: [], devices: {} };
      await this.linkTags(link);
      await this.linkKeys(link, await hkdf(new Uint8Array([...(await ecdhShared(eph.priv, b64u.dec(offer.k))), ...s]), "link/key"));
      this.links.push(link);
      await this.publishLink(link, { t: "hello", n: this.me.name, d: link.myLabel }, b64u.enc(eph.pub));
      await this.save();
      await this.resubscribe();
      if (!handoff) {
        // The code shows on this screen at once, to compare with the other device's; the conversations
        // follow (keys for each, the history uploaded: it can take a while), "link.sharing" meanwhile.
        link.sharing = true;
        this.enqueue(async () => {
          try { await this.shareConvs(link, this.convs); } finally { link.sharing = false; await this.save(); this.onChange(); }
        });
        return link;
      }
      const shares = await this.shareConvs(link, this.convs);
      if (handoff) {
        link.handoff = true;
        await this.handOverJoins(link);
        // The app has everything once it got these (each message is sent as soon as one relay has it, so
        // they may arrive in another order); next: where the person was going.
        await this.publishLink(link, { t: "handoff-done", next: str(next, 20), s: shares ? 1 : 0, j: link.movedJoins || 0 });
      }
      await this.save();
      return link;
    });
  }

  // Moving to the Android app on the same phone: invitations accepted here whose conversation is not
  // open yet (the inviter's Echo has not come by) go to the app with their keys. Moved, not copied:
  // one KeyPackage must be used by one device only. Kept here if no relay took the message.
  async handOverJoins(link) {
    const moving = this.joins.filter((j) => j.status === "waiting");
    if (!moving.length) return;
    const enc = (j) => ({ ...j, secret: b64(j.secret), kp: b64(j.kp), priv: b64(j.priv) });
    const res = await this.publishLink(link, { t: "joins", joins: moving.map(enc) });
    if (!res?.some((r) => r.ok)) throw new Error(this.t("error.handoffFailed"));
    this.joins = this.joins.filter((j) => !moving.includes(j));
    link.movedJoins = moving.length;
    await this.resubscribe();
  }

  // New device (the app): invitations moved from the browser of the same phone.
  async onLinkJoins(link, body) {
    if (link.role !== "new") return;
    const bytes = (v) => { try { return typeof v === "string" ? unb64(v) : null; } catch { return null; } };
    const hosts = (rs) => (Array.isArray(rs) ? rs.filter((u) => KNOWN_RELAYS.includes(u)) : []);
    for (const j of Array.isArray(body.joins) ? body.joins.slice(0, 50) : []) {
      if (typeof j?.id !== "string" || !/^[0-9a-f]{32}$/.test(j.welcomeTag) || !/^[0-9a-f]{32}$/.test(j.helloTag)) continue;
      const secret = bytes(j.secret), kp = bytes(j.kp), priv = bytes(j.priv);
      if (!secret || !kp || !priv || this.joins.some((x) => x.welcomeTag === j.welcomeTag)) continue;
      this.joins.push({
        ...j, secret, kp, priv, status: "waiting", movedFrom: link.label, net: j.net === "tor" || j.net === "clear" ? j.net : undefined,
        relays: hosts(j.relays).length ? hosts(j.relays) : this.relaysNow(),
        outbox: Array.isArray(j.outbox) ? j.outbox.filter((m) => m && typeof m.text === "string").slice(0, 100) : [],
      });
    }
    await this.save();
    await this.resubscribe();
  }

  async publishLink(link, body, e) {
    const evt = signEvent({ tags: [["h", link.tagOut]], content: JSON.stringify({ e, b: await seal(link.key, "link", body) }) });
    this.seen.add(evt.id);
    // Done once one relay has it (the others keep going): waiting for a slow or blocking relay made the
    // move to the app take longer than the few seconds Android allows a page to open the app after a tap.
    return this.pool.publishAny(evt);
  }

  async shareConvs(link, convs) {
    if (!link.confirmed) return;
    const entries = [];
    for (const conv of convs) {
      if (conv.removed || link.shared.includes(conv.id)) continue;
      const state = this.loadState(conv);
      const mine = getOwnLeafNode(state);
      if (credentialOf(mine).o) continue; // we are a linked device here ourselves: only the original device certifies
      const gid = hex(state.groupContext.groupId);
      const { impl } = this.csOf(state); // the device gets a key of the conversation's suite, certified with it
      const sig = await impl.signature.keygen();
      const cert = await impl.signature.sign(state.signaturePrivateKey, deviceCertData(gid, hex(sig.publicKey)));
      const credential = this.credential({ dv: link.label, o: ownerRef(state, mine.signaturePublicKey), c: b64(cert) });
      const kp = await generateKeyPackageWithKey({ credential, signatureKeyPair: sig, cipherSuite: impl });
      const kpMsg = encode(mlsMessageEncoder, { keyPackage: kp.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 });
      entries.push({
        groupId: gid, creator: this.adminKeyHex(conv, state), kind: conv.kind, name: conv.name, nameV: conv.nameV || undefined, tag: conv.tag, pic: conv.pic || undefined,
        peerName: conv.peerName, label: conv.label, contact: conv.contact, relays: conv.relays, net: this.netOf(conv), role: conv.role, verified: conv.verified, code: conv.code,
        certs: conv.adminCerts?.length ? conv.adminCerts : undefined,
        messages: conv.messages.map(({ evt, ...m }) => m),
        posts: conv.posts?.length ? conv.posts.map(({ src, reports, reported, status, ...p }) => p) : undefined,
        kp: b64(encode(keyPackageEncoder, kp.publicPackage)), priv: b64(encode(privateKeyPackageEncoder, kp.privatePackage)),
      });
      link.shared.push(conv.id);
      link.devices[conv.id] = hex(sig.publicKey);
      await this.request(conv, { type: "device-add", kp: b64(kpMsg), key: hex(sig.publicKey), wt: link.wtOut, wk: link.wkOut });
    }
    if (!entries.length) return;
    // History and keys in one archive: encrypted with a fresh key that only travels in the channel.
    const meta = await encryptAndUpload(te.encode(JSON.stringify({ v: 1, convs: entries })), { name: "archive", mime: "application/octet-stream" });
    await this.publishLink(link, { t: "share", a: meta, n: entries.length });
    return true;
  }

  async onLinkEvent(link, h, evt) {
    if (h === link.wtIn) {
      link.welcomes = [...(link.welcomes || []), evt.content].slice(-100);
      return this.tryLinkWelcomes(link);
    }
    let env;
    try { env = JSON.parse(evt.content); } catch { return; }
    if (typeof env?.b !== "string") return;
    if (!link.key) {
      // New device: the first message carries the existing device's ECDH key.
      if (link.role !== "new" || typeof env.e !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(env.e)) {
        link.buffer = [...(link.buffer || []), evt.content].slice(-50); // arrived before the hello
        return;
      }
      const key = await hkdf(new Uint8Array([...(await ecdhShared(link.priv, b64u.dec(env.e))), ...link.s]), "link/key");
      let body;
      try { body = await unseal(key, "link", env.b); } catch { return; }
      if (body?.t !== "hello") return;
      await this.linkKeys(link, key);
      link.priv = null;
      link.label = nameStr(body.d, 30) || this.t("default.otherDevice");
      link.peerName = nameStr(body.n, 40) || "?";
      if (!this.me && link.sameDevice) await this.setName(link.peerName); // a new device takes the same name (else once confirmed)
      const buffered = link.buffer || [];
      link.buffer = [];
      for (const content of buffered) await this.onLinkEvent(link, link.tagIn, { content });
      await this.resubscribe();
      return this.tryLinkWelcomes(link);
    }
    let body;
    try { body = await unseal(link.key, "link", env.b); } catch { return; }
    // New device: what comes from the other side is opened only once the person has seen the same code on
    // both screens (someone who saw the QR code may have answered first, and would plant conversations or
    // contacts). Not for the move from this phone's browser to the app: no QR code, nothing to compare.
    if (link.role === "new" && !link.confirmed && !link.sameDevice && ["share", "book", "joins", "handoff-done"].includes(body?.t)) {
      link.held = [...(link.held || []), body].slice(-200);
      await this.save();
      return;
    }
    await this.onLinkBody(link, body);
  }
  async onLinkBody(link, body) {
    if (body?.t === "share") { await this.onLinkShare(link, body); link.gotShares = (link.gotShares || 0) + 1; }
    if (body?.t === "book") await this.onLinkBook(link, body);
    if (body?.t === "unlinked") await this.onBook?.(null, link); // the other device unlinked this one: its contacts go
    if (body?.t === "joins") { await this.onLinkJoins(link, body); link.gotJoins = (link.gotJoins || 0) + (Array.isArray(body.joins) ? body.joins.length : 0); }
    if (body?.t === "handoff-done" && link.role === "new") {
      link.handoffNext = str(body.next, 20);
      link.handoffWant = { s: Number(body.s) || 0, j: Number(body.j) || 0 };
    }
    // Moving from the browser: done once everything announced has arrived, in whatever order.
    const want = link.handoffWant;
    if (want && !link.handoffDone && (link.gotShares || 0) >= want.s && (link.gotJoins || 0) >= want.j) link.handoffDone = true;
    if (body?.t === "share" || body?.t === "joins" || body?.t === "handoff-done") await this.save();
  }

  // The phone's address book, for the devices linked to it (a computer's browser cannot read contacts):
  // uploaded encrypted with a fresh key that only travels in the link's channel, like the history. Sent
  // again to a device only when it changed (link.bookSig). list: [{ name, tels, emails }].
  async sendBook(list) {
    return this.enqueue(async () => {
      const links = this.links.filter((l) => l.key && l.confirmed && !l.handoff);
      if (!links.length || !Array.isArray(list)) return;
      const bytes = te.encode(JSON.stringify({ v: 1, book: list }));
      const sig = hex(await sha256(bytes)).slice(0, 16);
      const due = links.filter((l) => l.bookSig !== sig);
      if (!due.length) return;
      const meta = await encryptAndUpload(bytes, { name: "contacts", mime: "application/octet-stream" });
      for (const l of due) {
        const res = await this.publishLink(l, { t: "book", a: meta, n: list.length });
        if (res?.some((r) => r.ok)) l.bookSig = sig;
      }
      await this.save();
    });
  }
  async onLinkBook(link, body) {
    const meta = cleanFile({ ...body.a, name: "contacts", mime: "application/octet-stream" });
    if (!meta) return;
    let data;
    try { data = JSON.parse(td.decode(await downloadAndDecrypt(meta))); } catch (e) { console.warn("contacts from", link.label, e); return; }
    if (Array.isArray(data?.book)) await this.onBook?.(data.book, link);
  }

  async onLinkShare(link, body) {
    const meta = cleanFile({ ...body.a, name: "archive", mime: "application/octet-stream" });
    if (!meta) return;
    let archive;
    try { archive = JSON.parse(td.decode(await downloadAndDecrypt(meta))); } catch (e) { this.onNotice(this.t("notice.historyFailed", { device: link.label, error: errMsg(e) })); return; }
    const hosts = (rs) => (Array.isArray(rs) ? rs.filter((u) => KNOWN_RELAYS.includes(u)) : []);
    for (const e of Array.isArray(archive?.convs) ? archive.convs.slice(0, 500) : []) {
      if (!/^[0-9a-f]{32}$/.test(e?.groupId) || !/^([0-9a-f]{64}|[0-9a-f]{3904})$/.test(e.creator) || !/^[0-9a-f]{32}$/.test(e.tag) || !["direct", "group"].includes(e.kind)) continue;
      if (typeof e.kp !== "string" || typeof e.priv !== "string" || link.pending.some((x) => x.groupId === e.groupId)) continue;
      if (this.convs.some((c) => c.tag === e.tag)) continue; // already here
      const messages = (Array.isArray(e.messages) ? e.messages : []).filter((m) => m && typeof m === "object" && typeof m.id === "string" && Number.isFinite(m.ts))
        .map((m) => ({ ...cleanArchived(m), kind: ["system", "group-invite", "dm-invite"].includes(m.kind) ? "system" : undefined, ...cleanSysKey(m) }))
        .map((m) => (m.kind === "system" && typeof m.text !== "string" && !m.key ? { ...m, key: "system.groupInviteArchived", params: {}, text: this.t("system.groupInviteArchived") } : m));
      link.pending.push({
        groupId: e.groupId, creator: e.creator, kind: e.kind, name: nameStr(e.name, 60), nameV: Number.isFinite(e.nameV) && e.nameV > 0 ? e.nameV : undefined, tag: e.tag, pic: e.kind === "group" ? cleanGroupPic(e.pic) : null, peerName: nameStr(e.peerName, 40), label: nameStr(e.label, 60),
        contact: null, relays: hosts(e.relays).length ? hosts(e.relays) : this.relaysNow(), net: e.net === "tor" || e.net === "clear" ? e.net : undefined, role: e.role === "creator" ? "member" : str(e.role, 10),
        verified: e.verified === true, code: str(e.code, 40), messages, posts: e.kind === "group" ? cleanArchivedPosts(e.posts) : [], kp: e.kp, priv: e.priv, at: Date.now(), certs: cleanCerts(e.certs),
      });
    }
    await this.tryLinkWelcomes(link);
  }

  // Welcomes may arrive before the channel key or the archive: keep them and retry.
  async tryLinkWelcomes(link) {
    if (!link.key || !link.pending?.length) return;
    const rest = [];
    for (const content of link.welcomes || []) if (!(await this.onLinkWelcome(link, content))) rest.push(content);
    link.welcomes = rest;
  }

  async onLinkWelcome(link, content) {
    let body;
    try { body = await unseal(unb64(link.wkIn), "device-welcome", content); } catch { return true; }
    let msg;
    try { msg = decode(mlsMessageDecoder, unb64(body.w)); } catch { return true; }
    if (msg?.wireformat !== wireformats.mls_welcome || typeof body.sig !== "string") return true;
    const wHash = hex(await sha256(unb64(body.w)));
    for (const p of link.pending) {
      let state, signer;
      try {
        const keyPackage = decode(keyPackageDecoder, unb64(p.kp));
        // Signed by the admin our device named (see publishRequestWelcomes), or by whom it handed the role to since.
        signer = await this.adminSigner(this.csOf(keyPackage).impl, p.groupId, p.creator, body, wHash);
        if (!signer) continue;
        state = await joinGroup({ context: this.csOf(keyPackage).ctx, welcome: msg.welcome, keyPackage, privateKeys: decode(privateKeyPackageDecoder, unb64(p.priv)) });
      } catch { continue; }
      link.pending = link.pending.filter((x) => x !== p);
      // The conversation announced by our own device, its admin in its seat.
      const a = adminLeafIn(state, body, signer.key);
      if (hex(state.groupContext.groupId) !== p.groupId || a == null) return true;
      const conv = await this.newConv(state, { kind: p.kind, name: p.name, tag: p.tag, peerName: p.peerName, relays: p.relays, net: this.netOf(p), role: p.role, label: p.label, admin: a, adminCerts: [...(p.certs || []), ...signer.certs] });
      conv.viaLink = link.id;
      if (p.pic && !conv.pic) conv.pic = p.pic;
      if (p.nameV && !conv.nameV) conv.nameV = p.nameV;
      if (p.posts?.length) conv.posts = p.posts;
      conv.messages = [...p.messages, this.sysMsg("system.historyRestored", { device: link.label })];
      if (p.verified && p.code === conv.code) conv.verified = true;
      await this.resubscribe();
      return true;
    }
    return false; // for a KeyPackage of an archive not received yet
  }

  // Remove a linked device from every conversation we shared with it, and close the channel.
  async unlink(linkId) {
    return this.enqueue(async () => {
      const link = this.links.find((l) => l.id === linkId);
      if (!link) return;
      for (const [convId, key] of Object.entries(link.devices || {})) {
        const conv = this.convs.find((c) => c.id === convId);
        if (!conv || conv.removed) continue;
        conv.outbound = (conv.outbound || []).filter((r) => r.key !== key);
        conv.requests = (conv.requests || []).filter((r) => r.key !== key);
        if (leafIndexOfKey(this.loadState(conv), key) == null) continue; // not added yet: request cancelled
        await this.request(conv, { type: "device-remove", target: key });
      }
      if (link.key) await this.publishLink(link, { t: "unlinked" }).catch(() => {}); // the other device drops what came from here
      this.links = this.links.filter((l) => l !== link);
      await this.save();
      await this.resubscribe();
    });
  }

  // Woken in the background (the Android app, page closed): wait until every relay that answers has sent what
  // it stored for us (or timeoutMs), then until everything received is processed.
  async caughtUp(timeoutMs = 15000) {
    const t0 = Date.now();
    const open = () => this.pool.relays.filter((r) => r.state === "open").map((r) => r.url);
    while (Date.now() - t0 < timeoutMs) {
      const o = open();
      if (Date.now() - t0 > 2000 && o.length && o.every((u) => (this.subIds || []).every((id) => this.eose?.get(u)?.has(id)))) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 1500)); // events that came with the last EOSE
    while (this.backlog?.length && Date.now() - t0 < timeoutMs + 5000) await new Promise((r) => setTimeout(r, 100));
    await this.queue;
  }

  enqueue(fn) {
    // Resolves with fn's result; on error the user gets a notice and callers get undefined.
    this.queue = this.queue.then(fn).catch((e) => {
      console.error(e);
      try { this.onNotice(errMsg(e)); } catch (e2) { console.error(e2); } // never leave the queue rejected
    });
    return this.queue;
  }

  async save() {
    await this.store.set("invites", this.invites);
    await this.store.set("joins", this.joins);
    await this.store.set("convs", this.convs);
    await this.store.set("links", this.links);
    await this.store.set("seen", [...this.seen].slice(-5000));
    this.onChange();
  }

  async setName(name, avatar) {
    this.me = { ...(this.me || { created: Date.now() }), name, avatar: cleanAvatar(avatar) || this.me?.avatar || null };
    await this.store.set("me", this.me);
    this.onChange();
  }
  async setPrefs(p) {
    this.prefs = { ...this.prefs, ...p };
    await this.store.set("prefs", this.prefs);
    this.onChange();
  }
  // Name and avatar go into the credential of each new conversation (existing ones keep theirs).
  async setProfile({ name, avatar, photo }) {
    const a = cleanAvatar(avatar), d = photo === undefined ? this.me.photo || null : cleanPic(photo);
    const changed = a !== (this.me.avatar || null) || d !== (this.me.photo || null);
    this.me = { ...this.me, name: str(name, 40) || this.me.name, avatar: a, photo: d, ...(changed ? { profV: Date.now() } : {}) };
    await this.store.set("me", this.me);
    if (changed) {
      for (const c of this.convs) { this.applyProfiles(c); this.enqueue(() => this.sendProfile(c)); }
      this.enqueue(() => this.save());
    }
    this.onChange();
  }

  credential(extra = {}) {
    const a = cleanAvatar(this.me.avatar);
    const b = this.me.bot ? cleanBotInfo(this.me.bot) : null;
    return { credentialType: defaultCredentialTypes.basic, identity: te.encode(JSON.stringify({ n: this.me.name, d: hex(rand(8)), ...(a ? { a } : {}), ...(b ? { b } : {}), ...extra })) };
  }

  // --- bots -------------------------------------------------------------------------------------
  // A bot is an ordinary member whose credential says so (description, operator, commands): every
  // member sees it. Its link is reusable: each person who opens it gets their own 1:1 conversation,
  // all created with the same signature key (the one whose fingerprint is in the link).
  async setBot(info) {
    this.me = { ...this.me, bot: cleanBotInfo(info) };
    await this.store.set("me", this.me);
  }
  async botLink() {
    return this.enqueue(async () => {
      let rec = this.invites.find((i) => i.reusable);
      if (!rec) {
        // New bot links are post-quantum. A link made before keeps its Ed25519 key and fingerprint.
        const suite = PQ_CIPHERSUITE;
        const secret = rand(16);
        const sig = await this.cs(suite).impl.signature.keygen();
        const f = b64u.enc((await sha256(sig.publicKey)).slice(0, 16));
        rec = {
          id: hex(rand(6)), label: this.me.name, created: Date.now(), status: "pending", reusable: true, kind: "direct", suite, net: this.net,
          secret, sig, usedKpHashes: [], invite: { v: inviteVersion(suite), n: this.me.name, s: b64u.enc(secret), f, r: this.relaysNow().map(hostOf), bot: true },
          joinTag: await rendezvousTag(secret, "join"), welcomeTag: await rendezvousTag(secret, "welcome"), helloTag: await rendezvousTag(secret, "hello"),
          outbox: [],
        };
        this.invites.push(rec);
      }
      // The presentation (description, commands), signed: shown before starting. Events expire after
      // 30 days on the relays, so it is published again at every start.
      const h = JSON.stringify({ n: this.me.name, a: cleanAvatar(this.me.avatar) || undefined, b: cleanBotInfo(this.me.bot) || undefined, m: null, g: null });
      const sig = await this.signLabeled(this.cs(rec.suite).impl, rec.sig.signKey, "hello", `${rec.helloTag}|${h}`);
      await this.pool.publish(signEvent({ tags: [["h", rec.helloTag]], content: await seal(rec.secret, "hello", { h, spk: b64(rec.sig.publicKey), sig }) }));
      await this.save();
      await this.resubscribe();
      return encodeInvite(rec.invite);
    });
  }
  // A bot's stable signature key for a suite: the key of its link for the link's suite; for the other
  // suite (a group created with it), one more key, made once and kept. Its operator lists both
  // fingerprints (botFingerprints) in echo-bots.json.
  async botKey(suite) {
    const rec = this.invites.find((i) => i.reusable);
    if (!rec) return null;
    if ((rec.suite || CIPHERSUITE) === suite) return rec.sig;
    rec.sigs ||= {};
    if (!rec.sigs[suite]) {
      rec.sigs[suite] = await this.cs(suite).impl.signature.keygen();
      await this.save();
    }
    return rec.sigs[suite];
  }
  async botFingerprints() {
    const out = [];
    for (const suite of [PQ_CIPHERSUITE, CIPHERSUITE]) {
      const k = await this.botKey(suite);
      if (k) out.push({ suite, fingerprint: b64u.enc((await sha256(k.publicKey)).slice(0, 16)) });
    }
    return out;
  }

  // A message with buttons ("card"), an edit of one of our messages, a button press.
  async sendCard(convId, { text, buttons, re } = {}) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const b = cleanButtons(buttons);
      if (!b.length) return this._sendPayload(conv, { text, re }, { re });
      const local = { id: newId(), from: "me", ts: Date.now(), text, buttons: b, re };
      conv.messages.push(local);
      await this._sendPayload(conv, { t: "card", text, buttons: b, re }, {}, local);
      return local.id;
    });
  }
  // Our own message, written on this device or another of ours (the others accept it from any device
  // of the same person). Polls and locations are not edited; a text never becomes empty.
  async editMessage(convId, msgId, { text, buttons } = {}) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId && x.from === "me");
      if (!m || m.deleted || m.poll || m.loc || m.pay || !this.refOf(conv, m)) return;
      if (text != null && !text.trim() && !m.file) return;
      if (text != null && text === m.text && !buttons) return;
      m.text = text ?? m.text;
      m.buttons = buttons ? cleanButtons(buttons) : m.buttons;
      m.edited = true;
      await this.save();
      await this._sendControl(conv, { t: "edit", to: this.refOf(conv, m), text: m.text, buttons: m.buttons || [] });
    });
  }
  // Delete a message. For everyone (our own messages only): it becomes "Message deleted" on every
  // device, ours included, and its file goes from their caches. For me: gone from this device only.
  async deleteMessage(convId, msgId, { everyone = false } = {}) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId);
      if (!m) return;
      const to = everyone && m.from === "me" && !m.deleted ? this.refOf(conv, m) : null;
      if (everyone && !to) return;
      const gone = { ...m };
      if (m.file?.x) this.store.del?.(`file-${m.file.x}`);
      this.store.del?.(`pending-${m.id}`);
      if (to) tombstone(m); else conv.messages = conv.messages.filter((x) => x !== m);
      this.onErase?.([gone]);
      await this.save();
      this.onChange();
      if (to) await this._sendControl(conv, { t: "del", to });
    });
  }
  // Is `sender` the author of the message `ref` names: that device, or another device of the same person?
  isAuthor(conv, sender, ref) {
    if (!sender?.key || !ref?.k) return false;
    if (ref.k === sender.key) return true;
    const owner = Object.values(conv.memberByIndex || {}).find((x) => x?.key === ref.k);
    return !!(owner?.person && owner.person === sender.person);
  }
  // --- members and blocking --------------------------------------------------------------------
  // The creator removes someone (with all their linked devices), or a bot, from a group.
  async removeMember(convId, person) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv || !this.isAdmin(conv) || person === conv.myPerson) return;
      const state = this.loadState(conv);
      const proposals = memberList(state).filter((m) => m.index !== this.adminLeaf(conv) && m.person.slice(0, 16) === person)
        .map((m) => ({ proposalType: defaultProposalTypes.remove, remove: { removed: m.index } }));
      if (!proposals.length) return;
      await this._commit(conv, proposals);
      await this.save();
    });
  }
  // Leave a group (members; the creator cannot leave yet: the role cannot be handed over). The
  // creator's app removes all our devices with its next batch; until then we show nothing new.
  async leaveGroup(convId) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv || conv.kind !== "group" || this.isAdmin(conv) || conv.removed || conv.left) return;
      conv.left = true;
      conv.messages.push({ id: newId(), kind: "system", ts: Date.now(), key: "group.youLeft" });
      await this.save();
      await this.request(conv, { type: "leave", target: hex(getOwnLeafNode(this.loadState(conv)).signaturePublicKey) });
      this.onChange();
    });
  }
  // Archived: out of the list of conversations (under "Archived"), back in it with a new message.
  // Notifications muted for a conversation (on this device only): until a time, or always (until: null).
  // Neither messages nor calls notify or ring; they still arrive.
  async setMuted(convId, until) {
    const conv = this.convs.find((c) => c.id === convId);
    if (!conv) return;
    if (until === undefined) delete conv.muted; else conv.muted = { until };
    await this.save();
  }
  isMuted(conv) {
    return !!conv?.muted && (conv.muted.until == null || conv.muted.until > Date.now());
  }
  async setArchived(convId, on) {
    const conv = this.convs.find((c) => c.id === convId);
    if (!conv || !!conv.archived === !!on) return;
    if (on) conv.archived = true; else delete conv.archived;
    await this.save();
  }
  // Deleted from this device: its messages and keys. A group is left first (its members are told); the
  // other person of a 1:1 keeps their messages, and what they write next no longer reaches this device.
  async deleteConv(convId) {
    const conv = this.convs.find((c) => c.id === convId);
    if (!conv) return;
    if (conv.kind === "group" && !this.isAdmin(conv) && !conv.removed && !conv.left) await this.leaveGroup(convId);
    await this.enqueue(async () => {
      this.convs = this.convs.filter((c) => c.id !== convId);
      this.invites = this.invites.filter((i) => i.convId !== convId);
      this.joins = this.joins.filter((j) => j.convId !== convId);
      await this.save();
      await this.resubscribe();
    });
  }
  async setBlocked(convId, blocked) {
    const conv = this.convs.find((c) => c.id === convId);
    if (!conv) return;
    conv.blocked = !!blocked;
    await this.save();
  }

  // --- polls ------------------------------------------------------------------------------------
  // Votes travel to every member like the poll itself: each app counts them. Nobody else (relays,
  // servers) sees them, but the members' apps do: a poll cannot be anonymous among its members.
  async sendPoll(convId, { q, opts, multi = false }) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const clean = cleanPayload({ id: "0", t: "poll", q, opts, multi }, Date.now());
      if (!conv || !clean) throw new Error(this.t("error.pollInvalid"));
      const local = { id: newId(), from: "me", ts: Date.now(), poll: { q: clean.q, opts: clean.opts, multi: clean.multi, votes: {}, closed: false } };
      conv.messages.push(local);
      await this._sendPayload(conv, { t: "poll", q: clean.q, opts: clean.opts, multi: clean.multi }, {}, local);
      return local.id;
    });
  }
  async vote(convId, msgId, choices) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId);
      const to = this.refOf(conv, m);
      if (!m?.poll || m.poll.closed || !to) return;
      setVotes(m.poll, conv.myPerson, choices);
      await this.save();
      await this._sendControl(conv, { t: "vote", to, c: m.poll.votes[conv.myPerson] || [] });
    });
  }
  async closePoll(convId, msgId) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId && x.from === "me" && !x.uid);
      if (!m?.poll || m.poll.closed) return;
      m.poll.closed = true;
      await this.save();
      await this._sendControl(conv, { t: "poll-close", to: this.refOf(conv, m) });
    });
  }

  // --- forwarding ---------------------------------------------------------------------------
  // A copy, sent as a new message of ours and marked "forwarded"; the original's author is not named
  // (they did not choose to be quoted elsewhere). What can be forwarded: a text, a file (with its caption),
  // a position (once, never live). Not polls, payment requests (the requester would change), invitations,
  // nor messages of a strict conversation (they are meant to disappear). A file is fetched, then encrypted
  // again under a new key and uploaded again: the copy does not depend on the original (deleting that one
  // does not break it), and the file servers cannot link the two conversations.
  forwardable(m) {
    if (!m || m.deleted || m.kind || m.eph || m.poll || m.pay || m.buttons?.length && !m.text) return false;
    if (m.from === "me" && ["uploading", "failed", "sending", "queued"].includes(m.status)) return false;
    return !!(m.file?.x || m.loc || (typeof m.text === "string" && m.text.trim()));
  }
  async forward(toConvId, fromConvId, msgId) {
    const from = this.convs.find((c) => c.id === fromConvId);
    const m = from?.messages.find((x) => x.id === msgId);
    const conv = this.convs.find((c) => c.id === toConvId);
    if (!conv || from?.strict?.active || !this.forwardable(m)) return false;
    if (m.file?.x) {
      const bytes = await this.loadFile(m.file);
      const { name, mime, w, h, dur, voice, thumb } = m.file;
      await this.sendFile(conv.id, { bytes, name, mime, w, h, dur, voice, thumb }, m.text || "", { fw: true });
    } else if (m.loc) await this.sendLocation(conv.id, { lat: m.loc.lat, lon: m.loc.lon, acc: m.loc.acc, fw: true });
    else await this.send(conv.id, m.text, { fw: true });
    return true;
  }

  // --- payment requests (euros) --------------------------------------------------------------
  async sendPay(convId, { amt, iban, name, why = "" }) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const pay = cleanPay({ amt, cur: "EUR", iban, name, why });
      if (!conv || !pay) throw new Error(this.t("error.payInvalid"));
      const local = { id: newId(), from: "me", ts: Date.now(), pay: { ...pay, paid: {} } };
      conv.messages.push(local);
      await this._sendPayload(conv, { t: "pay", ...pay }, {}, local);
      return local.id;
    });
  }
  // The IBAN of this person's latest payment request, in any conversation (null if none).
  lastPayIban(person) {
    let best = null;
    for (const c of this.convs) for (const x of c.messages) if (x.pay?.pp === person && x.from !== "me" && (!best || x.ts > best.ts)) best = x;
    return best?.pay.iban || null;
  }
  async markPaid(convId, msgId, on) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId);
      const to = this.refOf(conv, m);
      if (!m?.pay || m.pay.st || m.from === "me" || !to) return;
      const paid = { ...(m.pay.paid || {}) };
      if (on) paid[conv.myPerson] = Date.now(); else delete paid[conv.myPerson];
      m.pay.paid = paid;
      await this.save();
      await this._sendControl(conv, { t: "paid", to, on: !!on });
    });
  }
  async closePay(convId, msgId, st) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId && x.from === "me" && !x.uid);
      if (!m?.pay || m.pay.st || !["done", "cancel"].includes(st)) return;
      m.pay.st = st;
      await this.save();
      await this._sendControl(conv, { t: "pay-close", to: this.refOf(conv, m), st });
    });
  }

  // --- location -----------------------------------------------------------------------------
  // A position, once or live until a time (the sending app updates it while it is open).
  async sendLocation(convId, { lat, lon, acc, until, fw }) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const pos = cleanPos({ lat, lon, acc });
      if (!conv || !pos) throw new Error(this.t("error.locationInvalid"));
      const local = { id: newId(), from: "me", ts: Date.now(), loc: { ...pos, until }, ...(fw ? { fw: true } : {}) };
      conv.messages.push(local);
      await this._sendPayload(conv, { t: "loc", ...pos, until, ...(fw ? { fw: true } : {}) }, {}, local);
      return local.id;
    });
  }
  async updateLocation(convId, msgId, { lat, lon, acc, stop = false }) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId && x.from === "me" && !x.uid);
      if (!m?.loc) return;
      const pos = stop ? null : cleanPos({ lat, lon, acc });
      if (stop) m.loc.until = Math.min(m.loc.until || Date.now(), Date.now());
      else if (pos) Object.assign(m.loc, pos, { updated: Date.now() });
      else return;
      await this.save();
      await this._sendControl(conv, { t: "loc-update", to: this.refOf(conv, m), ...(pos || {}), stop });
    });
  }

  // --- messages sent later --------------------------------------------------------------------
  // Kept on this device and sent by this app at the chosen time (or as soon as it is open again):
  // there is no server to hold them.
  async scheduleMessage(convId, text, at) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv || !text || !(at > Date.now())) return;
      conv.scheduled = [...(conv.scheduled || []), { id: newId(), text, at }].sort((a, b) => a.at - b.at);
      await this.save();
    });
  }
  async cancelScheduled(convId, id) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv?.scheduled) return;
      conv.scheduled = conv.scheduled.filter((x) => x.id !== id);
      await this.save();
    });
  }
  async sendScheduledNow(convId, id) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const item = conv?.scheduled?.find((x) => x.id === id);
      if (!item) return;
      conv.scheduled = conv.scheduled.filter((x) => x !== item);
      await this._sendText(conv, item.text);
    });
  }
  async flushScheduled() {
    for (const conv of this.convs) {
      if (conv.removed || !conv.scheduled?.length) continue;
      const due = conv.scheduled.filter((x) => x.at <= Date.now());
      if (!due.length) continue;
      conv.scheduled = conv.scheduled.filter((x) => !due.includes(x));
      await this.save();
      for (const item of due) await this._sendText(conv, item.text);
    }
  }

  async press(convId, msgId, data) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId);
      const to = this.refOf(conv, m);
      if (!to || !m.buttons?.some((b) => b[1] === data)) return;
      m.pressed = data;
      await this.save();
      await this._sendControl(conv, { t: "press", to, b: data });
    });
  }

  // --- subscriptions ----------------------------------------------------------------
  async resubscribe() {
    const filters = [];
    // Conversations, invitations and joins of the other network (Tor or not): neither watched nor used.
    const off = new Set();
    for (const i of this.invites.filter((i) => !this.onNet(i))) [i.joinTag, i.welcomeTag, i.helloTag].forEach((x) => x && off.add(x));
    for (const j of this.joins.filter((j) => !this.onNet(j))) [j.welcomeTag, j.helloTag].forEach((x) => x && off.add(x));
    for (const c of this.convs.filter((c) => !this.onNet(c))) [c.tag, this.ctlTag(c), c.rejoin?.wt].forEach((x) => x && off.add(x));
    this.offTags = off;
    const invites = this.invites.filter((i) => this.onNet(i)), joins = this.joins.filter((j) => this.onNet(j));
    // Used invites stay watched for a week, to detect and refuse a second use of the link.
    const week = 7 * 86400 * 1000;
    for (const i of invites.filter((i) => i.status === "pending" || Date.now() - i.created < week))
      filters.push({ kinds: [KIND], "#h": [i.joinTag], since: Math.floor(i.created / 1000) - 600 });
    for (const j of joins.filter((j) => j.status === "waiting"))
      filters.push({ kinds: [KIND], "#h": [j.welcomeTag, j.helloTag].filter(Boolean), since: Math.floor(j.created / 1000) - 30 * 86400 });
    for (const j of joins.filter((j) => j.zw && j.status === "joined" && Date.now() - j.created < week))
      filters.push({ kinds: [KIND], "#h": [j.welcomeTag], since: Math.floor(j.created / 1000) - 600 });
    for (const c of this.convs.filter((c) => this.onNet(c)))
      filters.push({ kinds: [KIND, EPH_KIND], "#h": [c.tag, this.ctlTag(c), c.rejoin?.wt].filter(Boolean), since: Math.floor(c.created / 1000) - 3 * 86400 });
    for (const l of this.links)
      filters.push({ kinds: [KIND], "#h": [l.tagIn, l.wtIn], since: Math.floor(l.created / 1000) - 600 });
    for (const tag of this.peeks.keys())
      filters.push({ kinds: [KIND], "#h": [tag], since: Math.floor(Date.now() / 1000) - 30 * 86400 });
    this.subscribedTags = new Set(filters.flatMap((f) => f["#h"]));
    // By 20 filters at most per subscription: some relays refuse more (relay.snort.social: "too many
    // filters (max 20)"), which left a device with many conversations without that relay at all.
    this.eose = new Map(); // relay → the subscriptions for which it sent everything it stored
    const ids = [];
    for (let i = 0; i < filters.length; i += SUB_FILTERS) {
      const id = i ? `oc${i / SUB_FILTERS}` : "oc";
      ids.push(id);
      this.pool.subscribe(id, filters.slice(i, i + SUB_FILTERS));
    }
    for (const id of [...this.pool.subs.keys()]) if (/^oc\d*$/.test(id) && !ids.includes(id)) this.pool.unsubscribe(id);
    this.subIds = ids;
  }

  // --- Alice: create an invitation, optionally with a first message, optionally into a group -----
  // contact = { name, tel, email } stays on this device (to re-send the link); text = first message.
  async createInvite(opts = {}) {
    if (typeof opts === "string") opts = { label: opts };
    return this.enqueue(async () => {
      const rec = await this._createInvite(opts);
      await this.save();
      await this.resubscribe();
      return { fragment: encodeInvite(rec.invite), id: rec.id };
    });
  }

  async _createInvite({ label, contact, text, groupConvId, pq }) {
    const secret = rand(16);
    const group = groupConvId ? this.convs.find((c) => c.id === groupConvId) : null;
    let kp = null, fpr, signKey, spk, suite;
    if (group) {
      // The invitee will check that the group's admin has the key in the link (the welcome says which
      // leaf), and makes its KeyPackage in the group's suite (said by the link).
      if (!this.isAdmin(group)) throw new Error("only the group's admin invites");
      const gs = this.loadState(group);
      suite = this.csOf(gs).name;
      if (isPqState(gs) && !this.canBlob() && !pqTreeFits(treeBytes(gs) + PQ_LEAF_BYTES)) throw new Error(this.t("error.pqGroupFull"));
      fpr = await fingerprint(getOwnLeafNode(gs));
      signKey = gs.signaturePrivateKey;
      spk = getOwnLeafNode(gs).signaturePublicKey;
    } else {
      suite = this.newSuite("direct", pq);
      kp = await generateKeyPackage({ credential: this.credential(), cipherSuite: this.cs(suite).impl });
      fpr = await fingerprint(kp.publicPackage.leafNode);
      signKey = kp.privatePackage.signaturePrivateKey;
      spk = kp.publicPackage.leafNode.signaturePublicKey;
    }
    const inv = { v: inviteVersion(suite), n: this.me.name, s: b64u.enc(secret), f: fpr, r: this.relaysNow().map(hostOf) };
    const now = Date.now();
    const rec = {
      id: hex(rand(6)), label: label || contact?.name || this.t("default.invitation"), contact: contact || null, created: now,
      status: "pending", secret, invite: inv, suite, kind: group ? "group" : "direct", groupConvId: group?.id || null, net: this.net,
      joinTag: await rendezvousTag(secret, "join"), welcomeTag: await rendezvousTag(secret, "welcome"),
      helloTag: await rendezvousTag(secret, "hello"),
      kp: kp && encode(keyPackageEncoder, kp.publicPackage), priv: kp && encode(privateKeyPackageEncoder, kp.privatePackage),
      outbox: text ? [{ id: newId(), from: "me", text, ts: now, status: "link" }] : [],
    };
    this.invites.push(rec);
    // This device's wake-up address (if notifications are on): the invitee's app wakes it once, when
    // joining, since the conversation can only start once this device's Echo has opened. Never in Tor mode.
    const w = !this.tor && this.pushTarget?.e ? this.pushTarget : undefined;
    // Zero wait (1:1): the hello carries this invitation's KeyPackage, signed with its own key (the one
    // whose fingerprint is in the link). The invitee then creates the conversation at once, without
    // waiting for this device to come online; older invitees ignore it and send a join as before.
    const k = kp ? b64(encode(mlsMessageEncoder, { keyPackage: kp.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 })) : undefined;
    if (text || group || w || k) {
      // The first message travels sealed with the link secret: readable by whoever holds the link,
      // like the invitation itself, and by nobody else. The link stays short enough for an SMS.
      const h = JSON.stringify({ n: this.me.name, a: cleanAvatar(this.me.avatar) || undefined, m: text ? { id: rec.outbox[0].id, text, ts: now } : null, g: group ? { name: group.name } : null, w, k });
      const sig = await this.signLabeled(this.cs(suite).impl, signKey, "hello", `${rec.helloTag}|${h}`);
      const evt = signEvent({ tags: [["h", rec.helloTag]], content: await seal(secret, "hello", { h, spk: b64(spk), sig }) });
      // One relay holding it is enough to send the link (the SMS takes longer to arrive): the others keep
      // going in the background, so a slow or unreachable relay never holds the SMS app for 8 s.
      const acks = await this.pool.publishAny(evt);
      rec.helloAcks = acks.filter((a) => a.ok).length;
    }
    return rec;
  }

  // Messages written while the other person has not opened the link yet: sent as soon as the group exists.
  async queueMessage({ inviteId, joinId }, text) {
    return this.enqueue(async () => {
      const rec = inviteId ? this.invites.find((i) => i.id === inviteId) : this.joins.find((j) => j.id === joinId);
      const target = rec.convId ? this.convs.find((c) => c.id === rec.convId) : null;
      if (target) return this._sendText(target, text); // the conversation opened in the meantime
      rec.outbox = rec.outbox || [];
      rec.outbox.push({ id: newId(), from: "me", text, ts: Date.now(), status: "queued" });
      await this.save();
    });
  }

  // --- Bob: look at an invitation (read the first message) before accepting -------------------------
  async peekInvite(inv) {
    const tag = await helloTagFor(inv);
    if (!this.peeks.has(tag)) {
      this.peeks.set(tag, { secret: b64u.dec(inv.s), fpr: inv.f, suite: inviteSuite(inv), hello: null });
      await this.resubscribe();
    }
    return this.peeks.get(tag);
  }

  // Relays for what this device creates now (invitations, groups). In the Android app's Tor mode, the
  // onion relays and the ordinary ones (through Tor): people outside Tor mode can answer its invitations.
  relaysNow() { return this.tor ? (this.torProxied ? [...ONION_RELAYS, ...DEFAULT_RELAYS] : ONION_RELAYS) : DEFAULT_RELAYS; }
  // Can this device answer the invitation from where it is? Outside Tor mode it needs an ordinary relay;
  // in Tor Browser an onion one (anything else would leave Tor); the Android app in Tor mode reaches both.
  networkMismatch(inv) {
    const r = Array.isArray(inv?.r) && inv.r.length ? inv.r : null; // none: the default relays
    const onion = !!r?.some((h) => h.endsWith(".onion")), clear = !r || r.some((h) => !h.endsWith(".onion"));
    if (!this.tor) return clear ? null : "needsTor";
    if (this.torProxied) return null;
    return onion ? null : "needsClearnet";
  }
  // Which network a conversation, invitation or join belongs to: the one it was made on ("tor" or
  // "clear"; before it was stored, a conversation of onion relays only was made in Tor mode). A device
  // only uses those of its current network: the others wait, unsubscribed, nothing sent.
  get net() { return this.tor ? "tor" : "clear"; }
  netOf(x) {
    if (x?.net === "tor" || x?.net === "clear") return x.net;
    const r = x?.relays || x?.invite?.r || [];
    return r.length && r.every((u) => u.endsWith(".onion")) ? "tor" : "clear";
  }
  onNet(x) { return this.netOf(x) === this.net; }
  offNetEvent(evt) { return !!this.offTags?.size && !!evt?.tags?.some((t) => t[0] === "h" && this.offTags.has(t[1])); }

  // --- Bob: accept an invitation, optionally with a first reply ------------------------------------
  async acceptInvite(inv, { reply } = {}) {
    return this.enqueue(async () => {
      const secret = b64u.dec(inv.s);
      const existing = this.joins.find((j) => b64u.enc(j.secret) === inv.s);
      if (existing) return existing; // already accepted on this device
      // A bot keeps one signature key everywhere (the one of its link): its fingerprint is what its
      // operator publishes, so members can check who runs it in every group it joins.
      // The KeyPackage is made in the inviter's suite, which the link says.
      inv = validateInvite(inv);
      const suite = inviteSuite(inv);
      const { impl } = this.cs(suite);
      const botSig = this.me?.bot ? await this.botKey(suite) : null;
      const kp = botSig
        ? await generateKeyPackageWithKey({ credential: this.credential(), signatureKeyPair: botSig, cipherSuite: impl })
        : await generateKeyPackage({ credential: this.credential(), cipherSuite: impl });
      const kpMsg = encode(mlsMessageEncoder, { keyPackage: kp.publicPackage, wireformat: wireformats.mls_key_package, version: protocolVersions.mls10 });
      const mismatch = this.networkMismatch(inv);
      if (mismatch) throw new Error(this.t(mismatch === "needsTor" ? "error.inviteNeedsTor" : "error.inviteNeedsClearnet"));
      const relays = inv.r.map(urlOfHost);
      const helloTag = await rendezvousTag(secret, "hello");
      const peekHello = this.peeks.get(helloTag)?.hello;
      if (peekHello?.k && !inv.bot && !botSig) {
        const zw = await this.startFromHello(inv, secret, suite, peekHello, relays, helloTag, reply);
        if (zw) return zw;
      }
      const join = {
        id: hex(rand(6)), created: Date.now(), status: "waiting", secret, inviterName: inv.n, fpr: inv.f, relays, net: this.net, bot: !!inv.bot, suite,
        welcomeTag: await rendezvousTag(secret, "welcome"), helloTag,
        hello: this.peeks.get(helloTag)?.hello || null, kpHash: hex(await sha256(kpMsg)),
        kp: encode(keyPackageEncoder, kp.publicPackage), priv: encode(privateKeyPackageEncoder, kp.privatePackage),
        outbox: reply ? [{ id: newId(), from: "me", text: reply, ts: Date.now(), status: "queued" }] : [],
      };
      this.joins.push(join);
      this.peeks.delete(helloTag); // from now on the join (status "waiting") decides what is accepted
      await this.save();
      await this.resubscribe();
      const evt = signEvent({ tags: [["h", await rendezvousTag(secret, "join")]], content: await seal(secret, "join", { n: this.me.name, kp: b64(kpMsg) }) });
      const res = await this.pool.publish(evt);
      join.publishedOn = res.filter((r) => r.ok).map((r) => r.relay);
      this.wakeInviter(join);
      await this.save();
      return join;
    });
  }

  // --- incoming events ---------------------------------------------------------------------
  // Big events can go through file servers (not in Tor mode; tests can turn it off with blobsOff).
  canBlob() { return this.canBlobNet() && !this.blobsOff; }
  canBlobNet() { return !this.tor || this.torProxied; }
  // An event whose content is too big for the relays: stored as a file, the event points to it.
  async bigEvent(params) {
    // Tor mode: one of the two onion relays (strfry, bitcoiner.social) refuses events over 64 KB.
    if (params.content.length > (this.tor ? 60000 : INLINE_MAX) && this.canBlob()) {
      const meta = await encryptAndUpload(te.encode(params.content), { name: "event", mime: "application/octet-stream" }, { retryMs: 0 }); // in the queue: not held
      params = { ...params, content: BLOB_PREFIX + JSON.stringify(meta) };
    }
    return signEvent(params);
  }
  async unpackEvent(evt) {
    if (!evt.content.startsWith(BLOB_PREFIX)) return evt;
    let meta;
    try { meta = cleanFile({ ...JSON.parse(evt.content.slice(BLOB_PREFIX.length)), name: "event", mime: "application/octet-stream" }); } catch { return null; }
    if (!meta || meta.size > 4 * 1048576 || (this.tor && !this.torProxied)) return null; // a big commit or Welcome: well under 4 MB
    // A relay can send any number of these (each a download): at most 30 in 10 minutes; the others come
    // again later (not marked as seen).
    const now = Date.now();
    this.blobFetches = (this.blobFetches || []).filter((t) => now - t < 600000);
    if (this.blobFetches.length >= 30) throw new Error("too many big events for now");
    this.blobFetches.push(now);
    const bytes = await downloadAndDecrypt(meta);
    return { ...evt, content: td.decode(bytes) };
  }

  // Relays send what they stored newest first, but a group is read oldest first: each change of its keys
  // makes the older messages unreadable after a few more (only the last 4 epochs' keys are kept). So while
  // relays send their history (after a start, or a connection lost for a while), it is set aside, then read
  // in the order it was sent. What is new, and what is never stored, does not wait.
  receive(evt, { relay, sub } = {}) {
    const asked = this.pool.relays.find((r) => r.url === relay)?.catching.get(sub);
    if (!asked || evt.kind === EPH_KIND || evt.created_at > asked / 1000) return this.enqueue(() => this.onEvent(evt));
    this.backlog ||= [];
    this.backlog.push(evt);
    if (!this.backlogTimer) { this.backlogSince = Date.now(); this.backlogTimer = setInterval(() => this.flushBacklog(), 100); }
  }
  // Once no relay is still sending history. Not waited for: a relay silent for 1.5 s (it may never say it
  // is done), one that does not connect within 1.5 s; and 15 s at most in all.
  flushBacklog(now = Date.now()) {
    const age = now - this.backlogSince;
    const busy = this.pool.relays.some((r) => (r.state === "open" && r.catching.size && now - Math.max(r.lastEvent, ...r.catching.values()) < 1500)
      || (r.state === "connecting" && age < 1500));
    if (busy && age < 15000) return;
    clearInterval(this.backlogTimer);
    this.backlogTimer = null;
    const list = this.backlog.sort((a, b) => a.created_at - b.created_at);
    this.backlog = [];
    for (const evt of list) this.enqueue(() => this.onEvent(evt));
  }

  async onEvent(evt) {
    if (this.seen.has(evt.id) || !Array.isArray(evt.tags) || typeof evt.content !== "string" || evt.content.length > 1e6) return;
    // Ours first (a tag we follow), before anything is downloaded for it.
    const h = evt.tags.find((t) => Array.isArray(t) && t[0] === "h")?.[1];
    if (typeof h !== "string" || !this.subscribedTags?.has(h)) return;
    if (evt.content.startsWith(BLOB_PREFIX) && !this.canBlobNet()) {
      // Tor Browser: a file server would be reached outside what Echo knows to be Tor. A post-quantum group
      // made in the Android app's Tor mode sends its big events (past about 6 people) that way: say so once.
      this.seen.add(evt.id);
      const c = this.convs.find((c) => c.tag === h || this.ctlTag(c) === h);
      if (c && !c.tooBigHere) { c.tooBigHere = true; c.messages.push(this.sysMsg("tor.groupTooBig")); await this.save(); }
      else if (!c && !this.tooBigNoticed) { this.tooBigNoticed = true; this.onNotice?.(this.t("tor.groupTooBig")); }
      return;
    }
    if (evt.content.startsWith(BLOB_PREFIX)) {
      // Fetched before being marked as seen: if the file server fails, the event comes again later.
      try { evt = await this.unpackEvent(evt); } catch (e) { console.warn("big event not fetched", e); return; }
      if (!evt) return;
    }
    // Ephemeral events (strict messages, call answers) are for whoever is online at that moment. Some
    // relays still replay them to a later subscription (seen with relay.primal.net): one that comes
    // after the delivery window is dropped, so a message its sender saw as "not delivered" never
    // shows up later. Relies on clocks agreeing within a few seconds.
    if (evt.kind === EPH_KIND && Date.now() / 1000 - evt.created_at > (this.strictDeliveryMs ?? 20000) / 1000) { this.seen.add(evt.id); return; }
    const inv = this.invites.find((i) => i.joinTag === h);
    const join = this.joins.find((j) => j.welcomeTag === h && (j.status === "waiting" || (j.zw && j.status === "joined")));
    const conv = this.convs.find((c) => c.tag === h);
    const ctl = !conv && this.convs.find((c) => this.ctlTag(c) === h);
    const rejoin = !conv && !ctl && this.convs.find((c) => c.rejoin?.wt === h);
    const hello = this.peeks.has(h) || this.joins.some((j) => j.helloTag === h);
    const link = this.links.find((l) => l.tagIn === h || l.wtIn === h);
    this.seen.add(evt.id);
    if (inv) await this.onJoin(inv, evt);
    else if (join) await this.onWelcome(join, evt);
    else if (conv) await this.onGroupMessage(conv, evt.content);
    else if (ctl) await this.onControl(ctl, evt);
    else if (rejoin) await this.onRejoinWelcome(rejoin, evt);
    else if (hello) await this.onHello(h, evt);
    else if (link) await this.onLinkEvent(link, h, evt);
    await this.save();
  }

  // The first message, signed by the inviter's key (fingerprint in the link). Only shown before
  // joining; once in the conversation, nothing from the rendezvous tags is added to it.
  async onHello(tag, evt) {
    const peek = this.peeks.get(tag);
    const joins = this.joins.filter((j) => j.helloTag === tag && j.status === "waiting");
    const secret = peek?.secret || joins[0]?.secret;
    const fpr = peek?.fpr || joins[0]?.fpr;
    const { impl } = this.cs(peek ? peek.suite : joins[0]?.suite);
    if (!secret) return;
    let body;
    try { body = await unseal(secret, "hello", evt.content); } catch { return; }
    if (typeof body?.h !== "string" || typeof body.spk !== "string" || typeof body.sig !== "string") return;
    const spk = unb64(body.spk);
    if (b64u.enc((await sha256(spk)).slice(0, 16)) !== fpr) return;
    if (!(await this.verifyLabeled(impl, spk, "hello", `${tag}|${body.h}`, body.sig))) return;
    let raw;
    try { raw = JSON.parse(body.h); } catch { return; }
    const m = raw?.m ? cleanPayload(raw.m, Date.now()) : null;
    const w = raw?.w ? cleanPushTarget(raw.w) : null;
    const k = typeof raw?.k === "string" && raw.k.length < 60000 && !raw?.g ? raw.k : null; // the inviter's KeyPackage (zero wait)
    const hello = { n: nameStr(raw?.n, 40) || "?", a: cleanAvatar(raw?.a), b: cleanBotInfo(raw?.b), m: m && m.text != null && !m.t ? { id: m.id, text: m.text, ts: m.ts } : null, g: raw?.g ? { name: str(raw.g.name, 60) || this.t("default.group") } : null, w: w?.e ? w : null, k, spk: b64(spk) };
    if (peek) peek.hello = hello;
    for (const j of joins) { if (!j.hello) j.hello = hello; this.wakeInviter(j); }
  }

  // Zero wait, invitee side: the inviter's KeyPackage came in the hello, signed by the key of the link.
  // We create the 1:1 group (we are leaf 0, the inviter leaf 1), send the Welcome sealed with the link
  // secret on the "join" rendezvous, and are in the conversation at once. The inviter joins whenever
  // their device comes online. Returns the join record, or null to fall back to the classic join.
  async startFromHello(inv, secret, suite, hello, relays, helloTag, reply) {
    const { impl, ctx } = this.cs(suite);
    let theirs;
    try {
      const msg = decode(mlsMessageDecoder, unb64(hello.k));
      if (msg?.wireformat !== wireformats.mls_key_package) return null;
      theirs = msg.keyPackage;
    } catch { return null; }
    // The KeyPackage must be the link's: same key as the one that signed the hello, fingerprint in the link.
    if (theirs.cipherSuite !== impl.id || hex(theirs.leafNode.signaturePublicKey) !== hex(unb64(hello.spk))) return null;
    if ((await fingerprint(theirs.leafNode)) !== inv.f) return null;
    const mine = await generateKeyPackage({ credential: this.credential(), cipherSuite: impl });
    let state = await createGroup({ context: ctx, groupId: rand(16), keyPackage: mine.publicPackage, privateKeyPackage: mine.privatePackage });
    let res;
    try {
      const add = await processKeyPackage({ context: ctx, state, keyPackage: theirs });
      res = await createCommit({ context: ctx, state, extraProposals: [add], ratchetTreeExtension: true });
    } catch (e) { console.warn("zero wait: unusable KeyPackage", e); return null; }
    state = res.newState;
    res.consumed.forEach(zeroOutUint8Array);
    const joinTag = await rendezvousTag(secret, "join");
    const w = b64(encode(mlsMessageEncoder, res.welcome));
    const wHash = hex(await sha256(unb64(w)));
    const n = this.me.name;
    const sig = await this.signLabeled(impl, state.signaturePrivateKey, "welcome-back", `${joinTag}|${wHash}|${n}`);
    const evt = await this.bigEvent({ tags: [["h", joinTag]], content: await seal(secret, "join", { z: 1, n, w, spk: b64(getOwnLeafNode(state).signaturePublicKey), sig }) });
    // In the conversation as soon as one relay has it. A relay still connecting counts as "no" after a
    // few seconds but sends the event once connected; if none confirmed, it is published again at the
    // next start (kept with the join until a relay confirms).
    const acks = await this.pool.publishAny(evt);
    const conv = await this.newConv(state, { kind: "direct", peerName: hello.n || inv.n, relays, role: "invitee" });
    // Zero wait: we made the group (leaf 0), the inviter is the other member: their key names this message.
    const inviterKey = Object.values(conv.memberByIndex || {}).find((m) => m.key !== this.myKey(conv))?.key;
    if (hello.m) conv.messages.push({ id: hello.m.id, text: hello.m.text, ts: hello.m.ts, from: "peer", sender: hello.n, via: "link", ...(inviterKey ? { vk: inviterKey } : {}) });
    conv.messages.push(this.sysMsg("system.peerReadsLater", { name: hello.n || inv.n }));
    // Kept for a week: a refusal (the link was already used by someone else) arrives on the welcome tag.
    const join = {
      id: hex(rand(6)), created: Date.now(), status: "joined", zw: true, secret, inviterName: inv.n, fpr: inv.f, relays, net: this.net, suite,
      welcomeTag: await rendezvousTag(secret, "welcome"), helloTag, hello, kpHash: wHash, convId: conv.id, publishedOn: acks.filter((a) => a.ok).map((a) => a.relay), outbox: [],
    };
    if (!join.publishedOn.length) join.welcomeBack = evt;
    this.joins.push(join);
    this.peeks.delete(helloTag);
    await this.save();
    await this.resubscribe();
    if (reply) await this.flushOutbox(conv, [{ id: newId(), from: "me", text: reply, ts: Date.now(), status: "queued" }]);
    const wake = hello.w;
    if (wake && !this.tor) sendWake(wake, { ttl: 7 * 86400 }).then((ok) => this.onWake?.(ok, "inviter"), () => this.onWake?.(false, "inviter"));
    await this.save();
    return join;
  }

  // Zero wait, inviter side: the invitee created the conversation with our KeyPackage. First one wins
  // (single-use link); a later one gets a signed refusal, like a second classic join.
  async onWelcomeBack(inv, body) {
    if (typeof body.w !== "string" || typeof body.spk !== "string" || typeof body.sig !== "string") return;
    const wHash = hex(await sha256(unb64(body.w)));
    if (inv.status !== "pending") {
      if (wHash === inv.usedKpHash) return; // relays replay
      return this.refuseExtraJoin(inv, wHash, str(body.n, 40));
    }
    if (inv.kind !== "direct" || !inv.kp || !inv.priv) return;
    const { impl, ctx } = this.cs(inv.suite);
    const name = nameStr(body.n, 40) || "?";
    const spk = unb64(body.spk);
    if (!(await this.verifyLabeled(impl, spk, "welcome-back", `${inv.joinTag}|${wHash}|${body.n}`, body.sig))) return;
    let state;
    try {
      const msg = decode(mlsMessageDecoder, unb64(body.w));
      if (msg?.wireformat !== wireformats.mls_welcome) return;
      state = await joinGroup({ context: ctx, welcome: msg.welcome, keyPackage: decode(keyPackageDecoder, inv.kp), privateKeys: decode(privateKeyPackageDecoder, inv.priv) });
    } catch { return; }
    // A 1:1 created by the one who signed this answer, with us as the second member, in the link's suite.
    const members = getGroupMembers(state);
    if (state.groupContext.cipherSuite !== impl.id || members.length !== 2 || state.privatePath.leafIndex !== 1 || hex(members[0].signaturePublicKey) !== hex(spk)) return;
    const conv = await this.newConv(state, { kind: "direct", peerName: name, relays: this.relaysNow(), role: "inviter", label: inv.label, contact: inv.contact });
    const after = Math.max(inv.created, ...(inv.outbox || []).map((m) => m.ts || 0));
    conv.messages.push(this.sysMsg("system.contactJoined", { name }, { moment: "joined", ts: after + 1, at: Date.now() }));
    inv.status = "used";
    inv.convId = conv.id;
    inv.usedKpHash = wHash;
    inv.kp = inv.priv = null; // the leaf keys now live in the group state only
    await this.resubscribe();
    await this.flushOutbox(conv, inv.outbox);
    inv.outbox = [];
    try { this.onAlert(conv, "notify.inviteAccepted", { name }); } catch (e) { console.warn(e); }
  }

  // Single-use link used a second time: tell them (signed by our key), so that if *they* are the real
  // invitee they can warn us.
  async refuseExtraJoin(inv, kpHash, name) {
    inv.extraJoins = (inv.extraJoins || 0) + 1;
    this.onNotice(this.t("notice.inviteReused", { name: name || "?", label: inv.label || this.t("default.thisContact") }));
    const conv = this.convs.find((c) => c.id === inv.convId);
    if (!conv) return;
    const st = this.loadState(conv);
    const sig = await this.signLabeled(this.csOf(st).impl, st.signaturePrivateKey, "refused", `${inv.welcomeTag}|${kpHash}`);
    const refusal = signEvent({ tags: [["h", inv.welcomeTag]], content: await seal(inv.secret, "welcome", { refused: "already-used", kpHash, spk: b64(getOwnLeafNode(st).signaturePublicKey), sig }) });
    await this.pool.publish(refusal);
  }

  // Wake the inviter's device (a notification with no content), once, after joining: the conversation
  // starts only when the inviter's Echo opens. Not in Tor mode (it would leave Tor).
  wakeInviter(join) {
    const w = join.hello?.w;
    if (!w || join.woke || this.tor || join.status !== "waiting" || !join.publishedOn?.length) return;
    join.woke = true;
    sendWake(w, { ttl: 7 * 86400 }).then((ok) => this.onWake?.(ok, "inviter"), () => this.onWake?.(false, "inviter"));
  }

  async onJoin(inv, evt) {
    if (inv.status === "full") return; // a post-quantum group that could not take one more person
    let body;
    try { body = await unseal(inv.secret, "join", evt.content); } catch { return; } // not for us / garbage
    if (body?.z === 1 && !inv.reusable) return this.onWelcomeBack(inv, body);
    if (typeof body?.kp !== "string") return;
    const { impl, ctx } = this.cs(inv.suite);
    const kpHash = hex(await sha256(unb64(body.kp)));
    if (inv.reusable) {
      if (inv.usedKpHashes.includes(kpHash)) return; // already answered (relays replay old events)
      inv.usedKpHashes = [...inv.usedKpHashes, kpHash].slice(-5000);
    } else if (inv.status !== "pending") {
      if (kpHash === inv.usedKpHash) return; // the accepted invitee's own join, replayed by a relay
      // Single-use link: someone else (forwarded or intercepted link) tried to use it.
      return this.refuseExtraJoin(inv, kpHash, str(body.n, 40));
    }
    let kpMsg;
    try { kpMsg = decode(mlsMessageDecoder, unb64(body.kp)); } catch { return; }
    if (kpMsg?.wireformat !== wireformats.mls_key_package) return;
    if (kpMsg.keyPackage.cipherSuite !== impl.id) return; // not made for this invitation's suite
    body.n = nameStr(body.n, 40) || "?";
    inv.usedKpHash = kpHash;
    if (inv.kind === "group") return this.addToGroup(inv, body, kpMsg.keyPackage, kpHash);

    // A bot link: a fresh KeyPackage for each conversation, always with the link's signature key.
    const own = inv.reusable ? await generateKeyPackageWithKey({ credential: this.credential(), signatureKeyPair: inv.sig, cipherSuite: impl }) : null;
    let state = await createGroup({
      context: ctx, groupId: rand(16),
      keyPackage: own ? own.publicPackage : decode(keyPackageDecoder, inv.kp), privateKeyPackage: own ? own.privatePackage : decode(privateKeyPackageDecoder, inv.priv),
    });
    const add = await processKeyPackage({ context: ctx, state, keyPackage: kpMsg.keyPackage });
    const res = await createCommit({ context: ctx, state, extraProposals: [add], ratchetTreeExtension: true });
    state = res.newState;
    res.consumed.forEach(zeroOutUint8Array);
    if (inv.reusable) {
      const conv = await this.newConv(state, { kind: "direct", peerName: body.n, relays: this.relaysNow(), role: "inviter", label: body.n });
      conv.viaBotLink = inv.id;
      await this.pool.publish(await this.sealedWelcome(inv, state, res.welcome, kpHash, { n: this.me.name }));
      await this.resubscribe();
      return;
    }
    const conv = await this.newConv(state, { kind: "direct", peerName: body.n, relays: this.relaysNow(), role: "inviter", label: inv.label, contact: inv.contact });
    // Placed right after what we wrote before the link was opened; "at" says when it happened (celebration).
    const after = Math.max(inv.created, ...(inv.outbox || []).map((m) => m.ts || 0));
    conv.messages.push(this.sysMsg("system.contactJoined", { name: body.n }, { moment: "joined", ts: after + 1, at: Date.now() }));
    const out = await this.sealedWelcome(inv, state, res.welcome, kpHash, { n: this.me.name });
    await this.pool.publish(out);
    inv.status = "used";
    inv.convId = conv.id;
    inv.kp = inv.priv = null; // the leaf keys now live in the group state only
    await this.resubscribe();
    await this.flushOutbox(conv, inv.outbox);
    inv.outbox = [];
    try { this.onAlert(conv, "notify.inviteAccepted", { name: body.n }); } catch (e) { console.warn(e); }
  }

  // Group invite accepted: the creator adds the newcomer with a commit that every member applies.
  // The Welcome travels sealed with the link secret AND signed by the inviter's leaf key, over the
  // Welcome, the invitee's KeyPackage and the metadata. Without this signature, someone who used
  // an intercepted link first could add the real invitee to *its own* group with the inviter
  // (leaf 0 would still be the inviter, so the fingerprint check alone passes).
  async sealedWelcome(inv, state, welcome, kpHash, meta) {
    const w = b64(encode(mlsMessageEncoder, welcome));
    const m = JSON.stringify(meta);
    const sig = await this.signLabeled(this.csOf(state).impl, state.signaturePrivateKey, "welcome", `${inv.welcomeTag}|${hex(await sha256(unb64(w)))}|${kpHash}|${m}`);
    const spk = b64(getOwnLeafNode(state).signaturePublicKey);
    return this.bigEvent({ tags: [["h", inv.welcomeTag]], content: await seal(inv.secret, "welcome", { w, m, sig, spk, kpHash }) });
  }

  async addToGroup(inv, body, keyPackage, kpHash) {
    const conv = this.convs.find((c) => c.id === inv.groupConvId);
    if (!conv || !this.isAdmin(conv)) return;
    const state = this.loadState(conv);
    if (keyPackage.cipherSuite !== state.groupContext.cipherSuite) return;
    if (isPqState(state) && !this.canBlob() && !pqTreeFits(treeBytes(state) + leafBytes(keyPackage.leafNode))) {
      inv.status = "full";
      this.onNotice(this.t("error.pqGroupFull"));
      return;
    }
    const add = await processKeyPackage({ context: this.csOf(state).ctx, state, keyPackage });
    inv.status = "used";
    inv.convId = conv.id;
    // Who came in with this invitation: the member's page shows the number or address it was sent to.
    inv.person = hex(keyPackage.leafNode.signaturePublicKey).slice(0, 16);
    let res;
    try {
      res = await this._commit(conv, [add]); // waiting requests ride along in the same commit
    } catch (e) {
      if (e?.code === "pqGroupFull") inv.status = "full"; // the Welcome would not fit in the relays: nothing was published
      throw e;
    }
    const a = this.adminLeaf(conv); // our leaf: the newcomer checks the link's key sits there
    const out = await this.sealedWelcome(inv, res.newState, res.welcome, kpHash, { n: this.me.name, g: { name: conv.name, tag: conv.tag }, ...(a ? { a } : {}) });
    await this.pool.publish(out);
    inv.outbox = [];
  }

  async onWelcome(join, evt) {
    let body;
    try { body = await unseal(join.secret, "welcome", evt.content); } catch { return; }
    if (!body || typeof body !== "object") return;
    const { impl, ctx } = this.cs(join.suite); // the inviter's suite, from the link
    if (body.refused) {
      // Must be signed by the inviter's key (fingerprint in the link), and not about our own join.
      // Addressed to whoever sent this KeyPackage: ignore refusals about someone else's join.
      if (typeof body.spk !== "string" || typeof body.kpHash !== "string" || body.kpHash !== join.kpHash) return;
      const spk = unb64(body.spk);
      if (b64u.enc((await sha256(spk)).slice(0, 16)) !== join.fpr) return;
      if (!(await this.verifyLabeled(impl, spk, "refused", `${join.welcomeTag}|${body.kpHash}`, body.sig))) return;
      join.refusedSeen = true; // someone else used the link before us; decided below
      this.scheduleRefusalCheck(join);
      return;
    }
    if (join.zw) return; // zero wait: we made the conversation; only a refusal can come here
    if (typeof body.w !== "string" || typeof body.m !== "string" || typeof body.sig !== "string" || typeof body.spk !== "string" || typeof body.kpHash !== "string") return;
    // Signed by the key whose fingerprint is in the link: otherwise ignore (an interceptor or a relay).
    const spk = unb64(body.spk);
    if (b64u.enc((await sha256(spk)).slice(0, 16)) !== join.fpr) return;
    if (!(await this.verifyLabeled(impl, spk, "welcome", `${join.welcomeTag}|${hex(await sha256(unb64(body.w)))}|${body.kpHash}|${body.m}`, body.sig))) return;
    if (body.kpHash !== join.kpHash) {
      if (join.bot) return; // a bot link is shared on purpose: other people's welcomes are normal
      join.otherWelcomeSeen = true; // the inviter welcomed someone else: the link was used before us
      this.scheduleRefusalCheck(join);
      return;
    }
    let msg;
    try { msg = decode(mlsMessageDecoder, unb64(body.w)); } catch { return; }
    if (msg?.wireformat !== wireformats.mls_welcome) return;
    let state;
    try {
      state = await joinGroup({
        context: ctx, welcome: msg.welcome,
        keyPackage: decode(keyPackageDecoder, join.kp), privateKeys: decode(privateKeyPackageDecoder, join.priv),
      });
      if (state.groupContext.cipherSuite !== impl.id) return; // never another suite than the link's
    } catch {
      return; // signed for our KeyPackage but unusable: ignore
    }
    // The group's admin (its creator, leaf 0, unless handed over: the signed metadata says which leaf)
    // must be the person whose key fingerprint was in the link, and the Welcome must be signed by that
    // key, for our own KeyPackage.
    let meta = null;
    try { meta = JSON.parse(body.m); } catch {}
    const g = meta?.g && typeof meta.g.tag === "string" && /^[0-9a-f]{32}$/.test(meta.g.tag) ? { name: str(meta.g.name, 60) || this.t("default.group"), tag: meta.g.tag } : null;
    const adminAt = g && Number.isInteger(meta.a) && meta.a > 0 ? meta.a : 0;
    const admin = leafAt(state, adminAt);
    const signedOk = !!admin && hex(admin.signaturePublicKey) === hex(spk);
    const shapeOk = g ? !this.convs.some((c) => c.tag === g.tag) : getGroupMembers(state).length === 2 && state.privatePath.leafIndex === 1;
    if (!signedOk || !shapeOk) {
      join.status = "rejected";
      this.onNotice(this.t("notice.replyNotFromInviter"));
      return;
    }
    join.status = "joined";
    join.kp = join.priv = null;
    const peerName = str(meta?.n, 40) || join.inviterName;
    const conv = g
      ? await this.newConv(state, { kind: "group", name: g.name, tag: g.tag, peerName, relays: join.relays, role: "member", admin: adminAt })
      : await this.newConv(state, { kind: "direct", peerName, relays: join.relays, role: "invitee" });
    if (join.hello?.m) conv.messages.push({ id: join.hello.m.id, text: join.hello.m.text, ts: join.hello.m.ts, from: "peer", sender: join.hello.n, via: "link" });
    if (conv.kind === "group") conv.messages.push(this.sysMsg("system.youJoinedGroup", { names: conv.members.join(", ") }));
    if (join.bot) conv.messages.push(this.sysMsg("system.botIntro", { name: peerName }, { bot: true }));
    join.convId = conv.id;
    await this.resubscribe();
    await this.flushOutbox(conv, join.outbox);
    join.outbox = [];
  }

  // A refusal or a foreign welcome on our rendezvous means the link was already used.
  // Wait briefly in case our own welcome is also on its way (relays deliver in any order).
  scheduleRefusalCheck(join) {
    clearTimeout(join._t);
    join._t = setTimeout(() => this.enqueue(async () => {
      if (join.status !== "waiting" && !(join.zw && join.status === "joined")) return;
      join.status = "refused";
      this.onNotice(this.t("notice.inviteUsedElsewhere", { name: join.inviterName }));
      const conv = join.zw && this.convs.find((c) => c.id === join.convId);
      if (conv) conv.messages.push(this.sysMsg("notice.inviteUsedElsewhere", { name: join.inviterName }));
      await this.save();
    }), 5000);
  }

  // --- conversations -------------------------------------------------------------------------
  async newConv(state, { kind, name, tag, peerName, relays, role, label, contact, net, admin, adminCerts }) {
    const conv = {
      id: hex(rand(6)), kind, name: name || null, created: Date.now(), peerName, label, contact: contact || null,
      role, relays, net: net || this.net, messages: [], verified: false,
      ...(admin ? { admin } : {}), ...(adminCerts?.length ? { adminCerts: cleanCerts(adminCerts) } : {}),
      tag: tag || hex(await mlsExporter(state.keySchedule.exporterSecret, "oc/v1/nostr-tag", new Uint8Array(0), 16, this.csOf(state).impl)),
    };
    this.setState(conv, state);
    this.convs.push(conv);
    setTimeout(() => { try { this.onConv(conv); } catch (e) { console.warn(e); } }, 0);
    if (this.pushTarget) setTimeout(() => this.enqueue(() => this.announcePush(conv)), 1500);
    // A conversation created or joined here also goes to our linked devices (not back to the one it came from).
    setTimeout(() => this.enqueue(async () => {
      const links = this.links.filter((l) => l.key && l.confirmed && l.id !== conv.viaLink);
      for (const l of links) await this.shareConvs(l, [conv]);
      if (links.length) await this.save();
    }), 0);
    return conv;
  }

  // { pq: false }: a large group, with Ed25519 signatures (a post-quantum group takes about 8 people,
  // linked devices included, because of the relays' size limit on a Welcome).
  async createGroupConv(name, { pq } = {}) {
    return this.enqueue(async () => {
      const { impl, ctx } = this.cs(this.newSuite("group", pq));
      const kp = await generateKeyPackage({ credential: this.credential(), cipherSuite: impl });
      const state = await createGroup({ context: ctx, groupId: rand(16), keyPackage: kp.publicPackage, privateKeyPackage: kp.privatePackage });
      // The group tag is random (not derived from an epoch secret) so that it survives membership changes.
      const conv = await this.newConv(state, { kind: "group", name, tag: hex(rand(16)), peerName: null, relays: this.relaysNow(), role: "creator" });
      conv.messages.push(this.sysMsg("system.groupCreated", { name }));
      await this.save();
      await this.resubscribe();
      return conv;
    });
  }

  // Invite people we already talk to: the group invitation travels inside the 1:1 MLS conversation.
  async inviteContactsToGroup(groupConvId, directConvIds) {
    return this.enqueue(async () => {
      const group = this.convs.find((c) => c.id === groupConvId);
      for (const id of directConvIds) {
        const direct = this.convs.find((c) => c.id === id);
        const rec = await this._createInvite({ label: direct.label || direct.peerName, groupConvId });
        await this._sendPayload(direct, { t: "group-invite", inv: rec.invite, g: group.name }, { kind: "group-invite", g: group.name });
      }
      group.messages.push(this.sysMsg("system.groupInviteSent", { names: directConvIds.map((id) => { const c = this.convs.find((x) => x.id === id); return c.label || c.peerName; }).join(", ") }));
      await this.save();
      await this.resubscribe();
    });
  }

  // --- a private conversation with a group member -------------------------------------------------
  // Echo uses another key in every conversation: it cannot tell that a group member is someone this
  // device already talks to, nor reach them outside the group. "Write privately" from a member's page
  // makes a 1:1 invitation (as for a link: zero wait when possible) and sends it in the group sealed with
  // HPKE, in the group's suite, for the encryption key of each of that person's leaves (devices). The
  // other members see that something went to someone, never what: nobody else can open it, so nobody
  // else can take the invitation. A leaf's encryption key changes when its owner commits (the creator)
  // or is rekeyed: a box sealed for an older key cannot be opened, and the recipient asks again
  // (dm-stale); the sender seals it again for the keys it sees now (3 times at most).
  async dmInvite(groupConvId, person) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === groupConvId);
      const p = conv?.people?.find((x) => x.person === person);
      if (!conv || conv.kind !== "group" || conv.removed || conv.left || !p || p.me || p.bot) throw new Error(this.t("error.dmInvite"));
      const rec = await this._createInvite({ label: p.name });
      rec.dm = { conv: conv.id, person, group: conv.name, tries: 0 };
      await this._sendDmInvite(conv, rec);
      conv.messages.push(this.sysMsg("system.dmInviteSent", { name: p.name }));
      await this.save();
      await this.resubscribe();
      return rec;
    });
  }
  // Something for one member of a group only, inside the group's traffic: a box for each of their devices,
  // sealed to its leaf's key, tied to the group, the sender's leaf, the recipient's and the purpose.
  async sealFor(conv, person, label, obj) {
    const state = this.loadState(conv);
    const { impl } = this.csOf(state);
    const gid = hex(state.groupContext.groupId), from = hex(getOwnLeafNode(state).signaturePublicKey).slice(0, 16);
    const plain = te.encode(JSON.stringify(obj)), out = [];
    for (const m of memberList(state).filter((x) => x.person.slice(0, 16) === person).slice(0, 10)) {
      const leaf = state.ratchetTree[m.index * 2].leaf;
      const { ct, enc } = await impl.hpke.seal(await impl.hpke.importPublicKey(leaf.hpkePublicKey), plain, sealInfo(label, gid, from, m.key.slice(0, 16)), new Uint8Array());
      out.push({ l: m.index, e: b64(enc), c: b64(ct) });
    }
    return out;
  }
  // null: not for this device, or sealed for a key it no longer has.
  async openSealed(conv, sender, label, boxes, state) {
    const me = conv.memberByIndex?.[conv.myIndex];
    const box = (Array.isArray(boxes) ? boxes.slice(0, 10) : []).find((x) => x?.l === conv.myIndex && typeof x.e === "string" && x.e.length < 3000 && typeof x.c === "string" && x.c.length < 3000);
    if (!box || !me || !sender?.key) return null;
    try {
      const { impl } = this.csOf(state);
      const priv = await impl.hpke.importPrivateKey(state.privatePath.privateKeys[conv.myIndex * 2]);
      return JSON.parse(td.decode(await impl.hpke.open(priv, unb64(box.e), unb64(box.c), sealInfo(label, hex(state.groupContext.groupId), sender.key, me.key), new Uint8Array())));
    } catch { return null; }
  }
  async _sendDmInvite(conv, rec) {
    const state = this.loadState(conv);
    // Tests only: seal with the keys of an older state (a recipient whose key changed meanwhile).
    const keys = this.dmSealStateForTest ? decode(clientStateDecoder, this.dmSealStateForTest) : state;
    const { impl } = this.csOf(state);
    const gid = hex(state.groupContext.groupId);
    const from = hex(getOwnLeafNode(state).signaturePublicKey).slice(0, 16);
    const plain = te.encode(JSON.stringify({ inv: rec.invite }));
    const b = [];
    for (const m of memberList(keys).filter((x) => x.person.slice(0, 16) === rec.dm.person).slice(0, 10)) {
      const leaf = keys.ratchetTree[m.index * 2].leaf;
      const { ct, enc } = await impl.hpke.seal(await impl.hpke.importPublicKey(leaf.hpkePublicKey), plain, dmInfo(gid, from, m.key.slice(0, 16)), new Uint8Array());
      b.push({ l: m.index, e: b64(enc), c: b64(ct) });
    }
    if (!b.length) throw new Error(this.t("error.dmInvite"));
    await this._sendControl(conv, { t: "dm-invite", to: rec.dm.person, i: rec.id, b });
  }
  // Receiving: a box for this device is opened with its leaf's private key; the invitation shows as a
  // card in the group ("X invites you to a private conversation"), seen by this person only.
  async onDm(conv, sender, m, state) {
    if (!sender?.person || m.to !== conv.myPerson || sender.person === conv.myPerson) return;
    if (m.t === "dm-stale") {
      const rec = this.invites.find((i) => i.id === m.i && i.dm?.conv === conv.id && i.dm.person === sender.person);
      if (!rec || rec.convId || rec.status !== "pending" || rec.dm.tries >= 3) return;
      rec.dm.tries++;
      await this._sendDmInvite(conv, rec);
      return this.save();
    }
    const uid = `${sender.key}:dm${m.i}`;
    if (conv.messages.some((x) => x.uid === uid)) return; // sealed again for another device of this person
    const me = conv.memberByIndex?.[conv.myIndex];
    const box = m.b.find((x) => x.l === conv.myIndex);
    let inv = null;
    if (box && me) {
      try {
        const { impl } = this.csOf(state);
        const priv = await impl.hpke.importPrivateKey(state.privatePath.privateKeys[conv.myIndex * 2]);
        const plain = await impl.hpke.open(priv, unb64(box.e), unb64(box.c), dmInfo(hex(state.groupContext.groupId), sender.key, me.key), new Uint8Array());
        inv = validateInvite(JSON.parse(td.decode(plain)).inv);
      } catch { inv = null; }
    }
    if (!inv) {
      // Sealed for a key this device no longer has, or before this device was in the group: asked again
      // (once per invitation and device).
      if ((conv.dmAsked || []).includes(uid)) return;
      conv.dmAsked = [...(conv.dmAsked || []), uid].slice(-50);
      await this._sendControl(conv, { t: "dm-stale", to: sender.person, i: m.i });
      return this.save();
    }
    if (this.networkMismatch(inv)) return;
    conv.messages.push({ id: uid, uid, from: "peer", sender: sender.name, ts: m.ts, receivedAt: Date.now(), kind: "dm-invite", inv });
    await this.save();
    await this.peekInvite(inv).catch(() => {}); // the hello (zero wait) arrives meanwhile
  }

  loadState(conv) {
    return decode(clientStateDecoder, conv.stateBytes);
  }

  setState(conv, state) {
    conv.stateBytes = encode(clientStateEncoder, state);
    conv.epoch = Number(state.groupContext.epoch);
    conv.pq = isPqState(state); // ML-DSA-65 signatures (post-quantum authentication), fixed for the conversation
    conv.code = safetyCode(state);
    conv.codeEmoji = safetyEmojis(state);
    conv.myIndex = state.privatePath.leafIndex;
    const list = memberList(state);
    conv.myPerson = list.find((m) => m.index === conv.myIndex)?.person.slice(0, 16);
    const people = [];
    for (const m of list) {
      let p = people.find((x) => x.person === m.person.slice(0, 16));
      if (!p) people.push(p = { person: m.person.slice(0, 16), name: m.name, avatar: m.avatar, bot: m.bot, fpr: m.fpr, devices: [], me: m.person.slice(0, 16) === conv.myPerson, creator: false });
      if (m.dev) p.devices.push(m.dev);
      if (m.index === this.adminLeaf(conv)) p.creator = true;
    }
    people.sort((x, y) => (y.creator ? 1 : 0) - (x.creator ? 1 : 0));
    conv.people = people; // one entry per person (devices grouped), the admin first
    conv.members = people.map((p) => p.name);
    conv.memberByIndex = Object.fromEntries(list.map((m) => [m.index, { name: m.name, key: m.key.slice(0, 16), person: m.person.slice(0, 16), dev: m.dev, avatar: m.avatar, bot: !!m.bot }]));
    this.applyProfiles(conv);
    if (this.me?.profV && conv.profKey !== this.profKey(conv)) setTimeout(() => this.enqueue(() => this.sendProfile(conv)), 0);
    if (conv.pic && conv.kind === "group" && conv.myPerson === this.creatorPerson(conv) && conv.picKey !== this.picKey(conv)) setTimeout(() => this.enqueue(() => this.sendGroupPic(conv)), 0);
  }

  // --- a group's picture ---------------------------------------------------------------------------
  // Set by the group's creator, sent as a "gpic" message (the photo inline, like a profile photo), and
  // sent again when someone joins: newcomers do not see older messages.
  creatorPerson(conv) { return conv.people?.find((p) => p.creator)?.person || null; }

  // --- the group's admin --------------------------------------------------------------------------
  // One device changes a group (adds, removes, renews keys): its creator's at first (leaf 0), then whoever
  // it is handed over to. "creator" in the code and the data means this admin. The hand-over is a commit
  // by the current admin carrying, in its authenticated data (sealed with the epoch's control secret, so
  // relays see nothing), the new admin's leaf and a certificate signed by the old admin. Every member
  // applies it with the commit itself, so all agree on who commits from the next epoch on.
  adminLeaf(conv) { return conv?.admin ?? 0; }
  isAdmin(conv) { return !!conv && conv.myIndex === this.adminLeaf(conv); }
  adminKeyHex(conv, state) {
    const leaf = leafAt(state, this.adminLeaf(conv));
    return leaf ? hex(leaf.signaturePublicKey) : "";
  }
  setAdmin(conv, leaf, cert) {
    if (leaf) conv.admin = leaf; else delete conv.admin;
    if (cert) conv.adminCerts = cleanCerts([...(conv.adminCerts || []), cert]);
  }
  // After a Welcome from an admin we did not know yet (certs: the hand-overs we followed to it).
  followAdmin(conv, leaf, certs) {
    const have = new Set((conv.adminCerts || []).map((x) => x.s));
    conv.adminCerts = cleanCerts([...(conv.adminCerts || []), ...certs.filter((x) => !have.has(x.s))]);
    if (!conv.adminCerts.length) delete conv.adminCerts;
    const was = this.adminLeaf(conv);
    this.setAdmin(conv, leaf);
    if (was !== leaf) conv.role = conv.myIndex === leaf ? "creator" : conv.role === "creator" ? "member" : conv.role;
  }
  // A Welcome answering a request is signed by the admin: the one we know (known, hex), or one the role
  // went to since, through the certificates c (each signed by the previous admin). Returns its key and
  // the certificates followed, or null.
  async adminSigner(impl, gid, known, body, wHash) {
    if (!known || typeof body?.sig !== "string") return null;
    let cur = known;
    const followed = [];
    for (const x of cleanCerts(body.c)) {
      if (x.k !== cur && (await this.verifyLabeled(impl, unhexBytes(cur), "admin", `${gid}|${x.k}`, x.s))) { cur = x.k; followed.push(x); }
    }
    return (await this.verifyLabeled(impl, unhexBytes(cur), "request-welcome", `${gid}|${wHash}`, body.sig)) ? { key: cur, certs: followed } : null;
  }
  // The device of a person that takes the role: the one we last heard from (their first device otherwise).
  adminDeviceOf(conv, person) {
    const devs = Object.entries(conv.memberByIndex || {}).filter(([, m]) => m.person === person && !m.bot).map(([i, m]) => ({ i: Number(i), key: m.key }));
    if (!devs.length) return null;
    const heard = (d) => conv.heard?.[d.key] || 0;
    devs.sort((x, y) => heard(y) - heard(x) || (x.key === person ? -1 : y.key === person ? 1 : x.i - y.i));
    return devs[0].i;
  }
  canHandOver(conv) {
    return !!conv && conv.kind === "group" && this.isAdmin(conv) && !conv.removed && !conv.left && this.onNet(conv);
  }
  // Hand the group over to someone else (a person; their device we last heard from), then optionally leave.
  // Our invitations still waiting for this group stop working: they name our key.
  async handOver(convId, person, { leave = false } = {}) {
    const done = await this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!this.canHandOver(conv) || !person || person === conv.myPerson) return false;
      const target = this.adminDeviceOf(conv, person);
      if (target == null || target === conv.myIndex) return false;
      const state = this.loadState(conv);
      const { impl } = this.csOf(state);
      const k = hex(leafAt(state, target).signaturePublicKey);
      const gid = hex(state.groupContext.groupId);
      const cert = { k, s: await this.signLabeled(impl, state.signaturePrivateKey, "admin", `${gid}|${k}`) };
      const aad = te.encode(await seal(await this.ctlSecret(state), "admin", { l: target, ...cert }));
      await this._commit(conv, [], { aad, admin: target, cert });
      conv.role = "member";
      conv.requests = [];
      if (this.flushTimers[conv.id]) { clearTimeout(this.flushTimers[conv.id]); delete this.flushTimers[conv.id]; }
      const name = conv.memberByIndex?.[target]?.name || "?";
      conv.messages.push(this.sysMsg("system.youHandedOver", { name }));
      const before = this.invites.length;
      this.invites = this.invites.filter((i) => !(i.groupConvId === conv.id && i.status === "pending"));
      await this.save();
      if (this.invites.length !== before) await this.resubscribe();
      this.onChange();
      return true;
    });
    if (done && leave) await this.leaveGroup(convId);
    return done;
  }
  // Member side, after a commit by the admin: a hand-over in its authenticated data?
  async readHandOver(conv, before, after, aad) {
    if (!aad?.length || conv.kind !== "group") return null;
    let b;
    try { b = await unseal(await this.ctlSecret(before), "admin", td.decode(aad)); } catch { return null; }
    const [x] = cleanCerts([b]);
    if (!x || !Number.isInteger(b.l) || b.l === this.adminLeaf(conv)) return null;
    const leaf = leafAt(after, b.l);
    if (!leaf || hex(leaf.signaturePublicKey) !== x.k) return null;
    const gid = hex(before.groupContext.groupId);
    if (!(await this.verifyLabeled(this.csOf(before).impl, unhexBytes(this.adminKeyHex(conv, before)), "admin", `${gid}|${x.k}`, x.s))) return null;
    return { leaf: b.l, cert: x };
  }
  // We now change the group: what we had asked the old admin for, we do ourselves, and a first commit
  // of our own renews our keys and moves everyone to an epoch where they ask us again.
  becameAdmin(conv) {
    conv.role = "creator";
    const state = this.loadState(conv);
    const epoch = String(state.groupContext.epoch);
    conv.requests = (conv.outbound || []).map((r) => ({ ...r, leaf: conv.myIndex, epoch }));
    conv.outbound = [];
    conv.rekeys = [];
    conv.rejoin = null;
    setTimeout(() => this.enqueue(async () => {
      if (!this.isAdmin(conv) || conv.removed || !this.convs.includes(conv) || !this.onNet(conv)) return;
      await this._commit(conv);
      await this.save();
    }).catch((e) => console.warn("first commit as admin", e)), 0);
  }
  picKey(conv) { return `${conv.pic?.v || 0}|${conv.people?.length || 0}`; }
  async sendGroupPic(conv) {
    if (!conv?.pic || conv.removed || conv.left || !this.convs.includes(conv)) return;
    const key = this.picKey(conv);
    if (conv.picKey === key) return;
    conv.picKey = key;
    await this._sendControl(conv, { t: "gpic", a: conv.pic.a, d: conv.pic.d, v: conv.pic.v });
  }
  async setGroupPic(convId, { avatar, photo }) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv || conv.kind !== "group" || conv.removed || conv.left || conv.myPerson !== this.creatorPerson(conv)) return false;
      const a = cleanAvatar(avatar) || null, d = cleanPic(photo);
      conv.pic = { a: d ? null : a, d, v: Math.max(Date.now(), (conv.pic?.v || 0) + 1) };
      await this.sendGroupPic(conv);
      await this.save();
      return true;
    });
  }

  // --- renaming a conversation --------------------------------------------------------------------------
  // A group: by its creator, for everyone, as a "gname" message (newcomers get the name in their welcome).
  // A 1:1: a name of one's own for the other person, on this device only (the "label" an invitation had).
  canRename(conv) {
    if (!conv) return false;
    if (conv.kind !== "group") return true;
    return !conv.removed && !conv.left && !!conv.myPerson && conv.myPerson === this.creatorPerson(conv);
  }
  async renameConv(convId, name) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!this.canRename(conv)) return false;
      const n = nameStr(name, 60);
      if (conv.kind !== "group") {
        if (n && n !== conv.peerName) conv.label = n; else delete conv.label;
        await this.save();
        return true;
      }
      if (!n) return false;
      if (n === conv.name) return true;
      conv.name = n;
      conv.nameV = Math.max(Date.now(), (conv.nameV || 0) + 1);
      conv.messages.push(this.sysMsg("system.youRenamedGroup", { group: n }));
      await this._sendControl(conv, { t: "gname", n, v: conv.nameV });
      await this.save();
      return true;
    });
  }

  // --- avatar (emoji or photo) in every conversation ------------------------------------------------
  // The credential of a conversation keeps the avatar it was made with; a change travels as a "prof"
  // message in each conversation (the photo inline: no file server), sent again when someone joins.
  // People's latest profile overrides what their credential says.
  applyProfiles(conv) {
    const pic = (p) => (p.d ? `data:image/png;base64,${p.d}` : p.a || null);
    for (const p of conv.people || []) {
      const prof = p.me && this.me?.profV ? { a: this.me.avatar, d: this.me.photo } : conv.profiles?.[p.person];
      if (prof) p.avatar = pic(prof);
    }
    for (const m of Object.values(conv.memberByIndex || {})) {
      const prof = conv.profiles?.[m.person];
      if (prof) m.avatar = pic(prof);
    }
  }
  profKey(conv) { return `${this.me?.profV || 0}|${conv.people?.length || 0}`; }
  async sendProfile(conv) {
    if (!this.me?.profV || !conv || conv.removed || conv.left || conv.blocked || !this.convs.includes(conv)) return;
    const key = this.profKey(conv);
    if (conv.profKey === key) return;
    conv.profKey = key;
    await this._sendControl(conv, { t: "prof", a: this.me.avatar || null, d: this.me.photo || null, v: this.me.profV });
  }

  // After a membership change: new safety code (to compare again) and a line in the conversation.
  async applyState(conv, state, before) {
    conv.behindSince = null;
    const wasList = memberList(before), nowList = memberList(state);
    const wasKeys = new Set(wasList.map((m) => m.key)), nowKeys = new Set(nowList.map((m) => m.key));
    const addedL = nowList.filter((m) => !wasKeys.has(m.key)), goneL = wasList.filter((m) => !nowKeys.has(m.key));
    const added = addedL.filter((m) => !m.dev && !m.bot).map((m) => m.name), gone = goneL.filter((m) => !m.dev).map((m) => m.name);
    const codeBefore = conv.code;
    this.setState(conv, state);
    if (conv.code !== codeBefore) conv.verified = false;
    const mine = (m) => m.person.slice(0, 16) === conv.myPerson;
    for (const m of addedL.filter((m) => m.bot && !m.dev && conv.kind === "group")) conv.messages.push(this.sysMsg("system.botJoined", { name: m.name }, { bot: true }));
    for (const m of addedL.filter((m) => m.dev)) conv.messages.push(this.sysMsg(mine(m) ? "system.deviceAddedMe" : "system.deviceAdded", { name: m.name, device: m.dev }));
    for (const m of goneL.filter((m) => m.dev)) conv.messages.push(this.sysMsg(mine(m) ? "system.deviceRemovedMe" : "system.deviceRemoved", { name: m.name, device: m.dev }));
    if (added.length) {
      conv.messages.push(this.sysMsg("system.membersJoined", { n: added.length, names: added.join(", ") }, { moment: "joined" }));
      if (conv.kind === "group") try { this.onAlert(conv, "system.membersJoined", { n: added.length, names: added.join(", ") }); } catch (e) { console.warn(e); }
    }
    if (gone.length) conv.messages.push(this.sysMsg("system.membersLeft", { n: gone.length, names: gone.join(", ") }));
  }

  async onGroupMessage(conv, content) {
    let msg;
    try { msg = decode(mlsMessageDecoder, unb64(content)); } catch { return; }
    if (!msg) return;
    const state = this.loadState(conv);
    // Another group's message (junk a relay could send to fill the buffer below): dropped at once.
    const gid = msg.privateMessage?.groupId ?? msg.publicMessage?.content?.groupId;
    if (gid && hex(gid) !== hex(state.groupContext.groupId)) return;
    const epoch = msg.privateMessage?.epoch ?? msg.publicMessage?.content?.epoch;
    if (epoch != null && epoch > state.groupContext.epoch) {
      // From a later epoch: the commit that leads there has not arrived yet. Relays send what they stored
      // newest first, so a device that was closed while the group changed several times gets the latest
      // epochs before the commits that lead there: every one is kept (bounded, see bufferMessage), never
      // dropped, since it is marked as seen and would not come again.
      this.bufferMessage(conv, content, epoch);
      this.checkBehind(conv);
      return;
    }
    let res;
    try {
      // Only the group's admin (leaf 0, its creator, unless handed over) may change the group; proposals
      // are never used by this protocol.
      const admin = this.adminLeaf(conv);
      res = await processMessage({ context: this.csOf(state).ctx, state, message: msg, callback: (a) => (a.kind === "commit" && a.senderLeafIndex === admin ? "accept" : "reject") });
    } catch (e) {
      // A commit of the current epoch can arrive before the Update proposal it references:
      // keep it and retry after the next message of this conversation is processed.
      if (msg.privateMessage?.contentType === contentTypes.commit && epoch === state.groupContext.epoch) {
        this.bufferMessage(conv, content, epoch);
        return;
      }
      // Otherwise typically: sent before we joined the group, or an epoch older than the keys we keep.
      console.warn("undecryptable message ignored", conv.id, String(e.message || e));
      return;
    }
    // Not zeroed here: ts-mls still refers to some of these values in the keys it keeps for the past
    // epochs, and zeroing them made every late message (sent just before a commit) undecryptable. Only
    // what the state keeps is saved; the rest is left to the garbage collector.
    if (res.kind === "applicationMessage") {
      conv.stateBytes = encode(clientStateEncoder, res.newState);
      if (conv.blocked || conv.left) return; // blocked (a bot) or left: decrypted to keep the keys in step, never shown
      let sender = conv.memberByIndex?.[res.senderLeafIndex];
      if (epoch != null && epoch < state.groupContext.epoch) {
        // From a past epoch (kept a while for late messages): the leaf index is that epoch's, and the seat
        // may hold someone else now (a removed member's, taken by a newcomer). The sender is found by the
        // key that sat there then; no longer in the group, the message is dropped.
        const node = state.historicalReceiverData?.get(epoch)?.ratchetTree?.[res.senderLeafIndex * 2];
        const key = node?.nodeType === 1 ? hex(node.leaf.signaturePublicKey).slice(0, 16) : null;
        sender = key ? Object.values(conv.memberByIndex || {}).find((x) => x.key === key) : null;
        if (!sender) return;
      }
      let raw;
      try { raw = JSON.parse(td.decode(res.message)); } catch { return; }
      const now = Date.now();
      if (sender?.key && conv.kind === "group") conv.heard = Object.fromEntries(Object.entries({ ...(conv.heard || {}), [sender.key]: now }).sort((x, y) => y[1] - x[1]).slice(0, 300));
      const m = cleanPayload(raw, now);
      if (!m) return;
      // Strict ("online only"): the relay's timestamp is not authenticated (a relay can sign a stored event
      // again, later); the sender's, inside the encryption, is. Too old: never shown (2 minutes of clock skew).
      if (m.x && now - m.ts > (this.strictDeliveryMs ?? 20000) + 120000) return;
      if (m.t === "dm-invite" || m.t === "dm-stale") return this.onDm(conv, sender, m, res.newState);
      if (["react", "rcpt", "edit", "del", "press", "vote", "poll-close", "paid", "pay-close", "loc-update", "strict", "gone", "push", "call", "prof", "gpic", "gname", "rejoin"].includes(m.t)) return this.onMeta(conv, sender, m);
      if (POST_KINDS.includes(m.t)) return this.onPost(conv, sender, m, res.newState);
      // Ids are chosen by senders: de-duplicate per sender key, so nobody can shadow someone else's message.
      const uid = `${sender?.key || "?"}:${m.id}`;
      if (conv.messages.some((x) => x.uid === uid)) return;
      // Written on another of our own linked devices: shown as ours.
      const mine = sender?.person && sender.person === conv.myPerson;
      const base = { id: `${uid}`, uid, from: mine ? "me" : "peer", sender: sender?.name || "?", device: sender?.dev || undefined, ts: m.ts, receivedAt: now, ...(mine ? { status: "other-device" } : {}),
        ...(m.x ? { eph: { ttl: m.x, at: now } } : {}), ...(m.fw ? { fw: true } : {}) };
      if (m.t === "group-invite") conv.messages.push({ ...base, kind: "group-invite", g: m.g, inv: m.inv });
      else if (m.t === "file") conv.messages.push({ ...base, text: m.text, file: m.file, re: m.re });
      else if (m.t === "card") conv.messages.push({ ...base, text: m.text, buttons: m.buttons, re: m.re });
      else if (m.t === "poll") conv.messages.push({ ...base, poll: { q: m.q, opts: m.opts, multi: m.multi, votes: {}, closed: false } });
      else if (m.t === "loc") conv.messages.push({ ...base, loc: { lat: m.lat, lon: m.lon, acc: m.acc, until: m.until } });
      else if (m.t === "pay") {
        // Fake bank details fraud: someone who took over an account, or a look-alike, asks to be paid
        // elsewhere. A request from the same person with another IBAN than their previous one is flagged.
        const before = !mine && sender?.person ? this.lastPayIban(sender.person) : null;
        conv.messages.push({ ...base, pay: { amt: m.amt, cur: m.cur, iban: m.iban, name: m.name, why: m.why, paid: {},
          ...(sender?.person ? { pp: sender.person } : {}), ...(before && before !== m.iban ? { changed: before.slice(-4) } : {}) } });
      }
      else conv.messages.push({ ...base, text: m.text, re: m.re, ...(m.mn ? { mn: m.mn } : {}) });
      conv.messages.sort((a, b) => a.ts - b.ts);
      if (sender?.key) await this.replayEarly(conv, { k: sender.key, i: m.id });
      const added = conv.messages.find((y) => y.uid === uid);
      if (!mine && !added.deleted) { // deleted before it got here: nothing new to read
        conv.unread = (conv.unread || 0) + 1;
        if (conv.kind === "group" && m.mn?.includes(conv.myPerson)) { added.mentionsMe = true; conv.mentions = (conv.mentions || 0) + 1; }
        if (sender?.key) {
          added.acked = "d";
          this.queueReceipt(conv, "d", [{ k: sender.key, i: m.id }]);
        }
        try { this.onMessage(conv, added); } catch (e) { console.warn(e); }
      }
    } else if (res.kind === "proposal") {
      // This protocol never uses proposals; a pending one would block everybody from sending. Ignore it.
      return;
    } else {
      if (res.newState.groupActiveState?.kind === "removedFromGroup") {
        // Our own leaf replaced at our request: the Welcome on the control tag carries our new state.
        if (conv.rekeys?.length) return;
        conv.removed = true;
      }
      const handed = conv.removed ? null : await this.readHandOver(conv, state, res.newState, res.aad);
      if (handed) this.setAdmin(conv, handed.leaf, handed.cert);
      await this.applyState(conv, res.newState, state);
      if (handed) {
        const to = conv.memberByIndex?.[handed.leaf];
        if (this.isAdmin(conv)) { conv.messages.push(this.sysMsg("system.youAreAdmin", {})); this.becameAdmin(conv); }
        else conv.messages.push(this.sysMsg("system.adminChanged", { name: to?.name || "?" }));
        if (conv.role === "creator" && !this.isAdmin(conv)) conv.role = "member";
      }
      const buffered = this.takeBuffer(conv);
      for (const c of buffered) await this.onGroupMessage(conv, c);
      await this.afterEpochChange(conv);
    }
  }

  // Messages waiting for the commit that makes them readable, in epoch order (bufferEp: their epochs).
  // Bounded (200 messages, 2 MB): when full, the furthest epochs go first, so messages with a made-up
  // epoch far ahead (junk a relay could send) cannot push out the ones the next commits make readable.
  bufferMessage(conv, content, epoch) {
    if (conv.buffer?.includes(content)) return;
    const eps = conv.bufferEp?.length === conv.buffer?.length ? conv.bufferEp : (conv.buffer || []).map(() => 0);
    const items = (conv.buffer || []).map((c, i) => ({ c, e: eps[i] }));
    items.push({ c: content, e: Number(epoch ?? 0) });
    items.sort((a, b) => a.e - b.e); // stable: same epoch, arrival order
    const kept = [];
    let total = 0;
    for (const it of items) { if (kept.length >= 200 || total + it.c.length > 2e6) break; total += it.c.length; kept.push(it); }
    conv.buffer = kept.map((x) => x.c);
    conv.bufferEp = kept.map((x) => x.e);
  }
  takeBuffer(conv) {
    const b = conv.buffer || [];
    conv.buffer = [];
    conv.bufferEp = [];
    return b;
  }

  // --- sending --------------------------------------------------------------------------------
  async send(convId, text, { re, mn, fw } = {}) {
    const conv = this.convs.find((c) => c.id === convId);
    if (!conv) return;
    mn = cleanMentions(mn);
    // Shown at once ("sending"), without waiting for its turn in the queue (other messages, receipts).
    const local = { id: newId(), from: "me", ts: Date.now(), text, ...(re ? { re } : {}), ...(mn ? { mn } : {}), ...(fw ? { fw: true } : {}), status: "sending" };
    conv.messages.push(local);
    this.onChange();
    const r = await this.enqueue(async () => {
      try {
        await this.maintainKeys(conv);
        return await this._sendPayload(conv, { text, ...(re ? { re } : {}), ...(mn ? { mn } : {}), ...(fw ? { fw: true } : {}) }, {}, local);
      } catch (e) {
        local.status = "failed";
        await this.save();
        throw e;
      }
    });
    await r?.done; // resolves once a relay took it, or all answered (the queue itself does not wait for them)
  }

  // --- reactions, replies, receipts ----------------------------------------------------------
  // A message is referred to by its sender's leaf key and the id the sender gave it.
  myKey(conv) {
    return conv.memberByIndex?.[conv.myIndex]?.key;
  }
  refOf(conv, x) {
    if (!x || x.kind === "system" || x.kind === "group-invite" || x.kind === "dm-invite") return null;
    if (x.uid) { const [k, i] = x.uid.split(":"); return { k, i }; }
    if (x.from === "me") return { k: this.myKey(conv), i: x.id };
    if (x.via === "link") return { k: x.vk || conv.memberByIndex?.[0]?.key, i: x.id }; // first message, from the inviter (leaf 0, or vk)
    return null;
  }
  findByRef(conv, r) {
    return r && conv.messages.find((x) => { const y = this.refOf(conv, x); return y && y.k === r.k && y.i === r.i; });
  }

  // One reaction per person and message; the same emoji again removes it.
  async react(convId, msgId, emoji) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const target = conv?.messages.find((x) => x.id === msgId);
      const to = this.refOf(conv, target);
      if (!to || !REACTIONS.includes(emoji)) return;
      const e = target.reactions?.[emoji]?.includes(conv.myPerson) ? null : emoji;
      setReaction(target, conv.myPerson, e);
      await this.save();
      await this._sendControl(conv, { t: "react", to, e });
    });
  }

  // Relays send what they stored newest first: for a device that was closed, the deletion, edit or reaction
  // comes before the message (or the post) it is about. Kept, with who sent it, until that one arrives;
  // ignoring it would leave a deleted message readable. Bounded: 300 per conversation, 30 days.
  keepEarly(conv, sender, m, admin = false) {
    if (!sender?.key || !m.to?.k || conv.strict?.active) return; // strict: nothing that could hold content stays
    const now = Date.now();
    conv.early = [...(conv.early || []).filter((x) => now - x.at < 30 * 86400000), { m, admin, at: now, s: { key: sender.key, person: sender.person, name: sender.name } }].slice(-300);
  }
  async replayEarly(conv, ref) {
    const is = (x) => x.m.to.k === ref.k && x.m.to.i === ref.i;
    const found = (conv.early || []).filter(is);
    if (!found.length) return;
    conv.early = conv.early.filter((x) => !is(x));
    for (const { s, m, admin } of found.sort((a, b) => a.m.ts - b.m.ts)) {
      if (POST_KINDS.includes(m.t)) await this.onPost(conv, s, m, this.loadState(conv), admin);
      else this.onMeta(conv, s, m);
    }
  }

  // Reactions and receipts change existing messages: never a new message, never unread.
  onMeta(conv, sender, m) {
    const mine = sender?.person && sender.person === conv.myPerson;
    if (m.t === "prof") {
      if (!sender?.person) return;
      conv.profiles ||= {};
      if ((conv.profiles[sender.person]?.v || 0) >= m.v) return;
      conv.profiles[sender.person] = { a: m.a, d: m.d, v: m.v };
      this.applyProfiles(conv);
      // Changed on another of our devices: here too.
      if (mine && m.v > (this.me.profV || 0)) { this.me = { ...this.me, avatar: m.a, photo: m.d, profV: m.v }; this.store.set("me", this.me); }
      this.save();
      return;
    }
    if (m.t === "gpic") {
      // Only the person who created the group (any of their devices) sets its picture.
      if (conv.kind !== "group" || !sender?.person || sender.person !== this.creatorPerson(conv)) return;
      if ((conv.pic?.v || 0) >= m.v) return;
      conv.pic = { a: m.a, d: m.d, v: m.v };
      if (mine) conv.picKey = this.picKey(conv);
      this.save();
      return;
    }
    if (m.t === "gname") {
      // Like the picture: only the group's creator (any of their devices) renames it, for everyone.
      if (conv.kind !== "group" || !sender?.person || sender.person !== this.creatorPerson(conv)) return;
      if ((conv.nameV || 0) >= m.v) return;
      const was = conv.name;
      conv.name = m.n; conv.nameV = m.v;
      if (was !== m.n) conv.messages.push(mine ? this.sysMsg("system.youRenamedGroup", { group: m.n }) : this.sysMsg("system.groupRenamed", { name: sender.name, group: m.n }));
      this.save();
      return;
    }
    if (m.t === "strict") {
      if (conv.kind !== "direct" || !sender?.person) return;
      conv.strict ||= { me: false, peer: false, active: false, ttl: m.ttl };
      if (mine) conv.strict.me = m.on; else conv.strict.peer = m.on;
      if (m.on) conv.strict.ttl = m.ttl;
      this.strictChanged(conv, mine ? null : sender.name);
      return;
    }
    if (m.t === "rejoin") {
      if (!this.isAdmin(conv) || !sender?.key || sender.key === this.myKey(conv)) return;
      setTimeout(() => this.enqueue(() => this.onRejoin(conv, sender, m)).catch((e) => console.warn("rejoin", e)), 0);
      return;
    }
    if (m.t === "call") {
      if (!["direct", "group"].includes(conv.kind) || !sender?.key || sender.key === this.myKey(conv)) return;
      if (conv.kind === "direct" ? ["ring", "join", "here", "leave"].includes(m.k) || m.to : !["ring", "join", "here", "leave"].includes(m.k) && !m.to) return;
      setTimeout(() => { try { this.onCall?.(conv, sender, m, !!mine); } catch (e) { console.warn(e); } }, 0);
      return;
    }
    if (m.t === "push") {
      if (!sender?.key || sender.key === this.myKey(conv)) return;
      const targets = { ...(conv.pushTargets || {}) };
      if (m.p.off) delete targets[sender.key]; else targets[sender.key] = m.p;
      conv.pushTargets = targets;
      return;
    }
    if (m.t === "gone") {
      // The other side (or another of our devices) erased these: erase them here too.
      const refs = new Set(m.to.map((r) => `${r.k}:${r.i}`));
      const doomed = conv.messages.filter((x) => x.eph && refs.has(`${this.refOf(conv, x)?.k}:${this.refOf(conv, x)?.i}`));
      if (doomed.length) this.erase(conv, doomed, { tell: false });
      return;
    }
    if (m.t === "rcpt") {
      if (mine || conv.kind !== "direct") return;
      const rank = { d: 1, r: 2 };
      for (const r of m.to) {
        const t = this.findByRef(conv, r);
        if (t && t.from === "me" && (rank[t.delivery] || 0) < rank[m.s]) t.delivery = m.s;
        if (t?.eph && m.s === "r" && !t.eph.seen) t.eph.seen = Date.now();
        if (t && t.status === "undelivered") t.status = "sent";
      }
      return;
    }
    const t = this.findByRef(conv, m.to);
    if (!t && m.t !== "press") return this.keepEarly(conv, sender, m);
    if (m.t === "edit") {
      // Only the author edits (any of their devices).
      if (t && !t.deleted && this.isAuthor(conv, sender, m.to)) { t.text = m.text; t.buttons = m.buttons.length ? m.buttons : undefined; t.edited = true; }
      return;
    }
    if (m.t === "del") {
      if (!t || t.deleted || !this.isAuthor(conv, sender, m.to)) return;
      const gone = { ...t };
      if (t.file?.x) this.store.del?.(`file-${t.file.x}`);
      if (t.mentionsMe && conv.mentions) conv.mentions -= 1;
      tombstone(t);
      this.onErase?.([gone]);
      return;
    }
    if (m.t === "vote") {
      if (t?.poll && !t.poll.closed && sender?.person) setVotes(t.poll, sender.person, m.c);
      return;
    }
    if (m.t === "paid") {
      // Anyone but the requester (any of their devices); not once the request is closed.
      const author = t?.pay ? (t.from === "me" ? conv.myPerson : t.pay.pp) : null;
      if (!t?.pay || t.pay.st || !sender?.person || sender.person === author) return;
      const paid = { ...(t.pay.paid || {}) };
      if (m.on) paid[sender.person] = m.ts; else delete paid[sender.person];
      t.pay.paid = paid;
      return;
    }
    if (m.t === "pay-close") {
      if (t?.pay && sender?.key && m.to.k === sender.key) t.pay.st = m.st;
      return;
    }
    if (m.t === "poll-close" || m.t === "loc-update") {
      // Only the author: the reference must name the sender's own leaf key.
      if (!t || !sender?.key || m.to.k !== sender.key) return;
      if (m.t === "poll-close" && t.poll) t.poll.closed = true;
      if (m.t === "loc-update" && t.loc) {
        if (m.stop) t.loc.until = Math.min(t.loc.until || Date.now(), Date.now());
        else Object.assign(t.loc, { lat: m.lat, lon: m.lon, acc: m.acc, updated: Date.now() });
      }
      return;
    }
    if (m.t === "press") {
      // Only a button the message offers (a bot never receives data it did not put there itself).
      if (t && t.from === "me" && sender && !mine && (t.buttons || []).some(([, data]) => data === m.b)) {
        const ev = { conv, sender, message: t, data: m.b };
        setTimeout(() => { try { this.onPress(ev); } catch (e) { console.warn(e); } }, 0);
      }
      return;
    }
    if (t && sender?.person) setReaction(t, sender.person, m.e);
  }

  // Delivery ("d") and read ("r") receipts, 1:1 conversations only, gathered for a second.
  queueReceipt(conv, s, refs) {
    if (conv.kind !== "direct" || !refs.length) return;
    this.receipts ||= new Map();
    const q = this.receipts.get(conv.id) || { d: [], r: [], timer: null };
    q[s].push(...refs);
    if (!q.timer) q.timer = setTimeout(() => this.enqueue(async () => {
      this.receipts.delete(conv.id);
      const read = new Set(q.r.map((r) => `${r.k}:${r.i}`));
      const delivered = q.d.filter((r) => !read.has(`${r.k}:${r.i}`));
      if (q.r.length) await this._sendControl(conv, { t: "rcpt", s: "r", to: q.r.slice(0, 200) });
      if (delivered.length) await this._sendControl(conv, { t: "rcpt", s: "d", to: delivered.slice(0, 200) });
    }), 1200);
    this.receipts.set(conv.id, q);
  }

  // An MLS message that is not shown as a message (reaction, receipt).
  async _sendControl(conv, payload, { kind = KIND, ttl } = {}) {
    if (!conv || conv.removed) return;
    const m = { id: newId(), ts: Date.now(), ...payload };
    const state = this.loadState(conv);
    const res = await createApplicationMessage({ context: this.csOf(state).ctx, state, message: te.encode(JSON.stringify(m)) });
    res.consumed.forEach(zeroOutUint8Array);
    conv.stateBytes = encode(clientStateEncoder, res.newState);
    const evt = signEvent({ kind, ttl, tags: [["h", conv.tag]], content: b64(encode(mlsMessageEncoder, res.message)) });
    this.seen.add(evt.id);
    await this.save();
    // Not awaited: the queue must not wait for the slowest relay (up to 8 s) before the next message.
    // Each relay still receives the events in the order they were made (one connection per relay).
    // acks: settled by the first relay that takes it (or once all have refused or stayed silent), so that a
    // relay that is down does not leave a post on "Sending…". An object: awaiting this method waits for none.
    return { acks: this.pool.publishAny(evt) };
  }

  async _sendText(conv, text, existing = null) {
    return this._sendPayload(conv, { text }, {}, existing);
  }

  // Encrypts and publishes one application message. `local` is the entry shown in the conversation.
  async _sendPayload(conv, payload, extra = {}, existing = null) {
    const strict = conv.strict?.active;
    const m = { id: existing?.id || newId(), ts: existing?.ts || Date.now(), ...payload, ...(strict ? { x: conv.strict.ttl } : {}) };
    const state = this.loadState(conv);
    const res = await createApplicationMessage({ context: this.csOf(state).ctx, state, message: te.encode(JSON.stringify(m)) });
    res.consumed.forEach(zeroOutUint8Array);
    // Persist the advanced ratchet *before* publishing: never reuse a key after a crash.
    conv.stateBytes = encode(clientStateEncoder, res.newState);
    // Strict: an ephemeral event, never stored by relays; it only reaches a device that is online.
    const evt = signEvent({ kind: strict ? EPH_KIND : KIND, tags: [["h", conv.tag]], content: b64(encode(mlsMessageEncoder, res.message)) });
    const local = existing || { id: m.id, from: "me", ts: m.ts, text: payload.text, ...extra };
    if (strict) local.eph = { ttl: conv.strict.ttl, at: Date.now() };
    local.status = "sending";
    local.evt = evt.id;
    if (!existing) conv.messages.push(local);
    this.seen.add(evt.id);
    await this.save();
    // Published without holding the queue: the next message must not wait for the slowest relay (up
    // to 8 s). The ratchet is already saved; each relay still gets the events in order. Sent as soon as
    // one relay has it: a relay that is down delays neither the tick nor the other side's wake-up.
    const done = this.pool.publishAny(evt).then((acks) => this.enqueue(async () => {
      local.status = acks.some((a) => a.ok) ? "sent" : "failed";
      local.sentMs = Date.now() - m.ts;
      await this.save();
      if (local.status === "sent" && !strict) this.wakeOthers(conv);
      // Nothing is stored: without a delivery receipt soon, the other device was not online.
      if (strict && local.status === "sent") setTimeout(() => this.enqueue(async () => {
        if (local.delivery || local.status !== "sent" || !conv.messages.includes(local)) return;
        local.status = "undelivered";
        await this.save();
      }), this.strictDeliveryMs ?? 20000);
    }));
    return { local, done };
  }

  // --- calls (1:1 and small groups, WebRTC) ----------------------------------------------------------
  // Signalling travels inside the conversation (encrypted, signed by the sender's leaf key, so the
  // DTLS fingerprints in the session descriptions are authenticated: nobody can sit in the middle of
  // the media). The offer is kept by relays for 90 s only, so that a device woken by a notification
  // still finds it; answers and hang-ups are ephemeral events. Not in Tor mode: a direct connection
  // reveals each side's IP address to the other.
  async sendCall(convId, payload) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv || !["direct", "group"].includes(conv.kind) || conv.removed || conv.left || this.tor) return false;
      const msg = { t: "call", ...payload };
      if ((payload.k === "offer" && !payload.to) || payload.k === "ring") { await this._sendControl(conv, msg, { ttl: 90 }); this.wakeOthers(conv, { call: true }); }
      else if (payload.k === "here" || payload.k === "join") await this._sendControl(conv, msg, { ttl: 60 }); // found by those who open Echo later
      else await this._sendControl(conv, msg, { kind: EPH_KIND });
      return true;
    });
  }
  // A line in the conversation about a call (each side writes its own).
  async addCallLine(convId, key, params = {}) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv) return;
      conv.messages.push({ id: newId(), kind: "system", ts: Date.now(), key, params });
      await this.save();
      this.onChange();
    });
  }

  // --- notifications when the app is closed ----------------------------------------------------
  // A content-free wake-up to the other devices of the conversation that gave a push address. Not in
  // strict conversations (online-only: the other side is open, and the push services must not learn
  // when they talk) nor in Tor mode. At most one wake-up per device every 30 s.
  wakeOthers(conv, { call = false } = {}) {
    if (this.tor || conv.strict?.active || !conv.pushTargets) return;
    const members = new Set(Object.values(conv.memberByIndex || {}).map((m) => m.key));
    const mine = this.myKey(conv);
    this.lastWake ||= new Map();
    for (const [key, target] of Object.entries(conv.pushTargets)) {
      if (key === mine || !members.has(key)) continue;
      const id = `${conv.id}:${key}`;
      if (!call && Date.now() - (this.lastWake.get(id) || 0) < (this.wakeGapMs ?? 30000)) continue; // a call always wakes
      this.lastWake.set(id, Date.now());
      sendWake(target, { call }).then((ok) => this.onWake?.(ok, key), () => this.onWake?.(false, key));
    }
  }
  // This device's push address (null: notifications off). Given to every conversation that does not
  // have it yet; "off" withdraws it.
  async setPushTarget(target) {
    return this.enqueue(async () => {
      this.pushTarget = target;
      await this.store.set("pushTarget", target);
      for (const c of this.convs) await this.announcePush(c);
      await this.save();
    });
  }
  async announcePush(conv) {
    if (!conv || conv.removed || conv.left || conv.people?.some((p) => p.bot && !p.me) || !conv.stateBytes) return;
    const t = this.pushTarget;
    const id = t ? `${t.e}|${t.vp}|${t.via || ""}` : "off";
    if (conv.pushAnnounced === id || (!t && !conv.pushAnnounced)) return;
    await this._sendControl(conv, t ? { t: "push", p: t } : { t: "push", p: { off: true } });
    conv.pushAnnounced = id;
  }

  // Strict conversations: send a message again (the other device was offline).
  async resend(convId, msgId) {
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      const m = conv?.messages.find((x) => x.id === msgId && x.from === "me" && ["undelivered", "failed"].includes(x.status));
      if (!m || m.file || m.poll || m.loc || !m.text) return;
      await this._sendPayload(conv, { text: m.text, ...(m.re ? { re: m.re } : {}), ...(m.mn ? { mn: m.mn } : {}) }, {}, m);
    });
  }

  // --- strict privacy mode (1:1 only) -------------------------------------------------------------
  // Turned on when both people asked for it, off when both asked: never changed by one side alone.
  // While on: messages are ephemeral relay events (nothing stored), and every message disappears on
  // every device of both people a while after it was displayed; then the conversation keys are renewed.
  async setStrict(convId, on, ttl = null) { // no ttl: keep the one proposed (accepting a request)
    return this.enqueue(async () => {
      const conv = this.convs.find((c) => c.id === convId);
      if (!conv || conv.kind !== "direct" || conv.removed || conv.people?.some((p) => p.bot)) return;
      conv.strict ||= { me: false, peer: false, active: false, ttl: 300 };
      conv.strict.me = on;
      if (on && EPHEMERAL_TTLS.includes(ttl)) conv.strict.ttl = ttl;
      this.strictChanged(conv, null);
      await this.save();
      await this._sendControl(conv, { t: "strict", on, ttl: conv.strict.ttl });
    });
  }
  strictChanged(conv, peerName) {
    const s = conv.strict;
    const add = (key, params = {}) => conv.messages.push({ id: newId(), kind: "system", ts: Date.now(), key, params });
    const minutes = Math.round(s.ttl / 60);
    if (s.me && s.peer && !s.active) { s.active = true; add("strict.nowOn", { n: minutes }); }
    else if (!s.me && !s.peer && s.active) { s.active = false; add("strict.nowOff"); }
    else if (peerName && s.peer && !s.me && !s.active) add("strict.askedOn", { name: peerName, n: minutes });
    else if (peerName && !s.peer && s.me && s.active) add("strict.askedOff", { name: peerName });
    else if (s.active && s.me && s.peer) add("strict.timer.changed", { n: minutes });
  }

  // Erase ephemeral messages here; tell the other devices (theirs and ours) to erase them too, then
  // renew the keys so that a copy kept somewhere can no longer be decrypted.
  erase(conv, doomed, { tell = true } = {}) {
    const refs = doomed.map((x) => this.refOf(conv, x)).filter((r) => r?.k);
    conv.messages = conv.messages.filter((x) => !doomed.includes(x));
    for (const x of doomed) if (x.file?.x) this.store.del?.(`file-${x.file.x}`);
    this.onErase?.(doomed);
    if (tell && refs.length) this._sendControl(conv, { t: "gone", to: refs });
    conv.keysRefreshed = 1; // long ago: the next maintenance renews the keys now
    this.enqueue(() => this.maintainKeys(conv));
    this.save();
    this.onChange();
  }
  async sweepEphemeral() {
    const now = Date.now();
    let purged = false;
    for (const conv of this.convs) {
      const doomed = conv.messages.filter((x) => x.eph && (
        x.eph.seen ? now > x.eph.seen + x.eph.ttl * (this.ephUnitMs ?? 1000) : now > x.eph.at + EPH_MAX_MS));
      if (doomed.length) this.erase(conv, doomed);
      if (now - (conv.keysPurged || 0) >= (this.keyPurgeEveryMs ?? 30000) && this.purgeStrictKeys(conv, now)) purged = true;
    }
    if (purged) await this.save();
  }

  // Strict conversations: drop the keys kept for messages that have not arrived, once they have waited
  // STRICT_KEEP_KEYS_MS on this device (timed from when this device first saw them kept, so a device that
  // comes back and receives a burst out of order still reads it). Also for a while after strict mode is
  // turned off, for the keys kept while it was on. Runs in the queue, like message processing.
  purgeStrictKeys(conv, now = Date.now()) {
    const keep = this.strictKeepKeysMs ?? STRICT_KEEP_KEYS_MS;
    if (!conv.stateBytes || conv.removed || conv.left) return false;
    if (conv.strict?.active) conv.strict.purgeUntil = now + 2 * keep;
    else if (!(conv.strict?.purgeUntil > now)) { delete conv.keyClock; return false; }
    conv.keysPurged = now;
    const state = this.loadState(conv);
    const was = conv.keyClock || {}, clock = {};
    let changed = false;
    const expired = (id) => { clock[id] = was[id] ?? now; return now - clock[id] >= keep; };
    const ratchets = (tree, prefix) => {
      for (const [node, leaf] of Object.entries(tree?.leafNodes || {})) {
        for (const kind of ["application", "handshake"]) {
          const unused = leaf?.[kind]?.unusedGenerations || {};
          for (const gen of Object.keys(unused)) {
            if (expired(`${prefix}:${node}:${kind[0]}:${gen}`)) { delete unused[gen]; delete clock[`${prefix}:${node}:${kind[0]}:${gen}`]; changed = true; }
          }
        }
      }
    };
    ratchets(state.secretTree, `g${state.groupContext.epoch}`);
    for (const epoch of [...(state.historicalReceiverData?.keys() || [])]) {
      if (expired(`e${epoch}`)) { state.historicalReceiverData.delete(epoch); delete clock[`e${epoch}`]; changed = true; }
    }
    conv.keyClock = clock;
    if (changed) conv.stateBytes = encode(clientStateEncoder, state);
    return changed;
  }

  // Attachment: encrypted and uploaded first (slow, outside the queue), then announced through MLS
  // with its key. `prepared` = { bytes, name, mime, w, h, thumb } from media.prepareFile().
  async sendFile(convId, prepared, caption = "", { fw = false } = {}) {
    const conv = this.convs.find((c) => c.id === convId);
    if (this.tor && !this.torProxied) { this.onNotice(this.t("tor.filesOff")); return; }
    const { bytes, ...info } = prepared; // info.preview: a blob: URL of the photo, shown while it uploads
    const local = { id: newId(), from: "me", ts: Date.now(), text: caption, file: { ...info, size: bytes.length }, status: "uploading", ...(fw ? { fw: true } : {}) };
    conv.messages.push(local); // on screen at once, even while other work waits in the queue
    this.onChange();
    await this.enqueue(() => this.save());
    return this._upload(conv, local, bytes, info, caption);
  }

  // Uploads, then sends. Failed: the bytes are kept (pending-<id>) so "Not sent, tap to try again" works.
  async _upload(conv, local, bytes, info, caption) {
    let meta, last = 0;
    const onProgress = (sent, total) => {
      local.progress = total ? sent / total : 0;
      if (Date.now() - last > 400) { last = Date.now(); this.onChange(); }
    };
    try {
      meta = await encryptAndUpload(bytes, info, { onProgress });
    } catch (e) {
      const { preview, ...keep } = info;
      await this.store.set(`pending-${local.id}`, { bytes, info: keep, caption });
      await this.enqueue(async () => { local.status = "failed"; local.error = errMsg(e); delete local.progress; delete local.file.preview; await this.save(); });
      this.onNotice(errMsg(e));
      return;
    }
    await this.store.set(`file-${meta.x}`, bytes); // our own copy, shown without downloading
    await this.store.del(`pending-${local.id}`);
    delete local.progress;
    local.file = meta;
    await this.enqueue(() => this._sendPayload(conv, { t: "file", text: caption, file: meta, ...(local.fw ? { fw: true } : {}) }, {}, local));
  }

  uploadFile(bytes, info) { return encryptAndUpload(bytes, info); } // tests replace it: no file server there

  // "Not sent, tap to try again" on a photo, video or file whose upload failed.
  async retryFile(convId, msgId) {
    const conv = this.convs.find((c) => c.id === convId);
    const local = conv?.messages.find((x) => x.id === msgId && x.from === "me" && x.status === "failed" && x.file && !x.file.x);
    if (!local) return false;
    const kept = await this.store.get(`pending-${local.id}`);
    if (!kept?.bytes) return false;
    local.status = "uploading"; delete local.error;
    this.onChange();
    await this._upload(conv, local, kept.bytes, kept.info, kept.caption);
    return true;
  }

  // Decrypted bytes of an attachment, from the local cache or the servers.
  async loadFile(meta) {
    const cached = await this.store.get(`file-${meta.x}`);
    if (cached) return cached;
    const bytes = await downloadAndDecrypt(meta);
    await this.store.set(`file-${meta.x}`, bytes);
    return bytes;
  }

  // First message(s): the one carried by the link is already delivered; queued ones go through MLS now.
  async flushOutbox(conv, outbox = []) {
    for (const m of outbox) {
      if (conv.messages.some((x) => x.id === m.id)) continue;
      conv.messages.push(m);
      conv.messages.sort((a, b) => a.ts - b.ts);
      if (m.status === "queued") await this._sendText(conv, m.text, m);
    }
  }

  async markVerified(convId) {
    const c = this.convs.find((c) => c.id === convId);
    c.verified = true;
    await this.save();
  }

  // The conversation is on screen: unread count to zero, read receipts for what was not acknowledged yet.
  async markRead(convId) {
    const c = this.convs.find((c) => c.id === convId);
    if (!c) return;
    const refs = [];
    let started = false;
    for (const m of c.messages) if (m.eph && !m.eph.seen && m.from === "peer") { m.eph.seen = Date.now(); started = true; }
    if (started) await this.save();
    for (const m of c.messages) {
      if (m.from !== "peer" || m.acked === "r" || m.kind === "system" || m.kind === "group-invite" || m.kind === "dm-invite") continue;
      const r = this.refOf(c, m);
      if (r?.k) { refs.push(r); m.acked = "r"; }
    }
    if (c.unread || c.mentions || refs.length) { c.unread = 0; c.mentions = 0; await this.save(); }
    if (refs.length && this.prefs.readReceipts !== false) this.queueReceipt(c, "r", refs); // setting: do not tell when I read
  }

  async markInviteAccepted(convId, msgId) {
    const c = this.convs.find((c) => c.id === convId);
    const m = c?.messages.find((m) => m.id === msgId);
    if (m) { m.accepted = true; await this.save(); }
  }
}

Object.assign(Client.prototype, postMethods); // posts in groups: posts.js
