// Lecture Scribe — offscreen document: tab ki awaaz record karke Groq Whisper ko bhejta hai.
// Kai tabs ek saath record. Har session (sid) ka apna stream/recorder/transcript.
// Groq requests ek central limiter se guzarti hain: kai keys, audio-seconds ka hisaab, 429 par key "park".
// Har chunk pehle IndexedDB mein save hota hai aur kamyab transcript ke baad hi mitta hai — audio kabhi zaya nahi.
// Offscreen docs mein chrome.storage nahi hota, is liye state background.js ko jati hai.
const S = new Map(); // sid -> session
let retrying = 0;

const bg = (m) => chrome.runtime.sendMessage({ target: "bg", ...m }).catch(() => {});
const patch = (sid, data) => bg({ cmd: "patch", sid, data });

// ---------- IndexedDB: chunks jo abhi transcribe nahi hue ----------
const db = new Promise((ok, no) => {
  const r = indexedDB.open("lecture-scribe", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("chunks", { keyPath: "id" });
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function idb(mode, op) {
  const d = await db;
  return new Promise((ok, no) => {
    const tx = d.transaction("chunks", mode), req = op(tx.objectStore("chunks"));
    tx.oncomplete = () => ok(req.result);
    tx.onerror = () => no(tx.error);
  });
}
const saveChunk = (x) => idb("readwrite", (st) => st.put(x)).catch(() => {});
const dropChunk = (id) => idb("readwrite", (st) => st.delete(id)).catch(() => {});
const listChunks = (sid) => idb("readonly", (st) => st.getAll()).then((a) => a.filter((x) => x.sid === sid)).catch(() => []);
// 7 din se purane fail chunks mita do (delete hue lectures ka audio jama na hota rahe)
idb("readonly", (st) => st.getAll())
  .then((a) => a.filter((x) => Date.now() - (x.c.end || x.c.w0) > 7 * 864e5).forEach((x) => dropChunk(x.id)))
  .catch(() => {});

// ---------- Groq limiter (sab sessions share karte hain) ----------
// Free tier ki asli hadd audio-seconds/ghanta (7200) hai, RPM nahi. FIFO line taake koi session bhooka na rahe.
const ASH = 7200 * 0.9;
const DAY = "Aaj ka Groq audio quota khatam — audio mehfooz hai, kal \"Dobara\" dabao";
const L = { keys: new Map(), inflight: 0, max: 2, q: [] };
function setKeys(keys, max) {
  for (const k of [...L.keys.keys()]) if (!keys.includes(k)) L.keys.delete(k);
  keys.forEach((k, i) => L.keys.has(k) || L.keys.set(k, { key: k, n: i + 1, until: 0, times: [], audio: [] }));
  L.max = Math.max(1, max || 2);
}
async function acquire(sec) {
  const me = Symbol();
  L.q.push(me);
  try {
    for (;;) {
      const now = Date.now(), ks = [...L.keys.values()];
      if (ks.length && ks.every((k) => k.until === Infinity)) throw new Error("Sab Groq keys ghalat (401)");
      if (ks.length && ks.every((k) => k.until > now + 600e3)) throw new Error(DAY); // sab keys ghanton ke liye band
      if (L.q[0] === me && L.inflight < L.max) {
        const k = ks.filter((k) => k.until <= now).map((k) => {
          k.times = k.times.filter((t) => now - t < 60000);
          k.audio = k.audio.filter((a) => now - a.at < 3600000);
          k.used = k.audio.reduce((x, a) => x + a.sec, 0);
          return k;
        }).filter((k) => k.times.length < 18 && k.used + sec <= ASH).sort((a, b) => a.used - b.used)[0];
        if (k) {
          L.inflight++;
          k.times.push(now);
          k.audio.push({ at: now, sec });
          return k;
        }
      }
      await sleep(400);
    }
  } finally {
    L.q.splice(L.q.indexOf(me), 1);
  }
}
const release = () => L.inflight--;

// ---------- messages ----------
chrome.runtime.onMessage.addListener((msg, _s, reply) => {
  if (msg.target !== "offscreen") return;
  const s = S.get(msg.sid);
  if (msg.cmd === "start")
    start(msg).catch((e) => { S.delete(msg.sid); bg({ cmd: "finished", sid: msg.sid, status: "Error: " + e.message }); });
  else if (msg.cmd === "stop") s && stop(s, msg.why);
  else if (msg.cmd === "video") s && onVideo(s, msg);
  else if (msg.cmd === "progress") s && addSample(s, msg);
  else if (msg.cmd === "retry") retry(msg);
  else if (msg.cmd === "settings") liveSettings(msg.o);
  else if (msg.cmd === "ping") return reply({ sids: [...S.keys()], busy: retrying });
  reply({ ok: true });
});

async function start(m) {
  setKeys(m.keys, m.parallel);
  const s = { sid: m.sid, o: m, parts: [], idx: m.startIdx || 0, pending: 0, skipped: 0, failed: 0, note: "", vid: null, endedAt: 0,
    samples: [], vno: 0, open: 0, prev: m.prev || null }; // prev = resume: pehle se bani lines
  // "cap" = tab ki capture (stream + meter). Playlist mein agle lecture par naya session isi cap ko le leta hai.
  s.cap = { cur: s, floor: 0.003, quietSince: 0 };
  S.set(m.sid, s);
  s.stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: m.streamId } },
  });
  s.ctx = new AudioContext();
  const src = (s.src = s.ctx.createMediaStreamSource(s.stream));
  if (!m.mute) src.connect(s.ctx.destination); // tab ki awaaz sunai deti rahe
  s.cap.mute = !!m.mute;
  // awaaz ka level: chup hisse Groq ko nahi bhejne (quota bachao) + chup lamhe par chunk kaatna
  s.an = s.ctx.createAnalyser();
  s.an.fftSize = 8192; // ~170ms window — 200ms tick ke beech koi andha hissa nahi
  src.connect(s.an);
  const buf = new Float32Array(s.an.fftSize);
  s.meter = setInterval(() => {
    const now = Date.now(), cp = s.cap;
    // laptop so gaya tha (200ms tick 5s+ late): chunk yahin kaato, warna neend ka waqt bhi "audio" gina jata
    if (cp.lastTick && now - cp.lastTick > 5000 && cp.cur && !cp.cur.stopping) { cp.cur.lastMove = now; cut(cp.cur); }
    cp.lastTick = now;
    s.an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / buf.length);
    const cap = s.cap;
    if (rms > 1e-5) cap.floor = rms < cap.floor ? rms : cap.floor + (rms - cap.floor) * 0.002; // dheere uthne wala noise floor
    const loud = rms > Math.min(0.02, Math.max(0.003, cap.floor * 3)); // adaptive hadd (halki awaaz par bhi)
    const c = cap.cur.ch;
    if (c) { c.frames++; if (loud) c.voiced++; (c.vad ||= []).push(loud ? 1 : 0); }
    cap.quietSince = loud ? 0 : cap.quietSince || Date.now();
  }, 200);
  s.stream.getAudioTracks()[0].addEventListener("ended", () => stop(s.cap.cur, "Tab band ho gayi")); // tab band ho gayi
  s.started = s.vidWall = Date.now();
  s.tick = setInterval(() => status(s), 2000);
  // offscreen ke timers throttle nahi hote: har 10s tab ki speed check + progress
  s.guard = setInterval(() => { const c = s.cap.cur; !c.stopping && bg({ cmd: "guard", sid: c.sid, tabId: m.tabId, rate: c.o.rate }); }, 10000);
  recordChunk(s);
}

const elapsed = (s) => (Date.now() - s.started) / 1000; // recording kitni der se chal rahi (sec)

// ---------- video time ----------
// Page se progress ki history rakho; har line ka waqt (wall-clock) is se video time mein badalta hai.
// Is tarah beech se shuru, pause, seek aur buffering — sab ke baad timestamps sahi.
function addSample(s, p) {
  const last = s.samples[s.samples.length - 1];
  if (!p.paused && (!last || Math.abs(p.cur - last.cur) > 0.5)) s.lastMove = Date.now(); // video asal mein chal rahi
  s.samples.push({ at: Date.now(), cur: p.cur, paused: !!p.paused, v: s.vno });
  if (s.samples.length > 600) s.samples.splice(0, 200);
  s.prog = { ...p, at: Date.now() };
}
function mapTime(samples, w, rate) {
  let a = null, b = null;
  for (const p of samples) { if (p.at <= w) a = p; else { b = p; break; } }
  const fwd = (p) => p.cur + (p.paused ? 0 : ((w - p.at) / 1000) * rate);
  const back = (p) => Math.max(0, p.cur - (p.paused ? 0 : ((p.at - w) / 1000) * rate));
  if (a && b) return w - a.at <= b.at - w ? fwd(a) : back(b);
  return a ? fwd(a) : b ? back(b) : null;
}

// ---------- chunks ----------
// Naya recorder PEHLE shuru, purana BAAD mein band — beech mein koi awaaz nahi girti.
// Chunk ki lambai poori hone par 20s tak chup lamhe (400ms) ka intezar, taake lafz na kate.
const quietMs = (s) => (s.cap.quietSince ? Date.now() - s.cap.quietSince : 0);

function recordChunk(s, header) {
  if (!s.stream.active) return stop(s); // tab ja chuki — naya recorder mat banao
  const c = { idx: s.idx++, w0: Date.now(), vno: s.vno, vw: s.vidWall, voiced: 0, frames: 0, data: [] };
  if (header) s.parts[c.idx] = [{ h: header, c: c.idx }];
  let rec;
  try {
    rec = new MediaRecorder(s.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 32000 });
    rec.start();
  } catch (e) {
    s.note = "Recorder error: " + e.message;
    return stop(s);
  }
  s.open++;
  s.rec = rec;
  s.ch = c;
  rec.ondataavailable = (e) => e.data.size && c.data.push(e.data);
  rec.onstop = () => { s.open--; onChunk(s, c); maybeFinish(s); };
  s.timer = setTimeout(() => cutWhenQuiet(s, rec, Date.now() + 20000), s.o.chunkSec * 1000);
}

function cutWhenQuiet(s, rec, deadline) {
  if (s.stopping || rec !== s.rec) return;
  if (quietMs(s) >= 400 || Date.now() > deadline) return cut(s);
  s.timer = setTimeout(() => cutWhenQuiet(s, rec, deadline), 100);
}

function cut(s, header) {
  if (s.stopping) return; // band ho rahe session mein naya recorder kabhi nahi
  clearTimeout(s.timer);
  const old = s.rec;
  recordChunk(s, header);
  if (old && old.state === "recording") old.stop();
}

// course mein 3+ dafa sahi sabit hue fix (e.g. ٹیپیٹر→chapter) foran lagao — LLM ke bina. Har ek wapas ho sakta (fx).
function applyAlias(lines, alias) {
  const A = Object.entries(alias || {}).filter(([f, to]) => f && to && !to.includes(f));
  if (!A.length) return lines;
  return lines.map((l) => {
    if (!l.t) return l;
    let t = l.t; const fx = [];
    for (const [f, to] of A) { const re = wordRe(f); if (re.test(t)) { t = t.replace(new RegExp(re.source, "gu"), () => to); fx.push({ f, t: to, a: 1 }); } }
    return fx.length ? { ...l, o: l.t, t, fx } : l;
  });
}
const good = (ls) => (ls.length ? ls.reduce((n, l) => n + (l.low ? 0 : 1) - (l.loop ? 1 : 0), 0) / ls.length : -1);
async function onChunk(s, c) {
  c.end = Date.now();
  c.samples = s.samples.filter((p) => p.v === c.vno && p.at >= c.w0 - 20000); // time mapping ke liye snapshot
  const blob = new Blob(c.data, { type: "audio/webm" });
  c.data = null;
  const voicedSec = c.frames ? (c.voiced / c.frames) * ((c.end - c.w0) / 1000) : 99;
  if (voicedSec < 2 || blob.size <= 2000) { s.skipped++; return; } // 2s se kam awaaz = chup hissa
  s.pending++;
  const id = s.sid + ":" + c.idx;
  const o = { lang: s.o.lang, model: s.o.model, rate: s.o.rate, words: s.o.words };
  try {
    await saveChunk({ id, sid: s.sid, c, blob, o });
    const note = (n) => (s.note = n);
    let lines = await whisper({ ...o, noRoman: true }, blob, c, buildPrompt(s, c.idx), note);
    // zyada tar lines kamzor/loop: ek dafa temperature 0.3 aur bina pichle text ke — jo behtar ho wo rakho
    if (lines.length && good(lines) < 0.6) {
      const alt = await whisper({ ...o, noRoman: true, temperature: 0.3 }, blob, c, buildPrompt(s, c.idx, true), note).catch(() => null);
      if (alt && good(alt) > good(lines)) lines = alt;
    }
    if (o.lang === "ur-roman") lines = await toRoman(lines, note);
    lines = applyAlias(lines, s.o.alias);
    s.parts[c.idx] = [...(s.parts[c.idx] || []).filter((l) => l.h), ...lines];
    await dropChunk(id);
  } catch (e) {
    s.failed++;
    s.note = "ERROR: " + e.message;
    await saveChunk({ id, sid: s.sid, c, blob, o, failed: true, err: e.message });
  } finally {
    s.pending--;
    publish(s);
    maybeFinish(s);
  }
}

// Page se: nayi video load hui / video khatam hui
function onVideo(s, m) {
  if (s.stopping) return;
  if (m.ended) {
    if (!s.o.playlist) return stop(s);
    if (s.endedAt) return;
    s.endedAt = Date.now(); // playlist: module ka agla video lecture kholo (pehle se bane wale chhor kar)
    bg({ cmd: "next", sid: s.sid }).then((r) => { if (!r || !r.title) stop(s); });
    return;
  }
  if (!m.key || m.key === s.vid) return;
  const first = !s.vid;
  s.vid = m.key;
  s.endedAt = 0;
  if (first || !s.o.playlist) return;
  split(s, m);
}

// Naya lecture = naya session (apna transcript, Library mein alag). Capture wahi rehti hai — awaaz ka koi gap nahi.
async function split(s, m) {
  const r = await bg({ cmd: "split", sid: s.sid, title: m.title });
  // intezar ke dauran Stop dab gaya: naya session band karo, purane par naya recorder mat chalao (warna "ghost" recording)
  if (s.stopping) { if (r?.sid) bg({ cmd: "finished", sid: r.sid, status: "Band" }); return; }
  if (!r || !r.sid) { s.vno++; s.vidWall = Date.now(); return cut(s, m.title); } // purana tareeqa: section heading
  const s2 = { sid: r.sid, o: { ...s.o, sid: r.sid }, parts: [], idx: 0, pending: 0, skipped: 0, failed: 0, note: "",
    vid: m.key, endedAt: 0, samples: [], vno: 0, open: 0, cap: s.cap, stream: s.stream, ctx: s.ctx, an: s.an,
    meter: s.meter, guard: s.guard, started: Date.now(), vidWall: Date.now() };
  S.set(s2.sid, s2);
  s2.tick = setInterval(() => status(s2), 2000);
  s.cap.cur = s2;
  // purana session: recorder band, capture ko haath na lagao, baqi chunks Groq se aane do
  s.stopping = s.handedOff = true;
  clearTimeout(s.timer);
  const old = s.rec;
  recordChunk(s2);
  if (old && old.state === "recording") old.stop();
  maybeFinish(s);
  status(s);
}

// Live meter -> background -> chrome.storage.session (poora transcript har 2s dobara nahi likhna parta)
function status(s) {
  const m = { el: elapsed(s), pending: s.pending, skipped: s.skipped, failed: s.failed, note: s.note, stopping: !!s.stopping };
  const r = s.o.rate, p = s.prog;
  if (!s.stopping && p && p.dur && Date.now() - p.at < 15000) {
    Object.assign(m, { cur: p.cur, dur: p.dur, paused: !!p.paused });
    if (!p.paused) m.eta = Math.max(1, Math.ceil((p.dur - p.cur) / r / 60));
  }
  // 20 min se video nahi chali (namaz, chai, bhool gaye): band karo — Resume se wahin se aage jud jayega
  if (!s.stopping && !s.endedAt && Date.now() - (s.lastMove || s.started) > 20 * 60e3)
    return stop(s, "20 min se video ruki thi, recording band ki");
  if (!s.stopping && s.endedAt) {
    m.waiting = 120 - Math.round((Date.now() - s.endedAt) / 1000);
    if (m.waiting <= 0) return stop(s);
  }
  bg({ cmd: "meter", sid: s.sid, data: m });
}

function stop(s, why) {
  if (s.stopping) return;
  s.stopping = true;
  if (why) s.why = why; // khud ruki (tab band, video ruki) — "Done" nahi, wajah dikhao
  clearTimeout(s.timer);
  clearInterval(s.meter);
  clearInterval(s.guard);
  if (s.rec && s.rec.state === "recording") s.rec.stop();
  maybeFinish(s); // aakhri chunk ka onstop aane tak intezar karega
  status(s);
}

function maybeFinish(s) {
  if (!s.stopping || s.done || s.open > 0) return;
  if (!s.closed && !s.handedOff) {
    s.closed = true;
    s.stream && s.stream.getTracks().forEach((t) => t.stop());
    s.ctx && s.ctx.close().catch(() => {});
  }
  if (s.pending) return;
  s.done = true;
  clearInterval(s.tick);
  const n = publish(s);
  S.delete(s.sid);
  const extra = s.failed ? ` — ${s.failed} hisse fail (Dobara dabao)` : s.note && !/ERROR/.test(s.note) ? ` — ${s.note}` : "";
  bg({ cmd: "finished", sid: s.sid, failed: s.failed, ended: !!s.endedAt, dur: (s.prog && s.prog.dur) || 0, status: (s.why ? `${s.why} — ${n} lines bani (Resume se aage jodo)` : `Done ✓ ${n} lines`) + extra });
}

// parts (chunk order mein) -> lines. Parallel jawab ulte order mein aa sakte hain, is liye index se jodo.
function publish(s) {
  let lines = [];
  let last = "";
  for (const part of s.parts) for (const l of part || []) {
    if (l.t && l.t === last) continue; // chunk boundary par repeat
    if (l.t) last = l.t;
    lines.push(l);
  }
  if (s.prev) lines = mergeResume(s.prev, lines);
  patch(s.sid, { lines });
  return lines.filter((l) => l.t).length;
}

// Resume: purani + nayi lines video ke time se ek line mein. Jo hissa pehle se bana hai (student ne thora
// peeche se chalaya) us ki nayi lines chhor do — dobara nahi aayengi. Headings (h) apni agli line ke saath chalti hain.
function mergeResume(prev, fresh) {
  // naya line purani line ke andar shuru ho (1s pehle tak) = wahi baat dobara; purani line khatam hone ke baad = naya, rakho
  const spans = prev.filter((l) => l.t && l.s != null).map((l) => [l.s - 1, Math.max(l.e || l.s, l.s + 1)]);
  const covered = (l) => spans.some(([a, b]) => l.s >= a && l.s < b);
  const keep = fresh.filter((l) => !l.t || l.s == null || !covered(l));
  const all = [...prev, ...keep];
  const key = (i) => { for (let j = i; j < all.length; j++) if (all[j].s != null) return all[j].s; return Infinity; };
  return all.map((l, i) => ({ l, k: key(i), i })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.l);
}

// ---------- Whisper ----------
// Whisper prompt ke aakhri ~224 tokens hi parhta hai, aur prompt ka andaz copy karta hai.
// Isliye: chhota glossary jumla (English terms Latin mein) + pichle chunk ka thora sa text.
// Whisper prompt ko "is audio se pehle bola gaya text" samajhta hai aur uska andaz copy karta hai:
// script, English lafz English harfon mein, punctuation. Is liye hidayat nahi, ek namoona jumla.
// Groq sirf aakhri 224 tokens dekhta hai — budget khud rakho taake lafzon ki list na kate.
const wTok = (t) => { const nl = (t.match(/[\u0600-\u06FF\u0900-\u097F]/g) || []).length; return Math.ceil(nl * 1.5 + (t.length - nl) / 4); };
const STYLE = {
  ur: (t) => `آج کی class میں ہم ${t} پر بات کریں گے۔ پہلے basic concept سمجھیں گے، پھر ایک example دیکھیں گے۔`,
  hi: (t) => `आज की class में हम ${t} पर बात करेंगे। पहले basic concept समझेंगे, फिर एक example देखेंगे।`,
  en: (t) => `Today's class covers ${t}. First the basic concept, then an example.`,
};
// sirf foran pichle hisse ka aakhri hissa, aur sirf jab wo saaf ho (ghalat text aage na phaile)
function prevText(s, idx) {
  const p = (s.parts[idx - 1] || []).filter((l) => l.t);
  if (!p.length || p.some((l) => l.loop) || p.slice(-2).some((l) => l.low)) return "";
  return p.slice(-2).map((l) => l.u || l.t).join(" ").slice(-120); // Roman mode mein asli Urdu (u)
}
function buildPrompt(s, idx, noTail = false) {
  const lang = s.o.lang === "ur-roman" ? "ur" : STYLE[s.o.lang] ? s.o.lang : "en";
  const sep = lang === "ur" ? "، " : ", ";
  const terms = [];
  for (const w of (s.o.words || "").split(/\s*,\s*/).filter(Boolean)) {
    if (wTok(STYLE[lang]([...terms, w].join(sep))) > 140) break;
    terms.push(w);
  }
  const head = STYLE[lang](terms.length ? terms.join(sep) : lang === "ur" ? "is topic" : "this topic");
  let tail = noTail ? "" : prevText(s, idx);
  while (tail && wTok(head) + wTok(tail) + 1 > 200) tail = tail.replace(/^\S+\s*/, "");
  return tail ? `${head} ${tail}` : head;
}

// Whisper silence/khaali awaaz par ye cheezein "ugalta" hai
const JUNK = /(شکریہ|سبسکرائب|subscribe|thanks? (you )?for watching|موسیقی|^music$|amara\.org|subtitles? by|ترجمہ|like (and|&) share|بیل آئیکن)/i;
// chunk ke 200ms tukron mein se kitne mein asal awaaz thi (a..b sec)
const voicedFrac = (vad, a, b) => {
  const i = Math.max(0, Math.floor(a / 0.2)), j = Math.min(vad.length, Math.ceil(b / 0.2));
  if (j <= i) return 0;
  let n = 0; for (let k = i; k < j; k++) n += vad[k];
  return n / (j - i);
};
const collapse = (t) => t.replace(/(\S+(?:\s+\S+){0,5}?)(?:\s+\1){2,}/gu, "$1"); // "X Y X Y X Y" -> "X Y"
function clean(g, c, terms) {
  let t = (g.text || "").trim();
  if (!t || /^[\s.…،۔!?]+$/.test(t)) return null;
  const vad = (c && c.vad) || [], vf = vad.length ? voicedFrac(vad, g.start, g.end) : 1; // purane chunks: vad nahi
  if (vad.length && g.start > vad.length * 0.2 + 1) return null; // audio khatam hone ke baad ka "text"
  if (vad.length && vf < 0.12) return null; // khamoshi par likha gaya = Whisper ka khayali text
  if (g.no_speech_prob > 0.6 && g.avg_logprob < -1) return null; // Whisper ka apna silence rule (dono shartein)
  if (g.compression_ratio > 2.4) t = collapse(t); // repeat loop
  // "shukriya", "subscribe" waghera ab kabhi nahi hatate — teacher asal mein bolta hai. Sirf poori khamoshi wala text hatta hai.
  return t;
}

// Ek chunk -> lines. Internet/limit par khud intezar karta hai; 4xx par Error phenkta hai (chunk IndexedDB mein rehta hai).
async function whisper(o, blob, c, prompt, note) {
  const sec = Math.min(c.frames ? c.frames * 0.2 : (c.end - c.w0) / 1000, (c.end - c.w0) / 1000, 600); // asli audio (neend nahi)
  for (let attempt = 0; attempt < 60; attempt++) {
    const k = await acquire(sec);
    const fd = new FormData();
    fd.append("file", blob, "chunk.webm");
    fd.append("model", o.model);
    fd.append("response_format", "verbose_json");
    if (o.lang !== "auto") fd.append("language", o.lang === "ur-roman" ? "ur" : o.lang);
    if (prompt) fd.append("prompt", prompt);
    fd.append("temperature", String(o.temperature ?? 0));
    let r;
    try {
      r = await fetch(`${GROQ}/audio/transcriptions`, {
        method: "POST", headers: { Authorization: `Bearer ${k.key}` }, body: fd, signal: AbortSignal.timeout(120000),
      });
    } catch (e) {
      release();
      note("Internet nahi — intezar…");
      if (!navigator.onLine) await new Promise((ok) => addEventListener("online", ok, { once: true }));
      else await sleep(10000);
      attempt--; // internet ki kharabi ko koshish mein mat gino
      continue;
    }
    release();
    if (r.status === 429 || r.status >= 500) {
      const body = r.status === 429 ? await r.text().catch(() => "") : "";
      const ra = parseFloat(r.headers.get("retry-after")) || 30;
      k.until = Date.now() + Math.min(ra + 3, 900) * 1000; // ye key ruki, baqi keys chalti rahengi
      // roz ki hadd (ASD/RPD) — ghanton intezar mat karo: audio IndexedDB mein hai, kal "Dobara"
      if (/per day|\(ASD\)|\(RPD\)|ASD|RPD/i.test(body) || ra > 600) {
        k.until = Date.now() + Math.max(ra, 3600) * 1000;
        if ([...L.keys.values()].every((x) => x.until > Date.now() + 600e3)) throw new Error(DAY);
      }
      note(L.keys.size > 1 ? `key ${k.n} limit par (${Math.round(ra)}s)` : `Groq limit, ${Math.round(ra)}s ruk raha`);
      continue;
    }
    if (r.status === 401) {
      k.until = Infinity;
      note(`key ${k.n} ghalat (401)`);
      continue;
    }
    if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 120)}`);
    note("");
    const data = await r.json();
    const at = (x) => {
      const w = c.w0 + x * 1000, v = mapTime(c.samples || [], w, o.rate);
      return v != null ? v : ((w - c.vw) / 1000) * o.rate; // progress na mila ho to purana andaza
    };
    const out = [];
    for (const g of data.segments || []) {
      const t = clean(g, c, (o.words || "").split(/\s*,\s*/).filter(Boolean));
      if (!t || (out.length && out[out.length - 1].t === t)) continue;
      out.push({ s: at(g.start), e: at(g.end), t, c: c.idx, ...(g.avg_logprob < -1 ? { low: 1 } : {}), ...(g.compression_ratio > 2.4 ? { loop: 1 } : {}) });
    }
    return o.lang === "ur-roman" && !o.noRoman ? toRoman(out, note) : out;
  }
  throw new Error("Groq bar bar fail");
}

// Roman Urdu: Whisper Urdu script deta hai -> Groq LLM se har line Roman Urdu mein.
// Whisper ka limiter (acquire) istemal NAHI karta — LLM ki apni hadd hai (8K tokens/min), audio slot na roke.
// Har request mein max_completion_tokens (Groq isi ko minute ki hadd mein ginta hai); 413/adhoora jawab = aadha aadha.
// Jo line Roman na ban saki wo Urdu hi rehti hai aur {rf: 1} — popup "Roman nahi baneen" dikhata hai.
const llmKey = () => { const now = Date.now(); return [...L.keys.values()].filter((k) => k.until !== Infinity && (k.llmUntil || 0) <= now)[0]; };
async function toRoman(out, note, depth = 0) {
  if (!out.length) return out;
  const fail = () => out.map((l) => ({ ...l, rf: 1 }));
  const half = async () => {
    const h = out.length >> 1;
    return [...await toRoman(out.slice(0, h), note, depth + 1), ...await toRoman(out.slice(h), note, depth + 1)];
  };
  const src = out.map((l, i) => `${i + 1}| ${l.t}`).join("\n");
  const maxTok = Math.min(6000, Math.ceil(estTok(src) * 1.6) + 400); // Roman thora lamba + reasoning
  if (maxTok + estTok(src) > 7000 && out.length > 1) return half(); // ek request minute ki hadd se bari na ho
  for (let attempt = 0; attempt < 4; attempt++) {
    const k = llmKey();
    if (!k) { await sleep(5000); continue; }
    let r;
    try {
      r = await fetch(`${GROQ}/chat/completions`, {
        method: "POST", headers: { Authorization: `Bearer ${k.key}`, "Content-Type": "application/json" },
        signal: AbortSignal.timeout(90000),
        body: JSON.stringify({ model: LLM, temperature: 0, reasoning_effort: "low", max_completion_tokens: maxTok, messages: [
          { role: "system", content: "Urdu script lines ko Roman Urdu (English letters) mein likho — jaise Pakistani log WhatsApp par likhte hain (e.g. 'aaj hum seekhenge ke video kaise banate hain'). Tarjuma NAHI, sirf script badlo. English words (thumbnail, channel, SEO) apni asli English spelling mein. Har line ka number wahi rakho, format: '1| text'. Line count bilkul utni hi. Aur kuch na likho." },
          { role: "user", content: src } ] }),
      });
    } catch (e) { await sleep(5000); continue; }
    if (r.status === 413 && out.length > 1 && depth < 4) return half();
    if (r.status === 429 || r.status >= 500) {
      const w = Math.min((parseFloat(r.headers.get("retry-after")) || 20) + 2, 60);
      k.llmUntil = Date.now() + w * 1000; // sirf LLM ke liye ruki, Whisper chalta rahe
      note(`Roman: Groq limit, ${Math.round(w)}s`);
      continue;
    }
    if (r.status === 401) { k.llmUntil = Infinity; continue; }
    if (!r.ok) break;
    const ch = (await r.json()).choices?.[0] || {};
    if (ch.finish_reason === "length" && out.length > 1 && depth < 4) return half();
    const map = {};
    for (const m of (ch.message?.content || "").matchAll(/^\s*(\d+)\s*[|:.)-]\s*(.+)$/gm)) map[+m[1]] = m[2].trim();
    note("");
    return out.map((l, i) => (map[i + 1] ? { ...l, t: map[i + 1], u: l.t } : { ...l, rf: 1 }));
  }
  note("");
  return fail(); // Roman na ban saka — Urdu script hi sahi, nishaan ke saath
}

// Fail hue (ya browser crash mein reh gaye) chunks dobara bhejo
const retryingSids = new Set();
async function retry(m) {
  if (retryingSids.has(m.sid)) return; // do dafa "Dobara" = ek hi baar bhejo
  retryingSids.add(m.sid);
  try { await retryRun(m); } finally { retryingSids.delete(m.sid); }
}
async function retryRun(m) {
  retrying++;
  setKeys(m.keys, m.parallel);
  const list = await listChunks(m.sid);
  let ok = 0, bad = 0;
  for (const x of list.sort((a, b) => a.c.idx - b.c.idx)) {
    try {
      const o = { ...x.o, ...(m.o || {}) }; // abhi ki settings (model/zabaan/lafz) — shayad wahi masla thi
      const lines = await whisper(o, x.blob, x.c, buildPrompt({ o, parts: [] }, 0),
        (n) => n && patch(m.sid, { status: "Dobara: " + n }));
      await bg({ cmd: "addLines", sid: m.sid, idx: x.c.idx, lines });
      await dropChunk(x.id);
      ok++;
    } catch (e) {
      bad++;
    }
  }
  retrying--;
  bg({ cmd: "retried", sid: m.sid, failed: bad, status: list.length ? `Dobara: ${ok} theek, ${bad} fail` : "Koi fail hissa nahi mila" });
}

// Recording ke dauran Settings badli: usi waqt lagao (speed/awaaz foran, model/zabaan/lafz/chunk agle hisse se)
function liveSettings(o) {
  if (o.keys && o.keys.length) setKeys(o.keys, o.parallel); // khaali keys kabhi chalti recording ki keys na mitayen
  for (const s of S.values()) {
    if (s.stopping) continue;
    for (const k of ["rate", "lang", "model", "words", "chunkSec", "playlist", "mute"]) if (o[k] != null) s.o[k] = o[k];
    const cap = s.cap;
    if (o.mute != null && cap.mute !== o.mute && s.src) { // sunne wali awaaz on/off
      cap.mute = o.mute;
      try { o.mute ? s.src.disconnect(s.ctx.destination) : s.src.connect(s.ctx.destination); } catch (e) {}
    }
  }
}
