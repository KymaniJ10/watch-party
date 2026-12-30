'use strict';
const os = require('os');
const path = require('path');

const env = process.env;
const list = (v) => (v || '').split(/[\s,]+/).filter(Boolean);

module.exports = {
  port: Number(env.PORT || 8787),
  host: env.HOST || '0.0.0.0',
  adminPassword: env.ADMIN_PASSWORD || '',
  trustProxy: env.TRUST_PROXY === '1',
  dataDir: path.resolve(env.DATA_DIR || path.join(__dirname, '..', 'data')),
  hlsDir: path.resolve(env.HLS_DIR || path.join(os.tmpdir(), 'watchparty-hls')),

  xtreamUrl: (env.XTREAM_URL || '').replace(/\/+$/, ''),
  xtreamUserAgent: (env.XTREAM_USER_AGENT || '').trim() || 'VLC/3.0.21 LibVLC/3.0.21',
  catalogAddons: list(env.CATALOG_ADDONS),
  streamAddons: list(env.STREAM_ADDONS),

  encoder: env.VIDEO_ENCODER || 'libx264', // libx264 | h264_nvenc | h264_vaapi | h264_qsv
  vaapiDevice: env.VAAPI_DEVICE || '/dev/dri/renderD128',
  maxHeight: Number(env.MAX_HEIGHT || 1080),
  videoBitrate: env.VIDEO_BITRATE || '8M',
  forceTranscode: env.FORCE_TRANSCODE === '1',
  subLangs: list(env.SUB_LANGS || 'eng').map((l) => l.toLowerCase()),
  audioLang: (env.AUDIO_LANG || 'eng').toLowerCase(),
};
