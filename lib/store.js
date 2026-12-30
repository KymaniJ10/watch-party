'use strict';
// Tiny JSON store. Holds Xtream credentials and hashed login/TV tokens, so the file is 0600.
const fs = require('fs');
const path = require('path');

class Store {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'state.json');
    this.timer = null;
    this.data = {
      xtream: null, xtreamUserAgent: '', sessions: {}, tvs: {},
      history: [], queue: [], favourites: [], recents: [],
      guestLinks: {}, netMonths: {},
      settings: { autoNext: true, viewerControl: false, chat: true, dataSaver: true, hostName: 'Host' },
    };
    if (fs.existsSync(this.file)) {
      let old;
      // JSON.parse quotes the text it choked on, and this file holds passwords.
      try { old = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {
        throw new Error('state.json in the data folder is damaged. Restore it, or delete it to start fresh.');
      }
      Object.assign(this.data, old, { settings: { ...this.data.settings, ...old.settings } });
    }
  }
  save() {
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  /** For changes that arrive in bursts, such as a volume slider. */
  saveSoon() {
    if (!this.timer) this.timer = setTimeout(() => {
      try { this.save(); } catch (e) { console.error('Could not save settings:', e.code || 'unknown error'); }
    }, 1000).unref();
  }
  flush() { if (this.timer) this.save(); }
}
module.exports = { Store };
