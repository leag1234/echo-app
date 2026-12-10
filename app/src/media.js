// Encrypted attachments on public Blossom servers (BUD-01/02), no account.
//
// The file is encrypted with a fresh AES-256-GCM key, the ciphertext is uploaded (signed by a
// throw-away Nostr key) to several servers in parallel, and only {hash, key, urls, thumbnail}
// travels inside the MLS conversation. Servers see an opaque blob, its size, time and IP.
// Blobs are content-addressed: any server holding the same SHA-256 can serve it.
import { signEvent } from "./nostr.js";

// Measured 6 Dec 2026: the only 2 of 14 public servers accepting anonymous, opaque uploads from a browser.
// Errors shown to the user: English message, plus a translation key the app uses (main.js errText).
const keyedError = (message, key, params) => Object.assign(new Error(message), { key, params });
export const BLOSSOM_SERVERS = ["https://nostr.download", "https://blossom.yakihonne.com"];
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256hex = async (u8) => hex(await crypto.subtle.digest("SHA-256", u8));
const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function authHeader(x) {
  const evt = signEvent({ kind: 24242, content: "Upload", tags: [["t", "upload"], ["x", x], ["expiration", String(Math.floor(Date.now() / 1000) + 600)]] });
  return "Nostr " + btoa(JSON.stringify(evt));
}

// No fixed time limit (a video on a slow line takes minutes): it gives up only when nothing has moved for
// STALL_MS. onProgress(sent, total) while the bytes go (browsers: XMLHttpRequest; elsewhere: fetch).
const STALL_MS = 45000;
const host = (server) => server.replace(/^https?:\/\//, "");
function uploadTo(server, body, x, onProgress) {
  const done = (status, text, reason) => {
    if (status < 200 || status >= 300) throw new Error(`${host(server)}: ${status} ${reason || ""}`.trim());
    const desc = JSON.parse(text || "{}");
    if (desc.sha256 && desc.sha256 !== x) throw new Error(`${host(server)}: wrong hash`);
    return desc.url || `${server}/${x}`;
  };
  if (typeof XMLHttpRequest === "undefined") {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), STALL_MS + body.length / 20); // ≥ 20 kB/s
    return fetch(`${server}/upload`, { method: "PUT", body, signal: ctl.signal, referrerPolicy: "no-referrer", credentials: "omit", headers: { Authorization: authHeader(x), "Content-Type": "application/octet-stream" } })
      .then(async (res) => done(res.status, await res.text(), res.headers.get("X-Reason")))
      .catch((e) => { throw e.name === "AbortError" ? new Error(`${host(server)}: too slow`) : e; })
      .finally(() => clearTimeout(timer));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let stall;
    const watch = () => { clearTimeout(stall); stall = setTimeout(() => { xhr.abort(); reject(new Error(`${host(server)}: stalled`)); }, STALL_MS); };
    xhr.open("PUT", `${server}/upload`);
    xhr.setRequestHeader("Authorization", authHeader(x));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) => { watch(); onProgress?.(e.loaded, e.total || body.length); };
    xhr.onload = () => { clearTimeout(stall); try { resolve(done(xhr.status, xhr.responseText, xhr.getResponseHeader("X-Reason"))); } catch (e) { reject(e); } };
    xhr.onerror = () => { clearTimeout(stall); reject(new Error(`${host(server)}: network error`)); };
    watch();
    xhr.send(body);
  });
}

// Returns the metadata to put in the MLS message. Throws if no server took the file.
const BIG = 1024 * 1024;
export async function encryptAndUpload(bytes, { name, mime, w, h, thumb, dur, voice } = {}, { onProgress } = {}) {
  if (bytes.length > MAX_FILE_BYTES) throw keyedError(`File too large (max ${MAX_FILE_BYTES / 1048576} MB).`, "error.fileTooBig", { mb: MAX_FILE_BYTES / 1048576 });
  const key = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const k = await crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, k, bytes));
  const x = await sha256hex(ct);
  const meta = (urls) => ({ x, k: b64(key), iv: b64(iv), urls, size: bytes.length, name: name || "file", mime: mime || "application/octet-stream", w, h, thumb, dur, voice: voice || undefined });
  // A big file (a video) goes to one server at a time, the next only if it failed: sending it to every
  // server at once would multiply what goes over a phone's line.
  if (ct.length > BIG) {
    const errors = [];
    for (const s of BLOSSOM_SERVERS) {
      try { return meta([await uploadTo(s, ct, x, onProgress)]); } catch (e) { errors.push(e.message); onProgress?.(0, ct.length); }
    }
    const details = errors.join("; ");
    throw keyedError(`No file server accepted the upload (${details}).`, "error.uploadFailed", { details });
  }
  // A small one: copies on every server for redundancy, but do not wait for a slow one: as soon as one
  // server has the file, give the others 3 more seconds. Blobs are content-addressed, so a late copy still serves.
  const results = BLOSSOM_SERVERS.map(() => ({ status: "pending" }));
  const uploads = BLOSSOM_SERVERS.map((s, i) => uploadTo(s, ct, x, i === 0 ? onProgress : null).then(
    (value) => { results[i] = { status: "fulfilled", value }; },
    (reason) => { results[i] = { status: "rejected", reason }; }));
  const all = Promise.all(uploads);
  const first = new Promise((resolve) => uploads.forEach((u, i) => u.then(() => results[i].status === "fulfilled" && resolve())));
  await Promise.race([all, first.then(() => Promise.race([all, new Promise((r) => setTimeout(r, 3000))]))]);
  const urls = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!urls.length) {
    const details = results.map((r) => r.reason?.message || "timeout").join("; ");
    throw keyedError(`No file server accepted the upload (${details}).`, "error.uploadFailed", { details });
  }
  return meta(urls);
}

// Never read more than announced: a server cannot make us download an unbounded body.
async function readCapped(res, max) {
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { reader.cancel(); throw new Error("size differs from the announced one"); }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// Fetches from the listed URLs, then from known servers by hash; checks the hash before decrypting.
export async function downloadAndDecrypt(meta) {
  const candidates = [...new Set([...(meta.urls || []), ...BLOSSOM_SERVERS.map((s) => `${s}/${meta.x}`)])];
  let lastErr;
  for (const url of candidates) {
    try {
      const res = await fetch(url, { referrerPolicy: "no-referrer", credentials: "omit" });
      if (!res.ok) throw new Error(`${res.status}`);
      const ct = await readCapped(res, (meta.size || MAX_FILE_BYTES) + 16); // + GCM tag
      if ((await sha256hex(ct)) !== meta.x) throw new Error("hash mismatch");
      const k = await crypto.subtle.importKey("raw", unb64(meta.k), "AES-GCM", false, ["decrypt"]);
      return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(meta.iv) }, k, ct));
    } catch (e) { lastErr = e; }
  }
  const details = lastErr?.message || "no source";
  throw keyedError(`File not found or tampered with (${details}).`, "error.downloadFailed", { details });
}

// Photos: downscale before sending (a phone photo is 3-8 MB) and make a tiny inline thumbnail.
async function drawScaled(bitmap, maxSide, type, quality) {
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale)), h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  canvas.getContext("2d").drawImage(bitmap, 0, 0, w, h);
  const blob = await new Promise((r) => canvas.toBlob(r, type, quality));
  return { blob, w, h };
}

export async function prepareFile(file) {
  if (file.type.startsWith("image/") && !file.type.includes("gif") && !file.type.includes("svg")) {
    const bitmap = await createImageBitmap(file);
    const full = await drawScaled(bitmap, 1600, "image/jpeg", 0.82);
    const small = await drawScaled(bitmap, 160, "image/jpeg", 0.5);
    const thumb = `data:image/jpeg;base64,${b64(new Uint8Array(await small.blob.arrayBuffer()))}`;
    bitmap.close?.();
    return { bytes: new Uint8Array(await full.blob.arrayBuffer()), name: file.name.replace(/\.\w+$/, "") + ".jpg", mime: "image/jpeg", w: full.w, h: full.h, thumb };
  }
  return { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name, mime: file.type || "application/octet-stream" };
}
