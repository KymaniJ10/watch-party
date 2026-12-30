'use strict';
// Stand-in for an Xtream panel plus a catalog addon and a stream addon.
// Run directly to use it by hand:  node test/mock.js 9099
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const USER = 'mockuser';
const PASS = 'S3cretXtreamPw';
const TOKEN = 'DEBRIDTOKEN9f3a';
const PICTURE = 'PICKEY77c1'; // in every poster and logo address
const META_ID = 'cfg-meta-5e1f0a'; // addon addresses hold a private id, like the real ones
const STREAM_ID = 'cfg-stream-9b2d44';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const LONG = 1200; // seconds
const SUBBED = 300; // film with subtitles: a keyframe only every 7 s, brightness counts the frames
const SHORT = 20; // an episode that ends by itself

const srtTime = (s) => new Date(s * 1000).toISOString().slice(11, 23).replace('.', ',');
/** One cue every 5 s, lasting 2 s, so a cue's text says when it must appear. */
const srt = (len, text) => Array.from({ length: Math.floor(len / 5) }, (_, i) =>
  `${i + 1}\n${srtTime(i * 5)} --> ${srtTime(i * 5 + 2)}\n${text(i * 5)}\n`).join('\n');

function makeMedia(dir) {
  const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: ['ignore', 'ignore', 'inherit'] });
  const src = (len, size = '320x180', rate = 25) => ['-f', 'lavfi', '-i', `testsrc=s=${size}:r=${rate}:d=${len}`];
  const tone = (len, f) => ['-f', 'lavfi', '-i', `sine=f=${f}:r=48000:d=${len}`];
  ff(...src(LONG, '160x90', 10), ...tone(LONG, 440), ...tone(LONG, 880), '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '20', '-c:a', 'aac', '-b:a', '64k',
    '-metadata:s:a:0', 'language=fre', '-metadata:s:a:1', 'language=eng', path.join(dir, 'long.mkv'));
  ff(...src(30), ...tone(30, 440), '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error',
    '-pix_fmt', 'yuv420p10le', '-c:a', 'ac3', path.join(dir, 'hevc.mkv'));
  ff(...src(20, '720x576'), ...tone(20, 440), '-vf', 'setfield=tff', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-flags', '+ilme+ildct', '-x264opts', 'tff=1', '-c:a', 'aac', path.join(dir, 'interlaced.ts'));

  // Frame n (10 fps) is a flat grey of level 20 + n mod 200, so any frame tells its own time.
  fs.writeFileSync(path.join(dir, 'en.srt'), srt(SUBBED, (t) => `<i>Embedded</i> {\\an8}at ${t}`));
  fs.writeFileSync(path.join(dir, 'fr.srt'), srt(SUBBED, (t) => `Intégré ${t}`));
  ff('-f', 'lavfi', '-i', `color=black:s=64x36:r=10:d=${SUBBED},format=yuv420p,geq=lum='20+mod(N,200)':cb=128:cr=128`,
    ...tone(SUBBED, 440), '-i', path.join(dir, 'en.srt'), '-i', path.join(dir, 'fr.srt'),
    '-map', '0:v', '-map', '1:a', '-map', '2:s', '-map', '3:s', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '4',
    '-g', '70', '-keyint_min', '70', '-sc_threshold', '0', '-c:a', 'aac', '-c:s', 'subrip',
    '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=fre', path.join(dir, 'subbed.mkv'));
  ff(...src(SHORT, '160x90', 10), ...tone(SHORT, 440), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '20',
    '-c:a', 'aac', path.join(dir, 'short.mkv'));
}

async function startMock({ port = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-mock-'));
  makeMedia(dir);
  const rec = { violations: 0, liveOpens: 0, liveActive: 0, badHeaders: 0, apiLogins: 0, skips: [], genres: [],
    epgCalls: 0, epgActive: 0, epgMaxActive: 0, forbiddenHits: 0, pictures: 0, agents: { xtream: [], other: [] }, mediaOpens: [] };
  const children = new Set();

  const picture = (name) => `http://127.0.0.1:${server.address().port}/pics/${PICTURE}/${name}.png`;
  const cats = [{ category_id: '1', category_name: 'News', parent_id: 0 }, { category_id: '2', category_name: 'Sport', parent_id: 0 }];
  const channels = () => Array.from({ length: 400 }, (_, i) => ({
    num: i + 1, name: i < 200 ? `News ${i + 1}` : `Sport ${i + 1}`, stream_type: 'live', stream_id: 1000 + i,
    stream_icon: i < 5 ? picture(`logo${i}`) : '', epg_channel_id: null, category_id: i < 200 ? '1' : '2',
  }));
  const movies = () => Array.from({ length: 45 }, (_, i) => ({
    id: i ? `tmdb:${i}` : 'tt0063350', type: 'movie', name: i ? `Movie ${i}` : 'Night Of The Living Dead', poster: picture(`movie${i}`), releaseInfo: '1968',
  }));
  const catalogManifest = {
    id: 'aio-metadata', version: '4.1.0', name: 'Mock metadata', resources: ['catalog', 'meta'], types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb:'],
    catalogs: [
      { id: 'tmdb.top', type: 'movie', name: 'Popular', pageSize: 20, extra: [{ name: 'genre', options: ['Action', 'Horror'], isRequired: false, default: 'Action' }, { name: 'skip' }] },
      { id: 'tmdb.top', type: 'series', name: 'Popular', pageSize: 20, extra: [{ name: 'skip' }] },
      { id: 'search', type: 'movie', name: 'Search', extra: [{ name: 'search', isRequired: true }] },
    ],
  };
  const streamManifest = { id: 'aiostreams', version: '2.38.1', name: 'Mock streams', catalogs: [], types: ['movie', 'series'], resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:'] },
    { name: 'subtitles', types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb:'] }] };

  // Something on this machine that a subtitle link must not be able to reach.
  const forbidden = http.createServer((req, res) => { rec.forbiddenHits++; res.end(srt(60, () => 'FORBIDDEN')); });

  const row = (name, description, url, bingeGroup, videoSize) => ({ name, description, url, behaviorHints: { bingeGroup, videoSize } });
  function streams(origin, id) {
    const url = (f) => `${origin}/redirect/${TOKEN}/${f}`;
    if (id.startsWith('tt0903747')) {
      return [
        row('[TB] 720P', '🎞️ AVC\n📁 other release', url('short-grpB.mkv'), 'grpB', 5e8),
        row('[TB] 1080P', '🎞️ AVC\n📁 same release', url('short-grpA.mkv'), 'grpA', 1e9),
      ];
    }
    if (id === 'tmdb:1') return [row('[TB] 1080P', '🎞️ AVC\n📁 subbed', url('subbed.mkv'), 'film', 2e9)];
    if (id === 'tmdb:2') { // the best-looking choice is dead
      return [
        row('[TB] 1080P', '🎞️ AVC\n📁 gone', url('missing.mkv'), 'dead', 2e9),
        row('[TB] 720P', '🎞️ AVC\n📁 works', url('short-alive.mkv'), 'alive', 1e9),
      ];
    }
    const list = [
      { name: '[TB] 1080P', description: '📁 long h264\n📦 18.3 GB', url: url('long.mkv'), behaviorHints: { bingeGroup: 'x', videoSize: 18300000000, filename: 'long.mkv' } },
      { name: '[TB] 2160P', description: '📁 hevc 10-bit', url: url('hevc.mkv'), behaviorHints: { notWebReady: true, proxyHeaders: { request: { Referer: 'https://mock.example/' } } } },
      { name: '[TB] 576i', description: '📁 interlaced', url: url('interlaced.ts'), behaviorHints: {} },
      { name: 'P2P', description: 'torrent only', infoHash: 'a'.repeat(40), fileIdx: 0 },
      { name: 'Dead link', description: '📁 dead', url: url('missing.mkv'), behaviorHints: {} },
    ];
    while (list.length < 45) list.push({ name: `[TB] filler ${list.length}`, description: 'x', url: url('long.mkv'), behaviorHints: {} });
    return list;
  }

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname.split('/').slice(1).map(decodeURIComponent);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const json = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
    const fail = (c) => { res.statusCode = c; res.end(`<html>${c}</html>`); };

    // Who asked: channel logos count as the panel's, everything else that isn't live TV does not.
    const panel = p[0] === 'player_api.php' || p[0] === 'live' || (p[0] === 'pics' && p[2].startsWith('logo'));
    rec.agents[panel ? 'xtream' : 'other'].push([p[0], req.headers['user-agent'] || '']);

    if (p[0] === 'player_api.php') {
      const ok = u.searchParams.get('username') === USER && u.searchParams.get('password') === PASS;
      if (!ok) return json({ user_info: { auth: 0 } });
      const a = u.searchParams.get('action');
      if (!a) { rec.apiLogins++; return json({ user_info: { username: USER, password: PASS, auth: 1, status: 'Active', max_connections: '1' }, server_info: {} }); }
      if (a === 'get_live_categories') return json(cats);
      if (a === 'get_live_streams') return json(channels());
      if (a === 'get_short_epg') {
        const id = Number(u.searchParams.get('stream_id'));
        rec.epgCalls++; rec.epgActive++;
        rec.epgMaxActive = Math.max(rec.epgMaxActive, rec.epgActive);
        const now = Math.floor(Date.now() / 1000);
        const show = (title, from, to) => ({
          id: '1', title: Buffer.from(title).toString('base64'), description: Buffer.from('Details').toString('base64'),
          start: '2026-01-01 00:00:00', end: '2026-01-01 00:00:00', start_timestamp: String(now + from), stop_timestamp: String(now + to),
        });
        setTimeout(() => {
          rec.epgActive--;
          if (id === 1002) return fail(500);
          json({ epg_listings: [show('Already over', -7200, -3600), show(`Café News ${id}`, -600, 1200), show('Later', 1200, 3000)] });
        }, 100);
        return;
      }
      return json([]);
    }

    if (p[0] === 'live') {
      if (p[1] !== USER || p[2] !== PASS) return fail(403);
      if (rec.liveActive > 0) { rec.violations++; return fail(403); }
      rec.liveActive++; rec.liveOpens++;
      const ff = spawn('ffmpeg', ['-v', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=25', '-f', 'lavfi', '-i', 'sine=r=48000',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '50', '-c:a', 'aac', '-f', 'mpegts', '-'],
      { stdio: ['ignore', 'pipe', 'ignore'] });
      children.add(ff);
      ff.on('exit', () => children.delete(ff));
      res.setHeader('content-type', 'video/mp2t');
      ff.stdout.pipe(res);
      res.on('close', () => { rec.liveActive--; ff.kill('SIGKILL'); });
      return;
    }

    if (p[0] === META_ID) {
      if (p[1] === 'manifest.json') return json(catalogManifest);
      if (p[1] === 'catalog') {
        const tail = p.slice(2).join('/').replace(/\.json$/, '').split('/');
        const extra = new URLSearchParams(u.pathname.replace(/\.json$/, '').split('/')[5] || '');
        if (tail[0] === 'series') return json({ metas: [{ id: 'tt0903747', type: 'series', name: 'Mock Series', poster: picture('series') }] });
        if (extra.get('search')) return json({ metas: movies().filter((m) => m.name.toLowerCase().includes(extra.get('search').toLowerCase())) });
        const skip = Number(extra.get('skip') || 0);
        rec.skips.push(skip); rec.genres.push(extra.get('genre'));
        return json({ metas: movies().slice(skip, skip + 20) });
      }
      if (p[1] === 'meta') {
        const id = p[3].replace(/\.json$/, '');
        if (p[2] === 'series') {
          return json({ meta: { id, type: 'series', name: 'Mock Series', poster: picture('series'), background: picture('back'), imdb_id: 'tt0903747', videos: [
            { id: 'tt0903747:1:2', season: 1, episode: 2, title: 'Two' }, { id: 'tt0903747:1:1', season: 1, episode: 1, title: 'One' },
            { id: 'tt0903747:2:1', season: 2, episode: 1, title: 'Three' }] } });
        }
        if (id === 'tmdb:1' || id === 'tmdb:2') return json({ meta: { id, type: 'movie', name: movies()[id.slice(5)].name, poster: picture('film'), background: picture('back') } });
        return json({ meta: { id, type: 'movie', name: 'Night Of The Living Dead', imdb_id: 'tt0063350', description: 'Zombies.', runtime: '96 min', releaseInfo: '1968', behaviorHints: { defaultVideoId: 'tt0063350' } } });
      }
    }
    if (p[0] === STREAM_ID) {
      if (p[1] === 'manifest.json') return json(streamManifest);
      if (p[1] === 'stream') return json({ streams: streams(origin, p[3].replace(/\.json$/, '')) });
      if (p[1] === 'subtitles') {
        if (p[3].replace(/\.json$/, '') !== 'tmdb:1') return json({ subtitles: [] });
        const sub = (id, lang, url) => ({ id, lang, url });
        return json({ subtitles: [
          sub('1', 'fre', `${origin}/sub/${TOKEN}/cp1252.srt`),
          sub('2', 'eng', `${origin}/sub/${TOKEN}/utf8.srt`),
          sub('3', 'eng', `http://127.0.0.1:${forbidden.address().port}/${TOKEN}.srt`),
          sub('4', 'eng', `file:///etc/${TOKEN}`),
        ] });
      }
    }

    if (p[0] === 'pics' && p[1] === PICTURE) {
      rec.pictures++;
      res.setHeader('content-type', 'image/png');
      return res.end(PNG);
    }
    if (p[0] === 'sub' && p[1] === TOKEN) {
      const utf8 = p[2] === 'utf8.srt';
      const text = srt(SUBBED, (t) => (utf8 ? `<b>External</b> Привет ${t}` : `Café crème ${t}`));
      return res.end(Buffer.from(text, utf8 ? 'utf8' : 'latin1'));
    }

    if (p[0] === 'redirect') { res.statusCode = 302; res.setHeader('location', `${origin}/media/${TOKEN}/${p[2]}`); return res.end(); }
    if (p[0] === 'media' && p[1] === TOKEN) {
      const file = path.join(dir, path.basename(p[2]).replace(/-\w+(?=\.mkv$)/, '')); // short-grpA.mkv is short.mkv under a name tests can tell apart
      rec.mediaOpens.push(p[2]);
      if (!fs.existsSync(file)) return fail(404);
      if (p[2] === 'hevc.mkv' && req.headers.referer !== 'https://mock.example/') { rec.badHeaders++; return fail(403); }
      const size = fs.statSync(file).size;
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      if (start >= size) { res.setHeader('content-range', `bytes */${size}`); return fail(416); }
      res.writeHead(m ? 206 : 200, {
        'accept-ranges': 'bytes', 'content-length': end - start + 1, 'content-type': p[2].endsWith('.ts') ? 'video/mp2t' : 'video/x-matroska',
        ...(m ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
      });
      if (req.method === 'HEAD') return res.end();
      // The long file is served at about 30x real time, so seeking past the buffer can be tested.
      const perTick = p[2] === 'long.mkv' ? Math.ceil((size / LONG) * 30 / 20) : size;
      const fd = fs.openSync(file, 'r');
      let at = start;
      let blocked = false;
      const timer = setInterval(() => {
        if (blocked) return;
        const buf = Buffer.alloc(Math.min(perTick, end + 1 - at));
        fs.readSync(fd, buf, 0, buf.length, at);
        at += buf.length;
        if (!res.write(buf)) { blocked = true; res.once('drain', () => { blocked = false; }); }
        if (at > end) { clearInterval(timer); res.end(); }
      }, 50);
      res.on('close', () => { clearInterval(timer); fs.closeSync(fd); });
      return;
    }
    fail(404);
  });

  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  await new Promise((r) => forbidden.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, rec, USER, PASS, TOKEN, PICTURE, META_ID, STREAM_ID, PNG, LONG, SUBBED, SHORT,
    env: { XTREAM_URL: url, CATALOG_ADDONS: `${url}/${META_ID}/manifest.json`, STREAM_ADDONS: `${url}/${STREAM_ID}/manifest.json` },
    async close() {
      for (const c of children) c.kill('SIGKILL');
      forbidden.closeAllConnections();
      forbidden.close();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

module.exports = { startMock };

if (require.main === module) {
  startMock({ port: Number(process.argv[2] || 9099) }).then((m) => {
    console.log('Mock ready. Xtream login:', m.USER, '/', m.PASS);
    for (const [k, v] of Object.entries(m.env)) console.log(`${k}=${v}`);
    process.on('SIGINT', () => m.close().then(() => process.exit(0)));
  });
}
