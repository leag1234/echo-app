// Moving from the phone's browser to the Echo app (Android), with nothing for the person to do.
//
// "Install the app" in the browser: the browser seals its whole state (profile, conversations with their
// keys and history, invitations) under a fresh key and writes it, with the key, into the APK it downloads
// (above 3 MB, the sealed state goes to the file servers, media.js, and the APK says where): an ID-value pair in the APK Signing Block, which
// the v2/v3 signatures do not cover (the APK stays valid, nothing is re-signed, the server never sees the
// key). At its first launch the app reads that pair from its own APK (MainActivity.transferMark), takes
// the state, and says on the relays that it did. From the tap on, the browser keeps still (Client.pause):
// one copy only goes on, as MLS requires.
// One use: before taking it, the app looks on the relays for "taken" or "cancelled"; valid 24 hours.
// After taking it, the app refreshes its keys in every conversation (post-compromise security), so the
// copy left in the APK file opens nothing new.
import { Pool, signEvent } from "./nostr.js";
import { encryptAndUpload, downloadAndDecrypt } from "./media.js";

export const MARK_ID = 0x45434830; // "ECH0"
export const TRANSFER_TTL_MS = 24 * 3600e3;
const KEYS = ["me", "invites", "joins", "convs", "links", "seen", "prefs", "botChecks"];
const MAGIC = "APK Sig Block 42";
const te = new TextEncoder();
const td = new TextDecoder();
const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
// JSON with byte arrays, as in store.js.
const serialize = (v) => te.encode(JSON.stringify(v, (k, x) => (x instanceof Uint8Array ? { __u8: b64(x) } : x)));
const deserialize = (u8) => JSON.parse(td.decode(u8), (k, x) => (x && typeof x === "object" && typeof x.__u8 === "string" && Object.keys(x).length === 1 ? unb64(x.__u8) : x));
const keyedError = (message, key) => Object.assign(new Error(message), { key });

// --- the APK Signing Block ----------------------------------------------------------------------
function signingBlock(u8) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 22 - 65535); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a zip");
  const cd = dv.getUint32(eocd + 16, true);
  if (td.decode(u8.subarray(cd - 16, cd)) !== MAGIC) throw new Error("no APK signing block");
  const size = Number(dv.getBigUint64(cd - 24, true));
  const start = cd - size - 8;
  if (Number(dv.getBigUint64(start, true)) !== size) throw new Error("bad APK signing block");
  const pairs = [];
  for (let p = start + 8; p < cd - 24;) {
    const len = Number(dv.getBigUint64(p, true));
    pairs.push({ id: dv.getUint32(p + 8, true), value: u8.subarray(p + 12, p + 8 + len) });
    p += 8 + len;
  }
  return { dv, eocd, cd, start, pairs };
}

// The APK with our pair added (an earlier one replaced; the verity padding pair dropped, as it only
// aligns the block for fs-verity, which a downloaded APK does not use).
export function markApk(apk, text) {
  const u8 = new Uint8Array(apk);
  const { eocd, cd, start, pairs } = signingBlock(u8);
  const kept = pairs.filter((p) => p.id !== MARK_ID && p.id !== 0x42726577);
  kept.push({ id: MARK_ID, value: te.encode(text) });
  const bodyLen = kept.reduce((n, p) => n + 12 + p.value.length, 0);
  const size = bodyLen + 8 + 16;
  const block = new Uint8Array(8 + size);
  const bv = new DataView(block.buffer);
  bv.setBigUint64(0, BigInt(size), true);
  let o = 8;
  for (const p of kept) { bv.setBigUint64(o, BigInt(p.value.length + 4), true); bv.setUint32(o + 8, p.id, true); block.set(p.value, o + 12); o += 12 + p.value.length; }
  bv.setBigUint64(o, BigInt(size), true);
  block.set(te.encode(MAGIC), o + 8);
  const out = new Uint8Array(start + block.length + (u8.length - cd));
  out.set(u8.subarray(0, start), 0);
  out.set(block, start);
  out.set(u8.subarray(cd), start + block.length);
  const delta = block.length - (cd - start);
  new DataView(out.buffer).setUint32(eocd + delta + 16, cd + delta, true); // where the central directory now starts
  return out;
}

export function readMark(apk) {
  try { const p = signingBlock(new Uint8Array(apk)).pairs.find((x) => x.id === MARK_ID); return p ? td.decode(p.value) : null; } catch { return null; }
}

// --- "taken" and "cancelled", on the relays --------------------------------------------------------
const stateTag = async (seed, what) => hex(await crypto.subtle.digest("SHA-256", te.encode(`echo-transfer|${what}|${seed}`))).slice(0, 32);

async function announce(relays, seed, what) {
  const pool = new Pool(relays, {});
  pool.start();
  try {
    const acks = await Promise.race([pool.publishAny(signEvent({ tags: [["h", await stateTag(seed, what)]], content: "", ttl: 7 * 86400 })), new Promise((r) => setTimeout(() => r([]), 8000))]);
    await new Promise((r) => setTimeout(r, 500)); // let the other relays have it too
    return acks.some((a) => a.ok);
  } finally { pool.close(); }
}

// "taken", "cancelled" or null (nothing found, or no relay answered in time).
export async function transferState(relays, seed, ms = 5000) {
  const tags = { [await stateTag(seed, "taken")]: "taken", [await stateTag(seed, "cancelled")]: "cancelled" };
  let found = null, eose = 0;
  return new Promise((resolve) => {
    const pool = new Pool(relays, {
      onEvent: (evt) => { const h = evt.tags.find((t) => t[0] === "h")?.[1]; if (tags[h]) { found = tags[h] === "taken" ? "taken" : found || "cancelled"; } },
      onEose: () => { if (++eose >= relays.length) finish(); },
    });
    const finish = () => { clearTimeout(timer); pool.close(); resolve(found); };
    const timer = setTimeout(finish, ms);
    pool.start();
    pool.subscribe("transfer", [{ "#h": Object.keys(tags) }]);
  });
}

// --- browser side ----------------------------------------------------------------------------------
// Seals the state and puts it on the file servers. Returns the text to write into the APK.
const INLINE_MAX = 3 * 1024 * 1024;
export async function createTransfer(store, { next = "", web = "" } = {}) {
  const data = {};
  for (const k of KEYS) { const v = await store.get(k); if (v !== undefined) data[k] = v; }
  const bytes = serialize({ v: 1, data });
  let where;
  if (bytes.length <= INLINE_MAX) { // in the APK itself: nothing to upload, nothing that can fail
    const key = crypto.getRandomValues(new Uint8Array(32)), iv = crypto.getRandomValues(new Uint8Array(12));
    const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
    where = { d: { k: b64(key), iv: b64(iv), ct: b64(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, bytes))) } };
  } else {
    const meta = await encryptAndUpload(bytes, { name: "transfer" });
    where = { m: { x: meta.x, k: meta.k, iv: meta.iv, urls: meta.urls, size: meta.size } };
  }
  const seed = b64(crypto.getRandomValues(new Uint8Array(16)));
  const created = Date.now();
  // w: "old" when made on Echo's previous address (the app asks that browser to confirm, see main.js).
  const mark = JSON.stringify({ v: 1, s: seed, c: created, n: String(next || "").slice(0, 20), ...(web === "old" ? { w: "old" } : {}), ...where });
  return { mark, transfer: { seed, created, status: "pending", mark } };
}
export const cancelTransfer = (relays, seed) => announce(relays, seed, "cancelled");

// --- app side --------------------------------------------------------------------------------------
// Takes the state written in the APK into this (empty) store. Returns { next } (where the person was going).
export async function takeTransfer(store, markText, relays) {
  let mark;
  try { mark = JSON.parse(markText); } catch { throw keyedError("Unreadable transfer.", "transfer.unreadable"); }
  if (mark?.v !== 1 || typeof mark.s !== "string" || !(mark.m?.x || mark.d?.ct)) throw keyedError("Unreadable transfer.", "transfer.unreadable");
  if (!(Date.now() - mark.c < TRANSFER_TTL_MS)) throw keyedError("This transfer has expired.", "transfer.expired");
  const state = await transferState(relays, mark.s);
  if (state === "taken") throw keyedError("These conversations were already taken.", "transfer.taken");
  if (state === "cancelled") throw keyedError("This transfer was cancelled in the browser.", "transfer.cancelled");
  let bundle;
  try {
    if (mark.d) {
      const k = await crypto.subtle.importKey("raw", unb64(mark.d.k), "AES-GCM", false, ["decrypt"]);
      bundle = deserialize(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(mark.d.iv) }, k, unb64(mark.d.ct))));
    } else bundle = deserialize(await downloadAndDecrypt(mark.m));
  } catch (e) { if (e?.key) throw e; throw keyedError("Unreadable transfer.", "transfer.unreadable"); }
  if (bundle?.v !== 1 || !bundle.data?.me) throw keyedError("Unreadable transfer.", "transfer.unreadable");
  const d = bundle.data;
  // What belongs to the browser stays there: contacts (the app has the phone's own), Tor mode.
  if (d.prefs) { delete d.prefs.contacts; delete d.prefs.contactsAsked; delete d.prefs.tor; }
  for (const c of d.convs || []) c.keysRefreshed = 1; // long ago: new keys at once in every conversation
  for (const k of KEYS) if (d[k] !== undefined) await store.set(k, d[k]);
  await store.set("transferIn", { next: mark.n || "", at: Date.now() });
  await announce(relays, mark.s, "taken");
  return { next: mark.n || "" };
}
