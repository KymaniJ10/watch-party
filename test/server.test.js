'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const { createServer } = require('../server');

const PASSWORD = 'correct horse battery';
let dir, server, base, player;

class StubPlayer extends EventEmitter {
  constructor() { super(); this.calls = []; }
  state() { return { status: 'idle', sid: null }; }
  async play(source, opts) { this.calls.push(['play', source, opts]); }
  pause() { this.calls.push(['pause']); }
  seek(v) { this.calls.push(['seek', v]); }
  playlist(sid) { return sid === 'abc' ? '#EXTM3U\n' : null; }
  segmentPath(sid, name) { return sid === 'abc' && /^seg\d{6}\.ts$/.test(name) ? path.join(dir, name) : null; }
  async shutdown() { this.down = true; }
}

const config = () => ({
  adminPassword: PASSWORD, trustProxy: true, dataDir: path.join(dir, 'data'),
  xtreamUrl: 'http://127.0.0.1:1', catalogAddons: [], streamAddons: ['http://127.0.0.1:1/SECRET/manifest.json'],
});

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-server-'));
  fs.writeFileSync(path.join(dir, 'seg000001.ts'), 'segment');
  player = new StubPlayer();
  server = createServer(config(), { player });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(() => { player.calls = []; });
after(async () => {
  await server.shutdown();
  assert.ok(player.down);
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (url, body = {}, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const get = (url, cookie) => fetch(base + url, { headers: cookie ? { cookie } : {} });
const cookieOf = (res) => res.headers.getSetCookie()[0].split(';')[0];
const login = async () => {
  const r = await post('/api/login', { password: PASSWORD });
  assert.equal(r.status, 200);
  return cookieOf(r);
};
async function pair(admin, name = 'Lounge') {
  const hello = await post('/api/tv/hello');
  const cookie = cookieOf(hello);
  const { code } = await hello.json();
  assert.equal((await post('/api/tvs/approve', { code, name }, { cookie: admin })).status, 200);
  const { tvs } = await (await get('/api/tvs', admin)).json();
  return { cookie, id: tvs.at(-1).id };
}
function socket(headers) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers });
  ws.log = [];
  ws.waiters = [];
  ws.on('message', (d) => { ws.log.push(JSON.parse(d)); ws.waiters.forEach((f) => f()); });
  ws.on('error', () => {});
  ws.next = (match) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no matching message')), 4000);
    const look = () => {
      const i = ws.log.findIndex(match);
      if (i >= 0) { clearTimeout(timer); ws.waiters = ws.waiters.filter((f) => f !== look); resolve(ws.log.splice(i, 1)[0]); }
    };
    ws.waiters.push(look);
    look();
  });
  return ws;
}
const refusal = (headers) => new Promise((resolve) => {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers });
  ws.on('unexpected-response', (req, res) => { resolve(res.statusCode); req.destroy(); });
  ws.on('open', () => resolve('open'));
  ws.on('error', () => {});
});
const raw = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
});

test('changing address inside one IPv6 network does not dodge the login limit', () => {
  const { Auth } = require('../lib/auth');
  const auth = new Auth({ adminPassword: PASSWORD }, { data: { sessions: {} }, save() {} });
  const from = (remoteAddress) => auth.login({ headers: {}, socket: { remoteAddress } }, { appendHeader() {} }, 'nope');
  for (let i = 0; i < 10; i++) assert.equal(from(`2001:db8:1:2::${i + 1}`), 'bad');
  assert.equal(from('2001:db8:1:2:ffff::9'), 'locked');
  assert.equal(from('2001:db8:1:3::1'), 'bad', 'the network next door is someone else');
});

test('pages name their scripts and styles by content', async (t) => {
  const x = await v2(t);
  const crypto = require('crypto');
  for (const [page, files] of [['/', ['app.js', 'style.css']], ['/tv', ['tv.js', 'tv.css', 'vendor/hls.min.js']], ['/join', ['join.js', 'join.css']]]) {
    const html = await (await fetch(x.url + page)).text();
    for (const f of files) {
      const [, v] = new RegExp(`"/${f.replace('.', '\\.')}\\?v=(\\w{12})"`).exec(html) || [];
      assert.ok(v, `${page} ${f}`);
      const res = await fetch(`${x.url}/${f}?v=${v}`);
      assert.equal(res.headers.get('cache-control'), 'private, no-cache');
      const body = Buffer.from(await res.arrayBuffer());
      assert.ok(crypto.createHash('sha256').update(body).digest('hex').startsWith(v), f);
    }
  }
});

test('admin API needs a session; cookie is locked down', async () => {
  for (const u of ['/api/me', '/api/tvs', '/api/live/categories', '/api/nope']) assert.equal((await get(u)).status, 401, u);
  assert.equal((await post('/api/play', { kind: 'live', id: 1 })).status, 401);
  const r = await post('/api/login', { password: PASSWORD }, { 'x-forwarded-proto': 'https' });
  assert.match(r.headers.getSetCookie()[0], /HttpOnly; SameSite=Strict; .*Secure/);
  const me = await get('/api/me', cookieOf(r));
  assert.equal(me.status, 200);
  assert.equal(me.headers.get('cache-control'), 'no-store');
});

test('logout ends the session and its sockets', async () => {
  const cookie = await login();
  const ws = socket({ cookie });
  await ws.next((m) => m.t === 'state');
  await post('/api/logout', {}, { cookie });
  await ws.next((m) => m.t === 'bye');
  assert.equal((await get('/api/me', cookie)).status, 401);
});

test('repeated bad passwords lock out that address only', async () => {
  const from = { 'x-forwarded-for': '203.0.113.9' };
  for (let i = 0; i < 10; i++) assert.equal((await post('/api/login', { password: 'nope' }, from)).status, 401);
  assert.equal((await post('/api/login', { password: PASSWORD }, from)).status, 429);
  await login();
});

test('cross-site and non-JSON writes are refused', async () => {
  const cookie = await login();
  const act = { action: 'pause' };
  assert.equal((await post('/api/control', act, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/control', act, { cookie, origin: 'null' })).status, 403);
  assert.equal((await post('/api/control', act, { cookie, 'content-type': 'text/plain' })).status, 415);
  assert.equal(player.calls.length, 0);
  assert.equal((await post('/api/control', act, { cookie, origin: base })).status, 200);
  assert.deepEqual(player.calls, [['pause']]);
});

test('bad input is rejected', async () => {
  const cookie = await login();
  assert.equal((await post('/api/control', { action: 'seek', value: 'x' }, { cookie })).status, 400);
  assert.equal((await post('/api/control', { action: 'constructor' }, { cookie })).status, 400);
  assert.equal((await post('/api/play', { kind: 'file' }, { cookie })).status, 400);
  assert.equal((await post('/api/play', { kind: 'vod', handle: 'made-up' }, { cookie })).status, 410);
  assert.equal((await post('/api/login', { password: 'x'.repeat(70000) })).status, 413);
  assert.equal(player.calls.length, 0);
});

test('a paired TV can watch but not control', async () => {
  const admin = await login();
  assert.equal((await post('/api/tvs/approve', { code: 'nope' }, { cookie: admin })).status, 404);
  assert.equal((await get('/hls/abc/index.m3u8')).status, 401);
  assert.equal((await get('/hls/abc/seg000001.ts')).status, 401);

  const hello = await post('/api/tv/hello');
  const unpaired = cookieOf(hello);
  assert.match((await hello.json()).code, /^\d{6}$/);
  assert.equal((await get('/hls/abc/index.m3u8', unpaired)).status, 401);

  const tv = await pair(admin);
  assert.equal((await get('/hls/abc/index.m3u8', tv.cookie)).status, 200);
  assert.equal(await (await get('/hls/abc/seg000001.ts', tv.cookie)).text(), 'segment');
  assert.equal((await get('/hls/abc/seg000002.ts', tv.cookie)).status, 404);
  assert.equal((await get('/hls/old/index.m3u8', tv.cookie)).status, 404);
  assert.equal((await get('/api/tvs', tv.cookie)).status, 401);
  assert.equal((await post('/api/control', { action: 'stop' }, { cookie: tv.cookie })).status, 401);
});

test('paths outside the allowlist are 404', async () => {
  for (const p of ['/../server.js', '/..%2fserver.js', '/.env', '/server.js', '/vendor/../.env', '//etc/passwd']) {
    assert.equal(await raw(p), 404, p);
  }
  const cookie = await login();
  for (const p of ['/hls/abc/..%2f..%2f.env', '/hls/abc/state.json']) assert.equal((await get(p, cookie)).status, 404, p);
});

test('security headers and health check', async () => {
  const r = await get('/healthz');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
});

test('upstream failures do not leak URLs or credentials', async () => {
  const cookie = await login();
  const a = await post('/api/xtream/login', { username: 'bob', password: 'hunter2hunter2' }, { cookie });
  const b = await get('/api/streams?type=movie&id=tt1', cookie);
  for (const r of [a, b]) {
    assert.equal(r.status, 502);
    assert.doesNotMatch(await r.text(), /hunter2|SECRET|127\.0\.0\.1/);
  }
});

test('WebSocket checks cookie and origin', async () => {
  const cookie = await login();
  assert.equal(await refusal({}), 401);
  assert.equal(await refusal({ cookie, origin: 'https://evil.example' }), 403);
  const ws = socket({ cookie, origin: base });
  await ws.next((m) => m.t === 'state');
  ws.close();
});

test('WebSocket clock, reports, trim and removal', async () => {
  const cookie = await login();
  const tv = await pair(cookie, 'Bedroom');
  const adminWs = socket({ cookie });
  const tvWs = socket({ cookie: tv.cookie });
  await tvWs.next((m) => m.t === 'state' && m.trimMs === 0);

  tvWs.send(JSON.stringify({ t: 'ping', c: 42 }));
  const pong = await tvWs.next((m) => m.t === 'pong');
  assert.equal(pong.c, 42);
  assert.ok(Math.abs(pong.s - Date.now()) < 1000);

  tvWs.send('not json');
  tvWs.send(JSON.stringify({ t: 'report', driftMs: 12.4, playing: true, ready: true }));
  await adminWs.next((m) => m.t === 'tvs' && m.tvs.some((t) => t.id === tv.id && t.online && t.report && t.report.driftMs === 12));

  assert.equal((await post('/api/tvs/trim', { id: tv.id, trimMs: 9999 }, { cookie })).status, 200);
  await tvWs.next((m) => m.t === 'state' && m.trimMs === 2000);

  player.emit('state');
  await tvWs.next((m) => m.t === 'state');

  await post('/api/tvs/remove', { id: tv.id }, { cookie });
  await tvWs.next((m) => m.t === 'bye');
  assert.ok(!tvWs.log.some((m) => m.t === 'tvs'), 'TVs never get the TV list');
  assert.equal(await refusal({ cookie: tv.cookie }), 401);
  adminWs.close();
});

test('oversized WebSocket message drops the connection', async () => {
  const ws = socket({ cookie: await login() });
  await ws.next((m) => m.t === 'state');
  const closed = new Promise((r) => ws.on('close', r));
  ws.send('x'.repeat(5000));
  assert.equal(await closed, 1009);
});

// ---------- version 2: library, on its own server with fake addons ----------
class Stub2 extends EventEmitter {
  constructor() { super(); this.plays = []; this.ext = []; this.s = { status: 'idle', sid: null, subRev: 0 }; this.bad = new Set(); }
  state() { return { base: 0, anchorPos: 0, anchorAt: 0, running: false, duration: 0, item: null, ...this.s }; }
  set(s) { Object.assign(this.s, s); this.emit('state'); }
  async play(source, { startAt }) {
    this.plays.push({ source, startAt });
    this.set({ status: 'starting', sid: null, base: startAt, duration: 0, item: source.item });
    await null;
    if (this.bad.has(source.url)) this.set({ status: 'error', error: 'dead' });
    else this.set({ status: 'playing', sid: 'x', duration: 1000 });
  }
  end() { this.set({ status: 'ended' }); this.emit('ended'); }
  setExternalSubs(l) { this.ext = l; }
  setSubtitle(id) { this.sub = id; }
  cues(from) { return { rev: 1, cues: [], done: true, from }; }
  pause() { this.set({ status: 'paused' }); }
  async stop() { this.stops = (this.stops || 0) + 1; this.set({ status: 'idle', sid: null }); }
  playlist(sid) { return sid === 'x' ? '#EXTM3U\n' : null; }
  segmentPath(sid, name) { return sid === 'x' && name === 'big.ts' ? this.big : null; }
  lowPlaylist(sid) { return sid === 'x' ? '#EXTM3U low\n' : null; }
  lowSegmentPath(sid, name) { return this.segmentPath(sid, name); }
  setLow(on) { (this.lows = this.lows || []).push(on); }
  async shutdown() {}
}
const until = async (what, fn) => {
  for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`timed out: ${what}`);
};

async function v2(t, { countdownMs = 150, seed, net } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-v2-'));
  const up = { streams: null, epg: 0, epgMax: 0, epgNow: 0, streamCalls: 0, delay: 0 };
  const addon = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const o = `http://127.0.0.1:${addon.address().port}`;
    const json = (v) => res.end(JSON.stringify(v));
    if (u.pathname === '/player_api.php' || u.pathname === '/pic.png') up.ua = req.headers['user-agent'];
    if (u.pathname.endsWith('manifest.json')) return json({ catalogs: [], resources: ['stream', 'meta', { name: 'subtitles', types: ['series', 'movie'] }] });
    if (u.pathname.includes('/meta/')) return json({ meta: { id: 'tt9', name: 'Show', videos: [
      { id: 'tt9:0:1', season: 0, episode: 1 }, { id: 'tt9:1:1', season: 1, episode: 1, title: 'One' }, { id: 'tt9:1:2', season: 1, episode: 2, title: 'Two' },
      { id: 'tt9:1:3', season: 1, episode: 3, released: '2999-01-01T00:00:00Z' }] } });
    if (u.pathname.includes('/stream/')) {
      up.streamCalls++; up.addonUa = req.headers['user-agent'];
      await new Promise((r) => setTimeout(r, up.delay));
      const id = decodeURIComponent(u.pathname).split('/').pop().replace('.json', '');
      return json({ streams: up.streams || [
        { name: '4K', description: 'HEVC 10bit HDR 60 GB', url: `${o}/SECRET/${id}/4k`, behaviorHints: { bingeGroup: 'g4k' } },
        { name: '1080p', description: 'AVC 8.5 GB', url: `${o}/SECRET/${id}/a`, behaviorHints: { bingeGroup: 'gA', filename: 'Show.1080p.UHD.x264-AAA' } },
        { name: '1080p', description: 'AVC', url: `${o}/SECRET/${id}/b`, behaviorHints: { bingeGroup: 'gB' } },
        { name: 'torrent', infoHash: 'abc' }] });
    }
    if (u.pathname.includes('/subtitles/')) return json({ subtitles: [
      { lang: 'fre', url: `${o}/sub.srt` }, { lang: 'eng', url: `${o}/sub.srt?1`, subtitleFileName: 'Other' },
      { lang: 'eng', url: `${o}/hop`, subtitleFileName: 'Show.1080p.x264-AAA.srt' }, { lang: 'eng', url: 'file:///etc/passwd' }] });
    if (u.pathname === '/pic.png') return res.end(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), Buffer.alloc(20)]));
    if (u.pathname === '/hop') { res.writeHead(302, { location: `http://localhost:${addon.address().port}/sub.srt` }); return res.end(); }
    if (u.pathname === '/sub.srt') return res.end('1\n00:00:01,000 --> 00:00:02,000\n<i>Hi</i>\n');
    if (u.pathname === '/player_api.php') {
      const a = u.searchParams.get('action');
      if (a === 'get_live_streams') return json([{ stream_id: 7, name: 'News' }, { stream_id: 8, name: 'Sport' }]);
      if (a === 'get_short_epg') {
        up.epg++; up.epgMax = Math.max(up.epgMax, ++up.epgNow);
        await new Promise((r) => setTimeout(r, 15)); up.epgNow--;
        if (u.searchParams.get('stream_id') === '13') { res.statusCode = 500; return res.end(); }
        const now = Math.floor(Date.now() / 1000);
        return json({ epg_listings: [{ title: Buffer.from('Café news').toString('base64'), start_timestamp: `${now - 60}`, stop_timestamp: `${now + 60}` },
          { title: Buffer.from('Old').toString('base64'), start_timestamp: `${now - 600}`, stop_timestamp: `${now - 60}` }] });
      }
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => addon.listen(0, '127.0.0.1', r));
  const o = `http://127.0.0.1:${addon.address().port}`;
  const data = path.join(home, 'data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify(seed || { xtream: { username: 'u', password: 'PWSECRET' }, sessions: {}, tvs: {} }));
  const p = new Stub2();
  const srv = createServer({ adminPassword: PASSWORD, dataDir: data, xtreamUrl: o, xtreamUserAgent: require('../lib/config').xtreamUserAgent, catalogAddons: [`${o}/m/manifest.json`], streamAddons: [`${o}/m/manifest.json`], maxHeight: 1080, subLangs: ['eng'] },
    { player: p, library: { countdownMs }, net });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  let cookie = '';
  const call = async (path_, body, c = cookie) => {
    const r = await fetch(url + path_, body === undefined ? { headers: { cookie: c } }
      : { method: 'POST', headers: { cookie: c, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (r.headers.getSetCookie().length) call.set = cookieOf(r);
    return { status: r.status, json: await r.json() };
  };
  await call('/api/login', { password: PASSWORD });
  cookie = call.set;
  const ws = new WebSocket(url.replace('http', 'ws') + '/ws', { headers: { cookie } });
  const live = { all: '' };
  ws.on('message', (d) => { live.all += d; const m = JSON.parse(d); if (m.t === 'state') live.last = m; });
  await until('state', () => live.last);
  t.after(async () => { ws.terminate(); await srv.shutdown(); addon.closeAllConnections(); addon.close(); fs.rmSync(home, { recursive: true, force: true }); });
  const saved = () => fs.readFileSync(path.join(data, 'state.json'), 'utf8');
  return { p, call, up, live, url, saved, o, srv, data, control: (action, value) => call('/api/control', { action, value }), last: () => p.plays.at(-1), cookie: () => cookie };
}
const EP1 = { type: 'series', metaId: 'tt9', videoId: 'tt9:1:1', title: 'Show S1E1', showTitle: 'Show', season: 1, episode: 1 };
async function playEp1(x, name = '1080p') {
  const { json } = await x.call('/api/streams?type=series&id=tt9:1:1');
  const { handle } = json.streams.find((s) => s.name === name);
  assert.equal((await x.call('/api/play', { kind: 'vod', handle, ...EP1 })).status, 200);
}

test('streams are tagged', async (t) => {
  const x = await v2(t);
  const { json } = await x.call('/api/streams?type=series&id=tt9:1:1');
  assert.equal(json.skipped, 1);
  assert.deepEqual(json.streams.map((s) => s.tags), [
    { res: '2160p', codec: 'hevc', hdr: true, sizeBytes: 60e9, direct: false },
    { res: '1080p', codec: 'h264', hdr: false, sizeBytes: 8.5e9, direct: true },
    { res: '1080p', codec: 'h264', hdr: false, sizeBytes: null, direct: true }]);
});

test('natural end counts down to the next episode from the same release', async (t) => {
  const x = await v2(t);
  await playEp1(x);
  await until('playing', () => x.p.s.status === 'playing');
  x.p.end();
  const { party } = await until('countdown', () => x.live.last.party.next && x.live.last);
  assert.equal(party.next.title, 'Show S1E2 · Two');
  await until('episode 2', () => x.p.plays.length === 2);
  assert.match(x.last().source.url, /tt9:1:2\/a$/);
  assert.equal(x.last().source.item.episode, 2);
  assert.equal(x.last().startAt, 0);
  await until('playing', () => x.p.s.status === 'playing');
  // Episode 3 isn't out yet: nothing follows and the show leaves the list.
  x.p.end();
  await until('history empty', async () => !(await x.call('/api/history')).json.length);
  assert.equal(x.live.last.party.next, null);
});

test('countdown gives way to cancel, stop, a rewind and a manual play', async (t) => {
  const x = await v2(t);
  const end = async () => {
    await playEp1(x);
    await until('playing', () => x.p.s.status === 'playing');
    x.p.end();
    await until('countdown', () => x.live.last.party.next);
    return x.p.plays.length;
  };
  const quiet = async (n) => { await new Promise((r) => setTimeout(r, 300)); assert.equal(x.p.plays.length, n); assert.equal(x.live.last.party.next, null); };
  let n = await end(); await x.control('cancelNext'); await quiet(n);
  n = await end(); await x.control('stop'); await quiet(n);
  n = await end(); x.p.set({ status: 'playing' }); await quiet(n);
  n = await end(); await x.call('/api/play', { kind: 'live', id: '7' }); await quiet(n + 1);
  assert.equal(x.last().source.live, true);
  // Stop while a stream is still being looked up.
  x.up.delay = 150;
  n = await end();
  await until('lookup', () => x.live.last.party.next && x.live.last.party.next.at < Date.now());
  await x.control('stop');
  await quiet(n);
});

test('next: queue first, then episode, then a clear refusal; double press is harmless', async (t) => {
  const x = await v2(t);
  assert.equal((await x.control('next')).status, 409);
  await playEp1(x);
  assert.equal((await x.call('/api/queue/add', { type: 'movie', metaId: 'tt1', videoId: 'tt1', title: 'Film' })).status, 200);
  x.up.delay = 100;
  await Promise.all([x.control('next'), x.control('next')]);
  await until('film', () => x.p.plays.length === 2);
  assert.equal(x.last().source.title, 'Film');
  assert.equal((await x.call('/api/queue')).json.length, 0);
  assert.equal((await x.control('next')).status, 409);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(x.p.plays.length, 2);
});

test('a film ending while Next looks for a stream does not lose a queued item', async (t) => {
  const x = await v2(t, { countdownMs: 20 });
  await playEp1(x);
  for (const n of ['Second', 'Third']) await x.call('/api/queue/add', { type: 'movie', metaId: n, videoId: n, title: n });
  x.up.delay = 150;
  await x.control('next');
  x.p.end();
  await until('second', () => x.p.plays.length === 2);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(x.last().source.title, 'Second');
  assert.deepEqual((await x.call('/api/queue')).json.map((q) => q.title), ['Third']);
});

test('nothing sent out names the upstream servers; screens get only what they need', async (t) => {
  const x = await v2(t);
  await playEp1(x);
  await x.call('/api/queue/add', { type: 'movie', metaId: 'tt1', videoId: 'tt1', title: 'Private film' });
  await until('queue', () => x.live.last.party.queue.length === 1);
  const history = JSON.stringify((await x.call('/api/history')).json);
  x.p.set({ status: 'error', error: `could not reach ${x.o.slice(7)}` });
  await until('error', () => x.live.last.state.error);
  for (const out of [x.live.all, history]) {
    for (const bad of ['bingeGroup', 'streamName', x.o.slice(7)]) assert.ok(!out.includes(bad), bad);
  }
  assert.ok(x.saved().includes('bingeGroup'), 'still kept for picking the next episode');

  const { json: { code } } = await x.call('/api/tv/hello', {}, '');
  const tv = x.call.set;
  await x.call('/api/tvs/approve', { code, name: 'TV' });
  const ws = new WebSocket(x.url.replace('http', 'ws') + '/ws', { headers: { cookie: tv } });
  const m = await new Promise((r) => ws.on('message', (d) => r(JSON.parse(d))));
  ws.terminate();
  assert.deepEqual(m.party.queue, []);
  assert.deepEqual(m.state.item, { kind: 'vod', type: 'series' });
});

test('one address cannot use up every pairing slot', async (t) => {
  const x = await v2(t);
  const codes = [];
  for (let i = 0; i < 10; i++) codes.push((await x.call('/api/tv/hello', {}, '')).json.code);
  assert.equal(codes.filter(Boolean).length, 8);
});

test('dead streams fall through, at most three tries', async (t) => {
  const x = await v2(t);
  const add = () => x.call('/api/queue/add', { type: 'movie', videoId: 'tt1', title: 'Film' });
  x.p.bad.add(`${x.o}/SECRET/tt1/a`);
  await add(); await x.control('next');
  await until('second choice', () => x.p.s.status === 'playing');
  assert.deepEqual(x.p.plays.map((p) => p.source.url.slice(-1)), ['a', 'b']);
  x.p.plays = [];
  x.up.streams = Array.from({ length: 9 }, (_, i) => ({ name: 'x', url: `${x.o}/SECRET/${i}` }));
  x.up.streams.forEach((s) => x.p.bad.add(s.url));
  await add(); await x.control('next');
  await until('gave up', () => x.p.plays.length === 3 && x.p.s.status === 'error');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(x.p.plays.length, 3);
  x.up.streams = [];
  await add(); await x.control('next');
  await until('notice', () => /No playable streams/.test(x.live.last.party.notice || ''));
});

test('continue watching: save, resume, finish, remove; nothing secret stored', async (t) => {
  const x = await v2(t);
  await playEp1(x);
  await until('playing', () => x.p.s.status === 'playing');
  x.p.s.anchorPos = 300;
  await x.control('pause');
  let [row] = (await x.call('/api/history')).json;
  assert.equal(row.position, 300);
  assert.equal(row.duration, 1000);
  await x.control('stop');
  assert.equal((await x.call('/api/history/resume', { key: row.key })).status, 200);
  assert.equal(x.last().startAt, 300);
  assert.match(x.last().source.url, /\/a$/);
  await until('playing', () => x.p.s.status === 'playing');
  x.p.set({ anchorPos: 640 });
  await x.control('pause'); // 300 + 640 is past 93 %
  row = await until('next episode offered', async () => (await x.call('/api/history')).json.find((h) => h.next));
  assert.equal(row.videoId, 'tt9:1:2');
  assert.equal(row.position, 0);
  await x.call('/api/history/remove', { key: row.key });
  assert.deepEqual((await x.call('/api/history')).json, []);
  assert.equal((await x.call('/api/history/resume', { key: 'nope' })).status, 404);
  await x.call('/api/queue/add', { ...EP1, kind: 'vod', handle: (await x.call('/api/streams?type=series&id=tt9:1:1')).json.streams[0].handle });
  assert.doesNotMatch(x.saved(), /\/SECRET\//);
  assert.doesNotMatch(x.saved(), /handle/);
  assert.doesNotMatch(x.live.all, /SECRET|"handle"/);
});

test('queue edits', async (t) => {
  const x = await v2(t);
  for (const n of ['A', 'B', 'C']) await x.call('/api/queue/add', { type: 'movie', videoId: n, title: n, poster: 'javascript:alert(1)' });
  await x.call('/api/queue/add', { kind: 'live', id: '7' });
  let q = (await x.call('/api/queue')).json;
  assert.equal(q[0].poster, '');
  await x.call('/api/queue/move', { qid: q[2].qid, to: 0 });
  await x.call('/api/queue/remove', { qid: q[0].qid });
  q = (await x.call('/api/queue')).json;
  assert.deepEqual(q.map((e) => e.title), ['C', 'B', 'News']);
  assert.equal((await x.call('/api/queue/add', { title: 'no id' })).status, 400);
  await x.call('/api/queue/clear', {});
  let last;
  for (let i = 0; i < 101; i++) last = await x.call('/api/queue/add', { type: 'movie', videoId: 'v', title: 't' });
  assert.equal(last.status, 400);
});

test('favourites, recents and guide', async (t) => {
  const x = await v2(t);
  await x.call('/api/live/favourite', { id: '8', on: true });
  assert.deepEqual((await x.call('/api/live/channels?fav=1')).json.map((c) => [c.name, c.fav]), [['Sport', true]]);
  await x.call('/api/play', { kind: 'live', id: '7' });
  assert.deepEqual((await x.call('/api/live/recent')).json, [{ id: '7', name: 'News', logo: '', fav: false }]);
  const ids = Array.from({ length: 14 }, (_, i) => i);
  const g = (await x.call(`/api/live/guide?ids=${ids}`)).json;
  assert.deepEqual(g['1'].map((e) => e.title), ['Café news']);
  assert.deepEqual(g['13'], []);
  assert.ok(x.up.epgMax <= 4, `${x.up.epgMax} at once`);
  await x.call(`/api/live/guide?ids=${ids}`);
  assert.equal(x.up.epg, 14);
  assert.equal((await x.call(`/api/live/guide?ids=${Array.from({ length: 21 }, (_, i) => i)}`)).status, 400);
});

test('external subtitles: best match first, private redirects refused', async (t) => {
  const x = await v2(t);
  await playEp1(x);
  await until('list', () => x.p.ext.length);
  assert.deepEqual(x.p.ext.map((s) => s.lang), ['en', 'en', 'fr']);
  assert.match(x.p.ext[0].label, /^English · Show/);
  assert.doesNotMatch(JSON.stringify(x.p.ext), /http/);
  await assert.rejects(x.p.loadExternalSub('x0'), /not allowed/); // redirects to another loopback name
  const cues = await x.p.loadExternalSub('x1');
  assert.equal(cues[0].t, 'Hi');
  await assert.rejects(x.p.loadExternalSub('x9'), /not found/);
});

test('link guard blocks private addresses and odd schemes', async () => {
  const { getFile } = require('../lib/http');
  for (const u of ['file:///etc/passwd', 'ftp://example.com/x', 'http://127.0.0.1:1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/',
    'http://169.254.169.254/latest', 'http://10.0.0.1/', 'http://192.168.1.1/', 'http://localhost:1/', 'nonsense']) {
    await assert.rejects(getFile(u, 'Subtitles'), /not allowed/, u);
  }
});

test('viewer control, volume, rename, identify and sleep', async (t) => {
  const seed = { xtream: null, sessions: {}, tvs: {} };
  const tok = 'oldtoken';
  seed.tvs[require('node:crypto').createHash('sha256').update(tok).digest('hex')] = { id: 'aaaaaaaaaaaa', name: 'Old', trimMs: 40 };
  const x = await v2(t, { seed });
  const cookie = `wp_tv=${tok}`;
  const ws = new WebSocket(x.url.replace('http', 'ws') + '/ws', { headers: { cookie } });
  const got = [];
  ws.on('message', (d) => got.push(JSON.parse(d)));
  t.after(() => ws.terminate());
  const hello = await until('state', () => got.find((m) => m.t === 'state'));
  assert.equal(hello.trimMs, 40);
  assert.deepEqual(hello.you, { admin: false, id: 'aaaaaaaaaaaa', role: 'tv', name: 'Old', volume: 100, muted: false, canControl: false });

  const tvCall = (action, value) => x.call('/api/control', { action, value }, cookie);
  assert.equal((await tvCall('pause')).status, 401);
  assert.equal((await x.control('setting', { viewerControl: 'yes' })).status, 400);
  await x.control('setting', { viewerControl: true });
  assert.equal((await tvCall('pause')).status, 200);
  for (const a of ['stop', 'next', 'setting', 'sleep', 'cancelNext', 'subOffset']) assert.equal((await tvCall(a, 5)).status, 403, a);
  assert.equal((await x.call('/api/queue', undefined, cookie)).status, 401);
  assert.equal((await x.call('/api/subs?from=3&rev=0', undefined, cookie)).json.from, 3);
  assert.equal((await x.call('/api/subs?from=3&rev=9', undefined, cookie)).json.from, 0);
  assert.equal((await x.call('/api/subs', undefined, '')).status, 401);

  const id = 'aaaaaaaaaaaa';
  await x.call('/api/tvs/volume', { id, volume: 130, muted: true });
  assert.deepEqual(await until('volume', () => got.find((m) => m.t === 'volume')), { t: 'volume', volume: 100, muted: true });
  for (let i = 0; i <= 50; i++) ws.send(JSON.stringify({ t: 'volume', volume: i, muted: false, canVolume: false }));
  await until('last value kept', async () => (await x.call('/api/tvs')).json.tvs[0].volume === 50);
  await x.call('/api/tvs/rename', { id, name: ' Den ' });
  await x.call('/api/tvs/identify', { id });
  assert.equal((await until('identify', () => got.find((m) => m.t === 'identify'))).name, 'Den');
  await until('saved', () => /"volume": 50/.test(x.saved()));

  assert.equal((await x.control('sleep', 5000)).status, 400);
  await x.control('sleep', 30);
  await until('sleep set', () => x.live.last.party.sleepAt > Date.now());
  await x.control('sleep', 0.002);
  await until('slept', () => x.p.stops);
  x.p.emit('cues');
  await until('cues', () => got.find((m) => m.t === 'cues'));
});

test('sleep at end stops instead of playing the next episode', async (t) => {
  const x = await v2(t);
  await playEp1(x);
  await until('playing', () => x.p.s.status === 'playing');
  await x.control('sleep', -1);
  x.p.end();
  await until('stopped', () => x.p.stops);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(x.p.plays.length, 1);
  assert.equal(x.live.last.party.sleepAtEnd, false);
  await until('next episode offered', async () => (await x.call('/api/history')).json[0]?.next);
});

test('pictures: only our own links go out or come back', async (t) => {
  const x = await v2(t);
  const pic = `${x.o}/pic.png?key=SECRET`;
  const { Images } = require('../lib/images');
  const ours = () => new Images({ data: JSON.parse(x.saved()), save() {} }, []);
  assert.equal(ours().reveal(ours().hide(pic)), pic);
  const { json } = await x.call('/api/streams?type=movie&id=tt1');
  const play = (poster) => x.call('/api/play', { kind: 'vod', handle: json.streams[0].handle, title: 'F', type: 'movie', videoId: 'tt1', poster });
  await play(pic);
  assert.equal(x.last().source.poster, '');
  await play(ours().hide(pic));
  assert.equal(x.last().source.poster, pic);
  x.p.set({ poster: pic, title: `see ${pic}` });
  const st = await until('state', () => x.live.last.state.poster && x.live.last.state);
  assert.match(st.poster, /^\/img\//);
  await x.call('/api/queue/add', { type: 'movie', videoId: 'tt1', title: 'F', poster: st.poster });
  assert.match((await x.call('/api/queue')).json[0].poster, /^\/img\//);
  assert.doesNotMatch(x.live.all, /:\/\/|SECRET/);

  const img = (p, cookie = x.cookie()) => fetch(x.url + p, { headers: { cookie } });
  const good = await img(st.poster);
  assert.equal(good.status, 200);
  assert.equal(good.headers.get('content-type'), 'image/png');
  assert.equal(good.headers.get('content-security-policy'), "default-src 'none'");
  assert.match(good.headers.get('cache-control'), /^private, .*immutable/);
  const forged = await img(`/img/${Buffer.from(pic).toString('base64url')}`);
  assert.equal(forged.status, 404);
  assert.equal(forged.headers.get('cache-control'), 'no-store');
  assert.equal((await img(st.poster, '')).status, 401);
  assert.match(good.headers.get('x-content-type-options'), /nosniff/);
  assert.match((await fetch(x.url + '/')).headers.get('content-security-policy'), /img-src 'self' data:/);
});

test('Xtream user agent', async (t) => {
  const x = await v2(t);
  const me = async () => (await x.call('/api/me')).json.xtream;
  const set = (userAgent) => x.call('/api/xtream/useragent', { userAgent });
  assert.equal((await me()).userAgent, 'VLC/3.0.21 LibVLC/3.0.21');
  for (const bad of ['a\r\nX: 1', 'a\n', 'caf\u00e9', 'x'.repeat(201), 5, null]) assert.equal((await set(bad)).status, 400);
  assert.equal((await set('  VLC/3.0.20 LibVLC  ')).status, 200);
  await x.call('/api/live/channels');
  assert.equal(x.up.ua, 'VLC/3.0.20 LibVLC');
  await x.call('/api/play', { kind: 'live', id: '7' });
  assert.deepEqual(x.last().source.headers, { 'User-Agent': 'VLC/3.0.20 LibVLC' });
  await x.call('/api/streams?type=movie&id=tt1');
  assert.equal(x.up.addonUa, 'watchparty/1.0');
  x.up.ua = '';
  const { Images } = require('../lib/images');
  const link = new Images({ data: JSON.parse(x.saved()), save() {} }, []).hide(`${x.o}/pic.png`);
  await fetch(x.url + link, { headers: { cookie: x.cookie() } });
  assert.equal(x.up.ua, 'VLC/3.0.20 LibVLC');
  await x.call('/api/xtream/logout', {});
  assert.deepEqual(await me(), { configured: true, signedIn: false, username: '', userAgent: 'VLC/3.0.20 LibVLC', defaultUserAgent: 'VLC/3.0.21 LibVLC/3.0.21' });
  assert.equal(JSON.parse(x.saved()).xtreamUserAgent, 'VLC/3.0.20 LibVLC'); // so a restart keeps it
  await set('');
  assert.equal((await me()).userAgent, 'VLC/3.0.21 LibVLC/3.0.21');
});

test('logs and errors carry no credentials', async (t) => {
  const x = await v2(t);
  const lines = [];
  t.mock.method(console, 'error', (...a) => lines.push(a.join(' ')));
  x.p.pause = async () => { throw new Error(`boom ${x.o}/live/u/PWSECRET/7.ts and PWSECRET alone`); };
  await x.control('pause');
  await until('logged', () => lines.length);
  assert.match(lines[0], /^pause: boom \[url\]/);
  assert.doesNotMatch(lines.join('\n'), /PWSECRET|127\.0/);

  const { Store } = require('../lib/store');
  const d = path.join(dir, 'broken');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'state.json'), '{"xtream":{"password":"PWSECRET" oops');
  assert.throws(() => new Store(d), (e) => !/PWSECRET/.test(e.message) && /damaged/.test(e.message));
});

test('refuses to start without a decent password', () => {
  assert.throws(() => createServer({ ...config(), adminPassword: '' }, { player }), /not set/);
  assert.throws(() => createServer({ ...config(), adminPassword: 'short' }, { player }), /too short/);
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, ADMIN_PASSWORD: 'short', PORT: '0', DATA_DIR: path.join(dir, 'x') }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /too short/);
});

// ---------- version 3: guests, chat, data saver, connection figures ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function connect(t, x, cookie) {
  const ws = new WebSocket(x.url.replace('http', 'ws') + '/ws', { headers: { cookie } });
  const c = { ws, got: [], of: (k) => c.got.filter((m) => m.t === k), say: (m) => ws.send(JSON.stringify(m)) };
  ws.on('message', (d) => c.got.push(JSON.parse(d)));
  ws.on('error', () => {});
  ws.on('close', () => { c.closed = true; });
  t.after(() => ws.terminate());
  c.wait = (k, match = () => true) => until(k, () => c.got.find((m) => m.t === k && match(m)));
  return c;
}
async function makeLink(x, opts = {}) {
  const { json, status } = await x.call('/api/guests/create', { label: 'Pals', hours: 2, maxPeople: 5, ...opts });
  assert.equal(status, 200);
  return { ...json, token: json.path.split('#')[1] };
}
async function join(x, token, name, cookie = '') {
  x.call.set = '';
  const r = await x.call('/api/guest/join', { token, name }, cookie);
  return { ...r, cookie: x.call.set };
}
const people = async (x) => (await x.call('/api/guests')).json.links.flatMap((l) => l.people);

test('guest links: joining, places, one message for every bad link', async (t) => {
  const x = await v2(t);
  for (const bad of [{ hours: 0 }, { hours: 721 }, { maxPeople: 21 }, { maxPeople: 1.5 }, { hours: 'x' }]) {
    assert.equal((await x.call('/api/guests/create', { label: 'a', hours: 1, maxPeople: 1, ...bad })).status, 400);
  }
  const link = await makeLink(x, { maxPeople: 2 });
  assert.match(link.path, /^\/join#[\w-]{43}$/);
  assert.equal((await join(x, link.token, ' \u200b ')).status, 400);
  const sam = await join(x, link.token, 'Sam');
  assert.equal(sam.status, 200);
  assert.deepEqual(sam.json, { ok: true });
  const again = await join(x, link.token, 'Sammy', sam.cookie);
  assert.equal(again.cookie, sam.cookie);
  assert.deepEqual((await people(x)).map((p) => p.name), ['Sammy']);
  await join(x, link.token, 'Two');
  assert.equal((await join(x, link.token, 'Three')).status, 409);

  const { token } = await makeLink(x);
  const gone = await makeLink(x);
  await x.call('/api/guests/revoke', { id: gone.id });
  const bad = await join(x, 'nope', 'A');
  assert.equal(bad.status, 404);
  assert.deepEqual((await join(x, gone.token, 'A')).json, bad.json);
  assert.deepEqual((await join(x, { a: 1 }, 'A')).json, bad.json);

  const file = x.saved();
  for (const s of [link.token, token, sam.cookie.split('=')[1]]) assert.ok(!file.includes(s), 'only hashes are saved');
  assert.ok(!JSON.stringify((await x.call('/api/guests')).json).match(/hash|removed/));

  for (let i = 0; i < 7; i++) assert.equal((await join(x, `bad${i}`, 'A')).status, 404);
  assert.equal((await join(x, token, 'A')).status, 429, 'guessing locks the address, good link or not');
  while ((await x.call('/api/guests')).json.links.length < 20) await makeLink(x);
  assert.equal((await x.call('/api/guests/create', { label: 'x', hours: 1, maxPeople: 1 })).status, 409);
});

test('a guest can watch but never control or look around', async (t) => {
  const x = await v2(t);
  await x.control('setting', { viewerControl: true, hostName: 'Kay' });
  await x.call('/api/queue/add', { type: 'movie', videoId: 'tt1', title: 'Later' });
  x.p.set({ status: 'playing', sid: 'x', item: { kind: 'vod', type: 'movie', videoId: 'ttSECRETID' } });
  const { token } = await makeLink(x);
  const { cookie } = await join(x, token, 'Sam');
  const g = connect(t, x, cookie);
  const st = await g.wait('state');
  assert.equal(st.you.role, 'guest');
  assert.equal(st.you.name, 'Sam');
  assert.equal(st.you.canControl, false);
  assert.equal(st.you.admin, false);
  assert.deepEqual(st.party.queue, []);
  assert.doesNotMatch(JSON.stringify(st), /ttSECRETID|Later|Kay|127\.0\.0\.1/);

  const src = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const admin = src.slice(src.indexOf('const ADMIN = {'), src.indexOf('const VIEWER = {'));
  const routes = [...admin.matchAll(/'(GET|POST) (\/api\/[\w/]+)'/g)];
  assert.ok(routes.length > 35);
  for (const [, method, p] of routes) assert.equal((await x.call(p, method === 'POST' ? {} : undefined, cookie)).status, 401, p);
  for (const action of ['pause', 'resume', 'seek', 'live', 'audio', 'subtitle', 'stop', 'setting', 'nope']) {
    assert.equal((await x.call('/api/control', { action, value: 1 }, cookie)).status, 401, action);
  }
  assert.equal(x.p.state().status, 'playing');
  g.say({ t: 'net', on: true });
  g.say({ t: 'volume', volume: 5 });
  g.say({ t: 'report', driftMs: 1 });
  await sleep(100);
  assert.ok(!g.of('net').length && !g.of('tvs').length);
  assert.equal((await x.call('/api/subs?from=0', undefined, cookie)).status, 200);
  const list = await fetch(x.url + '/hls/x/index.m3u8', { headers: { cookie } });
  assert.equal(list.status, 200);
});

test('ending a guest\'s access is immediate, even mid-download', async (t) => {
  const x = await v2(t);
  x.p.big = path.join(x.data, 'big.ts');
  fs.writeFileSync(x.p.big, Buffer.alloc(40e6));
  const ways = {
    revoke: (link) => x.call('/api/guests/revoke', { id: link.id }),
    kick: async () => x.call('/api/guests/kick', { guestId: (await people(x))[0].id }),
    expiry: async (link) => {
      await sleep(Math.max(0, link.expiresAt - Date.now()));
    },
  };
  for (const [name, end] of Object.entries(ways)) {
    let link;
    if (name === 'expiry') {
      const real = Date.now;
      Date.now = () => real() - 3600e3 + 1500; // the link is made "an hour ago", less 1.5 s
      try { link = await makeLink(x, { hours: 1 }); } finally { Date.now = real; }
      await makeLink(x, { hours: 720 }).then((l) => x.call('/api/guests/revoke', { id: l.id })); // re-arms with the real clock
    } else link = await makeLink(x);
    const { cookie } = await join(x, link.token, 'Sam');
    const g = connect(t, x, cookie);
    await g.wait('state');
    let got = 0; let aborted = false;
    const res = await new Promise((r) => http.get(x.url + '/hls/x/big.ts', { headers: { cookie } }, r));
    res.on('error', () => {}); res.on('close', () => { aborted = !res.complete; });
    res.once('data', (d) => { got += d.length; res.pause(); });
    await until('download began', () => got);
    await end(link);
    assert.equal((await g.wait('bye')).reason, 'ended', name);
    res.resume();
    await until(`${name} cuts the download`, () => aborted);
    for (const p of ['/hls/x/index.m3u8', '/hls/x/low/index.m3u8', '/hls/x/big.ts', '/img/abc', '/api/subs']) {
      assert.equal((await fetch(x.url + p, { headers: { cookie } })).status, 401, `${name} ${p}`);
    }
    const back = connect(t, x, cookie);
    await until('socket refused', () => back.closed);
    assert.equal(back.got.length, 0);
    assert.equal((await join(x, link.token, 'Sam', cookie)).status, 404, `${name}: cannot walk back in`);
    if (name === 'kick') await x.call('/api/guests/revoke', { id: link.id });
  }
  assert.deepEqual((await x.call('/api/guests')).json.links, []);
});

test('nobody can pose as the host, a screen or another guest', async (t) => {
  const hash = require('node:crypto').createHash('sha256').update('tvtok').digest('hex');
  const x = await v2(t, { seed: { xtream: null, sessions: {}, tvs: { [hash]: { id: 'aaaaaaaaaaaa', name: 'Den', trimMs: 0 } } } });
  const { token } = await makeLink(x, { maxPeople: 20 });
  const name = async (n) => { await join(x, token, n); return (await people(x)).at(-1).name; };
  const { skeleton } = require('../lib/guests');
  for (const n of ['Host', 'host', ' H\u200bost', 'H\u043est', 'ＨＯＳＴ', 'H0st', '\u202eHost', 'H o s t', 'Hóst', 'Host \u2713', '\u041d\u043e\u0455\u0442', 'den']) {
    const got = await name(n);
    assert.match(got, / \d+$/, n);
    assert.doesNotMatch(got, /[\u200b\u202e]/);
  }
  const all = (await people(x)).map((p) => skeleton(p.name));
  assert.equal(new Set(all).size, all.length);
  assert.equal(await name('Sam'), 'Sam');
  assert.equal(await name('S\u0430m'), 'S\u0430m 2');
  assert.ok([...await name('x'.repeat(200))].length <= 30);
  await x.control('setting', { hostName: 'Sam' });
  assert.ok(!(await people(x)).some((p) => p.name === 'Sam'), 'a guest gives way to the host');
  assert.equal((await x.control('setting', { hostName: '\u200b' })).status, 400);
});

test('chat: names, limits, mute, delete, off, and never saved', async (t) => {
  const x = await v2(t);
  const logs = [];
  const { error, log } = console;
  console.error = console.log = (...a) => logs.push(a.join(' '));
  t.after(() => { console.error = error; console.log = log; });
  const { token } = await makeLink(x);
  const { cookie } = await join(x, token, 'Sam');
  const [host, a, b] = [connect(t, x, x.cookie()), connect(t, x, cookie), connect(t, x, cookie)];
  for (const c of [host, a, b]) assert.deepEqual((await c.wait('chats')), { t: 'chats', list: [], on: true });

  a.say({ t: 'chat', text: '  hi\u202e\u0000 there\nZQXCHAT ' });
  const seen = (await host.wait('chat')).m;
  assert.deepEqual([seen.name, seen.role, seen.mine, seen.text], ['Sam', 'guest', false, 'hi there ZQXCHAT']);
  assert.equal((await a.wait('chat')).m.mine, true);
  assert.deepEqual(Object.keys(seen).sort(), ['at', 'id', 'mine', 'name', 'role', 'text']);
  host.say({ t: 'chat', text: '🎬'.repeat(300) });
  assert.equal((await a.wait('chat', (m) => m.m.role === 'admin')).m.name, 'Host');
  a.say({ t: 'chat', text: 'x'.repeat(301) });
  a.say({ t: 'chat', text: '\u200b\u2800' });
  a.say({ t: 'chat', text: 5 });
  await until('refusals', () => a.of('chatNo').length === 3);
  for (let i = 0; i < 6; i++) (i % 2 ? a : b).say({ t: 'chat', text: `m${i}` });
  await until('slow down', () => [...a.of('chatNo'), ...b.of('chatNo')].length === 5);
  assert.equal(host.of('chat').filter((m) => m.m.role === 'guest').length, 5, 'two sockets share one allowance');

  for (let i = 0; i < 20; i++) a.say({ t: 'react', e: 'heart' });
  a.say({ t: 'react', e: '<b>' });
  for (let i = 0; i < 12; i++) host.say({ t: 'react', e: 'fire' });
  await sleep(200);
  assert.deepEqual(host.of('react')[0], { t: 'react', e: 'heart', name: 'Sam' });
  assert.equal(host.of('react').filter((m) => m.e === 'heart').length <= 12, true);
  assert.equal(host.of('react').length, 20);

  const [{ id }] = await people(x);
  await x.call('/api/guests/mute', { guestId: id, on: true });
  const before = a.of('chatNo').length;
  a.say({ t: 'chat', text: 'muted' });
  await until('muted', () => /muted/.test((a.of('chatNo')[before] || {}).why));

  await x.call('/api/chat/delete', { id: seen.id });
  assert.deepEqual((await a.wait('chatGone')).ids, [seen.id]);
  await x.control('setting', { chat: false });
  await a.wait('chats', (m) => m.on === false && !m.list.length);
  host.say({ t: 'chat', text: 'off' });
  await host.wait('chatNo');
  await x.control('setting', { chat: true });
  assert.ok((await until('back', () => a.of('chats').filter((m) => m.on)[1])).list.length > 3);
  await x.call('/api/chat/clear', {});
  await until('cleared', () => a.of('chatGone')[1]);
  await x.call('/api/tvs/approve', { code: 'none' });
  assert.doesNotMatch(x.saved() + logs.join('\n'), /ZQXCHAT/);
});

test('chat keeps the last 100 only', () => {
  const { Chat } = require('../lib/chat');
  const c = new Chat();
  for (let i = 0; i < 150; i++) c.say({ id: `p${i}`, name: 'n', role: 'tv' }, `t${i}`);
  assert.deepEqual([c.list.length, c.list[0].text], [100, 't50']);
});

test('data saver runs while someone connected wants it', async (t) => {
  const x = await v2(t);
  const a = connect(t, x, x.cookie());
  const b = connect(t, x, x.cookie());
  await a.wait('state'); await b.wait('state');
  a.say({ t: 'quality', low: true }); b.say({ t: 'quality', low: true });
  await until('on', () => x.p.lows);
  const low = await fetch(x.url + '/hls/x/low/index.m3u8', { headers: { cookie: x.cookie() } });
  assert.equal(await low.text(), '#EXTM3U low\n');
  assert.equal((await fetch(x.url + '/hls/x/low/index.m3u8')).status, 401);
  a.ws.close();
  await sleep(80);
  assert.deepEqual(x.p.lows, [true]);
  await x.control('setting', { dataSaver: false });
  await until('off', () => x.p.lows.length === 2);
  assert.equal((await fetch(x.url + '/hls/x/low/index.m3u8', { headers: { cookie: x.cookie() } })).status, 404);
  await x.control('setting', { dataSaver: true });
  await until('on again', () => x.p.lows.length === 3);
  b.ws.close();
  await until('nobody left', () => x.p.lows.length === 4);
  assert.deepEqual(x.p.lows, [true, false, true, false]);
});

const dev = (eth, lo = 5) => `Inter-|   Receive  |  Transmit\n face |bytes    packets\n    lo: ${lo} 1 0\n  eth0:${eth} 1 0\n`;
test('connection figures: resets, month rollover, restart, bounded', () => {
  let now = Date.UTC(2026, 11, 31, 23, 59, 30);
  let bytes = 1e9;
  let saves = 0;
  const store = { data: { netMonths: { '2026-10': { in: 9, out: 9 }, '2026-11': { in: 1, out: 1 }, '2026-12': { in: 100, out: 200 } } }, save() { saves++; }, saveSoon() { saves++; } };
  const { NetStats } = require('../lib/netstats');
  const make = (container = true) => new NetStats(store, { now: () => now, readDev: () => { if (bytes === null) throw new Error('no'); return dev(bytes); }, inContainer: () => container });
  const n = make();
  const run = (secs, step) => { for (let i = 0; i < secs; i++) { now += 1000; step(); n.tick(); } };
  const sam = { id: 'g', name: 'Sam', role: 'guest' };
  run(20, () => { bytes += 1000; n.add(sam, 500); });
  let v = n.view(new Set(['g']), new Set(['g']));
  assert.deepEqual(v.in, { bps: 8000, total: 20000, scope: 'app' });
  assert.deepEqual(v.out, { bps: 4000, total: 10000 });
  assert.deepEqual(v.people, [{ id: 'g', name: 'Sam', role: 'guest', bps: 4000, total: 10000, low: true, phone: false }]);
  assert.deepEqual(v.month, { key: '2026-12', in: 20100, out: 10200 });
  assert.equal(v.history.length, 4);
  bytes = 10; run(1, () => {});
  v = n.view(new Set(), new Set());
  assert.equal(v.in.total, 20000);
  assert.ok(v.in.bps >= 0 && v.in.bps <= 8000);
  run(15, () => { bytes += 1000; });
  v = n.view(new Set(), new Set());
  assert.equal(v.month.key, '2027-01');
  assert.ok(v.month.in > 0 && v.month.in < 15000);
  assert.deepEqual(Object.keys(store.data.netMonths), ['2026-12', '2027-01']);
  assert.equal(saves, 0);
  n.stop();
  assert.equal(saves, 1);
  const kept = v.month.in;
  assert.equal(make().view(new Set(), new Set()).month.in, kept, 'survives a restart');
  assert.equal(make(false).scope, 'machine');
  run(700, () => {});
  assert.equal(n.people.size, 0);
  assert.equal(n.out.total, 10000);
  assert.equal(n.history.length, 120);
  for (let i = 0; i < 900; i++) n.add({ id: `p${i}` }, 1);
  assert.equal(n.people.size, 500);
  bytes = null; n.tick();
  assert.deepEqual(n.view(new Set(), new Set()).in, { bps: null, total: null, scope: null });
});

test('connection figures: per person, host only, a cancelled download counts what was sent', async (t) => {
  let eth = 1000;
  const x = await v2(t, { net: { readDev: () => dev(eth += 1000), inContainer: () => true } });
  x.p.big = path.join(x.data, 'big.ts');
  fs.writeFileSync(x.p.big, Buffer.alloc(40e6));
  const { token } = await makeLink(x);
  const sam = (await join(x, token, 'Sam')).cookie;
  const kim = (await join(x, token, 'Kim')).cookie;
  const g = connect(t, x, sam);
  const k = connect(t, x, kim);
  await g.wait('state'); await k.wait('state');
  const res = await new Promise((r) => http.get(x.url + '/hls/x/big.ts', { headers: { cookie: sam } }, r));
  res.on('error', () => {});
  let got = 0;
  await new Promise((r) => res.on('data', (d) => { got += d.length; if (got > 1e6) { res.destroy(); r(); } }));
  fs.writeFileSync(x.p.big, Buffer.alloc(3e6));
  assert.equal((await (await fetch(x.url + '/hls/x/big.ts', { headers: { cookie: kim } })).arrayBuffer()).byteLength, 3e6);
  await sleep(1100);
  const h = connect(t, x, x.cookie());
  await h.wait('state');
  g.say({ t: 'net', on: true });
  h.say({ t: 'net', on: true });
  const v = await h.wait('net');
  const [s2, k2] = ['Sam', 'Kim'].map((n) => v.people.find((p) => p.name === n));
  assert.ok(s2.total >= 1e6 - 1e5 && s2.total < 30e6, `sent ${s2.total}, read ${got}`);
  assert.ok(k2.total >= 3e6 && k2.total < 3.05e6, `${k2.total}`);
  assert.ok(v.out.total >= s2.total + k2.total);
  assert.equal(v.in.scope, 'app');
  assert.ok(v.in.total > 0);
  assert.doesNotMatch(JSON.stringify(v), /127\.0\.0\.1|::1|eth0|localhost|SECRET/);
  await until('keeps coming', () => h.of('net').length > 1);
  assert.equal(g.of('net').length, 0);
});

test('join page files and quiet errors', async (t) => {
  const x = await v2(t);
  const has = fs.existsSync(path.join(__dirname, '../public/join.html'));
  const r = await fetch(x.url + '/join');
  assert.equal(r.status, has ? 200 : 404);
  await makeLink(x);
  assert.deepEqual((await x.call('/healthz', undefined, '')).json, { ok: true });
});
