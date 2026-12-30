'use strict';
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const { Store } = require('./lib/store');
const { Auth } = require('./lib/auth');
const { Xtream } = require('./lib/xtream');
const { Stremio } = require('./lib/stremio');
const { Library } = require('./lib/library');
const { Images } = require('./lib/images');
const { Guests, cleanName } = require('./lib/guests');
const { Chat } = require('./lib/chat');
const { NetStats } = require('./lib/netstats');
const { HttpError, USER_AGENT } = require('./lib/http');

const MIN_PASSWORD = 10;
const BODY_LIMIT = 64 * 1024;
const TICK_MS = 5000;
const DEAD_MS = 30000;
const VOLUME_MS = 250; // a TV's own volume slider is applied at most this often
const MAX_BUFFERED = 2 * 1024 * 1024; // a socket this far behind is not coming back
const GUEST_SOCKETS = 5;
const GUEST_REQUESTS = 24; // at the same time
const GUEST_MESSAGES = 200; // per 10 seconds
const VIEWER_ACTIONS = new Set(['pause', 'resume', 'seek', 'live', 'subtitle', 'audio']);

const CSP = "default-src 'self'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:; "
  + "connect-src 'self' ws: wss:; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const ID = /^[\w-]{1,32}$/;
const pub = (f) => path.join(__dirname, 'public', f);
const HTML = 'text/html; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
// Exact-match allowlist: request paths are never turned into file paths.
const STATIC = new Map([
  ['/', [pub('index.html'), HTML]],
  ['/tv', [pub('tv.html'), HTML]],
  ['/app.js', [pub('app.js'), JS]],
  ['/style.css', [pub('style.css'), CSS]],
  ['/tv.js', [pub('tv.js'), JS]],
  ['/tv.css', [pub('tv.css'), CSS]],
  ['/join', [pub('join.html'), HTML]],
  ['/join.js', [pub('join.js'), JS]],
  ['/join.css', [pub('join.css'), CSS]],
  ['/manifest.webmanifest', [pub('manifest.webmanifest'), 'application/manifest+json']],
  ['/icon-180.png', [pub('icon-180.png'), 'image/png']],
  ['/icon-512.png', [pub('icon-512.png'), 'image/png']],
  ['/icon.svg', [pub('icon.svg'), 'image/svg+xml']],
  ['/vendor/qrcode.js', [path.join(__dirname, 'node_modules/qrcode-generator/dist/qrcode.js'), JS]],
  ['/vendor/hls.min.js', [path.join(__dirname, 'node_modules/hls.js/dist/hls.min.js'), JS]],
]);

/** Pages name their scripts and styles by content, so a proxy or browser holding old copies cannot mix two versions. */
const PAGES = new Map([...STATIC].filter(([, [, type]]) => type === HTML).map(([p, [file]]) => [p,
  Buffer.from(fs.readFileSync(file, 'utf8').replace(/(src|href)="(\/[\w./-]+\.(?:js|css))"/g, (all, attr, url) => {
    if (!STATIC.has(url)) return all;
    const v = crypto.createHash('sha256').update(fs.readFileSync(STATIC.get(url)[0])).digest('hex').slice(0, 12);
    return `${attr}="${url}?v=${v}"`;
  }))]));

/** Upstream URLs hold Xtream logins and debrid tokens; never let one reach a log or a reply. */
const redact = (s) => String(s).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"\\]+/gi, '[url]');
const logError = (what, e) => console.error(`${what}: ${redact((e && e.message) || e)}`);

const hostOf = (u) => { try { return new URL(u.replace(/^stremio:/, 'https:')).host; } catch { return ''; } };
/** The parts of addon links that work like passwords. */
const secretParts = (urls) => urls.flatMap((u) => u.split(/[/?&=]/)).filter((p) => p.length >= 16 && !p.includes('.'));
const PHONE = /iPhone|iPod|Android.*Mobile/;
const without = (s, secrets) => secrets.reduce((out, x) => out.split(x).join('***'), s);

/** Used to pick the next stream. They name the addon's server and nobody's screen needs them. */
const PRIVATE_FIELDS = new Set(['bingeGroup', 'streamName']);
const hidePrivate = (k, v) => (PRIVATE_FIELDS.has(k) ? undefined : v);

function checkConfig(cfg) {
  if (!cfg.adminPassword) throw new Error('ADMIN_PASSWORD is not set. Add it to .env (at least 10 characters).');
  if (cfg.adminPassword.length < MIN_PASSWORD) {
    throw new Error(`ADMIN_PASSWORD is too short. Use at least ${MIN_PASSWORD} characters.`);
  }
}

function createServer(cfg, deps = {}) {
  checkConfig(cfg);
  const store = deps.store || new Store(cfg.dataDir);
  const auth = new Auth(cfg, store);
  const hostName = () => store.data.settings.hostName;
  const guests = new Guests(store, auth, () => [hostName(), ...Object.values(store.data.tvs).map((tv) => tv.name)]);
  auth.guests = guests;
  const chat = new Chat();
  const net = new NetStats(store, deps.net);
  const xtream = deps.xtream || new Xtream(cfg, store);
  const stremio = deps.stremio || new Stremio(cfg);
  const player = deps.player || new (require('./lib/player').Player)(cfg);
  const addons = [...cfg.catalogAddons, ...cfg.streamAddons];
  const images = new Images(store, [...new Set([...addons, cfg.xtreamUrl || ''].map(hostOf).filter(Boolean))],
    undefined, (url) => (url.host === hostOf(cfg.xtreamUrl || '') ? xtream.userAgent : USER_AGENT));

  // Everything we send or log passes through one of these, so no route has to remember to.
  const secrets = [...secretParts(addons), ...new Set([...addons, cfg.xtreamUrl || ''].map(hostOf).filter(Boolean))];
  const outgoing = (value) => without(redact(JSON.stringify(images.clean(value), hidePrivate)), secrets);
  const log = (what, e) => {
    const { username, password } = store.data.xtream || {};
    logError(what, without(String((e && e.message) || e), [...secrets, password, username].filter((x) => x && x.length > 3)));
  };
  const library = new Library({ store, player, stremio, xtream, log, ...deps.library });

  // ---- request helpers ----
  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    let host;
    try { host = new URL(origin).host; } catch { return false; }
    if (!host) return false;
    return host === req.headers.host || (cfg.trustProxy && host === req.headers['x-forwarded-host']);
  }

  function readJson(req) {
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] || '')) {
      throw new HttpError(415, 'Content-Type must be application/json');
    }
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > BODY_LIMIT) {
          req.removeAllListeners('data');
          req.resume();
          reject(new HttpError(413, 'Request too large'));
        } else chunks.push(c);
      });
      req.on('error', () => reject(new HttpError(400, 'Request interrupted')));
      req.on('end', () => {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* handled below */ }
        if (!body || typeof body !== 'object' || Array.isArray(body)) reject(new HttpError(400, 'Invalid JSON'));
        else resolve(body);
      });
    });
  }

  function json(res, status, value) {
    const body = outgoing(value);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }

  function sendFile(req, res, file, type, cache) {
    return new Promise((resolve, reject) => {
      const stream = fs.createReadStream(file);
      stream.once('error', () => {
        if (res.headersSent) { res.destroy(); resolve(); } else reject(new HttpError(404, 'Not found'));
      });
      stream.once('open', (fd) => fs.fstat(fd, (err, st) => {
        if (res.destroyed) { stream.destroy(); return resolve(); }
        if (err || !st.isFile()) { stream.destroy(); return reject(new HttpError(404, 'Not found')); }
        res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': cache });
        res.once('close', () => { stream.destroy(); resolve(); });
        if (req.method === 'HEAD') res.end();
        else stream.pipe(res);
      }));
    });
  }

  const number = (v, what) => {
    const n = v === null || v === '' || typeof v === 'boolean' ? NaN : Number(v);
    if (!Number.isFinite(n)) throw new HttpError(400, `${what} must be a number`);
    return n;
  };
  const text = (v, what) => {
    if ((typeof v !== 'string' && typeof v !== 'number') || v === '') throw new HttpError(400, `${what} is required`);
    return String(v);
  };

  const flag = (v, what) => {
    if (typeof v !== 'boolean') throw new HttpError(400, `${what} must be true or false`);
    return v;
  };
  const percent = (v) => Math.round(Math.max(0, Math.min(100, number(v, 'volume'))));
  const findTv = (body) => {
    const [, tv] = auth.findTv(text(body.id, 'id'));
    if (!tv) throw new HttpError(404, 'TV not found');
    return tv;
  };
  // TVs paired before version 2 have no volume stored.
  const volumeOf = (tv) => ({ volume: tv && tv.volume !== undefined ? tv.volume : 100, muted: !!(tv && tv.muted) });

  /** Name and role as other people see them. */
  const describe = (viewer, admin) => {
    const role = admin ? 'admin' : viewer.guest ? 'guest' : 'tv';
    const known = viewer.guest ? guests.byId(viewer.id) : viewer.tv;
    return { id: viewer.id, role, name: admin ? hostName() : (known || viewer.guest || { name: 'TV' }).name };
  };

  // Replies on their way to guests, so ending a guest's access also cuts off what is still being sent.
  const guestReplies = new Map(); // guest id -> Set of responses
  function watching(req, res) {
    const viewer = auth.viewer(req);
    if (!viewer) throw new HttpError(401, 'Not signed in');
    if (viewer.guest) {
      const open = guestReplies.get(viewer.id) || new Set();
      if (open.size >= GUEST_REQUESTS) throw new HttpError(429, 'Too many requests');
      guestReplies.set(viewer.id, open.add(res));
      res.once('close', () => { open.delete(res); if (!open.size && guestReplies.get(viewer.id) === open) guestReplies.delete(viewer.id); });
    }
    return viewer;
  }
  function endGuests(ids) {
    for (const id of ids) for (const res of guestReplies.get(id) || []) res.destroy();
    if (ids.length) bye((c) => c.guest && ids.includes(c.id));
  }
  let expiryTimer = null;
  function watchExpiry() {
    clearTimeout(expiryTimer);
    endGuests(guests.prune());
    const wait = guests.nextExpiry() - Date.now();
    // Timers cannot wait longer than 24 days, so look again at least daily.
    if (wait < Infinity) expiryTimer = setTimeout(watchExpiry, Math.max(0, Math.min(wait, 86400e3))).unref();
  }
  function namesChanged() { if (guests.yieldNames()) pushState((c) => c.guest); }

  // ---- WebSockets ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  const clients = new Set(); // { ws, req, id, admin: session hash|null, tv: TV id|null, guest: bool, report, reportAt, seen, low, net }

  const send = (c, msg) => {
    if (c.ws.readyState !== 1) return;
    if (c.ws.bufferedAmount > MAX_BUFFERED) return c.ws.terminate();
    const data = outgoing(msg);
    const who = whoIs(c);
    c.ws.send(data, (err) => { if (!err) net.add(who, Buffer.byteLength(data)); });
  };
  const whoIs = (c) => describe(
    { id: c.id, tv: c.tv ? auth.findTv(c.tv)[1] : null, guest: c.guest ? { name: c.name } : null }, c.admin);
  const everyone = (msg) => { for (const c of clients) send(c, msg); };
  const chatOn = () => store.data.settings.chat;
  const sendChats = (c) => send(c, { t: 'chats', list: chatOn() ? chat.views(c.id) : [], on: chatOn() });

  let lowWanted = false;
  let lowAllowed = store.data.settings.dataSaver;
  function refreshLow() {
    const allowed = store.data.settings.dataSaver;
    const wanted = allowed && [...clients].some((c) => c.low);
    if (wanted === lowWanted && allowed === lowAllowed) return;
    lowWanted = wanted;
    lowAllowed = allowed;
    if (player.setLow) Promise.resolve().then(() => player.setLow(wanted, !allowed)).catch((e) => log('data saver', e));
  }
  const sendNet = (c) => {
    const ids = (match) => new Set([...clients].filter(match).map((x) => x.id));
    send(c, net.view(ids(() => true), ids((x) => x.low), ids((x) => PHONE.test(x.req.headers['user-agent'] || ''))));
  };
  const stateMsg = (c, state, party) => {
    const [, tv] = c.tv ? auth.findTv(c.tv) : [];
    const canControl = !!c.admin || (party.viewerControl && !c.guest);
    const { role, name } = whoIs(c);
    if (!c.admin) { // a screen needs to play, not to know what the household watches next
      const { item } = state;
      state = { ...state, item: item && { kind: item.kind, type: item.type } };
      const { hostName: _, ...rest } = party;
      party = { ...rest, queue: [] };
    }
    return {
      t: 'state', state, party, trimMs: tv ? tv.trimMs : 0, s: Date.now(),
      you: { admin: !!c.admin, id: c.id, role, name, ...volumeOf(tv), canControl },
    };
  };
  function pushState(only) {
    const state = player.state();
    const party = library.party();
    for (const c of clients) if (!only || only(c)) send(c, stateMsg(c, state, party));
  }
  function bye(match) {
    for (const c of [...clients]) {
      if (!match(c)) continue;
      send(c, c.guest ? { t: 'bye', reason: 'ended' } : { t: 'bye' });
      clients.delete(c);
      c.ws.close(1000);
    }
    refreshLow();
  }

  function tvList() {
    return Object.values(store.data.tvs).map((tv) => {
      const { id, name, trimMs } = tv;
      let best = null;
      for (const c of clients) {
        // A browser that is both admin and TV only counts as a TV once its TV page reports in.
        if (c.tv !== id || (c.admin && !c.report)) continue;
        if (!best || c.reportAt > best.reportAt) best = c;
      }
      return {
        id, name, trimMs, online: !!best, report: best ? best.report : null,
        ...volumeOf(tv), canVolume: !best || best.canVolume,
      };
    });
  }
  let tvsTimer = null;
  let tvsLast = 0;
  function pushTvs() {
    if (tvsTimer) return;
    tvsTimer = setTimeout(() => {
      tvsTimer = null;
      tvsLast = Date.now();
      const msg = { t: 'tvs', tvs: tvList() };
      for (const c of clients) if (c.admin) send(c, msg);
    }, Math.max(0, tvsLast + 1000 - Date.now()));
    tvsTimer.unref();
  }

  function onMessage(c, data) {
    if (!clients.has(c)) return; // already said goodbye
    c.seen = Date.now();
    if (c.guest) {
      if (!guests.byId(c.id)) return bye((x) => x === c);
      if (c.seen - c.countFrom > 10e3) { c.countFrom = c.seen; c.count = 0; }
      if (++c.count > GUEST_MESSAGES) return;
    }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'ping' && Number.isFinite(m.c)) {
      send(c, { t: 'pong', c: m.c, s: Date.now() });
    } else if (m.t === 'chat' || m.t === 'react') {
      if (!chatOn()) return send(c, { t: 'chatNo', why: 'Chat is turned off.' });
      const who = { ...whoIs(c), ip: c.ip, muted: !!c.guest && !!guests.byId(c.id).muted };
      if (m.t === 'chat') {
        const r = chat.say(who, m.text);
        if (r.why) return send(c, { t: 'chatNo', why: r.why });
        for (const x of clients) send(x, { t: 'chat', m: chat.view(r.m, x.id) });
      } else {
        const r = chat.react(who, m.e);
        if (r.why) send(c, { t: 'chatNo', why: r.why });
        else if (r.e) everyone({ t: 'react', e: r.e, name: who.name });
      }
    } else if (m.t === 'quality') {
      c.low = m.low === true;
      refreshLow();
    } else if (m.t === 'net' && c.admin) {
      c.net = m.on === true;
      if (c.net) sendNet(c);
    } else if (m.t === 'report' && c.tv) {
      c.report = {
        driftMs: Number.isFinite(m.driftMs) ? Math.round(m.driftMs) : null,
        playing: m.playing === true,
        ready: m.ready === true,
      };
      c.reportAt = Date.now();
      pushTvs();
    } else if (m.t === 'volume' && c.tv && Number.isFinite(m.volume)) {
      c.wantVolume = m;
      if (!c.volumeTimer) c.volumeTimer = setTimeout(() => applyVolume(c), VOLUME_MS).unref();
    }
  }
  function applyVolume(c) {
    const m = c.wantVolume;
    c.volumeTimer = null;
    const [, tv] = auth.findTv(c.tv);
    if (!tv || !clients.has(c)) return;
    c.canVolume = m.canVolume !== false;
    tv.volume = percent(m.volume);
    tv.muted = m.muted === true;
    store.saveSoon();
    pushTvs();
  }

  function onUpgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const refuse = (line) => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    if (req.url.split('?')[0] !== '/ws') return refuse('404 Not Found');
    if (!sameOrigin(req)) return refuse('403 Forbidden');
    const viewer = auth.viewer(req);
    if (!viewer) return refuse('401 Unauthorized');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c = {
        ws, req, id: viewer.id, admin: auth.admin(req), tv: viewer.tv ? viewer.tv.id : null,
        guest: !!viewer.guest, name: viewer.guest ? viewer.guest.name : '', ip: auth.ip(req),
        report: null, reportAt: 0, canVolume: true, volumeTimer: null, seen: Date.now(),
        low: false, net: false, countFrom: 0, count: 0,
      };
      if (c.guest) {
        const mine = [...clients].filter((x) => x.id === c.id);
        for (const x of mine.slice(0, Math.max(0, mine.length - GUEST_SOCKETS + 1))) { clients.delete(x); x.ws.terminate(); }
      }
      clients.add(c);
      ws.on('message', (d) => onMessage(c, d));
      ws.on('pong', () => { c.seen = Date.now(); });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => { clients.delete(c); refreshLow(); if (c.tv) pushTvs(); });
      send(c, stateMsg(c, player.state(), library.party()));
      sendChats(c);
      if (c.admin) send(c, { t: 'tvs', tvs: tvList() });
      if (c.tv) pushTvs();
    });
  }

  const onState = () => pushState();
  player.on('state', onState);
  library.on('party', onState);
  let cuesTimer = null;
  let cuesLast = 0;
  const onCues = () => { // embedded subtitles trickle in; once a second is plenty
    if (cuesTimer) return;
    cuesTimer = setTimeout(() => {
      cuesTimer = null;
      cuesLast = Date.now();
      const msg = { t: 'cues', rev: player.state().subRev };
      for (const c of clients) send(c, msg);
    }, Math.max(0, cuesLast + 1000 - Date.now())).unref();
  };
  player.on('cues', onCues);
  const tick = setInterval(() => {
    const now = Date.now();
    // Catches sessions that expired while their socket stayed open.
    bye((c) => (c.admin && !auth.admin(c.req)) || (c.tv && !auth.findTv(c.tv)[0])
      || (c.guest && !guests.byId(c.id)));
    for (const c of clients) {
      if (now - c.seen > DEAD_MS) c.ws.terminate();
      else c.ws.ping();
    }
    pushState();
  }, TICK_MS);
  tick.unref();
  let netTicks = 0;
  net.start(() => { if (++netTicks % 2 === 0) for (const c of clients) if (c.net) sendNet(c); });
  watchExpiry();

  // ---- API ----
  const PUBLIC = {
    'POST /api/login': (req, res, q, body) => {
      const r = auth.login(req, res, typeof body.password === 'string' ? body.password : '');
      if (r === 'locked') throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
      if (r !== 'ok') throw new HttpError(401, 'Wrong password');
      return { ok: true };
    },
    'POST /api/tv/hello': (req, res) => auth.tvHello(req, res),
    'POST /api/guest/join': (req, res, q, body) => {
      const { id, left } = guests.join(req, res, body);
      endGuests(left);
      pushState((c) => c.id === id); // a new name on the same place
      return { ok: true };
    },
  };

  const ADMIN = {
    'POST /api/logout': (req, res) => {
      const hash = auth.admin(req);
      auth.logout(req, res);
      bye((c) => c.admin === hash);
      return { ok: true };
    },
    'GET /api/me': () => ({
      xtream: {
        configured: !!cfg.xtreamUrl,
        signedIn: !!store.data.xtream,
        username: store.data.xtream ? store.data.xtream.username : '',
        userAgent: xtream.userAgent,
        defaultUserAgent: xtream.defaultUserAgent,
      },
      addons: { catalog: cfg.catalogAddons.length, stream: cfg.streamAddons.length },
    }),

    'POST /api/xtream/login': async (req, res, q, body) => {
      try {
        await xtream.login(text(body.username, 'Username'), text(body.password, 'Password'));
      } catch (e) {
        // Many panels answer a bad login with a bare 401/403 instead of auth:0.
        if (/HTTP 40[13]$/.test(e.message)) {
          throw new HttpError(400, `${e.message}. Check the username and password.`);
        }
        throw e;
      }
      return { ok: true };
    },
    'POST /api/xtream/useragent': (req, res, q, body) => { xtream.setUserAgent(body.userAgent); return { ok: true }; },
    'POST /api/xtream/logout': () => { xtream.logout(); return { ok: true }; },
    'GET /api/live/categories': () => xtream.categories(),
    'GET /api/live/channels': (req, res, q) => xtream.channels({
      cat: q.get('cat') || '', q: q.get('q') || '', fav: q.get('fav') === '1',
    }),
    'GET /api/live/recent': () => xtream.recent(),
    'POST /api/live/favourite': (req, res, q, body) => {
      const id = text(body.id, 'id');
      if (!ID.test(id)) throw new HttpError(400, 'Invalid channel');
      xtream.favourite(id, flag(body.on, 'on'));
      return { ok: true };
    },
    'GET /api/live/guide': (req, res, q) => {
      const ids = [...new Set((q.get('ids') || '').split(',').filter(Boolean))];
      if (ids.length > 20 || !ids.every((id) => ID.test(id))) throw new HttpError(400, 'ids must be up to 20 channel ids');
      return xtream.guide(ids);
    },

    'GET /api/catalogs': () => stremio.catalogs(),
    'GET /api/catalog': (req, res, q) => stremio.browse({
      key: text(q.get('key'), 'key'), genre: q.get('genre') || '', skip: q.get('skip') || 0,
    }),
    'GET /api/search': (req, res, q) => stremio.search(text(q.get('q'), 'q')),
    'GET /api/meta': (req, res, q) => stremio.meta(text(q.get('type'), 'type'), text(q.get('id'), 'id')),
    'GET /api/streams': (req, res, q) => stremio.streams(text(q.get('type'), 'type'), text(q.get('id'), 'id')),

    'POST /api/play': async (req, res, q, body) => {
      if (body.kind === 'live') text(body.id, 'id');
      else if (body.kind === 'vod') {
        text(body.handle, 'handle');
        if (body.startAt !== undefined) body.startAt = Math.max(0, number(body.startAt, 'startAt'));
      } else throw new HttpError(400, 'kind must be live or vod');
      await library.play(body);
      return { ok: true };
    },

    'GET /api/history': () => library.history(),
    'POST /api/history/remove': (req, res, q, body) => { library.historyRemove(text(body.key, 'key')); return { ok: true }; },
    'POST /api/history/resume': async (req, res, q, body) => {
      await library.historyResume(text(body.key, 'key'));
      return { ok: true };
    },

    'GET /api/queue': () => library.queue(),
    'POST /api/queue/add': async (req, res, q, body) => ({ ok: true, qid: await library.queueAdd(body) }),
    'POST /api/queue/remove': (req, res, q, body) => { library.queueRemove(text(body.qid, 'qid')); return { ok: true }; },
    'POST /api/queue/move': (req, res, q, body) => {
      library.queueMove(text(body.qid, 'qid'), number(body.to, 'to'));
      return { ok: true };
    },
    'POST /api/queue/clear': () => { library.queueClear(); return { ok: true }; },

    'GET /api/guests': () => {
      const online = new Set([...clients].map((c) => c.id));
      return { links: guests.list((id) => online.has(id)) };
    },
    'POST /api/guests/create': (req, res, q, body) => {
      const hours = number(body.hours, 'hours');
      const maxPeople = number(body.maxPeople, 'maxPeople');
      if (hours < 1 || hours > 720) throw new HttpError(400, 'hours must be 1 to 720');
      if (!Number.isInteger(maxPeople) || maxPeople < 1 || maxPeople > 20) throw new HttpError(400, 'maxPeople must be 1 to 20');
      const made = guests.create({ label: body.label, hours, maxPeople });
      watchExpiry();
      return made;
    },
    'POST /api/guests/revoke': (req, res, q, body) => { endGuests(guests.revoke(text(body.id, 'id'))); return { ok: true }; },
    'POST /api/guests/kick': (req, res, q, body) => { endGuests(guests.kick(text(body.guestId, 'guestId'))); return { ok: true }; },
    'POST /api/guests/mute': (req, res, q, body) => {
      if (!guests.mute(text(body.guestId, 'guestId'), flag(body.on, 'on'))) throw new HttpError(404, 'Guest not found');
      return { ok: true };
    },
    'POST /api/chat/delete': (req, res, q, body) => { everyone({ t: 'chatGone', ids: chat.remove(text(body.id, 'id')) }); return { ok: true }; },
    'POST /api/chat/clear': () => { everyone({ t: 'chatGone', ids: chat.clear() }); return { ok: true }; },

    'GET /api/tvs': () => ({ tvs: tvList() }),
    'POST /api/tvs/approve': (req, res, q, body) => {
      const code = text(body.code, 'code').replace(/\s/g, '');
      if (!auth.approve(code, body.name)) throw new HttpError(404, 'No TV is showing that code');
      namesChanged();
      pushTvs();
      return { ok: true };
    },
    'POST /api/tvs/remove': (req, res, q, body) => {
      const id = text(body.id, 'id');
      auth.removeTv(id);
      bye((c) => c.tv === id);
      pushTvs();
      return { ok: true };
    },
    'POST /api/tvs/trim': (req, res, q, body) => {
      const tv = findTv(body);
      tv.trimMs = Math.round(Math.max(-2000, Math.min(2000, number(body.trimMs, 'trimMs'))));
      store.save();
      pushState((c) => c.tv === tv.id);
      pushTvs();
      return { ok: true };
    },
    'POST /api/tvs/volume': (req, res, q, body) => {
      const tv = findTv(body);
      const volume = percent(body.volume);
      tv.muted = flag(body.muted, 'muted');
      tv.volume = volume;
      store.saveSoon();
      for (const c of clients) {
        if (c.tv !== tv.id) continue;
        clearTimeout(c.volumeTimer); // the newest change wins
        c.volumeTimer = null;
        send(c, { t: 'volume', volume, muted: tv.muted });
      }
      pushTvs();
      return { ok: true };
    },
    'POST /api/tvs/rename': (req, res, q, body) => {
      const tv = findTv(body);
      const name = text(body.name, 'name').trim().slice(0, 40);
      if (!name) throw new HttpError(400, 'name is required');
      tv.name = name;
      store.save();
      namesChanged();
      pushTvs();
      return { ok: true };
    },
    'POST /api/tvs/identify': (req, res, q, body) => {
      const tv = findTv(body);
      for (const c of clients) if (c.tv === tv.id) send(c, { t: 'identify', name: tv.name });
      return { ok: true };
    },
  };

  // Paired TVs and guests reach these too. Control checks for itself who may do what: guests, nothing.
  const VIEWER = {
    'GET /api/subs': (req, res, q) => {
      const from = Number(q.get('from') || 0);
      if (!Number.isInteger(from) || from < 0) throw new HttpError(400, 'from must be a whole number');
      const stale = q.has('rev') && Number(q.get('rev')) !== player.state().subRev;
      return player.cues(stale ? 0 : from);
    },
    'POST /api/control': async (req, res, q, body) => {
      if (!auth.admin(req)) {
        const viewer = auth.viewer(req);
        if (!viewer || viewer.guest || !library.party().viewerControl) throw new HttpError(401, 'Sign in first');
        if (!VIEWER_ACTIONS.has(body.action)) throw new HttpError(403, 'Only the control page can do that');
      }
      const v = body.value;
      const actions = {
        pause: () => player.pause(),
        resume: () => player.resume(),
        seek: () => player.seek(Math.max(0, number(v, 'value'))),
        live: () => player.goLive(),
        audio: () => player.setAudio(number(v, 'value')),
        subtitle: () => player.setSubtitle(v === null || v === undefined ? null : text(v, 'value').slice(0, 20)),
        subOffset: () => player.setSubOffset(Math.max(-60000, Math.min(60000, Math.round(number(v, 'value'))))),
        stop: () => library.stop(),
        cancelNext: () => library.cancelNext(),
        sleep: () => {
          const minutes = number(v, 'value');
          if (minutes !== -1 && (minutes < 0 || minutes > 1440)) throw new HttpError(400, 'value must be 0 to 1440 minutes, or -1');
          library.sleep(minutes);
        },
        setting: () => {
          if (!v || typeof v !== 'object') throw new HttpError(400, 'value must be an object');
          for (const k of ['autoNext', 'viewerControl', 'chat', 'dataSaver']) if (v[k] !== undefined) flag(v[k], k);
          const next = { ...v };
          if (v.hostName !== undefined && !(next.hostName = cleanName(v.hostName))) throw new HttpError(400, 'Enter a name');
          const wasOn = chatOn();
          library.setting(next);
          namesChanged();
          refreshLow();
          if (chatOn() !== wasOn) for (const c of clients) sendChats(c);
        },
      };
      if (body.action === 'next') { await library.next(); return { ok: true }; } // "nothing is next" is worth reporting
      if (!Object.hasOwn(actions, body.action)) throw new HttpError(400, 'Unknown action');
      Promise.resolve(actions[body.action]()).catch((e) => log(body.action, e));
      return { ok: true };
    },
  };

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { throw new HttpError(400, 'Bad request'); }
    const p = url.pathname;
    const reading = req.method === 'GET' || req.method === 'HEAD';

    // CSRF: applies to every state-changing request, before any routing.
    if (!reading && !sameOrigin(req)) throw new HttpError(403, 'Cross-site request refused');

    if (p.startsWith('/api/')) {
      const key = `${req.method} ${p}`;
      const isPublic = Object.hasOwn(PUBLIC, key);
      const isViewer = Object.hasOwn(VIEWER, key);
      if (!isPublic && !(isViewer ? watching(req, res) : auth.admin(req))) throw new HttpError(401, 'Sign in first');
      const route = isPublic ? PUBLIC[key] : isViewer ? VIEWER[key] : Object.hasOwn(ADMIN, key) && ADMIN[key];
      if (!route) throw new HttpError(404, 'Not found');
      const body = reading ? null : await readJson(req);
      // Clients only know our own picture links. Anything else they send is dropped.
      if (body && body.poster !== undefined) body.poster = images.reveal(body.poster);
      return json(res, 200, await route(req, res, url.searchParams, body));
    }

    if (!reading) throw new HttpError(405, 'Method not allowed');
    if (p === '/healthz') return json(res, 200, { ok: true });

    const file = STATIC.get(p);
    if (PAGES.has(p)) {
      const page = PAGES.get(p);
      res.writeHead(200, { 'Content-Type': HTML, 'Content-Length': page.length, 'Cache-Control': 'private, no-cache' });
      return res.end(req.method === 'HEAD' ? undefined : page);
    }
    if (file) return sendFile(req, res, file[0], file[1], 'private, no-cache');

    if (p.startsWith('/img/')) {
      watching(req, res);
      const pic = await images.get(p);
      if (res.destroyed) return undefined;
      res.writeHead(200, {
        'Content-Type': pic.type,
        'Content-Length': pic.body.length,
        'Content-Security-Policy': "default-src 'none'",
        'Cache-Control': 'private, max-age=604800, immutable',
      });
      return res.end(req.method === 'HEAD' ? undefined : pic.body);
    }

    const hls = /^\/hls\/([\w-]{1,64})\/(low\/)?([\w.]{1,32})$/.exec(p);
    if (hls) {
      const viewer = watching(req, res);
      const [, sid, low, name] = hls;
      if (low && !(store.data.settings.dataSaver && player.lowPlaylist)) throw new HttpError(404, 'Not found');
      if (name === 'index.m3u8') {
        const list = low ? player.lowPlaylist(sid) : player.playlist(sid);
        if (!list) throw new HttpError(404, 'Not found');
        res.writeHead(200, {
          'Content-Type': 'application/vnd.apple.mpegurl',
          'Content-Length': Buffer.byteLength(list),
          'Cache-Control': 'no-store',
        });
        return res.end(req.method === 'HEAD' ? undefined : list);
      }
      const seg = low ? player.lowSegmentPath(sid, name) : player.segmentPath(sid, name);
      if (seg) return sendFile(req, res, seg, 'video/mp2t', viewer.guest ? 'no-store' : 'private, max-age=3600');
    }
    throw new HttpError(404, 'Not found');
  }

  const server = http.createServer((req, res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const viewer = auth.viewer(req);
    net.track(res, viewer && describe(viewer, auth.admin(req)));
    handle(req, res).catch((e) => {
      const known = e instanceof HttpError;
      if (!known) log(`${req.method} ${String(req.url).split('?')[0]}`, e);
      if (res.headersSent) return res.destroy();
      // An unread body would otherwise be parsed as the next request on this connection.
      if (!req.complete) res.setHeader('Connection', 'close');
      json(res, known ? e.status : 500, { error: known ? e.message : 'Something went wrong' });
    });
  });
  server.on('upgrade', onUpgrade);

  let closing = null;
  server.shutdown = () => {
    closing = closing || (async () => {
      clearInterval(tick);
      clearTimeout(expiryTimer);
      net.stop();
      clearTimeout(tvsTimer);
      clearTimeout(cuesTimer);
      player.off('state', onState);
      player.off('cues', onCues);
      library.off('party', onState);
      library.shutdown();
      const closed = new Promise((r) => server.close(r));
      for (const c of clients) c.ws.terminate();
      server.closeAllConnections();
      await player.shutdown();
      await closed;
    })();
    return closing;
  };
  return server;
}

function main() {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const cfg = require('./lib/config');
  let server;
  try {
    server = createServer(cfg);
  } catch (e) {
    logError('Cannot start', e);
    process.exit(1);
  }
  server.on('error', (e) => { logError('Server', e); process.exit(1); });
  server.listen(cfg.port, cfg.host, () => console.log(`Watch party on http://${cfg.host}:${cfg.port}`));

  const stop = () => {
    setTimeout(() => process.exit(1), 8000).unref();
    server.shutdown().then(() => process.exit(0), (e) => { logError('Shutdown', e); process.exit(1); });
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) main();
module.exports = { createServer };
