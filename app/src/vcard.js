// Contact cards (vCard 2.1, 3.0, 4.0: .vcf files, what the Contacts app exports or shares). Only what
// Echo needs: a name, a phone number, an email address, for each card of the file.
// Untrusted input: bounded, never interpreted beyond these three fields.

function unfold(text) {
  // Continuation lines start with a space or a tab (vCard 3/4); vCard 2.1 quoted-printable lines end with "=".
  return text.replace(/\r\n|\r/g, "\n").replace(/=\n/g, "").replace(/\n[ \t]/g, "");
}
function decodeQP(value, charset) {
  const bytes = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(value.slice(i + 1, i + 3))) { bytes.push(parseInt(value.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(value.charCodeAt(i) & 0xff);
  }
  try { return new TextDecoder(charset || "utf-8").decode(new Uint8Array(bytes)); } catch { return new TextDecoder().decode(new Uint8Array(bytes)); }
}
const unescape = (v) => v.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1");

export function parseVCards(text, max = 50) {
  if (typeof text !== "string") return [];
  const cards = [];
  let cur = null;
  for (const raw of unfold(text.slice(0, 1_000_000)).split("\n")) {
    const line = raw.trim();
    if (/^BEGIN:VCARD$/i.test(line)) { cur = { name: "", tel: "", email: "", n: "" }; continue; }
    if (/^END:VCARD$/i.test(line)) { if (cur && (cur.name || cur.n || cur.tel || cur.email)) cards.push(cur); cur = null; if (cards.length >= max) break; continue; }
    if (!cur) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const head = line.slice(0, colon), value = line.slice(colon + 1);
    const [prop, ...params] = head.split(";");
    const key = prop.replace(/^item\d+\./i, "").toUpperCase();
    const qp = params.some((p) => /ENCODING=QUOTED-PRINTABLE|^QUOTED-PRINTABLE$/i.test(p));
    const charset = (params.find((p) => /^CHARSET=/i.test(p)) || "").split("=")[1];
    const v = unescape(qp ? decodeQP(value, charset) : value).trim();
    if (key === "FN" && !cur.name) cur.name = v.slice(0, 60);
    else if (key === "N" && !cur.n) cur.n = v.split(";").slice(0, 2).reverse().filter(Boolean).join(" ").slice(0, 60); // given + family
    else if (key === "TEL" && !cur.tel) cur.tel = v.replace(/^tel:/i, "").replace(/[^\d+]/g, "").slice(0, 20);
    else if (key === "EMAIL" && !cur.email) cur.email = v.replace(/^mailto:/i, "").slice(0, 120);
  }
  return cards.map((c) => ({ name: c.name || c.n, tel: c.tel, email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email) ? c.email : "" }));
}
