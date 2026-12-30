'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { parseInOrder, MAX_BYTES: MAX_SUB_BYTES } = require('./subs');

const PDT_EPOCH = Date.UTC(2020, 0, 1);
const SEGMENT_SECONDS = 4;
const TICK_MS = 250;
const START_LEAD_MS = 1800; // new playlist or a jump: TVs have to load and seek
const RESUME_LEAD_MS = 400; // after a pause: TVs are already buffered
const VOD_AHEAD_MAX = 300;
const VOD_AHEAD_RESUME = 240;
const VOD_KEEP_BEHIND = 600;
const LIVE_WINDOW = 3600;
const DELETE_GRACE = 5; // segments kept on disk after leaving the playlist
const RETRY_RESET_SECONDS = 60;
// The small version is made from our own segments, so holding it back never touches the source.
const LOW_AHEAD_MAX = 120;
const LOW_AHEAD_RESUME = 90;
const LOW_READY_AHEAD = 3;
const LOW_START_MS = 30000; // time it gets to overtake the clock
const LOW_LINGER_MS = 60000;
const USER_AGENT = 'watchparty/1.0';
const PROTOCOLS = 'http,https,httpproxy,tcp,tls,crypto,data';
const DIR_RE = /^wp-[0-9a-f]{16}$/;
const SEG_RE = /^seg\d{6}\.ts$/;
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
// Lines that began before the seek point have negative times, and ffmpeg would shift the whole track to
// hide that. Writing everything this much later keeps all times positive; we subtract it when reading.
const SUB_SHIFT = 1000;
const MAX_SUB_TRACKS = 40;
const MAX_SUB_OFFSET = 60000;
const HDR = new Set(['smpte2084', 'arib-std-b67']);

// ---------- pure helpers ----------

/** Strip anything that could carry credentials from ffmpeg output. */
function redact(text, source) {
  let out = String(text).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[stream]');
  const secrets = new Set();
  const add = (v) => {
    if (!v || v.length < 3) return;
    secrets.add(v);
    try { secrets.add(decodeURIComponent(v)); } catch { /* not encoded */ }
  };
  try {
    const u = new URL(source.url);
    u.pathname.split('/').forEach(add);
    for (const [, v] of u.searchParams) add(v);
    add(u.username); add(u.password); add(u.host); add(u.hostname);
  } catch { /* nothing to redact */ }
  Object.values(source.headers || {}).forEach((v) => add(String(v)));
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) out = out.split(s).join('***');
  // Redirects lead to other servers, whose names ffmpeg mentions on their own.
  return out.replace(/\b(hostname|host)[ :]+\S+/gi, '$1 [server]').replace(/\/\S{8,}/g, '[path]');
}

function explain(stderr, source, fallback) {
  const lines = redact(stderr, source).split(/\r?\n/)
    .map((l) => l.replace(/\[[^\]]* @ 0x[0-9a-f]+\]\s*/gi, '').trim()).filter(Boolean);
  return lines.length ? `${fallback}: ${lines.slice(-2).join(' / ').slice(0, 300)}` : fallback;
}

function inputArgs(source) {
  const args = ['-protocol_whitelist', PROTOCOLS, '-rw_timeout', '15000000'];
  let ua = USER_AGENT;
  let headers = '';
  for (const [k, v] of Object.entries(source.headers || {})) {
    const value = String(v).replace(/[\r\n]+/g, ' ');
    if (!/^[A-Za-z0-9-]+$/.test(k) || /^(host|range|connection|content-length)$/i.test(k)) continue;
    if (/^user-agent$/i.test(k)) ua = value;
    else headers += `${k}: ${value}\r\n`;
  }
  args.push('-user_agent', ua);
  if (headers) args.push('-headers', headers);
  args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5');
  return args;
}

function analyse(json, cfg) {
  const streams = json.streams || [];
  const video = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  if (!video) throw new Error('No video track found in this stream');
  const interlaced = !!video.field_order && !['progressive', 'unknown'].includes(video.field_order);
  const hdr = HDR.has(video.color_transfer);
  const copy = !cfg.forceTranscode && video.codec_name === 'h264' &&
    ['yuv420p', 'yuvj420p'].includes(video.pix_fmt) && !interlaced && !hdr &&
    Number(video.height) <= cfg.maxHeight + 8;
  const audio = streams.filter((s) => s.codec_type === 'audio').map((s, i) => {
    const t = s.tags || {};
    const lang = String(t.language || '').toLowerCase();
    const bits = [lang && lang !== 'und' ? lang.toUpperCase() : `Track ${i + 1}`, t.title,
      s.codec_name && s.codec_name.toUpperCase(), s.channels ? `${s.channels}ch` : ''];
    return { index: s.index, lang, isDefault: !!(s.disposition && s.disposition.default), label: bits.filter(Boolean).join(' · ') };
  });
  const subs = streams.filter((s) => s.codec_type === 'subtitle' && TEXT_SUBS.has(s.codec_name)).slice(0, MAX_SUB_TRACKS)
    .map((s, i) => {
      const t = s.tags || {};
      const lang = String(t.language || '').toLowerCase();
      const forced = !!(s.disposition && s.disposition.forced) && !/forced/i.test(t.title || '');
      const bits = [lang && lang !== 'und' ? lang.toUpperCase() : `Subtitles ${i + 1}`, t.title, forced ? 'Forced' : ''];
      return { id: `e${s.index}`, index: s.index, lang, label: bits.filter(Boolean).join(' · ') };
    });
  return { video, interlaced, hdr, copy, audio, subs, duration: Number(json.format && json.format.duration) || 0 };
}

function pickAudio(audio, wanted, lang) {
  const has = (i) => audio.some((a) => a.index === i);
  if (wanted != null && has(wanted)) return wanted;
  const inLang = audio.filter((a) => a.lang && (a.lang === lang || a.lang.slice(0, 2) === lang.slice(0, 2)));
  const pool = inLang.length ? inLang : audio;
  const best = pool.find((a) => a.isDefault) || pool[0];
  return best ? best.index : null;
}

function videoArgs(info, cfg, filters) {
  if (info.copy) return { pre: [], out: ['-c:v', 'copy'] };
  const vf = [];
  if (info.interlaced) vf.push('bwdif=mode=send_frame:deint=all');
  if (Number(info.video.height) > cfg.maxHeight) vf.push(`scale=-2:${cfg.maxHeight}`);
  if (info.hdr && filters.has('zscale') && filters.has('tonemap')) {
    vf.push('zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv');
  }
  const rate = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(cfg.videoBitrate) || [null, '8', 'M'];
  const max = rate[1] + rate[2];
  const buf = Number(rate[1]) * 2 + rate[2];
  const keys = ['-force_key_frames', 'expr:gte(t,n_forced*2)', '-maxrate', max, '-bufsize', buf];
  const pre = [];
  let enc;
  if (cfg.encoder === 'h264_nvenc') {
    vf.push('format=yuv420p');
    enc = ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-b:v', max, '-forced-idr', '1'];
  } else if (cfg.encoder === 'h264_vaapi') {
    pre.push('-vaapi_device', cfg.vaapiDevice);
    vf.push('format=nv12', 'hwupload');
    enc = ['-c:v', 'h264_vaapi', '-b:v', max];
  } else if (cfg.encoder === 'h264_qsv') {
    vf.push('format=nv12');
    enc = ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', max, '-forced_idr', '1'];
  } else {
    vf.push('format=yuv420p');
    enc = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-profile:v', 'high'];
  }
  return { pre, out: ['-vf', vf.join(','), ...enc, ...keys] };
}

/** Time stamp (seconds) of the first picture in one of our MPEG-TS segments, or null. */
function firstPicture(file) {
  const buf = Buffer.alloc(188 * 1000);
  const fd = fs.openSync(file, 'r');
  let size;
  try { size = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
  for (let at = 0; at + 188 <= size; at += 188) {
    if (buf[at] !== 0x47 || !(buf[at + 1] & 0x40)) continue; // not the start of a packetised unit
    const p = at + 4 + (buf[at + 3] & 0x20 ? 1 + buf[at + 4] : 0);
    if (p + 14 > at + 188 || buf.readUIntBE(p, 3) !== 1 || (buf[p + 3] & 0xf0) !== 0xe0 || !(buf[p + 7] & 0x80)) continue;
    const b = buf.subarray(p + 9);
    return (((b[0] >> 1) & 7) * 2 ** 30 + b[1] * 2 ** 22 + (b[2] >> 1) * 2 ** 15 + b[3] * 2 ** 7 + (b[4] >> 1)) / 90000;
  }
  return null;
}

function renderPlaylist(l, ended) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-INDEPENDENT-SEGMENTS',
    `#EXT-X-TARGETDURATION:${Math.ceil(l.maxSeg)}`, `#EXT-X-MEDIA-SEQUENCE:${(l.number || 0) + l.first}`];
  for (let i = l.first; i < l.segs.length; i++) {
    const g = l.segs[i];
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(PDT_EPOCH + Math.round(g.start * 1000)).toISOString()}`,
      `#EXTINF:${g.dur.toFixed(6)},`, g.name);
  }
  if (ended) lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

// ---------- player ----------

class Player extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.gen = 0; // bumped by anything that replaces the running ffmpeg
    this.children = new Set(); // { proc, done }
    this.filters = null;
    this.subRev = 0; // never goes back, so clients can't mistake a new cue set for an old one
    this._reset();
    fs.mkdirSync(cfg.hlsDir, { recursive: true });
    for (const name of fs.readdirSync(cfg.hlsDir)) {
      if (DIR_RE.test(name)) fs.rmSync(path.join(cfg.hlsDir, name), { recursive: true, force: true });
    }
    this.lowWanted = false;
    this.lowUntil = 0; // when unwanted: keep it going until then
    this.lowLingerMs = LOW_LINGER_MS;
    this.lowStartMs = LOW_START_MS;
    this.loadExternalSub = null; // injected: async (id) => cues
    this.lastState = this._fingerprint();
    this.timer = setInterval(() => this._tick(), TICK_MS);
    this.timer.unref();
  }

  _reset() {
    this.source = null;
    this.info = null;
    this.audioIndex = null;
    this.session = null;
    this.error = null;
    this.finished = false;
    this.wantPaused = false;
    this.everStarted = false;
    this.retries = 0;
    this.drained = false; // last restart was caused by a clean but early end of file
    this.lowSlow = false; // this item is too heavy for a second version
    this.base = 0;
    this._freeze(0);
    this.external = [];
    this.subId = null;
    this.subWanted = null; // asked for in play(), applied once that track is known
    this.subOffsetMs = 0;
    this.subLoad = (this.subLoad || 0) + 1; // newest external load wins; this cancels any in flight
    this._setCues([]);
  }

  // ---- clock ----
  _freeze(pos) {
    this.running = false;
    this.anchorPos = pos;
    this.anchorAt = Date.now();
  }
  _pos(now = Date.now()) {
    return this.running ? this.anchorPos + Math.max(0, now - this.anchorAt) / 1000 : this.anchorPos;
  }

  // ---- public API ----
  async play(source, { startAt = 0, audioIndex, subtitle } = {}) {
    this._dropSession(); // deletes its segments; must come before _reset() forgets it
    this._reset();
    this.source = source;
    this.audioIndex = audioIndex ?? null;
    this.subWanted = subtitle ?? null;
    await this._launch(source.live ? 0 : Math.max(0, Number(startAt) || 0));
  }

  pause() {
    if (!this.source || this.wantPaused || this.finished || this.error) return;
    this.wantPaused = true;
    this._freeze(this._pos());
    this._changed();
  }

  resume() {
    if (!this.source || !this.wantPaused) return;
    this.wantPaused = false;
    this._advance(RESUME_LEAD_MS);
    this._changed();
  }

  seek(uiSeconds) {
    let t = Number(uiSeconds);
    if (!this.source || !this.info || !Number.isFinite(t)) return;
    const s = this.session;
    if (this.source.live) {
      if (!s || !s.exposed) return;
      t = Math.min(Math.max(t, this._windowStart(s)), Math.max(0, s.edge - this._startBuffer(s)));
      return this._jump(t);
    }
    t = Math.max(0, t);
    if (this.info.duration) t = Math.min(t, Math.max(0, this.info.duration - 5));
    const h = t - this.base;
    if (s && s.exposed && h >= this._windowStart(s) && h <= s.edge - this._low(s)) return this._jump(h);
    this.retries = 0;
    this._launch(t);
  }

  goLive() {
    const s = this.session;
    if (!this.source || !this.source.live || !s || !s.exposed) return;
    this.wantPaused = false;
    const target = s.edge - this._startBuffer(s);
    if (target > this._pos() + 1) this._jump(target);
    else { this._advance(RESUME_LEAD_MS); this._changed(); }
  }

  async setAudio(index) {
    const i = Number(index);
    if (!this.info || i === this.audioIndex || !this.info.audio.some((a) => a.index === i)) return;
    const at = this.source.live ? 0 : this.base + this._pos();
    this.audioIndex = i;
    await this._launch(at);
  }

  _subs() {
    if (!this.source || this.source.live) return [];
    return [
      ...(this.info ? this.info.subs.map(({ id, label, lang }) => ({ id, label, lang, kind: 'embedded' })) : []),
      ...this.external,
    ];
  }

  setExternalSubs(list) {
    if (!this.source || this.source.live) return;
    this.external = list.map(({ id, label, lang }) => ({ id: String(id), label: String(label), lang: String(lang || ''), kind: 'external' }));
    if (this.subId && this.subId[0] === 'x' && !this.external.some((x) => x.id === this.subId)) this._clearSubtitle();
    this._applyWanted();
    this._changed();
  }

  /** Rejects if an external file can't be loaded; the previous choice then stays. */
  async setSubtitle(id) {
    this.subWanted = null;
    const load = ++this.subLoad;
    if (id == null) {
      this._clearSubtitle();
      return this._changed();
    }
    const sub = this._subs().find((x) => x.id === id);
    if (!sub) throw new Error('That subtitle track is not available');
    if (sub.kind === 'embedded') {
      if (this.subId === id) return;
      this.subId = id;
      this._setCues([]);
      this._readCues();
      return this._changed();
    }
    if (!this.loadExternalSub) throw new Error('External subtitles are not available');
    const cues = await this.loadExternalSub(id);
    if (load !== this.subLoad) return; // something newer was picked, or the film changed
    this.subId = id;
    this._setCues(cues);
    this._changed();
  }

  setSubOffset(ms) {
    const n = Math.round(Number(ms));
    if (!this.source || !Number.isFinite(n)) return;
    this.subOffsetMs = Math.max(-MAX_SUB_OFFSET, Math.min(MAX_SUB_OFFSET, n));
    this._changed();
  }

  cues(fromIndex = 0) {
    const from = Math.max(0, Math.floor(Number(fromIndex)) || 0);
    const s = this.session;
    const embedded = !!this.subId && this.subId[0] === 'e';
    return {
      rev: this.subRev,
      cues: this.cueList.slice(from).map(({ s: a, e, t }, k) => ({ i: from + k, s: a, e, t })),
      done: !embedded || !!(s && s.exited && s.code === 0),
    };
  }

  async stop() {
    const gen = ++this.gen;
    this._dropSession();
    this._reset();
    this._changed();
    await this._killAll();
    if (gen === this.gen) this._changed();
  }

  async shutdown() {
    clearInterval(this.timer);
    const dir = this.session && this.session.dir;
    await this.stop();
    // stop() deletes in the background, and the process is about to exit.
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }

  playlist(sid) {
    const s = this.session;
    if (!s || !s.exposed || s.sid !== sid || !s.segs.length) return null;
    return renderPlaylist(s, !this.source.live && s.exited && s.code === 0);
  }

  segmentPath(sid, name) {
    const s = this.session;
    if (!s || s.sid !== sid || !SEG_RE.test(name)) return null;
    const i = Number(name.slice(3, 9));
    return i < s.segs.length && i >= s.deleted ? path.join(s.dir, name) : null;
  }

  /** Ask for (or no longer need) the small version. It lingers a while, as phones come and go, unless `now`. */
  setLow(wanted, now = false) {
    if (!!wanted === this.lowWanted && !(now && this._lowActive())) return;
    this.lowWanted = !!wanted;
    this.lowUntil = wanted || now ? 0 : Date.now() + this.lowLingerMs;
    if ((wanted || now) && this.session && this.session.exposed && !this.error) this._lowTick(this.session);
    this._changed();
  }

  lowPlaylist(sid) {
    const s = this.session;
    if (!s || s.sid !== sid || !s.low || !s.low.ready) return null;
    return renderPlaylist(s.low, !this.source.live && s.low.exited);
  }

  lowSegmentPath(sid, name) {
    const s = this.session;
    if (!s || s.sid !== sid || !s.low || !SEG_RE.test(name)) return null;
    const i = Number(name.slice(3, 9)) - s.low.number;
    return i < s.low.segs.length && i >= s.low.deleted ? path.join(s.low.dir, name) : null;
  }

  state() {
    const s = this.session && this.session.exposed ? this.session : null;
    const src = this.source || {};
    const info = this.info;
    return {
      status: this._status(), error: this.error, sid: s ? s.sid : null,
      live: !!src.live, title: src.title || '', poster: src.poster || '',
      duration: info && !src.live ? info.duration : 0,
      audio: info ? info.audio.map(({ index, label }) => ({ index, label })) : [],
      audioIndex: this.audioIndex,
      mode: info ? (info.copy ? 'copy' : 'transcode') : null,
      item: src.item || null,
      video: info ? {
        width: Number(info.video.width) || 0, height: Number(info.video.height) || 0,
        codec: info.video.codec_name || '', hdr: info.hdr,
      } : null,
      subs: this._subs(), subId: this.subId, subOffsetMs: this.subOffsetMs, subRev: this.subRev,
      low: this._lowState(),
      base: this.base,
      windowStart: this.base + (s ? this._windowStart(s) : 0),
      edge: this.base + (s ? s.edge : 0),
      running: this.running, anchorPos: this.anchorPos, anchorAt: this.anchorAt,
    };
  }

  _status() {
    if (!this.source) return 'idle';
    if (this.error) return 'error';
    if (this.finished) return 'ended';
    if (!this.session || !this.session.exposed) return this.everStarted ? 'buffering' : 'starting';
    if (this.wantPaused) return 'paused';
    return this.running ? 'playing' : 'buffering';
  }

  _fingerprint() {
    const { windowStart, edge, ...rest } = this.state(); // these two only track time passing
    return JSON.stringify(rest);
  }
  _changed() {
    const f = this._fingerprint();
    if (f === this.lastState) return;
    this.lastState = f;
    this.emit('state');
  }

  // ---- buffer maths ----
  _startBuffer(s) { return Math.max(12, 2.5 * s.maxSeg); }
  _low(s) { return Math.max(4, 1.2 * s.maxSeg); }
  _windowStart(s) { return s.segs.length ? s.segs[s.first].start : 0; }

  _jump(hlsTime) {
    this.finished = false;
    this._freeze(hlsTime);
    this._lowFollow();
    this._advance(START_LEAD_MS);
    this._changed();
  }

  /** Start the clock if we are allowed to and there is enough buffered. */
  _advance(leadMs, need) {
    const s = this.session;
    if (this.running || this.wantPaused || this.finished || !s || !s.exposed) return;
    const ahead = s.edge - this.anchorPos;
    const drain = !this.source.live && s.exited;
    if (drain ? ahead <= 0 : ahead < (need ?? this._low(s))) return;
    this.running = true;
    this.anchorAt = Date.now() + leadMs;
  }

  // ---- process handling ----
  _spawn(cmd, args) {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const child = { proc, stderr: '', stdout: '' };
    child.done = new Promise((resolve) => {
      proc.once('error', (e) => { child.stderr += e.code === 'ENOENT' ? `${cmd} is not installed` : e.message; resolve(-1); });
      proc.once('close', (code) => resolve(code ?? -1));
    }).then((code) => { this.children.delete(child); return code; });
    proc.stderr.on('data', (d) => { child.stderr = (child.stderr + d).slice(-4000); });
    proc.stdout.on('data', (d) => { if (child.stdout.length < 8e6) child.stdout += d; });
    this.children.add(child);
    return child;
  }

  async _killAll() {
    const all = [...this.children];
    for (const c of all) c.proc.kill('SIGKILL'); // also works on a SIGSTOPped process
    await Promise.all(all.map((c) => c.done));
  }

  /** Same, but doesn't wait for the small version: it holds no connection to the source. */
  async _killUpstream() {
    const all = [...this.children];
    for (const c of all) c.proc.kill('SIGKILL');
    await Promise.all(all.filter((c) => !c.local).map((c) => c.done));
  }

  // ---- subtitles ----
  _setCues(cues) {
    this.cueList = cues;
    this.subRev++;
    this.subSeen = 0;
  }
  _clearSubtitle() {
    if (this.subId == null) return;
    this.subId = null;
    this._setCues([]);
  }
  _applyWanted() {
    const id = this.subWanted;
    if (id != null && this._subs().some((x) => x.id === id)) this.setSubtitle(id).catch(() => {});
  }
  /** Pick up what ffmpeg has added to the chosen embedded track. Returns true if there was something new. */
  _readCues() {
    const s = this.session;
    if (!s || !this.subId || this.subId[0] !== 'e') return false;
    let text;
    try {
      const file = path.join(s.dir, `${this.subId}.vtt`);
      const { size } = fs.statSync(file);
      if (size === this.subSeen || size > MAX_SUB_BYTES) return false;
      text = fs.readFileSync(file, 'utf8');
      if (!text.endsWith('\n')) return false; // caught mid-write
      this.subSeen = size;
    } catch { return false; }
    const known = this.cueList.length;
    for (const c of parseInOrder(text).slice(known)) {
      this.cueList.push({ s: Math.max(0, s.at + c.s - SUB_SHIFT), e: s.at + c.e - SUB_SHIFT, t: c.t });
    }
    return this.cueList.length > known;
  }

  _dropSession() {
    const s = this.session;
    this.session = null;
    if (!s) return;
    const children = [s.child, s.low && s.low.child].filter(Boolean);
    for (const c of children) c.proc.kill('SIGKILL');
    Promise.all(children.map((c) => c.done)).then(() => fs.rm(s.dir, { recursive: true, force: true }, () => {}));
  }

  async _probe(source) {
    const c = this._spawn('ffprobe', ['-v', 'error', ...inputArgs(source), '-print_format', 'json',
      '-show_streams', '-show_format', '-i', source.url]);
    const timer = setTimeout(() => { c.stderr += '\nTimed out'; c.proc.kill('SIGKILL'); }, 45000);
    const code = await c.done;
    clearTimeout(timer);
    if (code !== 0) throw new Error(explain(c.stderr, source, 'Could not open the stream'));
    return analyse(JSON.parse(c.stdout), this.cfg);
  }

  async _loadFilters() {
    const c = this._spawn('ffmpeg', ['-hide_banner', '-filters']);
    const code = await c.done;
    const found = new Set(c.stdout.split('\n').map((l) => l.trim().split(/\s+/)[1]));
    if (code === 0) this.filters = found;
    return found;
  }

  /**
   * A copied stream can only begin on a keyframe, which is usually before the time we asked for.
   * ffmpeg writes that first timestamp (relative to -ss) to a side file, so nothing extra is fetched.
   */
  _alignBase(s) {
    s.aligned = true;
    let text = '';
    try { text = fs.readFileSync(path.join(s.dir, 'first.txt'), 'utf8'); } catch { return; }
    const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(text);
    const pkt = /^0,\s*-?\d+,\s*(-?\d+),/m.exec(text);
    if (!tb || !pkt) return;
    this.base = Math.max(0, s.at + Number(pkt[1]) * tb[1] / tb[2]);
    this._freeze(Math.max(0, s.at - this.base)); // still begin exactly where asked
  }

  /** Replace whatever is running with a new ffmpeg starting at `at` (ui seconds). */
  async _launch(at) {
    const gen = ++this.gen;
    const stale = () => gen !== this.gen;
    this._dropSession();
    this.error = null;
    this.finished = false;
    this.base = at;
    this._freeze(0);
    if (this.subId && this.subId[0] === 'e') this._setCues([]); // read again from the new position
    this._changed();
    // Everything we spawned must be gone first: many providers allow one connection only.
    await this._killUpstream();
    if (stale()) return;
    const source = this.source;
    try {
      if (!this.info) {
        const info = await this._probe(source);
        if (stale()) return;
        this.info = info;
        this.audioIndex = pickAudio(info.audio, this.audioIndex, this.cfg.audioLang);
        if (info.duration && this.base > info.duration - 5) this.base = Math.max(0, info.duration - 5);
      }
      const filters = this.info.hdr && !this.info.copy ? this.filters || await this._loadFilters() : new Set();
      if (stale()) return;
      this._startFfmpeg(gen, source, filters);
      this._applyWanted();
      this._changed();
    } catch (e) {
      if (!stale()) this._fail(e.message);
    }
  }

  _startFfmpeg(gen, source, filters) {
    const sid = crypto.randomBytes(8).toString('hex');
    const dir = path.join(this.cfg.hlsDir, `wp-${sid}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const v = videoArgs(this.info, this.cfg, filters);
    const args = ['-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error', ...v.pre, '-fflags',
      source.live ? '+genpts+discardcorrupt' : '+genpts', ...inputArgs(source)];
    if (this.base > 0) {
      args.push('-ss', this.base.toFixed(3));
      // When copying we can only begin on a keyframe, so begin audio there too.
      if (this.info.copy) args.push('-noaccurate_seek');
    }
    args.push('-i', source.url, '-map', `0:${this.info.video.index}`);
    if (this.audioIndex != null) {
      args.push('-map', `0:${this.audioIndex}`, '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000', '-af', 'aresample=async=1000');
    }
    args.push('-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1', ...v.out, '-max_muxing_queue_size', '4096',
      '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_flags', 'independent_segments+temp_file', '-hls_segment_type', 'mpegts',
      '-hls_segment_filename', path.join(dir, 'seg%06d.ts'), path.join(dir, 'out.m3u8'));
    const align = this.info.copy && this.base > 0;
    if (align) {
      args.push('-map', `0:${this.info.video.index}`, '-c', 'copy', '-frames:v', '1', '-avoid_negative_ts', 'disabled',
        '-flush_packets', '1', '-f', 'framecrc', path.join(dir, 'first.txt'));
    }
    // Every text track is written out alongside the video, so switching between them is instant.
    for (const sub of source.live ? [] : this.info.subs) {
      args.push('-map', `0:${sub.index}`, '-c:s', 'webvtt', '-output_ts_offset', String(SUB_SHIFT), '-flush_packets', '1', '-f', 'webvtt', path.join(dir, `${sub.id}.vtt`));
    }
    const s = {
      at: this.base, aligned: !align,
      sid, dir, segs: [], first: 0, deleted: 0, edge: 0, maxSeg: SEGMENT_SECONDS,
      exposed: false, exited: false, code: null, stopped: false, seen: '',
      low: null, lowNumber: 0, lowRuns: 0,
    };
    this.session = s;
    s.child = this._spawn('ffmpeg', args);
    s.child.done.then((code) => {
      if (gen !== this.gen) return;
      s.exited = true;
      s.code = code;
      this._tick();
    });
  }

  _fail(message) {
    const { source } = this;
    if (this.drained) { // the file really was shorter than its header claimed
      this._dropSession();
      return this._finish();
    }
    const max = this.everStarted ? (source.live ? 8 : 3) : 2;
    if (this.retries >= max) {
      this.gen++;
      this._dropSession();
      this._freeze(0);
      this.error = message;
      return this._changed();
    }
    const delay = Math.min(15000, 1000 * 2 ** this.retries++);
    const at = source.live ? 0 : this.base + this._pos();
    const gen = ++this.gen;
    this._dropSession();
    this.base = at;
    this._freeze(0);
    this._changed();
    setTimeout(() => { if (gen === this.gen) this._launch(at); }, delay).unref();
  }

  // ---- small version (data saver) ----
  _lowActive() { return this.lowWanted || Date.now() < this.lowUntil; }

  _lowState() {
    if (!this.source || this.error || !this._lowActive()) return 'off';
    if (this.lowSlow) return 'slow';
    return this.session && this.session.low && this.session.low.ready ? 'ready' : 'starting';
  }

  _lowVideoArgs() {
    return ['-vf', "scale=-2:'min(480,ih)',format=yuv420p", '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main',
      '-rc-lookahead', '10', '-b:v', '900k', '-maxrate', '900k', '-bufsize', '1800k'];
  }

  _lowStart(s) {
    const pos = this._pos();
    let from = s.segs.findIndex((g) => g.start + g.dur > pos);
    if (from < 0) from = s.segs.length - 1;
    from = Math.max(from, s.first);
    const dir = path.join(s.dir, `low${s.lowRuns++}`);
    fs.mkdirSync(dir, { mode: 0o700 });
    // Numbers are never reused within a session, so a browser can't mix up two runs.
    const low = {
      dir, from, number: s.lowNumber, start: s.segs[from].start, edge: s.segs[from].start, segs: [], first: 0, deleted: 0,
      maxSeg: SEGMENT_SECONDS, seen: '', listed: '', ready: false, exited: false, stopped: false, since: Date.now(),
    };
    // ffmpeg may measure its first segment from the sound, which can begin well before the picture. That
    // would put everything after it off, so measure that one ourselves, from picture to picture.
    low.settle = (text) => {
      const names = text.split('\n').filter((l) => l && l[0] !== '#').slice(0, 2).map((l) => path.join(dir, path.basename(l.trim())));
      if (names.length < 2) return text.includes('#EXT-X-ENDLIST');
      const [a, b] = names.map(firstPicture);
      if (a != null && b > a) low.firstDur = b - a;
      low.settle = null;
      return true;
    };
    this._lowFeed(s, low);
    s.low = low;
    low.child = this._spawn('nice', ['-n', '10', 'ffmpeg', '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error',
      // The main ffmpeg can be on hold for a long time, so never take silence for the end.
      '-protocol_whitelist', 'file', '-max_reload', '1000000000', '-m3u8_hold_counters', '1000000000', '-live_start_index', '0',
      '-f', 'hls', '-i', path.join(dir, 'in.m3u8'), '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-fps_mode', 'vfr',
      ...this._lowVideoArgs(), '-force_key_frames', 'expr:gte(t,n_forced*2)', '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
      '-max_muxing_queue_size', '4096', '-f', 'hls', '-hls_time', '1.9', '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_flags', 'independent_segments+temp_file', '-hls_segment_type', 'mpegts', '-start_number', String(low.number),
      '-hls_segment_filename', path.join(dir, 'seg%06d.ts'), path.join(dir, 'out.m3u8')]);
    low.child.local = true;
    low.child.done.then((code) => {
      if (this.session !== s || s.low !== low) return;
      this._readPlaylist(low);
      if (code === 0) low.exited = true; else this._lowGiveUp(s);
      this._changed();
    });
  }

  /** The playlist it reads: ours, from its first segment on. The short target makes ffmpeg look again sooner. */
  _lowFeed(s, low) {
    const ended = !this.source.live && s.exited && s.code === 0;
    const listed = `${s.segs.length}:${ended}`;
    if (listed === low.listed) return;
    low.listed = listed;
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:1', `#EXT-X-MEDIA-SEQUENCE:${low.from}`];
    for (const g of s.segs.slice(low.from)) lines.push(`#EXTINF:${g.dur.toFixed(6)},`, `../${g.name}`);
    if (ended) lines.push('#EXT-X-ENDLIST');
    const file = path.join(low.dir, 'in.m3u8');
    fs.writeFileSync(`${file}.tmp`, lines.join('\n') + '\n');
    fs.renameSync(`${file}.tmp`, file);
  }

  _lowDrop(s) {
    const { low } = s;
    if (!low) return;
    s.low = null;
    s.lowNumber = low.number + low.segs.length + 2; // it may have been writing one or two more
    if (low.child) low.child.proc.kill('SIGKILL');
    const rm = () => fs.rm(low.dir, { recursive: true, force: true }, () => {});
    if (low.child) low.child.done.then(rm); else rm();
  }

  _lowGiveUp(s) {
    this._lowDrop(s);
    this.lowSlow = true;
  }

  /** After a jump to somewhere it hasn't made, begin again there. */
  _lowFollow() {
    const s = this.session;
    if (!s || !s.low) return;
    const pos = this._pos();
    if (pos < this._windowStart(s.low) || (s.low.segs.length === 0 && pos < s.low.start) || (!s.low.exited && pos > s.low.edge)) this._lowDrop(s);
  }

  _lowTick(s) {
    if (!this._lowActive() || this.lowSlow) return this._lowDrop(s);
    try {
      if (!s.low) this._lowStart(s);
      const { low } = s;
      this._readPlaylist(low);
      this._lowFeed(s, low);
      const pos = this._pos();
      const ahead = low.edge - pos;
      if (low.segs.length && (low.exited || ahead >= LOW_READY_AHEAD)) low.ready = true;
      // Behind the clock because it is slow, not because the main stream has nothing more yet.
      const lagging = !low.exited && s.edge - low.edge > 2 * s.maxSeg + 1;
      if (lagging && (low.ready ? ahead < 0 : Date.now() - low.since > this.lowStartMs)) return this._lowGiveUp(s);
      this._trim(low, pos);
      if (low.exited) return;
      if (!low.stopped && ahead > LOW_AHEAD_MAX) low.stopped = low.child.proc.kill('SIGSTOP');
      else if (low.stopped && ahead < LOW_AHEAD_RESUME) low.stopped = !low.child.proc.kill('SIGCONT');
    } catch { this._lowGiveUp(s); } // a full disk, say; the main stream carries on
  }

  // ---- heartbeat ----
  _readPlaylist(s) {
    let text;
    try {
      const file = path.join(s.dir, 'out.m3u8');
      const st = fs.statSync(file);
      const seen = `${st.mtimeMs}:${st.size}`;
      if (seen === s.seen) return;
      text = fs.readFileSync(file, 'utf8');
      s.seen = seen;
    } catch { return; } // not written yet
    if (s.settle && !s.settle(text)) { s.seen = ''; return; }
    let n = 0;
    let dur = 0;
    for (const line of text.split('\n')) {
      if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8));
      else if (line && line[0] !== '#' && n++ >= s.segs.length) {
        if (n === 1 && s.firstDur) dur = s.firstDur;
        s.segs.push({ name: path.basename(line.trim()), start: s.edge, dur });
        s.edge += dur;
        s.maxSeg = Math.max(s.maxSeg, dur);
      }
    }
  }

  /** Forget what is too old, then delete it a little later. `needed`: files from this hls time on are in use. */
  _trim(l, pos, needed = Infinity) {
    const keepFrom = this.source.live ? l.edge - LIVE_WINDOW : pos - VOD_KEEP_BEHIND;
    const end = (g) => g.start + g.dur;
    while (l.first < l.segs.length - 1 && end(l.segs[l.first]) < keepFrom) l.first++;
    while (l.deleted < l.first - DELETE_GRACE && end(l.segs[l.deleted]) <= needed) {
      fs.unlink(path.join(l.dir, l.segs[l.deleted++].name), () => {});
    }
  }

  _prune(s) {
    this._trim(s, this._pos(), s.low && !s.low.exited ? s.low.edge : Infinity);
    // Paused live for longer than the window: move up to the oldest thing we still have.
    if (this._pos() < this._windowStart(s)) {
      this._freeze(this._windowStart(s) + s.maxSeg);
      this._lowFollow();
    }
  }

  _throttle(s) {
    if (this.source.live || s.exited) return;
    const ahead = s.edge - this._pos();
    if (!s.stopped && ahead > VOD_AHEAD_MAX) s.stopped = s.child.proc.kill('SIGSTOP');
    else if (s.stopped && ahead < VOD_AHEAD_RESUME) s.stopped = !s.child.proc.kill('SIGCONT');
  }

  _tick() {
    const s = this.session;
    if (!s || this.error) return;
    const { live } = this.source;
    this._readPlaylist(s);

    if (s.exited && (live || !s.segs.length)) {
      return this._fail(explain(s.child.stderr, this.source, live ? 'The channel dropped' : 'Playback failed'));
    }
    if (!s.exposed) {
      if (!s.aligned && s.segs.length) this._alignBase(s);
      if (!s.exited && s.edge - this.anchorPos < this._startBuffer(s)) return;
      s.exposed = true;
      this.everStarted = true;
    }

    const pos = this._pos();
    if (this.running) {
      if (pos - this.anchorPos > RETRY_RESET_SECONDS) { this.retries = 0; this.drained = false; }
      if (!live && s.exited) {
        if (pos >= s.edge) return this._reachedEnd(s);
      } else if (s.edge - pos < this._low(s) * 0.75) {
        this._freeze(pos); // hold every TV together until there is a proper buffer again
      }
    } else if (!live && s.exited && !this.wantPaused && !this.finished && pos >= s.edge) {
      return this._reachedEnd(s);
    } else {
      this._advance(START_LEAD_MS, this._startBuffer(s));
    }
    this._prune(s);
    this._throttle(s);
    this._lowTick(s);
    const fresh = this._readCues();
    this._changed();
    if (fresh) this.emit('cues');
  }

  _reachedEnd(s) {
    this._freeze(s.edge);
    const { duration } = this.info;
    const early = duration > 0 && this.base + s.edge < duration - 30;
    if (s.code !== 0 || (early && !this.drained)) {
      const message = explain(s.child.stderr, this.source, 'The stream stopped early');
      const clean = s.code === 0;
      this._fail(message);
      this.drained = clean;
      return;
    }
    this._finish();
  }

  _finish() {
    this.finished = true;
    this._changed();
    this.emit('ended');
  }
}

module.exports = { Player, PDT_EPOCH, redact, analyse, pickAudio, videoArgs };
