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
    if (status < 200 || status >= 300) throw Object.assign(new Error(`${host(server)}: ${status} ${reason || ""}`.trim()), { final: status < 500 });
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
// The network often comes back a few seconds late (Echo back to the front, a switch between Wi-Fi and mobile
// data): what failed for that reason is tried again, for retryMs from the start, before the error shows.
// A server's refusal (4xx) is not tried again.
const BIG = 1024 * 1024;
export const UPLOAD_RETRY = { ms: 45000, waits: [2000, 5000, 10000, 15000] };
export async function encryptAndUpload(bytes, info = {}, { onProgress, retryMs = UPLOAD_RETRY.ms } = {}) {
  if (bytes.length > MAX_FILE_BYTES) throw keyedError(`File too large (max ${MAX_FILE_BYTES / 1048576} MB).`, "error.fileTooBig", { mb: MAX_FILE_BYTES / 1048576 });
  const t0 = Date.now();
  for (let i = 0; ; i++) {
    try { return await encryptAndUploadOnce(bytes, info, { onProgress }); } catch (e) {
      const left = retryMs - (Date.now() - t0);
      if (e.final || left < 1000) throw e;
      const wait = Math.min(UPLOAD_RETRY.waits[Math.min(i, UPLOAD_RETRY.waits.length - 1)], left); // the last try at retryMs
      onProgress?.(0, 1);
      await new Promise((ok) => { // sooner if the system says the network is back
        const done = () => { clearTimeout(timer); globalThis.removeEventListener?.("online", done); ok(); };
        const timer = setTimeout(done, wait);
        globalThis.addEventListener?.("online", done);
      });
    }
  }
}
async function encryptAndUploadOnce(bytes, { name, mime, w, h, thumb, dur, voice } = {}, { onProgress } = {}) {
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
      try { return meta([await uploadTo(s, ct, x, onProgress)]); } catch (e) { errors.push(e); onProgress?.(0, ct.length); }
    }
    const details = errors.map((e) => e.message).join("; ");
    throw Object.assign(keyedError(`No file server accepted the upload (${details}).`, "error.uploadFailed", { details }), { final: errors.every((e) => e.final) });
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
    throw Object.assign(keyedError(`No file server accepted the upload (${details}).`, "error.uploadFailed", { details }), { final: results.every((r) => r.reason?.final) });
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
      // The very file announced: if the key does not open it, no other copy will (no more downloads).
      const k = await crypto.subtle.importKey("raw", unb64(meta.k), "AES-GCM", false, ["decrypt"]);
      try { return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(meta.iv) }, k, ct)); } catch { lastErr = new Error("wrong key"); break; }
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

// --- profile photo ----------------------------------------------------------------------------------
// A photo as one's avatar, small enough to travel inside a message (no file server): the centre square,
// halved step by step down to 64 px, 16 colours (median cut, then a few k-means rounds), a palette PNG.
// 64 px if it fits in AVATAR_MAX_BYTES, else 56, else 48 (always fits in tests). Returns base64.
export const AVATAR_MAX_BYTES = 1536;
function avatarSquare(bitmap, size) {
  const s = Math.min(bitmap.width, bitmap.height);
  let c = document.createElement("canvas"); c.width = c.height = s;
  c.getContext("2d").drawImage(bitmap, (bitmap.width - s) / 2, (bitmap.height - s) / 2, s, s, 0, 0, s, s);
  while (c.width / 2 >= size) { // each halving averages 2×2 pixels: clean, little noise to encode
    const n = document.createElement("canvas"); n.width = n.height = Math.round(c.width / 2);
    const x = n.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(c, 0, 0, n.width, n.height); c = n;
  }
  const n = document.createElement("canvas"); n.width = n.height = size;
  const x = n.getContext("2d"); x.imageSmoothingQuality = "high"; x.drawImage(c, 0, 0, size, size);
  return x.getImageData(0, 0, size, size).data;
}
function quantize16(rgba) {
  const W = [0.30, 0.59, 0.11].map(Math.sqrt), n = rgba.length / 4, px = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) px[i * 3 + c] = rgba[i * 4 + c] * W[c];
  let boxes = [[...Array(n).keys()]];
  while (boxes.length < 16) {
    let best = -1, bi = 0, bc = 0;
    boxes.forEach((b, j) => {
      if (b.length < 2) return;
      for (let c = 0; c < 3; c++) {
        let lo = 1e9, hi = -1e9;
        for (const i of b) { const v = px[i * 3 + c]; if (v < lo) lo = v; if (v > hi) hi = v; }
        const score = (hi - lo) * Math.sqrt(b.length);
        if (score > best) { best = score; bi = j; bc = c; }
      }
    });
    if (best <= 0) break;
    const b = boxes[bi].sort((a, z) => px[a * 3 + bc] - px[z * 3 + bc]);
    boxes.splice(bi, 1, b.slice(0, b.length >> 1), b.slice(b.length >> 1));
  }
  let pal = boxes.map((b) => [0, 1, 2].map((c) => b.reduce((s, i) => s + px[i * 3 + c], 0) / b.length));
  const idx = new Uint8Array(n);
  for (let round = 0; round < 6; round++) {
    const sum = pal.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < n; i++) {
      let bd = Infinity, bj = 0;
      for (let j = 0; j < pal.length; j++) { const d = (px[i * 3] - pal[j][0]) ** 2 + (px[i * 3 + 1] - pal[j][1]) ** 2 + (px[i * 3 + 2] - pal[j][2]) ** 2; if (d < bd) { bd = d; bj = j; } }
      idx[i] = bj; const s = sum[bj]; s[0] += px[i * 3]; s[1] += px[i * 3 + 1]; s[2] += px[i * 3 + 2]; s[3]++;
    }
    pal = pal.map((p, j) => (sum[j][3] ? [0, 1, 2].map((c) => sum[j][c] / sum[j][3]) : p));
  }
  const rgb = pal.map((p) => p.map((v, c) => Math.max(0, Math.min(255, Math.round(v / W[c])))));
  // Ordered by brightness: neighbouring indices look alike, which deflate likes.
  const order = rgb.map((p, j) => [p[0] * 0.3 + p[1] * 0.59 + p[2] * 0.11, j]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  const remap = new Uint8Array(rgb.length); order.forEach((j, r) => { remap[j] = r; });
  for (let i = 0; i < n; i++) idx[i] = remap[idx[i]];
  return { palette: order.map((j) => rgb[j]), idx };
}
const CRC_TABLE = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (u8) => { let c = 0xffffffff; for (const b of u8) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
async function palettePng(size, { palette, idx }) {
  const bits = palette.length <= 2 ? 1 : palette.length <= 4 ? 2 : palette.length <= 16 ? 4 : 8;
  const rowBytes = Math.ceil(size * bits / 8), raw = new Uint8Array((rowBytes + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) raw[y * (rowBytes + 1) + 1 + ((x * bits) >> 3)] |= idx[y * size + x] << (8 - bits - ((x * bits) & 7));
  const zlib = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const chunk = (type, data) => {
    const b = new Uint8Array(12 + data.length), dv = new DataView(b.buffer);
    dv.setUint32(0, data.length); b.set(new TextEncoder().encode(type), 4); b.set(data, 8);
    dv.setUint32(8 + data.length, crc32(b.subarray(4, 8 + data.length)));
    return b;
  };
  const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
  dv.setUint32(0, size); dv.setUint32(4, size); ihdr.set([bits, 3, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("PLTE", new Uint8Array(palette.flat())), chunk("IDAT", zlib), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
export async function avatarPhoto(file) {
  const bitmap = await createImageBitmap(file);
  let png;
  for (const size of [64, 56, 48, 40]) {
    png = await palettePng(size, quantize16(avatarSquare(bitmap, size)));
    if (png.length <= AVATAR_MAX_BYTES) break;
  }
  bitmap.close?.();
  let s = ""; for (const b of png) s += String.fromCharCode(b);
  return btoa(s);
}
