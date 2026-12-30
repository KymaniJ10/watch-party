'use strict';
const crypto = require('crypto');

const DAY = 86400e3;
const SESSION_MS = 30 * DAY;
const PENDING_MS = 15 * 60e3;
const MAX_PENDING = 40;
const MAX_PENDING_PER_IP = 8;
const MAX_FAILS = 10;
const FAIL_WINDOW = 15 * 60e3;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');

/** One IPv6 household owns a whole /64, so that counts as one address. */
function ipKey(ip) {
  const s = String(ip || '');
  if (!s.includes(':') || s.includes('.')) return s;
  const [head, tail] = s.split('::');
  const a = head ? head.split(':') : [];
  const b = tail ? tail.split(':') : [];
  const full = tail === undefined ? a : [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill('0'), ...b];
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':');
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

class Auth {
  constructor(cfg, store) {
    this.cfg = cfg;
    this.store = store;
    this.fails = new Map(); // ip -> [timestamps]
    this.guests = null; // set by the server
    this.pending = new Map(); // token hash -> { id, code, seen }
  }

  ip(req) {
    if (this.cfg.trustProxy && req.headers['x-forwarded-for']) {
      return req.headers['x-forwarded-for'].split(',').pop().trim();
    }
    return req.socket.remoteAddress;
  }

  setCookie(req, res, name, value, maxAgeMs) {
    const secure = this.cfg.trustProxy && req.headers['x-forwarded-proto'] === 'https';
    res.appendHeader('Set-Cookie',
      `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? '; Secure' : ''}`);
  }

  // ---- admin ----
  login(req, res, password) {
    const ip = ipKey(this.ip(req));
    const now = Date.now();
    for (const [k, v] of this.fails) if (now - v[v.length - 1] > FAIL_WINDOW) this.fails.delete(k);
    const recent = (this.fails.get(ip) || []).filter((t) => now - t < FAIL_WINDOW);
    if (recent.length >= MAX_FAILS) return 'locked';
    const ok = crypto.timingSafeEqual(
      Buffer.from(sha(String(password))), Buffer.from(sha(this.cfg.adminPassword)));
    if (!ok) {
      this.fails.set(ip, [...recent, now]);
      return 'bad';
    }
    this.fails.delete(ip);
    const s = this.store.data.sessions;
    for (const k of Object.keys(s)) if (s[k].expires < now) delete s[k];
    const t = token();
    // Binding to the password means changing it signs everyone out.
    s[sha(t)] = { expires: now + SESSION_MS, pw: sha('pw:' + this.cfg.adminPassword).slice(0, 16) };
    this.store.save();
    this.setCookie(req, res, 'wp_admin', t, SESSION_MS);
    return 'ok';
  }

  logout(req, res) {
    delete this.store.data.sessions[sha(cookies(req).wp_admin || '')];
    this.store.save();
    this.setCookie(req, res, 'wp_admin', '', 0);
  }

  admin(req) {
    const t = cookies(req).wp_admin;
    if (!t) return null;
    const h = sha(t);
    const s = this.store.data.sessions[h];
    if (!s || s.expires < Date.now() || s.pw !== sha('pw:' + this.cfg.adminPassword).slice(0, 16)) return null;
    return h;
  }

  // ---- TVs: the TV shows a code, an admin approves that code ----
  tv(req) {
    const t = cookies(req).wp_tv;
    return t ? this.store.data.tvs[sha(t)] || null : null;
  }

  tvHello(req, res) {
    const known = this.tv(req);
    if (known) return { approved: true, name: known.name };
    this.prune();
    const t = cookies(req).wp_tv;
    const existing = t && this.pending.get(sha(t));
    if (existing) {
      existing.seen = Date.now();
      return { approved: false, code: existing.code };
    }
    const ip = ipKey(this.ip(req));
    const mine = [...this.pending.values()].filter((p) => p.ip === ip).length;
    if (mine >= MAX_PENDING_PER_IP || this.pending.size >= MAX_PENDING) return { approved: false, code: null };
    const fresh = token();
    const h = sha(fresh);
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    this.pending.set(h, { id: h.slice(0, 12), code, ip, seen: Date.now() });
    this.setCookie(req, res, 'wp_tv', fresh, 365 * DAY);
    return { approved: false, code };
  }

  prune() {
    for (const [k, p] of this.pending) if (Date.now() - p.seen > PENDING_MS) this.pending.delete(k);
  }

  approve(code, name) {
    this.prune();
    for (const [h, p] of this.pending) {
      if (p.code !== String(code)) continue;
      this.pending.delete(h);
      this.store.data.tvs[h] = { id: p.id, name: String(name || 'TV').slice(0, 40), trimMs: 0, volume: 100, muted: false };
      this.store.save();
      return true;
    }
    return false;
  }

  findTv(id) {
    return Object.entries(this.store.data.tvs).find(([, t]) => t.id === id) || [];
  }

  removeTv(id) {
    const [h] = this.findTv(id);
    if (h) { delete this.store.data.tvs[h]; this.store.save(); }
  }

  /** Anyone allowed to receive video: an approved TV, a signed-in admin, or a guest with a live link. */
  viewer(req) {
    const tv = this.tv(req);
    if (tv) return { id: tv.id, tv };
    const a = this.admin(req);
    if (a) return { id: 'admin-' + a.slice(0, 8), tv: null };
    const guest = this.guests && this.guests.find(req);
    return guest ? { id: guest.id, tv: null, guest } : null;
  }
}
module.exports = { Auth, sha, token, cookies, ipKey };
