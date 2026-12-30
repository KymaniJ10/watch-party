'use strict';
// Guest links: friends can watch and chat, nothing else. Only hashes of link tokens and guest cookies are stored.
const crypto = require('crypto');
const { sha, token, cookies, ipKey } = require('./auth');
const { HttpError } = require('./http');

const HOUR = 3600e3;
const MAX_LINKS = 20;
const NAME_MAX = 30;
const JOIN_WINDOW = 15 * 60e3;
const MAX_BAD_JOINS = 10;
const MAX_JOINS = 60;
const MAX_REMOVED = 50;
const NO_LINK = 'This link does not work. Ask for a new one.'; // the same whatever is wrong with it

/** "At most `max` per `ms`" for many keys, in bounded memory. */
class Rate {
  constructor(maxKeys = 2000) { this.maxKeys = maxKeys; this.hits = new Map(); }
  recent(key, ms, now = Date.now()) { return (this.hits.get(key) || []).filter((t) => now - t < ms); }
  add(key, ms, now = Date.now()) {
    const list = [...this.recent(key, ms, now), now];
    this.hits.delete(key); // re-inserting keeps the map in order of last use
    this.hits.set(key, list);
    if (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value);
  }
  allow(key, max, ms, now = Date.now()) {
    if (this.recent(key, ms, now).length >= max) return false;
    this.add(key, ms, now);
    return true;
  }
}

/** Drops control, invisible and text-direction characters, and piles of accents. */
function cleanName(v) {
  if (typeof v !== 'string') return '';
  const s = v.slice(0, 500).normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .replace(/[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/ +/g, ' ').trim();
  const out = [...s].slice(0, NAME_MAX).join('').trim();
  return /[\p{L}\p{N}\p{S}]/u.test(out) ? out : '';
}

const LOOKALIKES = new Map();
for (const [to, from] of Object.entries({
  a: 'аαᴀɑ', b: 'вβʙ', c: 'сϲᴄ', d: 'ԁᴅ', e: 'еεєᴇ', g: 'ɡɢ', h: 'нһηʜ', j: 'јᴊ', k: 'кκᴋ', l: 'i1|ıіӏιɪʟ', m: 'мμᴍ',
  n: 'пɴո', o: '0оοøօᴏ', p: 'рρᴘ', r: 'гʀ', s: 'ѕꜱʂ5$', t: 'тτᴛ', u: 'υᴜս', v: 'νᴠѵ', w: 'ԝωᴡ', x: 'хχ', y: 'уγʏ', z: 'ζᴢ',
})) for (const ch of from) LOOKALIKES.set(ch, to);
/** Two names with the same skeleton look alike to a person. */
function skeleton(name) {
  const base = name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '');
  const s = [...base].map((ch) => LOOKALIKES.get(ch) || ch).join('').replace(/[^\p{L}\p{N}]/gu, '');
  return s || base.replace(/\s/g, '');
}

class Guests {
  /** `taken()` lists the names guests may not use: the host's and the TVs'. */
  constructor(store, auth, taken = () => []) {
    this.store = store;
    this.auth = auth;
    this.taken = taken;
    this.bad = new Rate();
    this.joins = new Rate();
  }

  get links() { return this.store.data.guestLinks; }
  live(link) { return link.expiresAt > Date.now(); }
  _links() { return Object.values(this.links).filter((l) => this.live(l)); }
  _people() { return this._links().flatMap((l) => Object.values(l.people)); }

  /** Removes expired links. Returns the ids of the guests who lost their place. */
  prune() {
    const gone = Object.values(this.links).filter((l) => !this.live(l));
    for (const l of gone) delete this.links[l.id];
    if (gone.length) this.store.save();
    return gone.flatMap((l) => Object.values(l.people).map((p) => p.id));
  }
  /** Includes links that ran out a moment ago, so that prune() still gets to report them. */
  nextExpiry() { return Math.min(Infinity, ...Object.values(this.links).map((l) => l.expiresAt)); }

  create({ label, hours, maxPeople }) {
    if (this._links().length >= MAX_LINKS) throw new HttpError(409, `You can have ${MAX_LINKS} links at once. Remove one first.`);
    const t = token();
    const id = crypto.randomBytes(8).toString('hex');
    const now = Date.now();
    const link = {
      id, hash: sha(t), label: cleanName(label) || 'Guests', createdAt: now, expiresAt: now + Math.round(hours * HOUR), maxPeople, people: {}, removed: [],
    };
    this.links[id] = link;
    this.store.save();
    return { id, path: `/join#${t}`, expiresAt: link.expiresAt };
  }

  list(online) {
    return this._links().map(({ id, label, createdAt, expiresAt, maxPeople, people }) => ({
      id, label, createdAt, expiresAt, maxPeople,
      people: Object.values(people).map((p) => ({ id: p.id, name: p.name, online: online(p.id), muted: !!p.muted })),
    }));
  }

  revoke(id) {
    const link = Object.hasOwn(this.links, id) && this.links[id];
    if (!link) return [];
    delete this.links[id];
    this.store.save();
    return Object.values(link.people).map((p) => p.id);
  }

  /** Also stops that browser from walking straight back in with the same link. */
  kick(guestId) {
    for (const link of this._links()) {
      const [h] = Object.entries(link.people).find(([, p]) => p.id === guestId) || [];
      if (!h) continue;
      delete link.people[h];
      link.removed = [...link.removed, h].slice(-MAX_REMOVED);
      this.store.save();
      return [guestId];
    }
    return [];
  }

  mute(guestId, on) {
    const p = this.byId(guestId);
    if (p) { p.muted = on; this.store.save(); }
    return !!p;
  }

  byId(guestId) { return this._people().find((p) => p.id === guestId) || null; }

  find(req) {
    const t = cookies(req).wp_guest;
    if (!t) return null;
    const h = sha(t);
    for (const link of this._links()) {
      if (Object.hasOwn(link.people, h)) return { id: link.people[h].id, name: link.people[h].name, linkId: link.id };
    }
    return null;
  }

  /** Returns { id, left }: this guest, and guests whose place this browser gave up. */
  join(req, res, body) {
    const ip = ipKey(this.auth.ip(req));
    if (this.bad.recent(ip, JOIN_WINDOW).length >= MAX_BAD_JOINS || !this.joins.allow(ip, MAX_JOINS, JOIN_WINDOW)) {
      throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
    }
    const name = cleanName(body.name);
    if (!name) throw new HttpError(400, 'Enter a name');
    const old = cookies(req).wp_guest;
    const oldHash = old ? sha(old) : '';
    const hash = sha(typeof body.token === 'string' ? body.token.slice(0, 200) : '');
    const link = this._links().find((l) => l.hash === hash);
    if (!link || link.removed.includes(oldHash)) {
      this.bad.add(ip, JOIN_WINDOW);
      throw new HttpError(404, NO_LINK);
    }
    let t = old;
    let person = Object.hasOwn(link.people, oldHash) ? link.people[oldHash] : null;
    const left = [];
    if (person) person.name = this.unique(name, person.id);
    else {
      if (Object.keys(link.people).length >= link.maxPeople) throw new HttpError(409, 'This link is full. Ask the host for another one.');
      for (const l of this._links()) { // one browser, one place
        if (Object.hasOwn(l.people, oldHash)) { left.push(l.people[oldHash].id); delete l.people[oldHash]; }
      }
      t = token();
      person = { id: 'guest-' + crypto.randomBytes(8).toString('hex'), name: this.unique(name), muted: false };
      link.people[sha(t)] = person;
    }
    this.store.save();
    this.auth.setCookie(req, res, 'wp_guest', t, link.expiresAt - Date.now());
    return { id: person.id, left };
  }

  /** Adds " 2", " 3"… when a name looks like the host's, a screen's or another guest's. */
  unique(name, selfId) {
    const used = new Set([...this.taken(), ...this._people().filter((p) => p.id !== selfId).map((p) => p.name)].map(skeleton));
    let out = name;
    for (let n = 2; used.has(skeleton(out)); n++) {
      const tail = ` ${n}`;
      out = [...name].slice(0, NAME_MAX - tail.length).join('').trim() + tail;
    }
    return out;
  }

  /** After the host or a screen changes its name, guests who had it get a number. */
  yieldNames() {
    const reserved = new Set(this.taken().map(skeleton));
    let changed = false;
    for (const p of this._people()) {
      if (reserved.has(skeleton(p.name))) { p.name = this.unique(p.name, p.id); changed = true; }
    }
    if (changed) this.store.save();
    return changed;
  }
}
module.exports = { Guests, Rate, cleanName, skeleton, ipKey };
