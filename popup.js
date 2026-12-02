// Lecture Scribe — popup (shared.js se: K, two, ts, lineTxt, GROQ, LLM)
const $ = (id) => document.getElementById(id);
const store = chrome.storage.local;
const DEF = { rate: "1.5", onend: "stop", lang: "ur", model: "whisper-large-v3", chunk: "120", parallel: "2",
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
const parseKeys = () => {
  const k = $("keys").value.split(/[\s,]+/).filter((x) => x.length > 20);
  return [...new Set(k)];
};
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
let toastT;
const toast = (t) => { $("toast").textContent = t; $("toast").classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => $("toast").classList.remove("show"), 1600); };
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

// Roman Urdu / English query -> Urdu script (Groq se, ek dafa per query, cache)
const translit = {};
let tlT;
const hasUrdu = (t) => /[؀-ۿ]/.test(t);
function wantTranslit(q, s) {
  if (!q || q.length < 3 || hasUrdu(q) || translit[q]) return;
  if (!(s?.lines || []).some((l) => hasUrdu(typeof l === "string" ? l : l.t || ""))) return;
  clearTimeout(tlT);
  tlT = setTimeout(async () => {
    const key = parseKeys()[0];
    if (!key || $("q").value.trim() !== q) return;
    translit[q] = "pending";
    painted = ""; render();
    try {
      const r = await fetch(`${GROQ}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: LLM, temperature: 0, reasoning_effort: "low", messages: [
          { role: "system", content: "User Roman Urdu ya English mein search query likhta hai. Batao ye lafz Urdu transcript (Urdu script) mein kaise likha hoga. English technical words ko Urdu script mein jaise bole jate hain waise likho (e.g. thumbnail -> تھمب نیل, تھمبنیل). Sirf 1-4 variants, comma se alag, aur kuch nahi." },
          { role: "user", content: q }] }),
      });
      const t = r.ok ? (await r.json()).choices[0].message.content : "";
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
function md(src, m, cards) {
  const box = el("div", "md");
  const q = !!m || !cards;
  let list = null, card = null;
  for (const raw of src.split("\n")) {
    const line = raw.trimEnd();
    if (m && line && !m(line)) continue;
    const qm = !q && line.match(/^\s*(?:[-*]\s*)?(?:\d+[.)]\s*)?(?:\*\*)?(?:Q|Sawal)\s*\d*\s*[:.)]\s*(?:\*\*)?\s*(.*)$/i);
    const am = !q && line.match(/^\s*(?:[-*]\s*)?(?:\d+[.)]\s*)?(?:\*\*)?(?:A|Jawab)\s*\d*\s*[:.)]\s*(?:\*\*)?\s*(.*)$/i);
    if (qm) {
      list = null;
      card = el("div", "card");
      const qq = el("div", "q"); inline(qq, qm[1]); card.append(qq);
      box.append(card);
      continue;
    }
    if (am && card) {
      const a = el("div", "a"); inline(a, am[1]);
      card.append(a, el("div", "hint", "Jawab dekhne ke liye click karo"));
      const c = card;
      c.onclick = () => c.classList.add("open");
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
      c.onclick = () => c.classList.add("open");
      box.append(c);
      continue;
    }
    card = null;
    const h = line.match(/^(#{1,4})\s+(.*)/);
    const li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)/);
    if (h) { list = null; const e = el("h" + Math.min(3, h[1].length)); inline(e, h[2]); box.append(e); }
    else if (li) { if (!list) box.append((list = el("ul"))); const e = el("li"); inline(e, li[1]); list.append(e); }
    else if (line.trim() && !/^\|?[-:| ]+\|?$/.test(line)) { list = null; const e = el("p"); inline(e, line.replace(/^\||\|$/g, "").replace(/\s*\|\s*/g, " · ")); box.append(e); }
    else list = null;
  }
  return box;
}

// ---------- views ----------
function show(v) {
  ["vMain", "vLib", "vSet"].forEach((x) => ($(x).hidden = x !== v));
  $("goLib").classList.toggle("on", v === "vLib");
  $("goSet").classList.toggle("on", v === "vSet");
  if (v === "vLib") renderLib();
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

  const err = s && (/^Error|ERROR|401|ghalat/.test(s.status || "") ? s.status : /ERROR|401|ghalat/.test(mt.note || "") ? mt.note : "");
  $("err").hidden = !err;
  $("errText").textContent = err || "";
  renderReader(s);
}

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
  const lec = lecTag(s) ? el("span", "lecno ro", lecTag(s)) : null;
  crumb([lec, el("span", "course", s.course || "")]);
  $("title").textContent = s.title;
  $("prog").hidden = false;
  const p = m.dur ? Math.min(1, m.cur / m.dur) : 0;
  $("bar").style.width = (p * 100).toFixed(1) + "%";
  $("bar").classList.toggle("indet", !m.dur && !m.stopping);
  const st = [];
  if (m.stopping) st.push(el("span", "warn", m.pending ? `Aakhri ${m.pending} hisse Groq par…` : "Save ho raha…"));
  else {
    const r = el("span", "recd"); r.append(el("i", "dot"), ts(m.el)); st.push(r);
    if (m.dur) { const v = el("span"); v.append(el("b", null, ts(m.cur)), ` / ${ts(m.dur)}`); st.push(v); }
    if (m.waiting) st.push(el("span", "warn", `Agle lecture ka intezar ${m.waiting}s`));
    else if (m.paused) st.push(el("span", "warn", "Video paused hai"));
    else if (m.eta) { const e = el("span"); e.append(el("b", null, `~${m.eta} min`), " baqi"); st.push(e); }
    st.push(el("span", null, `${s.rate || 2}x`));
    if (m.failed) st.push(el("span", "warn", `${m.failed} hisse fail`));
  }
  if (m.note && !/ERROR|401/.test(m.note)) st.push(el("span", "warn", m.note));
  $("stats").replaceChildren(...st);
}

function heroIdle(b) {
  delete document.body.dataset.rec;
  $("rec").disabled = false;
  $("recLabel").textContent = "Start recording";
  $("recIcon").firstChild.setAttribute("href", "#i-rec");
  $("prog").hidden = true;
  $("cap").hidden = !isYT();
  const course = page?.course || b.course || DEF.course;
  const code = page?.course ? codeFor(page.course) : b.code || DEF.code;
  const next = page?.lec || ((b.lecs || {})[code] || 0) + 1;
  const sig = course + "|" + next;
  if ($("kicker").dataset.sig !== sig || !$("lecIn")) {
    const box = el("span", "lecno", "L");
    const inp = el("input");
    inp.id = "lecIn"; inp.type = "number"; inp.min = "1"; inp.value = next;
    inp.setAttribute("aria-label", "Lecture number");
    inp.title = "Lecture number — chaho to badlo";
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

function renderReader(s) {
  const q = $("q").value.trim();
  wantTranslit(q, s);
  const m = matcher(q);
  const tl = translit[q];
  const lines = s?.lines || [];
  const n = lines.filter(isLine).length;
  document.querySelectorAll(".tab").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.v === mode)));
  document.querySelector(".foot").hidden = !s; // khaali screen par bekaar buttons na dikhein
  $("hasN").hidden = !s?.notes;
  $("hasQ").hidden = !s?.quiz;
  $("srt").hidden = mode !== "t";
  $("dlLabel").textContent = mode === "t" ? ".txt" : ".md";
  const text = mode === "t" ? n : mode === "n" ? s?.notes : s?.quiz;
  $("copy").disabled = $("dl").disabled = !text;
  $("srt").disabled = !lines.some((l) => l.t && l.s != null);
  $("regen").hidden = mode === "t" || !text || !!s?.recording;
  $("regen").disabled = !!s?.busy;
  $("count").textContent = s ? `${[lecTag(s), n + " lines"].filter(Boolean).join(" · ")}` : "";

  const key = [s?.sid, mode, q, JSON.stringify(tl || ""), lines.length, s?.notes?.length, s?.quiz?.length, s?.busy, s?.busy && s.status, s?.recording].join("|");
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
        if (l.low) tx.title = "Whisper ko is line par shak hai — video se mila lo";
        hl(tx, txt, ranges);
        row.append(t, tx);
        body.append(row);
      }
      if (q && !hits) body = empty(tl === "pending" ? "spin" : "i-search", tl === "pending" ? "Urdu mein bhi dhoond raha…" : "Kuch nahi mila",
        tl === "pending" ? "" : `"${q}" is lecture mein nahi mila. Koi aur lafz, ya Urdu mein likh kar try karo.`);
    }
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
  if (mode === "t" && s?.recording && !q && wasEnd) pane.scrollTop = 1e9;

  // search bar: kitne mile, Urdu variants, upar/neeche
  hitEls = q ? [...pane.querySelectorAll(".row, .md > *")] : [];
  hitIdx = -1;
  $("sbar").hidden = !q || !s;
  if (q && s) {
    const info = [`${hitEls.length} mile`];
    if (tl === "pending") info.push("Urdu mein bhi dhoond raha…");
    else if (Array.isArray(tl) && tl.length) info.push("Urdu: " + tl.join(" / "));
    $("sinfo").textContent = info.join(" · ");
    $("pos").textContent = "";
    $("prev").disabled = $("next").disabled = !hitEls.length;
  }
}

document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => { mode = t.dataset.v; $("pane").scrollTop = 0; render(); }));
$("q").oninput = () => render();
$("q").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); jump(e.shiftKey ? -1 : 1); } else if (e.key === "Escape" && $("q").value) { e.preventDefault(); $("q").value = ""; render(); } };
$("next").onclick = () => jump(1);
$("prev").onclick = () => jump(-1);

// ---------- actions ----------
$("rec").onclick = async () => {
  if (cur?.recording) return send({ cmd: "stop", sid: cur.sid });
  const keys = parseKeys();
  if (!keys.length) { show("vSet"); $("keys").focus(); return toast("Pehle Groq API key daalo"); }
  const c = await store.get([...FIELDS, "mute"]);
  FIELDS.forEach((f) => (c[f] = c[f] || DEF[f]));
  page = (await readPage()) || page; // lecture badal gaya ho to taaza naam
  const course = page?.course || c.course;
  const code = page?.course ? codeFor(page.course) : c.code;
  const lec = Math.max(1, parseInt($("lecIn")?.value, 10) || page?.lec || 1);
  // ye lecture pehle se transcribe ho chuka? to dobara record se pehle ek aur click
  const done = cur && !cur.recording && (cur.lines || []).some((l) => l.t) &&
    (page?.lesson ? [cur.lesson, cur.title].includes(page.lesson) || cur.title === page.title : cur.url === tab.url);
  if (done && !(armedAt && Date.now() - armedAt < 4000)) {
    armedAt = Date.now();
    return toast("Ye lecture pehle se bana hai — dobara ke liye phir dabao");
  }
  armedAt = 0;
  mode = "t";
  $("q").value = "";
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    const r = await send({
      cmd: "start", streamId, tabId: tab.id, title: page?.title || cleanTitle(tab.title), lesson: page?.lesson || "", url: tab.url, keys,
      course, code, lec, words: c.words.trim(), lang: c.lang, model: c.model,
      rate: +c.rate, chunkSec: +c.chunk, mute: !!c.mute, parallel: +c.parallel, playlist: c.onend === "next",
    });
    if (r?.error) toast(r.error);
  } catch (e) {
    $("err").hidden = false;
    $("errText").textContent = /active stream|already/i.test(e.message) ? "Ye tab pehle se record ho rahi hai." : "Recording shuru nahi hui: " + e.message;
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

// Fail hue hisse (IndexedDB mein mehfooz audio) dobara Groq ko bhejo
$("retry").onclick = async () => {
  const keys = parseKeys();
  if (!keys.length) return toast("Pehle Groq API key daalo");
  if (!cur) return;
  const c = await store.get(["parallel", "model", "lang", "words"]);
  $("retry").disabled = true;
  await send({ cmd: "retry", sid: cur.sid, keys, parallel: +(c.parallel || DEF.parallel),
    o: { model: c.model || DEF.model, lang: c.lang || DEF.lang, words: (c.words || DEF.words).trim() } });
  $("retry").disabled = false;
  toast("Dobara bhej raha…");
};


async function llm(kind) {
  const keys = parseKeys();
  if (!keys.length) return toast("Pehle Groq API key daalo");
  if (!cur) return;
  mode = kind === "notes" ? "n" : "q";
  await send({ cmd: "llm", kind, sid: cur.sid, keys });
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
const currentText = () => !cur ? "" : mode === "n" ? cur.notes || "" : mode === "q" ? cur.quiz || "" : (cur.lines || []).map((l) => lineTxt(l)).join("\n").trim();
$("dl").onclick = () => cur && download(currentText(), fileBase(cur) + (mode === "t" ? ".txt" : mode === "n" ? " - NOTES.md" : " - QUIZ.md"));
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

// ---------- library ----------
async function renderLib() {
  const q = $("lq").value.trim();
  const m = matcher(q);
  // "meta" = har lecture ka chhota khulasa; poore transcripts sirf 2+ huroof ki search par parhe jate hain
  const { index = [], view, meta = {} } = await store.get(["index", "view", "meta"]);
  let list = index.map((i) => meta[i]).filter(Boolean);
  if (m) {
    const deep = q.length >= 2 ? await store.get(list.map((x) => K(x.sid))) : {};
    list = list.filter((x) => {
      if (m(`${x.title} ${x.course} ${lecTag(x)}`)) return true;
      const s = deep[K(x.sid)];
      return s && ((s.notes && m(s.notes)) || (s.lines || []).some((l) => m(lineTxt(l))));
    });
  }
  if (!list.length) return $("lib").replaceChildren(empty(q ? "i-search" : "i-doc", q ? "Kuch nahi mila" : "Library khaali hai", q ? "Koi aur lafz try karo." : "Jo lecture record karoge wo yahan course ke hisaab se jama hoga."));
  const groups = new Map();
  for (const s of list) {
    const g = s.course || "Baqi lectures";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  const out = [];
  for (const [g, items] of groups) {
    const head = el("div", "group", g + " ");
    head.append(el("small", null, `(${items.length})`));
    out.push(head);
    items.sort((a, b) => (a.lec || 999) - (b.lec || 999) || a.created - b.created);
    for (const s of items) {
      const row = el("div", "item" + (s.sid === view ? " cur" : ""));
      const chk = el("span", "chk" + (s.recording ? " live" : ""));
      chk.append(s.recording ? el("i") : svg("i-check"));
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
      del.onclick = () => {
        if (!del.classList.contains("armed")) {
          del.classList.add("armed");
          toast("Delete karne ke liye dobara dabao");
          setTimeout(() => del.classList.remove("armed"), 3000);
          return;
        }
        send({ cmd: "delete", sid: s.sid });
      };
      row.append(chk, open, del);
      out.push(row);
    }
  }
  $("lib").replaceChildren(...out);
}
let lqT;
$("lq").oninput = () => { clearTimeout(lqT); lqT = setTimeout(renderLib, 300); };

// ---------- settings ----------
async function loadSettings() {
  const c = await store.get([...FIELDS, "keys", "mute"]);
  FIELDS.forEach((f) => ($(f).value = c[f] || DEF[f]));
  $("keys").value = c.keys || "";
  $("mute").checked = !!c.mute;
  fnEx();
}
const fnEx = () => ($("fnEx").textContent = `${$("code").value || "LEC"}-L5-Lecture title.txt`);
// chalti recording ko bhi nayi settings bhejo (speed/awaaz foran, baqi agle hisse se)
async function pushLive() {
  const c = await store.get([...FIELDS, "mute"]);
  FIELDS.forEach((f) => (c[f] = c[f] || DEF[f]));
  await send({ cmd: "settings", o: { rate: +c.rate, lang: c.lang, model: c.model, words: c.words.trim(),
    chunkSec: +c.chunk, parallel: +c.parallel, playlist: c.onend === "next", mute: !!c.mute, keys: parseKeys() } }).catch(() => null);
  const { live = {} } = await store.get("live");
  toast(Object.keys(live).length ? "Saved — chalti recording par bhi laga" : "Saved");
}
FIELDS.forEach((f) => $(f).addEventListener("change", async () => { await store.set({ [f]: $(f).value.trim() || DEF[f] }); fnEx(); pushLive(); }));
$("code").addEventListener("input", fnEx);
$("keys").addEventListener("change", async () => { await store.set({ keys: $("keys").value }); pushLive(); });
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
  const { live = {}, view, keys } = await store.get(["live", "view", "keys"]);
  if (live[tab.id] && view !== live[tab.id]) await store.set({ view: live[tab.id] });
  if (!keys) { show("vSet"); return toast("Shuru karne ke liye Groq key daalo"); }
  page = await readPage();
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
