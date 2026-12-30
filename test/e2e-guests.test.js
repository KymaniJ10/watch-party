'use strict';
// Version 3 end to end: guest links, chat, data saver and connection figures.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ADMIN, EPOCH, sleep, app, boot, shutdown, start, finish, Client, near, playing, secrets, assertNoSecrets } = require('./helpers');

const HOUR = 3600e3;
const ips = [];
const browser = () => { const ip = `203.0.113.${ips.length + 10}`; ips.push(ip); return new Client(ip); };
const admin = browser(), tv = browser(), ann = browser(), bob = browser(), cleo = browser(), dan = browser();
const links = []; // {id, token} of every link made
const cookies = new Set(); // every guest cookie handed out
const said = []; // chat lines that must not reach the disk or the log
let mock, party, solo;

const refused = (r, what) => assert.ok([401, 403].includes(r.status), `${what} -> ${r.status} ${r.text.slice(0, 100)}`);
const stateFile = () => path.join(app.dirs.data, 'state.json');

async function makeLink(label, maxPeople, hours = 24) {
  const r = await admin.ok(admin.post('/api/guests/create', { label, hours, maxPeople }));
  assert.match(r.path, /^\/join#[\w-]{20,}$/, 'the token is long, and in the fragment');
  near(Date.parse(new Date(r.expiresAt).toISOString()), Date.now() + hours * HOUR, 10000, 'expiry');
  const link = { id: r.id, token: r.path.split('#')[1] };
  links.push(link);
  return link;
}
async function join(c, link, name) {
  const r = await c.post('/api/guest/join', { token: link.token || link, name });
  if (r.status === 200) {
    const [set] = r.headers.getSetCookie();
    assert.match(set, /^wp_guest=/);
    assert.match(set, /HttpOnly/i);
    assert.match(set, /SameSite=Strict/i);
    cookies.add(c.jar.wp_guest);
  }
  return r;
}
const guests = async () => (await admin.ok(admin.get('/api/guests'))).links;
const link = async (l) => (await guests()).find((x) => x.id === l.id);
const person = async (l, name) => (await link(l)).people.find((p) => p.name === name);
const hlsUrl = (sid, low, file = 'index.m3u8') => `/hls/${sid}/${low ? 'low/' : ''}${file}`;

/** [{name, at (hls seconds), dur}] of a playlist. */
async function playlist(c, sid, low) {
  const r = await c.get(hlsUrl(sid, low));
  assert.equal(r.status, 200, `${low ? 'data saver' : 'main'} playlist: ${r.text.slice(0, 100)}`);
  const names = r.text.match(/^[\w-]+\.ts$/gm) || [];
  const at = [...r.text.matchAll(/#EXT-X-PROGRAM-DATE-TIME:(.+)/g)].map((m) => (Date.parse(m[1]) - EPOCH) / 1000);
  const dur = [...r.text.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
  assert.equal(at.length, names.length, 'every segment is dated');
  return names.map((name, i) => ({ name, at: at[i], dur: dur[i] }));
}
/** How far a segment's first picture is from its date, for the film whose frame n (10 fps) is grey level 20 + n mod 200. */
async function pictureOffset(c, sid, low, seg) {
  const file = path.join(app.dirs.data, 'frame.ts');
  fs.writeFileSync(file, (await c.get(hlsUrl(sid, low, seg.name))).buf);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'scale=16:16', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-']);
  fs.unlinkSync(file);
  return (((raw[136] - 20) / 10 - seg.at) % 20 + 20) % 20;
}
async function wantLow(c, on) {
  c.send({ t: 'quality', low: on });
  if (on) await admin.until('data saver ready', (x) => x.low === 'ready' && playing(x), 40000);
}

test.before(async () => { ({ mock } = await start({ TRUST_PROXY: '1' })); });
test.after(async () => {
  for (const c of [admin, tv, ann, bob, cleo, dan]) if (c.ws) c.ws.terminate();
  await finish();
});

test('set up: admin, Xtream, a TV', async () => {
  await admin.ok(admin.post('/api/login', { password: ADMIN }));
  await admin.ok(admin.post('/api/xtream/login', { username: mock.USER, password: mock.PASS }));
  await admin.connect();
  assert.equal(admin.you.role, 'admin');
  const { code } = await tv.ok(tv.post('/api/tv/hello'));
  await admin.ok(admin.post('/api/tvs/approve', { code, name: 'Lounge' }));
  await tv.connect();
  assert.equal(tv.you.role, 'tv');
  assert.equal(tv.you.name, 'Lounge');
});

test('guest links: create, join, rejoin, full', async () => {
  for (const bad of [{ label: 'x', hours: 0, maxPeople: 2 }, { label: 'x', hours: 9999, maxPeople: 2 }, { label: 'x', hours: 1, maxPeople: 99 }]) {
    const r = await admin.post('/api/guests/create', bad);
    if (r.status !== 200) continue;
    // Clamping is as good as refusing.
    links.push({ id: r.json.id, token: r.json.path.split('#')[1] });
    const made = (await guests()).find((x) => x.id === r.json.id);
    assert.ok(made.maxPeople >= 1 && made.maxPeople <= 20, 'people within limits');
    const h = (new Date(made.expiresAt) - Date.now()) / HOUR;
    assert.ok(h > 0.9 && h <= 720.1, `hours within limits, got ${h}`);
    await admin.ok(admin.post('/api/guests/revoke', { id: r.json.id }));
  }
  party = await makeLink('Film night', 2);
  solo = await makeLink('Just one', 5, 1);
  assert.equal((await ann.get('/join')).status, 200, 'the join page is public');

  for (const name of ['', '   ', 5]) assert.equal((await ann.post('/api/guest/join', { token: party.token, name })).status, 400, `name ${JSON.stringify(name)}`);
  assert.ok([200, 400].includes((await join(browser(), solo, 'x'.repeat(31))).status));
  for (const p of (await link(solo)).people) {
    assert.ok(p.name.length <= 30, 'long names are cut');
    await admin.ok(admin.post('/api/guests/kick', { guestId: p.id }));
  }
  assert.deepEqual((await ann.ok(join(ann, party, 'Ann'))), { ok: true });
  assert.equal((await join(ann, party, 'Ann')).status, 200, 'same browser again');
  assert.equal((await link(party)).people.length, 1, 'rejoining uses no second place');
  assert.equal((await join(bob, party, 'Bob')).status, 200);
  const full = await join(cleo, party, 'Cleo');
  assert.equal(full.status, 409);
  assert.ok(!cleo.jar.wp_guest);
  assert.equal((await join(ann, party, 'Ann')).status, 200, 'rejoining works when full');

  const gone = await join(cleo, 'A'.repeat(party.token.length), 'Cleo');
  assert.equal(gone.status, 404);
  const revoked = await makeLink('Oops', 3);
  await admin.ok(admin.post('/api/guests/revoke', { id: revoked.id }));
  const dead = await join(cleo, revoked, 'Cleo');
  assert.equal(dead.status, 404);
  assert.deepEqual(dead.json, gone.json, 'wrong and revoked links look the same');

  await ann.connect();
  await bob.connect();
  assert.equal(ann.you.role, 'guest');
  assert.equal(ann.you.name, 'Ann');
  assert.equal(ann.you.admin, false);
  const row = await admin.wait('Ann online', async () => { const p = await person(party, 'Ann'); return p.online && p; });
  assert.equal(row.muted, false);
  const l = await link(party);
  assert.deepEqual([l.label, l.maxPeople], ['Film night', 2]);
  assert.ok(!(await admin.get('/api/guests')).text.includes(party.token), 'the link is shown once');
});

test('data saver on live TV: from our own copy, not a second connection', async () => {
  const [{ id }] = await admin.ok(admin.get('/api/live/channels?cat=1'));
  await admin.ok(admin.post('/api/play', { kind: 'live', id }));
  const { sid, low } = await admin.until('live playing', (x) => x.live && playing(x), 60000);
  assert.equal(low, 'off', 'nobody asked yet');
  const opens = mock.rec.liveOpens;
  assert.notEqual((await ann.get(hlsUrl(sid, true))).status, 200);
  await wantLow(ann, true);
  const small = await playlist(ann, sid, true);
  const main = await playlist(ann, sid, false);
  assert.ok(small.length);
  const all = main[main.length - 1];
  for (const s of small) assert.ok(s.at >= main[0].at - 0.05 && s.at <= all.at + all.dur + 0.05, `segment at ${s.at} is outside the main timeline`);
  const seg = await ann.get(hlsUrl(sid, true, small[0].name));
  assert.equal(seg.status, 200);
  assert.equal(seg.buf[0], 0x47);
  assert.ok(await admin.wait('it keeps up', async () => (await playlist(ann, sid, true)).length > small.length, 15000));
  assert.equal(mock.rec.liveOpens, opens, 'the small version never goes upstream');
  assert.equal(mock.rec.liveActive, 1);
  assert.equal(mock.rec.violations, 0);
  assert.equal(admin.state.sid, sid, 'the main stream was not disturbed');
  assert.ok(playing(admin.state));
});

const FILM = { type: 'movie', metaId: 'tmdb:1', videoId: 'tmdb:1', title: 'Subtitled film' };

test('data saver on a film: still wanted, and frame for frame on the same clock', async () => {
  const before = mock.rec.mediaOpens.length;
  const meta = await admin.ok(admin.get('/api/meta?type=movie&id=tmdb:1'));
  const { streams } = await admin.ok(admin.get('/api/streams?type=movie&id=tmdb:1'));
  await admin.ok(admin.post('/api/play', { kind: 'vod', handle: streams[0].handle, ...FILM, poster: meta.poster }));
  const { sid } = await admin.until('film playing with data saver', (x) => x.title === FILM.title && playing(x) && x.low === 'ready', 60000);
  assert.ok(mock.rec.mediaOpens.length > before);

  const main = await playlist(ann, sid, false);
  const small = await playlist(ann, sid, true);
  const off = async (low, seg) => pictureOffset(ann, sid, low, seg);
  const truth = await off(false, main[0]);
  for (const s of [small[0], small[small.length - 1]]) {
    const d = Math.abs(await off(true, s) - truth);
    assert.ok(Math.min(d, 20 - d) <= 0.21, `small picture is ${Math.min(d, 20 - d).toFixed(2)} s off the main one (frames are 0.1 s apart); segments ${JSON.stringify([main[0], s])}`);
  }
  const bad = [hlsUrl(sid, true, 'seg999999.ts'), hlsUrl(sid, true, '..%2findex.m3u8'), hlsUrl(sid, true, '..%2f..%2fstate.json'), hlsUrl('wp-0000000000000000', true)];
  for (const u of bad) assert.ok([400, 403, 404].includes((await ann.get(u)).status), u);
  refused(await browser().get(hlsUrl(sid, true)), 'data saver without a cookie');

  await wantLow(ann, false);
  ann.lowOffAt = Date.now();
  await sleep(1000);
  assert.equal(admin.state.low, 'ready', 'it lingers in case they come back');
});

test('a guest sees what a TV sees, and can control nothing', async () => {
  await ann.until('the film', (x) => x.sid === admin.state.sid);
  assert.deepEqual(ann.state.item, tv.state.item);
  assert.deepEqual(Object.keys(ann.state.item).sort(), ['kind', 'type']);
  assert.deepEqual(ann.party.queue, []);

  await admin.control('setting', { viewerControl: true });
  await tv.wait('TV may control', () => tv.you.canControl);
  assert.notEqual(ann.you.canControl, true);
  const sub = admin.state.subs[0].id;
  for (const [a, v] of [['pause'], ['resume'], ['seek', 5], ['live'], ['audio', 1], ['subtitle', sub], ['subOffset', 100], ['stop'], ['next'], ['cancelNext'],
    ['sleep', 1], ['setting', { chat: false }], ['setting', { viewerControl: true }], ['setting', { hostName: 'Ann' }], ['setting', { dataSaver: false }]]) {
    refused(await ann.post('/api/control', { action: a, value: v }), `control ${a}`);
  }
  for (const u of ['/api/me', '/api/live/categories', '/api/live/channels?q=n', '/api/live/recent', '/api/live/guide?ids=1000', '/api/catalogs',
    '/api/catalog?addon=0&type=movie&id=tmdb.top', '/api/search?q=x', '/api/meta?type=movie&id=tmdb:1', '/api/streams?type=movie&id=tmdb:1',
    '/api/history', '/api/queue', '/api/tvs', '/api/guests']) refused(await ann.get(u), u);
  for (const u of ['/api/play', '/api/xtream/login', '/api/xtream/useragent', '/api/xtream/logout', '/api/live/favourite', '/api/history/remove', '/api/history/resume',
    '/api/queue/add', '/api/queue/remove', '/api/queue/move', '/api/queue/clear', '/api/tvs/approve', '/api/tvs/remove', '/api/tvs/trim', '/api/tvs/volume',
    '/api/tvs/rename', '/api/tvs/identify', '/api/guests/create', '/api/guests/revoke', '/api/guests/kick', '/api/guests/mute', '/api/chat/delete', '/api/chat/clear']) {
    refused(await ann.post(u, { id: 'x', guestId: 'x' }), u);
  }
  assert.ok(playing(admin.state) && admin.party.chat !== false, 'nothing changed');
  assert.equal((await ann.get(hlsUrl(admin.state.sid))).status, 200);
  assert.equal((await ann.get('/api/subs')).status, 200);
  await admin.control('setting', { viewerControl: false });
});

test('chat and reactions reach everyone, with honest names', async () => {
  const everyone = [admin, tv, ann, bob];
  for (const c of everyone) assert.deepEqual((await c.got('chats')).list, []);
  const say = async (c, text, want = text) => {
    said.push(want);
    c.send({ t: 'chat', text });
    return Promise.all(everyone.map((x) => x.got('chat', (m) => m.m.text === want).then((m) => m.m)));
  };
  const [a, t, own, b] = await say(ann, '  hello from ann \u0000\u0007 ', 'hello from ann');
  assert.deepEqual([a.mine, t.mine, own.mine, b.mine], [false, false, true, false]);
  assert.deepEqual([b.name, b.role], ['Ann', 'guest']);
  near(b.at, Date.now(), 5000, 'time');
  const [, , fromHost] = await say(admin, 'hello from the host');
  assert.deepEqual([fromHost.name, fromHost.role], ['Host', 'admin']);
  const [fromTv] = await say(tv, 'hello from the lounge');
  assert.deepEqual([fromTv.name, fromTv.role], ['Lounge', 'tv']);
  await say(bob, '漢'.repeat(300));
  await say(bob, '<img src=x onerror=alert(1)>');

  bob.send({ t: 'chat', text: 'y'.repeat(301) });
  bob.send({ t: 'chat', text: '   ' });
  bob.send({ t: 'chat', text: { a: 1 } });
  bob.send({ t: 'react', e: 'dynamite' });
  bob.send({ t: 'react', e: 'constructor' });
  bob.send({ t: 'react', e: 'popcorn' });
  for (const c of everyone) assert.equal((await c.got('react')).name, 'Bob');
  await sleep(300);
  assert.ok(admin.msgs.filter((m) => m.t === 'chat').every((m) => !m.m.text.includes('yyy') || m.m.text.length <= 300), 'long messages are cut or refused');
  assert.ok(admin.msgs.filter((m) => m.t === 'react').every((m) => m.e === 'popcorn'));
  assert.ok(admin.msgs.filter((m) => m.t === 'chat').every((m) => m.m.text), 'no empty messages');

  // Nobody can pose as the host or as someone who is here.
  await admin.control('setting', { hostName: 'Kay' });
  for (const [name, taken] of [['Kay', 'Kay'], ['kay', 'Kay'], ['Ann', 'Ann'], ['Lounge', 'Lounge'], ['Ka\u200by', 'Kay'], ['Kay\u202e', 'Kay']]) {
    const c = browser();
    const r = await join(c, solo, name);
    if (r.status !== 200) { assert.equal(r.status, 400, `${JSON.stringify(name)} -> ${r.status}`); continue; }
    await c.connect();
    const plain = c.you.name.replace(/[\p{Cf}\p{Cc}]/gu, '').trim().toLowerCase();
    assert.notEqual(plain, taken.toLowerCase(), `${JSON.stringify(name)} joined as ${JSON.stringify(c.you.name)}`);
    if (name === 'Ann') assert.equal(c.you.name, 'Ann 2');
    const list = (await c.got('chats')).list;
    assert.ok(list.some((m) => m.text === 'hello from ann' && m.mine === false), 'newcomers see what was said');
    c.ws.close();
    await admin.ok(admin.post('/api/guests/kick', { guestId: (await person(solo, c.you.name)).id }));
  }
});

test('chat limits count people, not tabs; mute, delete, clear, off', async () => {
  assert.equal((await join(cleo, solo, 'Cleo')).status, 200);
  await cleo.connect();
  const tab = new Client(ips[4]);
  tab.jar = cleo.jar;
  await tab.connect();
  for (let i = 0; i < 4; i++) { cleo.send({ t: 'chat', text: `spam a${i}` }); tab.send({ t: 'chat', text: `spam b${i}` }); }
  for (let i = 0; i < 10; i++) { cleo.send({ t: 'react', e: 'fire' }); tab.send({ t: 'react', e: 'clap' }); }
  await sleep(1500);
  assert.equal(admin.msgs.filter((m) => m.t === 'chat' && m.m.text.startsWith('spam')).length, 5, 'five messages in ten seconds');
  assert.equal(admin.msgs.filter((m) => m.t === 'react' && m.name === 'Cleo').length, 12, 'twelve reactions in five seconds');
  assert.ok([...cleo.msgs, ...tab.msgs].some((m) => m.t === 'chatNo' && m.why), 'and they are told');
  assert.ok(!admin.msgs.some((m) => m.t === 'chatNo'));
  tab.ws.close();

  const { id } = await person(party, 'Bob');
  await admin.ok(admin.post('/api/guests/mute', { guestId: id, on: true }));
  assert.equal((await person(party, 'Bob')).muted, true);
  let from = bob.msgs.length;
  bob.send({ t: 'chat', text: 'can you hear me' });
  bob.send({ t: 'react', e: 'sad' });
  await bob.got('chatNo', undefined, { from });
  await sleep(300);
  assert.ok(!admin.msgs.some((m) => (m.t === 'chat' && m.m.text === 'can you hear me') || (m.t === 'react' && m.e === 'sad')), 'a muted guest is silent');
  assert.equal((await bob.get(hlsUrl(admin.state.sid))).status, 200, 'but can still watch');
  await admin.ok(admin.post('/api/guests/mute', { guestId: id, on: false }));

  const spam = admin.msgs.find((m) => m.t === 'chat' && m.m.text === 'spam a0').m;
  await admin.ok(admin.post('/api/chat/delete', { id: spam.id }));
  for (const c of [admin, tv, ann]) await c.got('chatGone', (m) => m.ids.includes(spam.id));
  await admin.ok(admin.post('/api/chat/clear'));
  const hello = ann.msgs.find((m) => m.t === 'chat' && m.m.text === 'hello from ann').m;
  await ann.got('chatGone', (m) => m.ids.includes(hello.id) || !m.ids.length);

  from = ann.msgs.length;
  await admin.control('setting', { chat: false });
  assert.equal((await ann.got('chats', undefined, { from })).on, false);
  ann.send({ t: 'chat', text: 'anyone there' });
  ann.send({ t: 'react', e: 'wow' });
  admin.send({ t: 'chat', text: 'host while off' });
  await ann.got('chatNo', undefined, { from });
  await sleep(300);
  assert.ok(!tv.msgs.some((m) => (m.t === 'chat' && /anyone there|host while off/.test(m.m.text)) || (m.t === 'react' && m.e === 'wow')), 'off for everyone');
  await admin.control('setting', { chat: true });
  const again = await ann.got('chats', (m) => m.on === true, { from });
  assert.deepEqual(again.list, [], 'cleared history stays cleared');
});

const figures = async (fn, ms = 8000) => { const from = admin.msgs.length; return admin.got('net', fn, { from, ms }); };

test('connection figures: true per person, and for admins only', async () => {
  for (const c of [tv, ann]) c.send({ t: 'net', on: true });
  admin.send({ t: 'net', on: true });
  const { sid } = admin.state;
  const before = await figures();
  const row = (m, name) => m.people.find((p) => p.name === name);
  for (const [name, role] of [['Lounge', 'tv'], ['Ann', 'guest'], ['Bob', 'guest']]) assert.equal(row(before, name).role, role);
  assert.ok(['app', 'machine', null].includes(before.in.scope));
  assert.equal(before.month.key, new Date().toISOString().slice(0, 7));
  assert.ok(Array.isArray(before.history));

  const names = (await playlist(admin, sid, false)).map((s) => s.name);
  const pull = async (c, target) => {
    let n = 0;
    for (let i = 0; n < target; i++) n += (await c.get(hlsUrl(sid, false, names[i % names.length]))).buf.length;
    return n;
  };
  const [gotTv, gotAnn] = await Promise.all([pull(tv, 6e6), pull(ann, 3e6)]);
  await figures(); // one may have been made while the last bytes were on their way
  const after = await figures();
  for (const [name, bytes] of [['Lounge', gotTv], ['Ann', gotAnn]]) {
    const counted = row(after, name).total - row(before, name).total;
    assert.ok(counted >= bytes && counted <= bytes * 1.05 + 30000, `${name} downloaded ${bytes}, counted ${counted}`);
    assert.ok(row(after, name).bps > 0);
  }
  const idle = row(after, 'Bob').total - row(before, 'Bob').total;
  assert.ok(idle < 100000, `Bob fetched nothing but was counted ${idle}`);
  assert.ok(after.out.total - before.out.total >= gotTv + gotAnn);
  assert.ok(after.month.out - before.month.out >= gotTv + gotAnn);
  for (const n of [after.in.bps, after.in.total, after.out.bps]) assert.ok(n === null || n === undefined || n >= 0);

  assert.ok(![...tv.msgs, ...ann.msgs].some((m) => m.t === 'net'), 'viewers asking get nothing');
  admin.month = after.month;
  admin.send({ t: 'net', on: false });
  await sleep(500);
  const from = admin.msgs.length;
  await sleep(2600);
  assert.ok(!admin.msgs.slice(from).some((m) => m.t === 'net'), 'stops when turned off');
});

/** Every way in that a guest has. */
async function cutOff(c, picture, sid, seg) {
  await Promise.race([c.closed, sleep(1500).then(() => assert.fail('the socket stayed open'))]);
  assert.equal(c.msgs.find((m) => m.t === 'bye').reason, 'ended');
  for (const u of [hlsUrl(sid), hlsUrl(sid, false, seg), hlsUrl(sid, true), picture, '/api/subs']) refused(await c.get(u), `${u} after being cut off`);
  await assert.rejects(new Promise((r, j) => { c.connect().then(r, j); }), 'cannot reconnect');
}

test('kick and revoke cut everything off at once', async () => {
  const { sid } = admin.state;
  const [{ name: seg }] = await playlist(admin, sid, false);
  const { poster } = await admin.ok(admin.get('/api/meta?type=movie&id=tmdb:1'));
  for (const c of [ann, bob]) for (const u of [hlsUrl(sid), hlsUrl(sid, false, seg), poster, '/api/subs']) assert.equal((await c.get(u)).status, 200, u);

  await admin.ok(admin.post('/api/guests/kick', { guestId: (await person(party, 'Bob')).id }));
  await cutOff(bob, poster, sid, seg);
  assert.equal(await person(party, 'Bob'), undefined);
  assert.equal((await ann.get(hlsUrl(sid))).status, 200, 'Ann is unaffected');
  assert.equal((await join(dan, party, 'Dan')).status, 200, 'the place is free again');
  await dan.connect();

  await admin.ok(admin.post('/api/guests/revoke', { id: party.id }));
  await Promise.all([cutOff(ann, poster, sid, seg), cutOff(dan, poster, sid, seg)]);
  assert.equal(await link(party), undefined);
  assert.equal((await join(dan, party, 'Dan')).status, 404);
  assert.equal((await cleo.get(hlsUrl(sid))).status, 200, 'other links still work');
  assert.ok(playing(tv.state) && tv.ws.readyState === 1, 'and so does the TV');
});

test('data saver stops when nobody wants it, and can be forbidden', async () => {
  await admin.until('data saver off', (x) => x.low === 'off', 75000 - (Date.now() - ann.lowOffAt));
  assert.ok(Date.now() - ann.lowOffAt > 5000);
  const { sid } = admin.state;
  assert.ok(playing(admin.state));
  assert.notEqual((await cleo.get(hlsUrl(sid, true))).status, 200);
  await wantLow(cleo, true);
  await admin.control('setting', { dataSaver: false });
  await cleo.wait('clients are told', () => cleo.party.dataSaver === false);
  await admin.until('off by the switch', (x) => x.low === 'off');
  assert.notEqual((await cleo.get(hlsUrl(sid, true))).status, 200);
  cleo.send({ t: 'quality', low: true });
  await sleep(1500);
  assert.equal(admin.state.low, 'off');
  assert.equal(admin.state.sid, sid, 'the main stream carried on');
  await admin.control('setting', { dataSaver: true });
});

test('links, guests and the month survive a restart; an expired link ends by itself', async () => {
  const short = await makeLink('Ends soon', 3);
  const past = await makeLink('Already over', 3);
  assert.equal((await join(dan, short, 'Dan')).status, 200);
  assert.equal((await join(bob, past, 'Bob')).status, 200);
  await shutdown();
  const saved = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
  let edits = 0;
  const walk = (o, key) => {
    if (!o || typeof o !== 'object') return;
    for (const [l, at] of [[short, Date.now() + 9000], [past, Date.now() - 1000]]) {
      if ('expiresAt' in o && (o.id === l.id || key === l.id)) { o.expiresAt = typeof o.expiresAt === 'string' ? new Date(at).toISOString() : at; edits++; }
    }
    for (const [k, v] of Object.entries(o)) walk(v, k);
  };
  walk(saved);
  assert.equal(edits, 2, 'found both links in the state file');
  fs.writeFileSync(stateFile(), JSON.stringify(saved), { mode: 0o600 });
  const until = Date.now() + 9000;
  await boot();

  await admin.connect();
  assert.equal((await cleo.get('/api/subs')).status, 200, 'a guest stays signed in');
  const from = cleo.msgs.length;
  await cleo.connect();
  assert.equal(cleo.you.name, 'Cleo');
  assert.deepEqual((await cleo.got('chats', undefined, { from })).list, [], 'chat is not kept');
  refused(await bob.get('/api/subs'), 'expired guest');
  assert.equal((await join(browser(), past, 'Eve')).status, 404);
  assert.deepEqual((await guests()).map((l) => l.id).sort(), [solo.id, short.id].sort(), 'expired links are gone from the list');

  admin.send({ t: 'net', on: true });
  const { month } = await figures();
  if (month.key === admin.month.key) {
    assert.ok(month.out >= admin.month.out, `month went from ${admin.month.out} to ${month.out}`);
    assert.ok(!admin.month.in || month.in >= admin.month.in, 'incoming too');
  }
  admin.send({ t: 'net', on: false });

  await dan.connect();
  assert.ok(Date.now() < until, 'still valid');
  const left = until - Date.now();
  await Promise.race([dan.closed, sleep(left + 3000).then(() => assert.fail('socket outlived the link'))]);
  assert.ok(Date.now() > until - 1000);
  assert.equal(dan.msgs.filter((m) => m.t === 'bye').pop().reason, 'ended');
  refused(await dan.get('/api/subs'), 'after expiry');
});

test('guessing links is slowed down', async () => {
  const eve = browser();
  let last;
  for (let i = 0; i < 40 && last !== 429; i++) last = (await eve.post('/api/guest/join', { token: 'guess' + i, name: 'Eve' })).status;
  assert.equal(last, 429);
  assert.equal((await join(browser(), solo, 'Fay')).status, 200, 'others are not held up');
});

test('nothing private was sent, logged or stored', async () => {
  assert.ok(app.seen.length > 200);
  assertNoSecrets();
  const file = await admin.wait('saved', () => fs.readFileSync(stateFile(), 'utf8'));
  const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
  const b64 = (x) => crypto.createHash('sha256').update(x).digest('base64url');
  assert.ok(links.length >= 5 && cookies.size >= 8);
  for (const { token } of links) {
    const hits = app.seen.filter((x) => x.includes(token));
    assert.ok(hits.length === 1 && hits[0].startsWith('POST /api/guests/create '), `a link token was sent ${hits.length} times`);
    assert.ok(!app.logs.includes(token) && !file.includes(token), 'a link token was logged or stored');
  }
  for (const c of cookies) {
    const hits = app.seen.filter((x) => x.includes(c));
    assert.ok(hits.every((x) => x.startsWith('POST /api/guest/join ')), 'a guest cookie was sent elsewhere');
    assert.ok(!app.logs.includes(c) && !file.includes(c), 'a guest cookie was logged or stored');
  }
  for (const x of [...links.map((l) => l.token), ...cookies]) {
    for (const h of [sha(x), b64(x)]) assert.ok(!app.seen.some((s) => s.includes(h)) && !app.logs.includes(h), 'a hash was sent or logged');
  }
  for (const text of said) assert.ok(!file.includes(text) && !app.logs.includes(text), 'chat was stored or logged');
  const net = app.seen.filter((x) => x.startsWith('WS {"t":"net"'));
  assert.ok(net.length >= 4);
  for (const ip of [...ips, '127.0.0.1', new URL(mock.url).host]) {
    assert.ok(!net.some((x) => x.includes(ip)), `${ip} is in the connection figures`);
    assert.ok(!app.seen.some((x) => x.startsWith('WS ') && x.includes(ip)), `${ip} was sent to a browser`);
  }
  for (const ip of ips) assert.ok(!file.includes(ip), `${ip} was stored`);
  const { xtream, ...rest } = JSON.parse(file);
  assert.equal(xtream.password, mock.PASS);
  const text = JSON.stringify(rest, (k, v) => (['poster', 'logo', 'background'].includes(k) ? undefined : v));
  for (const secret of secrets()) assert.ok(!text.includes(secret), `${secret} in state.json`);
});
