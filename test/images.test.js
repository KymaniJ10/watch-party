'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Images } = require('../lib/images');

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(100)]);
const store = () => ({ data: {}, save() { this.saved = true; } });
const URL1 = 'https://panel.example/logo/SECRETKEY/1.png';

test('links are opaque, stable and only ours', () => {
  const s = store();
  const im = new Images(s, []);
  const link = im.hide(URL1);
  assert.match(link, /^\/img\/[\w-]+$/);
  assert.ok(!Buffer.from(link.slice(5), 'base64url').toString('latin1').includes('SECRETKEY'));
  assert.equal(im.hide(URL1), link);
  assert.equal(new Images(s, []).reveal(link), URL1, 'survives a restart');
  assert.equal(new Images(store(), []).reveal(link), '');
  for (const bad of ['', URL1, '/img/', '/img/abc', link.slice(0, -3) + 'AAA', link.slice(0, 20), null, {}]) assert.equal(im.reveal(bad), '');
  for (const bad of ['', 'data:image/png;base64,xx', 'file:///etc/passwd', 'javascript:1', undefined]) assert.equal(im.hide(bad), '');
});

test('clean hides pictures at any depth and leaves the rest', () => {
  const im = new Images(store(), []);
  const out = im.clean({ state: { poster: URL1, title: 'x', n: null }, list: [{ logo: URL1, on: true }], background: '' });
  assert.ok(!JSON.stringify(out).includes('panel.example'));
  assert.deepEqual([out.state.title, out.state.n, out.list[0].on, out.background], ['x', null, true, '']);
  assert.deepEqual(im.clean(out), out);
});

test('get checks the content, caches, shares downloads and limits them', async () => {
  let calls = 0; let now = 0; let peak = 0;
  const im = new Images(store(), [], async (url) => {
    calls++; peak = Math.max(peak, ++now);
    await new Promise((r) => setTimeout(r, 10));
    now--;
    return url.endsWith('.svg') ? Buffer.from('<svg xmlns="x"><script/></svg>') : PNG;
  });
  const link = im.hide(URL1);
  const [a, b] = await Promise.all([im.get(link), im.get(link)]);
  assert.equal(a.type, 'image/png');
  assert.equal(a, b);
  await im.get(link);
  assert.equal(calls, 1);
  const svg = im.hide('https://x.example/a.svg');
  await assert.rejects(im.get(svg), { status: 404 });
  await assert.rejects(im.get(svg), { status: 404 });
  assert.equal(calls, 2, 'failures are remembered');
  await assert.rejects(im.get('/img/forged'), { status: 404 });
  await Promise.all(Array.from({ length: 60 }, (_, i) => im.get(im.hide(`https://x.example/${i}.png`))));
  assert.ok(peak <= 12, `peak ${peak}`);
  assert.equal(im.active, 0);
});

test('private addresses are refused', async () => {
  const im = new Images(store(), []);
  for (const u of ['http://127.0.0.1:1/a.png', 'http://169.254.169.254/latest', 'http://[::1]/a.png', 'http://localhost/a.png']) {
    await assert.rejects(im.get(im.hide(u)), { status: 404 });
  }
});
