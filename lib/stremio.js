'use strict';
const crypto = require('crypto');
const { HttpError, getJson, getFile, Cache } = require('./http');

const enc = encodeURIComponent;
const root = (manifestUrl) => manifestUrl.replace(/^stremio:/, 'https:').replace(/\/manifest\.json.*$/, '');

const MAX_SUBS = 60;
const MAX_SUBS_PER_LANG = 15; // one language can have hundreds, which would crowd out the rest

/** 'eng', 'en-US' -> 'en', so languages can be compared. */
function lang(code) {
  try { return new Intl.Locale(String(code)).language; } catch { return ''; }
}
const languages = new Intl.DisplayNames(['en'], { type: 'language' });
const words = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));

/** What we can tell about a stream from its text. Unknown stays null. */
function tagsOf(s, cfg) {
  const hints = s.behaviorHints || {};
  const texts = [hints.filename, s.name, s.description || s.title].map((t) => String(t || ''));
  const all = texts.join('\n');
  let res = null;
  for (const re of [/\b(2160|1080|720|480)[pi]\b/i, /\b(4k|uhd)\b/i]) {
    for (const t of texts) {
      const m = !res && re.exec(t);
      if (m) res = /^\d+$/.test(m[1]) ? `${m[1]}p` : '2160p';
    }
  }
  const codec = /\b(hevc|[hx][ .]?265)\b/i.test(all) ? 'hevc' : /\bav1\b/i.test(all) ? 'av1'
    : /\b(avc|[hx][ .]?264)\b/i.test(all) ? 'h264' : null;
  const hdr = /\b(hdr(10)?\+?|hdr10plus|hlg|dolby[ .]?vision|dovi|dv)(?![a-z0-9])/i.test(all);
  const size = /\b(\d+(?:\.\d+)?)\s*([GM])i?B\b/i.exec(all);
  const sizeBytes = Number(hints.videoSize) > 0 ? Number(hints.videoSize)
    : size ? Math.round(Number(size[1]) * (size[2].toUpperCase() === 'G' ? 1e9 : 1e6)) : null;
  const converts = cfg.forceTranscode || hdr || codec === 'hevc' || codec === 'av1'
    || /\b10[ -]?bit\b/i.test(all) || /\b1080i\b/i.test(all) || (res && parseInt(res, 10) > (cfg.maxHeight || 1080));
  return { res, codec, hdr, sizeBytes, direct: converts ? false : codec === 'h264' && res ? true : null };
}

class Stremio {
  constructor(cfg) {
    this.cfg = cfg;
    this.catalogRoots = cfg.catalogAddons.map(root);
    this.streamRoots = cfg.streamAddons.map(root);
    this.manifests = new Cache(6 * 60 * 60e3);
    this.pages = new Cache(10 * 60e3);
    // Stream URLs carry debrid tokens, so the browser only ever sees a random handle.
    this.handles = new Map();
  }

  get(url, label) { return this.pages.get(url, () => getJson(url, label)); }

  async catalogs() {
    const out = [];
    const lists = await Promise.all(this.catalogRoots.map((r) =>
      this.manifests.get(r, () => getJson(`${r}/manifest.json`, 'Catalog addon'))));
    lists.forEach((m, addon) => {
      for (const c of m.catalogs || []) {
        const extra = c.extra || (c.extraSupported || []).map((name) => ({
          name, isRequired: (c.extraRequired || []).includes(name),
        }));
        const has = (n) => extra.find((e) => e.name === n);
        const genre = has('genre');
        out.push({
          key: `${addon}|${c.type}|${c.id}`,
          addon, type: c.type, id: c.id,
          name: `${c.name || c.id} (${c.type})`,
          search: !!has('search'),
          skip: !!has('skip'),
          genres: (genre && genre.options) || c.genres || [],
          genreRequired: !!(genre && genre.isRequired),
          browsable: !extra.some((e) => e.isRequired && e.name !== 'genre'),
        });
      }
    });
    return out;
  }

  async page(c, extra) {
    const ex = Object.entries(extra).filter(([, v]) => v).map(([k, v]) => `${k}=${enc(v)}`).join('&');
    const r = await this.get(
      `${this.catalogRoots[c.addon]}/catalog/${enc(c.type)}/${enc(c.id)}${ex ? '/' + ex : ''}.json`, 'Catalog addon');
    return (r.metas || []).map((m) => ({
      id: m.id, type: m.type || c.type, name: m.name, poster: m.poster || '', year: String(m.releaseInfo || m.year || ''),
    }));
  }

  async browse({ key, genre, skip }) {
    const c = (await this.catalogs()).find((x) => x.key === key);
    if (!c) throw new HttpError(404, 'Catalog not found');
    return this.page(c, { genre: genre || (c.genreRequired ? c.genres[0] : ''), skip: Number(skip) || 0 });
  }

  async search(q) {
    const cats = (await this.catalogs()).filter((c) => c.search);
    const results = await Promise.allSettled(cats.map((c) => this.page(c, { search: q })));
    if (results.length && results.every((r) => r.status === 'rejected')) throw results[0].reason;
    const seen = new Set();
    return results.flatMap((r) => r.value || []).filter((m) => {
      const k = `${m.type}|${m.id}`;
      return !seen.has(k) && seen.add(k);
    });
  }

  async meta(type, id) {
    let last;
    for (const r of this.catalogRoots) {
      try {
        const { meta: m } = await this.get(`${r}/meta/${enc(type)}/${enc(id)}.json`, 'Catalog addon');
        if (!m) continue;
        const imdb = m.imdb_id || (/^tt\d+$/.test(m.id) ? m.id : '');
        return {
          type, id: m.id, name: m.name, poster: m.poster || '', background: m.background || '',
          description: m.description || '', year: String(m.releaseInfo || ''), runtime: m.runtime || '',
          videoId: (m.behaviorHints && m.behaviorHints.defaultVideoId) || (type === 'movie' && imdb) || m.id,
          videos: (type === 'movie' ? [] : m.videos || []).map((v) => ({
            id: v.id, season: v.season ?? 0, episode: v.episode ?? v.number ?? 0, title: v.title || v.name || '',
            released: v.released || '',
          })).sort((a, b) => a.season - b.season || a.episode - b.episode),
        };
      } catch (e) { last = e; }
    }
    throw last || new HttpError(404, 'No details found');
  }

  /** Playable streams in addon order, with their URLs. For use inside the server only. */
  async find(type, id) {
    const results = await Promise.allSettled(this.streamRoots.map((r) =>
      getJson(`${r}/stream/${enc(type)}/${enc(id)}.json`, 'Stream addon', 60000)));
    if (results.length && results.every((r) => r.status === 'rejected')) throw results[0].reason;
    const all = results.flatMap((r) => (r.value && Array.isArray(r.value.streams) && r.value.streams) || []);
    const playable = all.filter((s) => s && /^https?:\/\//i.test(s.url || ''));
    return {
      // Torrent-only and "open in browser" entries can't be handed to ffmpeg.
      skipped: all.length - playable.length,
      list: playable.map((s) => {
        const hints = s.behaviorHints || {};
        return {
          url: s.url,
          headers: (hints.proxyHeaders && hints.proxyHeaders.request) || {},
          name: String(s.name || 'Stream'),
          detail: String(s.description || s.title || ''),
          filename: String(hints.filename || ''),
          bingeGroup: String(hints.bingeGroup || ''),
          tags: tagsOf(s, this.cfg),
        };
      }),
    };
  }

  async streams(type, id) {
    const { skipped, list } = await this.find(type, id);
    return {
      skipped,
      streams: list.map((s) => {
        const handle = crypto.randomBytes(12).toString('base64url');
        if (this.handles.size > 5000) this.handles.delete(this.handles.keys().next().value);
        this.handles.set(handle, s);
        return { handle, name: s.name, detail: s.detail, tags: s.tags };
      }),
    };
  }

  /** The stream behind a handle, or undefined once it has expired. */
  stream(handle) { return this.handles.get(handle); }

  /** Subtitle files for a title: [{url, lang, label, hosts}]. For use inside the server only. */
  async subtitles(type, id, filename) {
    const roots = [...new Set([...this.streamRoots, ...this.catalogRoots])];
    const lists = await Promise.allSettled(roots.map(async (r) => {
      const m = await this.manifests.get(r, () => getJson(`${r}/manifest.json`, 'Addon'));
      const offers = (m.resources || []).some((x) => x === 'subtitles'
        || (x && x.name === 'subtitles' && (!x.types || x.types.includes(type))));
      if (!offers) return [];
      const { subtitles } = await getJson(`${r}/subtitles/${enc(type)}/${enc(id)}.json`, 'Subtitles', 40000);
      return (Array.isArray(subtitles) ? subtitles : []).slice(0, 2000)
        .filter((s) => s && /^https?:\/\//i.test(s.url || ''))
        .map((s) => ({ ...s, hosts: [new URL(r).host] }));
    }));
    const want = (this.cfg.subLangs || ['eng']).map(lang);
    const have = words(filename);
    const seen = new Set();
    const rows = lists.flatMap((l) => l.value || []).filter((s) => !seen.has(s.url) && seen.add(s.url)).map((s) => {
      const code = lang(s.lang);
      const release = String(s.subtitleFileName || s.movieReleaseName || '').slice(0, 120);
      const rank = want.indexOf(code);
      // Subtitles made for the same release are the ones most likely to be in time.
      return { url: s.url, hosts: s.hosts, lang: code || String(s.lang || ''), release,
        rank: rank < 0 ? want.length : rank, match: [...words(release)].filter((w) => have.has(w)).length };
    }).sort((a, b) => a.rank - b.rank || b.match - a.match);
    const count = {};
    return rows.filter((s) => (count[s.lang] = (count[s.lang] || 0) + 1) <= MAX_SUBS_PER_LANG).slice(0, MAX_SUBS).map((s) => {
      let name = s.lang || 'Unknown';
      try { name = languages.of(s.lang) || name; } catch { /* odd code: show it as it is */ }
      return { url: s.url, hosts: s.hosts, lang: s.lang, label: s.release ? `${name} · ${s.release}` : name };
    });
  }

  subtitleFile(sub) { return getFile(sub.url, 'Subtitles', { trustedHosts: sub.hosts }); }
}
module.exports = { Stremio, tagsOf };
