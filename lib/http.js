'use strict';
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const USER_AGENT = 'watchparty/1.0';
const MAX = 64 * 1024 * 1024;

/** GET JSON from an upstream. Errors never include the URL, because ours contain secrets. */
async function getJson(url, label, timeout = 30000, userAgent = USER_AGENT) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { 'user-agent': userAgent } });
  } catch (e) {
    const why = e.name === 'TimeoutError' ? 'timed out' : (e.cause && e.cause.code) || 'could not connect';
    throw new HttpError(502, `${label}: ${why}`);
  }
  if (!res.ok) throw new HttpError(502, `${label}: HTTP ${res.status}`);
  if (Number(res.headers.get('content-length')) > MAX) throw new HttpError(502, `${label}: response too large`);
  const chunks = [];
  let size = 0;
  try {
    for await (const c of res.body) {
      size += c.length;
      if (size > MAX) break; // also cancels the download
      chunks.push(c);
    }
  } catch { throw new HttpError(502, `${label}: the download was cut off`); }
  if (size > MAX) throw new HttpError(502, `${label}: response too large`);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new HttpError(502, `${label}: reply was not JSON`);
  }
}

class Cache {
  constructor(ttl, max = 300) { this.ttl = ttl; this.max = max; this.map = new Map(); }
  async get(key, load) {
    const hit = this.map.get(key);
    if (hit && Date.now() - hit.at < this.ttl) return hit.value;
    const value = await load();
    this.map.delete(key);
    if (this.map.size >= this.max) this.map.delete(this.map.keys().next().value);
    this.map.set(key, { at: Date.now(), value });
    return value;
  }
  clear() { this.map.clear(); }
}

// ---- fetching a link that an addon handed us (it could point anywhere) ----
const blocked = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]]) {
  blocked.addSubnet(ip, bits, 'ipv4');
}
for (const [ip, bits] of [['::', 127], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  blocked.addSubnet(ip, bits, 'ipv6');
}
const isPrivate = (ip) => blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');

/** Resolves like dns.lookup, but fails on private addresses. The socket uses this exact answer, so DNS can't change in between. */
function publicLookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, list) => {
    if (err) return cb(err);
    if (!list.length || list.some((a) => isPrivate(a.address))) return cb(Object.assign(new Error('blocked'), { code: 'EBLOCKED' }));
    if (opts.all) cb(null, list); else cb(null, list[0].address, list[0].family);
  });
}

/** Download a small file. Only `trustedHosts` (host, or host:port) may be on a private network; checked again on every redirect. */
async function getFile(link, label, { trustedHosts = [], max = 5 * 1024 * 1024, timeout = 20000, userAgentFor = () => USER_AGENT } = {}) {
  const signal = AbortSignal.timeout(timeout);
  const refuse = () => { throw new HttpError(502, `${label}: link not allowed`); };
  let url;
  try { url = new URL(link); } catch { refuse(); }
  for (let hop = 0; hop < 6; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') refuse();
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const trusted = trustedHosts.includes(url.host);
    if (!trusted && net.isIP(host) && isPrivate(host)) refuse();
    const r = await new Promise((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).get(url, {
        signal, agent: false, headers: { 'user-agent': userAgentFor(url), 'accept-encoding': 'identity' },
        ...(trusted ? {} : { lookup: publicLookup }),
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.destroy();
          return resolve({ location: res.headers.location });
        }
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(new HttpError(502, `${label}: HTTP ${res.statusCode}`));
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > max) { reject(new HttpError(502, `${label}: file too large`)); res.destroy(); } else chunks.push(c);
        });
        res.on('error', reject);
        res.on('end', () => resolve({ body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
    }).catch((e) => {
      if (e instanceof HttpError) throw e;
      if (e.code === 'EBLOCKED') refuse();
      throw new HttpError(502, `${label}: ${signal.aborted ? 'timed out' : 'could not download'}`);
    });
    if (r.body) {
      if (r.body[0] !== 0x1f || r.body[1] !== 0x8b) return r.body;
      try { return zlib.gunzipSync(r.body, { maxOutputLength: max }); } catch { throw new HttpError(502, `${label}: could not unpack`); }
    }
    try { url = new URL(r.location, url); } catch { refuse(); }
  }
  throw new HttpError(502, `${label}: too many redirects`);
}
module.exports = { HttpError, getJson, getFile, Cache, USER_AGENT };
