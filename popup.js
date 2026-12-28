// Lecture Scribe — popup (shared.js se: K, two, ts, lineTxt, Gemini)
const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;
const DEF = { rate: "1.5", onend: "stop", lang: "ur-roman", chunk: "120",
  course: "", code: "LEC", words: "" };
const FIELDS = Object.keys(DEF);
const KNOWN = {}; // course -> file code

let tab, cur, page = null, mode = "t", painted = "", armedAt = 0;

// ---------- helpers ----------
const srtT = (x) => { x = Math.max(0, x); return `${two(x / 3600)}:${two((x % 3600) / 60)}:${two(x % 60)},${String(Math.floor((x % 1) * 1000)).padStart(3, "0")}`; };
const isLine = (l) => typeof l === "string" || !!l.t;
const toSrt = (lines) => {
  let n = 0;
  return lines.filter((l) => l && l.t && l.s != null)
    .map((l) => `${++n}\n${srtT(l.s)} --> ${srtT(Math.max(l.e || 0, l.s + 1))}\n${l.t}\n`).join("\n");
};
const cleanTitle = (t = "") => t.replace(/\s*[|\-–—]\s*(i\s?skills|watch|youtube).*$/i, "").replace(/^\(\d+\)\s*/, "").trim() || "Untitled";
const gemKey = () => $("gem").value.trim();
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (id) => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); const u = document.createElementNS("http://www.w3.org/2000/svg", "use"); u.setAttribute("href", "#" + id); s.append(u); return s; };
const lecTag = (s) => (s.lec ? `L${s.lec}` : ""); // har jagah ek jaisa: L5 (input bhi "5" dikhata hai)
const fileBase = (s) => {
  const t = (s.title || "transcript").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 70);
  return s.code && s.lec ? `${s.code}-L${s.lec}-${t}` : t;
};
const codeFor = (course) => {
  const name = (course || "").split(" - ")[0].trim();
  if (KNOWN[name.toLowerCase()]) return KNOWN[name.toLowerCase()];
  const w = name.replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  return (w.length > 1 ? w.slice(0, 3).map((x) => x[0]).join("") : (w[0] || "LEC").slice(0, 3)).toUpperCase();
};
// Google/Chrome ki English ghaltiyan -> aam zabaan + agla qadam
const friendly = (m = "") =>
  /429|rate.?limit/i.test(m) ? "Gemini ki limit poori ho gayi — thora ruko. Audio mehfooz hai, baad mein \"Dobara\" dabao."
  : /401|invalid.?api|ghalat/i.test(m) ? "Gemini key ghalat hai — Settings mein dobara paste karo."
  : /fetch|network|internet|Failed to fetch/i.test(m) ? "Internet nahi mila — connection check karo, phir \"Dobara\" dabao."
  : /413|too large/i.test(m) ? "Audio hissa bohat bara tha — Settings mein Chunk size 1 min karo."
  : m.replace(/^Error:\s*/, "");
let toastT;
const toast = (t) => { $("toast").textContent = t; $("toast").classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => $("toast").classList.remove("show"), Math.max(2200, t.length * 60)); };
const hideToast = () => { clearTimeout(toastT); $("toast").classList.remove("show"); };
const send = (m) => chrome.runtime.sendMessage({ target: "bg", ...m });

// iSkills watch page se course + lecture ka naam (tab title mein sirf "SEBT 15 | Watch" hota hai)
async function readPage() {
  if (!/iskills\.com/i.test(tab.url || "")) return null;
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      const program = (document.querySelector(".course_watch_topbar")?.innerText || "").split("\n")[0].trim();
      const a = document.querySelector(".course_watch_lesson_active");
      if (!a) return { program };
      const lesson = a.innerText.trim().split("\n")[0].trim();
      let p = a, sec = "";
      for (let i = 0; i < 12 && p && !sec; i++) {
        p = p.parentElement;
        const h = p && p.querySelector("h3, h2");
        if (h && !h.contains(a) && h.innerText.trim()) sec = h.innerText.trim();
      }
      return { program, lesson, course: sec.replace(/\s*\(\d+\/\d+\)\s*$/, "").trim() };
    } });
    const info = r?.result;
    if (!info) return null;
    const m = (info.lesson || "").match(/^(?:lecture|lec|class|session|day|part)\s*#?\s*(\d+)\s*[:.\-–—]?\s*(.*)$/i);
    const l2 = (info.lesson || "").match(/\bL\s*-?\s*(\d+)\b/i); // "YTA - L1 (...)", "YTA L2 ..."
    return { program: info.program, course: info.course, lesson: info.lesson || "",
      lec: m ? +m[1] : l2 ? +l2[1] : null, title: m ? m[2] || info.lesson : info.lesson };
  } catch (e) {
    return null;
  }
}

// ---------- search ----------
// Urdu ke ek jaise haroof ek kar do (ي/ی, ك/ک, ه/ہ…), zer-zabar hata do — taake typing aur Whisper ka text match ho
const STRIP = /[ً-ٰٟ۪-ۭ​-‏ـ]/;
const UMAP = { "ي": "ی", "ى": "ی", "ے": "ی", "ك": "ک", "ه": "ہ", "ة": "ہ", "ۀ": "ہ", "أ": "ا", "إ": "ا", "آ": "ا", "ؤ": "و", "ئ": "ی", "۔": ".", "،": "," };
function normMap(text) {
  let out = "";
  const map = [];
  for (let i = 0; i < text.length; i++) {
    let c = text[i].toLowerCase();
    if (STRIP.test(c)) continue;
    c = UMAP[c] || c;
    out += c;
    map.push(i);
  }
  return { out, map };
}
const norm = (t) => normMap(t).out;
const words = (t) => norm(t).split(/[\s,.?!]+/).filter((w) => w.length > 0);

// Roman Urdu / English query -> Urdu script (Gemini se, ek dafa per query, cache)
const translit = {};
let tlT;
const hasUrdu = (t) => /[؀-ۿ]/.test(t);
function wantTranslit(q, s) {
  if (!q || q.length < 3 || hasUrdu(q) || translit[q]) return;
  if (!(s?.lines || []).some((l) => hasUrdu(typeof l === "string" ? l : l.t || ""))) return;
  clearTimeout(tlT);
  tlT = setTimeout(async () => {
    const key = gemKey();
    if (!key || $("q").value.trim() !== q) return;
    translit[q] = "pending";
    painted = ""; render();
    try {
      const r = await fetch(`${GEMINI}/models/${GEM_LLM}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ generationConfig: { temperature: 0 }, contents: [{ role: "user", parts: [{ text: q }] }], systemInstruction: { parts: [{ text:
          "User Roman Urdu ya English mein search query likhta hai. Batao ye lafz Urdu transcript (Urdu script) mein kaise likha hoga. English technical words ko Urdu script mein jaise bole jate hain waise likho (e.g. thumbnail -> تھمب نیل, تھمبنیل). Sirf 1-4 variants, comma se alag, aur kuch nahi." }] } }),
      });
      const t = r.ok ? ((await r.json()).candidates?.[0]?.content?.parts || []).map((x) => x.text || "").join("") : "";
      translit[q] = t.split(/[,\n،]/).map((x) => x.trim()).filter(hasUrdu).slice(0, 4);
    } catch (e) {
      translit[q] = [];
    }
    painted = ""; render();
  }, 450);
}

// query -> function(text) => [[start,end],...] ya null. Har lafz hona chahiye (kisi bhi tarteeb mein).
function matcher(q) {
  q = q.trim();
  if (!q) return null;
  const groups = [words(q)];
  if (Array.isArray(translit[q])) translit[q].forEach((v) => groups.push(words(v)));
  return (text) => {
    const { out, map } = normMap(text);
    let ranges = null;
    for (const g of groups) {
      if (!g.length) continue;
      const r = [];
      let ok = true;
      for (const w of g) {
        let i = out.indexOf(w);
        if (i < 0) { ok = false; break; }
        while (i >= 0) { r.push([map[i], map[i + w.length - 1] + 1]); i = out.indexOf(w, i + w.length); }
      }
      if (ok) ranges = (ranges || []).concat(r);
    }
    return ranges;
  };
}

function hl(node, text, ranges) {
  if (!ranges || !ranges.length) return node.append(text);
  ranges.sort((a, b) => a[0] - b[0]);
  let i = 0;
  for (const [a, b] of ranges) {
    if (b <= i) continue;
    const s = Math.max(a, i);
    node.append(text.slice(i, s), el("mark", null, text.slice(s, b)));
    i = b;
  }
  node.append(text.slice(i));
}

// nateejon mein upar/neeche jana
let hitEls = [], hitIdx = -1;
function jump(d) {
  if (!hitEls.length) return;
  hitEls[hitIdx]?.classList.remove("cur");
  hitIdx = (hitIdx + d + hitEls.length) % hitEls.length;
  const e = hitEls[hitIdx];
  e.classList.add("cur");
  e.scrollIntoView({ block: "center", behavior: "smooth" });
  $("pos").textContent = `${hitIdx + 1}/${hitEls.length}`;
}

// "[12:30]" ya "[1:02:30]" -> seconds
const secOf = (x) => x.replace(/[[\]]/g, "").split(":").reduce((a, b) => a * 60 + +b, 0);
// [mm:ss] timestamps notes/quiz mein bhi click ho kar video wahan le jate hain
function stampBtn(stamp) {
  if (!cur?.url) return el("span", "ts", stamp);
  const b = el("button", "ts", stamp);
  b.title = "Video mein yahan jao";
  b.onclick = (e) => { e.stopPropagation(); send({ cmd: "seek", sid: cur.sid, t: secOf(stamp) }); };
  return b;
}

// chhota markdown renderer (headings, lists, bold, code, [mm:ss]) + Q/A flashcards (sirf quiz mein)
function inline(node, text) {
  text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[(?:\d{1,2}:)?\d{1,2}:\d{2}\])/).forEach((p) => {
    if (!p) return;
    if (/^\*\*.+\*\*$/.test(p)) { const b = el("strong"); inline(b, p.slice(2, -2)); node.append(b); } // **[00:20]** bhi click ho
    else if (/^`.+`$/.test(p)) node.append(el("code", null, p.slice(1, -1)));
    else if (/^\[(?:\d{1,2}:)?\d{1,2}:\d{2}\]$/.test(p)) node.append(stampBtn(p.slice(1, -1)));
    else node.append(p);
  });
}
// flashcard: mouse ya keyboard (Enter/Space) se jawab khulta hai
function flip(c) {
  c.tabIndex = 0;
  c.setAttribute("role", "button");
  c.setAttribute("aria-expanded", "false");
  const open = () => { if (c.classList.contains("open")) return; c.classList.add("open"); c.setAttribute("aria-expanded", "true"); c.removeAttribute("role"); };
  c.onclick = open;
  c.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } };
}
function md(src, m, cards) {
  const box = el("div", "md");
  const q = !!m || !cards;
  let list = null, card = null, spoil = null, spoilA = null;
  for (const raw of src.split("\n")) {
    const line = raw.trimEnd();
    if (m && line && !m(line)) continue;
    // Sirf "Q:" / "A:" (bara harf, colon) — warna MCQ ka option "a)" ghalti se flashcard ka jawab ban jata tha
    const qm = !q && line.match(/^\s*(?:[-*]\s*)?(?:\d+[.)]\s*)?(?:\*\*)?(?:Q|[Ss]awal)\s*\d*\s*:\s*(?:\*\*)?\s*(.+)$/);
    const am = !q && line.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(?:A|[Jj]awab)\s*\d*\s*:\s*(?:\*\*)?\s*(.+)$/);
    // MCQ ki "Jawab:" list — seedha na dikhao, chhupa card banao
    const keyHead = !q && /^\s*(?:#+\s*)?(?:\*\*)?(?:[Jj]awab(?:aat)?|[Aa]nswers?)(?:\s*key)?\s*:?\s*(?:\*\*)?\s*:?\s*$/.test(line);
    if (keyHead) {
      list = null;
      spoil = el("div", "card");
      spoil.append(el("div", "q", "MCQ ke jawab"), (spoilA = el("div", "a")), el("div", "hint", "Jawab dekhne ke liye click karo"));
      flip(spoil);
      box.append(spoil);
      card = null;
      continue;
    }
    if (spoil) {
      if (!line.trim() || /^#/.test(line)) spoil = null;
      else { const d = el("div"); inline(d, line.replace(/^\s*[-*]\s*/, "")); spoilA.append(d); continue; }
    }
    if (qm) {
      list = null;
      card = el("div", "card");
      const qq = el("div", "q"); inline(qq, qm[1]); card.append(qq);
      box.append(card);
      continue;
    }
    if (am && !card) { // jawab bina sawal ke (e.g. "Jawab: 1-b, 2-c") — chhupa card
      const c = el("div", "card"), a = el("div", "a"); inline(a, am[1]);
      c.append(el("div", "q", "Jawab"), a, el("div", "hint", "Jawab dekhne ke liye click karo"));
      flip(c); box.append(c); continue;
    }
    if (am && card) {
      const a = el("div", "a"); inline(a, am[1]);
      card.append(a, el("div", "hint", "Jawab dekhne ke liye click karo"));
      flip(card);
      card = null;
      continue;
    }
    if (!line.trim()) { list = null; continue; } // khaali line Q aur A ka rishta na tore
    // LLM kabhi flashcards table mein deta hai: | 1 | sawal | jawab | -> card
    const row = !q && line.match(/^\|\s*\d+\s*\|(.+?)\|(.+?)\|?\s*$/);
    if (row) {
      list = null;
      const c = el("div", "card"), qq = el("div", "q"), a = el("div", "a");
      inline(qq, row[1].trim()); inline(a, row[2].trim());
      c.append(qq, a, el("div", "hint", "Jawab dekhne ke liye click karo"));
      flip(c);
      box.append(c);
      continue;
    }
    card = null;
    const h = line.match(/^(#{1,4})\s+(.*)/);
    const li = line.match(/^\s*([-*•]|\d+[.)])\s+(.*)/);
    if (h) { list = null; const e = el("h" + Math.min(3, h[1].length)); inline(e, h[2]); box.append(e); }
    else if (li) {
      const tag = /\d/.test(li[1]) ? "OL" : "UL";
      if (!list || list.tagName !== tag) box.append((list = el(tag.toLowerCase())));
      const e = el("li"); inline(e, li[2]); list.append(e);
    }
    else if (line.trim() && !/^\|?[-:| ]+\|?$/.test(line)) { list = null; const e = el("p"); inline(e, line.replace(/^\||\|$/g, "").replace(/\s*\|\s*/g, " · ")); box.append(e); }
    else list = null;
  }
  return box;
}

// ---------- views ----------
function show(v) {
  hideToast();
  ["vMain", "vLib", "vSet"].forEach((x) => ($(x).hidden = x !== v));
  $("goLib").classList.toggle("on", v === "vLib");
  $("goSet").classList.toggle("on", v === "vSet");
  if (v === "vLib") renderLib();
  if (v === "vSet") checkGem();
  if (v === "vMain") { painted = ""; render(); }
}
$("goLib").onclick = () => show($("vLib").hidden ? "vLib" : "vMain");
$("goSet").onclick = () => show($("vSet").hidden ? "vSet" : "vMain");
document.querySelectorAll("[data-back]").forEach((b) => (b.onclick = () => show("vMain")));

// ---------- main ----------
async function render() {
  if ($("vMain").hidden) return;
  const b = await store.get(["live", "view", "lecs", "rate", "lang", "onend", "code", "course"]);
  const live = b.live || {};
  const sids = Object.values(live);
  const got = await store.get([...new Set([...sids, b.view].filter(Boolean))].map(K));
  const s = (cur = b.view ? got[K(b.view)] || null : null);
  const recS = s && s.recording ? s : null;

  // kai recordings: chips (sirf tab jab zaroorat ho)
  const showChips = sids.length > 1 || (sids.length === 1 && (!recS || live[tab.id] !== recS.sid));
  $("live").hidden = !showChips;
  if (showChips) {
    const chips = sids.map((x) => {
      const v = got[K(x)] || {};
      const c = el("button", "chip" + (x === b.view ? " on" : ""));
      c.append(el("i", "dot"), el("span", null, [lecTag(v), v.title].filter(Boolean).join(" · ")));
      c.title = "Ye recording dekho";
      c.onclick = () => { mode = "t"; store.set({ view: x }); };
      return c;
    });
    if (!live[tab.id]) {
      const c = el("button", "chip" + (!recS ? " on" : ""), "+ Is tab ko record karo");
      c.onclick = () => store.set({ view: null });
      chips.push(c);
    }
    $("live").replaceChildren(...chips);
  }

  $("ctx").textContent = recS ? recS.course || "" : page?.program || page?.course || (tab.url ? new URL(tab.url).hostname.replace(/^www\./, "") : "");
  const mt = recS ? await meterOf(recS.sid) : {};
  if (recS) heroRec(recS, mt);
  else heroIdle(b);

  // fail hue hisse: "Dobara" button (audio IndexedDB mein mehfooz hai)
  const failed = s && !s.recording && s.failed > 0 ? s.failed : 0;
  $("retry").hidden = !failed;
  $("retryLabel").textContent = `${failed} fail — Dobara`;

  const isErr = (t) => /^Error|ERROR|401|ghalat/.test(t || "");
  const err = s && (isErr(s.status) ? s.status : /ERROR|401|ghalat/.test(mt.note || "") ? mt.note : "");
  const shown = err ? friendly(err) : startErr;
  const errKey = (s?.sid || "") + "|" + (err || startErr);
  $("err").hidden = !shown || errClosed === errKey;
  $("errText").textContent = shown || "";
  $("errText").title = err || ""; // asli English ghalti hover par
  $("errX").onclick = () => { errClosed = errKey; $("err").hidden = true; };
  // recording ke ilawa jo bhi status (retry ka nateeja, ruk gayi, notes adhoore) — chhupao mat
  const st = s && !s.recording && !isErr(s.status) && s.status && !/^Done/.test(s.status) ? s.status : "";
  $("note").hidden = !st;
  $("note").textContent = st;
  $("note").classList.toggle("warn", /fail|ruk|nahi|adhoor|beech/i.test(st));
  if (retryBusy && s?.sid === retryBusy.sid && s.status !== retryBusy.st && !/^Dobara: (?!\d+ theek)/.test(s.status || "")) retryBusy = null;
  $("retry").disabled = !!retryBusy;
  if (retryBusy) $("retryLabel").textContent = "Bhej raha…";
  renderReader(s);
}

let errClosed = "", retryBusy = null, startErr = "";
function crumb(parts) {
  $("kicker").replaceChildren(...parts.filter(Boolean));
}

const meterOf = async (sid) => (await chrome.storage.session.get("m:" + sid))["m:" + sid] || {};

function heroRec(s, m = {}) {
  document.body.dataset.rec = "";
  $("rec").disabled = !!m.stopping;
  $("recLabel").textContent = m.stopping ? "Saving…" : "Stop recording";
  $("recIcon").firstChild.setAttribute("href", "#i-stop");
  $("retry").hidden = true;
  $("cap").hidden = true;
  $("fresh").hidden = true;
  const lec = lecTag(s) ? el("span", "lecno ro", lecTag(s)) : null;
  crumb([lec, el("span", "course", s.course || "")]);
  $("title").textContent = s.title;
  $("prog").hidden = false;
  const p = m.dur ? Math.min(1, m.cur / m.dur) : 0;
  $("bar").style.width = (p * 100).toFixed(1) + "%";
  $("bar").classList.toggle("indet", !m.dur && !m.stopping);
  const st = [];
  if (m.stopping) st.push(el("span", "warn", m.pending ? `Aakhri ${m.pending} hisse ban rahe…` : "Save ho raha…"));
  else {
    const r = el("span", "recd"); r.append(el("i", "dot"), ts(m.el)); st.push(r);
    if (m.dur) { const v = el("span"); v.append(el("b", null, ts(m.cur)), ` / ${ts(m.dur)}`); st.push(v); }
    if (m.waiting) st.push(el("span", "warn", `Agle lecture ka intezar ${m.waiting}s`));
    else if (m.paused) st.push(el("span", "warn", "Video paused hai"));
    else if (m.eta) { const e = el("span"); e.append(el("b", null, `~${m.eta} min`), " baqi"); st.push(e); }
    st.push(el("span", null, `${s.rate || DEF.rate}x`));
    if (m.failed) st.push(el("span", "warn", `${m.failed} ${m.failed === 1 ? "hissa" : "hisse"} fail`));
  }
  if (m.note && !/ERROR|401/.test(m.note)) st.push(el("span", "warn", m.note));
  $("stats").replaceChildren(...st);
}

function heroIdle(b) {
  delete document.body.dataset.rec;
  $("rec").disabled = false;
  const again = doneHere(), full = again && isComplete(cur);
  $("recLabel").textContent = full ? "Poora ban chuka — Notes dekho" : again ? "Resume — isi mein aage jodo" : "Start recording";
  $("rec").title = full ? "Ye lecture aakhir tak transcribe ho chuka hai" : again ? "Pehle wala transcript rahega; nayi lines video ke time ke hisaab se usi mein judengi" : "";
  $("fresh").hidden = !again;
  if (!(armedAt && Date.now() - armedAt < 4000)) $("fresh").textContent = full ? "Dobara record" : "Naya";
  $("recIcon").firstChild.setAttribute("href", full ? "#i-doc" : "#i-rec");
  $("prog").hidden = true;
  $("cap").hidden = !isYT();
  // ye lecture pehle se bana hai: uska apna number/course dikhao (agle lecture ka andaza nahi)
  const course = again ? cur.course || page?.course || DEF.course : page?.course || b.course || DEF.course;
  const code = again ? cur.code : page?.course ? codeFor(page.course) : b.code || DEF.code;
  const next = again ? cur.lec || 1 : page?.lec || ((b.lecs || {})[code] || 0) + 1;
  const sig = (again ? cur.sid : "") + "|" + course + "|" + next;
  if ($("kicker").dataset.sig !== sig || !$("lecIn")) {
    const box = el("span", "lecno", "L");
    const inp = el("input");
    inp.id = "lecIn"; inp.type = "number"; inp.min = "1"; inp.value = next;
    inp.setAttribute("aria-label", "Lecture number");
    inp.title = again ? "Is lecture ka number — ghalat ho to yahin badlo" : "Lecture number — chaho to badlo";
    if (again) inp.onchange = () => { // bane hue lecture ka number theek karo (Library aur file naam mein bhi)
      const n = parseInt(inp.value, 10);
      if (n >= 1 && cur && n !== cur.lec) { send({ cmd: "edit", sid: cur.sid, lec: n }); toast(`Lecture number L${n} kar diya`); }
    };
    box.append(inp);
    crumb([box, el("span", "course", course)]);
    $("kicker").dataset.sig = sig;
  }
  $("title").textContent = page?.title || cleanTitle(tab.title);
}

function empty(icon, big, small, action) {
  const box = el("div", "empty");
  if (icon) { const i = el("div", "ico"); i.append(icon === "spin" ? el("div", "spinner") : svg(icon)); box.append(i); }
  box.append(el("div", "big", big));
  if (small) box.append(el("p", null, small));
  if (action) box.append(action);
  return box;
}

// "Poocho" tab: sawal jawab, neeche sab se naya
const waiting = (s) => (s?.asking && Date.now() - s.asking.at < 180e3 ? s.asking.q : ""); // 3 min se purana = service worker band ho gaya tha
function qaView(s) {
  const box = el("div", "qa"), w = waiting(s);
  for (const x of s.qa || []) box.append(el("div", "me", x.q), x.err ? el("div", "bad", friendly(x.err)) : md(x.a, null, false));
  if (w) box.append(el("div", "me", w), el("div", "wait", "Lecture mein dekh raha…"));
  return box;
}
$("askBar").onsubmit = async (e) => {
  e.preventDefault();
  const q = $("askQ").value.trim();
  if (!q || !cur || waiting(cur)) return;
  if (!gemKey()) return askKey();
  $("askQ").value = "";
  await send({ cmd: "ask", sid: cur.sid, q });
};

function renderReader(s) {
  const q = mode === "a" ? "" : $("q").value.trim();
  wantTranslit(q, s);
  const m = matcher(q);
  const tl = translit[q];
  const lines = s?.lines || [];
  const n = lines.filter(isLine).length;
  document.querySelectorAll(".tab").forEach((t) => { const on = t.dataset.v === mode; t.setAttribute("aria-selected", String(on)); t.tabIndex = on ? 0 : -1; if (on) $("pane").setAttribute("aria-labelledby", t.id); });
  document.querySelector(".foot").hidden = !s; // khaali screen par bekaar buttons na dikhein
  $("hasN").hidden = !s?.notes;
  $("hasQ").hidden = !s?.quiz;
  $("srt").hidden = mode !== "t";
  $("qBox").hidden = mode === "a";
  $("askBar").hidden = mode !== "a" || !n;
  $("askGo").disabled = !!waiting(s);
  $("dlLabel").textContent = mode === "t" ? ".txt" : ".md";
  const text = mode === "t" ? n : mode === "n" ? s?.notes : mode === "a" ? s?.qa?.some((x) => x.a) : s?.quiz;
  $("copy").disabled = $("dl").disabled = !text;
  $("srt").disabled = !lines.some((l) => l.t && l.s != null);
  $("regen").hidden = mode === "t" || mode === "a" || !text || !!s?.recording;
  $("regen").disabled = !!s?.busy;
  const nfx = lines.reduce((k, l) => k + ((l && l.fx) || []).filter((f) => !f.off).length, 0);
  $("count").textContent = s ? `${[lecTag(s), n + " lines", nfx ? nfx + " lafz theek" : ""].filter(Boolean).join(" · ")}` : "";
  $("fix").hidden = mode !== "t" || !n || !!s?.recording || lines.some((l) => typeof l === "string");
  $("fix").disabled = !!s?.busy;
  $("fixLabel").textContent = s?.busy === "fix" ? "Theek ho raha…" : s?.fixed ? (showOrig ? "Theek wala" : "Asal") : "Lafz theek";
  $("fix").title = s?.fixed ? "Theek kiye lafz / asal text — dono dekh sakte ho" : "Ghalat sune English lafz (jaise ٹیپیٹر → chapter) Gemini se theek karwao. Har lafz click se wapas.";

  const key = [s?.sid, mode, q, JSON.stringify(tl || ""), lines.length, s?.notes?.length, s?.quiz?.length, s?.busy, s?.busy && s.status, s?.recording, nfx, s?.fixed, showOrig, s?.qa?.at(-1)?.at, waiting(s)].join("|");
  if (key === painted) return;
  painted = key;
  const pane = $("pane");
  const wasEnd = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 40;
  let body;
  if (!s) {
    body = empty("i-doc", "Abhi koi transcript nahi", "Lecture chalao aur Start recording dabao. Purane lectures Library mein hain.");
  } else if (mode === "t") {
    if (!n) {
      body = s.recording
        ? empty("spin", "Sun raha hoon…", "Pehla hissa 1-2 minute mein yahan aa jayega.")
        : empty("i-doc", "Transcript khaali hai", "Is recording mein koi baat pakri nahi gayi.");
    } else {
      body = document.createDocumentFragment();
      let hits = 0;
      for (const l of lines) {
        if (typeof l !== "string" && l.h) { if (!q) body.append(el("div", "sec", l.h)); continue; }
        const txt = typeof l === "string" ? l.replace(/^\[[^\]]*\]\s*/, "") : l.t;
        const ranges = m && m(txt);
        if (m && !ranges) continue;
        hits++;
        const row = el("div", "row");
        const stamp = typeof l === "string" ? (l.match(/^\[([^\]]*)\]/) || [, ""])[1] : ts(l.s);
        let t;
        if (typeof l !== "string" && !s.recording && (s.url || s.tabId)) {
          t = el("button", "ts", stamp);
          t.title = "Video mein yahan jao";
          t.onclick = () => send({ cmd: "seek", sid: s.sid, t: l.s });
        } else t = el("span", "ts", stamp);
        const tx = el("div", "tx" + (/[؀-ۿ]/.test(txt) ? "" : " lat") + (l.low ? " low" : ""));
        if (l.low) tx.title = "Is line par shak hai — video se mila lo";
        if (!q && !showOrig && l.fx && l.fx.some((f) => !f.off)) fxRender(tx, l, s.sid);
        else hl(tx, showOrig && l.o ? l.o : txt, ranges);
        row.append(t, tx);
        body.append(row);
      }
      if (q && !hits) body = empty(tl === "pending" ? "spin" : "i-search", tl === "pending" ? "Urdu mein bhi dhoond raha…" : "Kuch nahi mila",
        tl === "pending" ? "" : `"${q}" is lecture mein nahi mila. Koi aur lafz, ya Urdu mein likh kar try karo.`);
    }
  } else if (mode === "a") {
    body = s.qa?.length || waiting(s) ? qaView(s)
      : empty("i-spark", "Lecture se poocho", n ? "Jo samajh na aaye neeche likho. Jawab isi lecture se aayega, waqt ke saath." : "Pehle lecture record karo, phir us ke bare mein sawal poocho.");
  } else {
    const kind = mode === "n" ? "notes" : "quiz";
    const src = mode === "n" ? s.notes : s.quiz;
    if (s.busy === kind || (s.busy === "notes" && kind === "quiz")) body = empty("spin", kind === "notes" ? "Notes ban rahe hain" : "Quiz ban raha hai", s.status);
    else if (src) {
      body = md(src, m, kind === "quiz");
      if (m && !body.childNodes.length) body = empty("i-search", "Kuch nahi mila", `"${q}" ${kind === "notes" ? "notes" : "quiz"} mein nahi hai.`);
    }
    else if (s.recording || !n) body = empty("i-spark", kind === "notes" ? "Notes" : "Quiz", "Recording mukammal hone ke baad yahan se banao.");
    else {
      const btn = el("button", "primary");
      btn.append(svg("i-spark"), kind === "notes" ? "Notes banao" : "Quiz banao");
      btn.onclick = () => llm(kind);
      body = empty("i-spark", kind === "notes" ? "Lecture ke notes" : "Khud ko test karo",
        kind === "notes" ? "Roman Urdu mein khulasa, headings aur action steps." : "15 flashcards aur 5 MCQ — notes se.", btn);
    }
  }
  pane.replaceChildren(body);
  if (mode === "a") pane.querySelector(".me:nth-last-child(2)")?.scrollIntoView({ block: "start" }); // naya sawal upar, jawab poora nazar aaye
  if (mode === "t" && s?.recording && !q && wasEnd) pane.scrollTop = 1e9;

  // search bar: kitne mile, Urdu variants, upar/neeche
  hitEls = q ? [...pane.querySelectorAll(".row, .md > *")] : [];
  hitIdx = -1;
  $("sbar").hidden = !q || !s;
  if (q && s) {
    const info = [`${hitEls.length} nateeje`];
    if (tl === "pending") info.push("Urdu mein bhi dhoond raha…");
    else if (Array.isArray(tl) && tl.length) info.push("Urdu: " + tl.join(" / "));
    $("sinfo").textContent = info.join(" · ");
    $("pos").textContent = "";
    $("prev").disabled = $("next").disabled = !hitEls.length;
  }
}

document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => { mode = t.dataset.v; $("pane").scrollTop = 0; render(); }));
// tabs: ← → Home End (WAI-ARIA tabs)
document.querySelector("[role=tablist]").onkeydown = (e) => {
  const ts = [...document.querySelectorAll(".tab")], i = ts.findIndex((t) => t.dataset.v === mode);
  const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: ts.length - 1 }[e.key];
  if (j == null) return;
  e.preventDefault();
  const t = ts[(j + ts.length) % ts.length];
  t.click(); t.focus();
};
$("q").oninput = () => render();
$("q").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); jump(e.shiftKey ? -1 : 1); } else if (e.key === "Escape" && $("q").value) { e.preventDefault(); $("q").value = ""; render(); } };
$("next").onclick = () => jump(1);
$("prev").onclick = () => jump(-1);

// ---------- actions ----------
// jo transcript dikh raha hai kya wo isi tab ka lecture hai (aur kuch bana hua hai)?
const doneHere = () => cur && !cur.recording && (cur.lines || []).some((l) => l.t) &&
  (page?.lesson ? [cur.lesson, cur.title].includes(page.lesson) || cur.title === page.title : cur.url === tab.url);
// poora bana: video aakhir tak chali, ya aakhri line video ke aakhri minute mein — aur koi hissa fail nahi
// tab mein chal rahi lecture video ki lambai (sec) — sab frames mein sab se lambi video
let vidDur = 0;
const probeDur = () => chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: () =>
  Math.max(0, ...[...document.querySelectorAll("video")].map((v) => v.duration).filter((d) => isFinite(d) && d > 60)) })
  .then((r) => Math.max(0, ...r.map((x) => x.result || 0))).catch(() => 0);
const isComplete = (s) => {
  if (!s || s.failed > 0) return false;
  const end = Math.max(0, ...(s.lines || []).filter((l) => l && l.t && l.s != null).map((l) => l.e || l.s));
  const dur = s.dur || vidDur; // purane lectures: tab ki video ki lambai se
  return !!s.ended || (dur > 0 && end >= dur - 60);
};
let fresh = false; // "Naya" dabaya — resume nahi
$("fresh").onclick = () => {
  if (!(armedAt && Date.now() - armedAt < 4000)) {
    armedAt = Date.now();
    $("fresh").textContent = "Pakka naya? Dabao";
    setTimeout(() => { if (Date.now() - armedAt >= 3900) $("fresh").textContent = isComplete(cur) ? "Dobara record" : "Naya"; }, 4000);
    return;
  }
  fresh = true;
  $("rec").click();
};
$("rec").onclick = async () => {
  if (cur?.recording) return send({ cmd: "stop", sid: cur.sid });
  if (!fresh && doneHere() && isComplete(cur)) { mode = "n"; painted = ""; return render(); } // poora bana: notes kholo
  if (!gemKey()) return askKey();
  const c = await store.get([...FIELDS, "mute"]);
  FIELDS.forEach((f) => (c[f] = c[f] || DEF[f]));
  page = (await readPage()) || page; // lecture badal gaya ho to taaza naam
  const course = page?.course || c.course;
  const code = page?.course ? codeFor(page.course) : c.code;
  const lec = Math.max(1, parseInt($("lecIn")?.value, 10) || page?.lec || 1);
  // ye lecture pehle se (poora ya aadha) bana hai: Start = usi mein aage jodo; "Naya" = alag transcript
  const resume = doneHere() && !fresh ? cur.sid : null;
  fresh = false;
  armedAt = 0;
  startErr = "";
  mode = "t";
  $("q").value = "";
  const { gloss = {} } = await store.get("gloss"), g = gloss[code || "-"] || {};
  const title = page?.title || cleanTitle(tab.title);
  try {
    $("rec").disabled = true; // jawab aane tak dobara click nahi
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const r = await send({
      cmd: "start", streamId, tabId: tab.id, title, lesson: page?.lesson || "", url: tab.url, gem: gemKey(),
      course, code, lec, lang: c.lang, alias: trustedAlias(g),
      // khud likhe lafz + title + course mein seekhe hue ("Lafz theek" inhein istemal karta hai)
      words: topTerms(g, { words: c.words.trim(), title, lesson: page?.lesson }, 40).join(", "),
      rate: +c.rate, chunkSec: +c.chunk, mute: !!c.mute, playlist: c.onend === "next", resume,
    });
    if (resume && !r?.error) toast("Purane transcript mein aage jud raha — video jahan ruki thi wahan le ja raha");
    $("rec").disabled = false;
    if (r?.error) toast(r.error);
  } catch (e) {
    $("rec").disabled = false;
    $("err").hidden = false;
    startErr = /active stream/i.test(e.message) ? "Ye tab pehle se record ho rahi hai." : "Recording shuru nahi hui: " + friendly(e.message);
    errClosed = "";
    render();
  }
};

// YouTube: recording ki jagah video ka apna transcript (captions) utha lo — seconds mein
const isYT = () => /^https:\/\/(www\.|m\.)?youtube\.com\/watch/.test(tab?.url || "");
$("cap").onclick = async () => {
  $("cap").disabled = true;
  toast("YouTube se transcript le raha…");
  const r = await send({ cmd: "captions", tabId: tab.id, url: tab.url, title: cleanTitle(tab.title).replace(/\s*-\s*YouTube$/, "") });
  $("cap").disabled = false;
  if (r?.error) return toast(r.error);
  mode = "t";
  toast(`${r.n} lines mil gayin ✓`);
};

// Fail hue hisse (IndexedDB mein mehfooz audio) dobara bhejo
$("retry").onclick = async () => {
  if (!gemKey()) return askKey();
  if (!cur) return;
  if (retryBusy) return;
  const c = await store.get(["lang", "words"]);
  retryBusy = { sid: cur.sid, st: cur.status };
  $("retry").disabled = true;
  $("retryLabel").textContent = "Bhej raha…";
  toast("Fail hisse dobara bhej raha…");
  await send({ cmd: "retry", sid: cur.sid, gem: gemKey(),
    o: { lang: c.lang || DEF.lang, words: (c.words || DEF.words).trim() } });
};


// key nahi: Settings kholo, key wala dabba saamne laao
function askKey() {
  firstRun = true;
  show("vSet");
  $("keyBox").scrollIntoView({ block: "start" });
  $("gem").focus();
  toast("Shuru karne ke liye free Gemini key paste karo — link dabbe ke neeche");
}
let showOrig = false;
// theek kiya lafz hara (dotted) — click = wapas, aur is course mein dobara nahi lagega
function fxRender(node, l, sid) {
  let pos = 0;
  l.fx.forEach((f, k) => {
    if (f.off) return;
    const i = l.t.indexOf(f.t, pos);
    if (i < 0) return;
    node.append(l.t.slice(pos, i));
    const b = el("button", "fx", f.t);
    b.title = `Pehle "${f.f}" tha — wapas karne ke liye click`;
    b.onclick = (e) => { e.stopPropagation(); send({ cmd: "unfix", sid, key: `${l.c}@${l.s}`, k }); toast(`"${f.f}" wapas — is course mein ye badlaao dobara nahi hoga`); };
    node.append(b);
    pos = i + f.t.length;
  });
  node.append(l.t.slice(pos));
}
$("fix").onclick = () => {
  if (cur?.fixed) { showOrig = !showOrig; painted = ""; render(); return; }
  llm("fix");
};
async function llm(kind) {
  if (!gemKey()) return askKey();
  if (!cur) return;
  mode = { notes: "n", quiz: "q", fix: "t" }[kind];
  await send({ cmd: "llm", kind, sid: cur.sid });
}
$("regen").onclick = () => llm(mode === "n" ? "notes" : "quiz");

function download(content, name) {
  const a = el("a");
  // BOM: purane Windows apps (Notepad, VLC) mein Urdu sahi dikhe
  a.href = URL.createObjectURL(new Blob(["﻿" + content], { type: "text/plain;charset=utf-8" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const currentText = () => !cur ? "" : mode === "n" ? cur.notes || "" : mode === "q" ? cur.quiz || "" : mode === "a" ? (cur.qa || []).filter((x) => x.a).map((x) => `## ${x.q}\n${x.a}`).join("\n\n") : (cur.lines || []).map((l) => lineTxt(l)).join("\n").trim();
$("dl").onclick = () => cur && download(currentText(), fileBase(cur) + (mode === "t" ? ".txt" : mode === "n" ? " - NOTES.md" : mode === "a" ? " - SAWAL.md" : " - QUIZ.md"));
$("srt").onclick = () => cur && download(toSrt(cur.lines || []), fileBase(cur) + ".srt");
// Notes/Quiz rich text mein copy — Notion/Google Docs mein headings aur bullets saath jate hain
$("copy").onclick = async () => {
  const text = currentText();
  try {
    if (mode === "t") throw 0;
    await navigator.clipboard.write([new ClipboardItem({
      "text/html": new Blob([md(text, null, false).outerHTML], { type: "text/html" }),
      "text/plain": new Blob([text], { type: "text/plain" }),
    })]);
  } catch (e) {
    await navigator.clipboard.writeText(text);
  }
  toast("Copy ho gaya");
};

// ---------- library: kai lectures ek saath (copy / ek file) ----------
const picked = new Set(); // sids; search badalne par bhi qaim
const byLec = (a, b) => (a.lec || 999) - (b.lec || 999) || a.created - b.created;
const lecBody = (s, what) => {
  const t = (s.lines || []).map((l) => lineTxt(l)).join("\n").trim();
  if (what === "tn") return [s.notes && "--- NOTES ---\n" + s.notes.trim(), t && "--- TRANSCRIPT ---\n" + t].filter(Boolean).join("\n\n");
  return what === "t" ? t : ((what === "n" ? s.notes : s.quiz) || "").trim();
};
async function bundle() {
  const what = $("selWhat").value;
  const { index = [], ...got } = await store.get(["index", ...[...picked].map(K)]);
  const order = [...new Set(index.map((i) => got[K(i)]?.course || ""))]; // Library wali course tarteeb
  const all = [...picked].map((i) => got[K(i)]).filter(Boolean)
    .sort((a, b) => order.indexOf(a.course || "") - order.indexOf(b.course || "") || byLec(a, b));
  const use = all.map((s) => ({ s, body: lecBody(s, what) })).filter((x) => x.body);
  const name = (s) => [lecTag(s), s.title].filter(Boolean).join(": ");
  const text = use.length < 2 ? use.map(({ s, body }) => `# ${name(s)}\n\n${body}`).join("")
    : `${use.length} LECTURES\n${use.map(({ s }, i) => `${i + 1}. ${name(s)}${s.course ? ` (${s.course})` : ""}`).join("\n")}\n\n`
      + use.map(({ s, body }, i) => `${"=".repeat(60)}\n# LECTURE ${i + 1}/${use.length} - ${name(s)}\n${s.course ? `Course: ${s.course}\n` : ""}${"=".repeat(60)}\n\n${body}`).join("\n\n\n");
  return { what, text, use: use.map((x) => x.s), skipped: all.filter((s) => !use.some((x) => x.s === s)) };
}
const WHAT = { t: "transcript", n: "notes", q: "quiz", tn: "text" };
let selRun = 0;
async function selBar() {
  $("selBar").hidden = !picked.size;
  $("libFoot").hidden = !!picked.size;
  const run = ++selRun;
  if (!picked.size) return;
  const b = await bundle();
  if (run !== selRun) return; // is dauran selection badal gayi
  const w = b.text.split(/\s+/).filter(Boolean).length;
  $("selInfo").textContent = `${picked.size} select · ${w.toLocaleString("en")} lafz`
    + (b.skipped.length ? ` · ${b.skipped.length} mein ${WHAT[b.what]} nahi (${b.skipped.map((s) => lecTag(s) || s.title.slice(0, 15)).slice(0, 4).join(", ")}${b.skipped.length > 4 ? "…" : ""})` : "");
  $("selCopy").disabled = $("selDl").disabled = !b.use.length;
}
// checkbox jagah par hi update hon — list dobara banane se focus aur scroll kho jata hai
function syncPicks() {
  document.querySelectorAll("#lib .pick[data-sid]").forEach((c) => (c.checked = picked.has(c.dataset.sid)));
  document.querySelectorAll("#lib .pick[data-sids]").forEach((c) => {
    const ids = c.dataset.sids.split(" ").filter(Boolean), n = ids.filter((i) => picked.has(i)).length;
    c.checked = !!n && n === ids.length;
    c.indeterminate = n > 0 && n < ids.length;
  });
  selBar();
}
function pickBox(label, ids, data) {
  const c = el("input", "pick");
  c.type = "checkbox";
  c.dataset[data] = ids.join(" ");
  c.disabled = !ids.length;
  c.setAttribute("aria-label", label);
  c.onchange = () => { ids.forEach((i) => (c.checked ? picked.add(i) : picked.delete(i))); syncPicks(); };
  return c;
}
$("selWhat").onchange = selBar;
$("selX").onclick = () => { picked.clear(); syncPicks(); };
$("selCopy").onclick = async () => {
  const b = await bundle();
  if (!b.use.length) return;
  try { await navigator.clipboard.writeText(b.text); toast(`${b.use.length} lectures copy ho gaye`); }
  catch (e) { toast("Copy nahi hua — \"Ek file\" se download kar lo"); }
};
$("selDl").onclick = async () => {
  const b = await bundle();
  if (!b.use.length) return;
  const suf = { t: "", n: " - NOTES", q: " - QUIZ", tn: " - NOTES+TRANSCRIPT" }[b.what];
  const codes = [...new Set(b.use.map((s) => s.code || ""))];
  const base = b.use.length === 1 ? fileBase(b.use[0])
    : `${codes.length === 1 && codes[0] ? codes[0].replace(/[\\/:*?"<>|]+/g, " ") : "LectureScribe"} - ${b.use.length} lectures`;
  download(b.text, base + suf + ".txt");
  toast(`${b.use.length} lectures ek file mein — ab kisi bhi AI ko de do`);
};

// ---------- library ----------
async function renderLib() {
  const q = $("lq").value.trim();
  const m = matcher(q);
  // "meta" = har lecture ka chhota khulasa; poore transcripts sirf 2+ huroof ki search par parhe jate hain
  const { index = [], view, meta = {} } = await store.get(["index", "view", "meta"]);
  let list = index.map((i) => meta[i]).filter(Boolean);
  for (const i of picked) if (!meta[i] || meta[i].recording) picked.delete(i); // delete ho gaya / record ho raha
  if (m) {
    const deep = q.length >= 2 ? await store.get(list.map((x) => K(x.sid))) : {};
    list = list.filter((x) => {
      if (m(`${x.title} ${x.course} ${lecTag(x)}`)) return true;
      const s = deep[K(x.sid)];
      return s && ((s.notes && m(s.notes)) || (s.lines || []).some((l) => m(lineTxt(l))));
    });
  }
  if (!list.length) return selBar(), $("lib").replaceChildren(empty(q ? "i-search" : "i-doc", q ? "Kuch nahi mila" : "Library khaali hai", q ? "Koi aur lafz try karo." : "Jo lecture record karoge wo yahan course ke hisaab se jama hoga."));
  const groups = new Map();
  for (const s of list) {
    const g = s.course || "Baqi lectures";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  const out = [];
  for (const [g, items] of groups) {
    const head = el("div", "group"), lab = el("label"), nm = el("span", null, g + " ");
    nm.append(el("small", null, `(${items.length})`));
    lab.append(pickBox(`${g}: sab select karo`, items.filter((s) => !s.recording).map((s) => s.sid), "sids"), nm);
    lab.title = "Is course ke sab lectures select karo";
    head.append(lab);
    out.push(head);
    items.sort(byLec);
    for (const s of items) {
      const row = el("div", "item" + (s.sid === view ? " cur" : ""));
      const chk = s.recording ? el("span", "chk live") : pickBox("Select: " + [lecTag(s), s.title].filter(Boolean).join(" "), [s.sid], "sid");
      if (s.recording) chk.append(el("i"));
      const open = el("button", "open");
      const n = s.n || 0;
      const extra = [s.notes && "Notes", s.quiz && "Quiz", s.failed && `${s.failed} fail`].filter(Boolean).join(" · ");
      open.append(el("b", null, [lecTag(s), s.title].filter(Boolean).join(": ")), el("small", null,
        `${new Date(s.created).toLocaleDateString(undefined, { day: "numeric", month: "short" })} · ${n} lines${extra ? " · " + extra : ""}`));
      open.onclick = () => { mode = "t"; $("q").value = ""; store.set({ view: s.sid }).then(() => show("vMain")); };
      const del = el("button", "del");
      del.append(svg("i-trash"));
      del.title = "Delete";
      del.setAttribute("aria-label", "Delete " + s.title);
      del.disabled = !!s.recording;
      if (s.recording) del.title = "Recording chal rahi hai — pehle band karo";
      del.onclick = () => {
        if (!del.classList.contains("armed")) {
          document.querySelectorAll(".del.armed").forEach((d) => d.disarm && d.disarm());
          del.classList.add("armed");
          del.textContent = "Pakka? Dabao"; // button khud batata hai — toast par depend nahi
          del.setAttribute("aria-label", "Pakka delete karna hai? Dobara dabao: " + s.title);
          toast("Delete karne ke liye dobara dabao");
          del.disarm = () => { clearTimeout(del.t); del.classList.remove("armed"); del.replaceChildren(svg("i-trash")); del.setAttribute("aria-label", "Delete " + s.title); };
          del.t = setTimeout(del.disarm, 3000);
          return;
        }
        send({ cmd: "delete", sid: s.sid });
      };
      row.append(chk, open, del);
      out.push(row);
    }
  }
  $("lib").replaceChildren(...out);
  syncPicks();
}
// ---------- Backup / Restore (extension hatane par data mit jata hai) ----------
$("bak").onclick = async () => {
  const all = await store.get(null);
  const data = { app: "lecture-scribe", v: 1, at: new Date().toISOString(), index: all.index || [], lecs: all.lecs || {}, sessions: {} };
  for (const sid of data.index) if (all["s:" + sid]) data.sessions[sid] = { ...all["s:" + sid], busy: "", recording: false };
  const a = el("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  a.download = `LectureScribe-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`${Object.keys(data.sessions).length} lectures ka backup ban gaya`);
};
$("rst").onclick = () => $("rstFile").click();
$("rstFile").onchange = async () => {
  const f = $("rstFile").files[0];
  $("rstFile").value = "";
  if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (d.app !== "lecture-scribe" || !d.sessions) throw new Error("x");
    const r = await send({ cmd: "restore", data: d });
    toast(r?.added != null ? `${r.added} lectures wapas aa gaye${r.skipped ? ` (${r.skipped} pehle se the)` : ""}` : "Restore nahi hua");
  } catch (e) { toast("Ye Lecture Scribe ki backup file nahi lagti"); }
};
let lqT;
$("lq").oninput = () => { clearTimeout(lqT); lqT = setTimeout(renderLib, 300); };

// ---------- settings ----------
async function loadSettings() {
  const c = await store.get([...FIELDS, "mute", "gem"]);
  FIELDS.forEach((f) => ($(f).value = c[f] || DEF[f]));
  $("gem").value = c.gem || "";
  $("mute").checked = !!c.mute;
  fnEx();
}
const fnEx = () => ($("fnEx").textContent = `${$("code").value || "LEC"}-L5-Lecture title.txt`);
// chalti recording ko bhi nayi settings bhejo (speed/awaaz foran, baqi agle hisse se)
async function pushLive(quiet) {
  const c = await store.get([...FIELDS, "mute"]);
  FIELDS.forEach((f) => (c[f] = c[f] || DEF[f]));
  await send({ cmd: "settings", o: { rate: +c.rate, lang: c.lang, words: c.words.trim(),
    chunkSec: +c.chunk, playlist: c.onend === "next", mute: !!c.mute, gem: gemKey() } }).catch(() => null);
  const { live = {} } = await store.get("live");
  if (!quiet) toast(Object.keys(live).length ? "Saved — chalti recording par bhi laga" : "Saved");
}
FIELDS.forEach((f) => $(f).addEventListener("change", async () => { await store.set({ [f]: $(f).value.trim() || DEF[f] }); fnEx(); pushLive(); }));
$("code").addEventListener("input", fnEx);
// Key: paste karte hi save (popup band ho jaye to bhi) + Google se check: theek / ghalat / internet
let firstRun = false;
async function checkGem() {
  const st = $("gemStat"), key = gemKey();
  st.className = "fhint";
  if (!key) return (st.textContent = "");
  st.textContent = "Check ho raha…";
  const r = await fetch(`${GEMINI}/models/gemini-transcribe-1`, { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(10000) })
    .then((r) => (r.ok ? "ok" : r.status === 429 || r.status >= 500 ? "lim" : "bad")).catch(() => "net");
  if (gemKey() !== key) return;
  st.className = "fhint" + (r === "ok" ? " ok" : r === "bad" ? " bad" : "");
  st.textContent = { ok: "✓ Gemini key theek hai", bad: "✗ Gemini key ghalat hai — dobara copy karo", net: "Internet nahi mila — key save hai", lim: "Key save hai (Google abhi busy hai)" }[r];
  if (r === "ok" && firstRun) { firstRun = false; page = await readPage(); toast("Key mil gayi ✓ — ab lecture chalao aur Start dabao"); show("vMain"); }
}
let gemT;
$("gem").addEventListener("input", () => {
  clearTimeout(gemT);
  gemT = setTimeout(async () => { await store.set({ gem: gemKey() }); pushLive(true); checkGem(); }, 400);
});
$("mute").addEventListener("change", async () => { await store.set({ mute: $("mute").checked }); pushLive(); });

// ---------- boot ----------
let pend;
chrome.storage.onChanged.addListener(async (ch, area) => {
  if (area === "session") { // sirf live meter badla: upar wala card update karo, transcript dobara mat banao
    const c = cur && ch["m:" + cur.sid];
    if (c && cur.recording && !$("vMain").hidden) heroRec(cur, c.newValue || {});
    return;
  }
  clearTimeout(pend);
  pend = setTimeout(() => { if (!$("vLib").hidden) renderLib(); else render(); }, 60);
});
chrome.tabs.query({ active: true, currentWindow: true }).then(async ([t]) => {
  tab = t;
  await loadSettings();
  const { live = {}, view, gem } = await store.get(["live", "view", "gem"]);
  if (live[tab.id] && view !== live[tab.id]) await store.set({ view: live[tab.id] });
  if (!gem) return askKey();
  page = await readPage();
  vidDur = await probeDur();
  // Isi lecture/page ka transcript dikhao; doosre lecture ka purana transcript yahan confuse karta hai
  if (!live[tab.id]) {
    const { index = [], meta = {} } = await store.get(["index", "meta"]);
    const match = index.map((i) => meta[i]).find((s) => s &&
      (page?.lec && page.course ? s.course === page.course && s.lec === page.lec : s.url === tab.url));
    const want = match ? match.sid : null;
    if (want !== view) await store.set({ view: want });
  }
  render();
});
