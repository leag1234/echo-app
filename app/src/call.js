import { formatLocale, getRegion } from "./i18n.js";
// 1:1 audio and video calls, peer to peer (WebRTC). No media server: audio and video go straight from
// one browser to the other, encrypted by DTLS-SRTP. The session descriptions (with the DTLS
// fingerprints and the network addresses) travel inside the Echo conversation, so they are encrypted
// and authenticated by MLS: nobody can put themselves in the middle of the media.
//
// To find each other behind home routers, each side asks a public STUN server for its public address.
// That server sees the IP address and that a call is being set up, nothing else. There is no TURN relay:
// networks that forbid direct connections (some mobile and corporate networks) cannot call for now.
// Session descriptions are sent complete (no "trickle"): one offer, one answer.

export const STUN_SERVERS = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];
const RING_MS = 45000; // unanswered after that
const OFFER_FRESH_MS = 60000; // older offers (received late, from the backlog) are ignored

const newCid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");

// Test hook: synthetic camera and microphone (no device permission needed).
function fakeMedia(video) {
  const ac = new AudioContext();
  const osc = ac.createOscillator(); osc.frequency.value = 440;
  const dst = ac.createMediaStreamDestination(); osc.connect(dst); osc.start();
  const tracks = [...dst.stream.getAudioTracks()];
  if (video) {
    const cv = Object.assign(document.createElement("canvas"), { width: 320, height: 240 });
    const g = cv.getContext("2d");
    let n = 0;
    setInterval(() => { g.fillStyle = `hsl(${(n += 3) % 360} 70% 50%)`; g.fillRect(0, 0, 320, 240); g.fillStyle = "#fff"; g.font = "40px sans-serif"; g.fillText(String(n), 20, 130); }, 50);
    tracks.push(...cv.captureStream(20).getVideoTracks());
  }
  return new MediaStream(tracks);
}

export class Calls {
  constructor(client, { onChange, onLine, t }) {
    this.client = client;
    this.onChange = onChange; // the call screen must be redrawn
    this.onLine = onLine; // (convId, key, params): a line in the conversation
    this.t = t;
    this.call = null; // { cid, convId, dir, video, status, peerName, pc, local, remote, started, connected, muted, cameraOff, offer }
    client.onCall = (conv, sender, m, mine) => this.onSignal(conv, sender, m, mine);
  }

  async media(video) {
    if (window.OC_FAKE_MEDIA) return fakeMedia(video);
    return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: video ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false });
  }

  peer() {
    const pc = new RTCPeerConnection({ iceServers: this.client.tor ? [] : STUN_SERVERS });
    pc.ontrack = (e) => {
      if (!this.call) return;
      this.call.remote ||= new MediaStream();
      this.call.remote.addTrack(e.track);
      this.onChange();
    };
    pc.onconnectionstatechange = () => {
      const c = this.call;
      if (!c || c.pc !== pc) return;
      if (pc.connectionState === "connected" && c.status !== "connected") { c.status = "connected"; c.connected = Date.now(); this.onChange(); }
      if (pc.connectionState === "failed") this.end("failed");
    };
    return pc;
  }

  // The complete session description once the network addresses are known (3 s at most).
  async described(pc) {
    if (pc.iceGatheringState !== "complete") {
      await new Promise((resolve) => {
        const done = () => { if (pc.iceGatheringState === "complete") resolve(); };
        pc.addEventListener("icegatheringstatechange", done);
        setTimeout(resolve, 3000);
      });
    }
    return pc.localDescription.sdp;
  }

  async start(convId, video) {
    if (this.call) return;
    const conv = this.client.convs.find((c) => c.id === convId);
    if (!conv) return;
    this.call = { cid: newCid(), convId, dir: "out", video, status: "starting", peerName: conv.label || conv.peerName, started: Date.now() };
    this.onChange();
    try {
      this.call.local = await this.media(video);
    } catch { this.end("media"); return; }
    if (!this.call) return;
    const pc = this.call.pc = this.peer();
    for (const tr of this.call.local.getTracks()) pc.addTrack(tr, this.call.local);
    await pc.setLocalDescription(await pc.createOffer());
    const sdp = await this.described(pc);
    if (!this.call || this.call.pc !== pc) return;
    this.call.status = "ringing";
    this.ringback();
    this.onChange();
    const ok = await this.client.sendCall(convId, { k: "offer", cid: this.call.cid, sdp, video });
    if (!ok) { this.end("failed"); return; }
    const cid = this.call.cid;
    setTimeout(() => { if (this.call?.cid === cid && this.call.status === "ringing") this.end("noAnswer"); }, RING_MS);
  }

  async accept() {
    const c = this.call;
    if (!c || c.dir !== "in" || c.status !== "incoming") return;
    c.status = "connecting";
    this.stopRing();
    this.onChange();
    try { c.local = await this.media(c.video); } catch { this.end("media"); return; }
    const pc = c.pc = this.peer();
    for (const tr of c.local.getTracks()) pc.addTrack(tr, c.local);
    await pc.setRemoteDescription({ type: "offer", sdp: c.offer });
    await pc.setLocalDescription(await pc.createAnswer());
    const sdp = await this.described(pc);
    if (this.call !== c) return;
    await this.client.sendCall(c.convId, { k: "answer", cid: c.cid, sdp, video: c.video });
  }

  decline() { this.end("declined"); }
  hangup() { this.end(this.call?.status === "connected" ? "hangup" : this.call?.dir === "out" ? "cancelled" : "declined"); }

  // Ends the call here; tells the other side unless the end came from there (remote) or from another of
  // our own devices; writes a line in the conversation.
  end(reason, { remote = false } = {}) {
    const c = this.call;
    if (!c) return;
    this.call = null;
    this.stopRing();
    try { c.pc?.close(); } catch {}
    c.local?.getTracks().forEach((tr) => tr.stop());
    if (!remote && reason !== "elsewhere") this.client.sendCall(c.convId, { k: "end", cid: c.cid, r: reason }).catch(() => {});
    const dur = c.connected ? Math.round((Date.now() - c.connected) / 1000) : 0;
    let line = null;
    if (dur) line = ["call.line", { dur: `${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, "0")}` }];
    else if (reason === "elsewhere") line = null;
    else if (["failed", "media"].includes(reason)) line = [`call.${reason}`, {}];
    else if (c.dir === "in") line = reason === "declined" ? ["call.youDeclined", {}] : ["call.missed", {}];
    else line = { noAnswer: ["call.noAnswer", {}], declined: ["call.declined", {}], busy: ["call.busy", { name: c.peerName }], cancelled: ["call.cancelled", {}] }[reason] || ["call.ended", {}];
    if (line) this.onLine(c.convId, line[0], line[1]);
    this.onChange();
  }

  async onSignal(conv, sender, m, mine) {
    const c = this.call;
    if (m.k === "offer") {
      if (mine) return; // our own other device calling
      if (Date.now() - m.ts > OFFER_FRESH_MS) return;
      if (c) { if (c.cid !== m.cid) this.client.sendCall(conv.id, { k: "end", cid: m.cid, r: "busy" }); return; }
      if (this.client.tor) return;
      this.call = { cid: m.cid, convId: conv.id, dir: "in", video: m.video, status: "incoming", peerName: conv.label || conv.peerName, offer: m.sdp, started: Date.now() };
      this.ring();
      this.onChange();
      const cid = m.cid;
      setTimeout(() => { if (this.call?.cid === cid && this.call.status === "incoming") this.end("noAnswer", { remote: true }); }, RING_MS);
      return;
    }
    if (!c || c.cid !== m.cid) return;
    if (m.k === "answer") {
      if (mine) { if (c.dir === "in" && c.status === "incoming") this.end("elsewhere"); return; } // answered on another of our devices
      if (c.dir !== "out" || c.answered) return; // first answer wins (the callee may have several devices)
      c.answered = true;
      c.status = "connecting";
      this.stopRing();
      this.onChange();
      await c.pc.setRemoteDescription({ type: "answer", sdp: m.sdp });
      return;
    }
    if (m.k === "end") {
      if (mine && c.dir === "in") { this.end("elsewhere"); return; } // declined on another of our devices
      this.end(m.r === "busy" ? "busy" : m.r === "declined" ? "declined" : c.status === "connected" ? "hangup" : c.dir === "in" ? "cancelled" : m.r || "hangup", { remote: true });
    }
  }

  toggleMute() {
    const c = this.call;
    if (!c?.local) return;
    c.muted = !c.muted;
    c.local.getAudioTracks().forEach((tr) => { tr.enabled = !c.muted; });
    this.onChange();
  }
  toggleCamera() {
    const c = this.call;
    if (!c?.local) return;
    c.cameraOff = !c.cameraOff;
    c.local.getVideoTracks().forEach((tr) => { tr.enabled = !c.cameraOff; });
    this.onChange();
  }

  // Ringing: synthesised in the page (no sound files), in the style chosen in Settings.
  ring() {
    this.stopRing();
    try { navigator.vibrate?.([300, 200, 300, 200, 300]); } catch {}
    const tone = ringtone(this.client.prefs.ringtone);
    const play = () => { try { this.ac ||= new AudioContext(); this.ac.resume?.(); tone.play(this.ac, this.ac.currentTime + 0.05, this.ac.destination); } catch {} };
    play();
    this.ringTimer = setInterval(play, tone.cycle * 1000);
  }
  // The caller hears the classic "tuut… tuut" while the other side rings.
  ringback() {
    this.stopRing();
    const play = () => { try { this.ac ||= new AudioContext(); this.ac.resume?.(); ringback().play(this.ac, this.ac.currentTime + 0.05, this.ac.destination); } catch {} };
    play();
    this.ringTimer = setInterval(play, ringback().cycle * 1000);
  }
  stopRing() { clearInterval(this.ringTimer); this.ringTimer = null; }
}

// --- ringtones -------------------------------------------------------------------------------------
// Typical sounds of older phones, made from scratch with oscillators (no recording, no existing tune).
function tone(ac, dest, { type = "sine", freq, at, dur, gain = 0.08, am = 0 }) {
  const o = ac.createOscillator(), g = ac.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(gain, at + 0.01);
  g.gain.setValueAtTime(gain, at + dur - 0.02);
  g.gain.linearRampToValueAtTime(0, at + dur);
  o.connect(g);
  if (am) {
    // A bell's hammer: the sound is struck about `am` times a second.
    const lfo = ac.createOscillator(), depth = ac.createGain(), out = ac.createGain();
    lfo.type = "square"; lfo.frequency.value = am; depth.gain.value = 0.5; out.gain.value = 0.5;
    lfo.connect(depth); depth.connect(out.gain); g.connect(out); out.connect(dest);
    lfo.start(at); lfo.stop(at + dur);
  } else g.connect(dest);
  o.start(at); o.stop(at + dur);
}
export const RINGTONES = {
  // Electromechanical bell, double ring: "dring-dring … dring-dring".
  bell: { cycle: 3, play(ac, t, d) { for (const at of [0, 0.6]) { tone(ac, d, { freq: 1000, at: t + at, dur: 0.4, gain: 0.07, am: 22 }); tone(ac, d, { freq: 1450, at: t + at, dur: 0.4, gain: 0.05, am: 22 }); } } },
  // 1980s office phone: an electronic trill.
  trill: { cycle: 3, play(ac, t, d) { for (let i = 0; i < 16; i++) tone(ac, d, { type: "square", freq: i % 2 ? 1600 : 1250, at: t + i * 0.06, dur: 0.06, gain: 0.035 }); for (let i = 0; i < 16; i++) tone(ac, d, { type: "square", freq: i % 2 ? 1600 : 1250, at: t + 1.2 + i * 0.06, dur: 0.06, gain: 0.035 }); } },
  // Pocket pager: three high beeps.
  beeper: { cycle: 2.2, play(ac, t, d) { for (let i = 0; i < 3; i++) tone(ac, d, { type: "square", freq: 2730, at: t + i * 0.18, dur: 0.1, gain: 0.03 }); } },
  // 8-bit: a short original arpeggio.
  chip: { cycle: 2.6, play(ac, t, d) { [523, 659, 784, 1047, 784, 659, 784, 1047].forEach((f, i) => tone(ac, d, { type: "square", freq: f, at: t + i * 0.12, dur: 0.1, gain: 0.03 })); } },
  // Soft: two gentle notes.
  soft: { cycle: 2, play(ac, t, d) { tone(ac, d, { freq: 660, at: t, dur: 0.25, gain: 0.06 }); tone(ac, d, { freq: 880, at: t + 0.35, dur: 0.25, gain: 0.06 }); } },
};

// 1990s trills (Gaël's study, parametres.json): two or three notes alternating fast, a soft timbre
// sin φ + h3·sin 3φ + h5·sin 5φ through a 2nd-order low-pass, 4 ms glide, 25 ms attack, 60 ms release,
// peak −9 dBFS, rung with the cadence of the country's own telephones.
const TRILLS = {
  doux: { notes: [1047, 880], speed: 12.5, softness: 0.65 },
  velours: { notes: [784, 659], speed: 10, softness: 0.75 },
  arpege: { notes: [784, 1047, 1319], speed: 14, softness: 0.6 },
  lent: { notes: [988, 740], speed: 7, softness: 0.7 },
};
const CADENCES = {
  france: { bursts: [[0, 1.5]], period: 5 },
  uk: { bursts: [[0, 0.4], [0.6, 0.4]], period: 3 },
  allemagne: { bursts: [[0, 1]], period: 5 },
  "amerique-nord": { bursts: [[0, 2]], period: 6 },
};
// The country: a region forced in Settings, else the time zone (where the phone is), else the browser's
// regional locale.
export function cadence() {
  const byRegion = (r) => (["US", "CA", "MX"].includes(r) ? "amerique-nord" : ["GB", "IE"].includes(r) ? "uk" : ["DE", "AT", "CH"].includes(r) ? "allemagne" : r ? "france" : null);
  if (getRegion() !== "auto") return byRegion(getRegion().split("-")[1]) || "france";
  let tz = "";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch {}
  if (tz.startsWith("America/")) return "amerique-nord";
  if (["Europe/London", "Europe/Dublin"].includes(tz)) return "uk";
  if (["Europe/Berlin", "Europe/Vienna", "Europe/Zurich"].includes(tz)) return "allemagne";
  if (tz.startsWith("Europe/")) return "france";
  return byRegion((formatLocale().split("-")[1] || "").toUpperCase()) || "france";
}
function trillBurst(ac, dest, at, dur, { notes, speed, softness }) {
  const h3 = (1 - softness) * 0.6, h5 = (1 - softness) * 0.3;
  const wave = ac.createPeriodicWave(new Float32Array([0, 0, 0, 0, 0, 0]), new Float32Array([0, 1, 0, h3, 0, h5]));
  const osc = ac.createOscillator(); osc.setPeriodicWave(wave);
  const lp = ac.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 2400 + (1 - softness) * 5000; lp.Q.value = Math.SQRT1_2;
  const g = ac.createGain(), peak = 0.35; // −9 dBFS
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(peak, at + 0.025);
  g.gain.setValueAtTime(peak, at + dur - 0.06);
  g.gain.linearRampToValueAtTime(0, at + dur);
  const step = 1 / speed;
  osc.frequency.setValueAtTime(notes[0], at);
  for (let k = 1; k * step < dur; k++) osc.frequency.setTargetAtTime(notes[k % notes.length], at + k * step, 0.004 / 3);
  osc.connect(lp); lp.connect(g); g.connect(dest);
  osc.start(at); osc.stop(at + dur + 0.02);
}
export const RINGTONE_NAMES = ["doux", "velours", "arpege", "lent", ...Object.keys(RINGTONES)];
export const DEFAULT_RINGTONE = "doux";
export function ringtone(name = DEFAULT_RINGTONE) {
  if (TRILLS[name] || !RINGTONES[name]) {
    const preset = TRILLS[name] || TRILLS[DEFAULT_RINGTONE], c = CADENCES[cadence()];
    return { cycle: c.period, play(ac, t, d) { for (const [off, dur] of c.bursts) trillBurst(ac, d, t + off, dur, preset); } };
  }
  return RINGTONES[name];
}
// What the caller hears: the ring-back tone of the country (North America: 440 + 480 Hz, 2 s on, 4 s off;
// elsewhere 425 Hz, 1 s on, 4 s off).
function ringback() {
  if (cadence() === "amerique-nord") return { cycle: 6, play(ac, t, d) { tone(ac, d, { freq: 440, at: t, dur: 2, gain: 0.03 }); tone(ac, d, { freq: 480, at: t, dur: 2, gain: 0.03 }); } };
  return { cycle: 5, play(ac, t, d) { tone(ac, d, { freq: 425, at: t, dur: 1, gain: 0.05 }); } };
}
export function previewRingtone(name) {
  try { const ac = new AudioContext(); ringtone(name).play(ac, ac.currentTime + 0.05, ac.destination); setTimeout(() => ac.close(), 7000); } catch {}
}
