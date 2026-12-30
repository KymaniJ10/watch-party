'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { ADMIN, EPOCH, sleep, app, boot, shutdown, start, finish, Client, near, playing, secrets, assertNoSecrets } = require('./helpers');

let mock;
const admin = new Client();
const tv = new Client();
let streams;

test.before(async () => { ({ mock } = await start()); });
test.after(async () => {
  for (const c of [admin, tv]) if (c.ws) c.ws.terminate();
  await finish();
});

test('everything private is refused before login', async () => {
  const c = new Client();
  for (const u of ['/api/me', '/api/live/categories', '/api/live/channels', '/api/catalogs', '/api/search?q=x', '/api/tvs', '/hls/x/index.m3u8', '/hls/x/seg000000.ts']) {
    const { status } = await c.get(u);
    assert.ok([401, 403].includes(status), `${u} -> ${status}`);
  }
  for (const u of ['/api/play', '/api/control', '/api/xtream/login', '/api/tvs/approve', '/api/tvs/remove']) {
    const { status } = await c.post(u);
    assert.ok([401, 403].includes(status), `${u} -> ${status}`);
  }
  await assert.rejects(c.connect());
  assert.equal((await c.get('/')).status, 200);
  assert.equal((await c.get('/tv')).status, 200);
  assert.equal((await c.get('/vendor/hls.min.js')).status, 200);
  const page = await c.get('/tv');
  assert.match(page.headers.get('content-security-policy') || '', /default-src 'self'/);
});

test('path traversal does not escape the static folder', async () => {
  for (const p of ['/../lib/config.js', '/%2e%2e/lib/config.js', '/..%2flib%2fconfig.js', '/package.json', '/.env']) {
    const text = await new Promise((resolve, reject) => { // raw socket: fetch would normalise the path
      let d = '';
      net.connect(app.port, '127.0.0.1', function () { this.write(`GET ${p} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`); })
        .on('data', (b) => { d += b; }).on('end', () => resolve(d)).on('error', reject);
    });
    assert.doesNotMatch(text, /^HTTP\/1\.1 200/, p);
  }
});

test('admin login, cross-site posts refused', async () => {
  assert.equal((await admin.post('/api/login', { password: 'nope' })).status, 401);
  assert.equal((await admin.post('/api/login', { password: ADMIN })).status, 200);
  assert.ok(admin.jar.wp_admin);
  const evil = await admin.post('/api/control', { action: 'stop' }, { origin: 'https://evil.example' });
  assert.ok(evil.status >= 400);
  const form = await admin.req('POST', '/api/control', { action: 'stop' }, { 'content-type': 'text/plain' });
  assert.ok(form.status >= 400);
  const me = await admin.ok(admin.get('/api/me'));
  assert.equal(me.xtream.signedIn, false);
  assert.deepEqual(me.addons, { catalog: 1, stream: 1 });
  await admin.connect();
  assert.equal(admin.state.status, 'idle');
});

test('Xtream login, categories and channels', async () => {
  assert.equal((await admin.post('/api/xtream/login', { username: mock.USER, password: 'wrong' })).status, 400);
  await admin.ok(admin.post('/api/xtream/login', { username: mock.USER, password: mock.PASS }));
  assert.equal((await admin.ok(admin.get('/api/me'))).xtream.signedIn, true);
  assert.equal((await admin.ok(admin.get('/api/live/categories'))).length, 2);
  assert.equal((await admin.ok(admin.get('/api/live/channels?cat=1'))).length, 200);
  assert.equal((await admin.ok(admin.get('/api/live/channels?q=sport%20399')))[0].name, 'Sport 399');
});

test('TV pairs with the code on its screen', async () => {
  const hello = await tv.ok(tv.post('/api/tv/hello'));
  assert.equal(hello.approved, false);
  assert.match(hello.code, /^\d{6}$/);
  assert.equal((await tv.ok(tv.post('/api/tv/hello'))).code, hello.code, 'code is stable while polling');
  assert.ok(!(await admin.get('/api/tvs')).text.includes(hello.code), 'codes are not listed');
  assert.ok((await admin.post('/api/tvs/approve', { code: 'zzzzzz', name: 'x' })).status >= 400);
  await admin.ok(admin.post('/api/tvs/approve', { code: hello.code, name: 'Lounge' }));
  assert.deepEqual(await tv.ok(tv.post('/api/tv/hello')), { approved: true, name: 'Lounge' });
  assert.ok((await tv.get('/api/me')).status >= 400, 'a TV is not an admin');
  assert.ok((await tv.post('/api/control', { action: 'stop' })).status >= 400);
  await tv.connect();
  tv.ws.send(JSON.stringify({ t: 'ping', c: 123 }));
  tv.ws.send(JSON.stringify({ t: 'report', driftMs: 12, playing: true, ready: true }));
  tv.ws.send('not json');
  await sleep(1500);
  const pong = tv.msgs.find((m) => m.t === 'pong');
  assert.equal(pong.c, 123);
  near(pong.s, Date.now(), 5000, 'server clock');
  const { tvs } = await admin.ok(admin.get('/api/tvs'));
  assert.equal(tvs.length, 1);
  assert.equal(tvs[0].online, true);
  assert.equal(tvs[0].report.driftMs, 12);
  assert.ok(admin.msgs.some((m) => m.t === 'tvs'));
  await admin.ok(admin.post('/api/tvs/trim', { id: tvs[0].id, trimMs: 99999 }));
  await sleep(300);
  assert.equal(tv.trimMs, 2000, 'trim is clamped and pushed to the TV');
});

test('live channel plays from one upstream connection', async () => {
  const [{ id }] = await admin.ok(admin.get('/api/live/channels?cat=1'));
  await admin.ok(admin.post('/api/play', { kind: 'live', id }));
  const s = await admin.until('live playing', (x) => x.live && playing(x), 60000);
  await tv.until('TV sees it too', (x) => x.sid === s.sid);
  assert.equal(s.mode, 'copy');

  const pl = await tv.get(`/hls/${s.sid}/index.m3u8`);
  assert.equal(pl.status, 200);
  const names = pl.text.match(/^seg\d{6}\.ts$/gm);
  const dates = [...pl.text.matchAll(/#EXT-X-PROGRAM-DATE-TIME:(.+)/g)].map((m) => (Date.parse(m[1]) - EPOCH) / 1000);
  const durs = [...pl.text.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
  assert.equal(dates.length, names.length);
  dates.forEach((d, i) => { if (i) near(d, dates[i - 1] + durs[i - 1], 0.01, 'timeline is continuous'); });
  assert.ok(!pl.text.includes('ENDLIST'));
  const seg = await tv.get(`/hls/${s.sid}/${names[0]}`);
  assert.equal(seg.status, 200);
  assert.equal(seg.buf[0], 0x47, 'MPEG-TS sync byte');
  assert.ok([400, 403, 404].includes((await tv.get(`/hls/${s.sid}/..%2f..%2fstate.json`)).status));

  // The clock must never run past what exists.
  for (let i = 0; i < 12; i++) { await sleep(500); assert.ok(admin.pos() <= admin.state.edge + 5, 'position is behind the edge'); }

  await admin.ok(admin.post('/api/play', { kind: 'live', id: String(Number(id) + 1) }));
  await admin.until('switched channel', (x) => playing(x) && x.sid !== s.sid, 60000);
  assert.equal(mock.rec.violations, 0, 'old connection closed before the new one opened');
  assert.notEqual((await tv.get(`/hls/${s.sid}/index.m3u8`)).status, 200, 'old session is gone');
});

test('live can be paused and returned to the live edge', async () => {
  await admin.control('pause');
  const a = await admin.until('paused', (x) => x.status === 'paused' && !x.running);
  await sleep(6000);
  near(admin.state.anchorPos, a.anchorPos, 0.01, 'pause holds');
  await admin.control('resume');
  await admin.until('resumed', playing);
  const behind = admin.state.edge - admin.pos();
  await admin.control('live');
  await sleep(500);
  assert.ok(admin.state.edge - admin.pos() <= behind + 0.5, 'go live does not fall further behind');
  assert.equal(mock.rec.violations, 0);
});

test('browse, search, details and streams', async () => {
  const cats = await admin.ok(admin.get('/api/catalogs'));
  const movies = cats.find((c) => c.browsable && c.type === 'movie');
  assert.equal(cats.find((c) => c.id === 'search').browsable, false);
  const q = `/api/catalog?key=${encodeURIComponent(movies.key)}`;
  const p1 = await admin.ok(admin.get(q));
  const p2 = await admin.ok(admin.get(q + '&skip=20&genre=Horror'));
  assert.equal(p1.length, 20);
  assert.notEqual(p1[0].id, p2[0].id);
  assert.ok(mock.rec.skips.includes(20) && mock.rec.genres.includes('Horror'));
  const found = await admin.ok(admin.get('/api/search?q=living%20dead'));
  assert.equal(found[0].id, 'tt0063350');
  const show = await admin.ok(admin.get('/api/meta?type=series&id=tt0903747'));
  assert.deepEqual(show.videos.map((v) => `${v.season}x${v.episode}`), ['1x1', '1x2', '2x1']);
  const meta = await admin.ok(admin.get('/api/meta?type=movie&id=tt0063350'));
  const r = await admin.ok(admin.get(`/api/streams?type=movie&id=${meta.videoId}`));
  assert.equal(r.skipped, 1);
  assert.equal(r.streams.length, 44);
  const [avc, hevc] = r.streams;
  assert.deepEqual([avc.tags.res, avc.tags.codec, avc.tags.direct, avc.tags.sizeBytes], ['1080p', 'h264', true, 18300000000]);
  assert.deepEqual([hevc.tags.res, hevc.tags.codec, hevc.tags.direct], ['2160p', 'hevc', false]);
  streams = Object.fromEntries(r.streams.map((s) => [s.detail.split('\n')[0].replace('📁 ', ''), s.handle]));
});

const playVod = (name, extra = {}) => admin.ok(admin.post('/api/play', { kind: 'vod', handle: streams[name], title: name, poster: '', ...extra }));

test('movie: play, pause, resume, seek, switch audio', async () => {
  await playVod('long h264');
  let s = await admin.until('movie playing', (x) => !x.live && playing(x), 60000);
  assert.equal(s.mode, 'copy');
  near(s.duration, mock.LONG, 2, 'duration');
  assert.equal(s.audio.length, 2);
  assert.equal(s.audioIndex, s.audio[1].index, 'English is picked over the first (French) track');

  await sleep(3000);
  const t0 = admin.pos(); await sleep(2000);
  near(admin.pos() - t0, 2, 0.3, 'clock runs at real time');

  await admin.control('pause');
  await admin.until('paused', (x) => x.status === 'paused' && !x.running);
  const held = admin.pos(); await sleep(1500);
  assert.equal(admin.pos(), held);
  await admin.control('resume');
  await admin.until('resumed', playing);
  near(admin.pos(), held, 1, 'resumes where it paused');

  s = await admin.until('30s buffered', (x) => x.edge > 60, 30000);
  await admin.control('seek', 30);
  await admin.until('seek inside the buffer', (x) => playing(x) && Math.abs(admin.pos() - 30) < 3);
  assert.equal(admin.state.sid, s.sid, 'no restart needed');

  await admin.control('seek', 1000);
  await admin.until('seek past the buffer', (x) => playing(x) && x.sid !== s.sid, 30000);
  near(admin.pos(), 1000, 8, 'position after far seek');
  assert.equal((await tv.get(`/hls/${admin.state.sid}/index.m3u8`)).status, 200);

  const sid = admin.state.sid;
  const before = admin.pos();
  await admin.control('audio', s.audio[0].index);
  await admin.until('audio switched', (x) => playing(x) && x.sid !== sid && x.audioIndex === s.audio[0].index, 30000);
  near(admin.pos(), before, 12, 'audio switch keeps the place');
});

test('movie ends cleanly', async () => {
  await admin.control('seek', mock.LONG - 8);
  await admin.until('ended', (x) => x.status === 'ended' && !x.running, 60000);
});

test('10-bit HEVC with required headers, and interlaced video, are transcoded', async () => {
  await playVod('hevc 10-bit');
  let s = await admin.until('hevc playing', (x) => x.title === 'hevc 10-bit' && playing(x), 60000);
  assert.equal(s.mode, 'transcode');
  assert.equal(mock.rec.badHeaders, 0);
  const seg = await tv.get(`/hls/${s.sid}/seg000000.ts`);
  const file = path.join(app.dirs.data, 'probe.ts');
  fs.writeFileSync(file, seg.buf);
  const out = require('child_process').execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'csv=p=0', file]).toString();
  assert.match(out, /h264,yuv420p/);
  assert.match(out, /aac/);
  await playVod('interlaced');
  s = await admin.until('interlaced playing', (x) => x.title === 'interlaced' && playing(x), 60000);
  assert.equal(s.mode, 'transcode');
});

test('a dead link reports an error, and an expired handle is refused', async () => {
  await playVod('dead');
  const s = await admin.until('error', (x) => x.status === 'error', 60000);
  assert.ok(s.error);
  assert.ok((await admin.post('/api/play', { kind: 'vod', handle: 'gone', title: 'x', poster: '' })).status >= 400);
});

test('rapid channel hopping settles on the last choice', async () => {
  for (const id of ['1003', '1004', '1005']) { await admin.ok(admin.post('/api/play', { kind: 'live', id })); await sleep(150); }
  await admin.until('last channel wins', (x) => x.title === 'News 6' && playing(x), 60000);
  assert.equal(mock.rec.violations, 0);
  assert.equal(mock.rec.liveActive, 1);
});

test('stop closes the upstream and cleans up', async () => {
  await admin.control('stop');
  await admin.until('idle', (x) => x.status === 'idle' && x.sid === null);
  await sleep(1000);
  assert.equal(mock.rec.liveActive, 0);
  const left = fs.readdirSync(app.dirs.hls, { recursive: true }).filter((f) => String(f).endsWith('.ts'));
  assert.deepEqual(left, []);
});

// ---------------------------------------------------------------- version 2

const FILM = { type: 'movie', metaId: 'tmdb:1', videoId: 'tmdb:1', title: 'Subtitled film', poster: '' };
const SHOW = 'tt0903747';
const ep = (season, episode) => ({
  type: 'series', metaId: SHOW, videoId: `${SHOW}:${season}:${episode}`, showTitle: 'Mock Series', title: `Mock Series S${season}E${episode}`, season, episode, poster: '',
});
const handleFor = async (item, i = 0) => (await admin.ok(admin.get(`/api/streams?type=${item.type}&id=${encodeURIComponent(item.videoId)}`))).streams[i].handle;
const playItem = async (item, { stream = 0, ...extra } = {}) =>
  admin.ok(admin.post('/api/play', { kind: 'vod', handle: await handleFor(item, stream), ...item, ...extra }));
const isPlaying = (videoId) => (x) => playing(x) && x.item && x.item.videoId === videoId;
const history = () => admin.ok(admin.get('/api/history'));
const queue = () => admin.ok(admin.get('/api/queue'));

/** Seconds (mod 20) shown by a session's first picture: frame n of the film is grey level 20 + n mod 200, at 10 fps. */
async function firstPicture(sid) {
  const file = path.join(app.dirs.data, 'frame.ts');
  fs.writeFileSync(file, (await tv.get(`/hls/${sid}/seg000000.ts`)).buf);
  const raw = require('child_process').execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-']);
  return (raw[500] - 20) / 10;
}
async function assertBaseIsTrue() {
  const d = Math.abs(await firstPicture(admin.state.sid) - (admin.state.base % 20));
  const off = Math.min(d, 20 - d);
  assert.ok(off <= 0.25, `base says ${admin.state.base} s but the picture is ${off.toFixed(2)} s away from that`);
}

test('pictures come from us, for viewers only', async () => {
  const [film] = await admin.ok(admin.get('/api/search?q=living%20dead'));
  assert.match(film.poster, /^\/img\/[\w-]+$/);
  const [chan] = await admin.ok(admin.get('/api/live/channels?q=news%201'));
  assert.match(chan.logo, /^\/img\//);
  const meta = await admin.ok(admin.get('/api/meta?type=movie&id=tmdb:1'));
  assert.match(meta.background, /^\/img\//);
  for (const link of [film.poster, chan.logo, meta.background]) {
    const pic = await tv.get(link);
    assert.equal(pic.status, 200);
    assert.equal(pic.headers.get('content-type'), 'image/png');
    assert.ok(pic.buf.equals(mock.PNG));
    assert.ok([401, 403].includes((await new Client().get(link)).status), 'refused when signed out');
  }
  const t = film.poster.slice(5);
  const flip = (i) => t.slice(0, i) + (t[i] === 'A' ? 'B' : 'A') + t.slice(i + 1);
  for (const bad of [flip(2), flip(20), flip(t.length - 8), 'abc', Buffer.from(mock.url).toString('base64url'), encodeURIComponent('https://evil.example/a.png')]) {
    assert.equal((await admin.get('/img/' + bad)).status, 404, 'forged link');
  }
  await playItem({ ...FILM, poster: film.poster });
  await admin.until('poster kept', (x) => x.title === FILM.title && x.poster === film.poster);
  await playItem({ ...FILM, title: 'Raw poster', poster: 'https://evil.example/a.png' });
  assert.equal((await admin.until('raw poster dropped', (x) => x.title === 'Raw poster')).poster, '');
  await admin.control('stop');
});

test('favourite and recent channels', async () => {
  await admin.ok(admin.post('/api/live/favourite', { id: '1003', on: true }));
  const favs = await admin.ok(admin.get('/api/live/channels?fav=1'));
  assert.deepEqual(favs.map((c) => [c.id, c.fav]), [['1003', true]]);
  assert.equal((await admin.ok(admin.get('/api/live/channels?q=news%201')))[0].fav, false);
  await admin.ok(admin.post('/api/live/favourite', { id: '1000', on: true }));
  await admin.ok(admin.post('/api/live/favourite', { id: '1000', on: false }));
  assert.equal((await admin.ok(admin.get('/api/live/channels?fav=1'))).length, 1);
  const recent = await admin.ok(admin.get('/api/live/recent'));
  assert.equal(recent[0].id, '1005', 'the last channel watched comes first');
  assert.equal(new Set(recent.map((c) => c.id)).size, recent.length);
});

test('guide: decoded, cached, gentle on the panel', async () => {
  const g = await admin.ok(admin.get('/api/live/guide?ids=1000,1001,1002'));
  assert.equal(g['1000'][0].title, 'Café News 1000', 'finished programmes are dropped');
  assert.equal(g['1000'][1].title, 'Later');
  assert.ok(g['1000'][0].start < Date.now() / 1000 && g['1000'][0].end > Date.now() / 1000);
  assert.deepEqual(g['1002'], [], 'one failing channel does not break the rest');
  const calls = mock.rec.epgCalls;
  await admin.ok(admin.get('/api/live/guide?ids=1000,1001'));
  assert.equal(mock.rec.epgCalls, calls, 'second look is cached');
  await admin.ok(admin.get(`/api/live/guide?ids=${Array.from({ length: 20 }, (_, i) => 1100 + i)}`));
  assert.ok(mock.rec.epgMaxActive <= 4, `${mock.rec.epgMaxActive} guide requests at once`);
});

const AGENT = 'IPTVSmarters/3.1 (Test; Box)';
const DEFAULT_AGENT = 'VLC/3.0.21 LibVLC/3.0.21';
const setAgent = (userAgent) => admin.post('/api/xtream/useragent', { userAgent });
const xtreamInfo = async () => (await admin.ok(admin.get('/api/me'))).xtream;

test('Xtream user agent: reaches the panel, and only the panel', async () => {
  const before = await xtreamInfo();
  assert.equal(before.defaultUserAgent, DEFAULT_AGENT);
  // Everything asked of the panel so far, with nothing configured.
  for (const kind of ['player_api.php', 'live', 'pics']) assert.ok(mock.rec.agents.xtream.some(([k]) => k === kind), `no ${kind} request yet`);
  assert.deepEqual(mock.rec.agents.xtream.filter(([, ua]) => ua !== DEFAULT_AGENT), [], 'the default looks like VLC everywhere');
  assert.ok((await tv.post('/api/xtream/useragent', { userAgent: 'x' })).status >= 400, 'admin only');
  for (const bad of ['a\r\nX-Evil: 1', 'a\nb', 'x'.repeat(201)]) assert.equal((await setAgent(bad)).status, 400);
  assert.equal((await xtreamInfo()).userAgent, before.userAgent, 'refused values change nothing');

  await admin.ok(setAgent(AGENT));
  assert.equal((await xtreamInfo()).userAgent, AGENT);
  const { agents } = mock.rec;
  agents.xtream.length = agents.other.length = 0;
  await admin.ok(admin.post('/api/xtream/login', { username: mock.USER, password: mock.PASS }));
  const list = await admin.ok(admin.get('/api/live/channels?q=news'));
  await tv.get(list[4].logo); // not looked at before, so not cached
  await admin.ok(admin.post('/api/play', { kind: 'live', id: '1004' }));
  await admin.until('live playing', (x) => x.live && playing(x), 60000);
  await playItem(FILM);
  await admin.until('film playing', isPlaying('tmdb:1'), 60000);
  await admin.control('stop');

  const count = (kind) => agents.xtream.filter(([k]) => k === kind).length;
  assert.ok(count('player_api.php') >= 2 && count('live') >= 2 && count('pics') === 1, JSON.stringify(agents.xtream));
  assert.deepEqual(agents.xtream.filter(([, ua]) => ua !== AGENT), [], 'every panel request uses it, ffprobe and ffmpeg included');
  assert.ok(agents.other.some(([k]) => k === 'media') && agents.other.some(([k]) => k === mock.STREAM_ID));
  assert.deepEqual(agents.other.filter(([, ua]) => ua.includes('IPTVSmarters')), [], 'addons and film hosts never see it');
});

test('subtitles: embedded, right after starting part-way and seeking', async () => {
  await playItem(FILM, { startAt: 123 });
  const s = await admin.until('film playing', isPlaying('tmdb:1'), 60000);
  near(admin.pos(), 123, 9, 'starts where asked');
  await assertBaseIsTrue();
  assert.equal(s.video.width, 64);
  const embedded = s.subs.filter((x) => x.kind === 'embedded');
  assert.deepEqual(embedded.map((x) => x.lang.slice(0, 2)), ['en', 'fr']);

  await admin.control('subtitle', embedded[0].id);
  await admin.until('subtitle on', (x) => x.subId === embedded[0].id && playing(x), 30000);
  let c;
  const at = async (t) => {
    c = await tv.ok(tv.get('/api/subs?from=0'));
    return c.cues.find((q) => q.t === `Embedded at ${t}`);
  };
  const cue = await admin.wait('the cue for 130 s', () => at(130), 20000);
  near(cue.s, 130, 0.15, 'cue start');
  near(cue.e, 132, 0.15, 'cue end');
  assert.equal(c.rev, admin.state.subRev);
  // Cues ready at once arrive with a new subRev, later ones with a 'cues' message.
  assert.ok(tv.msgs.some((m) => m.t === 'cues' || (m.t === 'state' && m.state.subRev === c.rev)), 'viewers are told about new cues');
  assert.ok((await new Client().get('/api/subs')).status >= 400);

  await admin.control('subOffset', 1500);
  await admin.until('offset', (x) => x.subOffsetMs === 1500);
  near((await at(130)).s, 130, 0.15, 'the offset is applied by viewers, not to the cues');
  await admin.control('subOffset', 9e6);
  await admin.until('offset clamped', (x) => x.subOffsetMs === 60000);
  await admin.control('subOffset', 0);

  const { sid } = admin.state;
  await admin.control('seek', 40);
  await admin.until('restarted earlier', (x) => playing(x) && x.sid !== sid, 30000);
  await assertBaseIsTrue();
  assert.equal(admin.state.subId, embedded[0].id, 'choice survives a seek');
  near((await admin.wait('the cue for 45 s', () => at(45), 20000)).s, 45, 0.15, 'cue after a seek');
});

test('subtitles: from an addon, both encodings, unsafe links refused', async () => {
  await admin.until('addon subtitles listed', (x) => x.subs.some((q) => q.kind === 'external'), 20000);
  const ext = admin.state.subs.filter((q) => q.kind === 'external');
  assert.equal(ext[0].lang.slice(0, 2), 'en', 'preferred language first');
  const texts = [];
  for (const { id, lang } of ext) {
    const res = await admin.post('/api/control', { action: 'subtitle', value: id });
    await sleep(1500);
    if (res.status !== 200 || admin.state.subId !== id) continue;
    const hit = (await tv.ok(tv.get('/api/subs'))).cues.find((q) => Math.abs(q.s - 50) < 0.01);
    if (hit) texts.push([lang.slice(0, 2), hit.t]);
  }
  assert.ok(texts.some(([l, t]) => l === 'en' && t === 'External Привет 50'), JSON.stringify(texts));
  assert.ok(texts.some(([l, t]) => l === 'fr' && t === 'Café crème 50'), JSON.stringify(texts));
  await admin.control('subtitle', null);
  await admin.until('subtitles off', (x) => x.subId === null);
  assert.equal(mock.rec.forbiddenHits, 0, 'a subtitle link reached another service on this machine');
});

test('TVs may only control when allowed, and only the basics', async () => {
  const can = async (action, value) => (await tv.post('/api/control', { action, value })).status === 200;
  assert.equal(tv.you.admin, false);
  assert.equal(tv.you.canControl, false);
  assert.equal(admin.you.admin, true);
  assert.equal(await can('pause'), false);
  await admin.control('setting', { viewerControl: true });
  await tv.wait('TV may control', () => tv.you.canControl);
  assert.equal(await can('pause'), true);
  await admin.until('paused by the TV', (x) => x.status === 'paused');
  assert.equal(await can('resume'), true);
  await admin.until('resumed by the TV', playing);
  for (const [a, v] of [['stop'], ['next'], ['cancelNext'], ['sleep', 1], ['setting', { viewerControl: false }], ['subOffset', 100]]) {
    assert.equal(await can(a, v), false, `${a} stays admin only`);
  }
  assert.ok((await tv.post('/api/queue/clear')).status >= 400);
  assert.ok((await tv.get('/api/history')).status >= 400);
  await admin.control('setting', { viewerControl: false });
  await tv.wait('TV may no longer control', () => !tv.you.canControl);
  assert.equal(await can('pause'), false);
});

test('TV volume, name and identify', async () => {
  const row = async () => (await admin.ok(admin.get('/api/tvs'))).tvs[0];
  const { id } = await row();
  await admin.ok(admin.post('/api/tvs/volume', { id, volume: 35, muted: true }));
  await tv.wait('volume pushed', () => tv.msgs.some((m) => m.t === 'volume' && m.volume === 35 && m.muted === true));
  tv.ws.send(JSON.stringify({ t: 'volume', volume: 60, muted: false, canVolume: true }));
  await admin.wait('volume reported back', async () => { const t = await row(); return t.volume === 60 && t.muted === false && t.canVolume === true; });
  await admin.post('/api/tvs/volume', { id, volume: 900, muted: false });
  assert.ok((await row()).volume <= 100);
  await admin.ok(admin.post('/api/tvs/rename', { id, name: 'Cinema' }));
  assert.equal((await row()).name, 'Cinema');
  await admin.ok(admin.post('/api/tvs/identify', { id }));
  await tv.wait('identify', () => tv.msgs.some((m) => m.t === 'identify' && m.name === 'Cinema'));
});

test('continue watching: saved on stop, resumes in place, removable', async () => {
  await admin.control('seek', 100);
  await admin.until('at 100 s', (x) => playing(x) && Math.abs(admin.pos() - 100) < 9, 30000);
  await admin.control('stop');
  await admin.until('idle', (x) => x.status === 'idle');
  const row = await admin.wait('history row', async () => (await history()).find((h) => h.videoId === 'tmdb:1'));
  near(row.position, 100, 12, 'saved position');
  near(row.duration, mock.SUBBED, 2, 'saved duration');
  assert.ok(row.key && !('handle' in row) && !('url' in row));
  await admin.ok(admin.post('/api/history/resume', { key: row.key }));
  await admin.until('resumed', isPlaying('tmdb:1'), 60000);
  near(admin.pos(), row.position, 9, 'resume position');
  await admin.control('stop');
  await admin.until('idle', (x) => x.status === 'idle');
  await admin.ok(admin.post('/api/history/remove', { key: row.key }));
  assert.ok(!(await history()).some((h) => h.videoId === 'tmdb:1'));
});

test('episodes: countdown, cancel, next, and the same release is kept', async () => {
  await admin.control('setting', { autoNext: true });
  await playItem(ep(1, 1), { stream: 1 });
  await admin.until('S1E1', isPlaying(`${SHOW}:1:1`), 60000);
  await admin.control('seek', 15);
  await admin.wait('countdown', () => admin.party.next, 30000);
  near((admin.party.next.at - Date.now()) / 1000, 10, 3, 'countdown length');
  await admin.control('cancelNext');
  await admin.wait('cancelled', () => !admin.party.next);
  await sleep(11000);
  assert.equal(admin.state.item.videoId, `${SHOW}:1:1`, 'cancelled means it stays put');
  assert.equal(admin.state.status, 'ended');

  const row = (await history()).find((h) => h.metaId === SHOW);
  assert.deepEqual([row.videoId, row.next, row.position], [`${SHOW}:1:2`, true, 0], 'continue watching offers the next episode');

  mock.rec.mediaOpens.length = 0;
  await admin.control('next');
  await admin.until('S1E2 by request', isPlaying(`${SHOW}:1:2`), 60000);
  assert.deepEqual([...new Set(mock.rec.mediaOpens)], ['short-grpA.mkv'], 'same release as before, not the first in the list');
  await admin.control('seek', 15);
  await admin.until('S2E1 by itself', isPlaying(`${SHOW}:2:1`), 60000);
  await admin.control('seek', 15);
  await admin.until('last episode ended', (x) => x.status === 'ended', 30000);
  await sleep(1000);
  assert.equal(admin.party.next, null, 'nothing after the last episode');
  assert.ok(!(await history()).some((h) => h.metaId === SHOW), 'a finished show leaves continue watching');
});

test('queue: order, and it survives a restart', async () => {
  await admin.ok(admin.post('/api/queue/add', { kind: 'vod', handle: await handleFor(FILM), ...FILM }));
  await admin.ok(admin.post('/api/queue/add', { type: 'movie', metaId: 'tmdb:2', videoId: 'tmdb:2', title: 'Dead first choice', poster: '' }));
  await admin.ok(admin.post('/api/queue/add', ep(1, 1)));
  let q = await queue();
  const ids = () => q.map((x) => x.videoId);
  assert.deepEqual(ids(), ['tmdb:1', 'tmdb:2', `${SHOW}:1:1`]);
  await admin.ok(admin.post('/api/queue/move', { qid: q[1].qid, to: 0 }));
  await admin.ok(admin.post('/api/queue/remove', { qid: q[0].qid }));
  q = await queue();
  assert.deepEqual(ids(), ['tmdb:2', `${SHOW}:1:1`]);
  await admin.wait('queue in party state', () => admin.party.queue.length === 2);
  await shutdown();
  await boot();
  q = await queue();
  assert.deepEqual(ids(), ['tmdb:2', `${SHOW}:1:1`]);
  assert.equal((await admin.ok(admin.get('/api/live/channels?fav=1'))).length, 1, 'favourites survive too');
  const [t] = (await admin.ok(admin.get('/api/tvs'))).tvs;
  assert.deepEqual([t.name, t.trimMs], ['Cinema', 2000]);
  await Promise.all([admin.connect(), tv.connect()]);
});

test('queue: a dead first choice falls through, then the queue runs on', async () => {
  mock.rec.mediaOpens.length = 0;
  await admin.control('next');
  await admin.until('the working stream', isPlaying('tmdb:2'), 90000);
  assert.deepEqual([...new Set(mock.rec.mediaOpens)], ['missing.mkv', 'short-alive.mkv']);
  assert.deepEqual((await queue()).map((x) => x.videoId), [`${SHOW}:1:1`]);
  await admin.control('seek', 15);
  await admin.until('next in the queue', isPlaying(`${SHOW}:1:1`), 60000);
  assert.deepEqual(await queue(), []);
});

test('sleep: at the end of this item, and by the clock', async () => {
  await admin.control('sleep', -1);
  await admin.wait('sleep at end', () => admin.party.sleepAtEnd);
  await admin.control('seek', 15);
  await admin.until('finished', (x) => ['ended', 'idle'].includes(x.status), 30000);
  await sleep(11500);
  assert.ok(['ended', 'idle'].includes(admin.state.status) && !admin.party.next, 'nothing follows');

  await playItem(FILM);
  await admin.until('film', isPlaying('tmdb:1'), 60000);
  await admin.control('sleep', 5);
  await admin.wait('timer set', () => Math.abs(admin.party.sleepAt - Date.now() - 300e3) < 5000);
  await admin.control('sleep', 0);
  await admin.wait('timer cleared', () => !admin.party.sleepAt);
  await admin.control('sleep', 1);
  await admin.wait('timer set again', () => admin.party.sleepAt);
  await admin.until('stopped by the timer', (x) => ['idle', 'paused'].includes(x.status), 75000);
  await admin.control('stop');
});

test('logins, Xtream account and TVs survive a restart', async () => {
  await shutdown();
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(app.dirs.data, 'state.json')).mode & 0o077, 0);
  assert.ok(!fs.readFileSync(path.join(app.dirs.data, 'state.json'), 'utf8').includes(admin.jar.wp_admin), 'tokens are stored hashed');
  await boot();
  const x = await xtreamInfo();
  assert.equal(x.signedIn, true);
  assert.equal(x.userAgent, AGENT);
  await admin.ok(setAgent(''));
  assert.ok(['', DEFAULT_AGENT].includes((await xtreamInfo()).userAgent), 'empty goes back to the default');
  mock.rec.agents.xtream.length = 0;
  await admin.ok(admin.post('/api/xtream/login', { username: mock.USER, password: mock.PASS }));
  assert.deepEqual(mock.rec.agents.xtream, [['player_api.php', DEFAULT_AGENT]]);
  assert.equal((await tv.ok(tv.post('/api/tv/hello'))).approved, true);
  await Promise.all([admin.connect(), tv.connect()]);
});

test('removing a TV cuts it off', async () => {
  const { tvs } = await admin.ok(admin.get('/api/tvs'));
  await admin.ok(admin.post('/api/tvs/remove', { id: tvs[0].id }));
  await Promise.race([tv.closed, sleep(3000).then(() => assert.fail('TV socket stayed open'))]);
  assert.ok(tv.msgs.some((m) => m.t === 'bye'));
  assert.ok([401, 403].includes((await tv.get('/hls/x/index.m3u8')).status));
});

test('logout, then repeated bad passwords lock out', async () => {
  await admin.ok(admin.post('/api/logout'));
  assert.ok((await admin.get('/api/me')).status >= 400);
  const c = new Client();
  let last;
  for (let i = 0; i < 12; i++) last = (await c.post('/api/login', { password: 'bad' + i })).status;
  assert.equal(last, 429);
});

test('a version 1 data folder still works, and no secrets are stored', async () => {
  await shutdown();
  const old = app.dirs.data;
  app.dirs.data = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-data-'));
  const token = 'v1-tv-token';
  const hash = require('crypto').createHash('sha256').update(token).digest('hex');
  fs.writeFileSync(path.join(app.dirs.data, 'state.json'), JSON.stringify({
    xtream: { username: mock.USER, password: mock.PASS }, sessions: {}, tvs: { [hash]: { id: hash.slice(0, 12), name: 'Old TV', trimMs: 40 } },
  }), { mode: 0o600 });
  await boot();
  const t = new Client();
  t.jar.wp_tv = token;
  assert.deepEqual(await t.ok(t.post('/api/tv/hello')), { approved: true, name: 'Old TV' });
  await t.connect();
  assert.equal(t.trimMs, 40);
  assert.equal(t.you.admin, false);
  t.ws.terminate();
  await admin.ok(admin.post('/api/login', { password: ADMIN }));
  assert.deepEqual(await history(), []);
  assert.deepEqual(await queue(), []);
  await admin.ok(admin.get('/api/live/channels?q=news'));
  await admin.connect();
  const meta = await admin.ok(admin.get('/api/meta?type=movie&id=tmdb:1'));
  await admin.ok(admin.post('/api/queue/add', { kind: 'vod', handle: await handleFor(FILM), ...FILM, poster: meta.poster }));
  await playItem({ ...FILM, poster: meta.poster }, { startAt: 60 });
  await admin.until('plays', isPlaying('tmdb:1'), 60000);
  await admin.control('stop');
  await admin.until('idle', (x) => x.status === 'idle');
  await admin.wait('history', async () => (await history()).length === 1);
  await shutdown();
  for (const dir of [old, app.dirs.data]) {
    const { xtream, ...rest } = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(xtream.password, mock.PASS);
    const text = JSON.stringify(rest, (k, v) => (['poster', 'logo', 'background'].includes(k) ? undefined : v));
    for (const secret of secrets()) assert.ok(!text.includes(secret), `${secret} in state.json`);
  }
  fs.rmSync(old, { recursive: true, force: true });
  await boot();
});

test('no secret or upstream address ever reached a client or the log', () => {
  assert.ok(app.seen.length > 50);
  assertNoSecrets();
  let pictures = 0;
  for (const x of app.seen) {
    for (const [, , v] of x.matchAll(/"(poster|logo|background)":"([^"]*)"/g)) {
      assert.ok(v === '' || v.startsWith('/img/'), `picture address sent as ${v}`);
      if (v) pictures++;
    }
  }
  assert.ok(pictures > 20);
});
