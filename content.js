/* Twitch Stream Stats: статистика чата (анонимный IRC) и онлайна (из DOM страницы). */
(() => {
  'use strict';
  if (window.top !== window) return;

  const api = globalThis.browser ?? globalThis.chrome;
  const DEFAULTS = { hideOnline: false, showOverlay: true, thirdPartyEmotes: true, collapsed: false, pos: null };
  let settings = { ...DEFAULTS };
  let session = null;
  let overlay = null;

  const VIEWER_SEL = '[data-a-target="animated-channel-viewers-count"], [data-a-target="channel-viewers-count"]';
  const UPTIME_SEL = '.live-time';
  const RESERVED = new Set([
    '', 'directory', 'videos', 'settings', 'p', 'search', 'downloads', 'jobs', 'turbo', 'subscriptions',
    'wallet', 'inventory', 'drops', 'friends', 'messages', 'moderator', 'embed', 'u', 'login', 'signup',
    'store', 'prime', 'team', 'broadcast', 'dashboard', 'clip', 'legal', 'privacy', 'about', 'following',
    'payments', 'bits', 'gifts', 'products', 'cs', 'support', 'user', 'event', 'events', 'schedule', 'popout'
  ]);

  /* ───────── утилиты ───────── */
  const fmt = (n) => Math.round(n).toLocaleString('ru-RU');
  const rate = (n) => (n < 10 ? n.toFixed(1).replace('.', ',') : String(Math.round(n)));
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '—');
  const pad = (n) => String(n).padStart(2, '0');
  const dur = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return h ? `${h}:${pad(m)}:${pad(x)}` : `${m}:${pad(x)}`;
  };
  const inc = (map, k) => map.set(k, (map.get(k) || 0) + 1);
  const topN = (map, n, min) =>
    [...map].filter(([, c]) => c >= min).sort((a, b) => b[1] - a[1]).slice(0, n);

  function parseCount(txt) {
    if (!txt) return null;
    const t = txt.trim();
    const m = t.match(/\d[\d\s.,\u00a0\u202f]*/);
    if (!m) return null;
    const num = m[0].trim();
    const tail = t.slice(m.index + m[0].length).trim().toLowerCase();
    const f = () => parseFloat(num.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'));
    if (/^(k|к|тыс|тис)/.test(tail)) return Math.round(f() * 1000);
    if (/^(m|м|млн)/.test(tail)) return Math.round(f() * 1e6);
    const v = parseInt(num.replace(/\D/g, ''), 10);
    return Number.isFinite(v) ? v : null;
  }

  function parseClock(txt) {
    const m = txt && txt.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
    return m ? (+(m[1] || 0)) * 3600 + +m[2] * 60 + +m[3] : null;
  }

  function getChannel() {
    const seg = location.pathname.split('/').filter(Boolean).map((s) => s.toLowerCase());
    if (seg[0] === 'popout' && seg[1] && seg[2] === 'chat') return seg[1];
    if (RESERVED.has(seg[0] || '')) return null;
    return /^[a-z0-9_]{3,25}$/.test(seg[0]) ? seg[0] : null;
  }

  /* ───────── разбор IRC и сообщений ───────── */
  function parseIrc(line) {
    const tags = {};
    let rest = line;
    if (rest[0] === '@') {
      const i = rest.indexOf(' ');
      for (const p of rest.slice(1, i).split(';')) {
        const j = p.indexOf('=');
        if (j > 0) tags[p.slice(0, j)] = p.slice(j + 1);
      }
      rest = rest.slice(i + 1);
    }
    let prefix = '';
    if (rest[0] === ':') {
      const i = rest.indexOf(' ');
      prefix = rest.slice(1, i);
      rest = rest.slice(i + 1);
    }
    let trailing = null;
    const ti = rest.indexOf(' :');
    if (ti !== -1) {
      trailing = rest.slice(ti + 2);
      rest = rest.slice(0, ti);
    }
    const parts = rest.split(' ');
    return { tags, prefix, command: parts[0], params: parts.slice(1), trailing };
  }

  const EMOJI_PART = String.raw`\p{Extended_Pictographic}[\u{1F3FB}-\u{1F3FF}\uFE0F]*`;
  const EMOJI_RE = new RegExp(
    `${EMOJI_PART}(?:\\u200D${EMOJI_PART})*|\\p{Regional_Indicator}{2}|[\\uFE0F\\u200D\\u20E3]`, 'gu');
  const cleanWord = (w) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

  function analyze(raw, tags, ext) {
    const plain = raw.replace(/^\u0001ACTION /, '').replace(/\u0001$/, '');
    const cps = Array.from(plain);
    const skip = new Uint8Array(cps.length);
    const emotes = [];
    if (tags.emotes) {
      for (const grp of tags.emotes.split('/')) {
        const c = grp.indexOf(':');
        if (c < 0) continue;
        for (const r of grp.slice(c + 1).split(',')) {
          const [a, b] = r.split('-').map(Number);
          if (!(a >= 0 && b >= a)) continue;
          emotes.push(cps.slice(a, b + 1).join(''));
          for (let i = a; i <= b && i < cps.length; i++) skip[i] = 1;
        }
      }
    }
    const rest = cps.filter((_, i) => !skip[i]).join('');
    const other = [];
    for (const t of rest.split(/\s+/).filter(Boolean)) (ext.has(t) ? emotes : other).push(t);

    const joined = other.join(' ');
    const emojiHits = joined.match(EMOJI_RE) || [];
    const left = joined.replace(EMOJI_RE, '').trim();
    const emoteCount = emotes.length + emojiHits.length;
    const letters = joined.replace(/[^\p{L}]/gu, '');
    const upper = letters.replace(/[^\p{Lu}]/gu, '');

    const tokens = [];
    for (const t of left.split(/\s+/)) {
      if (!t || /^(https?:|www\.|[@!])/i.test(t)) continue;
      const w = cleanWord(t);
      if (w.length >= 3 && /\p{L}/u.test(w)) tokens.push(w);
      if (tokens.length >= 30) break;
    }
    const trimmed = plain.trim();
    return {
      chars: cps.length,
      words: trimmed ? trimmed.split(/\s+/).length : 0,
      emotes: emotes.concat(emojiHits),
      emoteOnly: emoteCount > 0 && left === '',
      hasEmote: emoteCount > 0,
      caps: letters.length >= 6 && upper.length / letters.length > 0.7,
      link: /https?:\/\/|www\./i.test(plain),
      mention: /@\w/.test(plain),
      key: trimmed.toLowerCase().replace(/\s+/g, ' ').slice(0, 120),
      tokens
    };
  }

  /* ───────── сторонние эмоуты (7TV / BTTV / FFZ) ───────── */
  const extCache = new Map();
  async function loadExtEmotes(roomId) {
    if (extCache.has(roomId)) return extCache.get(roomId);
    const set = new Set();
    const get = async (url) => {
      try {
        const r = await fetch(url);
        return r.ok ? await r.json() : null;
      } catch { return null; }
    };
    const ffz = (j) => j?.sets && Object.values(j.sets).forEach((s) => s.emoticons?.forEach((e) => set.add(e.name)));
    const [bg, bc, fg, fc, sg, sc] = await Promise.all([
      get('https://api.betterttv.net/3/cached/emotes/global'),
      get(`https://api.betterttv.net/3/cached/users/twitch/${roomId}`),
      get('https://api.frankerfacez.com/v1/set/global'),
      get(`https://api.frankerfacez.com/v1/room/id/${roomId}`),
      get('https://7tv.io/v3/emote-sets/global'),
      get(`https://7tv.io/v3/users/twitch/${roomId}`)
    ]);
    bg?.forEach?.((e) => set.add(e.code));
    bc?.channelEmotes?.forEach((e) => set.add(e.code));
    bc?.sharedEmotes?.forEach((e) => set.add(e.code));
    ffz(fg); ffz(fc);
    sg?.emotes?.forEach((e) => set.add(e.name));
    sc?.emote_set?.emotes?.forEach((e) => set.add(e.name));
    extCache.set(roomId, set);
    return set;
  }

  /* ───────── сессия наблюдения за каналом ───────── */
  class Session {
    constructor(channel) {
      this.channel = channel;
      this.t0 = Date.now();
      this.events = [];
      this.minutes = new Map();
      this.users = new Set();
      this.tot = { msgs: 0, chars: 0, words: 0, emoteOnly: 0, bits: 0, subs: 0, resubs: 0, gifts: 0, raids: 0 };
      this.samples = [];
      this.area = 0;
      this.vPeak = 0;
      this.peakMpm = 0;
      this.spikes = [];
      this.lastSpike = 0;
      this.ext = new Set();
      this.state = 'connecting';
      this.attempts = 0;
      this.closed = false;
      this.snap = null;
      this.top = { emotes: [], words: [], v: 0 };
      this.tickN = 0;
      this.connect();
      this.sampleViewers();
      this.timers = [setInterval(() => this.sampleViewers(), 10000), setInterval(() => this.tick(), 1000)];
    }

    stop() {
      this.closed = true;
      this.timers.forEach(clearInterval);
      clearTimeout(this.retry);
      try { this.ws?.close(); } catch { /* noop */ }
    }

    connect() {
      if (this.closed) return;
      const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
      this.ws = ws;
      ws.onopen = () => {
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        ws.send('NICK justinfan' + (10000 + Math.floor(Math.random() * 89999)));
        ws.send('JOIN #' + this.channel);
      };
      ws.onmessage = (e) => {
        for (const line of String(e.data).split('\r\n')) if (line) this.onLine(line, ws);
      };
      ws.onerror = () => { try { ws.close(); } catch { /* noop */ } };
      ws.onclose = () => {
        if (this.closed) return;
        this.state = 'reconnecting';
        this.retry = setTimeout(() => this.connect(), Math.min(30000, 1000 * 2 ** this.attempts++));
      };
    }

    onLine(line, ws) {
      const m = parseIrc(line);
      switch (m.command) {
        case 'PING': ws.send('PONG :tmi.twitch.tv'); break;
        case 'JOIN': this.state = 'live'; this.attempts = 0; break;
        case 'ROOMSTATE':
          if (m.tags['room-id'] && !this.roomId) {
            this.roomId = m.tags['room-id'];
            if (settings.thirdPartyEmotes) loadExtEmotes(this.roomId).then((s) => { if (!this.closed) this.ext = s; });
          }
          break;
        case 'PRIVMSG': this.onChat(m); break;
        case 'USERNOTICE': this.onNotice(m); break;
        default: break;
      }
    }

    onChat(m) {
      const tags = m.tags;
      const login = m.prefix.split('!')[0];
      const a = analyze(m.trailing ?? '', tags, this.ext);
      const badges = tags.badges || '';
      const now = Date.now();
      const isNew = !this.users.has(login);
      this.users.add(login);
      const e = {
        t: now, user: login, isNew, ...a,
        sub: tags.subscriber === '1' || /(^|,)(subscriber|founder)\//.test(badges),
        mod: tags.mod === '1' || /(^|,)moderator\//.test(badges),
        vip: /(^|,)vip\//.test(badges),
        first: tags['first-msg'] === '1'
      };
      this.events.push(e);
      const T = this.tot;
      T.msgs++; T.chars += a.chars; T.words += a.words;
      if (a.emoteOnly) T.emoteOnly++;
      T.bits += Number(tags.bits) || 0;
      const k = Math.floor(now / 60000);
      let b = this.minutes.get(k);
      if (!b) this.minutes.set(k, (b = { c: 0, ch: 0, w: 0, eo: 0 }));
      b.c++; b.ch += a.chars; b.w += a.words; if (a.emoteOnly) b.eo++;
    }

    onNotice(m) {
      const T = this.tot;
      switch (m.tags['msg-id']) {
        case 'sub': T.subs++; break;
        case 'resub': T.resubs++; break;
        case 'subgift': if (!m.tags['msg-param-community-gift-id']) T.gifts++; break;
        case 'submysterygift': T.gifts += Number(m.tags['msg-param-mass-gift-count']) || 1; break;
        case 'raid': T.raids++; break;
        default: break;
      }
    }

    sampleViewers() {
      const el = document.querySelector(VIEWER_SEL);
      const v = el ? parseCount(el.textContent) : null;
      this.uptime = parseClock(document.querySelector(UPTIME_SEL)?.textContent);
      if (v == null) return;
      const t = Date.now();
      const prev = this.samples[this.samples.length - 1];
      if (prev) this.area += ((prev.v + v) / 2) * (t - prev.t);
      this.samples.push({ t, v });
      this.vPeak = Math.max(this.vPeak, v);
    }

    compute(now, withTop) {
      const ev = this.events;
      const el = Math.max((now - this.t0) / 60000, 0.25);
      const rt = (n, w) => n / Math.min(w, el);
      const w1 = now - 60000, w5 = now - 300000, w30 = now - 30000;
      const a = { n1: 0, c1: 0, wd1: 0, n5: 0, c5: 0, wd5: 0, eo: 0, he: 0, caps: 0, link: 0, men: 0,
                  sub: 0, mod: 0, newc: 0, n30: 0, nBase: 0 };
      const u5 = new Set();
      const keys = new Map();
      const te = withTop ? new Map() : null;
      const tw = withTop ? new Map() : null;
      for (let i = ev.length - 1; i >= 0; i--) {
        const e = ev[i];
        if (e.t < w5) break;
        a.n5++; a.c5 += e.chars; a.wd5 += e.words;
        if (e.emoteOnly) a.eo++;
        if (e.hasEmote) a.he++;
        if (e.caps) a.caps++;
        if (e.link) a.link++;
        if (e.mention) a.men++;
        if (e.sub) a.sub++;
        if (e.mod || e.vip) a.mod++;
        if (e.isNew) a.newc++;
        if (e.t >= w1) { a.n1++; a.c1 += e.chars; a.wd1 += e.words; }
        if (e.t >= w30) a.n30++; else a.nBase++;
        u5.add(e.user);
        if (e.key) inc(keys, e.key);
        if (te) { for (const x of e.emotes) inc(te, x); for (const x of e.tokens) inc(tw, x); }
      }
      let dup = 0;
      for (const c of keys.values()) if (c >= 3) dup += c;
      if (te) this.top = { emotes: topN(te, 6, 2), words: topN(tw, 6, 2), v: this.top.v + 1 };

      const first = this.samples[0];
      const last = this.samples[this.samples.length - 1];
      const span = last && first ? last.t - first.t : 0;
      return {
        ...a, dup, el, u5: u5.size,
        mpm1: rt(a.n1, 1), mpm5: rt(a.n5, 5), cpm: rt(a.c1, 1), wpm: rt(a.wd1, 1),
        vNow: last ? last.v : null,
        vAvg: last ? (span > 0 ? this.area / span : last.v) : null,
        vMin: last ? this.area / 60000 : null,
        uptime: this.uptime ?? null
      };
    }

    tick() {
      const now = Date.now();
      const cut = now - 600000;
      let i = 0;
      while (i < this.events.length && this.events[i].t < cut) i++;
      if (i) this.events.splice(0, i);

      this.tickN++;
      const s = (this.snap = this.compute(now, this.tickN % 5 === 1));
      if (s.el >= 1) this.peakMpm = Math.max(this.peakMpm, s.mpm1);

      // всплеск: последние 30 с заметно активнее предыдущих ~4,5 мин
      const r30 = s.n30 * 2;
      const base = s.nBase / 4.5;
      if (s.el >= 4 && r30 >= 25 && r30 >= 2.5 * Math.max(base, 5) && now - this.lastSpike > 90000) {
        this.lastSpike = now;
        const m = new Map();
        for (let j = this.events.length - 1; j >= 0 && this.events[j].t >= now - 30000; j--)
          for (const x of this.events[j].emotes) inc(m, x);
        const top = topN(m, 1, 2)[0];
        this.spikes.push({ t: now, rate: r30, ratio: r30 / Math.max(base, 5), emote: top ? top[0] : '' });
        if (this.spikes.length > 5) this.spikes.shift();
      }
      overlay?.update(this);
    }

    series() {
      const cur = Math.floor(Date.now() / 60000);
      const start = Math.max(Math.floor(this.t0 / 60000), cur - 59);
      const a = [];
      for (let k = start; k <= cur; k++) a.push(this.minutes.get(k)?.c ?? 0);
      return a.length > 2 ? a.slice(0, -1) : a;
    }

    csv(withViewers) {
      const vm = new Map();
      for (const s of this.samples) {
        const k = Math.floor(s.t / 60000);
        const o = vm.get(k) || { sum: 0, n: 0 };
        o.sum += s.v; o.n++; vm.set(k, o);
      }
      const keys = [...new Set([...this.minutes.keys(), ...vm.keys()])].sort((x, y) => x - y);
      const head = ['minute', 'messages', 'chars', 'words', 'emote_only'];
      if (withViewers) head.push('viewers_avg');
      const rows = keys.map((k) => {
        const b = this.minutes.get(k) || { c: 0, ch: 0, w: 0, eo: 0 };
        const r = [new Date(k * 60000).toISOString(), b.c, b.ch, b.w, b.eo];
        if (withViewers) { const o = vm.get(k); r.push(o ? Math.round(o.sum / o.n) : ''); }
        return r.join(',');
      });
      return [head.join(','), ...rows].join('\n');
    }
  }

  /* ───────── панель ───────── */
  const SECTIONS = [
    { title: 'Стрим', tiles: [['uptime', 'Аптайм (по данным Twitch)'], ['observed', 'Наблюдаю']] },
    { title: 'Онлайн за наблюдаемый период', online: true, spark: 'sparkV',
      tiles: [['vNow', 'Сейчас'], ['vPeak', 'Пик'], ['vAvg', 'Средний'], ['vMin', 'Зрителе-минуты']] },
    { title: 'Активность чата', spark: 'sparkM',
      tiles: [['mpm1', 'Сообщений в минуту, 1 мин'], ['mpm5', 'Сообщений в минуту, 5 мин'],
              ['mpmPeak', 'Пик сообщений в минуту'], ['tot', 'Всего сообщений'],
              ['cpm', 'Символов в минуту'], ['wpm', 'Слов в минуту'],
              ['avgLen', 'Слов в сообщении'], ['u5', 'Чаттеров за 5 мин'],
              ['uAll', 'Чаттеров за сессию'], ['perK', 'Чаттеров на 1000 зрителей', true]] },
    { title: 'Характер сообщений, 5 мин',
      tiles: [['eo', 'Только эмоуты и эмодзи'], ['he', 'Есть эмоуты или эмодзи'], ['caps', 'Капс'],
              ['link', 'Ссылки'], ['men', 'Упоминания @'], ['dup', 'Копипасты и спам'],
              ['sub', 'От подписчиков'], ['mod', 'От модеров и VIP'], ['newc', 'Новые чаттеры']] },
    { title: 'События за сессию',
      tiles: [['subs', 'Подписки'], ['resubs', 'Продления'], ['gifts', 'Подарочные'], ['bits', 'Биты'], ['raids', 'Рейды']] }
  ];

  const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.panel {
  position: fixed; left: 0; top: 0; width: 320px; max-height: min(84vh, 780px);
  display: flex; flex-direction: column; z-index: 2147483000;
  font: 12px/1.35 "Segoe UI", system-ui, -apple-system, Roboto, sans-serif;
  color: #ececf1; background: rgba(20,20,23,.95); backdrop-filter: blur(8px);
  border: 1px solid #34343b; border-radius: 10px; box-shadow: 0 10px 30px rgba(0,0,0,.5);
  user-select: none;
}
header { display: flex; align-items: center; gap: 8px; padding: 8px 8px 8px 12px; cursor: grab; touch-action: none; }
header.drag { cursor: grabbing; }
.live { width: 8px; height: 8px; border-radius: 50%; background: #9147ff; flex: none; }
.title { flex: 1; font-weight: 650; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
button {
  all: unset; cursor: pointer; width: 24px; height: 24px; display: grid; place-items: center;
  border-radius: 5px; color: #adadb8; font-size: 14px;
}
button:hover { background: #2b2b31; color: #fff; }
button:focus-visible { outline: 2px solid #9147ff; }
.body { overflow-y: auto; padding: 0 12px 10px; border-top: 1px solid #2a2a30; scrollbar-width: thin; }
.folded .body { display: none; }
section { padding: 10px 0 2px; }
section + section { border-top: 1px solid #25252b; margin-top: 8px; }
h3 { margin: 0 0 6px; font-size: 12px; font-weight: 600; color: #bfbfc9; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 12px; }
.tile { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.tile span { color: #8d8d99; font-size: 11px; }
.tile b { font-size: 15px; font-weight: 650; font-variant-numeric: tabular-nums; }
.spark { height: 38px; margin: 8px 0 4px; }
.spark svg { width: 100%; height: 100%; display: block; }
.chips { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px; }
.chip { padding: 1px 7px; border-radius: 9px; background: #26262c; color: #e4e4ea; }
.chip i { font-style: normal; margin-left: 5px; color: #a9a9b6; }
.sub { color: #8d8d99; font-size: 11px; margin: 0 0 3px; }
ul { margin: 0; padding: 0; list-style: none; color: #cfcfd8; }
li { padding: 2px 0; }
footer { margin-top: 10px; padding-top: 8px; border-top: 1px solid #25252b; color: #8d8d99; font-size: 11px; }
:host(.noonline) [data-online] { display: none !important; }
`;

  function buildHtml() {
    const tile = ([k, label, online]) =>
      `<div class="tile"${online ? ' data-online' : ''}><span>${label}</span><b data-k="${k}">—</b></div>`;
    const secs = SECTIONS.map((s) =>
      `<section${s.online ? ' data-online' : ''}><h3>${s.title}</h3><div class="grid">${s.tiles.map(tile).join('')}</div>` +
      (s.spark ? `<div class="spark" data-k="${s.spark}"></div>` : '') + '</section>').join('');
    return `<div class="panel">
      <header><i class="live"></i><span class="title" data-k="title">Статистика</span>
        <button data-act="csv" title="Скачать CSV по минутам" aria-label="Скачать CSV">⤓</button>
        <button data-act="fold" title="Свернуть" aria-label="Свернуть">–</button></header>
      <div class="body">${secs}
        <section><h3>Сейчас в чате</h3>
          <p class="sub">Эмоуты</p><div class="chips" data-k="topE">—</div>
          <p class="sub">Слова</p><div class="chips" data-k="topW">—</div></section>
        <section><h3>Всплески активности</h3><ul data-k="spikes"><li>Пока без всплесков</li></ul></section>
        <footer data-k="status"></footer>
      </div></div>`;
  }

  function spark(vals, color, zero) {
    const W = 296, H = 38, P = 2;
    if (vals.length < 2) return '';
    const lo = zero ? 0 : Math.min(...vals);
    let hi = Math.max(...vals);
    if (hi === lo) hi = lo + 1;
    const x = (i) => P + (i * (W - 2 * P)) / (vals.length - 1);
    const y = (v) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
    const d = vals.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1)).join('');
    const area = `${d}L${x(vals.length - 1).toFixed(1)} ${H}L${x(0).toFixed(1)} ${H}Z`;
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">` +
      `<path d="${area}" fill="${color}" opacity=".16"/>` +
      `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
  }

  class Overlay {
    constructor() {
      this.host = document.createElement('div');
      this.host.id = 'tvs-root';
      const root = this.host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${CSS}</style>${buildHtml()}`;
      this.panel = root.querySelector('.panel');
      this.header = root.querySelector('header');
      this.els = {};
      root.querySelectorAll('[data-k]').forEach((e) => { this.els[e.dataset.k] = e; });
      this.folded = !!settings.collapsed;
      this.panel.classList.toggle('folded', this.folded);
      this.spkCount = -1;

      root.addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        if (b.dataset.act === 'fold') this.fold();
        if (b.dataset.act === 'csv') this.download();
      });
      this.initDrag();
      window.addEventListener('resize', () => this.applyPos());
      document.documentElement.appendChild(this.host);
      this.applyPos();
    }

    destroy() { this.host.remove(); }
    setHideOnline(v) { this.host.classList.toggle('noonline', !!v); }
    setChannel(ch) { this.els.title.textContent = 'Статистика · ' + ch; this.channel = ch; this.spkCount = -1; }

    fold() {
      this.folded = !this.folded;
      this.panel.classList.toggle('folded', this.folded);
      this.els.title.parentElement.querySelector('[data-act="fold"]').textContent = this.folded ? '+' : '–';
      api.storage.local.set({ collapsed: this.folded });
      this.applyPos();
    }

    applyPos() {
      const p = settings.pos;
      const w = this.panel.offsetWidth || 320;
      let x = p ? p.x : window.innerWidth - w - 16;
      let y = p ? p.y : 72;
      x = Math.min(Math.max(0, x), Math.max(0, window.innerWidth - w));
      y = Math.min(Math.max(0, y), Math.max(0, window.innerHeight - 40));
      this.panel.style.left = x + 'px';
      this.panel.style.top = y + 'px';
    }

    initDrag() {
      let sx, sy, ox, oy, on = false;
      this.header.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        on = true; sx = e.clientX; sy = e.clientY;
        ox = parseFloat(this.panel.style.left) || 0; oy = parseFloat(this.panel.style.top) || 0;
        this.header.setPointerCapture(e.pointerId);
        this.header.classList.add('drag');
      });
      this.header.addEventListener('pointermove', (e) => {
        if (!on) return;
        const w = this.panel.offsetWidth;
        const x = Math.min(Math.max(0, ox + e.clientX - sx), window.innerWidth - w);
        const y = Math.min(Math.max(0, oy + e.clientY - sy), window.innerHeight - 40);
        this.panel.style.left = x + 'px';
        this.panel.style.top = y + 'px';
      });
      const end = () => {
        if (!on) return;
        on = false;
        this.header.classList.remove('drag');
        const pos = { x: parseFloat(this.panel.style.left), y: parseFloat(this.panel.style.top) };
        settings.pos = pos;
        api.storage.local.set({ pos });
      };
      this.header.addEventListener('pointerup', end);
      this.header.addEventListener('pointercancel', end);
    }

    download() {
      if (!session) return;
      const blob = new Blob([session.csv(!settings.hideOnline)], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${session.channel}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    }

    set(k, v) {
      const e = this.els[k];
      if (e && e.textContent !== v) e.textContent = v;
    }

    chips(k, list) {
      const box = this.els[k];
      const sig = list.map((x) => x.join(':')).join('|');
      if (box._sig === sig) return;
      box._sig = sig;
      if (!list.length) { box.textContent = '—'; return; }
      box.replaceChildren(...list.map(([w, c]) => {
        const s = document.createElement('span');
        s.className = 'chip';
        s.textContent = w;
        const i = document.createElement('i');
        i.textContent = c;
        s.append(i);
        return s;
      }));
    }

    update(s) {
      if (document.hidden || this.folded) return;
      const n = s.snap;
      if (!n) return;
      const S = (k, v) => this.set(k, v);
      const T = s.tot;

      S('uptime', n.uptime == null ? '—' : dur(n.uptime * 1000));
      S('observed', dur(Date.now() - s.t0));

      if (!settings.hideOnline) {
        S('vNow', n.vNow == null ? '—' : fmt(n.vNow));
        S('vPeak', s.vPeak ? fmt(s.vPeak) : '—');
        S('vAvg', n.vAvg == null ? '—' : fmt(n.vAvg));
        S('vMin', n.vMin == null ? '—' : fmt(n.vMin));
        S('perK', n.vNow && n.u5 ? rate((n.u5 / n.vNow) * 1000) : '—');
        this.els.sparkV.innerHTML = spark(s.samples.slice(-360).map((x) => x.v), '#bf94ff', false);
      }

      S('mpm1', rate(n.mpm1)); S('mpm5', rate(n.mpm5)); S('mpmPeak', rate(s.peakMpm));
      S('tot', fmt(T.msgs));
      S('cpm', rate(n.cpm)); S('wpm', rate(n.wpm));
      S('avgLen', n.n5 ? (n.wd5 / n.n5).toFixed(1).replace('.', ',') : '—');
      S('u5', fmt(n.u5)); S('uAll', fmt(s.users.size));
      this.els.sparkM.innerHTML = spark(s.series(), '#9147ff', true);

      S('eo', pct(n.eo, n.n5)); S('he', pct(n.he, n.n5)); S('caps', pct(n.caps, n.n5));
      S('link', pct(n.link, n.n5)); S('men', pct(n.men, n.n5)); S('dup', pct(n.dup, n.n5));
      S('sub', pct(n.sub, n.n5)); S('mod', pct(n.mod, n.n5)); S('newc', pct(n.newc, n.n5));

      S('subs', fmt(T.subs)); S('resubs', fmt(T.resubs)); S('gifts', fmt(T.gifts));
      S('bits', fmt(T.bits)); S('raids', fmt(T.raids));

      this.chips('topE', s.top.emotes);
      this.chips('topW', s.top.words);

      if (this.spkCount !== s.spikes.length) {
        this.spkCount = s.spikes.length;
        const ul = this.els.spikes;
        if (!s.spikes.length) ul.innerHTML = '<li>Пока без всплесков</li>';
        else ul.replaceChildren(...s.spikes.slice().reverse().map((p) => {
          const li = document.createElement('li');
          const t = new Date(p.t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
          li.textContent = `${t}: ${Math.round(p.rate)} сообщ./мин, в ${p.ratio.toFixed(1).replace('.', ',')} раза выше обычного` +
            (p.emote ? `, чаще всего ${p.emote}` : '');
          return li;
        }));
      }

      const st = { connecting: 'подключаюсь', live: 'подключён', reconnecting: 'переподключаюсь' }[s.state];
      S('status', `Чат: ${st}. Эмоуты 7TV, BTTV, FFZ: ${s.ext.size ? fmt(s.ext.size) : 'не загружены'}.`);
    }
  }

  /* ───────── жизненный цикл ───────── */
  function sync() {
    const ch = settings.showOverlay ? getChannel() : null;
    if (session && session.channel !== ch) { session.stop(); session = null; }
    if (!ch) { overlay?.destroy(); overlay = null; return; }
    if (!overlay) overlay = new Overlay();
    overlay.setHideOnline(settings.hideOnline);
    if (!session) {
      session = new Session(ch);
      overlay.setChannel(ch);
    }
  }

  api.storage.local.get(DEFAULTS).then((s) => {
    settings = { ...DEFAULTS, ...s };
    sync();
    setInterval(sync, 1000); // Twitch — SPA: следим за сменой канала
  });

  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const k of Object.keys(changes)) if (k in DEFAULTS) settings[k] = changes[k].newValue ?? DEFAULTS[k];
    if (changes.pos) overlay?.applyPos();
    sync();
  });
})();
