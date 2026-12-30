'use strict';
// Decides what plays: manual picks, the queue, next episodes, continue watching, sleep timer.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { HttpError } = require('./http');

const COUNTDOWN_MS = 10e3;
const SAVE_MS = 15e3;
const MAX_HISTORY = 40;
const MAX_QUEUE = 100;
const MAX_TRIES = 3;
const FINISHED = 0.93;
const MIN_POSITION = 5; // seconds; less than this isn't worth resuming

const keyOf = (item) => `${item.type}:${item.metaId || item.videoId}`;
const tracked = (item) => !!item && item.kind === 'vod' && !!item.type && !!item.videoId;

const str = (v, max) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, max) : '');
const int = (v) => (Number.isInteger(v) && v >= 0 && v < 1e6 ? v : null);
const picture = (v) => (typeof v === 'string' && v.length <= 2000 && /^https?:\/\//i.test(v) ? v : '');

/** Item from a request body. Only known fields survive. */
function vodItem(body) {
  return {
    kind: 'vod', type: str(body.type, 40), metaId: str(body.metaId, 300), videoId: str(body.videoId, 300),
    title: str(body.title, 200) || 'Video', showTitle: str(body.showTitle, 200), poster: picture(body.poster),
    season: int(body.season), episode: int(body.episode), bingeGroup: '', streamName: '',
  };
}
const withStream = (item, s) => ({
  ...item, bingeGroup: s.bingeGroup.slice(0, 300), streamName: s.name.slice(0, 200), res: s.tags.res, direct: s.tags.direct,
});

/** Best matches first: same release group, then same quality, then anything that plays without conversion. */
function rank(streams, item) {
  const score = (s) => (item.bingeGroup && s.bingeGroup === item.bingeGroup ? 3
    : item.res && s.tags.res === item.res && s.tags.direct === item.direct ? 2 : s.tags.direct ? 1 : 0);
  return streams.map((s) => [score(s), s]).sort((a, b) => b[0] - a[0]).map(([, s]) => s);
}

/** Emits 'party' when party() changed. */
class Library extends EventEmitter {
  constructor({ store, player, stremio, xtream, log = () => {}, countdownMs = COUNTDOWN_MS }) {
    super();
    Object.assign(this, { store, player, stremio, xtream, log, countdownMs });
    this.current = null;
    this.playGen = 0; // bumped when something else starts or stops
    this.nextGen = 0; // bumped when any pending "what's next" decision becomes void
    this.attempt = null; // { startAt, item, rest }: an automatic pick that hasn't shown a picture yet
    this.pending = null; // { title, at, target }: countdown, or looking for a stream once `at` has passed
    this.timer = null;
    this.handles = new Map(); // qid -> stream; memory only
    this.subs = new Map();
    this.notice = null;
    this.sleepAt = null;
    this.sleepAtEnd = false;
    this.lastStatus = 'idle';
    this.onState = () => this._state();
    this.onEnded = () => { this._ended().catch((e) => this.log('next', e)); };
    player.on('state', this.onState);
    player.on('ended', this.onEnded);
    player.loadExternalSub = (id) => this._loadSub(id);
    this.saver = setInterval(() => this._saveProgress(), SAVE_MS).unref();
  }

  party() {
    const { autoNext, viewerControl, chat, dataSaver, hostName } = this.store.data.settings;
    return {
      queue: this.queue(), next: this.pending && { title: this.pending.title, at: this.pending.at },
      sleepAt: this.sleepAt, sleepAtEnd: this.sleepAtEnd, autoNext, viewerControl,
      chat, dataSaver, hostName, notice: this.notice,
    };
  }
  _changed() { this.emit('party'); }

  // ---- starting things ----
  /** Void every pending decision; returns a check that is true until something newer happens. */
  claim() {
    this._clearNext();
    const gen = this.nextGen;
    return () => gen === this.nextGen;
  }
  _clearNext() {
    this.nextGen++;
    clearTimeout(this.timer);
    this.pending = null;
  }

  async play(body) {
    if (body.kind === 'live') return this._playLive(str(body.id, 60), this.claim());
    const stream = this.stremio.stream(str(body.handle, 100));
    if (!stream) throw new HttpError(410, 'That stream list has expired. Open the title again.');
    this.claim();
    this._start(vodItem(body), [stream], body.startAt || 0);
  }

  async _playLive(id, current) {
    const source = await this.xtream.source(id);
    if (!current()) return;
    const item = { kind: 'live', id, title: source.title, poster: picture(source.poster) };
    this._leave();
    this.current = item;
    this.xtream.addRecent(item);
    this.store.save();
    this._send({ ...source, item }, 0);
  }

  /** Play a VOD item from the first of `streams` that works. */
  _start(item, streams, startAt) {
    this._leave();
    const [stream, ...rest] = streams;
    this.current = withStream(item, stream);
    this.attempt = rest.length ? { item, rest, startAt } : null;
    const { url, headers } = stream;
    this._send({ live: false, title: item.title, poster: item.poster, url, headers, item: this.current }, startAt);
    if (tracked(item)) this._findSubs(this.current, stream.filename, this.playGen).catch((e) => this.log('subtitles', e));
  }

  _leave() {
    this._saveProgress();
    this._clearNext();
    this.playGen++;
    this.attempt = null;
    this.subs = new Map();
    this.finished = false;
    this.notice = null;
  }
  _send(source, startAt) {
    // Starting takes seconds; the outcome arrives through the player state.
    Promise.resolve(this.player.play(source, { startAt })).catch((e) => this.log('play', e));
    this._changed();
  }

  async stop() {
    this._leave();
    this.current = null;
    this._sleepOff();
    this._changed();
    await this.player.stop();
  }

  async _streamsFor(item, first) {
    let list = [];
    try {
      ({ list } = await this.stremio.find(item.type, item.videoId));
    } catch (e) { if (!first) throw e; }
    const ranked = rank(list, item).filter((s) => !first || s.url !== first.url);
    const picks = [...(first ? [first] : []), ...ranked].slice(0, MAX_TRIES);
    if (!picks.length) throw new HttpError(404, `No playable streams found for ${item.title}`);
    return picks;
  }

  // ---- player events ----
  _state() {
    const { status, sid } = this.player.state();
    const was = this.lastStatus;
    this.lastStatus = status;
    if (status === 'paused' && was !== 'paused') this._saveProgress();
    if (this.attempt) {
      if (sid) this.attempt = null;
      else if (status === 'error') {
        const { item, rest, startAt } = this.attempt;
        // Not from inside the player's own event, or it would be re-entered halfway through.
        const gen = this.playGen;
        this.attempt = null;
        setImmediate(() => { if (gen === this.playGen) this._start(item, rest, startAt); });
      }
    }
    // Someone rewound a finished film during the countdown: they want to keep watching it.
    if (this.pending && this.pending.auto && was === 'ended' && ['playing', 'buffering', 'starting', 'paused'].includes(status)) this.cancelNext();
  }

  async _ended() {
    const item = this.current;
    if (!item) return;
    this._finish(item).catch((e) => this.log('history', e));
    if (this.sleepAtEnd) return this.stop();
    if (this.pending && !this.pending.auto) return; // someone pressed Next and its stream is being found
    const current = this.claim();
    const target = await this._target(this.store.data.settings.autoNext);
    if (current() && target && this.player.state().status === 'ended') this._countdown(target, Date.now() + this.countdownMs);
  }

  // ---- next ----
  /** What follows: the queue first, then the next episode. */
  async _target(episodes) {
    const [entry] = this.store.data.queue;
    if (entry) return { title: entry.title, qid: entry.qid };
    if (!episodes || !tracked(this.current)) return null;
    const item = await this._nextEpisode(this.current).catch((e) => { this.log('next', e); return null; });
    return item && { title: item.title, item };
  }

  _countdown(target, at) {
    clearTimeout(this.timer);
    this.pending = { title: target.title, at, target, auto: true };
    this.timer = setTimeout(() => this._go(target), Math.max(0, at - Date.now()));
    this._changed();
  }

  /** Skip to whatever is next. Rejects if there is nothing; stream trouble is reported as a notice. */
  async next() {
    const waiting = this.pending;
    if (waiting && !waiting.auto) return; // already on its way
    const current = this.claim();
    const target = (waiting && waiting.target) || await this._target(true);
    if (!current()) return;
    if (!target) { this._changed(); throw new HttpError(409, 'Nothing is up next'); }
    this._go(target);
  }

  async _go(target) {
    const current = this.claim();
    this.notice = null;
    this.pending = { title: target.title, at: Date.now(), target, auto: false };
    this._changed();
    try {
      let { item } = target;
      let first;
      if (target.qid) {
        const entry = this.store.data.queue.find((q) => q.qid === target.qid);
        if (!entry) { this._clearNext(); return this._changed(); }
        item = { ...entry };
        delete item.qid;
        first = this.handles.get(target.qid);
        this._take(target.qid); // removed even if it fails, so a dead entry can't block the queue
        this.store.save();
      }
      if (item.kind === 'live') return await this._playLive(item.id, current);
      const streams = await this._streamsFor(item, first);
      if (current()) this._start(item, streams, 0);
    } catch (e) {
      if (!(e instanceof HttpError)) this.log('next', e);
      if (!current()) return;
      this._clearNext();
      this.notice = `Could not play ${target.title}. ${e instanceof HttpError ? e.message : 'Something went wrong'}`;
      this._changed();
    }
  }

  cancelNext() {
    if (!this.pending) { this._clearNext(); return; }
    this._clearNext();
    this._changed();
  }

  async _nextEpisode(item) {
    if (item.type === 'movie' || !item.metaId) return null;
    const meta = await this.stremio.meta(item.type, item.metaId);
    const i = meta.videos.findIndex((v) => v.id === item.videoId);
    const v = i >= 0 ? meta.videos[i + 1] : null;
    if (!v || (meta.videos[i].season === 0 && v.season !== 0)) return null; // specials sort before season 1
    if (v.released && Date.parse(v.released) > Date.now()) return null;
    const show = item.showTitle || meta.name;
    return {
      ...item, videoId: String(v.id), season: int(v.season), episode: int(v.episode), showTitle: show,
      title: `${show} S${v.season}E${v.episode}${v.title ? ` · ${v.title}` : ''}`.slice(0, 200),
    };
  }

  // ---- continue watching ----
  history() {
    return this.store.data.history.map((h) => ({ ...h, key: keyOf(h) }));
  }
  _put(row) {
    const key = keyOf(row);
    this.store.data.history = [row, ...this.store.data.history.filter((h) => keyOf(h) !== key)].slice(0, MAX_HISTORY);
    this.store.save();
  }
  historyRemove(key) {
    const list = this.store.data.history.filter((h) => keyOf(h) !== key);
    if (list.length === this.store.data.history.length) return;
    this.store.data.history = list;
    this.store.save();
  }

  _saveProgress() {
    // Runs from timers and player events, where a full disk must not take the server down.
    try { this._recordProgress(); } catch (e) { this.log('history', e); }
  }
  _recordProgress() {
    const item = this.current;
    if (!tracked(item)) return;
    const s = this.player.state();
    if (s.status === 'idle' || s.status === 'ended') return;
    const position = Math.round((s.base || 0) + (s.anchorPos || 0) + (s.running ? Math.max(0, Date.now() - s.anchorAt) / 1000 : 0));
    const duration = Math.round(s.duration || 0);
    if (position < MIN_POSITION) return;
    if (duration && position >= duration * FINISHED) {
      this._finish(item).catch((e) => this.log('history', e));
      return;
    }
    this.finished = false; // rewound out of the credits
    const old = this.store.data.history[0];
    if (old && old.videoId === item.videoId && Math.abs(old.position - position) < 2) return;
    this._put({ ...item, position, duration, updatedAt: Date.now() });
  }

  /** Watched to the end: a series moves on to its next episode, a film drops off. */
  async _finish(item) {
    if (!tracked(item) || this.finished) return;
    this.finished = true;
    const key = keyOf(item);
    const next = await this._nextEpisode(item);
    // Another episode of the same show may have been started while we looked.
    if (this.current !== item && tracked(this.current) && keyOf(this.current) === key) return;
    if (this.current === item && !this.finished) return;
    if (next) this._put({ ...next, position: 0, duration: 0, updatedAt: Date.now(), next: true });
    else this.historyRemove(key);
  }

  async historyResume(key) {
    const row = this.store.data.history.find((h) => keyOf(h) === key);
    if (!row) throw new HttpError(404, 'That is no longer in the list');
    const { position, duration, updatedAt, next, ...item } = row;
    const current = this.claim();
    this._changed();
    const streams = await this._streamsFor(item);
    if (current()) this._start(item, streams, position);
  }

  // ---- queue ----
  queue() { return this.store.data.queue; }

  async queueAdd(body) {
    if (this.store.data.queue.length >= MAX_QUEUE) throw new HttpError(400, `The queue is full (${MAX_QUEUE})`);
    let item;
    let stream;
    if (body.kind === 'live') {
      const { title, poster } = await this.xtream.source(str(body.id, 60));
      item = { kind: 'live', id: str(body.id, 60), title, poster: picture(poster) };
    } else {
      item = vodItem(body);
      if (body.handle) {
        stream = this.stremio.stream(str(body.handle, 100));
        if (!stream) throw new HttpError(410, 'That stream list has expired. Open the title again.');
        item = withStream(item, stream);
      }
      if (!tracked(item)) throw new HttpError(400, 'type and videoId are required');
    }
    if (this.store.data.queue.length >= MAX_QUEUE) throw new HttpError(400, `The queue is full (${MAX_QUEUE})`);
    const qid = crypto.randomBytes(6).toString('hex');
    this.store.data.queue.push({ qid, ...item });
    if (stream) this.handles.set(qid, stream);
    this._queueChanged();
    return qid;
  }
  _take(qid) {
    this.store.data.queue = this.store.data.queue.filter((q) => q.qid !== qid);
    this.handles.delete(qid);
  }
  queueRemove(qid) { this._take(qid); this._queueChanged(); }
  queueMove(qid, to) {
    const list = this.store.data.queue;
    const from = list.findIndex((q) => q.qid === qid);
    if (from < 0) throw new HttpError(404, 'That is no longer in the queue');
    const [entry] = list.splice(from, 1);
    list.splice(Math.max(0, Math.min(list.length, Math.trunc(to))), 0, entry);
    this._queueChanged();
  }
  queueClear() { this.store.data.queue = []; this.handles.clear(); this._queueChanged(); }

  _queueChanged() {
    this.store.save();
    this._changed();
    if (!this.pending || !this.pending.auto) return;
    // Mid-countdown: what comes next may be different now. Keep the original deadline.
    const { at } = this.pending;
    const waiting = this.pending;
    this._target(this.store.data.settings.autoNext).then((target) => {
      if (this.pending !== waiting) return;
      if (target) this._countdown(target, at); else this.cancelNext();
    }).catch((e) => this.log('next', e));
  }

  // ---- settings and sleep ----
  setting(value) {
    const s = this.store.data.settings;
    for (const k of ['autoNext', 'viewerControl', 'chat', 'dataSaver']) if (typeof value[k] === 'boolean') s[k] = value[k];
    if (typeof value.hostName === 'string') s.hostName = value.hostName;
    this._queueChanged();
  }

  _sleepOff() {
    clearTimeout(this.sleepTimer);
    this.sleepAt = null;
    this.sleepAtEnd = false;
  }
  sleep(minutes) {
    this._sleepOff();
    if (minutes === -1) this.sleepAtEnd = true;
    else if (minutes > 0) {
      const ms = Math.min(minutes, 1440) * 60e3;
      this.sleepAt = Date.now() + ms;
      this.sleepTimer = setTimeout(() => { this.stop().catch((e) => this.log('sleep', e)); }, ms).unref();
    }
    this._changed();
  }

  // ---- subtitles ----
  async _findSubs(item, filename, gen) {
    if (!this.player.setExternalSubs) return;
    const list = await this.stremio.subtitles(item.type, item.videoId, filename);
    if (gen !== this.playGen) return;
    list.forEach((s, i) => this.subs.set(`x${i}`, s));
    this.player.setExternalSubs(list.map((s, i) => ({ id: `x${i}`, label: s.label, lang: s.lang })));
  }
  async _loadSub(id) {
    const sub = this.subs.get(id);
    if (!sub) throw new HttpError(404, 'Subtitles not found');
    const file = await this.stremio.subtitleFile(sub);
    return require('./subs').parseSubs(file);
  }

  /** Call before shutting the player down, while its position is still known. */
  shutdown() {
    this._saveProgress();
    this._clearNext();
    this._sleepOff();
    this.playGen++;
    this.attempt = null;
    clearInterval(this.saver);
    this.player.off('state', this.onState);
    this.player.off('ended', this.onEnded);
    this.store.flush();
  }
}
module.exports = { Library, rank };
