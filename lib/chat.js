'use strict';
// Chat and reactions. Memory only: nothing here is ever saved or logged.
const crypto = require('crypto');
const { Rate, ipKey } = require('./guests');

const KEEP = 100;
const TEXT_MAX = 300;
const REACTIONS = new Set(['heart', 'laugh', 'wow', 'sad', 'fire', 'clap', 'thumb', 'popcorn']);

/** Removes control and text-direction characters; keeps the joiners that emoji and some scripts need. */
function cleanText(v) {
  if (typeof v !== 'string') return '';
  const s = v.replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Cs}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu, '')
    .replace(/(\p{M}{4})\p{M}+/gu, '$1').trim();
  return /[^\s\p{C}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u.test(s) ? s : '';
}

class Chat {
  constructor() {
    this.list = []; // { id, by, name, role, text, at }
    this.rate = new Rate();
    this.total = new Rate(1);
  }

  /** `who`: { id, name, role, muted, ip }. Returns { m } or { why }. */
  say(who, value) {
    if (who.muted) return { why: 'The host has muted you.' };
    const text = cleanText(value);
    if (!text) return { why: 'Write something first.' };
    if ([...text].length > TEXT_MAX) return { why: `Messages can be up to ${TEXT_MAX} characters.` };
    if (!this._allow(who, 'chat', 5, 10e3)) return { why: 'Slow down a little.' };
    const m = { id: crypto.randomBytes(8).toString('hex'), by: who.id, name: who.name, role: who.role, text, at: Date.now() };
    this.list.push(m);
    if (this.list.length > KEEP) this.list.shift();
    return { m };
  }

  /** Returns { e }, { why }, or {} when there are simply too many and this one is dropped. */
  react(who, e) {
    if (typeof e !== 'string' || !REACTIONS.has(e)) return {};
    if (who.muted) return { why: 'The host has muted you.' };
    if (!this._allow(who, 'react', 12, 5e3) || !this.total.allow('all', 20, 1000)) return {};
    return { e };
  }

  /** Several guests on one address together get four times one person's share. */
  _allow(who, kind, max, ms) {
    if (!this.rate.allow(`${kind} ${who.id}`, max, ms)) return false;
    return who.role !== 'guest' || this.rate.allow(`${kind} ip ${ipKey(who.ip)}`, max * 4, ms);
  }

  view(m, viewerId) {
    const { by, ...rest } = m;
    return { ...rest, mine: by === viewerId };
  }
  views(viewerId) { return this.list.map((m) => this.view(m, viewerId)); }

  remove(id) {
    const ids = this.list.filter((m) => m.id === id).map((m) => m.id);
    this.list = this.list.filter((m) => m.id !== id);
    return ids;
  }
  clear() { return this.list.splice(0).map((m) => m.id); }
}
module.exports = { Chat, cleanText };
