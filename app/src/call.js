import { formatLocale, getRegion } from "./i18n.js";
// 1:1 audio and video calls, peer to peer (WebRTC). No media server: audio and video go straight from
// one browser to the other, encrypted by DTLS-SRTP. The session descriptions (with the DTLS
// fingerprints and the network addresses) travel inside the Echo conversation, so they are encrypted
// and authenticated by MLS: nobody can put themselves in the middle of the media.
//
// To find each other behind home routers, each side asks public STUN servers for its public address.
// They see the IP address and that a call is being set up, nothing else. There is no TURN relay:
// networks that forbid direct connections (some mobile and corporate networks) cannot call for now.
// Session descriptions are sent complete (no "trickle"): one offer, one answer.

// European STUN servers, each run by a different operator and hosted in Europe (all answered, December
// 2026; tools/audit.py checks them before every release). The browser asks every server it is given, so
// each call draws two at random: no single operator sees every call, and one down still leaves the other.
export const STUN_POOL = [
  "stun:stun.linphone.org:3478", // Belledonne Communications, France
  "stun:stun.ippi.fr:3478", // ippi, France
  "stun:stun.voys.nl:3478", // Voys, Netherlands
  "stun:stun.1und1.de:3478", // 1&1 / IONOS, Germany
  "stun:stun.t-online.de:3478", // Deutsche Telekom, Germany
  "stun:stun.easybell.de:3478", // easybell, Germany
  "stun:stun.nextcloud.com:443", // Nextcloud, Germany (port 443: let through by most filtered networks)
  "stun:stun.tel.lu:3478", // Luxembourg
];
export function drawStun(n = 2) {
  const pool = [...STUN_POOL], out = [];
  while (out.length < n && pool.length) out.push(pool.splice(crypto.getRandomValues(new Uint32Array(1))[0] % pool.length, 1)[0]);
  return [{ urls: out }];
}
const RING_MS = 45000; // unanswered after that
const OFFER_FRESH_MS = 60000; // older offers (received late, from the backlog) are ignored

// Group calls (mesh): every participant sends straight to every other one, no media server. What makes
// it fit a mobile uplink is a very small budget per stream: video at 160×120, 5 frames per second, at
// most 60 kbit/s; audio (Opus) at most 24 kbit/s. Six people: five streams up, about 400 kbit/s.
export const GROUP_MAX = 8; // people in the conversation, for the call button
export const GROUP_VIDEO = { width: 160, height: 120, frameRate: 5 };
const GROUP_VIDEO_BPS = 60000;
const GROUP_AUDIO_BPS = 24000;
const JOIN_WAIT_MS = 45000; // joined, and nobody connected after that: the call is over (mobile networks: signalling can take 15 s)
// Joining a call already going on: while in a group call, each participant says "here" every 40 s, in an
// event relays keep for a minute only. Members who open Echo later (or declined, or missed the ringing)
// learn from these who is in the call, and can join. Not heard for 90 s: gone.
const HERE_EVERY_MS = 40000;
const HERE_FRESH_MS = 90000;
// Video only to those who show it: each screen shows the video of the last people who spoke (at most
// VIDEO_SLOTS), the others as their picture, and tells each participant, over a data channel of their own
// connection, whether it shows them. Nobody's video is sent where it is not shown (nor to a screen that is
// hidden): with six or more people, that is most of the uplink.
export const VIDEO_SLOTS = 4;
const SPOKE_LEVEL = 0.02; // audio level (0 to 1) above which someone is speaking
const SHOWN_MIN_MS = 4000; // shown at least that long before giving way to someone who spoke since
// Relaying through a participant: when two participants cannot reach each other, a third one connected to
// both forwards the audio of each to the other, on spare audio lines every connection has from the start
// (RELAY_SLOTS, nothing sent on them otherwise). Audio only. The relay is in the call anyway (it hears
// both directly); it forwards what it receives, re-encoded, over its own encrypted connections.
export const RELAY_SLOTS = 2;
const RELAY_AUDIO_BPS = 16000;
const RELAY_ASK_EVERY_MS = 10000; // asked again while someone in the call stays out of reach

// Does a session description offer an IPv6 address? Echo connects devices directly, with no relay of
// any kind: between a mobile network (behind the operator's shared IPv4 address) and anything else, that
// works only with IPv6 on both sides. When a connection fails, the app says who lacks it.
const hasV6 = (sdp) => (sdp || "").split("\n").some((l) => { if (!l.startsWith("a=candidate:")) return false; const f = l.trim().split(" "); return f[4]?.includes(":"); });
// failInfo: { name, us, them } -> the notice to show, or null when both sides had IPv6.
function v6Reason(f) {
  if (!f) return null;
  if (!f.us) return ["call.noIPv6Me", {}];
  if (!f.them) return ["call.noIPv6Them", { name: f.name }];
  return null;
}

// What happens in a call, for remote debugging (no addresses, no session descriptions).
const trace = (...a) => console.info("call:", ...a);

// A group call's relaying bookkeeping: who we cannot reach, who is relayed to us (and by whom), what we
// relay for others, the relay offers we took.
const relayState = () => ({ unreachable: new Map(), relayed: new Map(), relaying: [], relayPending: new Map() });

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

// Video codecs that do well at very low bitrates first (AV1, then VP9), where the browser has them.
function preferCodecs(pc) {
  const caps = typeof RTCRtpReceiver !== "undefined" && RTCRtpReceiver.getCapabilities?.("video")?.codecs;
  if (!caps) return;
  const rank = (c) => ({ "video/AV1": 0, "video/VP9": 1, "video/VP8": 2, "video/H264": 3 })[c.mimeType] ?? 4;
  const order = [...caps].sort((a, b) => rank(a) - rank(b));
  for (const t of pc.getTransceivers()) {
    if ((t.sender.track?.kind || t.receiver.track?.kind) !== "video") continue;
    try { t.setCodecPreferences(order); } catch {}
  }
}
// The group budget, per stream, in three levels chosen for each connection from what the network allows
// (adapt): "normal" video 160 px wide, 5 frames per second, at most 60 kbit/s, audio 24 kbit/s; "low"
// video 80 px wide, 2 frames per second, at most 10 kbit/s, audio 12 kbit/s; "audio" no video at all,
// audio 10 kbit/s. Opus stays clear down to about 8 kbit/s.
export const TIERS = {
  normal: { width: GROUP_VIDEO.width, fps: GROUP_VIDEO.frameRate, video: GROUP_VIDEO_BPS, audio: GROUP_AUDIO_BPS },
  low: { width: 80, fps: 2, video: 10000, audio: 12000 },
  audio: { width: 80, fps: 1, video: 0, audio: 10000 },
};
// wanted: the other side shows our video (else none is sent to it).
async function limitSenders(pc, tier = "normal", wanted = true) {
  const t = TIERS[tier];
  for (const s of pc.getSenders()) {
    if (!s.track) continue;
    const p = s.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    if (s.track.kind === "video") {
      const w = s.track.getSettings?.().width || GROUP_VIDEO.width;
      Object.assign(p.encodings[0], { active: t.video > 0 && wanted, maxBitrate: Math.max(t.video, 5000), maxFramerate: t.fps, scaleResolutionDownBy: Math.max(1, w / t.width) });
      p.degradationPreference = "maintain-resolution";
    } else Object.assign(p.encodings[0], { maxBitrate: s.relaying ? Math.min(t.audio, RELAY_AUDIO_BPS) : t.audio });
    try { await s.setParameters(p); } catch (e) { console.warn("call: limits not applied", e); }
  }
}
// Which level a connection can take, from its statistics: the bandwidth WebRTC estimates towards that
// person, the share of packets lost on the way (reported by them), the round trip time.
export function tierFor({ avail, loss, rtt }, current) {
  const order = ["audio", "low", "normal"];
  // Losses and round trip decide. WebRTC's bandwidth estimate only counts when it collapses: it stays
  // low while little is sent (seen on 4G: 72 kbit/s estimated, no loss, 58 ms), so it cannot be a
  // reason to stay down.
  const terrible = (avail && avail < 25000) || loss > 0.2 || rtt > 1.5;
  const bad = (avail && avail < 50000) || loss > 0.08 || rtt > 0.8;
  const good = (!avail || avail >= 50000) && loss < 0.02 && rtt < 0.4;
  if (terrible) return "audio";
  if (bad) return order.indexOf(current) > 1 ? "low" : current;
  if (good) return order[Math.min(order.indexOf(current) + 1, 2)];
  return current;
}

export class Calls {
  constructor(client, { onChange, onLine, onNotice, quiet, t }) {
    this.client = client;
    this.quiet = quiet || (() => false); // a call that must not ring (calls set to silent, a muted conversation)
    this.onNotice = onNotice || (() => {});
    this.onChange = onChange; // the call screen must be redrawn
    this.onLine = onLine; // (convId, key, params): a line in the conversation
    this.t = t;
    this.call = null; // { cid, convId, dir, video, status, peerName, pc, local, remote, started, connected, muted, cameraOff, offer }
    this.ongoing = new Map(); // group calls going on: convId -> { cid, video, people: Map(key -> { name, seen }) }
    client.onCall = (conv, sender, m, mine) => this.onSignal(conv, sender, m, mine);
    // A hidden screen shows nobody: no video is sent to it meanwhile.
    try { document.addEventListener("visibilitychange", () => { if (this.call?.group) this.chooseShown(this.call, true); }); } catch {}
    // Forget participants not heard for a while (their app closed without saying goodbye).
    setInterval(() => { if (this.prune()) this.onChange(); }, 15000);
  }

  async media(video, group = false) {
    if (window.OC_FAKE_MEDIA) return fakeMedia(video);
    const v = !video ? false : group
      ? { facingMode: "user", width: { ideal: GROUP_VIDEO.width }, height: { ideal: GROUP_VIDEO.height }, frameRate: { ideal: GROUP_VIDEO.frameRate, max: 15 } }
      : { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } };
    return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: v });
  }

  peer() {
    const c0 = this.call;
    if (c0) c0.ice ||= drawStun(); // drawn once per call
    const pc = new RTCPeerConnection({ iceServers: this.client.tor ? [] : c0?.ice || drawStun() });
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
      if (pc.connectionState === "failed") {
        c.failInfo = { name: c.peerName, us: hasV6(pc.localDescription?.sdp), them: hasV6(pc.remoteDescription?.sdp) };
        this.end("failed");
      }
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
    if (conv.kind === "group") return this.startGroup(conv, video);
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
    if (c.group) return this.joinGroup(c);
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
  hangup() { this.end(this.call?.status === "connected" ? "hangup" : this.call?.dir === "out" ? "cancelled" : this.call?.group && this.call.status !== "incoming" ? "hangup" : "declined"); }

  // Ends the call here; tells the other side unless the end came from there (remote) or from another of
  // our own devices; writes a line in the conversation.
  end(reason, { remote = false } = {}) {
    const c = this.call;
    if (!c) return;
    this.call = null;
    this.stopRing();
    clearInterval(c.here);
    clearInterval(c.adapting);
    clearInterval(c.watching);
    try { c.pc?.close(); } catch {}
    for (const p of c.peers?.values() || []) { try { p.pc.close(); } catch {} }
    c.local?.getTracks().forEach((tr) => tr.stop());
    const why = !c.connected && v6Reason(c.failInfo);
    if (why) this.onNotice(why[0] + "Long", why[1]);
    if (c.group) {
      // Leaving a group call: the others drop our connection; declining or missing it tells nobody.
      if (c.status !== "incoming" && reason !== "elsewhere") this.client.sendCall(c.convId, { k: "leave", cid: c.cid }).catch(() => {});
      const dur = c.connected ? Math.round((Date.now() - c.connected) / 1000) : 0;
      const line = dur ? ["call.groupLine", { dur: `${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, "0")}` }]
        : reason === "elsewhere" ? null
        : why ? why
        : ["failed", "media"].includes(reason) ? [`call.${reason}`, {}]
        : c.dir === "in" ? (reason === "declined" ? null : ["call.groupMissed", { name: c.from }])
        : ["call.groupNoAnswer", {}];
      if (line) this.onLine(c.convId, line[0], line[1]);
      this.onChange();
      return;
    }
    if (!remote && reason !== "elsewhere") this.client.sendCall(c.convId, { k: "end", cid: c.cid, r: reason }).catch(() => {});
    const dur = c.connected ? Math.round((Date.now() - c.connected) / 1000) : 0;
    let line = null;
    if (dur) line = ["call.line", { dur: `${Math.floor(dur / 60)}:${String(dur % 60).padStart(2, "0")}` }];
    else if (reason === "elsewhere") line = null;
    else if (why) line = why;
    else if (["failed", "media"].includes(reason)) line = [`call.${reason}`, {}];
    else if (c.dir === "in") line = reason === "declined" ? ["call.youDeclined", {}] : ["call.missed", {}];
    else line = { noAnswer: ["call.noAnswer", {}], declined: ["call.declined", {}], busy: ["call.busy", { name: c.peerName }], cancelled: ["call.cancelled", {}] }[reason] || ["call.ended", {}];
    if (line) this.onLine(c.convId, line[0], line[1]);
    this.onChange();
  }

  async onSignal(conv, sender, m, mine) {
    if (conv.kind !== "group") trace("signal", m.k, mine ? "(mine)" : "", "call:", this.call?.status || "none");
    const c = this.call;
    if (conv.kind === "group") return this.onGroupSignal(conv, sender, m, mine);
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

  // --- group calls (mesh) ------------------------------------------------------------------------------
  // ring: the caller asks the group (a stored event for 90 s, with a wake-up). join: someone picks up;
  // everyone already in the call sends them an offer ({to: their device}), so offers never cross.
  // offer/answer {to}: one connection per pair, signed inside MLS like 1:1 calls. leave: gone.
  inCall(c) { return c && c.group && ["waiting", "joining", "connected"].includes(c.status); }

  async startGroup(conv, video) {
    const cid = newCid();
    this.call = { group: true, cid, convId: conv.id, dir: "out", video, status: "starting", peerName: conv.label || conv.name || "", started: Date.now(), peers: new Map(), ...relayState() };
    this.onChange();
    try { this.call.local = await this.media(video, true); } catch (e) { trace("media failed", e?.name, e?.message); this.end("media"); return; }
    if (this.call?.cid !== cid) return;
    this.call.status = "waiting";
    this.ringback();
    this.onChange();
    const ok = await this.client.sendCall(conv.id, { k: "ring", cid, video });
    if (!ok) { this.end("failed"); return; }
    this.heartbeat(this.call);
    setTimeout(() => { const c = this.call; if (c?.cid === cid && c.status === "waiting" && !c.peers.size) this.end("noAnswer"); }, RING_MS);
  }

  async joinGroup(c) {
    c.status = "joining";
    this.stopRing();
    this.onChange();
    try { c.local = await this.media(c.video, true); } catch (e) { trace("media failed", e?.name, e?.message); this.end("media"); return; }
    if (this.call !== c) return;
    trace("joining", c.cid);
    await this.client.sendCall(c.convId, { k: "join", cid: c.cid, video: c.video });
    this.heartbeat(c);
    setTimeout(() => { if (this.call === c && c.status === "joining" && ![...c.peers.values()].some((p) => p.connected)) this.end("failed"); }, JOIN_WAIT_MS);
  }

  // One connection to one other participant: our audio and video, RELAY_SLOTS spare audio lines (added by
  // the side that makes the offer, opened both ways by the other), and a data channel (negotiated, id 0)
  // for what the two say to each other during the call (see onPeerMessage).
  groupPeer(c, sender, { offerer = false } = {}) {
    const old = c.peers.get(sender.key);
    if (old) { try { old.pc.close(); } catch {} this.forgetPeer(c, old.key); }
    c.ice ||= drawStun(); // the same two for every connection of this call
    const pc = new RTCPeerConnection({ iceServers: this.client.tor ? [] : c.ice });
    const p = { key: sender.key, name: sender.name || "", pc, remote: new MediaStream(), connected: false, created: Date.now(), tier: "normal", goodSince: 0, show: true, wanted: true, spoke: 0, shownAt: Date.now(), offerer };
    c.peers.set(sender.key, p);
    // A spare line's track is someone else's audio, relayed: kept apart (see the "slot" message).
    pc.ontrack = (e) => { if (c.peers.get(p.key) !== p || this.isSlot(p, e.transceiver)) return; p.remote.addTrack(e.track); this.onChange(); };
    pc.onconnectionstatechange = () => {
      if (this.call !== c || c.peers.get(p.key) !== p) return;
      if (pc.connectionState === "connected" && !p.connected) {
        p.connected = true;
        if (c.status !== "connected") { c.status = "connected"; c.connected = Date.now(); this.stopRing(); }
        // Reached directly after all: no relay needed for them any more.
        c.unreachable.delete(p.key);
        const r = c.relayed.get(p.key);
        if (r) { c.relayed.delete(p.key); this.sendDc(c.peers.get(r.via), { t: "drop", k: p.key }); }
        this.onChange();
      }
      trace("peer", p.name, pc.connectionState, "ice:", pc.iceConnectionState);
      if (pc.connectionState === "failed" || pc.connectionState === "connected") {
        // Which kinds of addresses were tried (no addresses themselves): host/srflx, IPv4/IPv6, and the pairs.
        const kind = (c) => `${c.candidateType}/${c.protocol}/${String(c.address || c.ip || "").includes(":") ? "v6" : "v4"}`;
        pc.getStats().then((r) => { const l = [], rm = [], pairs = []; r.forEach((s) => { if (s.type === "local-candidate") l.push(kind(s)); if (s.type === "remote-candidate") rm.push(kind(s)); if (s.type === "candidate-pair") pairs.push(s.state); }); trace("candidates", p.name, "local", [...new Set(l)].join(" "), "| remote", [...new Set(rm)].join(" "), "| pairs", pairs.join(",")); }).catch(() => {});
      }
      if (pc.connectionState === "failed") this.peerFailed(c, p);
    };
    for (const tr of c.local.getTracks()) {
      const snd = pc.addTrack(tr, c.local);
      if (tr.kind === "audio") p.audioSender = snd; else p.videoSender = snd;
    }
    if (offerer) for (let i = 0; i < RELAY_SLOTS; i++) pc.addTransceiver("audio", { direction: "sendrecv" });
    p.dc = pc.createDataChannel("echo", { negotiated: true, id: 0 });
    p.dc.onopen = () => { this.sendDc(p, { t: "want", v: p.show }); if (c.unreachable.size) this.askRelay(c, true); };
    p.dc.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m && typeof m === "object" && typeof m.t === "string") this.onPeerMessage(c, p, m).catch((x) => console.warn("call: peer message", x));
    };
    preferCodecs(pc);
    return p;
  }
  // A spare audio line (not the one carrying the other's own voice).
  isSlot(p, tr) { return !!tr && tr.receiver.track?.kind === "audio" && tr.sender !== p.audioSender; }
  slots(p) { return p.pc.getTransceivers().filter((t) => !t.stopped && t.mid != null && this.isSlot(p, t)); }
  // Answering: the spare lines of the offer, open both ways.
  openSlots(p) { for (const t of p.pc.getTransceivers()) if (this.isSlot(p, t) && !t.stopped) { try { t.direction = "sendrecv"; } catch {} } }
  sendDc(p, m) { if (p?.dc?.readyState === "open") { try { p.dc.send(JSON.stringify(m)); } catch {} } }
  // The audio track we receive from a participant (their own voice).
  voiceOf(p) { return p?.pc.getTransceivers().find((t) => t.sender === p.audioSender)?.receiver.track || null; }

  // A connection that could not be made (or broke): dropped, and someone else is asked to relay them.
  peerFailed(c, p) {
    if (this.call !== c || c.peers.get(p.key) !== p) return;
    p.failed = true;
    c.failInfo ||= { name: p.name, us: p.v6us !== false, them: p.v6them !== false };
    if (!p.v6us || !p.v6them) c.failInfo = { name: p.name, us: !!p.v6us, them: !!p.v6them };
    c.unreachable.set(p.key, { name: p.name, since: Date.now() });
    this.dropPeer(c, p.key);
    if (this.call !== c) return;
    // Nobody else in the call and never connected: no point waiting (the line says why).
    const conv = this.client.convs.find((x) => x.id === c.convId);
    const others = this.othersInCall(c).filter((k) => !c.unreachable.has(k));
    if (c.status !== "connected" && !c.peers.size && (c.status === "joining" ? !others.length : (conv?.people?.length || 0) <= 2)) { this.end("failed"); return; }
    this.askRelay(c, true);
  }
  // Who else is in this call, from what the group hears (ring, join, here).
  othersInCall(c) {
    const o = this.ongoing.get(c.convId), me = this.client.myKey(this.client.convs.find((x) => x.id === c.convId));
    return o?.cid === c.cid ? [...o.people.keys()].filter((k) => k !== me) : [];
  }

  dropPeer(c, key) {
    const p = c.peers.get(key);
    if (!p) return;
    try { p.pc.close(); } catch {}
    c.peers.delete(key);
    this.forgetPeer(c, key);
    if (c.status === "connected" && !c.peers.size) { this.end("hangup"); return; } // everyone else left
    this.onChange();
  }
  // A connection gone: the relays through it, and the relays we did for it or of it.
  forgetPeer(c, key) {
    for (const [y, r] of c.relayed) if (r.via === key) { c.relayed.delete(y); if (!c.unreachable.has(y)) c.unreachable.set(y, { name: r.name, since: Date.now() }); }
    for (const r of [...c.relaying]) {
      if (r.x !== key && r.y !== key) continue;
      try { r.tr.sender.replaceTrack(null); r.tr.sender.relaying = false; } catch {}
      c.relaying = c.relaying.filter((x) => x !== r);
      if (r.y === key) this.sendDc(c.peers.get(r.x), { t: "gone", k: key });
    }
  }

  // --- relaying through a participant ----------------------------------------------------------------
  // X cannot reach Y: X asks everyone it is connected to ("need" Y); whoever is connected to Y and has a
  // spare line towards X answers ("can"); X takes the first ("take"); the relay puts Y's voice on that
  // line and says which ("slot"). "drop": not needed any more; "gone": Y is no longer reachable from there.
  askRelay(c, now = false) {
    if (this.call !== c) return;
    for (const [y, u] of c.unreachable) {
      if (c.relayed.has(y)) continue;
      if (!now && Date.now() - (u.asked || 0) < RELAY_ASK_EVERY_MS) continue;
      u.asked = Date.now();
      for (const p of c.peers.values()) if (p.connected) this.sendDc(p, { t: "need", k: y });
    }
  }
  async onPeerMessage(c, p, m) {
    if (this.call !== c || c.peers.get(p.key) !== p) return;
    const k = typeof m.k === "string" ? m.k : null;
    if (m.t === "want") {
      const v = m.v !== false;
      if (v === p.wanted) return;
      p.wanted = v;
      trace("video to", p.name, v ? "on" : "off");
      await limitSenders(p.pc, p.tier, p.wanted);
      return;
    }
    if (!k || k === p.key) return;
    if (m.t === "need") {
      const y = c.peers.get(k);
      if (!y?.connected || !this.voiceOf(y) || c.relaying.some((r) => r.x === p.key && r.y === k)) return;
      if (this.slots(p).some((t) => !t.sender.track)) this.sendDc(p, { t: "can", k });
      return;
    }
    if (m.t === "can") {
      if (!c.unreachable.has(k) || c.relayed.has(k)) return;
      const pend = c.relayPending.get(k);
      if (pend && Date.now() - pend.at < 5000) return; // another one was taken first
      c.relayPending.set(k, { via: p.key, at: Date.now() });
      this.sendDc(p, { t: "take", k });
      return;
    }
    if (m.t === "take") {
      const y = c.peers.get(k), voice = this.voiceOf(y);
      const tr = this.slots(p).find((t) => !t.sender.track);
      if (!y?.connected || !voice || !tr) { this.sendDc(p, { t: "gone", k }); return; }
      tr.sender.relaying = true;
      await tr.sender.replaceTrack(voice);
      c.relaying.push({ x: p.key, y: k, tr });
      await limitSenders(p.pc, p.tier, p.wanted);
      trace("relaying", y.name, "to", p.name);
      this.sendDc(p, { t: "slot", k, mid: tr.mid });
      return;
    }
    if (m.t === "slot") {
      const tr = p.pc.getTransceivers().find((t) => t.mid === m.mid);
      c.relayPending.delete(k);
      if (!tr || !this.isSlot(p, tr) || !c.unreachable.has(k) || c.relayed.has(k)) { this.sendDc(p, { t: "drop", k }); return; }
      // Their name as we know it (not as the relay says).
      c.relayed.set(k, { key: k, name: c.unreachable.get(k).name, via: p.key, viaName: p.name, mid: m.mid, remote: new MediaStream([tr.receiver.track]) });
      trace("relayed", c.unreachable.get(k).name, "by", p.name);
      this.onChange();
      return;
    }
    if (m.t === "drop") {
      for (const r of c.relaying.filter((r) => r.x === p.key && r.y === k)) {
        try { await r.tr.sender.replaceTrack(null); r.tr.sender.relaying = false; } catch {}
        c.relaying = c.relaying.filter((x) => x !== r);
      }
      return;
    }
    if (m.t === "gone") {
      if (c.relayPending.get(k)?.via === p.key) c.relayPending.delete(k);
      if (c.relayed.get(k)?.via === p.key) { c.relayed.delete(k); this.onChange(); }
    }
  }

  // --- video only to those who show it ----------------------------------------------------------------
  // Every second: who is speaking (the level of their audio), then which videos this screen shows: the
  // last people who spoke, at most VIDEO_SLOTS (this.videoSlots in tests), none while the screen is hidden;
  // someone shown stays at least SHOWN_MIN_MS. Each is told whether we show them.
  watch(c) {
    if (this.call !== c) { clearInterval(c.watching); return; }
    for (const p of c.peers.values()) {
      if (!p.connected) continue;
      const tr = p.pc.getTransceivers().find((t) => t.sender === p.audioSender);
      const lvl = tr?.receiver.getSynchronizationSources?.()[0]?.audioLevel || 0;
      if (lvl > SPOKE_LEVEL) p.spoke = Date.now();
    }
    this.chooseShown(c);
    // Someone in the call we have no connection with (their offer never came): out of reach too.
    if (c.status === "connected" && Date.now() - (c.connected || 0) > 20000) {
      const o = this.ongoing.get(c.convId);
      for (const k of this.othersInCall(c)) {
        if (c.peers.has(k) || c.unreachable.has(k) || c.relayed.has(k)) continue;
        if (Date.now() - (o.people.get(k)?.seen || 0) > HERE_FRESH_MS) continue;
        c.unreachable.set(k, { name: o.people.get(k).name, since: Date.now() });
      }
    }
    this.askRelay(c);
  }
  chooseShown(c) {
    if (this.call !== c || !c.video) return;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const slots = this.videoSlots ?? VIDEO_SLOTS, now = Date.now();
    const live = [...c.peers.values()].filter((p) => p.connected);
    const recent = (a, b) => b.spoke - a.spoke || a.created - b.created;
    const shown = hidden ? [] : live.filter((p) => p.show).sort(recent);
    while (shown.length > slots) shown.pop();
    if (!hidden) {
      for (const q of live.filter((p) => !shown.includes(p)).sort(recent)) {
        if (shown.length < slots) { shown.push(q); continue; }
        const weakest = shown.filter((w) => now - w.shownAt >= SHOWN_MIN_MS && q.spoke > w.spoke).sort(recent).at(-1);
        if (weakest) shown.splice(shown.indexOf(weakest), 1, q);
      }
    }
    let changed = false;
    for (const p of live) {
      const v = shown.includes(p);
      if (v === p.show) continue;
      p.show = v;
      if (v) p.shownAt = now;
      this.sendDc(p, { t: "want", v });
      changed = true;
    }
    if (changed) this.onChange();
  }

  // Who is in which group call, from what the group hears (ring, join, here, leave).
  track(conv, sender, m) {
    if (!["ring", "join", "here", "leave"].includes(m.k) || Date.now() - m.ts > HERE_FRESH_MS) return;
    let o = this.ongoing.get(conv.id);
    if (m.k === "leave") {
      if (o?.cid === m.cid) { o.people.delete(sender.key); if (!o.people.size) this.ongoing.delete(conv.id); }
    } else {
      if (!o || o.cid !== m.cid) { o = { cid: m.cid, video: m.video, people: new Map() }; this.ongoing.set(conv.id, o); }
      if (m.k === "ring") o.video = m.video;
      o.people.set(sender.key, { name: sender.name || "", seen: Math.min(Date.now(), m.ts + 5000) });
    }
    this.onChange();
  }
  prune() {
    let changed = false;
    for (const [id, o] of this.ongoing) {
      for (const [k, p] of o.people) if (Date.now() - p.seen > HERE_FRESH_MS) { o.people.delete(k); changed = true; }
      if (!o.people.size) { this.ongoing.delete(id); changed = true; }
    }
    return changed;
  }
  // A group call going on in this conversation that we are not in: { cid, video, names } or null.
  ongoingIn(convId) {
    this.prune();
    const o = this.ongoing.get(convId);
    if (!o || this.call?.cid === o.cid) return null;
    return { cid: o.cid, video: o.video, names: [...o.people.values()].map((p) => p.name) };
  }
  // Joining it from the conversation's banner.
  async joinOngoing(convId) {
    const o = this.ongoing.get(convId);
    const conv = this.client.convs.find((x) => x.id === convId);
    if (this.call || !o || !conv) return;
    this.call = { group: true, cid: o.cid, convId, dir: "in", video: !!o.video, status: "incoming", peerName: conv.label || conv.name || "", from: "", started: Date.now(), peers: new Map(), ...relayState() };
    await this.joinGroup(this.call);
  }
  // Every 3 s, for each connection: down a level at once when the network is bad, back up one level
  // after 15 s of good network. this.forceTier (tests): that level for every connection.
  async adapt(c) {
    if (this.call !== c) { clearInterval(c.adapting); return; }
    for (const p of c.peers.values()) {
      if (!p.connected) continue;
      let next = this.forceTier;
      if (!next) {
        let avail = 0, rtt = 0, lost = 0, sent = 0;
        try {
          (await p.pc.getStats()).forEach((s) => {
            if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") { avail = s.availableOutgoingBitrate || 0; rtt = s.currentRoundTripTime || 0; }
            if (s.type === "remote-inbound-rtp") { lost += s.packetsLost || 0; }
            if (s.type === "outbound-rtp") { sent += s.packetsSent || 0; }
          });
        } catch { continue; }
        const loss = p.lastSent != null && sent > p.lastSent ? Math.max(0, (lost - p.lastLost) / (sent - p.lastSent)) : 0;
        p.lastLost = lost; p.lastSent = sent;
        const want = tierFor({ avail, loss, rtt }, p.tier);
        const up = ["audio", "low", "normal"].indexOf(want) > ["audio", "low", "normal"].indexOf(p.tier);
        if (up) { p.goodSince ||= Date.now(); if (Date.now() - p.goodSince < 15000) continue; } else p.goodSince = 0;
        next = want;
      }
      if (next === p.tier) continue;
      trace("level", p.name, p.tier, "->", next);
      p.tier = next;
      p.goodSince = 0;
      await limitSenders(p.pc, next, p.wanted);
      this.onChange();
    }
  }

  heartbeat(c) {
    clearInterval(c.here);
    clearInterval(c.adapting);
    clearInterval(c.watching);
    c.adapting = setInterval(() => this.adapt(c).catch(() => {}), 3000);
    c.watching = setInterval(() => { try { this.watch(c); } catch (e) { console.warn("call: watch", e); } }, 1000);
    c.here = setInterval(() => {
      if (this.call !== c) { clearInterval(c.here); return; }
      this.client.sendCall(c.convId, { k: "here", cid: c.cid, video: c.video }).catch(() => {});
    }, HERE_EVERY_MS);
  }

  async onGroupSignal(conv, sender, m, mine) {
    trace("group signal", m.k, "from", sender.name, mine ? "(mine)" : "", "to me:", m.to ? m.to === this.client.myKey(conv) : "-", "call:", this.call?.status || "none", this.call?.cid === m.cid ? "same cid" : "other cid");
    this.track(conv, sender, m);
    const c = this.call;
    const me = this.client.myKey(conv);
    if (m.k === "ring") {
      if (mine || c) return; // our own other device calling, or already in a call
      if (Date.now() - m.ts > OFFER_FRESH_MS || this.client.tor) return;
      this.call = { group: true, cid: m.cid, convId: conv.id, dir: "in", video: m.video, status: "incoming", peerName: conv.label || conv.name || "", from: sender.name || "", started: Date.now(), peers: new Map(), ...relayState() };
      this.ring();
      this.onChange();
      const cid = m.cid;
      setTimeout(() => { if (this.call?.cid === cid && this.call.status === "incoming") this.end("noAnswer", { remote: true }); }, RING_MS);
      return;
    }
    if (!c?.group || c.cid !== m.cid) return;
    if (m.k === "join") {
      if (mine && c.status === "incoming") { this.end("elsewhere"); return; } // picked up on another of our devices
      if (!this.inCall(c) || !c.local || sender.key === me) return;
      // A join older than our connection to them (the relays keep joins a minute): nothing new.
      const known = c.peers.get(sender.key);
      if (known && m.ts <= known.created) return;
      const p = this.groupPeer(c, sender, { offerer: true });
      await p.pc.setLocalDescription(await p.pc.createOffer());
      await limitSenders(p.pc, p.tier, p.wanted);
      const sdp = await this.described(p.pc);
      if (this.call !== c || c.peers.get(p.key) !== p) return;
      p.v6us = hasV6(sdp);
      await this.client.sendCall(c.convId, { k: "offer", cid: c.cid, to: p.key, sdp, video: c.video });
      if (this.blocked?.has(p.name)) setTimeout(() => this.peerFailed(c, p), 300); // tests: as if no path between us
      return;
    }
    if (m.k === "offer") {
      if (m.to !== me || !this.inCall(c) || !c.local) return;
      // Offers crossed (two people picked up at once, each heard the other's join): the one with the smaller
      // key keeps its own offer, the other answers it. Otherwise both connections were lost.
      const ours = c.peers.get(sender.key);
      if (ours?.offerer && !ours.answered && !ours.connected && me < sender.key) { trace("offers crossed: keeping ours", sender.name); return; }
      const p = this.groupPeer(c, sender);
      if (this.blocked?.has(p.name)) { this.peerFailed(c, p); return; } // tests: as if no path between us
      p.v6them = hasV6(m.sdp);
      await p.pc.setRemoteDescription({ type: "offer", sdp: m.sdp });
      this.openSlots(p);
      await p.pc.setLocalDescription(await p.pc.createAnswer());
      await limitSenders(p.pc, p.tier, p.wanted);
      const sdp = await this.described(p.pc);
      if (this.call !== c || c.peers.get(p.key) !== p) return;
      p.v6us = hasV6(sdp);
      await this.client.sendCall(c.convId, { k: "answer", cid: c.cid, to: p.key, sdp });
      return;
    }
    if (m.k === "answer") {
      const p = c.peers.get(sender.key);
      if (m.to !== me || !p || p.answered) return;
      p.answered = true;
      p.v6them = hasV6(m.sdp);
      const kinds = (sdp) => [...new Set((sdp || "").split("\n").filter((x) => x.startsWith("a=candidate:")).map((x) => { const f = x.trim().split(" "); return `${f[7]}/${f[2].toLowerCase()}/${f[4].includes(":") ? "v6" : f[4].endsWith(".local") ? "mdns" : "v4"}`; }))].join(" ");
      trace("addresses", p.name, "ours:", kinds(p.pc.localDescription?.sdp), "| theirs:", kinds(m.sdp));
      await p.pc.setRemoteDescription({ type: "answer", sdp: m.sdp });
      return;
    }
    if (m.k === "leave") {
      c.unreachable.delete(sender.key);
      const r = c.relayed.get(sender.key);
      if (r) { c.relayed.delete(sender.key); this.sendDc(c.peers.get(r.via), { t: "drop", k: sender.key }); this.onChange(); } // their tile goes (dropPeer below knows no connection to them)
      this.dropPeer(c, sender.key);
      // Joining, and the last one known in the call has left (the caller gave up): nobody to connect to.
      const o = this.ongoing.get(conv.id);
      if (this.call === c && c.status === "joining" && !c.peers.size && (!o || o.cid !== c.cid || !o.people.size)) this.end("hangup");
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
    if (this.quiet(this.call?.convId)) return;
    if (window.EchoCall) return; // the Android app rings with the phone's own ringtone (Ringer.java)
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
