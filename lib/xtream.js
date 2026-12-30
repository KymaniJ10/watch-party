'use strict';
const { HttpError, getJson, Cache, USER_AGENT } = require('./http');

const MAX_FAVOURITES = 500;
const MAX_RECENT = 12;
const EPG_PARALLEL = 4;

/** Panels send guide titles base64-encoded; a few send plain text. */
function unbase64(s) {
  const buf = Buffer.from(s, 'base64');
  return s.length % 4 === 0 && buf.toString('base64') === s && !buf.toString('utf8').includes('\ufffd') ? buf.toString('utf8') : s;
}

class Xtream {
  constructor(cfg, store) {
    this.base = cfg.xtreamUrl;
    this.store = store;
    this.defaultUserAgent = cfg.xtreamUserAgent || USER_AGENT;
    this.cache = new Cache(60 * 60e3);
    this.epg = new Cache(10 * 60e3, 2000);
    this.epgActive = 0;
    this.epgWaiting = [];
  }
  get creds() { return this.store.data.xtream; }

  get userAgent() { return this.store.data.xtreamUserAgent || this.defaultUserAgent; }
  /** Empty goes back to the default. Kept apart from the login, so it survives signing out. */
  setUserAgent(value) {
    const ua = typeof value === 'string' ? value.trim() : null;
    if (ua === null || ua.length > 200 || !/^[\x20-\x7e]*$/.test(value)) {
      throw new HttpError(400, 'The user agent must be plain text, up to 200 characters');
    }
    this.store.data.xtreamUserAgent = ua;
    this.store.save();
  }

  api(params, creds = this.creds) {
    if (!creds) throw new HttpError(409, 'Sign in to Xtream first');
    const q = new URLSearchParams({ username: creds.username, password: creds.password, ...params });
    return getJson(`${this.base}/player_api.php?${q}`, 'Xtream', 30000, this.userAgent);
  }

  async login(username, password) {
    if (!this.base) throw new HttpError(400, 'XTREAM_URL is not set');
    const creds = { username: String(username), password: String(password) };
    const r = await this.api({}, creds);
    if (!r.user_info || Number(r.user_info.auth) !== 1) throw new HttpError(400, 'Xtream rejected that username or password');
    if (r.user_info.status && r.user_info.status !== 'Active') throw new HttpError(400, `Xtream account is ${r.user_info.status}`);
    this.cache.clear();
    this.epg.clear();
    this.store.data.xtream = creds;
    this.store.save();
  }

  logout() {
    this.cache.clear();
    this.epg.clear();
    this.store.data.xtream = null;
    this.store.save();
  }

  async categories() {
    const r = await this.cache.get('cats', () => this.api({ action: 'get_live_categories' }));
    return (Array.isArray(r) ? r : []).map((c) => ({ id: String(c.category_id), name: c.category_name }));
  }

  async all() {
    const r = await this.cache.get('streams', () => this.api({ action: 'get_live_streams' }));
    return Array.isArray(r) ? r : [];
  }

  row(s, favs) {
    const id = String(s.stream_id);
    return { id, name: String(s.name || ''), logo: s.stream_icon || '', fav: favs.has(id) };
  }

  async channels({ cat, q, fav }) {
    const favs = new Set(this.store.data.favourites);
    const words = (q || '').toLowerCase().split(/\s+/).filter(Boolean);
    const out = [];
    for (const s of await this.all()) {
      if (fav && !favs.has(String(s.stream_id))) continue;
      if (cat && String(s.category_id) !== cat) continue;
      const name = String(s.name || '');
      if (words.length && !words.every((w) => name.toLowerCase().includes(w))) continue;
      out.push(this.row(s, favs));
      if (out.length >= 300) break;
    }
    return out;
  }

  favourite(id, on) {
    const list = this.store.data.favourites.filter((x) => x !== id);
    if (on) {
      if (list.length >= MAX_FAVOURITES) throw new HttpError(400, `You can have up to ${MAX_FAVOURITES} favourites`);
      list.push(id);
    }
    this.store.data.favourites = list;
    this.store.save();
  }

  recent() {
    const favs = new Set(this.store.data.favourites);
    return this.store.data.recents.map((r) => ({ ...r, fav: favs.has(r.id) }));
  }
  /** Caller saves. */
  addRecent({ id, title, poster }) {
    const rest = this.store.data.recents.filter((r) => r.id !== id);
    this.store.data.recents = [{ id, name: title, logo: poster }, ...rest].slice(0, MAX_RECENT);
  }

  /** Now and next for a few channels. A channel without a guide is normal, so failures are just empty. */
  async guide(ids) {
    const now = Date.now() / 1000;
    const rows = await Promise.all(ids.map((id) => this.epg.get(id, () => this.listings(id))));
    return Object.fromEntries(ids.map((id, i) => [id, rows[i].filter((p) => p.end > now)]));
  }
  async listings(id) {
    if (this.epgActive >= EPG_PARALLEL) await new Promise((r) => this.epgWaiting.push(r));
    else this.epgActive++;
    try {
      const r = await this.api({ action: 'get_short_epg', stream_id: id, limit: 4 });
      return (Array.isArray(r.epg_listings) ? r.epg_listings : []).slice(0, 8).map((p) => ({
        title: unbase64(String(p.title || '')).slice(0, 200), start: Number(p.start_timestamp), end: Number(p.stop_timestamp),
      })).filter((p) => p.title && p.start > 0 && p.end > p.start);
    } catch {
      return [];
    } finally {
      const next = this.epgWaiting.shift(); // hands our slot over
      if (next) next(); else this.epgActive--;
    }
  }

  async source(id) {
    const s = (await this.all()).find((x) => String(x.stream_id) === String(id));
    if (!s) throw new HttpError(404, 'Channel not found');
    const { username, password } = this.creds;
    return {
      live: true,
      title: String(s.name),
      poster: s.stream_icon || '',
      headers: { 'User-Agent': this.userAgent },
      url: `${this.base}/live/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${encodeURIComponent(s.stream_id)}.ts`,
    };
  }
}
module.exports = { Xtream };
