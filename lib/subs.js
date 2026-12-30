'use strict';
// Subtitle files (SRT, WebVTT, ASS/SSA) to plain-text cues.

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_CUES = 20000;
const MAX_TEXT = 1000;

const TIME = String.raw`((?:\d+:)?\d{1,2}:\d{1,2}[.,]\d{1,3})`;
const ARROW = new RegExp(String.raw`^\s*${TIME}\s*-->\s*${TIME}`);
const ENTITIES = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'", lrm: '', rlm: '' };

function decode(input) {
  if (typeof input === 'string') return input.replace(/^\uFEFF/, '');
  const b = input;
  const as = (enc, opt) => new TextDecoder(enc, opt).decode(b);
  if (b[0] === 0xff && b[1] === 0xfe) return as('utf-16le');
  if (b[0] === 0xfe && b[1] === 0xff) return as('utf-16be');
  // UTF-16 without a byte order mark: mostly-ASCII text has a zero in every other byte.
  const n = Math.min(b.length, 400);
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i++) if (b[i] === 0) { if (i % 2) odd++; else even++; }
  if (odd > n / 5) return as('utf-16le');
  if (even > n / 5) return as('utf-16be');
  try { return as('utf-8', { fatal: true }); } catch { return as('windows-1252'); }
}

function seconds(t) {
  const [frac] = t.match(/[.,]\d+$/);
  return t.slice(0, -frac.length).split(':').reduce((a, x) => a * 60 + Number(x), 0) + Number('0.' + frac.slice(1));
}

/** Drop all markup. Text goes to clients as text, never as HTML. */
function plain(t) {
  if (/\{[^}]*\\p[1-9]/.test(t)) return ''; // ASS vector drawing, not words
  return t
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ')
    .replace(/<\/?[a-z][^<>]*>|<\d+:[\d:.]+>/gi, '')
    .replace(/&(?:#(\d{1,7})|(\w+));/g, (m, num, name) => {
      if (num) return num > 0 && num < 0x110000 ? String.fromCodePoint(Number(num)) : '';
      return ENTITIES[name] ?? m;
    })
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .split('\n').map((l) => l.trim()).filter(Boolean).join('\n').slice(0, MAX_TEXT);
}

function collector() {
  const cues = [];
  let last = null;
  return {
    cues,
    get full() { return cues.length >= MAX_CUES; },
    add(s, e, raw) {
      const t = plain(raw);
      if (!t || !(e > s) || cues.length >= MAX_CUES) return;
      if (last && last.s === s && last.e === e && last.t === t) return; // ASS layers repeat lines
      cues.push(last = { s, e, t });
    },
  };
}

function parseAss(text) {
  const out = collector();
  let format = null;
  let events = false;
  for (const line of text.split('\n')) {
    if (line[0] === '[') { events = /^\[events\]/i.test(line); continue; }
    if (!events) continue;
    if (/^format:/i.test(line)) format = line.slice(7).split(',').map((x) => x.trim().toLowerCase());
    if (!/^dialogue:/i.test(line)) continue;
    const f = format || ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
    const parts = line.slice(9).split(',');
    const at = (k) => (parts[f.indexOf(k)] || '').trim();
    const [s, e] = [at('start'), at('end')];
    if (!/^\d+:\d+:\d+[.,]\d+$/.test(s) || !/^\d+:\d+:\d+[.,]\d+$/.test(e)) continue;
    out.add(seconds(s), seconds(e), parts.slice(f.length - 1).join(',')); // text is last and may hold commas
    if (out.full) break;
  }
  return out.cues;
}

function parseTimed(text) {
  const out = collector();
  let cur = null;
  const flush = () => {
    if (!cur) return;
    // The next cue's number sits right above its time line. It is only a number if a blank line precedes it.
    const l = cur.lines;
    if (l.length > 1 && /^\d+$/.test(l[l.length - 1].trim()) && !l[l.length - 2].trim()) l.pop();
    out.add(cur.s, cur.e, l.join('\n'));
  };
  for (const line of text.split('\n')) {
    const m = ARROW.exec(line);
    if (m) {
      flush();
      if (out.full) return out.cues;
      cur = { s: seconds(m[1]), e: seconds(m[2]), lines: [] };
    } else if (/^(NOTE|STYLE|REGION)\b/.test(line) && cur && (!cur.lines.length || !cur.lines[cur.lines.length - 1].trim())) {
      flush();
      cur = null;
    } else if (cur && cur.lines.length < 50) cur.lines.push(line);
  }
  flush();
  return out.cues;
}

/** In file order. For text we are still receiving, where existing indexes must not move. */
function parseInOrder(input) {
  if (input.length > MAX_BYTES) throw new Error('Subtitle file is too large');
  const text = decode(input).replace(/\r\n?/g, '\n');
  return /^\[(script info|events|v4\+? styles)\]/im.test(text) ? parseAss(text) : parseTimed(text);
}

const parseSubs = (input) => parseInOrder(input).sort((a, b) => a.s - b.s || a.e - b.e);

module.exports = { parseSubs, parseInOrder, MAX_BYTES };
