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
export const DIRECT_PUSH_HOSTS = ["updates.push.services.mozilla.com"];
// Forwarders shipped with this release (https URLs, also allowed by the CSP of index.html).
export const PUSH_FORWARDERS = [];
// Push services an endpoint may point to (anything else is refused: an endpoint is a URL a contact gave).
const PUSH_HOST = /^(updates\.push\.services\.mozilla\.com|fcm\.googleapis\.com|[a-z0-9.-]*\.push\.apple\.com|[a-z0-9.-]*\.notify\.windows\.com)$/;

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
export async function sendWake(target, { ttl = 86400 } = {}) {
  if (!validPushEndpoint(target?.e)) return false;
  const authorization = await vapidAuth(target.e, target.vk, target.vp);
  const host = new URL(target.e).hostname;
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
  return { e: p.e, vp: p.vp, vk: { kty: "EC", crv: "P-256", x: k.x, y: k.y, d: k.d }, via };
}
