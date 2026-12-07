// IndexedDB key-value store, encrypted. Everything stays on this device.
// `profile` separates several local identities (used to test Alice and Bob in one browser).
//
// Every value is encrypted with AES-256-GCM under a random data key (the key name is bound as
// associated data, so values cannot be swapped between keys). The data key is itself wrapped:
//  - "device" mode (default): by a non-extractable WebCrypto key kept in this browser. Protects
//    against copies of the database files and backups, not against someone using this browser.
//  - "passcode" mode: by a key derived from a passcode (PBKDF2-SHA-256, 600 000 iterations). The
//    app then starts locked. A short PIN can be brute-forced offline by someone who copies the
//    files: a passphrase is much stronger.
const te = new TextEncoder();
const td = new TextDecoder();
const KEYRING = "oc-keyring";
const ITERATIONS = 600000;

const b64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// JSON with byte arrays (MLS states, keys, files).
const serialize = (v) => te.encode(JSON.stringify(v, (k, x) => (x instanceof Uint8Array ? { __u8: b64(x) } : x)));
const deserialize = (u8) => JSON.parse(td.decode(u8), (k, x) => (x && typeof x === "object" && typeof x.__u8 === "string" && Object.keys(x).length === 1 ? unb64(x.__u8) : x));
const isSealed = (v) => v && typeof v === "object" && v.oc_enc === 1 && v.iv instanceof Uint8Array && v.ct instanceof Uint8Array;

async function passKey(passcode, salt) {
  const base = await crypto.subtle.importKey("raw", te.encode(passcode), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function wrap(raw, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return { iv, ct: new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(KEYRING) }, key, raw)) };
}
async function unwrap(w, key) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: w.iv, additionalData: te.encode(KEYRING) }, key, w.ct));
}

// Errors shown to the user: English message, plus a translation key the app uses (main.js errText).
const keyedError = (message, key, params) => Object.assign(new Error(message), { key, params });
export async function openStore(profile = "default") {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(`opencontact-${profile}`, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const tx = (mode, fn) =>
    new Promise((resolve, reject) => {
      const t = db.transaction("kv", mode);
      const r = fn(t.objectStore("kv"));
      t.oncomplete = () => resolve(r?.result);
      t.onerror = () => reject(t.error);
    });
  const raw = {
    get: (k) => tx("readonly", (s) => s.get(k)),
    set: (k, v) => tx("readwrite", (s) => s.put(v, k)),
    del: (k) => tx("readwrite", (s) => s.delete(k)),
    keys: () => tx("readonly", (s) => s.getAllKeys()),
  };

  let dataKey = null; // CryptoKey, only in memory
  let dataRaw = null; // raw bytes of the data key, kept to re-wrap it when the mode changes
  let ring = await raw.get(KEYRING);

  async function useDataKey(bytes) {
    dataRaw = bytes;
    dataKey = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  async function migratePlaintext() {
    for (const k of await raw.keys()) {
      if (k === KEYRING) continue;
      const v = await raw.get(k);
      if (!isSealed(v)) await store.set(k, v); // data written by the previous, unencrypted version
    }
  }

  const store = {
    get locked() { return !dataKey; },
    get mode() { return ring?.mode || "device"; },

    async get(k) {
      const v = await raw.get(k);
      if (v === undefined || !isSealed(v)) return v;
      if (!dataKey) throw keyedError("Storage locked", "error.locked");
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: v.iv, additionalData: te.encode(k) }, dataKey, v.ct);
      return deserialize(new Uint8Array(pt));
    },
    async set(k, v) {
      if (!dataKey) throw keyedError("Storage locked", "error.locked");
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(k) }, dataKey, serialize(v)));
      return raw.set(k, { oc_enc: 1, iv, ct });
    },
    del: (k) => raw.del(k),

    async unlock(passcode) {
      const key = await passKey(passcode, ring.salt);
      let bytes;
      try { bytes = await unwrap(ring.wrapped, key); } catch { throw keyedError("Wrong passcode.", "error.wrongPasscode"); }
      await useDataKey(bytes);
      await migratePlaintext();
    },

    // passcode = null: back to device mode.
    async setPasscode(passcode) {
      if (!dataRaw) throw keyedError("Storage locked", "error.locked");
      if (passcode) {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        ring = { v: 1, mode: "passcode", salt, iterations: ITERATIONS, wrapped: await wrap(dataRaw, await passKey(passcode, salt)) };
      } else {
        const deviceKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        ring = { v: 1, mode: "device", deviceKey, wrapped: await wrap(dataRaw, deviceKey) };
      }
      await raw.set(KEYRING, ring);
    },

    lock() { dataKey = null; dataRaw = null; },

    async persist() {
      // Ask the browser not to evict our data (Safari otherwise wipes it after 7 days without a visit).
      try { return await navigator.storage?.persist?.(); } catch { return false; }
    },
  };

  if (!ring) {
    // First run (or data from the unencrypted version): new data key, device mode.
    await useDataKey(crypto.getRandomValues(new Uint8Array(32)));
    await store.setPasscode(null);
    await migratePlaintext();
  } else if (ring.mode === "device") {
    await useDataKey(await unwrap(ring.wrapped, ring.deviceKey));
  }
  return store;
}
