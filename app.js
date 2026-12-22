/* 听读 — 边看边听。纯静态 PWA，无依赖。
 * 书库格式: <base>/index.json = [{id,title,author,chapters,audio}]
 *           <base>/<id>/book.json = {title,author,chapters:[{title,paras:[[句,句],..],audio?,times?:[每句起始毫秒]}]}
 * 章节有 audio → 用 <audio> 播放并按 times 高亮；否则用浏览器朗读(speechSynthesis)。
 */
(() => {
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { toast('存储空间不足'); } },
};
const SPEEDS = [0.8, 1, 1.25, 1.5, 1.75, 2, 2.5];
const SLEEPS = [['关闭', 0], ['15 分钟', 15], ['30 分钟', 30], ['60 分钟', 60], ['本章结束', -1]];

const S = {
  libs: [], books: [], book: null, bookMeta: null, ch: 0, si: 0,
  flat: [],            // 当前章扁平句子 [{el,text}]
  times: null,         // 当前章每句起始毫秒（有音频时）
  mode: 'tts',         // 'audio' | 'tts'
  playing: false, speed: LS.get('td.speed', 1),
  set: Object.assign({ theme: 'paper', fs: 19, lh: 1.95, follow: 1, voice: '' }, LS.get('td.set', {})),
  sleepAt: 0, sleepEnd: false, ttsToken: 0, ttsStart: 0,
};
const audio = $('#audio');
const ICON = { play: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>', pause: '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>' };
function setPlayIcon(on) { $('#btnPlay').innerHTML = on ? ICON.pause : ICON.play; }
function setProg(p) { const s = $('#seek'); s.value = p; s.style.setProperty('--p', (p / 10) + '%'); }

/* ---------------- 工具 ---------------- */
function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
const fmt = s => { s = Math.max(0, Math.round(s || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
function hue(str) { let h = 0; for (const c of str) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
function coverStyle(title) { const h = hue(title); return `background:linear-gradient(155deg,hsl(${h} 45% 38%),hsl(${(h + 40) % 360} 50% 26%))`; }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const joinUrl = (base, p) => base.replace(/\/?$/, '/') + p;
function esc(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ---------------- 书库 ---------------- */
function initLibs() {
  const u = new URL(location.href);
  const add = u.searchParams.get('lib'), key = u.searchParams.get('key');
  let libs = LS.get('td.libs', []);
  if (add) { if (!libs.includes(add)) libs.push(add); LS.set('td.libs', libs); toast('已连接私人书库'); }
  if (key) { LS.set('td.key', key); toast('已保存书库钥匙'); }
  if (add || key) { u.searchParams.delete('lib'); u.searchParams.delete('key'); history.replaceState(null, '', u.pathname + u.search + u.hash); }
  S.libs = ['./library/', ...libs];
}
// 稳定入口：私人书库的公网地址（隧道）会变，页面同目录的 pointer.json 始终指向最新地址；钥匙只存在本机，不进仓库
async function resolvePointer() {
  const key = LS.get('td.key', '');
  if (!key) return;
  // 两个来源取较新的：GitHub 接口即时更新但有次数限制；Pages 上的副本要晚几分钟
  const grab = async (u, opt) => {
    const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 6000);
    try { const r = await fetch(u, { cache: 'no-store', signal: ctl.signal, ...opt }); if (!r.ok) return null; const p = await r.json(); return p && p.base ? p : null; }
    catch (e) { return null; } finally { clearTimeout(tm); }
  };
  const ps = (await Promise.all([
    grab('pointer.json?t=' + Date.now()),
    grab('https://api.github.com/repos/davis317/tingdu/contents/pointer.json', { headers: { Accept: 'application/vnd.github.raw' } }),
  ])).filter(Boolean).sort((a, b) => (a.updated < b.updated ? 1 : -1));
  if (!ps.length) return; // 取不到就沿用已有地址
  S.priv = ps[0].base.replace(/\/$/, '') + '/' + key + '/';
  S.libs = ['./library/', S.priv, ...LS.get('td.libs', []).filter(x => x !== S.priv)];
}
async function loadBooks() {
  await resolvePointer();
  const out = [];
  const load = async base => {
    try {
      const r = await fetch(joinUrl(base, 'index.json'), { cache: 'no-cache' });
      if (!r.ok) return false;
      const priv = base === S.priv;
      for (const b of await r.json()) out.push({ ...b, base, priv, key: (priv ? 'priv' : base) + '|' + b.id });
      return true;
    } catch (e) { return false; /* 书库不可达就跳过 */ }
  };
  for (const base of S.libs) {
    if (await load(base) || base !== S.priv) continue;
    for (let i = 0; i < 3; i++) { toast('正在连接书库…'); await sleep(3000); await resolvePointer(); if (await load(S.priv)) break; }
  }
  for (const b of LS.get('td.local', [])) out.push({ id: b.id, title: b.title, author: '本地导入', chapters: b.chapters.length, audio: false, local: true, key: 'local|' + b.id });
  S.books = out;
  renderShelf();
}
function progOf(key) {
  const all = LS.get('td.prog', {});
  if (all[key] || !key.startsWith('priv|')) return all[key];
  // 旧版进度按书库地址存，地址一换就找不到；这里按书号找回最近的一条
  const tail = '/|' + key.slice(5); let best;
  for (const k in all) if (k.endsWith(tail) && !k.startsWith('./') && (!best || all[k].t > best.t)) best = all[k];
  return best;
}
function saveProg() {
  if (!S.bookMeta) return;
  const p = LS.get('td.prog', {});
  p[S.bookMeta.key] = { ch: S.ch, si: S.si, t: Date.now() };
  LS.set('td.prog', p);
}
function renderShelf() {
  const box = $('#books'); box.innerHTML = '';
  const q = ($('#q').value || '').trim().toLowerCase();
  // 分类标签
  const genres = [...new Set(S.books.map(b => b.genre).filter(Boolean))];
  const chips = $('#chips'); chips.hidden = genres.length < 2; chips.innerHTML = '';
  ['全部', ...genres].forEach(g => { const b = document.createElement('button'); b.textContent = g; if ((S.genre || '全部') === g) b.className = 'on'; b.onclick = () => { S.genre = g === '全部' ? '' : g; renderShelf(); }; chips.appendChild(b); });
  const list = S.books.filter(b => (!S.genre || b.genre === S.genre) && (!q || (b.title + (b.author || '')).toLowerCase().includes(q)));
  list.forEach(b => {
    const p = progOf(b.key); const pct = p ? Math.min(100, Math.round((p.ch + 1) / b.chapters * 100)) : 0;
    const d = document.createElement('div'); d.className = 'bk';
    d.innerHTML = `<div class="cv" style="${coverStyle(b.title)}">${b.audio ? '<span class="badge">🎧 有声</span>' : ''}
      <div class="t"${b.audio ? ' style="margin-top:20px"' : ''}>${esc(b.title)}</div><div class="a">${esc(b.author || '')}</div></div>
      <div class="name">${esc(b.title)}</div>
      <div class="pg">${p ? `读到 第${p.ch + 1}/${b.chapters}章` : `${b.chapters} 章${b.hours ? ' · ' + b.hours + ' 小时' : ''}`}</div>
      ${p ? `<div class="bar"><i style="width:${pct}%"></i></div>` : ''}`;
    d.onclick = () => openBook(b);
    if (b.local) { let tm; d.oncontextmenu = e => { e.preventDefault(); delLocal(b); }; d.ontouchstart = () => (tm = setTimeout(() => delLocal(b), 700)); d.ontouchend = () => clearTimeout(tm); }
    box.appendChild(d);
  });
  $('#shelfHint').innerHTML = S.books.length ? (list.length ? '' : '没有匹配的书') : '书架是空的。<br>点右上角「导入 TXT」，或点页脚「连接私人书库」粘贴书库地址。';
  // 继续阅读
  const last = S.books.filter(b => progOf(b.key)).sort((a, b) => progOf(b.key).t - progOf(a.key).t)[0];
  const c = $('#continue');
  if (last) {
    const p = progOf(last.key);
    c.hidden = false;
    c.innerHTML = `<div class="cont"><div class="cv" style="${coverStyle(last.title)};aspect-ratio:auto"><div class="t" style="font-size:11px;-webkit-line-clamp:3">${esc(last.title)}</div></div>
      <div class="meta"><b>${esc(last.title)}</b><span>上次读到 第${p.ch + 1}章 · 继续听</span></div><button class="go">继续</button></div>`;
    c.firstElementChild.onclick = () => openBook(last, true);
  } else c.hidden = true;
}
function delLocal(b) {
  if (!confirm(`删除本地导入的《${b.title}》？`)) return;
  LS.set('td.local', LS.get('td.local', []).filter(x => x.id !== b.id)); loadBooks();
}

/* ---------------- 打开书 ---------------- */
// 隧道单次传十几秒就会被掐断，大书有十几 MB → 分块并行下载，哪块断了只补哪块
async function fetchBook(meta) {
  const gzOk = typeof DecompressionStream !== 'undefined', url = joinUrl(meta.base, meta.id + '/book.json' + (gzOk ? '.gz' : '')), CH = 393216;
  let got = 0, total = 0, shown = Date.now();
  const part = async i => {
    for (let k = 0; ; k++) {
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 20000);
      try {
        const r = await fetch(url, { headers: { Range: `bytes=${i * CH}-${(i + 1) * CH - 1}` }, signal: ctl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const buf = await r.arrayBuffer(), cr = /\/(\d+)$/.exec(r.headers.get('Content-Range') || '');
        total = cr ? +cr[1] : buf.byteLength; got += buf.byteLength;
        if (total > CH && Date.now() - shown > 1000) { shown = Date.now(); toast(`正在打开《${meta.title}》… ${Math.round(got / total * 100)}%`, 8000); }
        return buf;
      } catch (e) { if (k >= (i ? 4 : 1)) throw e; await sleep(800 * (k + 1)); } finally { clearTimeout(tm); }
    }
  };
  const parts = [await part(0)], n = Math.ceil(total / CH); let next = 1;
  await Promise.all([0, 1, 2, 3].map(async () => { while (next < n) { const i = next++; parts[i] = await part(i); } }));
  const blob = new Blob(parts);
  return JSON.parse(await (gzOk ? new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text() : blob.text()));
}
async function openBook(meta, resume) {
  let book;
  if (S.opening) return; S.opening = true; toast('正在打开《' + meta.title + '》…', 6000);
  try {
    if (meta.local) book = LS.get('td.local', []).find(x => x.id === meta.id);
    else for (let i = 0; ; i++) {
      try { book = await fetchBook(meta); break; }
      catch (e) {
        if (!meta.priv || i >= 2) throw e;
        toast('正在重新连接书库…', 6000); if (i) await sleep(3000);
        await resolvePointer(); if (S.priv) meta.base = S.priv;
      }
    }
  } catch { S.opening = false; return toast('打开失败：书库连不上，稍后重试'); }
  S.opening = false;
  for (const v of AC.values()) v.url && URL.revokeObjectURL(v.url); AC.clear(); // 缓存按章号存，换书必须清空
  S.book = book; S.bookMeta = meta;
  const p = progOf(meta.key);
  $('#shelf').hidden = true; $('#reader').hidden = false;
  $('#rBook').textContent = book.title;
  history.pushState({ r: 1 }, '');
  loadChapter(p ? p.ch : 0, p ? p.si : 0, false);
}
function closeBook() {
  pause(); saveProg(); S.book = null; S.bookMeta = null;
  $('#reader').hidden = true; $('#shelf').hidden = false; renderShelf();
}

/* ---------------- 章节渲染 ---------------- */
function loadChapter(ci, si = 0, autoplay = false) {
  const book = S.book; if (!book) return;
  ci = Math.max(0, Math.min(book.chapters.length - 1, ci));
  pause(true);
  S.ch = ci; S.si = si; S.resumeAt = null; S.dur = 0; failSince = 0; audioRetry = 0;
  if (audio._rs) { audio.removeEventListener('loadedmetadata', audio._rs); audio._rs = null; } // 上一章没完成的续播不能带到新章
  const ch = book.chapters[ci];
  $('#rChap').textContent = ch.title || `第 ${ci + 1} 章`;
  const box = $('#text'); box.innerHTML = '';
  const h = document.createElement('h2'); h.textContent = ch.title || `第 ${ci + 1} 章`; box.appendChild(h);
  S.flat = []; let idx = 0;
  ch.paras.forEach(pa => {
    const p = document.createElement('p');
    pa.forEach(t => {
      const sp = document.createElement('span'); sp.className = 's'; sp.textContent = t; const i = idx++;
      sp.onclick = () => { seekSentence(i); play(); };
      p.appendChild(sp); S.flat.push({ el: sp, text: t });
    });
    box.appendChild(p);
  });
  box.scrollTop = 0;
  S.times = ch.audio && ch.times ? ch.times : null;
  S.mode = S.times ? 'audio' : 'tts';
  if (S.mode === 'audio') {
    const hit = AC.get(ci);
    audio.src = hit && hit.blob ? (hit.url ||= URL.createObjectURL(hit.blob)) : audioUrl(ci);
    audio.playbackRate = S.speed; audio.preservesPitch = true;
    audio.load();
    cacheAudio(ci);
  } else { audio.removeAttribute('src'); audio.load(); }
  $('#modeTag').textContent = S.mode === 'audio' ? '🎧 高质量有声版' : '🔈 手机自带朗读（本书暂无预生成音频）';
  setProg(0); $('#tCur').textContent = '0:00';
  $('#tTot').textContent = S.mode === 'audio' ? '--:--' : `${S.flat.length}句`;
  highlight(si, true);
  if (S.mode === 'audio' && si > 0) audio.addEventListener('loadedmetadata', function f() { audio.removeEventListener('loadedmetadata', f); audio.currentTime = S.times[si] / 1000; }, { once: true });
  renderChapNav(); setMedia(); saveProg();
  if (autoplay) play();
}
function renderChapNav() {
  const n = $('#chapNav'), last = S.ch >= S.book.chapters.length - 1;
  n.innerHTML = `${S.ch > 0 ? '<button id="cnPrev">上一章</button>' : ''}${!last ? '<button id="cnNext">下一章</button>' : ''}`;
  const a = $('#cnPrev'), b = $('#cnNext');
  if (a) a.onclick = () => loadChapter(S.ch - 1, 0, S.playing);
  if (b) b.onclick = () => loadChapter(S.ch + 1, 0, S.playing);
}
function highlight(i, noScroll) {
  i = Math.max(0, Math.min(S.flat.length - 1, i));
  if (S.flat[S.si]) S.flat[S.si].el.classList.remove('on');
  S.si = i;
  const cur = S.flat[i]; if (!cur) return;
  cur.el.classList.add('on');
  if (S.set.follow && !noScroll) {
    const box = $('#text'), r = cur.el.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (r.top < b.top + 60 || r.bottom > b.bottom - 90) box.scrollTop += r.top - b.top - b.height * 0.33;
  } else if (noScroll && i > 0) {
    const box = $('#text'), r = cur.el.getBoundingClientRect(), b = box.getBoundingClientRect();
    box.style.scrollBehavior = 'auto'; box.scrollTop += r.top - b.top - b.height * 0.33; box.style.scrollBehavior = '';
  }
}

/* ---------------- 播放 ---------------- */
function sentenceAt(ms) {
  const t = S.times; let lo = 0, hi = t.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (t[m] <= ms) lo = m; else hi = m - 1; }
  return lo;
}
// 所有跳转都走这里：重连途中先记下目标位置，连上后再跳过去，否则会被续播位置覆盖
function seekAudio(t) {
  if (audio._rs || S.resumeAt != null) { S.resumeAt = t; highlight(sentenceAt(t * 1000)); } else audio.currentTime = t;
}
function seekSentence(i) {
  i = Math.max(0, Math.min(S.flat.length - 1, i));
  if (S.mode === 'audio') { seekAudio(S.times[i] / 1000); highlight(i); }
  else { highlight(i); if (S.playing) speakFrom(i); }
}
function play() {
  if (!S.book) return;
  S.playing = true; setPlayIcon(true);
  if (S.mode === 'audio') {
    audio.playbackRate = S.speed;
    audio.play().catch(e => { if (S.reconn || e.name === 'AbortError' || (e.name === 'NotSupportedError' && S.bookMeta && S.bookMeta.priv)) return; /* 私人书库源失效交给重连恢复，保留「想播放」的意图 */ S.playing = false; setPlayIcon(false); toast('无法播放：' + (e.message || e.name)); });
  } else speakFrom(S.si);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
}
function pause(silent) {
  S.playing = false; setPlayIcon(false);
  if (!audio.paused) audio.pause();
  speechSynthesis.cancel(); S.ttsToken++;
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
  if (!silent) saveProg();
}
function toggle() { S.playing ? pause() : play(); }

audio.addEventListener('timeupdate', () => {
  if (S.mode !== 'audio' || !S.times) return;
  if (audio.readyState === 0 || audio._rs) return; // 换源/断线时浏览器会报一次 0 秒，不能当成真实进度
  const ms = audio.currentTime * 1000, i = sentenceAt(ms);
  if (i !== S.si) { highlight(i); }
  const d = audio.duration || 0;
  $('#tCur').textContent = fmt(audio.currentTime); if (d) { $('#tTot').textContent = fmt(d); setProg(Math.round(audio.currentTime / d * 1000)); }
  if (Math.floor(audio.currentTime) % 5 === 0) saveProg();
  checkSleep();
});
audio.addEventListener('loadedmetadata', () => { S.dur = audio.duration; if (S.mode === 'audio') $('#tTot').textContent = fmt(audio.duration); });
audio.addEventListener('ended', () => { if (S.mode === 'audio') chapterEnded(); });
/* 整章音频缓存：隧道地址会换、单次连接会被掐断，边下边播靠不住。
   开播后后台把整章分块下进内存，下完无缝切到本地播放，并预取下一章；之后再断线也不受影响。 */
const AC = new Map(); // 章号 -> { blob, url, p }
window.__ac = { S, AC }; // 仅供自动化验收读取
const audioUrl = ci => joinUrl(S.bookMeta.base, (S.book.id || S.bookMeta.id) + '/' + S.book.chapters[ci].audio);
async function dlAudio(ci) {
  const meta = S.bookMeta, CH = 524288; let parts = [], got = 0, total = 0;
  for (;;) {
    let buf, k = 0;
    for (;; k++) {
      if (S.bookMeta !== meta || (ci !== S.ch && ci !== S.ch + 1)) throw new Error('gone');
      const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 25000);
      try {
        const r = await fetch(audioUrl(ci), { headers: { Range: `bytes=${got}-${got + CH - 1}` }, signal: ctl.signal });
        if (r.status !== 206 && r.status !== 200) throw new Error('HTTP ' + r.status);
        buf = await r.arrayBuffer();
        if (r.status === 200) { parts = [buf]; got = total = buf.byteLength; break; }
        const cr = /\/(\d+)$/.exec(r.headers.get('Content-Range') || ''); total = cr ? +cr[1] : got + buf.byteLength;
        parts.push(buf); got += buf.byteLength; break;
      } catch (e) {
        if (e.message === 'gone' || k >= 8) throw e;
        await sleep(1500 * Math.min(k + 1, 4));
        if (meta.priv) { await resolvePointer(); if (S.priv) meta.base = S.priv; }
      } finally { clearTimeout(tm); }
    }
    if (got >= total) return new Blob(parts, { type: 'audio/mpeg' });
  }
}
function cacheAudio(ci) {
  for (const [k, v] of AC) if (k !== ci && k !== ci + 1) { v.url && URL.revokeObjectURL(v.url); AC.delete(k); }
  const want = n => {
    if (!S.book || n >= S.book.chapters.length || !S.book.chapters[n].audio) return Promise.resolve();
    let e = AC.get(n); if (e && (e.blob || e.p)) return e.p || Promise.resolve();
    e = { blob: null, url: null }; AC.set(n, e);
    e.p = dlAudio(n).then(blob => { e.blob = blob; if (n === S.ch) swapToBlob(n); }).catch(() => { AC.delete(n); }).finally(() => { e.p = null; });
    return e.p;
  };
  want(ci).then(() => { if (S.book && S.ch === ci && S.mode === 'audio') want(ci + 1); });
}
function swapToBlob(ci) {
  const e = AC.get(ci); if (!e || !e.blob || S.ch !== ci || !S.times || audio.src.startsWith('blob:')) return;
  if (S.mode === 'tts') { speechSynthesis.cancel(); S.ttsToken++; S.resumeAt = S.times[S.si] / 1000; S.mode = 'audio'; $('#modeTag').textContent = '🎧 高质量有声版'; } // 之前退到手机朗读，现在切回
  const at = S.resumeAt ?? (audio.currentTime || S.times[S.si] / 1000 || 0), was = S.playing; e.url ||= URL.createObjectURL(e.blob);
  audio.src = e.url; audio.playbackRate = S.speed; resumeAfterLoad(at, was);
  audio.load();
}

/* 断线恢复：错误事件 + 卡住检测（页面在后台时浏览器常常既不报错也不继续） */
let audioRetry = 0, lastT = -1, lastAt = Date.now();
audio.addEventListener('playing', () => { audioRetry = 0; });
// 源加载成功后再回到原位置继续播；只留一个监听，位置只记第一次（失败的加载会把 currentTime 清零）
function resumeAfterLoad(at, play) {
  if (audio._rs) audio.removeEventListener('loadedmetadata', audio._rs);
  audio._rs = () => { audio.removeEventListener('loadedmetadata', audio._rs); audio._rs = null; audio.currentTime = S.resumeAt ?? at; S.resumeAt = null; if (play && S.playing) audio.play().catch(() => {}); };
  audio.addEventListener('loadedmetadata', audio._rs);
}
async function recoverAudio() {
  if (S.reconn) return true; // 已有一次重连在进行，别重复触发，更不能因此判失败
  if (!S.book || S.mode !== 'audio') return false;
  if (audio.src.startsWith('blob:')) { if (S.playing && audio.paused) play(); return true; }
  const meta = S.bookMeta, ci = S.ch, src = audio.src;
  if (S.resumeAt == null) S.resumeAt = audio.currentTime || S.times[S.si] / 1000 || 0;
  S.reconn = true; toast('正在重新连接书库…', 6000);
  try { if (meta.priv) { await resolvePointer(); if (S.priv) meta.base = S.priv; } } finally { S.reconn = false; }
  if (S.bookMeta !== meta || S.ch !== ci || audio.src !== src) return true; // 期间用户已切章或退出，或缓存已接手
  audio.src = audioUrl(ci); audio.playbackRate = S.speed; resumeAfterLoad(S.resumeAt, true);
  audio.load();
  return true;
}
let failSince = 0, retrying = false;
audio.addEventListener('playing', () => { failSince = 0; });
audio.addEventListener('error', async () => {
  if (S.mode !== 'audio' || !S.book || retrying) return; // 同一时间只留一个重试，否则次数会被并发耗光
  failSince ||= Date.now();
  // 通道断了会自己换地址，按时间重试满 2 分钟再放弃
  if (S.bookMeta.priv && Date.now() - failSince < 120000) {
    retrying = true; await sleep(Math.min(1500 * ++audioRetry, 6000)); retrying = false;
    if (!audio.error || await recoverAudio()) return; // 期间已切章、退出或缓存接手
  }
  if (!S.book || S.mode !== 'audio') return;
  if (S.resumeAt != null) highlight(sentenceAt(S.resumeAt * 1000)); // 从断开的那句读起
  S.resumeAt = null; failSince = 0; audioRetry = 0;
  toast('音频加载失败，先用手机朗读'); S.mode = 'tts'; $('#modeTag').textContent = '🔈 手机自带朗读（音频恢复后自动切回）'; if (S.playing) speakFrom(S.si);
  cacheAudio(S.ch);
});
setInterval(() => {
  if (!S.playing || S.mode !== 'audio' || !S.book || audio.ended || S.reconn) { lastAt = Date.now(); return; }
  if (audio.currentTime !== lastT) { lastT = audio.currentTime; lastAt = Date.now(); return; }
  if (Date.now() - lastAt > 8000) { lastAt = Date.now(); recoverAudio(); }
}, 2000);

function chapterEnded() {
  if (S.sleepEnd) { S.sleepEnd = false; setSleepLabel(); pause(); toast('已按定时在本章结束停止'); return; }
  if (S.ch < S.book.chapters.length - 1) loadChapter(S.ch + 1, 0, true);
  else { pause(); toast('全书读完啦'); }
}

/* 浏览器朗读 */
let voices = [];
function loadVoices() {
  voices = speechSynthesis.getVoices().filter(v => /^zh/i.test(v.lang));
  const sel = $('#voiceSel'); sel.innerHTML = '<option value="">自动（推荐）</option>' + voices.map(v => `<option value="${esc(v.name)}">${esc(v.name)}</option>`).join('');
  sel.value = S.set.voice || '';
}
if ('speechSynthesis' in window) { speechSynthesis.onvoiceschanged = loadVoices; loadVoices(); }
function pickVoice() {
  if (S.set.voice) { const v = voices.find(v => v.name === S.set.voice); if (v) return v; }
  return voices.find(v => /Tingting|Ting-Ting|Xiaoxiao|Xiaoyi|Huihui|Yunxi|Meijia|Google.*普通话|Chinese/i.test(v.name) && /CN|zh-CN|cmn/i.test(v.lang + v.name))
    || voices.find(v => /zh-CN|cmn/i.test(v.lang)) || voices[0];
}
function speakFrom(i) {
  speechSynthesis.cancel(); const tok = ++S.ttsToken;
  const one = (k) => {
    if (tok !== S.ttsToken || !S.playing) return;
    if (k >= S.flat.length) return chapterEnded();
    highlight(k);
    setProg(Math.round(k / S.flat.length * 1000)); $('#tCur').textContent = `${k + 1}/${S.flat.length}`;
    const u = new SpeechSynthesisUtterance(S.flat[k].text);
    const v = pickVoice(); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'zh-CN';
    u.rate = S.speed;
    u.onend = () => { if (tok === S.ttsToken) { saveProg(); checkSleep(); one(k + 1); } };
    u.onerror = e => { if (e.error !== 'canceled' && e.error !== 'interrupted' && tok === S.ttsToken) { pause(); toast('朗读出错：' + e.error); } };
    speechSynthesis.speak(u);
  };
  one(i);
}

/* 定时 / 倍速 / 控件 */
function checkSleep() {
  if (S.sleepAt && Date.now() >= S.sleepAt) { S.sleepAt = 0; setSleepLabel(); pause(); toast('定时已到，晚安 😴'); }
}
function setSleepLabel() {
  const b = $('#btnSleep');
  if (S.sleepEnd) b.textContent = '本章止'; else if (S.sleepAt) b.textContent = Math.ceil((S.sleepAt - Date.now()) / 60000) + '分'; else b.textContent = '定时';
  b.classList.toggle('active', !!(S.sleepAt || S.sleepEnd));
}
setInterval(() => { if (S.sleepAt) { checkSleep(); setSleepLabel(); } }, 15000);
function setSpeed(v) {
  S.speed = v; LS.set('td.speed', v); audio.playbackRate = v;
  const b = $('#btnSpeed'); b.textContent = (Number.isInteger(v) ? v.toFixed(1) : String(v)) + 'x'; b.classList.toggle('active', v !== 1);
  if (S.mode === 'tts' && S.playing) speakFrom(S.si);
}
function skip(sec) {
  if (S.mode === 'audio') seekAudio(Math.max(0, Math.min(audio.duration || S.dur || 1e9, (S.resumeAt ?? audio.currentTime) + sec)));
  else seekSentence(S.si + (sec > 0 ? 3 : -3));
}

/* 锁屏控制 */
function setMedia() {
  if (!('mediaSession' in navigator) || !S.book) return;
  const ch = S.book.chapters[S.ch];
  navigator.mediaSession.metadata = new MediaMetadata({ title: ch.title || `第${S.ch + 1}章`, artist: S.book.author || '', album: S.book.title,
    artwork: [{ src: new URL('icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' }] });
  const h = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
  const safe = (a, f) => { try { h(a, f); } catch {} };
  safe('play', play); safe('pause', () => pause());
  safe('previoustrack', () => loadChapter(S.ch - 1, 0, true)); safe('nexttrack', () => loadChapter(S.ch + 1, 0, true));
  safe('seekbackward', () => skip(-15)); safe('seekforward', () => skip(15));
}

/* ---------------- 抽屉 ---------------- */
function openSheet(id) { $('#sheetMask').hidden = false; $(id).hidden = false; }
function closeSheets() { $('#sheetMask').hidden = true; $$('.sheet').forEach(s => (s.hidden = true)); }
function openToc() {
  const ol = $('#tocList'); ol.innerHTML = '';
  S.book.chapters.forEach((c, i) => {
    const li = document.createElement('li'); if (i === S.ch) li.className = 'cur';
    const n = c.paras.reduce((a, p) => a + p.join('').length, 0);
    li.innerHTML = `<span>${esc(c.title || '第' + (i + 1) + '章')}</span><small>${c.audio ? '🎧 ' : ''}${n > 9999 ? (n / 10000).toFixed(1) + '万字' : n + '字'}</small>`;
    li.onclick = () => { closeSheets(); loadChapter(i, 0, S.playing); };
    ol.appendChild(li);
  });
  openSheet('#sheetToc');
  const cur = $('#tocList .cur'); if (cur) cur.scrollIntoView({ block: 'center' });
}
function applySet() {
  document.body.dataset.theme = S.set.theme;
  document.documentElement.style.setProperty('--fs', S.set.fs + 'px');
  document.documentElement.style.setProperty('--lh', S.set.lh);
  $('#fontVal').textContent = S.set.fs;
  $$('#segTheme button').forEach(b => b.classList.toggle('on', b.dataset.v === S.set.theme));
  $$('#segLH button').forEach(b => b.classList.toggle('on', +b.dataset.v === +S.set.lh));
  $$('#segFollow button').forEach(b => b.classList.toggle('on', +b.dataset.v === +S.set.follow));
  const meta = document.querySelector('meta[name=theme-color]'); meta.content = { paper: '#f6f1e7', green: '#dfeadb', night: '#16181c' }[S.set.theme];
  LS.set('td.set', S.set);
}

/* ---------------- TXT 导入 ---------------- */
function splitSentences(text) {
  const out = []; let buf = '';
  for (const ch of text) {
    buf += ch;
    if (/[。！？!?；…]/.test(ch) || (ch === '.' && false)) { out.push(buf); buf = ''; }
  }
  if (buf.trim()) out.push(buf);
  const merged = [];
  for (const s of out) { if (merged.length && (merged[merged.length - 1].length < 14 || /^[”’」』）)]+$/.test(s.trim()))) merged[merged.length - 1] += s; else merged.push(s); }
  return merged.map(s => s.trim()).filter(Boolean);
}
function parseTxt(name, text) {
  text = text.replace(/\r/g, '').replace(/\u3000/g, ' ');
  const lines = text.split('\n');
  const headRe = /^\s*(第[零一二三四五六七八九十百千两\d]+[章节回篇卷部]|Chapter\s+\d+|序章|序言|前言|后记|尾声|楔子)/i;
  const chapters = []; let cur = { title: '开篇', lines: [] };
  for (const ln of lines) {
    if (headRe.test(ln) && ln.trim().length < 40) { if (cur.lines.join('').trim()) chapters.push(cur); cur = { title: ln.trim(), lines: [] }; }
    else cur.lines.push(ln);
  }
  if (cur.lines.join('').trim()) chapters.push(cur);
  let chs = chapters;
  if (chs.length <= 1) { // 无章节标记：按约 3000 字切段
    const paras = lines.map(l => l.trim()).filter(Boolean); chs = []; let acc = [], n = 0;
    for (const p of paras) { acc.push(p); n += p.length; if (n > 3000) { chs.push({ title: `第 ${chs.length + 1} 部分`, lines: acc }); acc = []; n = 0; } }
    if (acc.length) chs.push({ title: `第 ${chs.length + 1} 部分`, lines: acc });
  }
  return { id: 'local-' + Date.now().toString(36), title: name.replace(/\.[^.]+$/, ''), author: '本地导入',
    chapters: chs.map(c => ({ title: c.title, paras: c.lines.map(l => l.trim()).filter(Boolean).map(splitSentences).filter(p => p.length) })) };
}
async function importTxt(file) {
  const buf = await file.arrayBuffer(); let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = new TextDecoder('gb18030').decode(buf); }
  const b = parseTxt(file.name, text);
  if (!b.chapters.length) return toast('没有读到文字');
  const l = LS.get('td.local', []); l.push(b); LS.set('td.local', l);
  toast(`已导入《${b.title}》${b.chapters.length}章`); loadBooks();
}

/* ---------------- 事件 ---------------- */
function bind() {
  $('#q').oninput = () => renderShelf();
  $('#btnPlay').onclick = toggle;
  $('#btnPrev').onclick = () => loadChapter(S.ch - 1, 0, S.playing);
  $('#btnNext').onclick = () => loadChapter(S.ch + 1, 0, S.playing);
  $('#btnBack15').onclick = () => skip(-15); $('#btnFwd15').onclick = () => skip(15);
  $('#btnBack').onclick = () => history.back();
  window.addEventListener('popstate', () => { if (S.book) closeBook(); closeSheets(); });
  $('#btnToc').onclick = openToc; $('#btnSet').onclick = () => openSheet('#sheetSet');
  $('#sheetMask').onclick = closeSheets; $$('[data-close]').forEach(b => (b.onclick = closeSheets));
  const seek = $('#seek');
  seek.oninput = () => {
    const du = audio.duration || S.dur; if (S.mode === 'audio' && du) { const t = seek.value / 1000 * du; seekAudio(t); setProg(+seek.value); $('#tCur').textContent = fmt(t); }
    else if (S.mode === 'tts') seekSentence(Math.floor(seek.value / 1000 * (S.flat.length - 1)));
  };
  $('#btnSpeed').onclick = () => { const g = $('#speedList'); g.innerHTML = ''; SPEEDS.forEach(v => { const b = document.createElement('button'); b.textContent = v + 'x'; if (v === S.speed) b.className = 'on'; b.onclick = () => { setSpeed(v); closeSheets(); }; g.appendChild(b); }); openSheet('#sheetSpeed'); };
  $('#btnSleep').onclick = () => { const g = $('#sleepList'); g.innerHTML = ''; SLEEPS.forEach(([n, m]) => { const b = document.createElement('button'); b.textContent = n; b.onclick = () => {
    S.sleepAt = 0; S.sleepEnd = false; if (m > 0) S.sleepAt = Date.now() + m * 60000; if (m < 0) S.sleepEnd = true; setSleepLabel(); closeSheets(); if (m) toast(m > 0 ? `${m} 分钟后停止播放` : '本章结束后停止'); }; g.appendChild(b); }); openSheet('#sheetSleep'); };
  $$('#segTheme button').forEach(b => (b.onclick = () => { S.set.theme = b.dataset.v; applySet(); }));
  $$('#segLH button').forEach(b => (b.onclick = () => { S.set.lh = +b.dataset.v; applySet(); }));
  $$('#segFollow button').forEach(b => (b.onclick = () => { S.set.follow = +b.dataset.v; applySet(); }));
  $$('#segFont button').forEach(b => (b.onclick = () => { S.set.fs = Math.max(14, Math.min(30, S.set.fs + +b.dataset.v)); applySet(); }));
  $('#voiceSel').onchange = e => { S.set.voice = e.target.value; applySet(); if (S.mode === 'tts' && S.playing) speakFrom(S.si); };
  $('#btnImport').onclick = () => $('#fileInput').click();
  $('#fileInput').onchange = e => { const f = e.target.files[0]; if (f) importTxt(f); e.target.value = ''; };
  $('#linkLib').onclick = e => { e.preventDefault(); const u = prompt('粘贴书库钥匙（一串字母数字），或完整书库地址（以 / 结尾）：'); if (u) { if (/^https?:/.test(u)) { const l = LS.get('td.libs', []); if (!l.includes(u)) l.push(u); LS.set('td.libs', l); S.libs = ['./library/', ...l]; } else LS.set('td.key', u.trim()); loadBooks(); toast('已添加书库'); } };
  document.addEventListener('keydown', e => {
    if (!S.book || /INPUT|SELECT/.test(e.target.tagName)) return;
    if (e.code === 'Space') { e.preventDefault(); toggle(); } else if (e.code === 'ArrowRight') skip(15); else if (e.code === 'ArrowLeft') skip(-15);
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveProg(); });
}

/* ---------------- 启动 ---------------- */
initLibs(); applySet(); bind(); setSpeed(S.speed); loadBooks();
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
setPlayIcon(false);
window.__td = S; // 便于调试
})();