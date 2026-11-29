// Teeno jagah (background, offscreen, popup) mein kaam aane wale chhote helpers — ek hi jagah.
const K = (sid) => "s:" + sid; // storage key ek transcript session ki
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const two = (n) => String(Math.floor(n)).padStart(2, "0");
// seconds -> "mm:ss" ya "h:mm:ss"
const ts = (x) => { x = Math.max(0, x || 0); const h = Math.floor(x / 3600); return (h ? h + ":" : "") + two((x % 3600) / 60) + ":" + two(x % 60); };
// transcript line -> text. Line = purana string (v2) | {h: section heading} | {s, e, t}
const lineTxt = (l, head = (h) => `\n== ${h} ==`) => (typeof l === "string" ? l : l.h ? head(l.h) : `[${ts(l.s)}] ${l.t}`);
const GROQ = "https://api.groq.com/openai/v1";
const LLM = "openai/gpt-oss-120b";
