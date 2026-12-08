// In-app QR scanner. Codes are read where Echo runs (an installed Echo and the browser do not share
// their data, so the phone's camera app, which opens links in the browser, is not enough).
// Decoder: the browser's own BarcodeDetector where it reads QR codes (Chrome on Android with Google
// Play services, Chrome on macOS). Elsewhere a JavaScript decoder from vendor/, once one is shipped.
// Camera frames are only read in memory, on this device.

// Set to the vendored file (e.g. "vendor/jsQR-1.4.0.js") once it is in the manifest: the integrity
// guard blocks any file that is not.
const FALLBACK_DECODER = null;

let fallbackLoad = null;
function loadFallback() {
  if (!FALLBACK_DECODER) return Promise.resolve(null);
  if (window.jsQR) return Promise.resolve(window.jsQR);
  fallbackLoad ??= new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = FALLBACK_DECODER;
    s.onload = () => resolve(window.jsQR || null);
    s.onerror = () => { fallbackLoad = null; resolve(null); };
    document.head.append(s);
  });
  return fallbackLoad;
}

// A function (video) => Promise<text | null>, or null when this browser cannot read QR codes.
async function decoder() {
  if ("BarcodeDetector" in window) {
    try {
      if ((await window.BarcodeDetector.getSupportedFormats()).includes("qr_code")) {
        const d = new window.BarcodeDetector({ formats: ["qr_code"] });
        return async (video) => (await d.detect(video))[0]?.rawValue || null;
      }
    } catch {}
  }
  const jsQR = await loadFallback();
  if (!jsQR) return null;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  return async (video) => {
    const w = video.videoWidth, hgt = video.videoHeight;
    if (!w || !hgt) return null;
    const k = Math.min(1, 720 / Math.max(w, hgt));
    canvas.width = Math.round(w * k);
    canvas.height = Math.round(hgt * k);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: "attemptBoth" })?.data || null;
  };
}

export const canScan = () => !!navigator.mediaDevices?.getUserMedia;

// What Echo understands in a scanned code: an invitation (#i=) or a linked-device offer (#l=), as a
// full link (any Echo address) or the bare fragment. Returns the fragment to open, or null.
export function echoFragment(text) {
  const m = String(text || "").trim().match(/(?:^|[#&])([il])=([A-Za-z0-9_-]{16,})/);
  return m ? `#${m[1]}=${m[2]}` : null;
}

// Camera + decoding loop. onCode(text) returns true to stop scanning.
export class Scanner {
  constructor(onCode) { this.onCode = onCode; this.stream = null; this.timer = null; this.stopped = false; }

  async start(video) {
    const decode = await decoder();
    if (!decode) throw Object.assign(new Error("no QR decoder"), { key: "scan.noDecoder" });
    if (this.stopped) return;
    this.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    if (this.stopped) { this.stop(); return; }
    video.srcObject = this.stream;
    await video.play().catch(() => {});
    let last = "";
    const tick = async () => {
      if (this.stopped) return;
      let text = null;
      try { if (video.readyState >= 2) text = await decode(video); } catch {}
      if (this.stopped) return;
      if (text && text !== last) {
        last = text;
        if (this.onCode(text)) return this.stop();
      }
      this.timer = setTimeout(tick, 200);
    };
    tick();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.stream?.getTracks().forEach((tr) => tr.stop());
    this.stream = null;
  }
}
