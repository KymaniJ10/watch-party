'use strict';
// How much the app sends (counted per person) and receives (read from the system). No addresses are kept.
const fs = require('fs');

const TICK_MS = 1000;
const WINDOW_MS = 10e3;
const POINT_MS = 5000;
const POINTS = 120; // 10 minutes
const SAVE_MS = 5 * 60e3;
const FORGET_MS = 10 * 60e3;
const MAX_PEOPLE = 500;

const inContainer = () => ['/.dockerenv', '/run/.containerenv'].some((f) => fs.existsSync(f));
const monthKey = (ms) => new Date(ms).toISOString().slice(0, 7);
const previousMonth = (ms) => { const d = new Date(ms); return monthKey(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)); };

/** Received bytes per network interface, from the text of /proc/net/dev. */
function parseDev(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const m = /^\s*([^\s:]+):\s*(\d+)/.exec(line);
    if (m && m[1] !== 'lo') out.set(m[1], Number(m[2]));
  }
  return out;
}

/** A running total that knows its average speed over the last 10 seconds. */
class Meter {
  constructor(now) { this.total = 0; this.marks = [[now, 0]]; }
  mark(now) {
    this.marks.push([now, this.total]);
    while (this.marks.length > 2 && now - this.marks[1][0] >= WINDOW_MS) this.marks.shift();
  }
  get bps() {
    const [t0, n0] = this.marks[0];
    const [t1, n1] = this.marks[this.marks.length - 1];
    return Math.max(0, Math.round(((n1 - n0) * 8000) / Math.max(WINDOW_MS, t1 - t0)));
  }
}

class NetStats {
  constructor(store, opts = {}) {
    this.store = store;
    this.now = opts.now || Date.now;
    this.readDev = opts.readDev || (() => fs.readFileSync('/proc/net/dev', 'utf8'));
    this.container = (opts.inContainer || inContainer)();
    const now = this.now();
    this.since = now;
    this.in = new Meter(now);
    this.out = new Meter(now);
    this.people = new Map(); // viewer id -> { id, name, role, meter, seen }
    this.last = null; // interface -> received bytes at the previous reading
    this.scope = null;
    this.counted = { in: 0, out: 0 }; // what the month already includes
    this.history = [];
    this.pointAt = now;
    this.savedAt = now;
    this.dirty = false;
    this._readIn();
  }

  start(onTick) {
    this.timer = setInterval(() => { this.tick(); onTick(); }, TICK_MS);
    this.timer.unref();
  }
  stop() {
    clearInterval(this.timer);
    this.tick();
    if (this.dirty) this.store.save();
    this.dirty = false;
  }

  /** `who`: { id, name, role }, or null for someone who is not signed in. */
  add(who, bytes) {
    this.out.total += bytes;
    if (!who) return;
    const now = this.now();
    let p = this.people.get(who.id);
    if (!p) {
      if (this.people.size >= MAX_PEOPLE) {
        const [oldest] = [...this.people.values()].sort((a, b) => a.seen - b.seen);
        this.people.delete(oldest.id);
      }
      p = { id: who.id, meter: new Meter(now) };
      this.people.set(who.id, p);
    }
    p.name = who.name;
    p.role = who.role;
    p.seen = now;
    p.meter.total += bytes;
  }

  /** Counts a reply's body as it leaves; pieces that never went out are not counted. */
  track(res, who) {
    const { write, end } = res;
    const counted = (args, call) => {
      const [chunk, enc] = args;
      if (chunk === undefined || chunk === null || typeof chunk === 'function') return call.apply(res, args);
      const size = Buffer.byteLength(chunk, typeof enc === 'string' ? enc : undefined);
      const done = args.find((a) => typeof a === 'function');
      const cb = (err) => { if (!err) this.add(who, size); if (done) done(err); };
      return typeof enc === 'string' ? call.call(res, chunk, enc, cb) : call.call(res, chunk, cb);
    };
    res.write = (...args) => counted(args, write);
    res.end = (...args) => counted(args, end);
  }

  _readIn() {
    let now;
    try { now = parseDev(this.readDev()); } catch { /* not Linux, or not allowed */ }
    if (!now || !now.size) { this.last = null; this.scope = null; return; }
    // With host networking a container sees the whole machine, Docker's own interfaces included.
    const whole = [...now.keys()].some((k) => /^(docker|veth|br-)/.test(k));
    this.scope = this.container && !whole ? 'app' : 'machine';
    for (const [name, bytes] of now) {
      const before = this.last && this.last.get(name);
      // A new interface or a counter that went back only sets a new starting point.
      if (typeof before === 'number' && bytes > before) this.in.total += bytes - before;
    }
    this.last = now;
  }

  tick() {
    const now = this.now();
    this._readIn();
    this.in.mark(now);
    this.out.mark(now);
    for (const p of this.people.values()) {
      if (now - p.seen > FORGET_MS) this.people.delete(p.id);
      else p.meter.mark(now);
    }

    const m = this._month(now);
    for (const k of ['in', 'out']) {
      const more = this[k].total - this.counted[k];
      if (more) { m[k] += more; this.counted[k] += more; this.dirty = true; }
    }
    if (this.dirty && now - this.savedAt >= SAVE_MS) {
      this.savedAt = now;
      this.dirty = false;
      this.store.saveSoon();
    }

    if (now - this.pointAt >= POINT_MS) {
      this.pointAt = now;
      this.history.push([now, this.scope ? this.in.bps : null, this.out.bps]);
      if (this.history.length > POINTS) this.history.shift();
    }
  }

  _month(now) {
    const key = monthKey(now);
    const old = this.store.data.netMonths || {};
    const keep = {};
    for (const k of [previousMonth(now), key]) {
      const v = Object.hasOwn(old, k) ? old[k] : null;
      if (v && Number.isFinite(v.in) && Number.isFinite(v.out)) keep[k] = v;
    }
    keep[key] = keep[key] || { in: 0, out: 0 };
    this.store.data.netMonths = keep;
    return keep[key];
  }

  /** `online`: ids of connected people. `low`: ids of those on the data saver version.
   *  `phones`: ids of those watching on a phone. */
  view(online, low, phones = new Set()) {
    const now = this.now();
    const month = this._month(now);
    const known = this.scope !== null;
    return {
      t: 'net',
      in: { bps: known ? this.in.bps : null, total: known ? this.in.total : null, scope: this.scope },
      out: { bps: this.out.bps, total: this.out.total },
      people: [...this.people.values()].filter((p) => online.has(p.id) || p.meter.bps > 0).map((p) => ({
        id: p.id, name: p.name, role: p.role, bps: p.meter.bps, total: p.meter.total, low: low.has(p.id), phone: phones.has(p.id),
      })),
      month: { key: monthKey(now), in: month.in, out: month.out },
      since: this.since,
      history: this.history,
    };
  }
}
module.exports = { NetStats, parseDev };
