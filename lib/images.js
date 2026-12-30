'use strict';
// Posters and channel logos are fetched by us and re-served, so browsers never learn where they came
// from. A picture's address is its real URL, encrypted: only links we made ourselves can be opened,
// so this can't be used as an open proxy, and there is no table to keep.
const crypto = require('crypto');
const { HttpError, getFile } = require('./http');

const PREFIX = '/img/';
const FIELDS = new Set(['poster', 'logo', 'background']);
const MAX_FILE = 8 * 1024 * 1024;
const MAX_CACHE = 64 * 1024 * 1024;
const MAX_PARALLEL = 12;
const MAX_WAITING = 500;
const FAIL_MS = 60e3;

/** Decided by content, never by what the other server claims. No SVG: it can carry scripts. */
function imageType(b) {
  if (b.length < 12) return null;
  if (b.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.toString('latin1', 4, 12) === 'ftypavif') return 'image/avif';
  return null;
}

class Images {
  constructor(store, trustedHosts, fetchFile = getFile, userAgentFor) {
    if (!store.data.imageKey) {
      store.data.imageKey = crypto.randomBytes(32).toString('base64');
      store.save();
    }
    this.key = Buffer.from(store.data.imageKey, 'base64');
    this.trustedHosts = trustedHosts;
    this.fetchFile = fetchFile;
    this.userAgentFor = userAgentFor;
    this.cache = new Map(); // token -> {type, body}, oldest first
    this.bytes = 0;
    this.failed = new Map(); // token -> time
    this.loading = new Map();
    this.active = 0;
    this.waiting = [];
  }

  /** Real URL -> our path. The same URL always gives the same path, so browsers can cache it. */
  hide(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 2000) return '';
    const iv = crypto.createHmac('sha256', this.key).update(url).digest().subarray(0, 12);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(url, 'utf8'), c.final()]);
    return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
  }

  /** Our path -> real URL, or '' for anything we didn't make. */
  reveal(link) {
    if (typeof link !== 'string' || !link.startsWith(PREFIX) || link.length > 3000) return '';
    try {
      const raw = Buffer.from(link.slice(PREFIX.length), 'base64url');
      const d = crypto.createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12), { authTagLength: 16 });
      d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
    } catch { return ''; }
  }

  /** Copy of a reply with every picture link hidden. Applied to everything we send. */
  clean(value) {
    if (Array.isArray(value)) return value.map((v) => this.clean(v));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = FIELDS.has(k) && typeof v === 'string' ? (v.startsWith(PREFIX) ? v : this.hide(v)) : this.clean(v);
    }
    return out;
  }

  async get(link) {
    const hit = this.cache.get(link);
    if (hit) {
      this.cache.delete(link);
      this.cache.set(link, hit);
      return hit;
    }
    if (Date.now() - (this.failed.get(link) || 0) < FAIL_MS) throw new HttpError(404, 'No picture');
    if (!this.loading.has(link)) {
      this.loading.set(link, this._load(link).finally(() => this.loading.delete(link)));
    }
    return this.loading.get(link);
  }

  async _load(link) {
    const url = this.reveal(link);
    if (!url) throw new HttpError(404, 'No picture');
    if (this.active >= MAX_PARALLEL) {
      if (this.waiting.length >= MAX_WAITING) throw new HttpError(503, 'Too busy');
      await new Promise((r) => this.waiting.push(r)); // the finished download hands us its slot
    } else this.active++;
    try {
      const body = await this.fetchFile(url, 'Picture', { trustedHosts: this.trustedHosts, max: MAX_FILE, timeout: 15000, userAgentFor: this.userAgentFor });
      const type = imageType(body);
      if (!type) throw new HttpError(404, 'No picture');
      const pic = { type, body };
      this.cache.set(link, pic);
      this.bytes += body.length;
      for (const [k, v] of this.cache) {
        if (this.bytes <= MAX_CACHE) break;
        this.cache.delete(k);
        this.bytes -= v.body.length;
      }
      return pic;
    } catch {
      if (this.failed.size > 2000) this.failed.clear();
      this.failed.set(link, Date.now());
      throw new HttpError(404, 'No picture');
    } finally {
      const next = this.waiting.shift();
      if (next) next(); else this.active--;
    }
  }
}
module.exports = { Images, imageType };
