// Lecture Scribe — background service worker.
// Sessions (har recording ka apna sid), kai tabs ek saath, history, notes + quiz.
// storage.local: "s:<sid>" = ek transcript, "index" = sab sids (naya pehle), "meta" = {sid: chhota khulasa} (Library ke liye),
//   "live" = {tabId: sid}, "view" = popup mein kaunsa dikhe, "lecs" = {courseCode: aakhri lecture no}, "jobs" = chalte notes/quiz.
// storage.session: "m:<sid>" = live meter (har 2s) — poora transcript baar baar likhne se bachne ke liye.
importScripts("shared.js"); // K, sleep, two, ts, lineTxt, Gemini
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
    if (!s || !s.recording || s.stopping) return; // Stop dab chuka — naya lecture mat banao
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
  const sid0 = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  starting++; // shuru se: beech mein doosri recording khatam ho to offscreen band na ho jaye
  let busy = "", sid = sid0; // try ke bahar: aakhir mein { sid } wapas bhejna hai
  try {
    await ensureOffscreen();
    await mutate(async () => { // check aur likhna ek saath — do tez clicks se do recordings na banein
      const { live = {}, index = [], lecs = {}, meta = {} } = await get(["live", "index", "lecs", "meta"]);
      if (live[m.tabId]) return (busy = "Ye tab pehle se record ho raha hai");
      if (m.lesson && Object.values(live).some((x) => sameLesson(meta[x], m)))
        return (busy = "Ye lecture doosri tab mein record ho raha hai");
      const old = m.resume && (await getS(m.resume));
      if (old && !old.recording) { // RESUME: wahi session, purani lines rehti hain, nayi aage judti hain
        sid = old.sid;
        m.prev = old.lines || [];
        m.startIdx = ((old.resumes || 0) + 1) * 10000; // purane (fail) chunks ki IDs se takrao na ho
        await save({ ...old, tabId: m.tabId, url: m.url || old.url, rate: m.rate, recording: true, stopping: false,
          resumes: (old.resumes || 0) + 1, status: "Resume — aage jod raha…" }, { live: { ...live, [m.tabId]: sid }, view: sid });
        return;
      }
      await save({ sid, tabId: m.tabId, title: m.title, url: m.url, rate: m.rate, created: Date.now(),
        course: m.course, code: m.code, lec: m.lec, lesson: m.lesson || "", words: m.words || "",
        recording: true, status: "Recording shuru…", lines: [], notes: "", quiz: "" }, {
        live: { ...live, [m.tabId]: sid },
        index: [sid, ...index],
        view: sid,
        lecs: { ...lecs, [m.code]: Math.max(lecs[m.code] || 0, m.lec || 0) },
      });
    });
    if (busy) return { error: busy };
    if (m.prev && m.prev.length) { // Resume: video ko wahan le jao jahan pichli dafa ruki thi (5s pehle, jor par lafz na kate)
      const end = Math.max(0, ...m.prev.filter((l) => l && l.t && l.s != null).map((l) => l.e || l.s));
      if (end > 10) await chrome.scripting.executeScript({ target: { tabId: m.tabId, allFrames: true }, func: seekTo,
        args: [Math.max(0, end - 5)] }).catch(() => {});
    }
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

async function stopSession(sid, why) {
  const s = await getS(sid);
  if (!s) return;
  await patch(sid, { stopping: true }); // ab agla lecture khule to 2x dobara na lage
  await control(s.tabId, 1, false);
  if (await chrome.offscreen.hasDocument()) await chrome.runtime.sendMessage({ target: "offscreen", cmd: "stop", sid, why }).catch(() => {});
  else await finished(sid, "Band");
}

async function finished(sid, status, failed, x = {}) {
  let tabId;
  await mutate(async () => {
    const s = await getS(sid);
    const { live = {} } = await get("live");
    for (const t in live) if (live[t] === sid) delete live[t];
    tabId = s && s.tabId;
    // video aakhir tak chali = lecture poora (ek dafa poora to poora; Resume se aakhir tak pahunche to bhi)
    const more = { ...(x.ended ? { ended: true } : {}), ...(x.dur ? { dur: x.dur } : {}) };
    if (s) await save({ ...s, ...more, recording: false, stopping: false, status, ...(failed != null ? { failed } : {}) }, { live });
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

// ---- Notes + Quiz (Gemini Flash-Lite) ----
const SYS = "Tum ek madadgar student ho. Urdu/Hindi class ke transcript se notes banate ho. " +
  "Jawab sirf Roman Urdu mein (English script), saaf headings aur bullet points. Shuru mein koi tamheed nahi ('Zaroor, ye rahe notes' jaisi baat mat likho). " +
  "Sirf wohi likho jo transcript mein hai, apni taraf se kuch mat jodo. Timestamps [mm:ss] saath rakho jahan important baat ho.";

// Free: ~15 requests/min, ~500/din. Limit ya busy par khud rukta hai; din ka quota khatam = Error (jitna bana wo save hai).
const GQ = { key: "", until: 0, day: false, times: [] };
async function chat(system, user, sid, maxTok = 2000, label = "", json = false) {
  const { gem = "" } = await get("gem");
  if (!gem) throw new Error("Settings mein Gemini key daalo");
  if (gem !== GQ.key) Object.assign(GQ, { key: gem, until: 0, day: false, times: [] });
  const say = (m) => (label ? patch(sid, { status: label + m }) : null);
  let cap = maxTok * 2 + 1000, bad = 0;
  for (let i = 0; i < 12; i++) {
    const w = GQ.until - Date.now();
    if (w > 0) {
      if (GQ.day) throw new Error("Aaj ka Gemini quota khatam — baad mein Dobara dabao (jitna bana wo save hai)");
      await say(`Gemini limit, ${Math.ceil(w / 1000)}s ruk raha…`);
      await sleep(w);
    }
    GQ.times = GQ.times.filter((t) => Date.now() - t < 60000);
    if (GQ.times.length >= 13) { await sleep(1000); i--; continue; } // 15/min ki hadd
    GQ.times.push(Date.now());
    let r;
    try {
      r = await fetch(`${GEMINI}/models/${GEM_LLM}:generateContent`, { method: "POST", signal: AbortSignal.timeout(90000),
        headers: { "x-goog-api-key": gem, "Content-Type": "application/json" },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: cap, ...(json ? { responseMimeType: "application/json" } : {}) } }) });
    } catch (e) {
      await say("Internet/Google jawab nahi de raha — dobara…");
      await sleep(5000);
      continue;
    }
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      if (isBadKey(r.status, body)) throw new Error("Gemini key ghalat (401)");
      if (r.status === 429) { GQ.day = /per.?day/i.test(body); GQ.until = Date.now() + gemWait(body); continue; }
      if (r.status < 500) throw new Error(`${r.status} ${body.slice(0, 120)}`);
      await say("Google abhi busy hai — dobara…");
      await sleep(Math.min(3000 * (i + 1), 20000));
      continue;
    }
    const c = (await r.json()).candidates?.[0];
    const out = (c?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
    if (out && c.finishReason === "STOP") return out;
    if (++bad > 2) throw new Error("Gemini ne adhoora jawab diya — Dobara dabao (jitna bana wo save hai)");
    cap *= 2; // jawab beech mein kata: zyada jagah de kar dobara
  }
  throw new Error("Google jawab nahi de raha — thori der baad Dobara dabao (jitna bana wo save hai)");
}

const secs = (x) => x.split(":").reduce((a, b) => a * 60 + +b, 0);
// waqt sirf wo rakho jo lecture ke andar ho; [1:00, 2:00] -> [1:00] [2:00]
const fixStamps = (t, end = Infinity) => t.replace(/\[([\d:,\s–-]+)\]/g, (all, x) => {
  const a = x.match(/(?:\d{1,2}:)?\d{1,2}:\d{2}/g);
  return a ? a.filter((y) => secs(y) <= end + 5).map((y) => `[${y}]`).join(" ") : all;
});
// "Zaroor, ye rahe aapke notes:" jaisi pehli line hatao
const noIntro = (t) => t.replace(/^\s*(?:zaroor|ji|theek|ye rahe|yeh rahe|ye raha|here)[^\n]*:\s*\n+/i, "");
// Har hissa -> CHAPTER + chhota KHULASA + detailed NOTES. Aakhri jod sirf chhote khulason ka
// (free tier 8K tokens/min mein fit), poore notes waise hi rakhe jate hain — kuch daba nahi.
async function makeNotes(sid, s) {
  const parts = [];
  let cur = "";
  for (const l of s.lines.map((x) => lineTxt(x, (h) => `\n## ${h}`))) {
    if (cur && (cur + l).length > 4500) { parts.push(cur); cur = ""; } // ~4-5 min ka lecture ek hisse mein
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
  await Promise.all(Array.from({ length: Math.min(3, todo.length) }, async () => {
    try { await work(); } catch (e) { dead = true; throw e; } // ek fail = baqi bhi ruk jayen (error status na mite)
  }));
  async function work() {
    while (next < todo.length && !dead) {
      const i = todo[next++];
      const out = fixStamps(await chat(SYS, MAP + parts[i], sid, 3500, `📝 ${done}/${parts.length} · `));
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
  const top = noIntro(await chat(SYS,
    "Ye ek lecture ke hisson ke khulase hain. Do: 1) 5-line khulasa 2) 'Action steps' list.\n\n" +
    res.map((r, i) => `${i + 1}. ${r.chapter}: ${r.short}`).join("\n"), sid, 1200, "📝 Khulasa · "));
  const notes = [`# ${s.title}`, fixStamps(top), "## Chapters", res.map((r) => `- ${r.chapter}`).join("\n"),
    ...res.map((r) => `## ${r.chapter}\n${r.notes}`)].join("\n\n");
  await patch(sid, { notes, sections: res, np: null, status: "📝 Notes tayyar ✓" });
}

// Quiz hisson mein (har ~8000 chars se kuch sawal) — poore notes ek request mein nahi
async function makeQuiz(sid, s) {
  const secs = s.sections && s.sections.length ? s.sections.map((r) => `## ${r.chapter}\n${r.notes}`) : [s.notes];
  const groups = [];
  let cur = "";
  for (const x of secs) {
    if (cur && (cur + x).length > 8000) { groups.push(cur); cur = ""; }
    cur += x + "\n\n";
  }
  if (cur) groups.push(cur);
  const nCards = Math.max(3, Math.ceil(15 / groups.length)), nMcq = Math.max(1, Math.ceil(5 / groups.length));
  const sig = `${groups.length}:${(s.notes || "").length}`;
  const out = s.qp && s.qp.sig === sig ? [...s.qp.out] : []; // limit par ruke the to bane hue hisse rakho
  for (let i = out.length; i < groups.length; i++) {
    await patch(sid, { status: `❓ Quiz bana raha… ${i}/${groups.length}` });
    out.push(await chat(SYS,
      `Ye class ke notes ka hissa hai. Inse padhai/revision ke liye banao:\n` +
      `1) ${nCards} flashcards — har ek 'Q: ...' aur agli line 'A: ...' (chhote, saaf). Table bilkul mat banao.\n` +
      `2) ${nMcq} MCQ — 4 options (a-d), aur aakhir mein 'Jawab:' list\nSirf notes ki baaton se.\n\n${groups[i]}`,
      sid, 3000, `❓ ${i}/${groups.length} · `));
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

const running = new Set(); // is service worker mein chalti notes/quiz jobs (do tez clicks = ek job)
// ---- "Lafz theek karo": sirf ghalat sune English/technical lafz, awaaz milni chahiye, har fix wapas ho sakta ----
const FIX_SYS = `You proofread an automatic transcript of a Pakistani teacher's class (Urdu or Roman Urdu mixed with English technical words).
Speech recognition often writes English words wrongly — as Urdu-script spellings of a misheard sound (e.g. ٹیپیٹر for "chapter", آرپورٹ for "report"), or as misspelled Latin words.
Fix ONLY such misheard English/technical words and names, and only when the correct word is clear from the glossary or the sentence.
Rules:
- Never add, remove or reorder ideas, sentences or Urdu words. Do not touch Urdu grammar, style or punctuation.
- "from": copied exactly from the line, 1-3 words. "to": the correct word(s) in English Latin letters, 1-3 words, sounding like "from".
- If unsure, leave it. Most lines need no fix.
Reply with JSON only: {"fixes":[{"id":<line number>,"from":"...","to":"..."}]} or {"fixes":[]}.`;
const SK = { "ب":"b","پ":"p","ت":"t","ٹ":"t","ط":"t","ث":"s","س":"s","ص":"s","ش":"s","ج":"j","چ":"c","خ":"k","ق":"k","ک":"k",
  "د":"d","ڈ":"d","ذ":"z","ز":"z","ض":"z","ظ":"z","ژ":"z","ر":"r","ڑ":"r","ف":"f","گ":"g","غ":"g","ل":"l","م":"m","ن":"n","ں":"n" };
function skel(t) { // awaaz ka dhancha: sirf consonants
  t = t.toLowerCase();
  if (/[\u0600-\u06FF]/.test(t)) return [...t].map((ch) => SK[ch] || "").join("");
  return t.replace(/ch/g, "C").replace(/sh/g, "s").replace(/th/g, "t").replace(/ph/g, "f").replace(/kh/g, "k").replace(/gh/g, "g")
    .replace(/c(?=[eiy])/g, "s").replace(/[cq]/g, "k").replace(/x/g, "ks").replace(/C/g, "c").replace(/[^bcdfgjklmnprstz]/g, "");
}
function soundSim(a, b) {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let p = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, p + (a[i - 1] === b[j - 1] ? 0 : 1)); p = t; }
  }
  return 1 - d[b.length] / Math.max(a.length, b.length, 1);
}
const STOP_UR = new Set("ہے ہیں تھا تھی تھے ہو کے کی کا کو سے میں پر اور یہ وہ ہم آپ تم تو بھی نہیں کہ جو کر کرنا کریں گے گی بہت اب پھر اس ان ایک دو ہی لیکن یا جب تک کچھ سب hai hain tha thi ka ki ke ko se mein par aur ye wo hum aap bhi nahi ke jo kar ab phir is un ek do hi lekin ya jab tak kuch sab".split(" "));
const parseFixes = (out) => { try { return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)).fixes || []; } catch (e) { return []; } };
function guardFixes(fixes, lines, win, terms, deny) {
  const T = new Set(terms.map((t) => t.toLowerCase())), ok = [], per = {};
  const words = win.reduce((n, i) => n + lines[i].t.split(/\s+/).length, 0);
  let changed = 0;
  for (const f of Array.isArray(fixes) ? fixes : []) {
    const id = +f.id, l = lines[id], from = String(f.from || "").trim(), to = String(f.to || "").trim();
    if (!l || !win.includes(id) || !from || !to || !wordRe(from).test(l.t)) continue; // hoobahoo, poora lafz
    if (from.split(/\s+/).length > 3 || to.split(/\s+/).length > 3 || to.length > 40) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9 .+#&'-]*$/.test(to) || from.toLowerCase() === to.toLowerCase()) continue;
    if (from.split(/\s+/).some((w) => STOP_UR.has(w.toLowerCase())) || deny[`${from}→${to}`]) continue;
    if (/\d/.test(to) && !/[\d۰-۹]/.test(from)) continue; // naye number nahi
    const a = skel(from), b = skel(to);
    if (a.length < 2 || b.length > 2 * a.length + 1 || a.length > 2 * b.length + 1) continue;
    if (soundSim(a, b) < (T.has(to.toLowerCase()) ? 0.5 : 0.67)) continue; // awaaz milni chahiye
    if ((per[id] = (per[id] || 0) + 1) > 4) continue;
    changed += from.split(/\s+/).length;
    ok.push({ id, from, to });
  }
  return changed > words * 0.15 ? [] : ok; // had se zyada badla = poori window radd
}
async function makeFix(sid, s) {
  const { gloss = {}, words = "" } = await get(["gloss", "words"]);
  const code = s.code || "-", g = gloss[code] || {}, deny = g.deny || {};
  const terms = topTerms(g, { words: s.words || words, title: s.title, lesson: s.lesson }, 60);
  const known = Object.entries(g.alias || {}).sort((a, b) => b[1].n - a[1].n).slice(0, 25).map(([f, a]) => `${f}→${a.to}`);
  const lines = s.lines.map((l) => (l && typeof l === "object" ? { ...l, fx: l.fx && l.fx.map((x) => ({ ...x })) } : l));
  const ids = lines.map((l, i) => (l && typeof l === "object" && l.t ? i : -1)).filter((i) => i >= 0);
  const wins = []; let cur = [], len = 0;
  for (const i of ids) {
    const n = (lines[i].o || lines[i].t).length;
    if (cur.length && len + n > 2400) { wins.push(cur); cur = []; len = 0; }
    cur.push(i); len += n;
  }
  if (cur.length) wins.push(cur);
  const head = `Course: ${s.course || "-"} | Lecture: ${s.title || "-"}\nGlossary (correct spellings): ${terms.join(", ") || "-"}\nKnown mishearings: ${known.join(", ") || "-"}`;
  const sig = `${lines.length}:${wins.length}`, resume = s.fxp && s.fxp.sig === sig;
  let fixed = resume ? s.fxp.n : 0;
  const learned = [];
  for (let w = resume ? s.fxp.w : 0; w < wins.length; w++) {
    const win = wins[w];
    const ctx = ids.filter((i) => i < win[0]).slice(-2).map((i) => `P| ${lines[i].t}`).join("\n");
    const user = `${head}\n\nContext (read only):\n${ctx || "-"}\n\nLines:\n${win.map((i) => `${i}| ${lines[i].t}`).join("\n")}`;
    const out = await chat(FIX_SYS, user, sid, 900, `🔤 ${w + 1}/${wins.length} · `, true);
    for (const f of guardFixes(parseFixes(out), lines, win, terms, deny)) {
      const l = lines[f.id];
      if (!l.o) l.o = l.t;
      (l.fx ||= []).push({ f: f.from, t: f.to });
      const t = rebuild(l);
      if (t === l.t) { l.fx.pop(); continue; }
      l.t = t; fixed++; learned.push(f);
    }
    await patch(sid, { lines, fxp: { sig, w: w + 1, n: fixed }, status: `🔤 Lafz theek kar raha… ${w + 1}/${wins.length}` });
  }
  await learnFixes(code, learned);
  await patch(sid, { lines, fixed: true, fxp: null, status: fixed ? `🔤 ${fixed} lafz theek kiye ✓ — hare lafz par click = wapas` : "🔤 Koi ghalat lafz nahi mila ✓" });
}
// course ki lafz-list seekhti hai: jo fix kiya wo yaad, 3 dafa ho jaye to agli recording mein khud
const learnFixes = (code, fixes) => fixes.length && mutate(async () => {
  const { gloss = {} } = await get("gloss");
  const g = (gloss[code] ||= {}), A = (g.alias ||= {}), T = (g.t ||= {});
  for (const { from, to } of fixes) {
    A[from] = A[from] && A[from].to === to ? { to, n: A[from].n + 1 } : { to, n: 1 };
    (T[to.toLowerCase()] ||= { w: to, n: 0 }).n++;
  }
  await set({ gloss });
});

// ---- "Poocho": lecture se sawal, poora transcript saath jata hai ----
const ASK_SYS = `Tum ek class ke lecture ke bare mein student ke sawalon ka jawab dete ho.
- Sirf wahi batao jo diye gaye lecture mein kaha gaya. Apni taraf se maloomat mat jodo.
- Lecture mein jawab na ho to saaf likho: "Ye baat is lecture mein nahi mili." Andaza mat lagao.
- Jawab Roman Urdu mein (sawal English mein ho to English mein). Chhota aur seedha: 1-6 lines, zaroorat ho to bullets.
- Har ahem baat ke aakhir mein uska waqt lecture se hoobahoo likho, jaise [12:34]. Ek bracket mein ek hi waqt.
- Transcript automatic hai, lafz ghalat sune ho sakte hain; matlab samjho.`;
const asking = new Set();
async function ask(sid, q) {
  q = (q || "").trim().slice(0, 500);
  if (!q || asking.has(sid)) return;
  asking.add(sid);
  const done = (x) => mutate(async () => {
    const s = await getS(sid);
    if (s) await save({ ...s, asking: null, qa: [...(s.qa || []), { q, at: Date.now(), ...x }].slice(-30) });
  });
  try {
    await patch(sid, { asking: { q, at: Date.now() } });
    const s = await getS(sid), lines = (s && s.lines) || [];
    if (!lines.length) return await done({ err: "Pehle transcript banao" });
    const past = (s.qa || []).filter((x) => x.a).slice(-3).map((x) => `Sawal: ${x.q}\nJawab: ${x.a}`).join("\n\n");
    const a = await chat(ASK_SYS, `LECTURE: ${s.title}\n\n${lines.map((l) => lineTxt(l)).join("\n")}\n\n=====\n${past ? `Pichli baat cheet:\n${past}\n\n` : ""}Student ka sawal: ${q}`, sid, 1500);
    const end = Math.max(0, ...lines.map((l) => (l && (l.e || l.s)) || 0));
    const none = /lecture mein nahi mili/i.test(a) && a.length < 80; // mana kiya to saath waqt bekaar hai
    await done({ a: none ? a.replace(/\s*\[[\d:]+\]/g, "") : end ? fixStamps(a, end) : a });
  } catch (e) {
    await done({ err: e.message.replace("Dobara dabao (jitna bana wo save hai)", "dobara poocho") });
  } finally { asking.delete(sid); }
}

async function llm(sid, kind) {
  if (running.has(sid)) return;
  running.add(sid);
  try { await llmJob(sid, kind); } finally { running.delete(sid); }
}
async function llmJob(sid, kind) {
  let s = await getS(sid);
  if (!s || !(s.lines || []).length) return patch(sid, { status: "Pehle transcript banao" });
  if (s.busy) return; // do dafa click: ek hi job chale (quota double na jale)
  await setJob(sid, kind);
  await patch(sid, { busy: kind });
  try {
    // pehle lafz theek (notes ko sahi lafz milen); fail ho to bhi notes ban jayen
    if (kind === "fix" || (kind === "notes" && !s.fixed && !s.recording)) {
      try { await makeFix(sid, s); } catch (e) { if (kind === "fix") throw e; }
      s = await getS(sid);
    }
    if (kind === "notes" || (kind === "quiz" && !s.notes)) await makeNotes(sid, s);
    if (kind === "quiz") await makeQuiz(sid, await getS(sid));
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
  const o = await get(["lines", "index", "title", "notes", "meta", "rate", "lang", "v38", "v45"]);
  const up = {};
  if (!o.v45) { // v4.5: default zabaan Roman Urdu (Urdu wale ek dafa Roman par; baad mein Settings se wapas Urdu kar sakte)
    up.v45 = true;
    if (!o.lang || o.lang === "ur") up.lang = "ur-roman";
  }
  if (!o.v38) { // v3.8: 2x/Turbo par Urdu ke alfaaz badalte the — purani settings ek dafa behtar default par
    up.v38 = true;
    if (String(o.rate) === "2") up.rate = "1.5";
  }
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
  await chrome.storage.local.remove(["lines", "recording", "tabId", "status", "notes", "notesBusy", "title", "key", "keys", "model", "parallel"]); // Groq v5.0 mein hata diya
}
chrome.runtime.onInstalled.addListener(() => { mutate(migrate); cleanStale("Extension reload hui — jitna bana wo save hai"); });
chrome.runtime.onStartup.addListener(() => cleanStale("Browser band hua — jitna bana wo save hai"));

// ---- Fail hisse khud dobara (internet / Gemini limit wapas aane par) — student ko yaad na rakhna pare ----
const RETRY_DEF = { lang: "ur-roman", words: "" };
chrome.alarms.get("pending").then((a) => a || chrome.alarms.create("pending", { periodInMinutes: 15 }));
chrome.alarms.onAlarm.addListener(async ({ name }) => {
  if (name !== "pending" || !navigator.onLine) return;
  const c = await get(["meta", "lang", "words", "live", "gem"]);
  const sids = Object.values(c.meta || {}).filter((x) => x && x.failed > 0 && !x.recording).map((x) => x.sid);
  if (!c.gem || !sids.length) return;
  await ensureOffscreen();
  for (const sid of sids) {
    await patch(sid, { status: "Fail hisse khud dobara bhej raha…" });
    chrome.runtime.sendMessage({ target: "offscreen", cmd: "retry", sid, gem: c.gem,
      o: { lang: c.lang || RETRY_DEF.lang, words: c.words ?? RETRY_DEF.words } }).catch(() => {});
  }
});

// ---- Tabs ----
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const { live = {} } = await get("live");
  if (live[tabId]) stopSession(live[tabId], "Tab band ho gayi");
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
  const { live = {} } = await get("live");
  const busy = tab && live[tab.id] && live[tab.id] !== sid; // wo tab ab doosra lecture record kar rahi — usay mat chhero
  let same = !busy && tab && s.url && tab.url.split("#")[0] === s.url.split("#")[0];
  if (same && s.lesson) { // iSkills: ek hi URL par doosra lecture khula ho sakta hai
    const norm = (x) => (x || "").toLowerCase().replace(/\s+/g, " ").trim();
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () =>
      (document.querySelector(".course_watch_lesson_active")?.innerText || "").split("\n")[0].trim() }).catch(() => [{}]);
    if (r?.result) same = norm(r.result).includes(norm(s.lesson)) || norm(s.lesson).includes(norm(r.result));
  }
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
        await finished(msg.sid, msg.status, msg.failed, msg);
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
        await chrome.runtime.sendMessage({ target: "offscreen", cmd: "retry", sid: msg.sid, gem: msg.gem, o: msg.o });
        await patch(msg.sid, { status: "Fail hisse dobara bhej raha…" });
        break;
      case "retried":
        await patch(msg.sid, { failed: msg.failed, status: msg.status });
        await maybeCloseOffscreen();
        break;
      case "edit": await mutate(async () => { // lecture ka number/naam theek karo; agle lecture ka andaza asli data se
        const s = await getS(msg.sid); if (!s) return;
        const n = { ...s };
        for (const k of ["title", "lec", "course", "code"]) if (msg[k] != null) n[k] = msg[k];
        const { meta = {}, lecs = {} } = await get(["meta", "lecs"]);
        const all = Object.values({ ...meta, [n.sid]: n }).filter((x) => x && x.code === n.code);
        await save(n, { lecs: { ...lecs, [n.code]: Math.max(0, ...all.map((x) => x.lec || 0)) } });
      }); break;
      case "unfix": await mutate(async () => { // ek fix wapas + is course mein aainda kabhi nahi
        const s = await getS(msg.sid);
        const l = s && (s.lines || []).find((x) => x && x.t && `${x.c}@${x.s}` === msg.key);
        const f = l && l.fx && l.fx[msg.k];
        if (!f || f.off) return;
        f.off = 1; l.t = rebuild(l);
        const { gloss = {} } = await get("gloss");
        const g = (gloss[s.code || "-"] ||= {});
        (g.deny ||= {})[`${f.f}→${f.t}`] = 1;
        if (g.alias && g.alias[f.f] && g.alias[f.f].to === f.t) delete g.alias[f.f];
        await save({ ...s }, { gloss });
      }); break;
      case "unfixAll": await mutate(async () => {
        const s = await getS(msg.sid); if (!s) return;
        for (const l of s.lines || []) if (l && l.o) { l.t = l.o; delete l.o; delete l.fx; }
        await save({ ...s, fixed: false });
      }); break;
      case "llm":
        keepAlive(() => llm(msg.sid, msg.kind));
        break;
      case "ask":
        keepAlive(() => ask(msg.sid, msg.q));
        break;
      case "delete":
        await del(msg.sid);
        break;
      case "restore": { // backup file: jo lecture pehle se hai usay mat chhero, naye jodo
        let added = 0, skipped = 0;
        await mutate(async () => {
          const d = msg.data || {}, { index = [], meta = {}, lecs = {} } = await get(["index", "meta", "lecs"]);
          const up = {};
          for (const [sid, s] of Object.entries(d.sessions || {})) {
            if (!s || typeof s !== "object" || index.includes(sid) || (await getS(sid))) { skipped++; continue; }
            up[K(sid)] = { ...s, sid, recording: false, stopping: false, busy: "" };
            meta[sid] = metaOf(up[K(sid)]);
            index.push(sid);
            added++;
          }
          for (const [c, n] of Object.entries(d.lecs || {})) lecs[c] = Math.max(lecs[c] || 0, +n || 0);
          index.sort((a, b) => ((up[K(b)] || meta[b] || {}).created || 0) - ((up[K(a)] || meta[a] || {}).created || 0));
          await set({ ...up, index, meta, lecs });
        });
        reply({ added, skipped });
        return;
      }
      case "seek":
        await seek(msg.sid, msg.t);
        break;
    }
    reply({ ok: true });
  })().catch((e) => reply({ error: e.message }));
  return true;
});
