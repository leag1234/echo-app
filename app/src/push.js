// Notifications when Echo is closed: a Web Push "wake up" with no content at all (RFC 8030, VAPID
// RFC 8292). Nothing to encrypt, nothing for a push service or a forwarder to read: the phone only
// learns that something arrived, and Echo reads the message from the relays when it opens.
//
// Each device subscribes to its browser's push service with its own VAPID key pair, and gives its
// contacts (inside the encrypted conversation) the endpoint and that key pair, so that their apps can
// sign the wake-up. Mozilla's push service accepts it straight from a web page; Google's and Apple's
// do not (no CORS): those go through a forwarder, a few lines of code that pass the signed request on
// and keep nothing (tools/push-forwarder.js). The forwarders are a fixed list: an app never contacts a
// server a contact chose, which would reveal its IP address to that contact.

export const PUSH_SUBJECT = "mailto:push@echo.invalid";
// UnifiedPush servers (Android app): the distributor on the phone (ntfy, built into /e/OS) gives an
// address on one of these. They take a wake-up straight from a web page (CORS), RFC 8291 encrypted.
// A fixed list, for the reason above: anything else would let a contact learn who writes to them.
export const UNIFIED_PUSH_HOSTS = ["ntfy.sh", "push.murena.com"];
export const DIRECT_PUSH_HOSTS = ["updates.push.services.mozilla.com", ...UNIFIED_PUSH_HOSTS];
// Forwarders shipped with this release (https URLs, also allowed by the CSP of index.html).
export const PUSH_FORWARDERS = ["https://elixirecho.org/push"];
// Push services an endpoint may point to (anything else is refused: an endpoint is a URL a contact gave).
const PUSH_HOST = /^(updates\.push\.services\.mozilla\.com|fcm\.googleapis\.com|[a-z0-9.-]*\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com|ntfy\.sh|push\.murena\.com)$/;

const te = new TextEncoder();
const b64u = {
  enc: (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};

export function validPushEndpoint(e) {
  try { const u = new URL(e); return u.protocol === "https:" && PUSH_HOST.test(u.hostname) && e.length <= 1000; } catch { return false; }
}

// A VAPID key pair for this device: public key raw (65 bytes, base64url), private key as JWK.
export async function newVapid() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", k.privateKey);
  return { pub: b64u.enc(pub), priv: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d } };
}

async function vapidAuth(endpoint, priv, pub) {
  const enc = (o) => b64u.enc(te.encode(JSON.stringify(o)));
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: PUSH_SUBJECT })}`;
  const key = await crypto.subtle.importKey("jwk", { ...priv, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(unsigned)));
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${pub}`;
}

// Wake one device. target = { e: endpoint, vp: VAPID public key, vk: VAPID private JWK, via: forwarder|null }.
// call: the Android app rings at once (only it can read this, encrypted to its keys; the same size either way).
export async function sendWake(target, { ttl = 86400, call = false } = {}) {
  if (!validPushEndpoint(target?.e)) return false;
  const authorization = await vapidAuth(target.e, target.vk, target.vp);
  const host = new URL(target.e).hostname;
  if (UNIFIED_PUSH_HOSTS.includes(host)) {
    // UnifiedPush takes no empty message: an encrypted {"c":0}, or {"c":1} for a call (nothing else in it).
    if (!target.k || !target.a) return false;
    const body = await encryptWebPush(te.encode(call ? '{"c":1}' : '{"c":0}'), target.k, target.a);
    const r = await fetch(target.e, {
      method: "POST", body, credentials: "omit", referrerPolicy: "no-referrer",
      headers: { Authorization: authorization, TTL: String(ttl), Urgency: "high", "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream" },
    });
    return r.ok;
  }
  if (DIRECT_PUSH_HOSTS.includes(host)) {
    const r = await fetch(target.e, { method: "POST", headers: { Authorization: authorization, TTL: String(ttl), Urgency: "high" }, credentials: "omit", referrerPolicy: "no-referrer" });
    return r.ok;
  }
  if (!target.via || !PUSH_FORWARDERS.includes(target.via)) return false;
  const r = await fetch(target.via, {
    method: "POST", credentials: "omit", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: target.e, authorization, ttl, urgency: "high" }),
  });
  return r.ok;
}

// The checks applied to a target received from a contact.
export function cleanPushTarget(p) {
  if (!p || typeof p !== "object") return null;
  if (p.off === true) return { off: true };
  const str = (v, n) => typeof v === "string" && v.length <= n && /^[A-Za-z0-9_-]+$/.test(v);
  const k = p.vk;
  if (!validPushEndpoint(p.e) || !str(p.vp, 100) || !k || k.kty !== "EC" || k.crv !== "P-256" || !str(k.x, 60) || !str(k.y, 60) || !str(k.d, 60)) return null;
  const via = typeof p.via === "string" && PUSH_FORWARDERS.includes(p.via) ? p.via : null;
  // RFC 8291 keys of a UnifiedPush subscription (receiver's P-256 public key, 16-byte auth secret).
  const up = typeof p.k === "string" && /^[A-Za-z0-9_-]{87}$/.test(p.k) && typeof p.a === "string" && /^[A-Za-z0-9_-]{22}$/.test(p.a);
  return { e: p.e, vp: p.vp, vk: { kty: "EC", crv: "P-256", x: k.x, y: k.y, d: k.d }, via, ...(up ? { k: p.k, a: p.a } : {}) };
}

// --- RFC 8291 (Web Push message encryption, aes128gcm) ---------------------------------------------
const cat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let i = 0; for (const p of parts) { out.set(p, i); i += p.length; } return out; };
async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

// Keys a device gives with its UnifiedPush address: P-256 public key and auth secret (base64url).
// The private key is kept only to be able to read messages one day; wake-ups carry nothing.
export async function newWebPushKeys() {
  const k = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return {
    p256dh: b64u.enc(new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey))),
    auth: b64u.enc(crypto.getRandomValues(new Uint8Array(16))),
    priv: await crypto.subtle.exportKey("jwk", k.privateKey),
  };
}

// One record, as RFC 8291 section 4: header (salt, rs = 4096, sender's public key), then the
// AES-128-GCM ciphertext of plaintext + 0x02. test: fixed sender key pair and salt (test vector).
export async function encryptWebPush(plaintext, uaPublicB64, authB64, test = {}) {
  const uaPublic = b64u.dec(uaPublicB64), auth = b64u.dec(authB64);
  const ec = { name: "ECDH", namedCurve: "P-256" };
  let asPrivate, asPublic;
  if (test.asPrivate) {
    asPublic = b64u.dec(test.asPublic);
    const jwk = { kty: "EC", crv: "P-256", d: test.asPrivate, x: b64u.enc(asPublic.slice(1, 33)), y: b64u.enc(asPublic.slice(33, 65)), ext: true };
    asPrivate = await crypto.subtle.importKey("jwk", jwk, ec, false, ["deriveBits"]);
  } else {
    const k = await crypto.subtle.generateKey(ec, true, ["deriveBits"]);
    asPrivate = k.privateKey;
    asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", k.publicKey));
  }
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, ec, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPrivate, 256));
  const ikm = await hkdf(auth, ecdh, cat(te.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = test.salt ? b64u.dec(test.salt) : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(plaintext, new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 0x10, 0, asPublic.length]), asPublic, ct);
}
