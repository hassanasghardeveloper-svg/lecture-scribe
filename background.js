// Lecture Scribe — background service worker.
// Sessions (har recording ka apna sid), kai tabs ek saath, history, notes + quiz.
// storage.local: "s:<sid>" = ek transcript, "index" = sab sids (naya pehle), "meta" = {sid: chhota khulasa} (Library ke liye),
//   "live" = {tabId: sid}, "view" = popup mein kaunsa dikhe, "lecs" = {courseCode: aakhri lecture no}, "jobs" = chalte notes/quiz.
// storage.session: "m:<sid>" = live meter (har 2s) — poora transcript baar baar likhne se bachne ke liye.
importScripts("shared.js"); // K, sleep, two, ts, lineTxt, GROQ, LLM
const get = (k) => chrome.storage.local.get(k);
const set = (o) => chrome.storage.local.set(o);
const getS = async (sid) => (await get(K(sid)))[K(sid)];

// Saari storage writes ek line mein (kai sessions ek saath likhein to data na kate).
// NOTE: mutate ke andar dobara mutate/patch mat bulao (deadlock). Andar save() use karo.
let chain = Promise.resolve();
const mutate = (fn) => (chain = chain.then(fn).catch((e) => console.warn(e)));

const metaOf = (s) => ({ sid: s.sid, title: s.title, lesson: s.lesson, course: s.course, code: s.code, lec: s.lec, url: s.url,
  created: s.created, recording: !!s.recording, n: (s.lines || []).filter((l) => l.t).length,
  notes: !!s.notes, quiz: !!s.quiz, failed: s.failed || 0 });
async function save(s, extra = {}) { // sirf mutate ke andar
  const { meta = {} } = await get("meta");
  await set({ [K(s.sid)]: s, meta: { ...meta, [s.sid]: metaOf(s) }, ...extra });
}
const patch = (sid, data) =>
  mutate(async () => {
    const cur = await getS(sid);
    if (cur) await save({ ...cur, ...data });
  });

// ---- Offscreen document (recorder) ----
let creating = null, starting = 0;
const ping = () => chrome.runtime.sendMessage({ target: "offscreen", cmd: "ping" }).catch(() => null);

async function ensureOffscreen() {
  if (creating) return creating; // do tabs ek saath shuru hon to doosra document na bane
  if (await chrome.offscreen.hasDocument()) return reconcile();
  creating = (async () => {
    await cleanStale("Recording toot gayi (browser/extension restart) — jitna bana wo save hai");
    await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["USER_MEDIA", "BLOBS"],
      justification: "Record tab audio for transcription" });
  })().finally(() => (creating = null));
  return creating;
}

// "live" mein jo session recorder ke paas asal mein nahi, use band mark karo
async function reconcile() {
  const r = await ping();
  if (!r) return;
  await mutate(async () => {
    if (starting) return; // koi start beech mein hai — live ko mat chhero
    const { live = {} } = await get("live");
    const keep = {};
    for (const [tab, sid] of Object.entries(live)) {
      if (r.sids.includes(sid)) { keep[tab] = sid; continue; }
      const s = await getS(sid);
      if (s) await save({ ...s, recording: false, status: "Recording ruk gayi thi — jitna bana wo save hai", ...(await leftover(sid)) });
    }
    await set({ live: keep });
  });
}

// offscreen mar gaya ho to "live" sessions ko band mark karo
const cleanStale = (why) =>
  mutate(async () => {
    const { live = {} } = await get("live");
    for (const sid of Object.values(live)) {
      const s = await getS(sid);
      if (s) await save({ ...s, recording: false, status: why, ...(await leftover(sid)) });
    }
    await set({ live: {} });
  });

// Recorder mar gaya to jo chunks IndexedDB mein reh gaye (bheje nahi gaye) unhe "fail" gino — taake "Dobara" button aaye
function leftover(sid) {
  return new Promise((ok) => {
    const r = indexedDB.open("lecture-scribe", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("chunks", { keyPath: "id" });
    r.onerror = () => ok({});
    r.onsuccess = () => {
      const d = r.result, q = d.transaction("chunks").objectStore("chunks")
        .count(IDBKeyRange.bound(sid + ":", sid + ":￿"));
      q.onsuccess = () => { d.close(); ok(q.result ? { failed: q.result } : {}); };
      q.onerror = () => { d.close(); ok({}); };
    };
  });
}

async function maybeCloseOffscreen() {
  const { live = {} } = await get("live");
  if (Object.keys(live).length || starting || !(await chrome.offscreen.hasDocument())) return;
  const r = await ping();
  if (r && !r.sids.length && !r.busy && !starting) await chrome.offscreen.closeDocument().catch(() => {});
}

// ---- Video tab control (page ke andar chalta hai, sab frames mein) ----
// Sirf "main" video (sab se lambi, 60s+) ki baat suni jati hai — intro/ad/preview clip recording band nahi karte.
function videoControl(rate, on) {
  const W = window;
  clearInterval(W.__gtxTimer);
  W.__gtxOn = on;
  W.__gtxRate = rate;
  const vids = () => [...document.querySelectorAll("video")];
  const main = () => vids().filter((v) => isFinite(v.duration) && v.duration > 60).sort((a, b) => b.duration - a.duration)[0];
  if (!on) {
    vids().forEach((v) => (v.playbackRate = 1));
    return;
  }
  const send = (m) => {
    if (!chrome.runtime?.id) { // extension reload ho gayi: page ko 2x se azad karo
      W.__gtxOn = false;
      clearInterval(W.__gtxTimer);
      vids().forEach((v) => (v.playbackRate = 1));
      return;
    }
    try { chrome.runtime.sendMessage({ target: "bg", ...m }).catch(() => {}); } catch (e) {}
  };
  // pakki pehchan: frame URL (Bunny embed mein video id) + duration; blob: URL hls recovery par badal jata hai
  const announce = (v) => send({ cmd: "video", key: location.origin + location.pathname + "|" + Math.round(v.duration), title: document.title });
  const loud = (v) => { if (v.muted || v.volume < 1) { v.muted = false; v.volume = 1; } }; // halki awaaz = chup samjha jata
  const hook = (v) => {
    if (v.__gtx) return;
    v.__gtx = true;
    v.addEventListener("ratechange", () => W.__gtxOn && v.playbackRate !== W.__gtxRate && (v.playbackRate = W.__gtxRate));
    v.addEventListener("volumechange", () => W.__gtxOn && v === main() && loud(v));
    v.addEventListener("ended", () => W.__gtxOn && v === main() && send({ cmd: "video", ended: true }));
    v.addEventListener("loadedmetadata", () => {
      if (!W.__gtxOn) return;
      v.playbackRate = W.__gtxRate;
      if (v === main()) announce(v);
    });
    if (v.readyState >= 1 && v === main()) announce(v);
  };
  const tick = () => {
    const vs = vids();
    vs.forEach(hook);
    vs.forEach((v) => v.playbackRate !== W.__gtxRate && (v.playbackRate = W.__gtxRate));
    const m = main();
    if (m) { loud(m); send({ cmd: "progress", cur: m.currentTime, dur: m.duration, paused: m.paused }); }
  };
  tick();
  (main() ? [main()] : vids()).forEach((v) => v.paused && v.play().catch(() => {}));
  W.__gtxTimer = setInterval(tick, 3000); // nayi video elements + progress (rate ka asli guard ratechange hai)
}

// Background tab mein page ke timers dheeme ho jate hain; offscreen har ~10s ye chalwata hai.
// undefined = naya frame (hooks lagao); false = humne band kiya (chhero mat) — Stop ke baad 2x wapas na aaye.
function rateGuard(rate) {
  const vs = [...document.querySelectorAll("video")];
  if (window.__gtxOn === undefined) return vs.length ? { init: true } : null;
  if (!window.__gtxOn) return null;
  vs.forEach((v) => v.playbackRate !== rate && (v.playbackRate = rate));
  const m = vs.filter((v) => isFinite(v.duration) && v.duration > 0).sort((a, b) => b.duration - a.duration)[0];
  return m ? { cur: m.currentTime, dur: m.duration, paused: m.paused } : null;
}

async function control(tabId, rate, on) {
  if (!tabId) return;
  // recording ke dauran Chrome is tab ko memory bachane ke liye band (discard) na kare
  chrome.tabs.update(tabId, { autoDiscardable: !on }).catch(() => {});
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: videoControl, args: [rate, on] });
  } catch (e) {
    /* page scripts block kare to recording phir bhi chalti hai, bas speed 1x */
  }
}

// ---- iSkills: same lecture pehchan + module ka agla lecture ----
const normL = (t) => (t || "").toLowerCase().replace(/\s+/g, " ").trim();
const sameLesson = (a, b) => !!a && !!b && normL(a.course) === normL(b.course) &&
  !!normL(b.lesson) && (normL(a.lesson) === normL(b.lesson) || normL(a.title) === normL(b.lesson));

// page mein chalta hai: active lesson ke baad isi module ka pehla VIDEO lesson jo skip list mein nahi — click
function clickNextLesson(skip) {
  const norm = (t) => (t || "").toLowerCase().replace(/\s+/g, " ").trim();
  const act = document.querySelector(".course_watch_lesson_active");
  const li = act && act.closest("li.course_watch_lesson");
  if (!li) return null;
  const all = [...li.parentElement.querySelectorAll(":scope > li.course_watch_lesson")];
  for (const x of all.slice(all.indexOf(li) + 1)) {
    const t = x.innerText.trim().split("\n").map((y) => y.trim()).filter(Boolean);
    if (!/^video$/i.test(t[t.length - 1] || "")) continue; // Text/notes lessons chhoro
    if (skip.includes(norm(t[0]))) continue; // pehle se transcribe ho chuka
    x.querySelector(".course_watch_lesson_inner")?.click();
    return t[0];
  }
  return null;
}

// page mein: active lesson module ke VIDEO lessons mein kaunse number par hai (naam mein number na ho to yahi L-number)
function lessonPos() {
  const act = document.querySelector(".course_watch_lesson_active");
  const li = act && act.closest("li.course_watch_lesson");
  if (!li) return null;
  const vids = [...li.parentElement.querySelectorAll(":scope > li.course_watch_lesson")]
    .filter((x) => /video$/i.test(x.innerText.trim()));
  const i = vids.indexOf(li);
  return i < 0 ? null : i + 1;
}

// iSkills lesson naam se lecture number: "Lecture 05: ...", "YTA - L1 (...)", "YTA L2 ..."
const lecNo = (t) => { const m = (t || "").match(/\b(?:lecture|lec|class|session|day|part)\s*#?\s*(\d+)|\bL\s*-?\s*(\d+)\b/i); return m ? +(m[1] || m[2]) : null; };

async function nextLesson(sid) {
  const s = await getS(sid);
  if (!s || !s.tabId) return null;
  const { meta = {} } = await get("meta");
  const skip = Object.values(meta).filter((x) => normL(x.course) === normL(s.course) && (x.n > 0 || x.recording) && x.sid !== sid)
    .flatMap((x) => [normL(x.lesson), normL(x.title)]).filter(Boolean);
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: s.tabId }, func: clickNextLesson, args: [skip] });
    return r && r.result;
  } catch (e) { return null; }
}

// Playlist: agla lecture shuru hua — uska naya session banao (offscreen capture wahi rakhta hai)
async function split(sid, title) {
  let out = null, pos = null;
  const s0 = await getS(sid);
  if (s0) try { pos = (await chrome.scripting.executeScript({ target: { tabId: s0.tabId }, func: lessonPos }))[0].result; } catch (e) {}
  await mutate(async () => {
    const s = await getS(sid);
    if (!s) return;
    const tab = await chrome.tabs.get(s.tabId).catch(() => null);
    const nsid = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const lec = lecNo(title) || pos || (s.lec ? s.lec + 1 : null);
    const { live = {}, index = [], lecs = {}, view } = await get(["live", "index", "lecs", "view"]);
    await save({ sid: nsid, tabId: s.tabId, title: title || "Agla lecture", lesson: title || "", url: tab ? tab.url : s.url,
      rate: s.rate, created: Date.now(), course: s.course, code: s.code, lec,
      recording: true, status: "Recording shuru…", lines: [], notes: "", quiz: "" }, {
      live: { ...live, [s.tabId]: nsid },
      index: [nsid, ...index],
      view: view === sid ? nsid : view,
      lecs: { ...lecs, [s.code]: Math.max(lecs[s.code] || 0, lec || 0) },
    });
    out = { sid: nsid };
  });
  return out;
}

// ---- YouTube: recording ki zaroorat nahi — video ka apna transcript panel parh lo ----
function ytTranscript() {
  const read = () => {
    const out = [];
    // naya design (2025+): transcript-segment-view-model + chapter headings
    document.querySelectorAll("timeline-chapter-view-model h3, transcript-segment-view-model").forEach((e) => {
      if (e.tagName === "H3") return out.push({ h: e.innerText.trim() });
      const t = e.querySelector(".ytwTranscriptSegmentViewModelTimestamp")?.innerText.trim();
      const tx = e.querySelector("span.ytAttributedStringHost")?.innerText.trim();
      if (t && tx) out.push({ ts: t, t: tx });
    });
    if (!out.length) // purana design
      document.querySelectorAll("ytd-transcript-segment-renderer").forEach((e) => {
        const t = e.querySelector(".segment-timestamp")?.innerText.trim(), tx = e.querySelector(".segment-text")?.innerText.trim();
        if (t && tx) out.push({ ts: t, t: tx });
      });
    return out;
  };
  return new Promise((done) => {
    let items = read();
    if (items.some((x) => x.t)) return done(items);
    // page abhi poora load na hua ho to pehla click zaya jata hai — har 3s dobara dabao (30s tak)
    const open = () => document.querySelector("ytd-video-description-transcript-section-renderer button")?.click();
    open();
    let n = 0;
    const iv = setInterval(() => {
      items = read();
      if (items.some((x) => x.t) || ++n > 60) { clearInterval(iv); done(items); }
      else if (n % 6 === 0) open();
    }, 500);
  });
}

async function captions(m) {
  let items = [];
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: m.tabId }, func: ytTranscript });
    items = (r && r.result) || [];
  } catch (e) {}
  const sec = (x) => x.split(":").reduce((a, b) => a * 60 + +b, 0);
  const lines = [];
  for (const x of items) {
    if (x.h) { lines.push({ h: x.h }); continue; }
    const l = { s: sec(x.ts), t: x.t.replace(/\s+/g, " ") };
    const prev = [...lines].reverse().find((y) => y.t);
    if (prev) prev.e = l.s;
    lines.push(l);
  }
  const last = [...lines].reverse().find((y) => y.t);
  if (last) last.e = last.s + 5;
  if (!lines.some((l) => l.t)) return { error: "Is video ka transcript nahi mila — recording use karo" };
  const sid = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await mutate(async () => {
    const { index = [] } = await get("index");
    await save({ sid, tabId: m.tabId, title: m.title, lesson: m.title, url: m.url, rate: 1, created: Date.now(),
      course: "YouTube", code: "YT", lec: null, recording: false, status: "YouTube captions se ✓",
      lines, notes: "", quiz: "" }, { index: [sid, ...index], view: sid });
  });
  return { ok: true, sid, n: lines.filter((l) => l.t).length };
}

// ---- Sessions ----
async function start(m) {
  const sid = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  starting++; // shuru se: beech mein doosri recording khatam ho to offscreen band na ho jaye
  try {
    await ensureOffscreen();
    const { live = {}, meta = {} } = await get(["live", "meta"]);
    if (live[m.tabId]) return { error: "Ye tab pehle se record ho raha hai" };
    if (m.lesson && Object.values(live).some((x) => sameLesson(meta[x], m)))
      return { error: "Ye lecture doosri tab mein record ho raha hai" };
    await mutate(async () => {
      const { live = {}, index = [], lecs = {} } = await get(["live", "index", "lecs"]);
      await save({ sid, tabId: m.tabId, title: m.title, url: m.url, rate: m.rate, created: Date.now(),
        course: m.course, code: m.code, lec: m.lec, lesson: m.lesson || "",
        recording: true, status: "Recording shuru…", lines: [], notes: "", quiz: "" }, {
        live: { ...live, [m.tabId]: sid },
        index: [sid, ...index],
        view: sid,
        lecs: { ...lecs, [m.code]: Math.max(lecs[m.code] || 0, m.lec || 0) },
      });
    });
    try {
      await chrome.runtime.sendMessage({ ...m, sid, target: "offscreen", cmd: "start" });
    } catch (e) {
      starting--;
      await finished(sid, "Error: recorder tak message nahi pahuncha — dobara try karo");
      starting++;
      return { error: e.message };
    }
  } finally {
    starting--;
  }
  await control(m.tabId, m.rate, true);
  return { ok: true, sid };
}

async function stopSession(sid) {
  const s = await getS(sid);
  if (!s) return;
  await patch(sid, { stopping: true }); // ab agla lecture khule to 2x dobara na lage
  await control(s.tabId, 1, false);
  if (await chrome.offscreen.hasDocument()) await chrome.runtime.sendMessage({ target: "offscreen", cmd: "stop", sid }).catch(() => {});
  else await finished(sid, "Band");
}

async function finished(sid, status, failed) {
  let tabId;
  await mutate(async () => {
    const s = await getS(sid);
    const { live = {} } = await get("live");
    for (const t in live) if (live[t] === sid) delete live[t];
    tabId = s && s.tabId;
    if (s) await save({ ...s, recording: false, stopping: false, status, ...(failed != null ? { failed } : {}) }, { live });
    else await set({ live });
  });
  chrome.storage.session.remove("m:" + sid);
  const { live = {} } = await get("live");
  if (!live[tabId]) await control(tabId, 1, false); // playlist: tab agla lecture record kar rahi ho to 2x mat hatao
  await maybeCloseOffscreen();
  if (!Object.keys(live).length) flash(/Error|fail|ghalat/i.test(status || "") || failed > 0 ? "bad" : "ok");
}

// ---- Toolbar icon par halat: 🔴 REC (kai tabs = gintee), ✓ mukammal, ! masla ----
let flashT = null;
async function badge() {
  if (flashT) return; // ✓ / ! abhi dikh raha hai
  const { live = {} } = await get("live");
  const n = Object.keys(live).length;
  chrome.action.setBadgeBackgroundColor({ color: "#D92D20" });
  chrome.action.setBadgeText({ text: n ? (n > 1 ? `●${n}` : "REC") : "" });
  chrome.action.setTitle({ title: n ? `Lecture Scribe — ${n} recording chal rahi` : "Lecture Scribe" });
}
function flash(kind) {
  clearTimeout(flashT);
  chrome.action.setBadgeBackgroundColor({ color: kind === "ok" ? "#079455" : "#DC6803" });
  chrome.action.setBadgeText({ text: kind === "ok" ? "✓" : "!" });
  chrome.action.setTitle({ title: kind === "ok" ? "Lecture Scribe — transcript tayyar ✓" : "Lecture Scribe — kuch hisse fail, popup kholo" });
  flashT = setTimeout(() => { flashT = null; badge(); }, kind === "ok" ? 15000 : 60000);
}
chrome.storage.onChanged.addListener((ch, area) => area === "local" && ch.live && badge());
badge();

const del = (sid) =>
  mutate(async () => {
    const { index = [], view, meta = {} } = await get(["index", "view", "meta"]);
    const rest = index.filter((x) => x !== sid);
    delete meta[sid];
    await chrome.storage.local.remove(K(sid));
    await set({ index: rest, meta, view: view === sid ? rest[0] || null : view });
  });

// ---- Notes + Quiz (Groq LLM, kai keys parallel) ----
const SYS = "Tum ek madadgar student ho. Urdu/Hindi class ke transcript se notes banate ho. " +
  "Jawab sirf Roman Urdu mein (English script), saaf headings aur bullet points. " +
  "Sirf wohi likho jo transcript mein hai, apni taraf se kuch mat jodo. Timestamps [mm:ss] saath rakho jahan important baat ho.";

// Groq free tier (gpt-oss-120b): ~8K tokens/MINUTE aur ~200K tokens/DIN. Groq har request ko
// "input + max_completion_tokens" gin kar limit lagata hai — is liye jawab ki hadd hamesha bhejo,
// warna har request limit se bari ginti hai aur 429 ka chakkar khatam nahi hota.
// "7.66s" / "1m2.5s" / "250ms" / "2h3m" -> seconds
const dur = (x) => {
  if (!x) return 0;
  let t = 0;
  for (const [, n, u] of String(x).matchAll(/([\d.]+)\s*(ms|h|m|s)/g)) t += +n * ({ ms: 0.001, h: 3600, m: 60, s: 1 })[u];
  return t || parseFloat(x) || 0;
};
// Urdu script ka 1 token ~2 haroof, Roman/English ~3.5 — andaza thora zyada rakho
const estTok = (t) => { const ur = (t.match(/[؀-ۿ]/g) || []).length; return Math.ceil(ur / 2 + (t.length - ur) / 3.5); };
const KS = {}; // key -> { rem, at } (Groq headers se: is minute mein kitne tokens baqi, kab reset)

async function chat(keys, start, system, user, sid, maxTok = 2000, label = "") {
  const need = estTok(system + user) + maxTok;
  for (let i = 0; i < 40; i++) {
    const key = keys[(start + i) % keys.length];
    const st = KS[key];
    if (st && st.rem < need && st.at > Date.now()) { // pehle se pata hai limit bharne wali hai: request bhejne se pehle ruko
      const w = Math.ceil((st.at - Date.now()) / 1000) + 1;
      await patch(sid, { status: `${label}Groq ki minute limit — ${w}s ruk raha…` });
      await sleep(w * 1000);
    }
    let r;
    try {
      r = await fetch(`${GROQ}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: LLM, temperature: 0.3, reasoning_effort: "low", max_completion_tokens: maxTok,
          messages: [{ role: "system", content: system }, { role: "user", content: user }] }),
        signal: AbortSignal.timeout(120000),
      });
    } catch (e) {
      await patch(sid, { status: `${label}Internet/Groq jawab nahi de raha — dobara…` });
      await sleep(5000);
      continue;
    }
    const h = r.headers, rem = h.get("x-ratelimit-remaining-tokens");
    if (rem != null) KS[key] = { rem: +rem, at: Date.now() + dur(h.get("x-ratelimit-reset-tokens")) * 1000 };
    if (r.status === 429 || r.status === 413 || r.status >= 500) {
      const body = await r.text().catch(() => "");
      const daily = /per day|TPD|RPD/i.test(body);
      // Groq khud batata hai kitna rukna hai: retry-after header ya "try again in 1m2.5s"
      const w = Math.max(dur(h.get("retry-after")), dur((body.match(/try again in ([\d.hms ]+)/i) || [])[1]),
        dur(h.get("x-ratelimit-reset-tokens")), 3) + 2;
      if (daily || w > 300) {
        if ((i + 1) % keys.length) continue; // doosri key ka din ka quota shayad baqi ho
        const min = Math.ceil(w / 60);
        throw new Error(`Aaj ka Groq quota khatam — ${min > 90 ? Math.round(min / 60) + " ghante" : min + " min"} baad Dobara dabao (jitna bana wo save hai)`);
      }
      if (r.status === 413 && !/rate|limit/i.test(body)) throw new Error("Hissa bohat bara hai (413)");
      if ((i + 1) % keys.length) continue; // agli key try karo
      await patch(sid, { status: `${label}Groq limit, ${Math.round(w)}s ruk raha…` });
      await sleep(w * 1000);
      continue;
    }
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 120)}`);
    const out = ((await r.json()).choices[0].message.content || "").trim();
    if (out) return out;
    await sleep(2000); // khaali jawab (hadd reasoning mein lag gayi) — dobara
  }
  throw new Error("Groq bar bar limit de raha — thori der baad Dobara dabao (jitna bana wo save hai)");
}

// Har hissa -> CHAPTER + chhota KHULASA + detailed NOTES. Aakhri jod sirf chhote khulason ka
// (free tier 8K tokens/min mein fit), poore notes waise hi rakhe jate hain — kuch daba nahi.
async function makeNotes(sid, s, keys) {
  const parts = [];
  let cur = "";
  for (const l of s.lines.map((x) => lineTxt(x, (h) => `\n## ${h}`))) {
    if (cur && (cur + l).length > 3200) { parts.push(cur); cur = ""; } // chhote hisse: ek request minute limit mein aaram se aaye
    cur += l + "\n";
  }
  if (cur) parts.push(cur);
  const MAP = "Bilkul is format mein jawab do:\nCHAPTER: [mm:ss] 3-6 lafz ka unwaan (hisse ka pehla timestamp)\n" +
    "KHULASA: 2 lines\nNOTES:\n(detailed notes — key points, steps, examples, tips, [mm:ss] ke saath)\n\n";
  // Pichli dafa limit par ruke the? Jo hisse ban chuke wo dobara mat banao (quota bachao)
  const sig = `${parts.length}:${s.lines.length}`;
  const res = s.np && s.np.sig === sig ? [...s.np.res] : [];
  let done = res.filter(Boolean).length, dead = false;
  const todo = parts.map((_, i) => i).filter((i) => !res[i]);
  let next = 0;
  await patch(sid, { status: `📝 Notes bana raha… ${done}/${parts.length}` });
  await Promise.all(Array.from({ length: Math.min(keys.length, 3, todo.length) }, async (_, w) => {
    try { await work(w); } catch (e) { dead = true; throw e; } // ek fail = baqi bhi ruk jayen (error status na mite)
  }));
  async function work(w) {
    while (next < todo.length && !dead) {
      const i = todo[next++];
      const out = await chat(keys, w, SYS, MAP + parts[i], sid, 2200, `📝 ${done}/${parts.length} · `);
      res[i] = {
        chapter: ((out.match(/CHAPTER:\s*(.+)/i) || [])[1] || `Hissa ${i + 1}`).replace(/\*/g, "").trim(),
        short: ((out.match(/KHULASA:\s*([\s\S]*?)\n\s*\**NOTES/i) || [])[1] || "").trim(),
        notes: (out.split(/\**NOTES:\**\s*/i)[1] || out).trim(),
      };
      // har bana hissa foran save: limit/error par agli dafa yahin se shuru
      if (!dead) await patch(sid, { np: { sig, res: [...res] }, status: `📝 Notes bana raha… ${++done}/${parts.length}` });
    }
  }
  await patch(sid, { status: "📝 Aakhri khulasa jod raha…" });
  const top = await chat(keys, 0, SYS,
    "Ye ek lecture ke hisson ke khulase hain. Do: 1) 5-line khulasa 2) 'Action steps' list.\n\n" +
    res.map((r, i) => `${i + 1}. ${r.chapter}: ${r.short}`).join("\n"), sid, 1200, "📝 Khulasa · ");
  const notes = [`# ${s.title}`, top, "## Chapters", res.map((r) => `- ${r.chapter}`).join("\n"),
    ...res.map((r) => `## ${r.chapter}\n${r.notes}`)].join("\n\n");
  await patch(sid, { notes, sections: res, np: null, status: "📝 Notes tayyar ✓" });
}

// Quiz hisson mein (har ~4000 chars se kuch sawal) — poore notes ek request mein nahi
async function makeQuiz(sid, s, keys) {
  const secs = s.sections && s.sections.length ? s.sections.map((r) => `## ${r.chapter}\n${r.notes}`) : [s.notes];
  const groups = [];
  let cur = "";
  for (const x of secs) {
    if (cur && (cur + x).length > 4000) { groups.push(cur); cur = ""; }
    cur += x + "\n\n";
  }
  if (cur) groups.push(cur);
  const nCards = Math.max(3, Math.ceil(15 / groups.length)), nMcq = Math.max(1, Math.ceil(5 / groups.length));
  const sig = `${groups.length}:${(s.notes || "").length}`;
  const out = s.qp && s.qp.sig === sig ? [...s.qp.out] : []; // limit par ruke the to bane hue hisse rakho
  for (let i = out.length; i < groups.length; i++) {
    await patch(sid, { status: `❓ Quiz bana raha… ${i}/${groups.length}` });
    out.push(await chat(keys, i, SYS,
      `Ye class ke notes ka hissa hai. Inse padhai/revision ke liye banao:\n` +
      `1) ${nCards} flashcards — har ek 'Q: ...' aur agli line 'A: ...' (chhote, saaf). Table bilkul mat banao.\n` +
      `2) ${nMcq} MCQ — 4 options (a-d), aur aakhir mein 'Jawab:' list\nSirf notes ki baaton se.\n\n${groups[i]}`,
      sid, 1800, `❓ ${i}/${groups.length} · `));
    await patch(sid, { qp: { sig, out: [...out] } });
  }
  await patch(sid, { quiz: `# ${s.title} — Quiz\n\n${out.join("\n\n---\n\n")}`, qp: null, status: "❓ Quiz tayyar ✓" });
}

// Service worker ~30s khamoshi par band ho jata hai; lambe notes ke dauran use jagaye rakho
let nJobs = 0, ka = null;
async function keepAlive(fn) {
  if (nJobs++ === 0) ka = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  try { return await fn(); } finally { if (--nJobs === 0) clearInterval(ka); }
}
const setJob = (sid, kind) => mutate(async () => {
  const { jobs = {} } = await get("jobs");
  if (kind) jobs[sid] = kind; else delete jobs[sid];
  await set({ jobs });
});

async function llm(sid, kind, keys) {
  let s = await getS(sid);
  if (!s || !(s.lines || []).length) return patch(sid, { status: "Pehle transcript banao" });
  if (s.busy) return; // do dafa click: ek hi job chale (Groq quota double na jale)
  await setJob(sid, kind);
  await patch(sid, { busy: kind });
  try {
    if (kind === "notes" || !s.notes) await makeNotes(sid, s, keys);
    if (kind === "quiz") await makeQuiz(sid, await getS(sid), keys);
  } catch (e) {
    await patch(sid, { status: "Error: " + e.message });
  } finally {
    await patch(sid, { busy: "" });
    await setJob(sid, null);
  }
}

// Naya service worker = koi job nahi chal rahi; jo "jobs" mein likhi hai wo beech mein mar gayi
mutate(async () => {
  const { jobs = {} } = await get("jobs");
  for (const sid in jobs) {
    const s = await getS(sid);
    if (s) await save({ ...s, busy: "", status: "Notes beech mein ruk gaye — Dobara dabao" });
  }
  await set({ jobs: {} });
});

// ---- Install/update: v2 data migrate + meta index + toote "live" saaf ----
async function migrate() {
  const o = await get(["lines", "key", "keys", "index", "title", "notes", "meta", "rate", "model", "lang", "v38"]);
  const up = {};
  if (!o.v38) { // v3.8: 2x/Turbo par Urdu ke alfaaz badalte the — purani settings ek dafa behtar default par
    up.v38 = true;
    if (String(o.rate) === "2") up.rate = "1.5";
    if (o.model === "whisper-large-v3-turbo" && (!o.lang || /^(ur|hi|auto)$/.test(o.lang))) up.model = "whisper-large-v3";
  }
  if (o.key && !o.keys) up.keys = o.key;
  let index = o.index || [];
  if (Array.isArray(o.lines) && o.lines.length) {
    const sid = "v2" + Date.now().toString(36);
    up[K(sid)] = { sid, title: o.title || "Purana transcript", created: Date.now(), lines: o.lines,
      notes: o.notes || "", quiz: "", recording: false, status: "Purana transcript (v2)" };
    index = [sid, ...index];
    up.index = index;
    up.view = sid;
  }
  if (!o.meta || up.index) { // meta index pehli dafa banao
    const all = await get(index.map(K));
    const meta = {};
    for (const sid of index) { const s = up[K(sid)] || all[K(sid)]; if (s) meta[sid] = metaOf(s); }
    up.meta = meta;
  }
  await set(up);
  await chrome.storage.local.remove(["lines", "recording", "tabId", "status", "notes", "notesBusy", "title", "key"]);
}
chrome.runtime.onInstalled.addListener(() => { mutate(migrate); cleanStale("Extension reload hui — jitna bana wo save hai"); });
chrome.runtime.onStartup.addListener(() => cleanStale("Browser band hua — jitna bana wo save hai"));

// ---- Tabs ----
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { live = {} } = await get("live");
  if (live[tabId]) stopSession(live[tabId]);
});
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== "complete") return;
  const { live = {} } = await get("live");
  if (!live[tabId]) return;
  const s = await getS(live[tabId]);
  if (s && !s.stopping) control(tabId, s.rate, true); // naya page (agla lecture) — speed/auto-stop dobara lagao
});

// ---- Seek: transcript ke timestamp par click -> sahi lecture ki video wahan ----
function seekTo(t) {
  const v = [...document.querySelectorAll("video")].filter((x) => x.duration > 0).sort((a, b) => b.duration - a.duration)[0];
  if (!v) return false;
  v.currentTime = t;
  v.play().catch(() => {});
  return true;
}
async function seek(sid, t) {
  const s = await getS(sid);
  if (!s) return;
  const tab = s.tabId && (await chrome.tabs.get(s.tabId).catch(() => null));
  const same = tab && s.url && tab.url.split("#")[0] === s.url.split("#")[0];
  if (!same && !s.url) return patch(sid, { status: "Wo tab ab khuli nahi — lecture dobara kholo" });
  const tabId = same ? tab.id : (await chrome.tabs.create({ url: s.url })).id;
  for (let i = 0; i < 20; i++) { // nayi tab: player ka 20s tak intezar
    const res = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: seekTo,
      args: [Math.max(0, t - 2)] }).catch(() => []);
    if (res.some((r) => r.result)) break;
    await sleep(1000);
  }
  const tb = await chrome.tabs.update(tabId, { active: true });
  chrome.windows.update(tb.windowId, { focused: true });
}

// ---- Messages ----
const PAGE_CMDS = ["video", "progress"]; // page mein dala gaya code sirf ye bhej sakta hai
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target !== "bg" || sender.id !== chrome.runtime.id) return;
  const fromPage = sender.tab && !(sender.url || "").startsWith(chrome.runtime.getURL(""));
  if (fromPage && !PAGE_CMDS.includes(msg.cmd)) return;
  (async () => {
    const tabSid = async () => msg.sid || (sender.tab && ((await get("live")).live || {})[sender.tab.id]);
    switch (msg.cmd) {
      case "start":
        return reply(await start(msg));
      case "stop": {
        const sid = await tabSid();
        if (sid) await stopSession(sid);
        break;
      }
      case "video":
      case "progress": {
        const sid = await tabSid();
        if (!sid || !(await chrome.offscreen.hasDocument())) break;
        if (msg.cmd === "video" && !msg.ended && sender.tab) {
          // video iframe (Bunny) mein hoti hai; lecture ka naam upar wale iSkills page se lo
          try {
            const [r] = await chrome.scripting.executeScript({ target: { tabId: sender.tab.id },
              func: () => (document.querySelector(".course_watch_lesson_active")?.innerText || "").trim().split("\n")[0] });
            if (r && r.result) msg.title = r.result;
          } catch (e) {}
        }
        chrome.runtime.sendMessage({ ...msg, sid, target: "offscreen" }).catch(() => {});
        break;
      }
      case "guard": {
        try {
          const res = await chrome.scripting.executeScript({ target: { tabId: msg.tabId, allFrames: true }, func: rateGuard, args: [msg.rate] });
          const fresh = res.filter((r) => r.result && r.result.init).map((r) => r.frameId);
          if (fresh.length) await chrome.scripting.executeScript({ target: { tabId: msg.tabId, frameIds: fresh }, func: videoControl, args: [msg.rate, true] });
          const p = res.map((r) => r.result).filter((x) => x && x.dur).sort((a, b) => b.dur - a.dur)[0];
          if (p) chrome.runtime.sendMessage({ target: "offscreen", cmd: "progress", sid: msg.sid, ...p }).catch(() => {});
        } catch (e) {}
        break;
      }
      case "captions":
        return reply(await captions(msg));
      case "next":
        return reply({ title: await nextLesson(msg.sid) });
      case "split":
        return reply((await split(msg.sid, msg.title)) || {});
      case "settings": { // popup ki nayi settings chalti recordings par
        const { live = {} } = await get("live");
        if (!Object.keys(live).length) break;
        if (await chrome.offscreen.hasDocument())
          chrome.runtime.sendMessage({ target: "offscreen", cmd: "settings", o: msg.o }).catch(() => {});
        for (const [tab, sid] of Object.entries(live)) {
          const s = await getS(sid);
          if (!s || s.stopping) continue;
          if (msg.o.rate && msg.o.rate !== s.rate) {
            await patch(sid, { rate: msg.o.rate });
            control(+tab, msg.o.rate, true); // video ki speed foran badlo
          }
        }
        break;
      }
      case "meter":
        await chrome.storage.session.set({ ["m:" + msg.sid]: msg.data });
        break;
      case "patch":
        await patch(msg.sid, msg.data);
        break;
      case "finished":
        await finished(msg.sid, msg.status, msg.failed);
        break;
      case "addLines": // dobara bheje gaye chunk ki lines sahi jagah jodo
        await mutate(async () => {
          const s = await getS(msg.sid);
          if (!s) return;
          const keep = (s.lines || []).filter((l) => l.c !== msg.idx || l.h);
          const at = keep.findIndex((l) => l.c != null && l.c > msg.idx);
          const lines = at < 0 ? [...keep, ...msg.lines] : [...keep.slice(0, at), ...msg.lines, ...keep.slice(at)];
          await save({ ...s, lines });
        });
        break;
      case "retry":
        await ensureOffscreen();
        await chrome.runtime.sendMessage({ target: "offscreen", cmd: "retry", sid: msg.sid, keys: msg.keys, parallel: msg.parallel, o: msg.o });
        await patch(msg.sid, { status: "Fail hisse dobara bhej raha…" });
        break;
      case "retried":
        await patch(msg.sid, { failed: msg.failed, status: msg.status });
        await maybeCloseOffscreen();
        break;
      case "llm":
        keepAlive(() => llm(msg.sid, msg.kind, msg.keys));
        break;
      case "delete":
        await del(msg.sid);
        break;
      case "seek":
        await seek(msg.sid, msg.t);
        break;
    }
    reply({ ok: true });
  })().catch((e) => reply({ error: e.message }));
  return true;
});
