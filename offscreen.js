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
  else if (msg.cmd === "stop") s && stop(s);
  else if (msg.cmd === "video") s && onVideo(s, msg);
  else if (msg.cmd === "progress") s && addSample(s, msg);
  else if (msg.cmd === "retry") retry(msg);
  else if (msg.cmd === "settings") liveSettings(msg.o);
  else if (msg.cmd === "ping") return reply({ sids: [...S.keys()], busy: retrying });
  reply({ ok: true });
});

async function start(m) {
  setKeys(m.keys, m.parallel);
  const s = { sid: m.sid, o: m, parts: [], idx: 0, pending: 0, skipped: 0, failed: 0, note: "", vid: null, endedAt: 0,
    samples: [], vno: 0, open: 0 };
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
    s.an.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / buf.length);
    const cap = s.cap;
    if (rms > 1e-5) cap.floor = rms < cap.floor ? rms : cap.floor + (rms - cap.floor) * 0.002; // dheere uthne wala noise floor
    const loud = rms > Math.min(0.02, Math.max(0.003, cap.floor * 3)); // adaptive hadd (halki awaaz par bhi)
    const c = cap.cur.ch;
    if (c) { c.frames++; if (loud) c.voiced++; }
    cap.quietSince = loud ? 0 : cap.quietSince || Date.now();
  }, 200);
  s.stream.getAudioTracks()[0].addEventListener("ended", () => stop(s.cap.cur)); // tab band ho gayi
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
    rec = new MediaRecorder(s.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 48000 });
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
  clearTimeout(s.timer);
  const old = s.rec;
  recordChunk(s, header);
  if (old && old.state === "recording") old.stop();
}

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
    const lines = await whisper(o, blob, c, buildPrompt(s, c.idx), (n) => (s.note = n));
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
  if (!r || !r.sid || s.stopping) { s.vno++; s.vidWall = Date.now(); return cut(s, m.title); } // purana tareeqa: section heading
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
  if (!s.stopping && s.endedAt) {
    m.waiting = 120 - Math.round((Date.now() - s.endedAt) / 1000);
    if (m.waiting <= 0) return stop(s);
  }
  bg({ cmd: "meter", sid: s.sid, data: m });
}

function stop(s) {
  if (s.stopping) return;
  s.stopping = true;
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
  bg({ cmd: "finished", sid: s.sid, failed: s.failed, status: `Done ✓ ${n} lines` + extra });
}

// parts (chunk order mein) -> lines. Parallel jawab ulte order mein aa sakte hain, is liye index se jodo.
function publish(s) {
  const lines = [];
  let last = "";
  for (const part of s.parts) for (const l of part || []) {
    if (l.t && l.t === last) continue; // chunk boundary par repeat
    if (l.t) last = l.t;
    lines.push(l);
  }
  patch(s.sid, { lines });
  return lines.filter((l) => l.t).length;
}

// ---------- Whisper ----------
// Whisper prompt ke aakhri ~224 tokens hi parhta hai, aur prompt ka andaz copy karta hai.
// Isliye: chhota glossary jumla (English terms Latin mein) + pichle chunk ka thora sa text.
function prevText(s, idx) {
  for (let j = idx - 1; j >= 0; j--) {
    const p = (s.parts[j] || []).filter((l) => l.t);
    if (!p.length) continue;
    if (p.filter((l) => l.low).length > p.length / 2) return ""; // ghalat text aage na phaile
    return p.slice(-3).map((l) => l.t).join(" ").slice(-90);
  }
  return "";
}
function buildPrompt(s, idx) {
  const terms = (s.o.words || "").split(/\s*,\s*/).filter(Boolean).slice(0, 12).join(", ");
  const style = !terms ? "" : /^(ur|hi)$/.test(s.o.lang)
    ? `اس لیکچر میں ${terms} جیسے English words استعمال ہوتے ہیں۔`
    : `Terms used in this lecture: ${terms}.`;
  return [style, prevText(s, idx)].filter(Boolean).join(" ");
}

// Whisper silence/khaali awaaz par ye cheezein "ugalta" hai
const JUNK = /(شکریہ|سبسکرائب|subscribe|thanks? (you )?for watching|موسیقی|^music$|amara\.org|subtitles? by|ترجمہ)/i;
const collapse = (t) => t.replace(/(\S+(?:\s+\S+){0,5}?)(?:\s+\1){2,}/gu, "$1"); // "X Y X Y X Y" -> "X Y"
function clean(g) {
  let t = (g.text || "").trim();
  if (!t || /^[\s.…،۔!?]+$/.test(t)) return null;
  if (g.no_speech_prob > 0.6 && g.avg_logprob < -1) return null; // Whisper ka apna silence rule (dono shartein)
  if (g.compression_ratio > 2.4) t = collapse(t); // repeat loop
  if (t.length < 50 && JUNK.test(t) && (g.no_speech_prob > 0.3 || g.avg_logprob < -0.7)) return null;
  return t;
}

// Ek chunk -> lines. Internet/limit par khud intezar karta hai; 4xx par Error phenkta hai (chunk IndexedDB mein rehta hai).
async function whisper(o, blob, c, prompt, note) {
  const sec = (c.end - c.w0) / 1000;
  for (let attempt = 0; attempt < 60; attempt++) {
    const k = await acquire(sec);
    const fd = new FormData();
    fd.append("file", blob, "chunk.webm");
    fd.append("model", o.model);
    fd.append("response_format", "verbose_json");
    if (o.lang !== "auto") fd.append("language", o.lang);
    if (prompt) fd.append("prompt", prompt);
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
      const w = Math.min((parseFloat(r.headers.get("retry-after")) || 30) + 3, 900);
      k.until = Date.now() + w * 1000; // ye key ruki, baqi keys chalti rahengi
      note(L.keys.size > 1 ? `key ${k.n} limit par (${Math.round(w)}s)` : `Groq limit, ${Math.round(w)}s ruk raha`);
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
      const t = clean(g);
      if (!t || (out.length && out[out.length - 1].t === t)) continue;
      out.push({ s: at(g.start), e: at(g.end), t, c: c.idx, ...(g.avg_logprob < -1 ? { low: 1 } : {}) });
    }
    return out;
  }
  throw new Error("Groq bar bar fail");
}

// Fail hue (ya browser crash mein reh gaye) chunks dobara bhejo
async function retry(m) {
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
