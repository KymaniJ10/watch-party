'use strict';
// Shared by the end-to-end suites: runs the real server against the mock, and plays the part of browsers.
// Every suite is its own process, so one server per process is all this keeps.
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { startMock } = require('./mock');

const ADMIN = 'correct-horse-battery';
const EPOCH = Date.UTC(2020, 0, 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** dirs, port, base, mock, logs, and seen: every body and WS message a browser was sent. */
const app = { logs: '', seen: [], env: {} };
let child, exited;

const freePort = () => new Promise((r) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); });
});

async function boot() {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, ...app.mock.env, PORT: app.port, HOST: '127.0.0.1', ADMIN_PASSWORD: ADMIN, DATA_DIR: app.dirs.data, HLS_DIR: app.dirs.hls, ...app.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { app.logs += d; });
  child.stderr.on('data', (d) => { app.logs += d; });
  exited = new Promise((r) => child.on('exit', r));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    try { if ((await fetch(app.base + '/healthz')).ok) return; } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error('server did not start:\n' + app.logs);
}
async function shutdown() {
  child.kill('SIGTERM');
  const t = setTimeout(() => child.kill('SIGKILL'), 8000);
  await exited;
  clearTimeout(t);
}

/** A browser: its own cookie jar and, optionally, a WebSocket holding the latest state. */
class Client {
  /** ip: the address a trusted proxy would report for this browser (needs TRUST_PROXY=1). */
  constructor(ip) { this.jar = {}; this.state = null; this.msgs = []; this.via = ip ? { 'x-forwarded-for': ip } : {}; }
  get cookie() { return Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, url, body, headers = {}) {
    const res = await fetch(app.base + url, {
      method, redirect: 'manual', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { cookie: this.cookie, ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}), ...this.via, ...headers },
    });
    for (const c of res.headers.getSetCookie()) {
      const [k, v] = c.split(';')[0].split('=');
      if (v) this.jar[k] = v; else delete this.jar[k];
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('latin1');
    app.seen.push(`${method} ${url} ${JSON.stringify([...res.headers])} ${text}`);
    let json = null;
    try { json = JSON.parse(buf.toString()); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, buf, text, json };
  }
  get(url) { return this.req('GET', url); }
  post(url, body = {}, headers) { return this.req('POST', url, body, headers); }
  async ok(p) { const r = await p; assert.equal(r.status, 200, r.text.slice(0, 300)); return r.json; }
  control(action, value) { return this.ok(this.post('/api/control', { action, value })); }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(app.base.replace('http', 'ws') + '/ws', { headers: { cookie: this.cookie, origin: app.base, ...this.via } });
      this.closed = new Promise((r) => this.ws.on('close', r));
      this.ws.on('error', reject);
      this.ws.on('message', (d) => {
        app.seen.push('WS ' + d);
        const m = JSON.parse(d);
        this.msgs.push(m);
        if (m.t === 'state') { this.state = m.state; this.trimMs = m.trimMs; this.party = m.party; this.you = m.you; resolve(); }
      });
    });
  }
  send(msg) { this.ws.send(JSON.stringify(msg)); }
  /** The first message of a type, received after `from`, that passes fn. */
  got(t, fn = () => true, { from = 0, ms = 5000 } = {}) {
    return this.wait(`a '${t}' message`, () => this.msgs.slice(from).find((m) => m.t === t && fn(m)), ms);
  }
  async until(what, fn, ms = 30000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (this.state && fn(this.state)) return this.state;
      await sleep(50);
    }
    assert.fail(`timed out waiting for: ${what}\nstate: ${JSON.stringify(this.state)}\nlogs: ${app.logs.slice(-1500)}`);
  }
  async wait(what, fn, ms = 10000) {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) assert.fail(`timed out waiting for: ${what}\nstate: ${JSON.stringify(this.state)}\nparty: ${JSON.stringify(this.party)}\nlogs: ${app.logs.slice(-1500)}`);
      await sleep(50);
    }
  }
  pos() { // ui time
    const s = this.state;
    return s.base + (s.running ? s.anchorPos + Math.max(0, Date.now() - s.anchorAt) / 1000 : s.anchorPos);
  }
}

/** Media, folders and a running server. */
async function start(env = {}) {
  app.env = env;
  app.mock = await startMock();
  app.dirs = { data: fs.mkdtempSync(path.join(os.tmpdir(), 'wp-data-')), hls: fs.mkdtempSync(path.join(os.tmpdir(), 'wp-hls-')) };
  app.port = await freePort();
  app.base = `http://127.0.0.1:${app.port}`;
  await boot();
  return app;
}
async function finish() {
  if (child) await shutdown();
  if (app.mock) await app.mock.close();
  for (const d of Object.values(app.dirs || {})) fs.rmSync(d, { recursive: true, force: true });
}

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} is not within ${tol} of ${b}`);
const playing = (s) => s.status === 'playing' && s.running;
/** Everything that must stay on the server. */
const secrets = () => {
  const m = app.mock;
  return [m.PASS, m.TOKEN, m.PICTURE, m.META_ID, m.STREAM_ID, new URL(m.url).host, m.USER, ADMIN];
};
/** The control page shows which Xtream account is signed in; that is the one place the name may appear. */
function assertNoSecrets() {
  for (const secret of secrets()) {
    const hit = app.seen.find((x) => x.includes(secret) && !(secret === app.mock.USER && x.startsWith('GET /api/me ')));
    assert.ok(!hit, `${secret} leaked in: ${(hit || '').slice(0, 300)}`);
    assert.ok(!app.logs.includes(secret), `${secret} leaked in the log`);
  }
}

module.exports = { ADMIN, EPOCH, sleep, app, boot, shutdown, start, finish, Client, near, playing, secrets, assertNoSecrets };
