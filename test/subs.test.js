'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseSubs, MAX_BYTES } = require('../lib/subs');

test('SRT: markup, CRLF, multi-line, missing blank lines, order', () => {
  const srt = '1\r\n00:00:05,500 --> 00:00:07,000 X1:1\r\n<i>Hello</i> {\\an8}there\r\n<font color="#fff">you</font> & I <3\r\n\r\n'
    + '2\r\n00:00:01,000 --> 00:00:02,000\r\nFirst\r\n\r\n3\r\n01:02:03,004 --> 01:02:04,000\r\nIn\r\n1984\r\n';
  assert.deepStrictEqual(parseSubs(srt), [
    { s: 1, e: 2, t: 'First' }, { s: 5.5, e: 7, t: 'Hello there\nyou & I <3' }, { s: 3723.004, e: 3724, t: 'In\n1984' }]);
});

test('WebVTT: header, ids, notes, entities, tags', () => {
  const vtt = 'WEBVTT\n\nSTYLE\n::cue{}\n\nintro\n00:01.000 --> 00:02.500 line:0\n<v Bob><c.x>A &lt;b&gt; &amp;</c> <00:01.500>c\n\nNOTE hidden\nmore\n\n00:03.000 --> 00:04.000\nEnd';
  assert.deepStrictEqual(parseSubs(vtt), [{ s: 1, e: 2.5, t: 'A <b> & c' }, { s: 3, e: 4, t: 'End' }]);
});

test('ASS: commas, overrides, line breaks, drawings, duplicate layers', () => {
  const d = (a, b, t, l = 0) => `Dialogue: ${l},0:00:${a},0:00:${b},Default,,0,0,0,,${t}\n`;
  const ass = '[Script Info]\nTitle: x\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n'
    + d('01.50', '02.00', '{\\i1}Well, yes\\Nno') + d('01.50', '02.00', '{\\b1}Well, yes\\Nno', 1) + d('03.00', '04.00', '{\\p1}m 0 0 l 1 1{\\p0}');
  assert.deepStrictEqual(parseSubs(ass), [{ s: 1.5, e: 2, t: 'Well, yes\nno' }]);
});

test('encodings', () => {
  const srt = '1\n00:00:01,000 --> 00:00:02,000\ncafé\n';
  for (const b of [Buffer.from(srt), Buffer.from('\ufeff' + srt), Buffer.from(srt, 'latin1'), Buffer.from('\ufeff' + srt, 'utf16le'),
    Buffer.from(srt, 'utf16le'), Buffer.from('\ufeff' + srt, 'utf16le').swap16()]) assert.strictEqual(parseSubs(b)[0].t, 'café');
});

test('junk and oversized input', () => {
  assert.deepStrictEqual(parseSubs('<html>not found</html>'), []);
  assert.deepStrictEqual(parseSubs('1\n00:00:02,000 --> 00:00:01,000\nbackwards\n'), []);
  assert.throws(() => parseSubs(Buffer.alloc(MAX_BYTES + 1)), /too large/);
  assert.strictEqual(parseSubs('00:00:01,000 --> 00:00:02,000\nx\n\n'.repeat(3) + Array.from({ length: 25000 }, (_, i) => `00:00:01,000 --> 00:00:02,000\nline ${i}\n\n`).join('')).length, 20000);
});
