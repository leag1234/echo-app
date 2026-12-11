// Integrity guard. Serves an app file only if its SHA-256 matches manifest.json, and
// manifest.json only if it is the pinned version or a newer one signed by the release key.
// Pin on first use: the hash carried by the invitation (the inviter's version), else this
// server's current manifest (trust on first use).
// Updates: a manifest signed by RELEASE_KEY with a higher "seq" is accepted without asking;
// anything else (unsigned, other key, older seq = rollback) needs explicit consent.
// index.html and boot.js are in the manifest and served from the last verified copy.
// Trust root NOT covered: this file (the browser fetches it itself). Keep it small.
const RELEASE_KEY = "iZTLNiMErWLF3Zy7bGzsG7MiQXEUAx0QtxhFLPnTMNI="; // Ed25519, see tools/oc_manifest.py
const PIN = "oc-pin-v1";
const CODE = "oc-code-v1";
let current = null; // { hash, seq, files, signed }

const hexOf = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64Of = (buf) => {
  const u8 = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const digest = (buf) => crypto.subtle.digest("SHA-256", buf);
const local = ["localhost", "127.0.0.1", "[::1]"].includes(self.location.hostname);

async function getPin() {
  const r = await (await caches.open(PIN)).match("pin");
  if (!r) return null;
  const t = await r.text();
  try { const p = JSON.parse(t); if (p?.hash) return p; } catch {}
  return { hash: t.trim(), seq: 0 }; // pin written by the previous version: a bare hash
}
async function setPin(hash, seq) {
  await (await caches.open(PIN)).put("pin", new Response(JSON.stringify({ hash, seq })));
}

async function signedByRelease(buf) {
  try {
    const res = await fetch("manifest.sig", { cache: "no-store" });
    if (!res.ok) return false;
    const key = await crypto.subtle.importKey("raw", unb64(RELEASE_KEY), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, unb64((await res.text()).trim()), buf);
  } catch {
    return false; // no signature, or no Ed25519 in this browser: fall back to asking
  }
}

async function loadManifest(proposed) {
  const res = await fetch("manifest.json", { cache: "no-store" });
  const buf = await res.arrayBuffer();
  const hash = hexOf(await digest(buf));
  const m = JSON.parse(new TextDecoder().decode(buf));
  const seq = Number.isFinite(m.seq) ? m.seq : 0;
  const signed = await signedByRelease(buf);
  let pin = await getPin(); // { hash, seq }
  if (!pin) {
    // The invitation carries the first 24 hex digits (96 bits) of the inviter's code hash: short enough
    // for an SMS, far beyond what anyone can match with a forged version.
    const same = !proposed || hash.startsWith(proposed);
    pin = { hash: same ? hash : proposed, seq: same ? seq : 0 };
    await setPin(pin.hash, pin.seq);
  }
  if (hash !== pin.hash) {
    if (signed && seq > pin.seq) { pin = { hash, seq }; await setPin(hash, seq); } // signed update: accepted
    else { current = null; return { ok: false, hash, pin: pin.hash, invited: proposed || null, signed, rollback: signed && seq <= pin.seq }; }
  }
  current = { hash, seq, files: m.files, signed };
  return { ok: true, hash, pin: pin.hash, seq, signed };
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("message", (e) => {
  const reply = (v) => e.ports[0]?.postMessage(v);
  // Only the app page itself may approve a version (not another same-origin page).
  const from = e.source?.url ? new URL(e.source.url) : null;
  const scope = new URL(self.registration.scope);
  if (!from || from.origin !== scope.origin || !from.pathname.startsWith(scope.pathname) || from.pathname.slice(scope.pathname.length).startsWith("dev/")) return;
  if (e.data?.type === "notify-text" && typeof e.data.text === "string") {
    caches.open(PIN).then((c) => c.put("notify-text", new Response(e.data.text.slice(0, 60))));
    return;
  }
  if (e.data?.type === "status") loadManifest(e.data.pin).then(reply, (err) => reply({ ok: false, error: String(err) }));
  if (e.data?.type === "accept") {
    // The seq of the very manifest approved (the one whose hash this is), else none.
    fetch("manifest.json", { cache: "no-store" }).then((r) => r.arrayBuffer()).then(async (buf) => {
      const m = JSON.parse(new TextDecoder().decode(buf));
      const same = hexOf(await digest(buf)) === e.data.hash;
      return setPin(e.data.hash, same && Number.isFinite(m.seq) ? m.seq : 0);
    }).then(() => loadManifest()).then(reply);
  }
});

async function verified(rel, request) {
  if (!current) { const s = await loadManifest(); if (!s.ok) return lastGood(rel, "code version not approved"); }
  const expected = current.files[rel];
  try {
    const res = await fetch(request.mode === "navigate" ? new Request(rel || "index.html") : request, { cache: "no-store" });
    const buf = await res.arrayBuffer();
    if (b64Of(await digest(buf)) === expected) {
      const out = new Response(buf, { headers: { "Content-Type": res.headers.get("Content-Type") || "application/octet-stream" } });
      (await caches.open(CODE)).put(rel, out.clone());
      return out;
    }
    return blocked(rel, "hash differs from the manifest");
  } catch {
    // offline: serve the last verified copy
    const cached = await (await caches.open(CODE)).match(rel);
    if (cached && b64Of(await digest(await cached.clone().arrayBuffer())) === expected) return cached;
    return blocked(rel, "offline and no verified copy");
  }
}

// When the served version is not approved, the page and boot.js still have to load to ask the
// user: use the last verified copy, never the new unverified one (first visit excepted).
async function lastGood(rel, why) {
  if (rel === "index.html" || rel === "boot.js") {
    const cached = await (await caches.open(CODE)).match(rel);
    if (cached) return cached;
    return fetch(rel, { cache: "no-store" }); // first visit, nothing verified yet
  }
  return blocked(rel, why);
}

function blocked(rel, why) {
  return new Response(`/* Echo integrity: ${rel} refused (${why}) */`, { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

// A wake-up from a contact's app (Web Push, no content): "New message", unless Echo is on screen.
self.addEventListener("push", (e) => {
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (wins.some((w) => w.visibilityState === "visible" && w.focused)) return;
    const saved = await (await caches.open(PIN)).match("notify-text");
    const body = saved ? await saved.text() : "New message";
    await self.registration.showNotification("Echo", { body, tag: "echo-wake", renotify: true, icon: "img/icon-192.png", badge: "img/badge-96.png" });
  })());
});

// A notification shown by the app (while it runs in the background): bring the app back, open the conversation.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const scope = new URL(self.registration.scope);
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const win = wins.find((c) => new URL(c.url).pathname.startsWith(scope.pathname));
    if (!win) return self.clients.openWindow(scope.href);
    await win.focus();
    win.postMessage({ type: "open", conv: String(e.notification.data?.conv || "") });
  })());
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  let rel = url.pathname.slice(scope.pathname.length);
  if (rel === "") rel = "index.html";
  if (rel === "sw.js" || rel === "manifest.json" || rel === "manifest.sig") return;
  if (rel === "share" && e.request.method === "POST") {
    // Something shared from another app's Share menu (a contact card, text): kept for a single read
    // by the page, which opens "New message" filled in. Never sent anywhere.
    e.respondWith((async () => {
      try {
        const f = await e.request.formData();
        const str = (k) => { const v = f.get(k); return typeof v === "string" ? v.slice(0, 4000) : ""; };
        const files = f.getAll("card").filter((x) => typeof x !== "string" && x.size < 1_000_000).slice(0, 20);
        const card = (await Promise.all(files.map((x) => x.text()))).join("\n");
        await (await caches.open("oc-share-v1")).put("shared", new Response(JSON.stringify({ title: str("title"), text: str("text"), url: str("url"), card })));
      } catch {}
      return Response.redirect(new URL("./#share", self.registration.scope).href, 303);
    })());
    return;
  }
  if (rel.startsWith("dev/")) {
    // Test pages: only on a developer's machine, never on the published site.
    if (!local) e.respondWith(blocked(rel, "test pages disabled"));
    return;
  }
  e.respondWith((async () => {
    // A page load re-reads the manifest: right after a release, the new files must be checked against
    // the new manifest, not the one this worker kept in memory.
    if (!current || e.request.mode === "navigate") await loadManifest().catch(() => {});
    if (!current) return lastGood(rel, "code version not approved");
    if (!(rel in current.files)) return blocked(rel, "file not in the manifest");
    return verified(rel, e.request);
  })());
});
