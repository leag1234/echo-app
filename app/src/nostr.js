// Minimal Nostr transport (NIP-01, NIP-42 AUTH). No library: ~150 lines anyone can read.
// Every event is signed by a fresh throw-away key, so relays cannot link events
// to a long-term identity. Content is opaque ciphertext (MLS or invite-sealed).
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

export const KIND = 445; // regular (stored) event kind, also used by Marmot group events

// Ephemeral kind (NIP-01, 20000-29999): relays forward it to connected readers and do not store it.
// Used for the messages of strict conversations: delivered only if the other device is online.
export const EPH_KIND = 21445;

export const TTL_SECONDS = 30 * 86400; // NIP-40: relays that honour it drop our events after 30 days

export function signEvent({ kind = KIND, tags = [], content = "", created_at, ttl = TTL_SECONDS }) {
  const sk = schnorr.utils.randomSecretKey();
  const pubkey = bytesToHex(schnorr.getPublicKey(sk));
  created_at = created_at ?? Math.floor(Date.now() / 1000);
  if (kind === KIND) tags = [...tags, ["expiration", String(created_at + ttl)]];
  const evt = { pubkey, created_at, kind, tags, content };
  const id = sha256(utf8ToBytes(JSON.stringify([0, evt.pubkey, evt.created_at, evt.kind, evt.tags, evt.content])));
  evt.id = bytesToHex(id);
  evt.sig = bytesToHex(schnorr.sign(id, sk));
  return evt;
}

export function verifyEvent(evt) {
  try {
    const id = sha256(utf8ToBytes(JSON.stringify([0, evt.pubkey, evt.created_at, evt.kind, evt.tags, evt.content])));
    return bytesToHex(id) === evt.id && schnorr.verify(hexToBytes(evt.sig), id, hexToBytes(evt.pubkey));
  } catch {
    return false;
  }
}

class Relay {
  constructor(url, pool) {
    this.url = url;
    this.pool = pool;
    this.ws = null;
    this.state = "idle"; // idle | connecting | open | closed
    this.queue = [];
    this.pendingOk = new Map();
    this.backoff = 1000;
    this.lastError = "";
    this.catching = new Map(); // subscription -> when it was asked, until the relay has sent all it stored (EOSE)
    this.lastEvent = 0;
  }

  connect() {
    if (this.state === "connecting" || this.state === "open") return;
    this.state = "connecting";
    this.pool.status();
    let ws;
    try {
      const route = testRoute(this.url);
      // Android app in Tor mode: onion relays through the app's own socket (boot.js, OnionSocket.java).
      ws = !route && globalThis.OC_ONION_WS && this.url.endsWith(".onion") ? new globalThis.OC_ONION_WS(this.url) : new WebSocket(route || this.url);
    } catch (e) {
      this.lastError = String(e);
      return this.retry();
    }
    this.ws = ws;
    this.connectingSince = Date.now();
    // A connection started while the system held the network (Echo in the background, a switch between Wi-Fi
    // and mobile data) can hang without failing: given up after a while, and tried again.
    clearTimeout(this.connectTimer);
    this.connectTimer = setTimeout(() => this.giveUp(ws, "connect timeout"), this.pool.connectTimeoutMs ?? 12000);
    ws.onopen = () => {
      clearTimeout(this.connectTimer);
      this.state = "open";
      this.backoff = 1000;
      this.pool.status();
      for (const [id, filters] of this.pool.subs) this.send(["REQ", id, ...filters]);
      const q = this.queue;
      this.queue = [];
      q.forEach((m) => this.send(m));
    };
    ws.onmessage = (m) => this.onMessage(m.data);
    ws.onerror = () => { this.lastError = "websocket error"; };
    ws.onclose = () => {
      clearTimeout(this.connectTimer);
      this.ws = null;
      this.catching.clear();
      if (this.state !== "closed") this.retry();
    };
  }

  // Drops a connection that is still being made, and tries again.
  giveUp(ws, why) {
    if (this.ws !== ws || this.state !== "connecting") return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try { ws.close(); } catch {}
    this.ws = null;
    this.lastError = why;
    this.retry();
  }

  retry() {
    this.state = "idle";
    this.pool.status();
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30000);
  }

  // Back to the front, or the network is back: a relay waiting to retry (up to 30 s after failures in the
  // background, where every try fails) connects now; a socket the system closed meanwhile is replaced.
  wake() {
    if (this.state === "closed") return;
    if (this.state === "open" && this.ws?.readyState === 1) return;
    if (this.state === "open") { try { this.ws.onclose = null; this.ws.close(); } catch {} this.ws = null; this.state = "idle"; this.catching.clear(); }
    if (this.state === "connecting" && Date.now() - this.connectingSince > 4000) this.giveUp(this.ws, "restarted"); // begun before
    if (this.state !== "idle") return; // connecting (just now)
    clearTimeout(this.retryTimer);
    this.backoff = 1000;
    this.connect();
  }

  send(msg) {
    if (this.state === "open" && this.ws?.readyState === 1) {
      if (msg[0] === "REQ") this.catching.set(msg[1], Date.now()); // until its EOSE: what comes may be stored events
      if (msg[0] === "CLOSE") this.catching.delete(msg[1]);
      this.ws.send(JSON.stringify(msg));
    }
    else this.queue.push(msg);
  }

  onMessage(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const [type] = msg;
    if (type === "EVENT") {
      this.lastEvent = Date.now();
      const evt = msg[2];
      if (evt && verifyEvent(evt)) this.pool.deliver(evt, this.url, msg[1]);
    } else if (type === "OK") {
      const done = this.pendingOk.get(msg[1]);
      if (done) { this.pendingOk.delete(msg[1]); done({ relay: this.url, ok: msg[2], message: msg[3] || "" }); }
    } else if (type === "EOSE") {
      this.catching.delete(msg[1]);
      this.pool.onEose?.(msg[1], this.url);
    } else if (type === "AUTH") {
      // NIP-42: answer with a throw-away key; we never read events addressed to a key.
      this.send(["AUTH", signEvent({ kind: 22242, tags: [["relay", this.url], ["challenge", msg[1]]] })]);
    } else if (type === "CLOSED" || type === "NOTICE") {
      if (type === "CLOSED") this.catching.delete(msg[1]);
      this.lastError = `${type}: ${msg[msg.length - 1]}`;
      this.pool.status();
    }
  }

  publish(evt, timeoutMs = this.pool.okTimeoutMs ?? 8000) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingOk.delete(evt.id);
        resolve({ relay: this.url, ok: false, message: "timeout" });
      }, timeoutMs);
      this.pendingOk.set(evt.id, (r) => { clearTimeout(timer); resolve(r); });
      this.send(["EVENT", evt]);
    });
  }
}

// Tests only: a relay URL routed elsewhere (the local test relay, a Tor forwarder). Set by test scripts
// (Deno: OC_TEST_RELAY=ws://127.0.0.1:7777, or OC_RELAY_ROUTE) and by the dev test pages; the app never
// sets it, so in use the relays are always the real ones.
function testRoute(url) {
  if (globalThis.OC_RELAY_ROUTE?.[url]) return globalThis.OC_RELAY_ROUTE[url];
  let base = globalThis.OC_TEST_RELAY;
  if (!base && typeof Deno !== "undefined") { try { base = Deno.env.get("OC_TEST_RELAY"); } catch {} }
  return base && !url.endsWith(".onion") ? `${base}/${url.replace(/^wss?:\/\//, "")}` : null;
}

export class Pool {
  constructor(urls, { onEvent, onStatus, onEose } = {}) {
    this.relays = urls.map((u) => new Relay(u, this));
    this.subs = new Map();
    this.seen = new Set();
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.onEose = onEose;
  }

  start() { this.relays.forEach((r) => r.connect()); }

  wake() { this.relays.forEach((r) => r.wake()); }

  status() {
    this.onStatus?.(this.relays.map((r) => ({ url: r.url, state: r.state, error: r.lastError })));
  }

  deliver(evt, relayUrl, subId) {
    if (this.seen.has(evt.id)) return; // same event via several relays
    this.seen.add(evt.id);
    if (this.seen.size > 20000) { const it = this.seen.values(); for (let i = 0; i < 10000; i++) this.seen.delete(it.next().value); } // bounded
    this.onEvent?.(evt, { relay: relayUrl, sub: subId });
  }

  subscribe(id, filters) {
    this.subs.set(id, filters);
    this.relays.forEach((r) => r.send(["REQ", id, ...filters]));
  }

  unsubscribe(id) {
    this.subs.delete(id);
    this.relays.forEach((r) => r.send(["CLOSE", id]));
  }

  // Stops for good: no reconnection.
  close() {
    for (const r of this.relays) { r.state = "closed"; clearTimeout(r.retryTimer); clearTimeout(r.connectTimer); try { r.ws?.close(); } catch {} }
    this.subs.clear();
  }

  // Resolves once every relay answered (or timed out); callers decide what "sent" means.
  async publish(evt) {
    this.seen.add(evt.id); // do not echo our own events back to the app
    return Promise.all(this.relays.map((r) => r.publish(evt)));
  }

  // Resolves as soon as one relay took the event (the others keep going), or once all answered.
  publishAny(evt) {
    this.seen.add(evt.id);
    const all = this.relays.map((r) => r.publish(evt));
    return new Promise((resolve) => {
      const got = [];
      let left = all.length;
      if (!left) resolve([]);
      for (const p of all) p.then((r) => { got.push(r); left--; if (r.ok || !left) resolve(got.slice()); });
    });
  }
}
