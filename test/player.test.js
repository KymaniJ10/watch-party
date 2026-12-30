'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { Player, PDT_EPOCH, redact, analyse, videoArgs } = require('../lib/player');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-test-'));
const cfgBase = {
  hlsDir: path.join(tmp, 'hls'), encoder: 'libx264', maxHeight: 1080, videoBitrate: '2M',
  forceTranscode: false, audioLang: 'eng', vaapiDevice: '',
};
let server, origin, liveDownUntil = 0, liveHits = 0, liveOpen = 0, liveMaxOpen = 0, truncated = 0, vodOpen = 0, vodMaxOpen = 0;
const players = [];
const make = (o) => { const p = new Player({ ...cfgBase, ...o }); players.push(p); return p; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 40000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await sleep(50); }
  assert.fail(`timed out waiting for ${what}`);
}
const pos = (p) => { const s = p.state(); return s.base + (s.running ? s.anchorPos + Math.max(0, Date.now() - s.anchorAt) / 1000 : s.anchorPos); };
const vod = (f, extra) => ({ live: false, title: f, poster: '', url: `${origin}/movie/secretuser/secretpass/${f}`, headers: {}, ...extra });

function gen(file, seconds, vcodec, size) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=25`, '-f', 'lavfi', '-i', 'sine=440',
    '-f', 'lavfi', '-i', 'sine=880', '-map', '0', '-map', '1', '-map', '2', '-t', String(seconds), ...vcodec, '-g', '50',
    '-c:a', 'aac', '-metadata:s:a:0', 'language=fre', '-metadata:s:a:1', 'language=eng', path.join(tmp, file)]);
  assert.strictEqual(r.status, 0, String(r.stderr));
}

// Film time is burned into every frame as 16 black/white blocks (frame number in binary), and each
// subtitle's text is its own start time, so timing is checked against content rather than metadata.
const FPS = 25;
const cueTime = (n) => (n < 10 ? n * 3 + 1.2 : n * 11 + 0.4); // sparse, off keyframes
function genSubbed(file, seconds, vcodec) {
  const stamp = (t) => new Date(Math.round(t * 1000)).toISOString().slice(11, 23).replace('.', ',');
  let srt = '';
  for (let n = 0; cueTime(n) < seconds - 3; n++) srt += `${n + 1}\n${stamp(cueTime(n))} --> ${stamp(cueTime(n) + 2)}\n<i>${cueTime(n).toFixed(1)}</i>\n\n`;
  fs.writeFileSync(path.join(tmp, 'a.srt'), srt);
  fs.writeFileSync(path.join(tmp, 'late.srt'), `1\n${stamp(seconds - 5)} --> ${stamp(seconds - 4)}\nonly line\n`);
  const boxes = Array.from({ length: 16 }, (_, k) => `drawbox=x=${k * 16}:y=0:w=16:h=64:color=white:t=fill:enable='mod(floor(n/${2 ** k}),2)'`).join(',');
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=black:size=256x64:rate=${FPS},${boxes}`, '-f', 'lavfi', '-i', 'sine=440',
    '-i', path.join(tmp, 'a.srt'), '-i', path.join(tmp, 'late.srt'), '-map', '0', '-map', '1', '-map', '2', '-map', '3', '-map', '2',
    '-t', String(seconds), ...vcodec, '-g', '250', '-bf', '3', '-c:a', 'aac', '-c:s:0', 'srt', '-c:s:1', 'srt', '-c:s:2', 'ass',
    '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=fre', '-metadata:s:s:1', 'title=Forced', path.join(tmp, file)]);
  assert.strictEqual(r.status, 0, String(r.stderr));
}
/** Worst difference between what is on screen and what base + hls time claims, over the first segments. */
function videoError(p) {
  const s = p.state();
  const segs = p.playlist(s.sid).split('\n').filter((l) => l.startsWith('seg')).slice(0, 3).map((n) => p.segmentPath(s.sid, n));
  const input = 'concat:' + segs.join('|');
  const pts = String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', input]).stdout)
    .trim().split('\n').map(parseFloat);
  const px = spawnSync('ffmpeg', ['-v', 'error', '-i', input, '-map', '0:v', '-fps_mode', 'passthrough', '-vf', 'scale=256:64', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 1e9 }).stdout;
  assert.ok(pts.length > 100); assert.strictEqual(px.length, pts.length * 256 * 64);
  let worst = 0;
  pts.forEach((t, f) => {
    let n = 0;
    for (let k = 0; k < 16; k++) if (px[f * 256 * 64 + 32 * 256 + k * 16 + 8] > 128) n += 2 ** k;
    const err = s.base + (t - pts[0]) - n / FPS;
    if (Math.abs(err) > Math.abs(worst)) worst = err;
  });
  return worst;
}
/** Worst difference between a playlist's DATE-TIME clock and the frame numbers in its first and last segments. */
function clockError(base, playlist, file) {
  const segs = [...playlist.matchAll(/DATE-TIME:(\S+)\n#EXTINF:[\d.]+,\n(\S+)/g)].map((m) => [(Date.parse(m[1]) - PDT_EPOCH) / 1000, m[2]]);
  let worst = 0;
  for (const [start, name] of [...segs.slice(0, 2), ...segs.slice(-2)]) {
    const pts = String(spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file(name)]).stdout).trim().split('\n').map(parseFloat);
    const px = spawnSync('ffmpeg', ['-v', 'error', '-i', file(name), '-map', '0:v', '-frames:v', '1', '-vf', 'scale=256:64', '-pix_fmt', 'gray', '-f', 'rawvideo', '-']).stdout;
    assert.strictEqual(px.length, 256 * 64, name);
    let n = 0;
    for (let k = 0; k < 16; k++) if (px[32 * 256 + k * 16 + 8] > 128) n += 2 ** k;
    const err = base + start - n / FPS;
    assert.ok(pts.length >= 20, `${name} has ${pts.length} frames`);
    if (Math.abs(err) > Math.abs(worst)) worst = err;
  }
  return worst;
}
const alive = (pid) => { try { return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')); } catch { return false; } };
const cueError = (cues) => Math.max(...cues.map((c) => Math.abs(c.s - Number(c.t))));

test.before(async () => {
  const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
  gen('long.mkv', 1500, x264, '160x90');
  gen('short.mkv', 9, x264, '160x90');
  gen('tenbit.mkv', 40, ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le'], '160x90');
  genSubbed('subs.mkv', 1200, x264);
  // Same film with the sound stored half a second ahead of the picture.
  const skew = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(tmp, 'subs.mkv'), '-itsoffset', '-0.5', '-i', path.join(tmp, 'subs.mkv'), '-map', '0:v', '-map', '1:a', '-c', 'copy', '-t', '700', path.join(tmp, 'skew.mkv')]);
  assert.strictEqual(skew.status, 0, String(skew.stderr));
  genSubbed('subs10.mkv', 200, ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p10le']);
  server = http.createServer((req, res) => {
    const name = path.basename(req.url);
    if (name === 'live.ts') {
      const hit = ++liveHits;
      if (Date.now() < liveDownUntil) { res.writeHead(503); return res.end(); } // long outage: ffmpeg gives up
      liveMaxOpen = Math.max(liveMaxOpen, ++liveOpen);
      const ff = spawn('ffmpeg', ['-v', 'error', '-readrate', '6', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=25', '-f', 'lavfi', '-i', 'sine=440',
        ...x264, '-g', '50', '-c:a', 'aac', '-f', 'mpegts', '-']);
      ff.stdout.pipe(res);
      // 1 is the probe; 2 drops and ffmpeg reconnects by itself; 3 drops into a 20 s outage
      const t = liveHits === 2 || liveHits === 3 ? setTimeout(() => { if (hit === 3) liveDownUntil = Date.now() + 20000; res.destroy(); }, 5000) : null;
      res.on('close', () => { liveOpen--; clearTimeout(t); ff.kill('SIGKILL'); });
      return;
    }
    const file = path.join(tmp, name === 'cut.mkv' ? 'long.mkv' : name);
    if (!/\.mkv$/.test(name) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    if (name === 'cut.mkv') truncated++;
    const size = fs.statSync(file).size;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Number(m[2]) : size - 1;
    vodMaxOpen = Math.max(vodMaxOpen, ++vodOpen); res.on('close', () => { vodOpen--; });
    res.writeHead(m ? 206 : 200, { 'accept-ranges': 'bytes', 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}` });
    fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await Promise.all(players.map((p) => p.shutdown()));
  server.closeAllConnections(); server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('startup removes only our own session dirs', () => {
  fs.mkdirSync(path.join(cfgBase.hlsDir, 'wp-0123456789abcdef'), { recursive: true });
  fs.mkdirSync(path.join(cfgBase.hlsDir, 'holiday-photos'));
  make();
  assert.deepStrictEqual(fs.readdirSync(cfgBase.hlsDir), ['holiday-photos']);
});

test('copy mode: clock, playlist, pause, throttle, seeks', async () => {
  const p = make();
  await p.play(vod('long.mkv'));
  await until(() => p.state().status === 'playing', 'playing');
  let s = p.state();
  assert.strictEqual(s.mode, 'copy');
  assert.strictEqual(s.audio.find((a) => a.index === s.audioIndex).label.slice(0, 3), 'ENG');
  assert.ok(!JSON.stringify(s).includes('secret'));
  const pl = p.playlist(s.sid);
  const pdt = [...pl.matchAll(/DATE-TIME:(\S+)/g)].map((m) => Date.parse(m[1]) - PDT_EPOCH);
  const dur = [...pl.matchAll(/EXTINF:([\d.]+)/g)].map((m) => Number(m[1]) * 1000);
  assert.strictEqual(pdt[0], 0);
  assert.ok(Math.abs(pdt[1] - dur[0]) <= 1);
  assert.ok(fs.existsSync(p.segmentPath(s.sid, 'seg000000.ts')));
  assert.strictEqual(p.segmentPath(s.sid, '../seg000000.ts'), null);

  p.pause();
  const at = pos(p); await sleep(500);
  assert.strictEqual(p.state().status, 'paused'); assert.strictEqual(pos(p), at);
  await until(() => p.session.stopped, 'ffmpeg to be throttled');
  const edge = p.state().edge; await sleep(1500);
  assert.ok(p.state().edge - edge < 10 || p.state().edge === edge);
  p.resume();
  assert.strictEqual(p.state().status, 'playing');

  p.seek(100); // inside the buffer
  assert.strictEqual(p.state().sid, s.sid); assert.ok(Math.abs(pos(p) - 100) < 0.5);
  p.seek(1300); // far past it
  await until(() => p.state().sid && p.state().sid !== s.sid && p.state().status === 'playing', 'restart after seek');
  assert.ok(Math.abs(pos(p) - 1300) < 3);
  s = p.state();
  await p.setAudio(s.audio.find((a) => a.label.startsWith('FRE')).index);
  await until(() => p.state().status === 'playing', 'audio switch');
  assert.ok(Math.abs(pos(p) - 1300) < 8);
  await p.stop();
  assert.strictEqual(p.state().status, 'idle'); assert.strictEqual(p.children.size, 0);
});

test('long seek back and forward prunes old segments', async () => {
  const p = make();
  await p.play(vod('long.mkv'));
  await until(() => p.state().status === 'playing', 'playing');
  for (let t = 200; t <= 1000; t += 200) {
    await until(() => p.state().edge > t + 20, `buffer to ${t}`);
    p.seek(t); await sleep(600);
  }
  const s = p.state();
  assert.ok(s.windowStart > 300, `windowStart ${s.windowStart}`);
  assert.strictEqual(p.segmentPath(s.sid, 'seg000000.ts'), null);
  assert.ok(!p.playlist(s.sid).includes('MEDIA-SEQUENCE:0\n'));
  await p.stop();
});

test('short file plays to ended, then can be replayed by seeking', async () => {
  const p = make();
  await p.play(vod('short.mkv'));
  await until(() => p.state().status === 'playing', 'playing');
  assert.ok(p.playlist(p.state().sid).includes('#EXT-X-ENDLIST'));
  await until(() => p.state().status === 'ended', 'ended');
  p.seek(1);
  await until(() => p.state().status === 'playing', 'replay');
  await p.stop();
});

test('10-bit video is transcoded to 8-bit h264', async () => {
  const p = make();
  await p.play(vod('tenbit.mkv'), { startAt: 10 });
  await until(() => p.state().status === 'playing', 'playing');
  assert.strictEqual(p.state().mode, 'transcode');
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,pix_fmt,channels', '-of', 'csv=p=0', p.segmentPath(p.state().sid, 'seg000000.ts')]);
  assert.match(String(r.stdout), /h264,yuv420p/); assert.match(String(r.stdout), /aac,2/);
  await p.stop();
});

test('overlapping play() calls: last one wins, one ffmpeg left', async () => {
  const p = make();
  const a = p.play(vod('long.mkv')); await sleep(30);
  const b = p.play(vod('tenbit.mkv')); await sleep(150);
  const c = p.play(vod('long.mkv', { title: 'winner' }));
  await Promise.all([a, b, c]);
  assert.strictEqual(p.state().title, 'winner'); assert.strictEqual(p.children.size, 1);
  await until(() => p.state().status === 'playing', 'playing');
  await p.stop();
});

test('live source that drops is restarted, one connection at a time', async () => {
  const p = make();
  await p.play({ live: true, title: 'News', poster: '', url: `${origin}/live/secretuser/secretpass/live.ts` });
  await until(() => p.state().status === 'playing', 'live playing');
  const first = p.state().sid;
  assert.ok(!p.playlist(first).includes('ENDLIST'));
  await until(() => liveHits === 3, 'ffmpeg reconnecting by itself');
  const before = p.state().edge;
  await until(() => p.state().edge > before + 8, 'timeline continuing');
  assert.strictEqual(p.state().sid, first);
  assert.ok(p.state().edge < before + 60, 'no bogus jump in the timeline');
  await until(() => p.state().sid !== first, 'drop');
  assert.strictEqual(p.state().status, 'buffering');
  await until(() => p.state().status === 'playing', 'recovery', 90000);
  assert.ok(liveHits >= 6); assert.strictEqual(liveMaxOpen, 1);
  await sleep(4000); p.pause(); await sleep(3000); p.goLive();
  assert.strictEqual(p.state().status, 'playing');
  await p.stop();
});

test('killed ffmpeg (VOD) plays out its buffer then resumes from there', async () => {
  const p = make();
  await p.play(vod('long.mkv'));
  await until(() => p.state().status === 'playing', 'playing');
  const sid = p.state().sid;
  p.session.child.proc.kill('SIGKILL'); await sleep(400);
  const edge = p.state().edge;
  p.seek(edge - 6);
  await until(() => p.state().sid && p.state().sid !== sid && p.state().status === 'playing', 'recovery');
  assert.ok(Math.abs(pos(p) - edge) < 4);
  await p.stop();
});

for (const [file, mode, target] of [['subs.mkv', 'copy', 1007.3], ['subs10.mkv', 'transcode', 97.3]]) {
  test(`${mode}: picture and embedded subtitles match the film clock after a seek`, async (t) => {
    const p = make();
    vodMaxOpen = 0;
    let maxProcs = 0; const spawnChild = p._spawn.bind(p);
    p._spawn = (...a) => { const c = spawnChild(...a); maxProcs = Math.max(maxProcs, p.children.size); return c; };
    let events = 0; p.on('cues', () => events++);
    const item = { kind: 'vod', videoId: 'tt1' };
    await p.play(vod(file, { item }), { subtitle: 'e2' });
    await until(() => p.state().status === 'playing', 'playing');
    let s = p.state();
    assert.strictEqual(s.mode, mode); assert.deepStrictEqual(s.item, item); assert.strictEqual(s.video.width, 256);
    assert.deepStrictEqual(s.subs.map((x) => [x.id, x.label, x.kind]), [['e2', 'ENG', 'embedded'], ['e3', 'FRE · Forced', 'embedded'], ['e4', 'Subtitles 3', 'embedded']]);
    assert.strictEqual(s.subId, 'e2');
    await until(() => p.cues().cues.length > 3, 'cues');
    assert.ok(events > 0);
    const errs = [videoError(p), cueError(p.cues().cues)];
    const rev = p.state().subRev; const [c0] = p.cues().cues;
    assert.deepStrictEqual(p.cues(1).cues[0].i, 1); assert.strictEqual(c0.t, '1.2');

    p.seek(target);
    await until(() => p.state().sid && p.state().sid !== s.sid && p.state().status === 'playing', 'seek');
    s = p.state();
    assert.strictEqual(s.subId, 'e2'); assert.ok(s.subRev > rev);
    assert.ok(Math.abs(s.base + s.anchorPos - target) < 0.01, `starts at ${s.base + s.anchorPos}`);
    if (mode === 'copy') assert.ok(Math.abs(s.base - Math.floor(target / 10) * 10) < 0.1, `base ${s.base} is the keyframe`);
    await until(() => p.cues().cues.length > 3, 'cues after seek');
    errs.push(videoError(p), cueError(p.cues().cues));
    await p.setSubtitle('e4');
    await until(() => p.cues().cues.length > 3, 'ASS cues');
    errs.push(cueError(p.cues().cues));
    t.diagnostic(`worst error in seconds, video/cues at start, video/cues/ASS after seek: ${errs.map((e) => e.toFixed(3)).join(' ')}`);
    for (const e of errs) assert.ok(Math.abs(e) <= 0.1, String(errs));
    await p.setSubtitle(null);
    assert.deepStrictEqual([p.state().subId, p.cues().cues.length], [null, 0]);
    assert.strictEqual(maxProcs, 1, 'only one process ever talks to the source');
    assert.ok(vodMaxOpen <= 2, `${vodMaxOpen} connections`); // ffmpeg briefly overlaps two when it seeks over HTTP
    await p.stop();
  });
}

for (const [file, mode, at] of [['subs.mkv', 'copy', 407.3], ['skew.mkv', 'copy', 307.3], ['subs10.mkv', 'transcode', 57.3]]) {
  test(`data saver, ${file} (${mode}): same clock as the main version, starting part-way`, async (t) => {
    const p = make();
    vodMaxOpen = 0;
    await p.play(vod(file), { startAt: at });
    await until(() => p.state().status === 'playing' && p.state().edge - at > 45, 'buffer');
    p.seek(at + 31);
    assert.strictEqual(p.state().low, 'off');
    p.setLow(true);
    let s = p.state();
    assert.strictEqual(s.low, 'starting'); assert.strictEqual(p.lowPlaylist(s.sid), null);
    const main = { sid: s.sid, pid: p.session.child.proc.pid, anchorAt: s.anchorAt };
    const asked = Date.now();
    await until(() => p.state().low === 'ready', 'small version');
    const took = Date.now() - asked;
    await until(() => p.session.low.segs.length >= 12, 'more of it');
    s = p.state();
    assert.deepStrictEqual({ sid: s.sid, pid: p.session.child.proc.pid, anchorAt: s.anchorAt }, main, 'the main stream is left alone');
    const pl = p.lowPlaylist(s.sid);
    assert.ok(p.session.low.start > 20, 'starts part-way');
    const errs = [clockError(s.base, p.playlist(s.sid), (n) => p.segmentPath(s.sid, n)), clockError(s.base, pl, (n) => p.lowSegmentPath(s.sid, n))];
    t.diagnostic(`main/low clock error ${errs.map((e) => e.toFixed(3)).join(' ')} s, ready after ${took} ms`);
    assert.ok(Math.abs(errs[1] - errs[0]) <= 0.05, String(errs));
    if (file !== 'skew.mkv') assert.ok(Math.abs(errs[1]) <= 0.1, String(errs)); // there the film itself starts late
    assert.strictEqual(p.lowSegmentPath(s.sid, '../../out.m3u8'), null); assert.strictEqual(p.lowPlaylist('nope'), null);
    assert.ok(vodMaxOpen <= 2, `${vodMaxOpen} connections`);

    const { pid } = p.session.low.child.proc;
    assert.match(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'), /^\d+ \(ffmpeg\)/);
    assert.strictEqual(os.getPriority(pid), 10);
    p.seek(5); // a new session
    assert.strictEqual(p.state().sid, null);
    await until(() => p.state().low === 'ready', 'small version in the new session');
    assert.ok(!alive(pid)); assert.ok(p.children.size <= 2);
    const last = p.session.low.child.proc.pid;
    if (mode === 'copy') await p.stop(); else await p.shutdown();
    assert.ok(!alive(last)); assert.strictEqual(p.children.size, 0); assert.strictEqual(p.state().low, 'off');
  });
}

test('data saver: jumps, main on hold, film end, linger', async () => {
  const p = make();
  p.lowLingerMs = 1500;
  p.setLow(true); // wanted before anything plays
  await p.play(vod('long.mkv'));
  await until(() => p.session && p.session.stopped && p.state().low === 'ready', 'main on hold');
  const { sid } = p.state();
  p.seek(270); // far past the small version, inside the main buffer
  assert.strictEqual(p.state().sid, sid); assert.strictEqual(p.state().low, 'starting');
  const firstRun = p.session.lowNumber;
  await until(() => p.state().low === 'ready', 'restart at the new place');
  assert.ok(p.session.low.number >= firstRun && p.session.low.start > 260);
  p.seek(100); // back before it
  assert.strictEqual(p.state().low, 'starting');
  await until(() => p.state().low === 'ready', 'restart further back');
  await until(() => p.session.low.stopped, 'small version on hold too');
  const { pid } = p.session.low.child.proc;
  const { dir } = p.session.low;
  p.setLow(false); await sleep(700);
  assert.strictEqual(p.state().low, 'ready', 'lingers');
  p.setLow(true); await sleep(1500);
  assert.strictEqual(p.session.low.child.proc.pid, pid, 'wanted again in time');
  p.setLow(false);
  await until(() => p.state().low === 'off', 'off after the linger');
  await until(() => !alive(pid) && !fs.existsSync(dir), 'clean-up');

  p.setLow(true);
  await until(() => p.state().low === 'ready', 'back again');
  p.setLow(false); // lingering, and then switched off for everyone
  p.setLow(false, true);
  assert.strictEqual(p.state().low, 'off', 'no linger when switched off');

  p.setLow(true); // the end of the film
  p.seek(1490);
  await until(() => p.state().sid && p.state().sid !== sid && p.state().low === 'ready', 'near the end');
  await until(() => p.session.low.exited, 'finishing by itself');
  const s = p.state();
  assert.ok(p.lowPlaylist(s.sid).includes('ENDLIST'));
  assert.ok(Math.abs(p.session.low.edge - p.session.edge) < 0.2, `${p.session.low.edge} ${p.session.edge}`);
  await until(() => p.state().status === 'ended', 'ended');
  assert.strictEqual(p.state().low, 'ready');
  await p.stop();
});

test('data saver: gives up when it cannot keep up, main carries on', async () => {
  const p = make();
  p.lowStartMs = 2500;
  p._lowVideoArgs = () => ['-vf', 'realtime=speed=0.4', '-c:v', 'libx264', '-preset', 'ultrafast'];
  p.setLow(true);
  await p.play(vod('long.mkv'));
  await until(() => p.state().low === 'starting' && p.session.low, 'start');
  const { pid } = p.session.low.child.proc;
  await until(() => p.state().low === 'slow', 'giving up');
  const s = p.state();
  assert.strictEqual(s.status, 'playing'); assert.strictEqual(p.lowPlaylist(s.sid), null);
  await until(() => !alive(pid), 'its ffmpeg to go');
  p.seek(1300);
  await until(() => p.state().sid && p.state().sid !== s.sid && p.state().status === 'playing', 'seek');
  assert.strictEqual(p.state().low, 'slow', 'stays off for this film');
  await p.play(vod('short.mkv'));
  assert.strictEqual(p.state().low, 'starting', 'a new film gets a new chance');
  await p.stop();
});

test('data saver on a live channel', async () => {
  const p = make();
  liveHits = 10; liveMaxOpen = 0; // past the scripted drops
  p.setLow(true);
  await p.play({ live: true, title: 'News', poster: '', url: `${origin}/live/secretuser/secretpass/live.ts` });
  await until(() => p.state().low === 'ready' && p.state().status === 'playing', 'ready');
  await sleep(8000);
  const s = p.state();
  assert.deepStrictEqual([s.low, s.status], ['ready', 'playing']);
  assert.ok(!p.lowPlaylist(s.sid).includes('ENDLIST')); assert.strictEqual(liveMaxOpen, 1);
  await p.stop();
});

test('external subtitles: load, race, failure, kept over seek, reset on a new film', async () => {
  const p = make();
  const waits = {};
  p.loadExternalSub = (id) => (id === 'x9' ? Promise.reject(new Error('gone')) : new Promise((r) => { waits[id] = () => r([{ s: 1, e: 2, t: id }]); }));
  await p.play(vod('long.mkv'), { subtitle: 'x0' });
  p.setExternalSubs([{ id: 'x0', label: 'English', lang: 'eng', url: 'http://secret' }, { id: 'x1', label: 'B', lang: 'fre' }, { id: 'x9', label: 'C', lang: 'eng' }]);
  assert.ok(!JSON.stringify(p.state()).includes('secret'));
  await until(() => waits.x0, 'wanted subtitle to load'); waits.x0(); await sleep(10);
  assert.strictEqual(p.state().subId, 'x0');
  const a = p.setSubtitle('x1'); const b = p.setSubtitle('x0');
  waits.x0(); waits.x1(); await Promise.all([a, b]);
  assert.strictEqual(p.cues().cues[0].t, 'x0'); assert.strictEqual(p.cues().done, true);
  await assert.rejects(p.setSubtitle('x9'), /gone/); assert.strictEqual(p.state().subId, 'x0');
  await assert.rejects(p.setSubtitle('nope'));
  p.setSubOffset(-99999); assert.strictEqual(p.state().subOffsetMs, -60000);
  await until(() => p.state().status === 'playing', 'playing');
  const { sid, subRev } = p.state();
  p.seek(1300);
  await until(() => p.state().sid && p.state().sid !== sid, 'restart');
  assert.deepStrictEqual([p.state().subId, p.state().subRev], ['x0', subRev]);
  const late = p.setSubtitle('x1');
  await p.play(vod('short.mkv')); waits.x1(); await late;
  const s = p.state();
  assert.deepStrictEqual([s.subId, s.subOffsetMs, s.subs.length, p.cues().cues.length], [null, 0, 0, 0]); assert.ok(s.subRev > subRev);
  let ended = 0; p.on('ended', () => ended++);
  await until(() => p.state().status === 'ended', 'ended'); await sleep(600);
  assert.strictEqual(ended, 1);
  await p.stop();
});

test('errors are reported without credentials', async () => {
  const p = make();
  await p.play(vod('missing.mkv'));
  await until(() => p.state().status === 'error', 'error');
  assert.match(p.state().error, /404/);
  assert.doesNotMatch(p.state().error, /secret|missing\.mkv/);
  for (const line of ['Failed to resolve hostname panel.example: no', 'tcp panel.example:8080 timed out', 'Failed to resolve hostname cdn.other.example: no']) {
    assert.ok(!/panel\.example|cdn\.other/.test(redact(line, { url: 'http://panel.example:8080/a' })), line);
  }
  assert.strictEqual(redact('open /live/bob/hunter2/9.ts and hunter2', { url: 'http://h/live/bob/hunter2/9.ts' }).includes('hunter2'), false);
});

test('decisions: interlaced, HDR, 4K', () => {
  const v = (o) => analyse({ streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', height: 1080, ...o }] }, cfgBase);
  assert.ok(v({}).copy); assert.ok(!v({ field_order: 'tt' }).copy); assert.ok(!v({ height: 2160 }).copy);
  const hdr = v({ codec_name: 'hevc', pix_fmt: 'yuv420p10le', height: 2160, color_transfer: 'smpte2084' });
  assert.match(videoArgs(hdr, cfgBase, new Set(['zscale', 'tonemap'])).out[1], /scale=-2:1080,zscale.*tonemap/);
  assert.match(videoArgs(v({ field_order: 'tt' }), cfgBase, new Set()).out[1], /^bwdif/);
});
