'use strict';
const $ = (id) => document.getElementById(id);

/** Build an element. Strings become text nodes, so upstream data can never be parsed as HTML. */
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k in n) n[k] = v; else n.setAttribute(k, v);
  }
  n.append(...kids.filter((k) => k != null));
  return n;
}
function image(url) {
  if (!/^\/img\//.test(url || '')) return null; // the server proxies pictures; never load an outside one
  const img = el('img', { alt: '', loading: 'lazy' });
  img.addEventListener('error', () => img.remove());
  img.src = url;
  return img;
}
const PATHS = {
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z', live: 'M5 5a10 10 0 000 14M19 5a10 10 0 010 14M8.5 8.5a5 5 0 000 7M15.5 8.5a5 5 0 010 7M12 12h.01',
  film: 'M4 5h16v14H4zM8 5v14M16 5v14M4 12h16', tv: 'M3 6h18v11H3zM8 21h8', chat: 'M4 5h16v11H11l-5 4v-4H4z',
  up: 'M6 15l6-6 6 6', down: 'M6 9l6 6 6-6', x: 'M6 6l12 12M18 6L6 18', plus: 'M12 5v14M5 12h14', grip: 'M5 9h14M5 15h14',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9-5.2-2.8-5.2 2.8 1-5.9L3.5 9.7l5.9-.8z',
  play: 'M8 5v14l11-7z', pause: 'M8 5v14M16 5v14', back: 'M12 6l-7 6 7 6zM20 6l-7 6 7 6z', fwd: 'M12 6l7 6-7 6zM4 6l7 6-7 6z',
  sound: 'M4 9v6h4l5 4V5L8 9zM16.5 9a4 4 0 010 6', muted: 'M4 9v6h4l5 4V5L8 9zM16 9.5l5 5M21 9.5l-5 5',
};
const NS = 'http://www.w3.org/2000/svg';
function icon(name) {
  const svg = document.createElementNS(NS, 'svg');
  const path = document.createElementNS(NS, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon i-${name}`);
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}
for (const n of document.querySelectorAll('[data-icon]')) n.prepend(icon(n.dataset.icon));
const iconButton = (name, label, onclick, className = 'round quiet') => {
  const b = el('button', { type: 'button', className, onclick }, icon(name));
  b.setAttribute('aria-label', label);
  return b;
};
function setIcon(btn, name, label) {
  if (btn.dataset.icon !== name) { btn.dataset.icon = name; btn.replaceChildren(icon(name)); }
  btn.setAttribute('aria-label', label);
}

const options = (sel, items) => sel.replaceChildren(...items.map(([v, t]) => new Option(t, v)));
/** Rebuild a picker only when it really changed, so an open one is not disturbed. groups: [[label|null, [[value, text]]]] */
function syncSelect(sel, groups, value) {
  const sig = JSON.stringify([groups, value]);
  if (sel.dataset.sig === sig) return;
  sel.dataset.sig = sig;
  sel.replaceChildren(...groups.flatMap(([label, items]) => {
    const opts = items.map(([v, t]) => new Option(t, v));
    return label ? [el('optgroup', { label }, ...opts)] : opts;
  }));
  sel.value = value;
}
const pref = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } },
};
const debounce = (fn, ms) => { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; };

/** Only the newest request in a group may touch the page. */
function latest() {
  let n = 0;
  return () => { const mine = ++n; return () => mine === n; };
}

function clock(s) {
  s = Math.max(0, Math.floor(s));
  const two = (x) => String(x).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

let toastTimer;
function toast(msg, good) {
  // A modal dialog covers everything outside it, so the message has to live inside while one is open.
  ($('panel').open ? $('panel') : document.body).append($('toast'));
  $('toast').textContent = msg;
  $('toast').classList.toggle('good', !!good);
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, good ? 2500 : 6000);
}

async function api(path, body) {
  let res;
  try {
    res = await fetch(path, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch { throw new Error('Could not reach the server'); }
  const data = await res.json().catch(() => ({}));
  if (res.ok) return data;
  const err = new Error(data.error || `Request failed (${res.status})`);
  err.status = res.status;
  if (res.status === 401 && path !== '/api/login') { err.quiet = true; showLogin(); }
  throw err;
}
const post = (path, body = {}) => api(path, body);
const report = (e) => { if (!e.quiet) toast(e.message); };
const control = (action, value) => post('/api/control', { action, value }).catch(report);

/** Wire a form: disable while sending, show the failure next to the fields. */
function form(id, errorId, submit) {
  $(id).addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.target.querySelector('[type=submit]');
    $(errorId).textContent = '';
    btn.disabled = true;
    try { await submit(); } catch (e) { if (!e.quiet) $(errorId).textContent = e.message; }
    btn.disabled = false;
  });
}

// ---------------------------------------------------------------- sign in
let me = null;

async function start() {
  try { me = await api('/api/me'); } catch (e) {
    if (e.status !== 401) { toast(e.message); setTimeout(start, 3000); }
    return;
  }
  $('login').hidden = true;
  $('app').hidden = false;
  connect();
  const tab = pref.get('tab', 'home');
  showTab($('tab-' + tab) ? tab : 'home');
  usePairCode();
}

function showLogin() {
  me = null;
  disconnect();
  closeDetail();
  if ($('panel').open) $('panel').close();
  live.loaded = vod.loaded = false;
  closeLink();
  $('app').hidden = true;
  $('login').hidden = false;
  $('login-pair').hidden = !pairCode;
  $('login-pw').focus();
}

form('login-form', 'login-error', async () => {
  try { await post('/api/login', { password: $('login-pw').value }); } catch (e) {
    if (e.status === 401) throw new Error('Wrong password');
    if (e.status === 429) throw new Error('Too many wrong passwords. Try again in 15 minutes.');
    throw e;
  }
  $('login-pw').value = '';
  await start();
});
$('logout').addEventListener('click', () => post('/api/logout').then(showLogin, report));

// A TV's QR code opens "/#pair=123456". It only fills in the code: a person still has to press Add.
let pairCode = '';
function readPairCode() {
  const m = /^#pair=(\d{6})$/.exec(location.hash);
  if (!m) return;
  pairCode = m[1];
  history.replaceState(history.state, '', location.pathname);
}
function usePairCode() {
  if (!pairCode || !me) return;
  closeDetail();
  if ($('panel').open) $('panel').close();
  showTab('tvs');
  $('pair-code').value = pairCode;
  pairCode = '';
  $('pair').scrollIntoView({ block: 'center' });
  $('pair-name').focus({ preventScroll: true });
}
window.addEventListener('hashchange', () => { readPairCode(); usePairCode(); });

// ---------------------------------------------------------------- tabs
const tabs = [...document.querySelectorAll('[role=tab]')];
function showTab(name) {
  const changed = $(name).hidden;
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', on);
    t.tabIndex = on ? 0 : -1;
    $(t.dataset.tab).hidden = !on;
  }
  if (changed) window.scrollTo(0, 0);
  pref.set('tab', name);
  if (name === 'home') openHome();
  if (name === 'live') openLive();
  if (name === 'vod') openVod();
  if (name === 'tvs') openScreens();
  if (name === 'chat') { paintUnread(); toEnd(); }
  syncNet();
}
tabs.forEach((t, i) => {
  t.addEventListener('click', () => showTab(t.dataset.tab));
  t.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(i + step + tabs.length) % tabs.length];
    next.focus();
    showTab(next.dataset.tab);
  });
});

// ---------------------------------------------------------------- home
const home = { req: latest(), history: [], all: false, channels: false };

/** Lists the sources that are still missing. It comes back if a different one goes missing later. */
function paintSetup() {
  const need = { xtream: !me.xtream.configured, catalog: !me.addons.catalog, stream: !me.addons.stream };
  const missing = Object.keys(need).filter((k) => need[k]);
  for (const k of Object.keys(need)) $(`need-${k}`).hidden = !need[k];
  let hidden = '';
  try { hidden = localStorage.getItem('wp_setup') || ''; } catch { /* storage blocked */ }
  $('setup').hidden = !missing.length || hidden === missing.join();
  $('setup-hide').hidden = missing.length === 3; // nothing works yet, so keep saying so
  $('setup-hide').onclick = () => {
    try { localStorage.setItem('wp_setup', missing.join()); } catch { /* storage blocked */ }
    $('setup').hidden = true;
  };
}

function openHome() {
  paintSetup();
  loadHistory();
  loadHomeChannels();
}
function paintHome() {
  $('home-empty').hidden = ['history', 'queue', 'favs', 'recent'].some((id) => $(id).children.length);
}

async function loadHistory() {
  const current = home.req();
  try {
    const list = await api('/api/history');
    if (!current()) return;
    home.history = list;
    paintHistory();
  } catch (e) { if (current()) report(e); }
}
function paintHistory() {
  const shown = home.all ? home.history : home.history.slice(0, 4);
  $('history').replaceChildren(...shown.map((h) => {
    const left = h.duration ? `${clock(h.duration - h.position)} left` : clock(h.position);
    const b = el('button', { type: 'button', className: 'row-main' },
      el('span', { className: 'thumb' }, image(h.poster)),
      el('span', { className: 'row-text' }, el('span', { className: 'name' }, h.title),
        el('span', { className: 'dim' }, h.next ? 'Next episode' : left),
        h.next || !h.duration ? null : bar(h.position / h.duration)));
    b.addEventListener('click', () => busy(b, 'Finding a stream…', () => post('/api/history/resume', { key: h.key })));
    const x = iconButton('x', `Remove ${h.title} from continue watching`, async () => {
      try { await post('/api/history/remove', { key: h.key }); await loadHistory(); } catch (e) { report(e); }
    });
    return el('li', {}, b, x);
  }));
  $('home-history').hidden = !home.history.length;
  $('history-more').hidden = home.all || home.history.length <= 4;
  paintHome();
}
$('history-more').addEventListener('click', () => { home.all = true; paintHistory(); });

async function loadHomeChannels() {
  if (!me.xtream.signedIn) {
    for (const id of ['favs', 'recent']) { $(id).replaceChildren(); $('home-' + id).hidden = true; }
    return paintHome();
  }
  try {
    const [favs, recent] = await Promise.all([api('/api/live/channels?fav=1'), api('/api/live/recent')]);
    const starred = new Set(favs.map((c) => c.id));
    const rest = recent.filter((c) => !starred.has(c.id));
    $('favs').replaceChildren(...favs.map((c) => channelRow({ ...c, fav: true })));
    $('recent').replaceChildren(...rest.map(channelRow));
    $('home-favs').hidden = !favs.length;
    $('home-recent').hidden = !rest.length;
    paintHome();
  } catch (e) { report(e); }
}

function bar(fraction) {
  const fill = el('i');
  fill.style.width = `${Math.min(100, Math.max(0, fraction * 100))}%`;
  return el('span', { className: 'bar' }, fill);
}
/** Keep a button from being pressed twice, and say what is going on. */
async function busy(btn, text, work) {
  btn.disabled = true;
  if (text) toast(text, true);
  try { await work(); } catch (e) { report(e); }
  btn.disabled = false;
}

// ---- queue: rows are kept between updates so focus and drags survive
const queueRows = new Map();
let drag = null;

function renderQueue(list) {
  if (drag) { drag.after = list; return; }
  const ul = $('queue');
  const focused = document.activeElement;
  const ids = new Set(list.map((q) => q.qid));
  for (const [id, li] of queueRows) if (!ids.has(id)) { li.remove(); queueRows.delete(id); }
  list.forEach((q, i) => {
    if (!queueRows.has(q.qid)) queueRows.set(q.qid, queueRow(q));
    const li = queueRows.get(q.qid);
    if (ul.children[i] !== li) ul.insertBefore(li, ul.children[i] || null);
    li.querySelector('.q-up').disabled = i === 0;
    li.querySelector('.q-down').disabled = i === list.length - 1;
  });
  if (ul.contains(focused)) {
    const row = focused.closest('li');
    (focused.disabled ? row.querySelector('.q-move:not(:disabled)') || focused : focused).focus();
  }
  $('home-queue').hidden = !list.length;
  paintHome();
}
const queueIndex = (li) => [...$('queue').children].indexOf(li);
const moveQueue = (qid, to) => post('/api/queue/move', { qid, to }).catch(report);

function queueRow(q) {
  const move = (d) => () => moveQueue(q.qid, queueIndex(li) + d);
  const grip = el('span', { className: 'grip' }, icon('grip'));
  const li = el('li', {}, grip,
    el('span', { className: 'row-text' }, el('span', { className: 'name' }, q.title)),
    iconButton('up', `Move ${q.title} up`, move(-1), 'round quiet q-move q-up'),
    iconButton('down', `Move ${q.title} down`, move(1), 'round quiet q-move q-down'),
    iconButton('x', `Remove ${q.title} from the queue`, () => post('/api/queue/remove', { qid: q.qid }).catch(report)));
  grip.addEventListener('pointerdown', (e) => {
    if (e.button || drag) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    drag = { from: queueIndex(li), to: queueIndex(li), y: e.pageY, h: li.offsetHeight + 6, after: null };
    li.classList.add('dragging');
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag || !li.classList.contains('dragging')) return;
    const rows = [...$('queue').children];
    const dy = Math.min((rows.length - 1 - drag.from) * drag.h, Math.max(-drag.from * drag.h, e.pageY - drag.y));
    drag.to = drag.from + Math.round(dy / drag.h);
    rows.forEach((r, i) => {
      const shift = r === li ? dy : i > drag.from && i <= drag.to ? -drag.h : i < drag.from && i >= drag.to ? drag.h : 0;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  });
  const drop = (ok) => () => {
    if (!drag || !li.classList.contains('dragging')) return;
    const { from, to, after } = drag;
    drag = null;
    li.classList.remove('dragging');
    for (const r of $('queue').children) r.style.transform = '';
    if (after) renderQueue(after);
    if (!ok || to === from || !li.isConnected) return;
    const others = [...$('queue').children].filter((r) => r !== li);
    $('queue').insertBefore(li, others[to] || null); // show it at once; the server's answer confirms it
    moveQueue(q.qid, to);
  };
  grip.addEventListener('pointerup', drop(true));
  grip.addEventListener('pointercancel', drop(false));
  return li;
}
$('queue-clear').addEventListener('click', () => {
  if (confirm('Clear everything that is up next?')) post('/api/queue/clear').catch(report);
});
const enqueue = (btn, body) => busy(btn, '', async () => {
  await post('/api/queue/add', body);
  toast(`Added to the queue: ${body.title}`, true);
});

// ---------------------------------------------------------------- live TV
const live = { loaded: false, req: latest() };

function openLive() {
  const x = me.xtream;
  $('xt-form').hidden = x.signedIn || !x.configured;
  $('live-body').hidden = !x.signedIn && x.configured;
  $('xt-settings').hidden = !x.configured;
  if (document.activeElement !== $('ua')) paintAgent();
  if (!x.configured) {
    $('live-note').textContent = 'Live TV needs your own Xtream server. Set XTREAM_URL in .env, then run docker compose up -d.';
    document.querySelector('#live .filters').hidden = true;
    document.querySelector('#live .account').hidden = true;
    return;
  }
  if (!x.signedIn || live.loaded) return;
  live.loaded = true;
  $('xt-who').textContent = `Signed in as ${x.username}.`;
  $('live-q').value = '';
  const base = [['', 'All categories'], [FAV, 'Favourites']];
  options($('live-cat'), base);
  api('/api/live/categories').then((cats) => {
    const was = $('live-cat').value;
    options($('live-cat'), [...base, ...cats.map((c) => [c.id, c.name])]);
    $('live-cat').value = was;
  }).catch(report);
  loadChannels();
}
const FAV = '*fav';

async function loadChannels() {
  const current = live.req();
  const cat = $('live-cat').value;
  $('live-note').textContent = 'Loading channels…';
  try {
    const list = await api(`/api/live/channels?${new URLSearchParams({ ...(cat === FAV ? { fav: 1 } : { cat }), q: $('live-q').value.trim() })}`);
    if (!current()) return;
    $('live-note').textContent = !list.length ? (cat === FAV ? 'No favourites here. Tap the star next to a channel to add one.' : 'No channels match.')
      : list.length >= 300 ? 'Showing the first 300. Search or pick a category to narrow it down.' : '';
    $('channels').replaceChildren(...list.map((c) => channelRow(cat === FAV ? { ...c, fav: true } : c)));
  } catch (e) {
    if (!current() || e.quiet) return;
    live.loaded = false; // reopening the tab retries
    $('channels').replaceChildren();
    $('live-note').textContent = e.message;
  }
}
$('live-q').addEventListener('input', debounce(loadChannels, 250));
$('live-cat').addEventListener('change', loadChannels);

function channelRow(c) {
  const epg = el('span', { className: 'epg' });
  const b = el('button', { type: 'button', className: 'row-main' },
    el('span', { className: 'logo' }, image(c.logo)),
    el('span', { className: 'row-text' }, el('span', { className: 'name' }, c.name), epg));
  b.addEventListener('click', () => play(b, { kind: 'live', id: c.id }));
  let fav = !!c.fav;
  const star = iconButton('star', '', async () => {
    const want = !fav;
    paint(want);
    try { await post('/api/live/favourite', { id: c.id, on: want }); } catch (e) { paint(!want); report(e); }
  }, 'round quiet star');
  const paint = (on) => {
    fav = on;
    star.setAttribute('aria-pressed', on);
    star.setAttribute('aria-label', `Favourite ${c.name}`);
  };
  paint(fav);
  const li = el('li', {}, b, star);
  li.epg = { id: c.id, box: epg };
  guide.watch(li);
  return li;
}

/** Programme guide, asked for only while a channel is on screen. */
const guide = (() => {
  const data = new Map(); // id -> { list, at }
  const visible = new Set();
  const asked = new Set();
  const FRESH = 10 * 60e3;
  const time = (s) => new Date(s * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  function paint(li) {
    const hit = data.get(li.epg.id);
    const now = serverNow() / 1000;
    const list = hit ? hit.list.filter((p) => p.end > now) : [];
    const [a, b] = list;
    const on = a && a.start <= now ? a : null;
    const next = on ? b : a;
    li.epg.box.replaceChildren(...[
      on && el('span', { className: 'dim' }, on.title),
      on && bar((now - on.start) / (on.end - on.start)),
      next && el('span', { className: 'dim later' }, `${time(next.start)} ${next.title}`),
    ].filter(Boolean));
  }
  const load = debounce(async () => {
    const want = [...new Set([...visible].map((li) => li.epg.id))]
      .filter((id) => !asked.has(id) && !(data.has(id) && Date.now() - data.get(id).at < FRESH));
    for (let i = 0; i < want.length; i += 20) {
      const ids = want.slice(i, i + 20);
      ids.forEach((id) => asked.add(id));
      api(`/api/live/guide?ids=${ids.map(encodeURIComponent).join(',')}`).then((r) => {
        for (const id of ids) data.set(id, { list: r[id] || [], at: Date.now() });
        for (const li of visible) if (ids.includes(li.epg.id)) paint(li);
      }, () => { /* the guide is an extra: channels work without it */ })
        .finally(() => ids.forEach((id) => asked.delete(id)));
    }
  }, 300);
  const seen = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) { visible.add(target); paint(target); } else visible.delete(target);
    }
    load();
  }, { rootMargin: '100px' });
  setInterval(() => {
    for (const li of visible) if (li.isConnected) paint(li); else { visible.delete(li); seen.unobserve(li); }
    load();
  }, 60000);
  return { watch: (li) => seen.observe(li) };
})();

form('xt-form', 'xt-error', async () => {
  await post('/api/xtream/login', { username: $('xt-user').value.trim(), password: $('xt-pass').value });
  $('xt-pass').value = '';
  me = await api('/api/me');
  openLive();
});
function paintAgent() {
  const x = me.xtream;
  $('ua').value = x.userAgent || x.defaultUserAgent || '';
  $('ua').placeholder = x.defaultUserAgent || '';
  $('ua-error').textContent = '';
  $('ua-reset').disabled = $('ua').value === (x.defaultUserAgent || '');
}
async function saveAgent(userAgent) {
  await post('/api/xtream/useragent', { userAgent });
  me = await api('/api/me');
  paintAgent();
  toast(userAgent ? 'User agent saved' : 'User agent reset to default', true);
}
form('ua-form', 'ua-error', () => saveAgent($('ua').value.trim()));
$('ua-reset').addEventListener('click', () => {
  saveAgent('').catch((e) => { if (!e.quiet) $('ua-error').textContent = e.message; });
});
$('xt-logout').addEventListener('click', async () => {
  try {
    await post('/api/xtream/logout');
    me = await api('/api/me');
  } catch (e) { return report(e); }
  live.loaded = false;
  live.req();
  $('channels').replaceChildren();
  openLive();
});

const play = (btn, body) => busy(btn, '', () => post('/api/play', body));

// ---------------------------------------------------------------- movies & TV
const vod = { loaded: false, catalogs: [], shown: new Set(), skip: 0, req: latest(), detail: latest(), streams: latest(), scroll: 0 };

async function openVod() {
  if (vod.loaded) return;
  vod.loaded = true;
  $('vod-note').textContent = 'Loading catalogs…';
  try {
    vod.catalogs = (await api('/api/catalogs')).filter((c) => c.browsable);
    options($('vod-cat'), vod.catalogs.map((c) => [c.key, c.name]));
    pickCatalog();
  } catch (e) {
    vod.loaded = false;
    if (!e.quiet) $('vod-note').textContent = e.message;
  }
}
const catalog = () => vod.catalogs.find((c) => c.key === $('vod-cat').value);

function pickCatalog() {
  const c = catalog();
  const genres = c ? c.genres : [];
  options($('vod-genre'), [...(c && c.genreRequired ? [] : [['', 'All genres']]), ...genres.map((g) => [g, g])]);
  $('vod-genre').hidden = !genres.length;
  $('vod-q').value = '';
  loadGrid(false);
}

async function loadGrid(append) {
  const current = vod.req();
  const q = $('vod-q').value.trim();
  const c = catalog();
  if (!append) {
    vod.skip = 0;
    vod.shown.clear();
    $('grid').replaceChildren();
  }
  $('more').hidden = true;
  if (!q && !c) { $('vod-note').textContent = 'Nothing to browse. Search instead.'; return; }
  $('vod-note').textContent = q ? 'Searching…' : 'Loading…';
  try {
    const items = await api(q ? `/api/search?${new URLSearchParams({ q })}`
      : `/api/catalog?${new URLSearchParams({ key: c.key, genre: $('vod-genre').value, skip: vod.skip })}`);
    if (!current()) return;
    vod.skip += items.length;
    const fresh = items.filter((m) => {
      const k = `${m.type}|${m.id}`;
      return !vod.shown.has(k) && vod.shown.add(k);
    });
    $('grid').append(...fresh.map(card));
    $('vod-note').textContent = vod.shown.size ? '' : 'Nothing found.';
    $('more').hidden = !!q || !c.skip || !fresh.length;
  } catch (e) {
    if (!current() || e.quiet) return;
    $('vod-note').textContent = e.message;
    $('more').hidden = !append;
  }
}

function card(m) {
  const b = el('button', { type: 'button' },
    el('span', { className: 'poster' }, image(m.poster)),
    el('span', { className: 'name' }, m.name),
    el('span', { className: 'dim' }, m.year));
  b.addEventListener('click', () => openDetail(m));
  return el('li', {}, b);
}
$('vod-cat').addEventListener('change', pickCatalog);
$('vod-genre').addEventListener('change', () => { $('vod-q').value = ''; loadGrid(false); });
$('vod-q').addEventListener('input', debounce(() => loadGrid(false), 400));
$('more').addEventListener('click', () => loadGrid(true));

// The phone's back button should close a title, not leave the page.
function closeDetail() {
  if ($('detail').hidden) return;
  vod.detail();
  vod.streams();
  $('detail').hidden = true;
  $('browse').hidden = false;
  window.scrollTo(0, vod.scroll);
}
window.addEventListener('popstate', closeDetail);

async function openDetail(item) {
  const current = vod.detail();
  vod.scroll = window.scrollY;
  history.pushState({ detail: true }, '');
  $('browse').hidden = true;
  $('detail').hidden = false;
  window.scrollTo(0, 0);
  const back = el('button', { type: 'button' }, 'Back to list');
  back.addEventListener('click', () => history.back());
  const note = el('p', { className: 'note', role: 'status' }, 'Loading details…');
  $('detail').replaceChildren(back, el('div', { className: 'head' }, el('h2', {}, item.name)), note);
  back.focus({ preventScroll: true });
  api('/api/history').then((h) => { home.history = h; }, () => {}); // so we can offer to resume
  let m;
  try { m = await api(`/api/meta?${new URLSearchParams({ type: item.type, id: item.id })}`); } catch (e) {
    if (current()) note.textContent = e.message;
    return;
  }
  if (!current()) return;

  const poster = m.poster || item.poster;
  const name = m.name || item.name;
  const film = !m.videos.length;
  const base = { kind: 'vod', type: m.type, metaId: m.id, poster, showTitle: film ? '' : name };
  const queueFilm = el('button', { type: 'button' }, 'Add to queue');
  queueFilm.addEventListener('click', () => enqueue(queueFilm, { ...base, videoId: m.videoId, title: name }));
  const text = el('p', { className: 'about' }, m.description);
  const info = el('div', { className: 'head' },
    el('span', { className: 'poster' }, image(poster)),
    el('div', {}, el('h2', {}, name),
      el('p', { className: 'dim' }, [m.year, m.runtime].filter(Boolean).join(' · ')),
      text, film ? queueFilm : null));
  text.addEventListener('click', () => text.classList.toggle('open'));
  const streams = el('div');

  if (film) {
    $('detail').replaceChildren(back, info, streams);
    loadStreams(streams, { ...base, videoId: m.videoId, title: name });
    return;
  }

  const seasons = [...new Set(m.videos.map((v) => v.season))].sort((a, b) => (a === 0) - (b === 0) || a - b);
  const pick = el('select', { id: 'season' }, ...seasons.map((s) => new Option(s === 0 ? 'Specials' : `Season ${s}`, s)));
  const episodes = el('ul', { className: 'episodes' });
  const showSeason = () => {
    vod.streams();
    streams.replaceChildren();
    episodes.replaceChildren(...m.videos.filter((v) => String(v.season) === pick.value).map((v) => {
      const body = {
        ...base, videoId: v.id, season: v.season, episode: v.episode,
        title: `${name} S${v.season}E${v.episode}${v.title ? ` · ${v.title}` : ''}`,
      };
      const b = el('button', { type: 'button', className: 'row-main', 'aria-pressed': 'false' }, `${v.episode}. ${v.title || `Episode ${v.episode}`}`);
      b.addEventListener('click', () => {
        for (const x of episodes.querySelectorAll('.row-main')) x.setAttribute('aria-pressed', x === b);
        loadStreams(streams, body);
        streams.scrollIntoView({ block: 'start', behavior: 'smooth' });
      });
      const add = iconButton('plus', `Add episode ${v.episode} to the queue`, () => enqueue(add, body));
      return el('li', {}, b, add);
    }));
    episodes.scrollTop = 0;
  };
  pick.addEventListener('change', showSeason);
  $('detail').replaceChildren(back, info, el('label', { htmlFor: 'season' }, 'Season'), pick, episodes, streams);
  showSeason();
}

const RES = { '2160p': 4, '1080p': 3, '720p': 2, '480p': 1 };
const SORTS = {
  addon: ['Best match', null],
  res: ['Highest resolution', (a, b) => (RES[b.tags.res] || 0) - (RES[a.tags.res] || 0)],
  small: ['Smallest file', (a, b) => (a.tags.sizeBytes || Infinity) - (b.tags.sizeBytes || Infinity) || 0],
};
const size = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

async function loadStreams(box, body) {
  const current = vod.streams();
  const note = el('p', { className: 'note', role: 'status' }, 'Finding streams. This can take up to a minute…');
  box.replaceChildren(el('h3', {}, 'Choose a stream'), note);
  let r;
  try { r = await api(`/api/streams?${new URLSearchParams({ type: body.type, id: body.videoId })}`); } catch (e) {
    if (!current()) return;
    note.textContent = e.message;
    const again = el('button', { type: 'button' }, 'Try again');
    again.addEventListener('click', () => loadStreams(box, body));
    box.append(again);
    return;
  }
  if (!current()) return;
  const skipped = r.skipped ? `${r.skipped} hidden because ${r.skipped === 1 ? "it isn't a direct link" : "they aren't direct links"}. ` : '';
  if (!r.streams.length) { note.textContent = `No playable streams found. ${skipped}`; return; }

  const all = r.streams.map((s) => ({ ...s, tags: s.tags || {} }));
  const direct = all.filter((s) => s.tags.direct === true);
  const only = el('input', { type: 'checkbox', checked: direct.length > 0 && pref.get('direct', '1') === '1', disabled: !direct.length });
  const sort = el('select', { 'aria-label': 'Sort streams' }, ...Object.entries(SORTS).map(([v, [t]]) => new Option(t, v)));
  sort.value = pref.get('sort', 'addon');
  if (!sort.value) sort.value = 'addon';
  const was = home.history.find((h) => h.videoId === body.videoId && !h.next && h.position > 60);
  const resume = was && el('input', { type: 'checkbox', checked: true });
  const list = el('ul', { className: 'streams' });

  const paint = () => {
    const rows = [...(only.checked ? direct : all)];
    if (SORTS[sort.value][1]) rows.sort(SORTS[sort.value][1]);
    note.textContent = skipped + (only.checked && rows.length < all.length
      ? `Showing ${rows.length} of ${all.length}. The rest need converting, which works the server harder.`
      : direct.length ? '' : 'None of these are known to play without converting, so they may take longer to start.');
    list.replaceChildren(...rows.map((s) => {
      const t = s.tags;
      const badges = [t.res, t.codec && { h264: 'H.264', hevc: 'HEVC', av1: 'AV1' }[t.codec], t.hdr && 'HDR', t.sizeBytes && size(t.sizeBytes)]
        .filter(Boolean).map((x) => el('span', { className: 'badge' }, x));
      if (t.direct === true) badges.unshift(el('span', { className: 'badge good' }, 'Plays directly'));
      if (t.direct === false) badges.unshift(el('span', { className: 'badge' }, 'Needs converting'));
      const b = el('button', { type: 'button', className: 'row-main' },
        el('span', { className: 'badges' }, ...badges),
        el('span', { className: 'name' }, s.name), el('span', { className: 'dim' }, s.detail));
      b.addEventListener('click', () => play(b, { ...body, handle: s.handle, ...(resume && resume.checked ? { startAt: was.position } : {}) }));
      const add = iconButton('plus', 'Add this stream to the queue', () => enqueue(add, { ...body, handle: s.handle }));
      return el('li', {}, b, add);
    }));
  };
  only.addEventListener('change', () => { pref.set('direct', only.checked ? '1' : '0'); paint(); });
  sort.addEventListener('change', () => { pref.set('sort', sort.value); paint(); });
  const check = (input, label) => el('label', { className: 'switch' }, input, el('span', {}, label));
  box.append(...[
    resume && check(resume, `Resume from ${clock(was.position)}`),
    el('div', { className: 'stream-tools' }, check(only, 'Plays directly'), sort), list].filter(Boolean));
  paint();
}

// ---------------------------------------------------------------- TVs
let tvs = [];
const tvRows = new Map();
const volRows = new Map();
$('tv-url').textContent = `${location.host}/tv`;
const loadTvs = () => api('/api/tvs').then((r) => renderTvs(r.tvs), report);

form('pair', 'pair-error', async () => {
  await post('/api/tvs/approve', { code: $('pair-code').value.replace(/\D/g, ''), name: $('pair-name').value.trim() });
  $('pair').reset();
  toast('TV added. Press OK on its remote to start.', true);
  await loadTvs();
});

/** Volume and mute for one TV. While being adjusted, updates from the server must not yank it back. */
function volumeControl(id) {
  let touched = 0;
  let muted = false;
  let name = '';
  const mute = el('button', { type: 'button', className: 'round' });
  const slider = el('input', { type: 'range', min: 0, max: 100, step: 5 });
  const value = el('span', { className: 'vol-value' });
  const hint = el('span', { className: 'dim' }, "Use the device's own volume buttons.");
  const box = el('div', { className: 'volume' }, mute, slider, value, hint);
  const paint = () => {
    setIcon(mute, muted ? 'muted' : 'sound', muted ? `Unmute ${name}` : `Mute ${name}`);
    mute.setAttribute('aria-pressed', muted);
    value.textContent = muted ? 'Muted' : `${slider.value}%`;
    slider.setAttribute('aria-label', `Volume for ${name}`);
  };
  const send = debounce(() => post('/api/tvs/volume', { id, volume: Number(slider.value), muted }).catch(report), 150);
  const changed = () => { touched = Date.now(); paint(); send(); };
  slider.addEventListener('input', () => { muted = false; changed(); });
  mute.addEventListener('click', () => { muted = !muted; changed(); });
  return {
    box,
    update(tv) {
      name = tv.name;
      const can = tv.canVolume !== false;
      slider.hidden = value.hidden = !can;
      hint.hidden = can;
      if (Date.now() - touched > 2000) { slider.value = tv.volume ?? 100; muted = !!tv.muted; }
      paint();
    },
  };
}

const TRIM_MAX = 2000;
function tvRow(id) {
  let tvName = '';
  const name = el('strong');
  const status = el('p', { className: 'dim' });
  const volume = volumeControl(id);
  const remove = el('button', { type: 'button', className: 'quiet' }, 'Remove');
  const rename = el('button', { type: 'button', className: 'quiet' }, 'Rename');
  const identify = el('button', { type: 'button', className: 'quiet' }, 'Identify');
  const label = el('label', { htmlFor: `trim-${id}` });
  const slider = el('input', { type: 'range', id: `trim-${id}`, min: -TRIM_MAX, max: TRIM_MAX, step: 10 });
  const less = el('button', { type: 'button' }, '−10');
  const more = el('button', { type: 'button' }, '+10');
  const summary = el('summary', {});
  const timing = el('details', {}, summary,
    el('p', { className: 'dim' }, 'If this room sounds behind the others, move it earlier.'), label, el('div', { className: 'trim' }, less, slider, more));
  const actions = el('div', { className: 'tv-actions' }, identify, rename, remove);
  const row = { li: el('li', {}, name, status, volume.box, timing, actions), busy: 0 };

  const paint = () => {
    const v = Number(slider.value);
    const text = v ? `${Math.abs(v)} ms ${v > 0 ? 'earlier' : 'later'}` : 'no adjustment';
    summary.textContent = v ? `Timing: ${text}` : 'Timing';
    label.textContent = `Sound and picture: ${text}`;
    slider.setAttribute('aria-valuetext', text);
  };
  const send = debounce(async () => {
    try { await post('/api/tvs/trim', { id, trimMs: Number(slider.value) }); } catch (e) { report(e); }
  }, 200);
  const touched = () => { row.busy = Date.now(); paint(); send(); };
  slider.addEventListener('input', touched);
  const nudge = (d) => () => { slider.value = Number(slider.value) + d; touched(); };
  less.addEventListener('click', nudge(-10));
  more.addEventListener('click', nudge(10));
  identify.addEventListener('click', () => busy(identify, '', () => post('/api/tvs/identify', { id })));
  rename.addEventListener('click', async () => {
    const to = (prompt('New name for this TV', tvName) || '').trim().slice(0, 40);
    if (!to || to === tvName) return;
    try { await post('/api/tvs/rename', { id, name: to }); await loadTvs(); } catch (e) { report(e); }
  });
  remove.addEventListener('click', async () => {
    if (!confirm(`Remove ${tvName}? It will need a new code to join again.`)) return;
    try { await post('/api/tvs/remove', { id }); await loadTvs(); } catch (e) { report(e); }
  });

  row.update = (tv) => {
    tvName = name.textContent = tv.name;
    identify.setAttribute('aria-label', `Identify ${tv.name}: show its name on its screen`);
    remove.setAttribute('aria-label', `Remove ${tv.name}`);
    rename.setAttribute('aria-label', `Rename ${tv.name}`);
    less.setAttribute('aria-label', `${tv.name}: 10 milliseconds later`);
    more.setAttribute('aria-label', `${tv.name}: 10 milliseconds earlier`);
    const r = tv.report;
    let text = 'Offline';
    if (tv.online) {
      text = 'Online';
      if (r && !r.ready) text += ', waiting for someone to press OK on it';
      else if (r && r.playing) {
        const d = Math.round(r.driftMs);
        text += Math.abs(d) < 50 ? ', in sync' : `, ${Math.abs(d)} ms ${d > 0 ? 'ahead' : 'behind'}`;
      } else if (r) text += ', not playing';
    }
    status.textContent = text;
    status.classList.toggle('online', !!tv.online);
    volume.update(tv);
    identify.hidden = !tv.online;
    // A signed-in browser that is only watching is not a paired TV: nothing to rename, trim or remove.
    timing.hidden = rename.hidden = remove.hidden = !!tv.viewer;
    volume.box.hidden = !tv.online || !!tv.viewer;
    if (Date.now() - row.busy > 3000) { slider.value = tv.trimMs || 0; paint(); }
  };
  return row;
}

function syncRows(map, ul, list, make) {
  const ids = new Set(list.map((t) => t.id));
  for (const [id, row] of map) if (!ids.has(id)) { row.li.remove(); map.delete(id); }
  for (const tv of list) {
    if (!map.has(tv.id)) {
      const row = make(tv.id);
      map.set(tv.id, row);
      ul.append(row.li);
    }
    map.get(tv.id).update(tv);
  }
}
function renderTvs(list) {
  tvs = list;
  syncRows(tvRows, $('tv-list'), tvs, tvRow);
  $('tvs-note').hidden = tvs.length > 0;
  const online = tvs.filter((t) => t.online && !t.viewer);
  syncRows(volRows, $('p-volume'), online, (id) => {
    const volume = volumeControl(id);
    const name = el('span', { className: 'vol-name' });
    return { li: el('li', {}, name, volume.box), update(tv) { name.textContent = tv.name; volume.update(tv); } };
  });
  $('f-volume').hidden = !online.length;
}

// ---------------------------------------------------------------- now playing
let st = null;
let party = {};
let behind = 0; // seconds behind the live edge when the last state arrived
let offset = 0; // server clock minus ours
let dragging = false;
let pendingSeek = 0; // hold the thumb where it was dropped until the server answers
let itemKey = '';

const serverNow = () => Date.now() + offset;
const position = (now) => st.base + st.anchorPos + (st.running ? Math.max(0, now - st.anchorAt) / 1000 : 0);
const LABEL = {
  starting: 'Starting…', playing: 'Playing', paused: 'Paused', buffering: 'Buffering…', ended: 'Finished', error: 'Stopped by an error',
};
const show = (id, on) => { $(id).hidden = !on; };

function setState(s, at, p, you) {
  st = s;
  const said = party.notice;
  party = p || {};
  if (party.notice && party.notice !== said) toast(party.notice);
  behind = s.edge - position(at);
  if (jumpTo === null) pendingSeek = 0;
  const has = s.status !== 'idle';
  const usable = !!s.sid && has && s.status !== 'error';
  const status = !has ? 'Choose a channel, movie or show.'
    : LABEL[s.status] + (s.live && usable ? (behind > 30 ? `, ${clock(behind)} behind live` : ', live') : '');
  $('now-title').textContent = $('p-title').textContent = has ? s.title : 'Nothing playing';
  $('now-status').textContent = s.error || status;
  $('now-status').classList.toggle('error', !!s.error);
  $('p-status').textContent = status;
  document.title = has ? `${s.title} · Watch party` : 'Watch party';
  show('p-error', s.error);
  $('p-error').textContent = s.error || '';

  for (const id of ['bar-toggle', 'bar-back', 'bar-fwd', 'now-line', 'p-transport']) show(id, usable);
  show('bar-open', true);
  const paused = s.status === 'paused';
  for (const id of ['toggle', 'bar-toggle']) {
    setIcon($(id), paused ? 'play' : 'pause', paused ? 'Play' : 'Pause');
    $(id).disabled = s.status === 'ended';
  }
  show('golive', s.live && usable && behind > 30);
  const queue = party.queue || [];
  show('next', !party.next && (queue.length || (s.item && s.item.episode != null && s.item.kind === 'vod')));
  show('stop', has);

  show('f-audio', usable && s.audio.length > 1);
  syncSelect($('audio'), [[null, s.audio.map((a) => [String(a.index), a.label])]], String(s.audioIndex));
  paintSubs(s, usable);
  paintSleep(s, has);
  $('set-auto').checked = !!party.autoNext;
  $('set-viewers').checked = !!party.viewerControl;
  paintSettings(you);
  if (!$('tvs').hidden) paintFlow();
  renderQueue(queue);
  paintNext();
  paintSeek();

  // What is playing changed, so "continue watching" and "recent" did too.
  const key = JSON.stringify([s.item && (s.item.videoId || s.item.id), s.title, has]);
  if (key !== itemKey) {
    const first = !itemKey;
    itemKey = key;
    if (!first && !$('home').hidden) setTimeout(() => { if (me && !$('home').hidden) openHome(); }, 1000);
  }
}

let langNames;
try { langNames = new Intl.DisplayNames(['en'], { type: 'language' }); } catch { /* old browser: show codes */ }
function langName(code) {
  if (!code || code === 'und') return 'Other';
  try { return (langNames && langNames.of(code)) || code; } catch { return code; }
}
function paintSubs(s, usable) {
  const subs = s.subs || [];
  show('f-subs', usable && subs.length);
  const groups = new Map();
  for (const x of subs) {
    const g = langName(x.lang);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push([x.id, x.kind === 'embedded' ? `${x.label} (in this file)` : x.label]);
  }
  syncSelect($('subs'), [[null, [['', 'Off']]], ...groups], s.subId || '');
  show('sub-timing', s.subId);
  const ms = s.subOffsetMs || 0;
  $('sub-text').textContent = ms ? `${Math.abs(ms) / 1000} s ${ms > 0 ? 'later' : 'earlier'}` : 'On time';
  show('sub-reset', ms);
}
const SLEEP = [15, 30, 45, 60, 90, 120];
function paintSleep(s, has) {
  show('f-sleep', has);
  const rows = [['0', 'Off'], ...SLEEP.map((m) => [String(m), `In ${m} minutes`])];
  if (!s.live) rows.push(['-1', 'When this ends']);
  let value = '0';
  if (party.sleepAtEnd) value = '-1';
  else if (party.sleepAt) {
    const left = Math.max(1, Math.ceil((party.sleepAt - serverNow()) / 60000));
    rows.unshift(['on', `Stops in ${left} min`]);
    value = 'on';
  }
  syncSelect($('sleep'), [[null, rows]], value);
}

for (const id of ['bar-next', 'panel-next']) {
  const text = el('span', {});
  $(id).append(text,
    el('button', { type: 'button', className: 'primary', onclick: () => control('next') }, 'Play now'),
    el('button', { type: 'button', onclick: () => control('cancelNext') }, 'Cancel'));
}
function paintNext() {
  const n = party.next;
  for (const id of ['bar-next', 'panel-next']) {
    show(id, n);
    if (n) $(id).firstChild.textContent = `Next in ${Math.max(0, Math.ceil((n.at - serverNow()) / 1000))} s: ${n.title}`;
  }
}

function range() {
  return st.live || !st.duration ? [st.windowStart, st.edge] : [0, st.duration];
}
function paintSeek() {
  if (!st || !st.sid) return;
  const [min, max] = range();
  const seek = $('seek');
  seek.min = Math.floor(min);
  seek.max = Math.max(Math.floor(min) + 1, Math.floor(max));
  const now = position(serverNow());
  if (!dragging && Date.now() > pendingSeek) seek.value = now;
  const v = Number(seek.value);
  $('t-pos').textContent = st.live ? `−${clock(max - v)}` : clock(v);
  $('t-end').textContent = st.live ? 'Live' : clock(max);
  seek.setAttribute('aria-valuetext', st.live ? `${clock(max - v)} behind live` : `${clock(v)} of ${clock(max)}`);
  $('now-line').firstElementChild.style.width = `${Math.min(100, Math.max(0, (now - min) / (max - min || 1) * 100))}%`;
}
setInterval(() => { paintSeek(); if (party.next) paintNext(); }, 500);

$('seek').addEventListener('input', () => { dragging = true; paintSeek(); });
$('seek').addEventListener('change', () => {
  dragging = false;
  pendingSeek = Date.now() + 3000;
  control('seek', Number($('seek').value));
});
// Taps in quick succession add up into one seek, whatever the server sends in between.
let jumpTo = null;
function jump(d) {
  const [min, max] = range();
  jumpTo = Math.min(max, Math.max(min, (jumpTo ?? position(serverNow())) + d));
  $('seek').value = jumpTo;
  pendingSeek = Date.now() + 1500;
  paintSeek();
  sendJump();
}
const sendJump = debounce(() => { control('seek', jumpTo); jumpTo = null; }, 300);
for (const b of document.querySelectorAll('[data-skip]')) b.addEventListener('click', () => jump(Number(b.dataset.skip)));
for (const id of ['toggle', 'bar-toggle']) $(id).addEventListener('click', () => control(st.status === 'paused' ? 'resume' : 'pause'));
$('golive').addEventListener('click', () => control('live'));
$('next').addEventListener('click', () => control('next'));
$('stop').addEventListener('click', () => control('stop'));
const picker = (id, act) => $(id).addEventListener('change', () => { delete $(id).dataset.sig; act($(id).value); });
picker('audio', (v) => control('audio', Number(v)));
picker('subs', (v) => control('subtitle', v || null));
picker('sleep', (v) => { if (v !== 'on') control('sleep', Number(v)); });
const shiftSubs = (d) => () => { st.subOffsetMs = (st.subOffsetMs || 0) + d; paintSubs(st, true); sendSubs(); };
const sendSubs = debounce(() => control('subOffset', st.subOffsetMs), 250);
$('sub-less').addEventListener('click', shiftSubs(-250));
$('sub-more').addEventListener('click', shiftSubs(250));
$('sub-reset').addEventListener('click', () => shiftSubs(-st.subOffsetMs)());
$('set-auto').addEventListener('change', (e) => control('setting', { autoNext: e.target.checked }));
$('set-viewers').addEventListener('change', (e) => control('setting', { viewerControl: e.target.checked }));

const openPanel = () => { if (st) $('panel').showModal(); };
$('expand').addEventListener('click', openPanel);
$('bar-open').addEventListener('click', openPanel);
$('p-close').addEventListener('click', () => $('panel').close());
$('panel').addEventListener('click', (e) => {
  if (e.target !== $('panel')) return; // a tap on the backdrop lands on the dialog itself
  const r = $('panel').getBoundingClientRect();
  if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) $('panel').close();
});

// ---------------------------------------------------------------- guests
const guests = { req: latest(), sig: '', timer: 0 };
const people = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** Only reachable at home: loopback, private ranges, Tailscale's range and names that only a local network knows. */
function isPrivate(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h.includes(':')) return h === '::1' || /^f[cd]|^fe[89ab]/.test(h);
  const ip = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (!ip) return !h.includes('.') || /\.(local|localhost|lan|home|internal|arpa)$/.test(h);
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b < 32)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b < 128);
}
const guestWarning = isPrivate(location.hostname)
  ? `Links made here start with ${location.host}, which only works on your own network. For friends elsewhere, open this page at its public HTTPS address first.`
  : location.protocol !== 'https:'
    ? "This page isn't using HTTPS, so a link sent from here could be read on the way. Set up HTTPS before inviting friends elsewhere." : '';
$('guest-warn').textContent = guestWarning;
$('guest-warn').hidden = !guestWarning;

function timeLeft(at) {
  const m = Math.max(1, Math.round((at - serverNow()) / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}
async function loadGuests() {
  const current = guests.req();
  try {
    const { links } = await api('/api/guests');
    if (current()) paintGuests(links);
  } catch (e) { if (current()) report(e); }
}
const guestAct = (path, body) => post(`/api/guests/${path}`, body).then(loadGuests, report);
function paintGuests(links) {
  const rows = links.map((l) => ({ ...l, left: timeLeft(l.expiresAt) }));
  const sig = JSON.stringify(rows);
  if (sig === guests.sig) return; // leave the list, and whatever is focused in it, alone
  guests.sig = sig;
  const focused = document.activeElement && document.activeElement.dataset.key;
  const btn = (key, text, label, onclick) => {
    const b = el('button', { type: 'button', className: 'quiet', onclick, 'aria-label': label }, text);
    b.dataset.key = key;
    return b;
  };
  $('guest-list').replaceChildren(...rows.map((l) => {
    const name = l.label || 'Guest link';
    return el('li', {},
      el('div', { className: 'block-head' },
        el('div', { className: 'row-text' }, el('strong', {}, name),
          el('span', { className: 'dim' }, `Ends in ${l.left} · ${l.people.length} of ${l.maxPeople} joined`)),
        btn(`r${l.id}`, 'End link', `End link ${name}`, () => {
          const n = l.people.length;
          if (confirm(`End “${name}”? ${n ? `${people(n)} will stop watching straight away.` : 'Nobody will be able to join with it.'}`)) guestAct('revoke', { id: l.id });
        })),
      el('ul', {}, ...l.people.map((p) => el('li', {},
        el('span', { className: `dot${p.online ? ' on' : ''}` }),
        el('span', { className: 'row-text' }, el('span', { className: 'name' }, p.name),
          el('span', { className: 'dim' }, (p.online ? 'Online' : 'Offline') + (p.muted ? ', muted in chat' : ''))),
        btn(`m${p.id}`, p.muted ? 'Unmute' : 'Mute', `${p.muted ? 'Unmute' : 'Mute'} ${p.name} in chat`, () => guestAct('mute', { guestId: p.id, on: !p.muted })),
        btn(`k${p.id}`, 'Remove', `Remove ${p.name}`, () => {
          if (confirm(`Remove ${p.name}? They will stop watching straight away.`)) guestAct('kick', { guestId: p.id });
        })))));
  }));
  if (focused) [...$('guest-list').querySelectorAll('button')].find((b) => b.dataset.key === focused)?.focus();
}
const closeLink = () => { $('guest-new').hidden = true; $('guest-link').value = ''; };
form('guest-form', 'guest-error', async () => {
  const r = await post('/api/guests/create', {
    label: $('guest-label').value.trim() || 'Friends', hours: Number($('guest-hours').value), maxPeople: Number($('guest-max').value),
  });
  $('guest-label').value = '';
  $('guest-link').value = location.origin + r.path;
  $('guest-new').hidden = false;
  $('guest-share').hidden = !navigator.share;
  $('guest-copy').classList.toggle('primary', !navigator.share);
  $('guest-new').scrollIntoView({ block: 'nearest' });
  (navigator.share ? $('guest-share') : $('guest-copy')).focus({ preventScroll: true });
  loadGuests();
});
$('guest-share').addEventListener('click', () => {
  navigator.share({ title: 'Watch party', text: 'Come and watch with me', url: $('guest-link').value })
    .catch((e) => { if (e.name !== 'AbortError') toast("Couldn't open sharing. Copy the link instead."); });
});
$('guest-copy').addEventListener('click', async () => {
  let ok = false;
  try { await navigator.clipboard.writeText($('guest-link').value); ok = true; } catch { // no clipboard over plain http
    $('guest-link').focus();
    $('guest-link').setSelectionRange(0, 9999);
    try { ok = document.execCommand('copy'); } catch { /* leave it selected */ }
  }
  toast(ok ? 'Link copied' : "Couldn't copy it. The link is selected, so copy it by hand.", ok);
});
$('guest-link').addEventListener('focus', (e) => e.target.select());
$('guest-done').addEventListener('click', closeLink);

// ---------------------------------------------------------------- chat
const REACTIONS = { heart: '❤️', laugh: '😂', wow: '😮', sad: '😢', fire: '🔥', clap: '👏', thumb: '👍', popcorn: '🍿' };
const ROLES = { admin: 'Host', tv: 'Screen', guest: 'Guest' };
const chat = { list: [], on: true, seen: Number(pref.get('chatSeen', '0')) || 0, last: '' };
const send = (m) => { const ok = !!ws && ws.readyState === 1; if (ok) ws.send(JSON.stringify(m)); return ok; };
const chatShown = () => !!me && !$('chat').hidden && !document.hidden;

function messageRow(m) {
  const at = new Date(m.at);
  const li = el('li', { className: m.mine ? 'mine' : '' },
    el('div', { className: 'msg' },
      el('p', { className: 'dim' }, el('b', {}, m.mine ? 'You' : m.name), m.mine ? '' : ` ${ROLES[m.role] || ''}`,
        ` · ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
      el('p', { className: 'said', dir: 'auto' }, m.text)),
    iconButton('x', `Delete message from ${m.mine ? 'you' : m.name}`, () => post('/api/chat/delete', { id: m.id }).catch(report)));
  li.dataset.id = m.id;
  return li;
}
const toEnd = () => { $('chat-list').scrollTop = $('chat-list').scrollHeight; };
function paintUnread() {
  if (chatShown() && chat.list.length) {
    chat.seen = Math.max(chat.seen, chat.list[chat.list.length - 1].at);
    pref.set('chatSeen', chat.seen);
  }
  const n = chat.list.filter((m) => !m.mine && m.at > chat.seen).length;
  $('unread').hidden = !n;
  $('unread').textContent = n > 99 ? '99+' : n;
  $('tab-chat').setAttribute('aria-label', n ? `Chat, ${n} unread` : 'Chat');
}
function paintChat() {
  $('chat-note').textContent = !chat.on ? 'Chat and reactions are off for everyone. You can turn them on in Chat settings.'
    : chat.list.length ? '' : 'No messages yet. Everyone watching can read and write here.';
  $('chat-list').hidden = !chat.list.length;
  $('chat-box').hidden = !chat.on;
  $('chat-clear').disabled = !chat.list.length;
  if (document.activeElement !== $('set-chat')) $('set-chat').checked = chat.on;
  paintUnread();
}
function onChat(m) {
  if (m.t === 'chats') {
    chat.on = m.on !== false;
    chat.list = m.list || [];
    $('chat-list').replaceChildren(...chat.list.map(messageRow));
    paintChat();
    toEnd();
  } else if (m.t === 'chat') {
    const box = $('chat-list');
    const atEnd = m.m.mine || box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    chat.list.push(m.m);
    box.append(messageRow(m.m));
    while (chat.list.length > 200) { chat.list.shift(); box.firstChild.remove(); }
    if (m.m.mine) $('chat-error').textContent = '';
    paintChat();
    if (atEnd) toEnd();
  } else if (m.t === 'chatGone') {
    const gone = new Set(m.ids);
    chat.list = chat.list.filter((x) => !gone.has(x.id));
    for (const li of [...$('chat-list').children]) if (gone.has(li.dataset.id)) li.remove();
    paintChat();
  } else if (m.t === 'chatNo') {
    $('chat-error').textContent = m.why || 'That was not sent.';
    if (!$('chat-text').value) $('chat-text').value = chat.last; // give the words back
  } else if (m.t === 'react' && REACTIONS[m.e] && chatShown()) {
    const s = el('span', {}, `${REACTIONS[m.e]} ${m.name}`);
    $('burst').append(s);
    while ($('burst').children.length > 4) $('burst').firstChild.remove();
    setTimeout(() => s.remove(), 4000);
  }
}
$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('chat-text').value.trim();
  if (!text) return;
  $('chat-error').textContent = '';
  if (!send({ t: 'chat', text })) { $('chat-error').textContent = 'Not connected. Try again in a moment.'; return; }
  chat.last = text;
  $('chat-text').value = '';
});
$('reacts').append(...Object.entries(REACTIONS).map(([e, face]) => el('button', {
  type: 'button', 'aria-label': `React with ${e === 'thumb' ? 'thumbs up' : e}`, onclick: () => send({ t: 'react', e }),
}, face)));
$('chat-clear').addEventListener('click', () => {
  if (confirm('Clear all messages for everyone?')) post('/api/chat/clear').catch(report);
});
$('set-chat').addEventListener('change', (e) => control('setting', { chat: e.target.checked }));
form('host-form', 'host-error', async () => {
  await post('/api/control', { action: 'setting', value: { hostName: $('host-name').value.trim() } });
  $('host-name').blur();
  toast('Name saved', true);
});
function paintSettings(you) {
  const name = party.hostName ?? (you && you.name);
  if (name && document.activeElement !== $('host-name')) $('host-name').value = name;
  if (typeof party.chat === 'boolean' && party.chat !== chat.on) { chat.on = party.chat; paintChat(); }
  $('set-low').checked = party.dataSaver !== false;
  $('low-text').textContent = party.dataSaver === false ? 'Everyone gets full quality.'
    : { starting: 'Starting now…', ready: 'Running now.', slow: 'Too slow for this server right now, so everyone gets full quality.' }[st.low]
      || 'A smaller picture for slow connections, made only when someone picks it.';
}
$('set-low').addEventListener('change', (e) => control('setting', { dataSaver: e.target.checked }));

// ---------------------------------------------------------------- connection
Object.assign(PATHS, {
  server: 'M4 4h16v7H4zM4 13h16v7H4zM8 7.5h.01M8 16.5h.01M12 7.5h4M12 16.5h4',
  admin: 'M5 5h14v10H5zM2 19h20', guest: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20.5a7.5 7.5 0 0115 0', idle: 'M4 12h16',
  phone: 'M7 2.5h10v19H7zM11 18.5h2',
});
const personIcon = (p) => p.role === 'guest' ? 'guest' : p.phone ? 'phone' : p.role === 'admin' ? 'admin' : 'tv';
let net = null;
let netOn = false;
const netNodes = new Map(); // id -> card and wire, with where it is (cur) and where it is going (to)
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const RECENT = 20000; // video arrives in pieces: a quiet moment is not a disconnection

function speed(bps) {
  if (bps == null) return 'Unknown';
  if (bps < 1000) return '0 Mbps';
  if (bps < 1e5) return `${Math.round(bps / 1000)} kbps`;
  return `${(bps / 1e6).toFixed(bps < 9.95e6 ? 1 : 0)} Mbps`;
}
function bytes(n) {
  if (n == null) return 'unknown';
  const i = n < 1e6 ? 1 : n < 1e9 ? 2 : n < 1e12 ? 3 : 4;
  const v = n / 1000 ** i;
  return `${v.toFixed(v < 9.95 && i > 1 ? 1 : 0)} ${['', 'KB', 'MB', 'GB', 'TB'][i]}`;
}
const svg = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
};

/** Ask for figures only while somebody can see them. */
function syncNet() {
  const want = !!me && !$('tvs').hidden && !document.hidden;
  if (want === netOn) return;
  if (send({ t: 'net', on: want })) netOn = want;
}

function flowNode(id, kind) {
  const face = el('span', { className: 'face' });
  const name = el('b');
  const note = el('span', { className: 'note' });
  const card = el('div', { className: `node ${kind}` }, face, el('span', { className: 'words' }, name, note));
  const wire = svg('g', { class: `wire ${kind === 'source' ? 'in' : 'out'}` }, svg('path', { class: 'track' }), svg('path', { class: 'dots' }));
  $('flow').append(card);
  if (kind !== 'server') $('wires').append(wire);
  const n = { id, kind, card, wire, face, name, note, cur: null, to: null, offset: 0, pace: 0, seen: 0, width: 1.5 };
  netNodes.set(id, n);
  return n;
}
function setNode(n, icn, name, note) {
  if (n.face.dataset.icon !== icn) { n.face.dataset.icon = icn; n.face.replaceChildren(icon(icn)); }
  if (n.name.textContent !== name) n.name.textContent = name;
  if (n.note.textContent !== note) n.note.textContent = note;
}
/** Weight and pace follow the real speed, on a scale where 1 and 40 Mbps both still read well. */
function setTraffic(n, bps, narrow) {
  const now = Date.now();
  if (bps == null) n.seen = 0;
  else if (bps >= 5e4) n.seen = now; // less than that is only the page keeping in touch
  const flowing = now - n.seen < RECENT;
  const level = flowing ? Math.log2(1 + Math.max(bps || 0, 1e5) / 1e6) : 0;
  n.width = Math.min(narrow && n.kind !== 'source' ? 3.5 : 7, 1.5 + level * (narrow ? 0.6 : 0.9));
  n.pace = flowing ? Math.min(190, 22 + 30 * level) : 0;
  n.wire.classList.toggle('flowing', flowing);
  n.wire.style.strokeWidth = `${n.width}px`;
  n.wire.style.setProperty('--w', `${n.width}px`);
}

let shownIds = [];
/** The busiest eight, without two close ones swapping places at every sample. Order on screen never changes. */
function pickPeople(list) {
  const was = new Set(shownIds);
  const top = new Set([...list].sort((a, b) => b.bps * (was.has(b.id) ? 1.5 : 1) - a.bps * (was.has(a.id) ? 1.5 : 1)).slice(0, 8).map((p) => p.id));
  // Whoever leaves is replaced by a newcomer, or by the last card, so everyone else stays put.
  const fresh = list.filter((p) => top.has(p.id) && !was.has(p.id)).map((p) => p.id);
  const next = shownIds.map((id) => (top.has(id) ? id : fresh.shift()));
  next.push(...fresh);
  for (let i = 0; i < next.length; i++) while (i < next.length && !next[i]) { const last = next.pop(); if (i < next.length) next[i] = last; }
  shownIds = next;
  const byId = new Map(list.map((p) => [p.id, p]));
  return shownIds.map((id) => byId.get(id));
}

function paintFlow() {
  const W = $('flow').clientWidth;
  if (!W || !st) return;
  const narrow = W < 640;
  const all = net ? net.people : [];
  const idle = !st.sid || ['idle', 'error', 'ended'].includes(st.status);
  const item = st.item && st.item.kind;
  const isLive = item ? item === 'live' : st.live;

  const src = netNodes.get('source') || flowNode('source', 'source');
  const srv = netNodes.get('server') || flowNode('server', 'server');
  const inBps = net ? net.in.bps : 0;
  const machine = net && net.in.scope === 'machine';
  setNode(src, idle ? 'idle' : isLive ? 'live' : 'film', idle ? 'Nothing playing' : isLive ? 'Live TV' : 'Films & TV',
    !net ? 'Measuring…' : inBps == null ? (idle ? '' : 'Speed unknown') : speed(inBps) + (machine ? ' (machine)' : ''));
  src.card.classList.toggle('off', idle);
  setTraffic(src, idle ? 0 : inBps, narrow);
  if (idle) { src.pace = 0; src.seen = 0; src.wire.classList.remove('flowing'); }
  setNode(srv, 'server', 'Your server', idle ? 'Ready' : st.mode === 'copy' ? 'Playing directly' : st.mode ? 'Converting the video' : 'Starting…');
  if (!srv.extra) srv.name.parentNode.append(srv.extra = el('span', { className: 'extra' }));
  srv.extra.textContent = { starting: '+ data saver starting', ready: '+ data saver version', slow: 'Data saver too slow' }[st.low] || '';

  const seen = new Set(['source', 'server']);
  const cards = pickPeople(all).map((p) => {
    const n = netNodes.get(p.id) || flowNode(p.id, 'person');
    setNode(n, personIcon(p), p.name, speed(p.bps));
    n.wire.classList.toggle('low', !!p.low);
    n.card.classList.toggle('low', !!p.low);
    setTraffic(n, p.bps, narrow);
    return n;
  });
  const rest = all.filter((p) => !shownIds.includes(p.id));
  if (rest.length) {
    const n = netNodes.get('+more') || flowNode('+more', 'person more');
    const bps = rest.reduce((s, p) => s + p.bps, 0);
    setNode(n, 'plus', `${rest.length} more`, speed(bps));
    setTraffic(n, bps, narrow);
    cards.push(n);
  }
  if (net && !all.length) {
    const n = netNodes.get('+none') || flowNode('+none', 'person none');
    setNode(n, 'tv', 'Nobody connected', 'Open /tv on a screen');
    cards.push(n);
  }
  for (const n of cards) seen.add(n.id);

  const H = layoutFlow(W, narrow, src, srv, cards);
  $('flow').style.height = `${H}px`;
  for (const n of netNodes.values()) {
    if (!seen.has(n.id)) n.to = { ...n.to, a: 0 };
    // A newcomer fades in where it belongs instead of flying across the picture.
    if (!n.cur || (n.cur.a < 0.02 && n.to.a)) n.cur = { ...n.to, a: n.kind === 'source' || n.kind === 'server' ? 1 : 0 };
  }
  wake();
}

function layoutFlow(W, narrow, src, srv, cards) {
  const n = cards.length;
  if (!narrow) {
    for (const c of cards) c.card.classList.remove('slim');
    const pw = 214; const ph = 52; const pitch = 62; const sw = 184; const cw = Math.min(240, W - 460); const ch = 96;
    const H = Math.max(190, n * pitch + 6);
    const mid = H / 2;
    src.to = { x: 0, y: mid - 32, w: sw, h: 64, a: 1 };
    srv.to = { x: (sw + W - pw - cw) / 2, y: mid - ch / 2, w: cw, h: ch, a: 1 };
    cards.forEach((c, i) => { c.to = { x: W - pw, y: mid + (i - (n - 1) / 2) * pitch - ph / 2, w: pw, h: ph, side: 0, lane: (i - (n - 1) / 2) * Math.min(8, 60 / n), a: 1 }; });
    return H;
  }
  const sw = Math.min(210, W); const sh = 58; const gap = 46; const ch = 88; const cw = Math.min(236, W);
  src.to = { x: (W - sw) / 2, y: 0, w: sw, h: sh, a: 1 };
  srv.to = { x: (W - cw) / 2, y: sh + gap, w: cw, h: ch, a: 1 };
  const top = sh + gap + ch;
  if (n === 1) {
    cards[0].card.classList.remove('slim');
    cards[0].to = { x: (W - cw) / 2, y: top + gap, w: cw, h: 54, side: 0, lane: 0, a: 1 };
    return top + gap + 58;
  }
  // Two columns with one bundle of lines between them. The outermost line leaves first, so none ever cross.
  const lane = n > 6 && W < 300 ? 4 : 5; const left = Math.ceil(n / 2); const right = n - left;
  const half = Math.max(10, left * lane) + 10;
  const pw = W / 2 - half; const pitch = 62;
  cards.forEach((c, i) => {
    c.card.classList.add('slim');
    const side = i % 2 ? 1 : -1; const row = i >> 1;
    const k = (side < 0 ? left : right) - row - 0.5;
    c.to = { x: side < 0 ? 0 : W - pw, y: top + 26 + row * pitch, w: pw, h: 54, side, lane: side * k * lane, a: 1 };
  });
  return top + 26 + left * pitch - 4;
}

function wirePath(n, srv, narrow) {
  const c = n.cur; const s = srv.cur;
  if (n.kind === 'source') {
    return narrow ? `M${c.x + c.w / 2} ${c.y + c.h}V${s.y}` : `M${c.x + c.w} ${c.y + c.h / 2}H${s.x}`;
  }
  const cx = s.x + s.w / 2;
  if (!narrow) {
    const x1 = s.x + s.w; const y1 = s.y + s.h / 2 + c.lane; const y2 = c.y + c.h / 2; const m = (x1 + c.x) / 2;
    return `M${x1} ${y1}C${m} ${y1} ${m} ${y2} ${c.x} ${y2}`;
  }
  if (!c.side) return `M${cx} ${s.y + s.h}V${c.y}`;
  const x = cx + c.lane; const y = c.y + c.h / 2; const edge = c.side < 0 ? c.x + c.w : c.x;
  const r = Math.min(10, Math.abs(edge - x));
  return `M${x} ${s.y + s.h}V${y - r}Q${x} ${y} ${x + c.side * r} ${y}H${edge}`;
}

let flowSeen = false;
let frameId = 0;
let lastFrame = 0;
const wake = () => { if (!frameId) { lastFrame = 0; frameId = requestAnimationFrame(frame); } };
function frame(t) {
  frameId = 0;
  const srv = netNodes.get('server');
  if (!srv || !srv.cur || document.hidden || $('tvs').hidden) return;
  const dt = lastFrame ? Math.min(60, t - lastFrame) : 16;
  lastFrame = t;
  const narrow = $('flow').clientWidth < 640;
  const ease = calm.matches || !flowSeen ? 1 : 1 - Math.exp(-dt / 110);
  let moving = false;
  for (const n of netNodes.values()) {
    let changed = !n.drawn;
    for (const k of Object.keys(n.to)) {
      const d = n.to[k] - (n.cur[k] ?? n.to[k]);
      if (Math.abs(d) < (k === 'a' ? 0.01 : 0.3)) { if (n.cur[k] !== n.to[k]) { n.cur[k] = n.to[k]; changed = true; } } else { n.cur[k] += d * ease; changed = moving = true; }
    }
    if (n.to.a === 0 && n.cur.a === 0) { n.card.remove(); n.wire.remove(); netNodes.delete(n.id); continue; }
    if (changed) {
      const c = n.cur;
      n.drawn = true;
      n.card.style.transform = `translate(${c.x}px, ${c.y}px) scale(${0.92 + 0.08 * c.a})`;
      n.card.style.width = `${c.w}px`;
      n.card.style.height = `${c.h}px`;
      n.card.style.opacity = n.wire.style.opacity = c.a;
    }
  }
  for (const n of netNodes.values()) {
    if (n.kind === 'server') continue;
    const d = wirePath(n, srv, narrow);
    if (d !== n.d) { n.d = d; for (const p of n.wire.children) p.setAttribute('d', d); }
    if (n.pace && !calm.matches) {
      moving = true;
      n.offset = (n.offset + n.pace * dt / 1000) % 1560;
      n.wire.lastChild.style.strokeDashoffset = -n.offset;
    }
  }
  if (moving && flowSeen) frameId = requestAnimationFrame(frame);
}
new IntersectionObserver((es) => { flowSeen = es[es.length - 1].isIntersecting; if (flowSeen) wake(); }).observe($('flow'));
let flowWidth = 0;
new ResizeObserver(() => { const w = $('flow').clientWidth; if (w && w !== flowWidth) { flowWidth = w; for (const n of netNodes.values()) n.cur = null; paintFlow(); paintGraph(); } }).observe($('net'));
calm.addEventListener('change', wake);

function setNet(m) {
  net = m;
  const inp = net.in;
  $('in-label').textContent = inp.scope === 'machine' ? 'Coming in to the whole machine' : 'Coming in from your sources';
  $('in-now').textContent = speed(inp.bps);
  $('in-total').textContent = inp.bps == null ? "This server can't measure it" : `${bytes(inp.total)} since start`;
  $('out-now').textContent = speed(net.out.bps);
  $('out-total').textContent = `${bytes(net.out.total)} since start`;
  $('key-low').hidden = !net.people.some((p) => p.low);
  const mon = net.month;
  $('month-title').textContent = mon ? new Date(`${mon.key}-01T12:00:00Z`).toLocaleDateString([], { month: 'long', year: 'numeric', timeZone: 'UTC' }) : 'This month';
  $('month').textContent = !mon ? 'No totals yet.' : `${mon.in == null || inp.scope == null ? '' : `${bytes(mon.in)} in${inp.scope === 'machine' ? ' (whole machine)' : ''}, `}${bytes(mon.out)} out`;
  const rows = [...net.people].sort((a, b) => a.name.localeCompare(b.name));
  $('net-people').replaceChildren(...(rows.length ? rows.map((p) => el('li', {},
    icon(personIcon(p)),
    el('span', { className: 'row-text' }, el('span', { className: 'name' }, p.name),
      el('span', { className: 'dim' }, (ROLES[p.role] || '') + (p.low ? ' · Data saver' : ''))),
    el('span', { className: 'amount' }, el('b', {}, speed(p.bps)), el('span', { className: 'dim' }, `${bytes(p.total)} in total`))))
    : [el('li', { className: 'dim' }, 'Nobody is connected.')]));
  paintFlow();
  const s = netNodes.get('source');
  $('net-text').textContent = !s ? '' : `${s.name.textContent}. ${netNodes.get('server').note.textContent}. ${people(net.people.length)} connected${net.people.length ? `: ${rows.map((p) => `${p.name}, ${speed(p.bps)}${p.low ? ', data saver' : ''}`).join('; ')}` : ''}.`;
  paintGraph();
}

// One scale for both lines: they are the same kind of number.
const GRAPH = { h: 170, top: 10, bottom: 24, left: 34, right: 10, span: 600000 };
let graphAt = null; // the moment being pointed at
function paintGraph() {
  const box = $('graph');
  const W = box.clientWidth;
  if (!net || !W) return;
  const pts = (net.history || []).filter((p) => p[0] > net.history.at(-1)[0] - GRAPH.span);
  if (pts.length < 2) {
    box.replaceChildren(el('p', { className: 'note' }, 'The graph appears after a few seconds.'));
    $('graph-table').hidden = true;
    return;
  }
  $('graph-table').hidden = false;
  const { h, top, bottom, left, right, span } = GRAPH;
  const end = pts.at(-1)[0];
  const peak = Math.max(1e6, ...pts.map((p) => Math.max(p[1] || 0, p[2] || 0))) / 1e6;
  const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find((s) => s * 3 >= peak) || peak;
  const max = Math.max(1, Math.ceil(peak / step)) * step;
  const x = (at) => left + (1 - (end - at) / span) * (W - left - right);
  const y = (bps) => top + (1 - bps / 1e6 / max) * (h - top - bottom);
  const label = (attrs, text) => svg('text', attrs, text);
  const g = svg('svg', { viewBox: `0 0 ${W} ${h}`, width: W, height: h, 'aria-hidden': 'true' });
  for (let v = 0; v <= max + 1e-9; v += step) {
    g.append(svg('line', { class: 'grid-line', x1: left, x2: W - right, y1: y(v * 1e6), y2: y(v * 1e6) }),
      label({ x: left - 6, y: y(v * 1e6) + 4, 'text-anchor': 'end' }, String(v)));
  }
  g.append(label({ x: left, y: h - 5 }, '10 min ago'), label({ x: x(end - span / 2), y: h - 5, 'text-anchor': 'middle' }, '5 min ago'), label({ x: W - right, y: h - 5, 'text-anchor': 'end' }, 'Now'));
  for (const [i, cls] of [[1, 'in'], [2, 'out']]) {
    const runs = [];
    let prev = null;
    for (const p of pts) {
      if (p[i] == null) { prev = null; continue; }
      if (!prev || p[0] - prev[0] > 20000) runs.push([]); // the app was not running in between
      runs.at(-1).push(p);
      prev = p;
    }
    for (const run of runs) {
      const line = run.map((p) => `${x(p[0]).toFixed(1)} ${y(p[i]).toFixed(1)}`).join('L');
      g.append(svg('path', { class: `area ${cls}`, d: `M${line}L${x(run.at(-1)[0])} ${y(0)}L${x(run[0][0])} ${y(0)}Z` }), svg('path', { class: `line ${cls}`, d: `M${line}` }));
    }
    if (prev === pts.at(-1)) g.append(svg('circle', { class: `end ${cls}`, cx: x(prev[0]), cy: y(prev[i]), r: 4 }));
  }
  const kids = [el('p', { className: 'dim unit' }, 'Mbps'), g];
  if (graphAt != null) {
    const want = end - (1 - (graphAt - left) / (W - left - right)) * span;
    const p = pts.reduce((a, b) => (Math.abs(b[0] - want) < Math.abs(a[0] - want) ? b : a));
    const px = x(p[0]);
    g.append(svg('line', { class: 'cross', x1: px, x2: px, y1: top, y2: h - bottom }));
    for (const [i, cls] of [[1, 'in'], [2, 'out']]) if (p[i] != null) g.append(svg('circle', { class: `end ${cls}`, cx: px, cy: y(p[i]), r: 4 }));
    const ago = Math.round((end - p[0]) / 1000);
    const tip = el('div', { className: 'tip' }, el('span', { className: 'dim' }, ago ? `${clock(ago)} ago` : 'Now'),
      el('span', {}, el('i', { className: 'key in' }), el('b', {}, speed(p[1])), ' in'), el('span', {}, el('i', { className: 'key out' }), el('b', {}, speed(p[2])), ' out'));
    tip.style.left = `${Math.min(W - 132, Math.max(0, px < W / 2 ? px + 10 : px - 142))}px`;
    kids.push(tip);
  }
  box.replaceChildren(...kids);

  const minutes = new Map();
  for (const p of pts) { const k = Math.floor((end - p[0]) / 60000); if (k < 10) (minutes.get(k) || minutes.set(k, []).get(k)).push(p); }
  const mean = (ps, i) => { const v = ps.map((p) => p[i]).filter((n) => n != null); return v.length ? speed(v.reduce((a, b) => a + b, 0) / v.length) : 'Unknown'; };
  $('graph-rows').replaceChildren(...[...minutes].sort((a, b) => a[0] - b[0]).map(([k, ps]) => el('tr', {}, el('td', {}, k ? `${k} to ${k + 1}` : 'Under 1'), el('td', {}, mean(ps, 1)), el('td', {}, mean(ps, 2)))));
}
const point = (e) => { graphAt = e.clientX - $('graph').getBoundingClientRect().left; paintGraph(); };
$('graph').addEventListener('pointermove', point);
$('graph').addEventListener('pointerdown', point);
$('graph').addEventListener('pointerleave', () => { graphAt = null; paintGraph(); });
$('net-more').open = pref.get('netMore', matchMedia('(min-width: 700px)').matches ? '1' : '0') === '1';
$('net-more').addEventListener('toggle', (e) => { if (e.target !== $('net-more')) return; pref.set('netMore', $('net-more').open ? '1' : '0'); paintGraph(); });

function openScreens() {
  loadTvs();
  loadGuests();
  paintFlow();
  paintGraph();
}
setInterval(() => { if (me && !$('tvs').hidden && !document.hidden) loadGuests(); }, 10000);

// ---------------------------------------------------------------- live updates
let ws = null;
let retry = 0;
let retryTimer;
let bestRtt = Infinity;

function connect() {
  disconnect();
  const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  const ping = () => { if (sock.readyState === 1) sock.send(JSON.stringify({ t: 'ping', c: Date.now() })); };
  const pinger = setInterval(ping, 10000);
  sock.onopen = () => {
    retry = 0;
    bestRtt = Infinity;
    $('offline').hidden = true;
    ping();
    netOn = false;
    syncNet();
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    const m = JSON.parse(ev.data);
    if (m.t === 'pong') {
      const rtt = Date.now() - m.c;
      if (rtt <= bestRtt) { bestRtt = rtt; offset = m.s + rtt / 2 - Date.now(); }
      bestRtt += 5; // let old samples age out as clocks drift
    } else if (m.t === 'state') setState(m.state, m.s, m.party, m.you);
    else if (m.t === 'tvs') renderTvs(m.tvs);
    else if (m.t === 'net') { if (netOn) setNet(m); }
    else if (m.t === 'bye') showLogin();
    else onChat(m);
  };
  sock.onclose = () => {
    clearInterval(pinger);
    if (ws !== sock) return;
    $('offline').hidden = false;
    clearTimeout(retryTimer);
    // A refused socket looks the same as a dead server, so ask over HTTP; a 401 there shows the login.
    retryTimer = setTimeout(() => {
      api('/api/me').then(connect, (e) => { if (e.status !== 401 && ws === sock) sock.onclose(); });
    }, Math.min(15000, 500 * 2 ** retry++));
  };
}
function disconnect() {
  clearTimeout(retryTimer);
  const old = ws;
  ws = null;
  if (old) old.close();
  $('offline').hidden = true;
}

// Phones freeze background pages: catch up as soon as this one is looked at again.
document.addEventListener('visibilitychange', () => {
  if (!me) return;
  syncNet();
  if (document.hidden) return;
  paintUnread();
  wake();
  if (!ws || ws.readyState > 1) connect();
  if (!$('home').hidden) openHome();
});

readPairCode();
start();
