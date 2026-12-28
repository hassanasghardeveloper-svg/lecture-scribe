// Teeno jagah (background, offscreen, popup) mein kaam aane wale chhote helpers — ek hi jagah.
const K = (sid) => "s:" + sid; // storage key ek transcript session ki
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const two = (n) => String(Math.floor(n)).padStart(2, "0");
// seconds -> "mm:ss" ya "h:mm:ss"
const ts = (x) => { x = Math.max(0, x || 0); const h = Math.floor(x / 3600); return (h ? h + ":" : "") + two((x % 3600) / 60) + ":" + two(x % 60); };
// transcript line -> text. Line = purana string (v2) | {h: section heading} | {s, e, t}
const lineTxt = (l, head = (h) => `\n== ${h} ==`) => (typeof l === "string" ? l : l.h ? head(l.h) : `[${ts(l.s)}] ${l.t}`);
const GEMINI = "https://generativelanguage.googleapis.com/v1beta";
const GEM_LLM = "gemini-3.1-flash-lite"; // free: ~15 requests/min, ~500/din
// 429: din ka quota = 1 ghanta band (phir dobara dekho), warna Google ka bataya waqt
const gemWait = (body) => (/per.?day/i.test(body) ? 3600 : Math.min(+(body.match(/(?:retry in |"retryDelay":\s*")([\d.]+)/i) || [])[1] || 30, 3600)) * 1000;
const isBadKey = (st, body) => st === 401 || st === 403 || /API_KEY_INVALID|API key not valid/i.test(body);
// ---- "Lafz theek karo" + course ki lafz-list ----
const STOP_EN = new Set("the and for with how what why this that from your you are of to in on a an is".split(" "));
const wordRe = (w) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{M}\\p{N}])`, "u");
// asal text (o) + jo fix band nahi kiye — har fix alag se wapas ho sakta hai
function rebuild(l) { let t = l.o; for (const f of l.fx || []) if (!f.off) t = t.replace(new RegExp(wordRe(f.f).source, "gu"), () => f.t); return t; }
// lafz ki ahmiyat: user ne likhe > title mein > seekhe hue (ginti se)
function topTerms(g, x, n) {
  const sc = new Map(), add = (w, v) => {
    w = (w || "").trim(); const k = w.toLowerCase();
    if (w.length > 1 && !STOP_EN.has(k) && !(g && g.deny && g.deny["*" + k])) sc.set(k, { w: sc.get(k)?.w || w, v: (sc.get(k)?.v || 0) + v });
  };
  (x.words || "").split(/\s*,\s*/).forEach((w) => add(w, 100));
  (`${x.title || ""} ${x.lesson || ""}`.match(/[A-Za-z][A-Za-z0-9+#.-]{2,}/g) || []).forEach((w) => add(w, 50));
  Object.values((g && g.t) || {}).forEach((t) => add(t.w, t.n));
  return [...sc.values()].sort((a, b) => b.v - a.v).slice(0, n).map((x) => x.w);
}
// 3+ dafa sahi nikla aur student ne wapas nahi kiya = transcript bante hi khud lagao
const trustedAlias = (g) => Object.fromEntries(Object.entries((g && g.alias) || {})
  .filter(([f, a]) => a.n >= 3 && !((g.deny || {})[`${f}→${a.to}`])).map(([f, a]) => [f, a.to]));
