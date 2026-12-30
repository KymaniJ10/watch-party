/* TV page. ES5 on purpose: smart-TV browsers are old. */
(function () {
  'use strict';

  var EPOCH = Date.UTC(2020, 0, 1);
  var TICK = 250;
  var RATE_START = 0.03;   // begin nudging playback speed past this error (s)
  var RATE_STOP = 0.010;   // stop nudging once this close
  var SEEK_AT = 0.7;       // jump instead of nudging past this error
  var SEEK_AT_JOIN = 0.2;  // same, until first locked on: nobody minds a jump in the first seconds
  var SEEK_AT_NO_RATE = 0.12; // same, for TVs that ignore playbackRate

  function $(id) { return document.getElementById(id); }
  var video = $('video');

  // ---------- small helpers ----------
  var perf = window.performance && performance.now ? performance : null;
  var perfBase = perf ? Date.now() - perf.now() : 0;
  /** Local clock that never jumps when the TV corrects its own time. */
  function local() { return perf ? perfBase + perf.now() : Date.now(); }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function median(list) {
    var s = list.slice().sort(function (a, b) { return a - b; });
    return s[Math.floor(s.length / 2)];
  }
  function show(id, on) {
    var c = $(id).className;
    if (/\bhidden\b/.test(c) === !on) return;
    $(id).className = on ? c.replace(/ ?\bhidden\b/g, '') : c + ' hidden';
  }
  function text(id, s) { if ($(id).textContent !== s) $(id).textContent = s; }

  function request(method, url, done, payload) {
    var x = new XMLHttpRequest();
    var finished = false;
    function finish(body) { if (!finished) { finished = true; done(body, x.status); } }
    x.open(method, url, true);
    x.timeout = 10000;
    if (method !== 'GET') x.setRequestHeader('Content-Type', 'application/json');
    x.onload = function () { finish(x.status >= 200 && x.status < 300 ? x.responseText : null); };
    x.onerror = x.ontimeout = x.onabort = function () { finish(null); };
    x.send(method === 'GET' ? null : JSON.stringify(payload || {}));
  }

  // ---------- shared state ----------
  var state = null;      // last server state
  var trim = 0;          // seconds this TV plays ahead
  var link = 'connecting'; // connecting | pairing | open | lost
  var code = null;
  var unlocked = false;

  // ---------- connection: try the socket first, pair only if it is refused ----------
  var ws = null;
  var retry = 0;
  var introduced = false;  // told the server whether this screen can set its own volume

  var identifyTimer = null;
  function identify(name) {
    text('identify', name || 'This one');
    show('identify', true);
    clearTimeout(identifyTimer);
    identifyTimer = setTimeout(function () { show('identify', false); }, 5000);
  }

  // A guest whose link has gone must not land on the TV pairing screen, even after a reload.
  var ended = false;
  function wasGuest(set) {
    try {
      if (set === true) localStorage.setItem('wp_guest', '1');
      else if (set === false) localStorage.removeItem('wp_guest');
      else return localStorage.getItem('wp_guest') === '1';
    } catch (e) { /* storage blocked */ }
    return isGuest();
  }
  function endGuest() {
    ended = true;
    link = 'ended';
    state = null;
    teardown();
    closeChat();
    chatLoad([], false);
    render();
  }
  /** The socket was refused. For a guest: has the link gone, or is it just the network? */
  function recheckGuest() {
    request('GET', '/api/subs?from=0', function (body, status) {
      if (status === 401 || status === 403) endGuest(); else { later(connect); render(); }
    });
  }

  function connect() {
    var opened = false;
    var said_bye = false;
    var sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws = sock;
    var lastHeard = local();
    var watchdog = null;

    function closed() {
      if (ws !== sock) return;
      ws = null;
      clearInterval(watchdog);
      if (link === 'open') link = 'lost';
      if (said_bye) { state = null; teardown(); }
      if (ended) return;
      if (opened && !said_bye) later(connect);
      else if (wasGuest()) recheckGuest();
      else hello();
      render();
    }
    sock.onopen = function () {
      opened = true;
      link = 'open';
      code = null;
      retry = 0;
      told = null;
      introduced = false;
      qualityTold = null;
      burst(8);
      // A TV waking from standby can hold a dead socket forever; the server speaks every 5 s.
      watchdog = setInterval(function () {
        if (local() - lastHeard > 16000) { sock.close(); closed(); }
      }, 4000);
      render();
    };
    sock.onmessage = function (ev) {
      var m;
      lastHeard = local();
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'pong') pong(m);
      else if (m.t === 'state') onState(m);
      else if (m.t === 'cues') fetchCues();
      else if (m.t === 'volume') serverVolume(m);
      else if (m.t === 'identify') identify(m.name);
      else if (m.t === 'chat') chatAdd(m.m);
      else if (m.t === 'chats') chatLoad(m.list || [], !!m.on);
      else if (m.t === 'chatGone') chatGone(m.ids || []);
      else if (m.t === 'chatNo') chatNo(m.why);
      else if (m.t === 'react') floatUp(m.e, m.name);
      else if (m.t === 'bye') {
        said_bye = true;
        if (m.reason === 'ended') endGuest();
        sock.close();
        closed();
      }
    };
    sock.onclose = sock.onerror = closed;
  }

  function later(fn) {
    retry++;
    setTimeout(fn, Math.min(10000, 500 * Math.pow(1.7, retry)));
  }

  function hello() {
    request('POST', '/api/tv/hello', function (body) {
      var r = null;
      try { r = body && JSON.parse(body); } catch (e) { /* treated as unreachable */ }
      if (!r) { later(connect); render(); return; }
      if (r.approved) {
        code = null;
        if (link === 'pairing') { link = 'connecting'; retry = 0; connect(); } else later(connect);
      } else {
        link = 'pairing';
        code = r.code;
        teardown();
        setTimeout(hello, 3000);
      }
      render();
    });
  }

  function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }

  // ---------- clock: trust the sample with the quickest round trip ----------
  var samples = [];
  var offset = null; // server ms - local ms

  function ping() { send({ t: 'ping', c: local() }); }
  function burst(n) { for (var i = 0; i < n; i++) setTimeout(ping, i * 150); }
  function pong(m) {
    var now = local();
    var s = { at: now, rtt: now - m.c, off: m.s - (m.c + now) / 2 };
    samples = samples.filter(function (o) {
      // Drop old samples, and any that can't both be true (a clock was changed).
      return now - o.at < 120000 && Math.abs(o.off - s.off) <= (o.rtt + s.rtt) / 2 + 100;
    });
    samples.push(s);
    var best = samples[0];
    for (var i = 1; i < samples.length; i++) if (samples[i].rtt <= best.rtt) best = samples[i];
    offset = best.off;
  }
  setInterval(ping, 5000);
  function serverNow() { return local() + (offset || 0); }

  // ---------- player ----------
  var hls = null;
  var sid = null;        // session currently loaded
  var generation = 0;
  var guess = null;      // hls time minus media time, from the playlist
  var exact = [];        // same, measured from real video timestamps
  var mediaErrorAt = -1e9;
  var recreateTimer = null;
  var details = null;

  function hlsTimeOf(frag) { return (frag.programDateTime - EPOCH) / 1000; }

  function shift() {
    if (hls) return exact.length ? median(exact) : guess;
    if (sid && video.getStartDate) {
      var d = video.getStartDate();
      if (d && !isNaN(d.getTime())) return (d.getTime() - EPOCH) / 1000;
    }
    return null;
  }

  function onState(m) {
    state = m.state;
    trim = (m.trimMs || 0) / 1000;
    if (offset === null) offset = m.s - local();
    you = m.you || {};
    party = m.party || {};
    if (you.role) wasGuest(isGuest());
    serverVolume(you);
    if (!introduced) { introduced = true; tellVolume(); }
    if (pendingUi !== null && local() > pendingUntil - 3300) pendingUi = null; // it has had time to act on it
    if (picked && (picked.kind === 'subs' ? state.subId : state.audioIndex) === picked.id) picked = null;
    if (offsetPick !== null && offsetPick === state.subOffsetMs) offsetPick = null;
    if (!state.running) held = false;
    syncCues();
    if (state.sid !== sid) {
      teardown();
      if (state.sid && unlocked) load();
    }
    quality();
    tick();
    render();
  }

  function teardown() {
    generation++;
    clearTimeout(recreateTimer);
    clearTimeout(startTimer);
    startTimer = null;
    if (hls) { hls.destroy(); hls = null; }
    if (sid) {
      pauseVideo();
      loadedAt = local();
      while (video.firstChild) video.removeChild(video.firstChild);
      video.removeAttribute('src');
      video.load();
    }
    sid = null;
    guess = null;
    details = null;
    exact = [];
    resetSync();
  }

  function load() {
    sid = state.sid;
    onLow = wantLow() && state.low === 'ready';
    loadedAt = local();
    held = false;
    var gen = ++generation;
    var url = '/hls/' + encodeURIComponent(sid) + (onLow ? '/low' : '') + '/index.m3u8';
    if (!(window.Hls && Hls.isSupported())) {
      video.src = url;
      play(); // iPhones fetch nothing until asked to play; tick() then puts it in the right place
      return;
    }
    // Look at the playlist first so the very first segment fetched is the right one.
    request('GET', url, function (body) {
      if (gen !== generation) return;
      var pdt = body && /#EXT-X-PROGRAM-DATE-TIME:(\S+)/.exec(body);
      if (!pdt) { recreate(1500); return; }
      attach(url, Math.max(0, target() - (Date.parse(pdt[1]) - EPOCH) / 1000));
    });
  }

  function attach(url, startPosition) {
    var h = hls = new Hls({
      startPosition: startPosition,
      maxBufferLength: 30,
      backBufferLength: 30,
      lowLatencyMode: false,
      liveDurationInfinity: true,
      enableCEA708Captions: false,
      enableWebVTT: false
    });
    function onDetails(name, data) {
      details = data.details;
      var f = details && details.fragments[0];
      if (f && f.programDateTime) guess = hlsTimeOf(f) - f.start;
    }
    h.on(Hls.Events.LEVEL_LOADED, onDetails);
    h.on(Hls.Events.LEVEL_UPDATED, onDetails);
    h.on(Hls.Events.FRAG_PARSED, function (name, data) {
      // Segments are cut on video keyframes, so the first video timestamp is the
      // playlist time exactly. frag.start is not: it can include early audio.
      var f = data.frag;
      var es = f.elementaryStreams;
      var v = es && (es.video || es.audiovideo);
      if (!v || !f.programDateTime) return;
      exact.push(hlsTimeOf(f) - v.startPTS);
      if (exact.length > 9) exact.shift();
    });
    h.on(Hls.Events.ERROR, function (name, data) {
      if (!data.fatal || hls !== h) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && details) {
        setTimeout(function () { if (hls === h) h.startLoad(); }, 1500);
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && local() - mediaErrorAt > 15000) {
        mediaErrorAt = local();
        h.recoverMediaError();
        resetSync();
      } else {
        recreate(2000);
      }
    });
    h.loadSource(url);
    h.attachMedia(video);
  }

  function recreate(delay) {
    if (onLow && ++lowFails > 2) { lowBad = sid; flash('Data saver isn’t working right now. Showing full quality.'); }
    clearTimeout(recreateTimer);
    recreateTimer = setTimeout(function () {
      teardown();
      if (state && state.sid && unlocked) load();
    }, delay);
  }

  // ---------- full quality or data saver ----------
  // Full plays until the small version is ready, and again whenever it stops being.
  var onLow = false;       // the stream loaded now is the small one
  var lowFails = 0;
  var lowBad = null;       // session whose small version would not play here
  var qualityTold = null;
  var qualityWas = '';
  var notReadyAt = null;

  function lowAllowed() { return party.dataSaver !== undefined && party.dataSaver !== false; }
  function wantLow() { return prefs.low && lowAllowed() && lowBad !== state.sid; }
  function quality() {
    var asking = prefs.low && lowAllowed();
    if (unlocked && qualityTold !== asking && (asking || qualityTold)) { qualityTold = asking; send({ t: 'quality', low: asking }); }

    var now = !prefs.low ? '' : !lowAllowed() ? 'no' : state.low === 'slow' ? 'slow' : 'ok';
    if (now !== qualityWas && unlocked) {
      if (now === 'slow') flash('The server can’t keep up with data saver. Showing full quality.');
      else if (now === 'no' && qualityWas) flash('Data saver is turned off. Showing full quality.');
      qualityWas = now;
    }
    if (!sid || state.sid !== sid) return;
    var should = wantLow() && state.low === 'ready';
    if (should === onLow) { notReadyAt = null; return; }
    // It may be restarting for a moment, so don't flip back and forth.
    if (onLow && wantLow() && state.low !== 'slow') {
      if (notReadyAt === null) notReadyAt = local();
      if (local() - notReadyAt < 2500) return;
    }
    notReadyAt = null;
    teardown();
    load();
  }
  function setLow(on) {
    prefs.low = on;
    lowBad = null;
    lowFails = 0;
    savePrefs();
    if (state) quality();
    render();
  }

  video.addEventListener('error', function () { if (sid && !hls && video.error) recreate(2000); });

  // ---------- sync ----------
  var drift = 0;          // seconds; positive = ahead of where we should be
  var recent = [];
  var startTimer = null;
  var playPending = false;
  var seekCost = 0.15;    // how far playback falls behind while this TV seeks
  var seekedAt = -1e9;    // when we last jumped
  var judgeSeek = false;
  var misses = 0;         // jumps in a row that did not land
  var rateBroken = false;
  var locked = false;     // been in sync since this stream loaded
  var nudge = null;       // { at, drift } while playbackRate is being used

  function resetSync() {
    locked = false;
    recent = [];
    nudge = null;
    judgeSeek = false;
    misses = 0;
    seekedAt = -1e9;
    setRate(1);
  }
  function setRate(r) { if (video.playbackRate !== r) { try { video.playbackRate = r; } catch (e) { rateBroken = true; } } }

  function target() {
    var ahead = state.running ? Math.max(0, serverNow() - state.anchorAt) / 1000 : 0;
    return Math.max(0, state.anchorPos + ahead + trim);
  }

  function jump(mediaTime) {
    recent = [];
    nudge = null;
    setRate(1);
    seekedAt = local();
    video.currentTime = Math.max(0, mediaTime);
  }

  function play() {
    if (playPending || !video.paused) return;
    var p;
    ourPlayAt = local();
    try { p = video.play(); } catch (e) { return; }
    if (!p || !p.then) return;
    playPending = true;
    p.then(function () { playPending = false; }, function (e) {
      playPending = false;
      // Not while hidden: phones refuse then, and it sorts itself out when the page is back.
      // The stream stays loaded, so the next press can start it directly.
      if (e && e.name === 'NotAllowedError' && document.visibilityState === 'visible') { unlocked = false; render(); }
    });
  }

  function pauseVideo() { ourPauseAt = local(); video.pause(); }

  function tick() {
    if (held || local() < quietUntil || !unlocked || !state || !sid || state.sid !== sid || offset === null) return;
    var off = shift();
    if (off === null || video.readyState < 1) return;
    var now = serverNow();
    var want = target() - off;

    // Held, or in the lead-in before a start: park on the exact frame.
    if (!state.running || now < state.anchorAt) {
      if (!video.paused && !playPending) pauseVideo();
      setRate(1);
      nudge = null;
      judgeSeek = false;
      drift = video.currentTime - want;
      if (!video.seeking && Math.abs(drift) > 0.04 && local() - seekedAt > 1000) jump(want);
      clearTimeout(startTimer);
      startTimer = null;
      if (state.running) startTimer = setTimeout(function () { if (!held && unlocked) play(); }, Math.max(0, state.anchorAt - now));
      return;
    }

    play();
    if (video.seeking || video.readyState < 3 || video.paused) {
      // Still loading. Only jump again if we've been left well behind.
      recent = [];
      nudge = null;
      drift = video.currentTime - want;
      if (Math.abs(drift) > 3 && local() - seekedAt > 4000 * (1 + Math.min(misses, 4))) {
        misses++;
        judgeSeek = false;
        jump(want + seekCost);
      }
      return;
    }

    recent.push(video.currentTime - want);
    if (recent.length > 4) recent.shift();
    drift = median(recent);
    if (recent.length < 4) return;

    if (judgeSeek) {
      // Learn how late (or early) that jump landed, so the next one is closer.
      judgeSeek = false;
      seekCost = clamp(seekCost - drift * 0.7, 0, 3);
    }

    var size = Math.abs(drift);
    if (size < 0.1 || misses > 2) locked = true;
    if (size < 0.1) lowFails = 0;
    if (size > (rateBroken ? SEEK_AT_NO_RATE : locked ? SEEK_AT : SEEK_AT_JOIN)) {
      if (local() - seekedAt > (rateBroken ? 8000 : 3000) * (1 + Math.min(misses, 4))) {
        misses++;
        judgeSeek = true;
        jump(want + seekCost);
      }
      return;
    }
    misses = 0;
    if (rateBroken) return;

    if (size < RATE_STOP || (nudge && nudge.drift * drift < 0)) {
      nudge = null;
      setRate(1);
    } else if (nudge || size > RATE_START) {
      if (!nudge) nudge = { at: local(), drift: drift };
      setRate(Math.round((1 - clamp(drift * 0.6, -0.06, 0.06)) * 1000) / 1000);
      if (local() - nudge.at > 8000) {
        // Eight seconds of nudging should close most of any gap this size.
        if (size > Math.abs(nudge.drift) * 0.7 && size > 0.06) { rateBroken = true; setRate(1); }
        nudge = { at: local(), drift: drift };
      }
    }
  }
  setInterval(tick, TICK);

  setInterval(function () {
    if (!state || !unlocked) return;
    quality();
    send({
      t: 'report',
      driftMs: held ? 0 : Math.round(drift * 1000),
      playing: !!sid && !video.paused && !video.seeking && video.readyState >= 3,
      ready: !!sid && video.readyState >= 3
    });
  }, 2000);

  // ---------- pauses, plays and seeks that we did not ask for ----------
  // They come from the phone itself: native full screen, picture in picture, headphones, a call.
  var held = false;        // paused on this screen only, by its viewer
  var nativeFs = false;    // iPhone's own full-screen player
  var pip = false;
  var ourPauseAt = -1e9;
  var ourPlayAt = -1e9;
  var quietUntil = 0;      // leave the element alone while we work out what the viewer meant
  var loadedAt = -1e9;
  var wasNative = false;

  function native() { return nativeFs || pip; }

  function hold(on) {
    held = on;
    if (on) { pauseVideo(); wake(); } else { resetSync(); quietUntil = 0; tick(); }
    render();
  }

  video.addEventListener('pause', function () {
    if (!unlocked || !sid || !state || !state.running || held || video.ended) return;
    if (local() - ourPauseAt < 1000 || local() - loadedAt < 2500 || local() - mediaErrorAt < 3000) return;
    if (!native() && !touch) return; // tick() just starts it again
    var wasIn = native();
    quietUntil = local() + 500;
    // Leaving full screen on an iPhone also pauses, so wait to see which it was.
    setTimeout(function () {
      if (!video.paused || !state || !state.running || held) return;
      if (document.visibilityState === 'hidden' && !pip) return; // app switched away; carry on when it is back
      if (wasIn && !native()) return;
      if (wasIn && can()) { quietUntil = local() + 3000; control('pause'); } else hold(true);
    }, 400);
  });

  video.addEventListener('play', function () {
    if (local() - ourPlayAt < 1000 || !unlocked || !sid || !state) return;
    if (held) { hold(false); return; }
    if (native() && state.status === 'paused' && can()) control('resume');
  });

  var nativeSeekTimer = null;
  video.addEventListener('seeking', function () {
    if (!native() || !can() || held || !state || local() - seekedAt < 1200 || local() - loadedAt < 2500) return;
    quietUntil = local() + 1500;
    clearTimeout(nativeSeekTimer);
    nativeSeekTimer = setTimeout(function () {
      var off = shift();
      if (off === null || !native() || !state) return;
      var at = video.currentTime + off;
      if (Math.abs(at - target()) > 3) { seekTo(state.base + at); quietUntil = local() + 1500; } else quietUntil = 0;
    }, 500);
  });

  // ---------- who may do what ----------
  var you = {};
  var party = {};
  function isGuest() { return you.role === 'guest'; }
  function can() { return !!you.canControl && !isGuest(); }

  function control(action, value) {
    var body = { action: action };
    if (value !== undefined) body.value = value;
    request('POST', '/api/control', function (r, status) {
      if (r !== null) return;
      flash(status === 401 || status === 403 ? 'Only the host can do that' : 'That didn’t work. Try again.');
    }, body);
  }

  function togglePlay() {
    if (held) { ourPlayAt = local(); hold(false); return; }
    if (!state || !state.sid) return;
    if (!can()) { hold(true); return; }
    control(state.status === 'paused' || state.status === 'ended' ? 'resume' : 'pause');
  }

  // ---------- where we are, in the film's own time ----------
  var pendingUi = null;    // a seek we have asked for but not yet seen happen
  var pendingUntil = 0;
  var seekTimer = null;

  function uiNow() {
    if (pendingUi !== null && local() < pendingUntil) return pendingUi;
    pendingUi = null;
    return state ? state.base + Math.max(0, target() - trim) : 0;
  }
  function range() {
    return state.live || !state.duration ? [state.windowStart, Math.max(state.edge, uiNow())] : [0, state.duration];
  }
  function seekTo(ui) {
    var r = range();
    pendingUi = clamp(ui, r[0], r[1]);
    pendingUntil = local() + 4000;
    var goal = Math.round(pendingUi * 10) / 10;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(function () { control('seek', goal); }, 350);
    paint();
  }
  var skipped = 0;
  var skipTimer = null;
  function skip(d) {
    if (!can() || !state || !state.sid) return;
    if (skipped * d < 0) skipped = 0;
    skipped += d;
    seekTo(uiNow() + d);
    var box = d < 0 ? 'skipL' : 'skipR';
    $('skipL').className = 'skip skip-l';
    $('skipR').className = 'skip skip-r';
    text(box, (skipped > 0 ? '+' : '−') + Math.abs(skipped) + ' s');
    $(box).className += ' on';
    clearTimeout(skipTimer);
    skipTimer = setTimeout(function () { $(box).className = $(box).className.replace(' on', ''); skipped = 0; }, 700);
  }
  function stamp(s) {
    s = Math.max(0, Math.floor(s));
    var h = Math.floor(s / 3600);
    var m = Math.floor(s / 60) % 60;
    return (h ? h + ':' + ('0' + m).slice(-2) : m) + ':' + ('0' + s % 60).slice(-2);
  }

  // ---------- this screen's own settings ----------
  var prefs = { subs: true, size: 'm', volume: 100, muted: false, fill: false, low: false, reactions: true, chatter: 'auto' };
  try {
    var saved = JSON.parse(localStorage.getItem('wp_screen') || '{}');
    for (var key in prefs) if (typeof saved[key] === typeof prefs[key]) prefs[key] = saved[key];
  } catch (e) { /* storage blocked */ }
  function savePrefs() { try { localStorage.setItem('wp_screen', JSON.stringify(prefs)); } catch (e) { /* storage blocked */ } }

  // ---------- volume ----------
  // iPhone and iPad ignore video.volume: only the side buttons change it there. Mute does work.
  var canVolume = true;
  try { video.volume = 0.5; canVolume = Math.abs(video.volume - 0.5) < 0.01; video.volume = 1; } catch (e) { canVolume = false; }
  if (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) canVolume = false;
  var volumeTimer = null;
  var told = null;         // the last volume the server gave us

  function applyVolume() {
    if (canVolume) video.volume = clamp(prefs.volume / 100, 0, 1);
    if (video.muted !== prefs.muted) video.muted = prefs.muted;
  }
  function tellVolume() {
    clearTimeout(volumeTimer);
    volumeTimer = setTimeout(function () {
      send({ t: 'volume', volume: prefs.volume, muted: prefs.muted, canVolume: canVolume });
    }, 150);
  }
  function setVolume(v, muted, fromServer) {
    prefs.volume = Math.round(clamp(v, 0, 100));
    prefs.muted = !!muted;
    applyVolume();
    savePrefs();
    if (!fromServer) tellVolume();
    paint();
  }
  function serverVolume(m) {
    if (typeof m.volume !== 'number') return;
    var k = m.volume + '|' + !!m.muted;
    if (k === told) return; // repeats arrive every few seconds and must not undo a change made here
    told = k;
    setVolume(m.volume, m.muted, true);
  }
  function toggleMute() {
    if (!prefs.muted && canVolume && prefs.volume === 0) setVolume(50, false);
    else setVolume(prefs.volume, !prefs.muted);
    if (!canVolume && !prefs.muted) flash('Use the side buttons to change the volume');
  }
  video.addEventListener('volumechange', function () {
    // The mute button inside the native full-screen player.
    if (native() && video.muted !== prefs.muted) setVolume(prefs.volume, video.muted);
  });
  applyVolume();

  // ---------- subtitles ----------
  var cues = [];
  var cueRev = null;
  var cueNext = 0;
  var cueDone = false;
  var cueBusy = false;
  var cueAgain = false;
  var cueKey = null;       // which subtitle track the cues belong to
  var shownSubs = '';
  var track = null;        // copy for the native player, which can't show our own text
  var trackDirty = false;

  function clearCues() { cues = []; cueRev = null; cueNext = 0; cueDone = false; trackDirty = true; }

  function syncCues() {
    var k = state && state.subId !== undefined && state.subId !== null ? state.subId + '|' + state.subRev : null;
    if (k === cueKey) return;
    cueKey = k;
    clearCues();
    if (k) fetchCues();
  }
  function fetchCues() {
    if (!cueKey) return;
    if (cueBusy) { cueAgain = true; return; }
    cueBusy = true;
    var wanted = cueKey;
    var from = cueNext;
    request('GET', '/api/subs?from=' + from + (cueRev === null ? '' : '&rev=' + encodeURIComponent(cueRev)), function (body) {
      var r = null;
      cueBusy = false;
      try { r = body && JSON.parse(body); } catch (e) { /* retried below */ }
      if (wanted !== cueKey) { cueAgain = false; fetchCues(); return; }
      if (!r) { setTimeout(fetchCues, 3000); return; }
      if (cueRev !== null && r.rev !== cueRev) { clearCues(); cueRev = r.rev; fetchCues(); return; }
      cueRev = r.rev;
      cueDone = !!r.done;
      var added = 0;
      for (var i = 0; i < r.cues.length; i++) {
        if (r.cues[i].i < cueNext) continue;
        cueNext = r.cues[i].i + 1;
        cues.push(r.cues[i]);
        added++;
      }
      if (added) {
        cues.sort(function (a, b) { return a.s - b.s || a.i - b.i; });
        trackDirty = true;
      }
      if (cueAgain) { cueAgain = false; fetchCues(); }
    });
  }
  // A safety net for a missed 'cues' message while a film's own subtitles are still arriving.
  setInterval(function () { if (cueKey && !cueDone && link === 'open') fetchCues(); }, 10000);

  function subOffset() { return ((state && state.subOffsetMs) || 0) / 1000; }

  function currentSubs() {
    var off = shift();
    if (!prefs.subs || !cues.length || !sid || off === null || !state || state.sid !== sid) return '';
    var t = state.base + video.currentTime + off - subOffset();
    var lo = 0;
    var hi = cues.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (cues[mid].s <= t) lo = mid + 1; else hi = mid; }
    var out = [];
    for (var i = lo - 1; i >= 0 && i > lo - 30; i--) if (cues[i].e > t) out.unshift(cues[i].t);
    return out.slice(-4).join('\u0000');
  }
  function drawSubs() {
    var s = currentSubs();
    if (s === shownSubs) return;
    shownSubs = s;
    var box = $('subs');
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!s) return;
    var parts = s.split('\u0000');
    for (var i = 0; i < parts.length; i++) {
      var d = document.createElement('div');
      d.textContent = parts[i];
      box.appendChild(d);
    }
  }
  setInterval(drawSubs, 80);

  /** The native iPhone player and picture in picture draw only the video, so give them a real text track. */
  function nativeSubs() {
    var Cue = window.VTTCue;
    var want = native() && prefs.subs && cues.length > 0;
    if (!track) {
      if (!want || !video.addTextTrack || !Cue) return;
      track = video.addTextTrack('subtitles', 'Subtitles', 'en');
      trackDirty = true;
    }
    if (!want) { if (track.mode !== 'disabled') track.mode = 'disabled'; return; }
    var off = shift();
    if (off === null) return;
    var base = -state.base - off + subOffset();
    if (track.mode !== 'showing') track.mode = 'showing';
    if (!trackDirty && Math.abs(base - track.wpBase) < 0.08) return;
    while (track.cues && track.cues.length) track.removeCue(track.cues[0]);
    for (var i = 0; i < cues.length; i++) {
      var s = cues[i].s + base;
      var e = cues[i].e + base;
      if (e <= 0 || e <= s) continue;
      var plain = cues[i].t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
      try { track.addCue(new Cue(Math.max(0, s), e, plain)); } catch (err) { /* skip a bad one */ }
    }
    track.wpBase = base;
    trackDirty = false;
  }

  // ---------- full screen, picture in picture, AirPlay ----------
  var root = document.documentElement;
  var fsRequest = root.requestFullscreen || root.webkitRequestFullscreen || root.mozRequestFullScreen || root.msRequestFullscreen;
  function fsElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement || document.msFullscreenElement;
  }
  function enterFs() {
    if (!fsRequest || fsElement()) return;
    try {
      var p = fsRequest.call(root);
      if (p && p.then) {
        p.then(function () {
          if (touch && window.screen && screen.orientation && screen.orientation.lock) {
            screen.orientation.lock('landscape').then(null, function () {});
          }
        }, function () {});
      }
    } catch (e) { /* optional */ }
  }
  function toggleFs() {
    if (fsRequest) {
      if (!fsElement()) { enterFs(); return; }
      var out = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.msExitFullscreen;
      if (out) out.call(document);
    } else if (video.webkitEnterFullscreen) { // iPhone: only its own player can go full screen
      try { video.webkitEnterFullscreen(); } catch (e) { flash('The video is still loading. Try again in a moment.'); }
    }
  }
  function setNative(fs, inPip) {
    nativeFs = fs;
    pip = inPip;
    if (native()) wasNative = true;
    else if (wasNative) {
      wasNative = false;
      quietUntil = 0;
      ourPlayAt = local();
      ourPauseAt = local() + 500; // iPhones pause on the way out, sometimes after this event
      setTimeout(tick, 50);
    }
    nativeSubs();
    render();
  }
  video.addEventListener('webkitbeginfullscreen', function () { setNative(true, pip); });
  video.addEventListener('webkitendfullscreen', function () { setNative(false, pip); });
  video.addEventListener('enterpictureinpicture', function () { setNative(nativeFs, true); });
  video.addEventListener('leavepictureinpicture', function () { setNative(nativeFs, false); });
  video.addEventListener('webkitpresentationmodechanged', function () {
    var m = video.webkitPresentationMode;
    setNative(m === 'fullscreen' && !fsElement(), m === 'picture-in-picture');
  });

  var pipStandard = !!(document.pictureInPictureEnabled && video.requestPictureInPicture);
  var pipApple = !pipStandard && !!(video.webkitSupportsPresentationMode && video.webkitSupportsPresentationMode('picture-in-picture'));
  function togglePip() {
    try {
      if (pipStandard) {
        var p = document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture();
        if (p && p.then) p.then(null, function () { flash('Picture in picture isn’t available right now'); });
      } else video.webkitSetPresentationMode(pip ? 'inline' : 'picture-in-picture');
    } catch (e) { flash('Picture in picture isn’t available right now'); }
  }

  var airplay = false;
  if (window.WebKitPlaybackTargetAvailabilityEvent) {
    video.addEventListener('webkitplaybacktargetavailabilitychanged', function (e) { airplay = e.availability === 'available'; paint(); });
  }

  // ---------- lock screen and headset buttons ----------
  var sessionTitle = null;
  function mediaSession() {
    var ms = navigator.mediaSession;
    if (!ms || !state) return;
    var on = unlocked && !!state.sid;
    var k = on ? state.title + '|' + state.poster : '';
    if (k !== sessionTitle) {
      sessionTitle = k;
      try {
        ms.metadata = on && window.MediaMetadata ? new MediaMetadata({
          title: state.title || 'Watch party',
          artist: 'Watch party',
          // Pictures only ever come through our own server.
          artwork: /^\/img\/[\w.-]+$/.test(state.poster || '') ? [{ src: state.poster }] : []
        }) : null;
      } catch (e) { /* optional */ }
    }
    try { ms.playbackState = !on ? 'none' : video.paused ? 'paused' : 'playing'; } catch (e) { /* optional */ }
  }
  (function () {
    var ms = navigator.mediaSession;
    if (!ms || !ms.setActionHandler) return;
    function on(name, fn) { try { ms.setActionHandler(name, fn); } catch (e) { /* not supported here */ } }
    on('play', function () {
      if (held) hold(false);
      else if (state && state.status === 'paused' && can()) control('resume');
    });
    on('pause', function () {
      if (!state || !state.running) return;
      if (can()) control('pause'); else hold(true);
    });
    on('seekbackward', function () { skip(-10); });
    on('seekforward', function () { skip(10); });
    on('nexttrack', function () { if (you.admin && hasNext()) control('next'); });
  }());

  // ---------- overlay ----------
  var touch = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches && 'ontouchstart' in window);
  var input = touch ? 'touch' : 'keys'; // touch | mouse | keys: the last thing the viewer used
  var uiOn = false;
  var hideTimer = null;
  var sheet = null;        // 'subs' | 'audio' | 'more'
  var dragging = false;    // id of the slider being dragged
  var watching = false;

  function wake(focusId) {
    if (!watching) return;
    var was = uiOn;
    uiOn = true;
    $('ui').className = 'ui';
    clearTimeout(hideTimer);
    hideTimer = setTimeout(maybeHide, input === 'keys' ? 5000 : 3000);
    paint();
    if (!was) layout();
    if (input === 'keys' && focusId && $(focusId).offsetParent !== null) $(focusId).focus();
  }
  function maybeHide() {
    if (sheet || dragging || held || (state && state.status === 'paused' && input !== 'keys')) {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(maybeHide, 1500);
    } else sleepUi();
  }
  function sleepUi() {
    clearTimeout(hideTimer);
    uiOn = false;
    $('ui').className = 'ui off';
    if (watching && document.activeElement && $('ui').contains(document.activeElement)) document.activeElement.blur();
    layout();
  }

  function hasNext() {
    return !!((party.queue && party.queue.length) || (party.autoNext && state && state.item && state.item.type !== 'movie' && state.item.kind === 'vod'));
  }

  function fillSlider(id, share) {
    var pc = (clamp(share, 0, 1) * 100).toFixed(2) + '%';
    var tr = $(id).firstElementChild;
    tr.children[0].style.width = pc;
    tr.children[1].style.left = pc;
  }
  function flag(cls, on) {
    var c = $('stage').className.split(' ').filter(function (x) { return x && x !== cls; });
    if (on) c.push(cls);
    c = c.join(' ');
    if ($('stage').className !== c) $('stage').className = c;
  }

  function syncWords() {
    if (held) return 'Paused on this screen';
    if (state.status === 'paused') return 'Paused';
    if (state.status !== 'playing') return 'Buffering…';
    if (link !== 'open') return 'Reconnecting…';
    if (video.paused || video.readyState < 3) return 'Catching up…';
    var ms = Math.abs(Math.round(drift * 1000));
    return ms < 80 ? 'In sync' : ms < 1000 ? 'Adjusting…' : 'Catching up…';
  }

  function paint() {
    if (!uiOn || !state) return;
    var live = state.live;
    var at = uiNow();
    var r = range();
    var late = r[1] - at;
    var paused = held || state.status === 'paused';
    text('title', state.title || '');
    text('status', (live ? (late > 30 ? stamp(late) + ' behind live · ' : 'Live · ') : '') + syncWords());
    flag('paused', paused);
    flag('muted', prefs.muted || (canVolume && prefs.volume === 0));
    flag('isfull', !!fsElement());
    $('toggle').setAttribute('aria-label', paused ? 'Play' : can() ? 'Pause' : 'Pause on this screen');
    $('mute').setAttribute('aria-label', prefs.muted ? 'Unmute' : 'Mute');
    show('back10', can());
    show('fwd10', can());
    show('volume', canVolume && input !== 'keys');
    fillSlider('volume', prefs.muted ? 0 : prefs.volume / 100);
    $('volume').setAttribute('aria-valuenow', prefs.volume);
    show('golive', live && can() && late > 30);
    show('nextBtn', !!you.admin && hasNext());
    show('cc', !!((state.subs && state.subs.length) || state.subId));
    $('cc').className = $('cc').className.replace(/ on\b/, '') + (state.subId && prefs.subs ? ' on' : '');
    show('audio', can() && state.audio.length > 1);
    show('react', chatOn && input === 'keys');
    show('chatBtn', chatOn && input !== 'keys');
    $('chatBtn').setAttribute('aria-expanded', chatOpen ? 'true' : 'false');
    show('full', !!fsRequest || !!video.webkitEnterFullscreen);
    show('pip', (pipStandard || pipApple) && input !== 'keys');
    show('air', airplay && !video.disableRemotePlayback);
    show('home', !!you.admin && input !== 'keys');

    $('seek').className = 'slider' + (can() ? '' : ' ro') + (dragging === 'seek' ? ' drag' : '');
    $('seek').tabIndex = can() ? 0 : -1;
    if (dragging !== 'seek') {
      show('bubble', false);
      fillSlider('seek', (at - r[0]) / Math.max(1, r[1] - r[0]));
      text('tPos', live ? '−' + stamp(late) : stamp(at));
    }
    text('tEnd', live ? 'Live' : state.duration ? stamp(state.duration) : '');
    $('seek').setAttribute('aria-valuetext', live ? stamp(late) + ' behind live' : stamp(at) + ' of ' + stamp(r[1]));
  }

  // ---------- sliders ----------
  function slider(id, onMove, onDrop) {
    var el = $(id);
    function share(x) {
      var b = el.getBoundingClientRect();
      return clamp((x - b.left) / Math.max(1, b.width), 0, 1);
    }
    function begin(x) {
      if (/ ro\b/.test(el.className)) return false;
      dragging = id;
      el.className += ' drag';
      onMove(share(x));
      return true;
    }
    function end(x) {
      if (dragging !== id) return;
      dragging = false;
      el.className = el.className.replace(' drag', '');
      if (x !== null) onDrop(share(x));
      wake();
    }
    el.addEventListener('touchstart', function (e) { if (begin(e.touches[0].clientX)) e.preventDefault(); }, false);
    el.addEventListener('touchmove', function (e) {
      if (dragging === id) { e.preventDefault(); onMove(share(e.touches[0].clientX)); }
    }, false);
    el.addEventListener('touchend', function (e) { end(e.changedTouches[0].clientX); });
    el.addEventListener('touchcancel', function () { end(null); });
    el.addEventListener('mousedown', function (e) {
      if (e.button || !begin(e.clientX)) return;
      e.preventDefault();
      function move(ev) { onMove(share(ev.clientX)); }
      function up(ev) {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        end(ev.clientX);
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }
  function seekShare(s) { var r = range(); return r[0] + s * (r[1] - r[0]); }
  slider('seek', function (s) {
    var r = range();
    var at = seekShare(s);
    var words = state.live ? '−' + stamp(r[1] - at) : stamp(at);
    fillSlider('seek', s);
    text('tPos', words);
    text('bubble', words);
    $('bubble').style.left = (s * 100) + '%';
    show('bubble', true);
  }, function (s) { seekTo(seekShare(s)); });
  slider('volume', function (s) { setVolume(s * 100, s === 0); }, function () {});

  // ---------- subtitle and audio sheets ----------
  function make(tag, cls, words) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (words !== undefined) n.textContent = words;
    return n;
  }
  function option(words, selected, fn) {
    var b = make('button', 'opt' + (selected ? ' sel' : ''), words);
    b.type = 'button';
    b.setAttribute('aria-pressed', selected ? 'true' : 'false');
    b.addEventListener('click', fn);
    return b;
  }
  function seg(items) {
    var d = make('div', 'seg');
    for (var i = 0; i < items.length; i++) d.appendChild(items[i]);
    return d;
  }
  var sheetKey = '';
  var picked = null;       // chosen here, waiting for the server to agree
  var offsetPick = null;

  function openSheet(name) {
    sheet = name;
    sheetKey = '';
    picked = offsetPick = null;
    text('sheetTitle', { subs: 'Subtitles', audio: 'Audio', more: 'This screen' }[name]);
    show('sheet', true);
    drawSheet();
    if (input === 'keys') {
      var first = $('sheetBody').querySelector('.sel') || $('sheetBody').querySelector('button') || $('sheetClose');
      first.focus();
    }
  }
  function closeSheet() {
    var was = sheet;
    sheet = null;
    show('sheet', false);
    if (was) wake(was === 'subs' ? 'cc' : was);
  }
  function drawMore(body) {
    function pair(title, a, b, on, set) {
      body.appendChild(make('h3', '', title));
      body.appendChild(seg([
        option(a, on, function () { set(true); drawSheet(); }),
        option(b, !on, function () { set(false); drawSheet(); })
      ]));
    }
    if (lowAllowed()) {
      pair('Quality', 'Full', 'Data saver', !prefs.low, function (full) { setLow(!full); });
      var why = !prefs.low ? 'Data saver uses a smaller picture, for mobile data and slow Wi-Fi.'
        : state.low === 'slow' ? 'The server can’t keep up with data saver for this one, so you’re seeing full quality.'
          : lowBad === state.sid && lowBad ? 'Data saver isn’t working right now, so you’re seeing full quality.'
            : onLow || !state.sid ? '' : 'Getting the smaller picture ready…';
      if (why) body.appendChild(make('p', 'hint', why));
    }
    if (touch) pair('Picture', 'Show all of it', 'Fill the screen', !prefs.fill, function (fit) { prefs.fill = !fit; savePrefs(); layout(); });
    if (chatOn) {
      pair('Show reactions', 'On', 'Off', prefs.reactions, function (on) { prefs.reactions = on; savePrefs(); if (!on) empty($('floats')); });
      pair('Show chat messages on the picture', 'On', 'Off', chatterOn(), function (on) { prefs.chatter = on ? 'on' : 'off'; savePrefs(); if (!on) empty($('chatter')); });
    }
    body.appendChild(make('h3', '', 'Not in step with the others?'));
    body.appendChild(option('Resync this screen', false, function () { closeSheet(); $('resync').click(); }));
    if (isGuest() && you.name) body.appendChild(make('p', 'hint', 'You’re watching as ' + you.name));
  }
  function empty(box) { while (box.firstChild) box.removeChild(box.firstChild); }

  function drawSheet() {
    if (!sheet || !state) return;
    var subId = picked && picked.kind === 'subs' ? picked.id : state.subId;
    var audioIndex = picked && picked.kind === 'audio' ? picked.id : state.audioIndex;
    var offset = offsetPick !== null ? offsetPick : state.subOffsetMs || 0;
    var k = JSON.stringify([sheet, state.subs, subId, offset, prefs.subs, prefs.size, state.audio, audioIndex, can(),
      prefs.low, state.low, lowAllowed(), onLow, lowBad, prefs.fill, prefs.reactions, chatterOn(), chatOn, you.name]);
    if (k === sheetKey) return;
    sheetKey = k;
    var body = $('sheetBody');
    var scroll = body.scrollTop;
    var all = body.querySelectorAll('button');
    var had = Array.prototype.indexOf.call(all, document.activeElement);
    while (body.firstChild) body.removeChild(body.firstChild);

    if (sheet === 'more') drawMore(body);
    else if (sheet === 'audio') {
      body.appendChild(make('h3', '', 'For everyone'));
      state.audio.forEach(function (a) {
        body.appendChild(option(a.label, a.index === audioIndex, function () {
          picked = { kind: 'audio', id: a.index };
          control('audio', a.index);
          drawSheet();
        }));
      });
    } else {
      body.appendChild(make('h3', '', 'On this screen'));
      body.appendChild(seg([
        option('Show', prefs.subs, function () { prefs.subs = true; savePrefs(); drawSheet(); }),
        option('Hide', !prefs.subs, function () { prefs.subs = false; savePrefs(); drawSheet(); })
      ]));
      body.appendChild(seg(['s', 'm', 'l'].map(function (z) {
        return option({ s: 'Small', m: 'Medium', l: 'Large' }[z], prefs.size === z, function () {
          prefs.size = z; savePrefs(); layout(); drawSheet();
        });
      })));
      if (can()) {
        if (subId) {
          body.appendChild(make('h3', '', 'Timing for everyone'));
          var shiftBy = function (d) {
            return function () {
              offsetPick = clamp((offsetPick !== null ? offsetPick : state.subOffsetMs || 0) + d, -60000, 60000);
              control('subOffset', offsetPick);
              drawSheet();
            };
          };
          var sec = (Math.abs(offset) / 1000).toFixed(2) + ' s';
          body.appendChild(seg([option('Earlier', false, shiftBy(-250)),
            make('span', 'val', offset ? sec + (offset > 0 ? ' later' : ' earlier') : 'No change'),
            option('Later', false, shiftBy(250))]));
        }
        body.appendChild(make('h3', '', 'Track for everyone'));
        var pick = function (id) {
          return function () { picked = { kind: 'subs', id: id }; if (id) { prefs.subs = true; savePrefs(); } control('subtitle', id); drawSheet(); };
        };
        body.appendChild(option('Off', !subId, pick(null)));
        (state.subs || []).forEach(function (s) { body.appendChild(option(s.label, s.id === subId, pick(s.id))); });
      } else if (!state.subId) {
        body.appendChild(make('p', '', 'No subtitles are on. Ask whoever is running the party to pick a track.'));
      }
    }
    body.scrollTop = scroll;
    if (had >= 0) {
      all = body.querySelectorAll('button');
      if (all.length) all[Math.min(had, all.length - 1)].focus();
    }
  }

  // ---------- reactions ----------
  var FACES = [['heart', '\u2764\uFE0F', 'Love'], ['laugh', '\uD83D\uDE02', 'Laugh'], ['wow', '\uD83D\uDE2E', 'Wow'], ['sad', '\uD83D\uDE22', 'Sad'],
    ['fire', '\uD83D\uDD25', 'Fire'], ['clap', '\uD83D\uDC4F', 'Clap'], ['thumb', '\uD83D\uDC4D', 'Thumbs up'], ['popcorn', '\uD83C\uDF7F', 'Popcorn']];
  var still = window.matchMedia ? matchMedia('(prefers-reduced-motion: reduce)') : null;
  var lane = 0;

  function floatUp(e, name) {
    if (!prefs.reactions || !unlocked || ended || document.visibilityState === 'hidden') return;
    var face = null;
    for (var i = 0; i < FACES.length; i++) if (FACES[i][0] === e) face = FACES[i][1];
    if (!face) return;
    var box = $('floats');
    var calm = !!(still && still.matches);
    // A few at a time: old TVs struggle to move many things over a video.
    while (box.children.length >= (calm ? 5 : input === 'keys' ? 8 : 14)) box.removeChild(box.firstChild);
    var d = make('div', calm ? 'float calm' : 'float');
    d.appendChild(make('span', 'face', face));
    if (name) d.appendChild(make('span', 'by', String(name)));
    lane = (lane + 3) % 7; // spread out, so quick ones don't cover each other
    if (!calm) d.style.right = (3 + lane * 9) + '%';
    box.appendChild(d);
    setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, calm ? 2500 : 3400);
  }

  function faceButtons(box) {
    FACES.forEach(function (f) {
      var b = make('button', 'face-btn', f[1]);
      b.type = 'button';
      b.setAttribute('aria-label', f[2]);
      b.addEventListener('mousedown', function (e) { e.preventDefault(); }); // keep the keyboard as it is
      b.addEventListener('click', function () {
        if (link !== 'open') note('Not connected. Try again in a moment.');
        else send({ t: 'react', e: f[0] });
        if (reacting) keepReacting();
      });
      box.appendChild(b);
    });
  }
  faceButtons($('chatReacts'));
  faceButtons($('reactBar'));

  // With a remote there is a row to pick from instead of a chat box.
  var reacting = false;
  var reactTimer = null;
  function startReacting() {
    if (!chatOn) return;
    reacting = true;
    show('reactBar', true);
    setTimeout(function () { if (reacting) { sleepUi(); $('reactBar').firstChild.focus(); } }, 0);
    keepReacting();
  }
  function keepReacting() { clearTimeout(reactTimer); reactTimer = setTimeout(stopReacting, 8000); }
  function stopReacting() {
    clearTimeout(reactTimer);
    if ($('reactBar').contains(document.activeElement)) document.activeElement.blur();
    reacting = false;
    show('reactBar', false);
  }

  // ---------- chat ----------
  // Everything people write goes in through textContent, never as HTML.
  var chatOn = false;      // the host allows it
  var chatOpen = false;
  var typing = false;
  var messages = [];
  var readAt = null;       // time of the newest message seen
  var chatNote = '';
  var noteTimer = null;
  var lastSent = '';
  var follow = true;       // stay at the newest message, unless reading back

  function chatterOn() { return prefs.chatter === 'auto' ? input !== 'keys' : prefs.chatter === 'on'; }
  function newest() { return messages.length ? messages[messages.length - 1].at : 0; }
  function note(words) {
    chatNote = words;
    if (!chatOpen) flash(words);
    clearTimeout(noteTimer);
    noteTimer = setTimeout(function () { chatNote = ''; render(); }, 4000);
    render();
  }

  function row(m) {
    var d = make('div', 'msg' + (m.mine ? ' mine' : ''));
    d.setAttribute('data-id', m.id);
    var head = make('div', 'msg-head');
    head.appendChild(make('b', m.role === 'admin' ? 'host' : '', m.mine ? 'You' : m.name || 'Someone'));
    if (m.role === 'admin' && m.name !== 'Host' && !m.mine) head.appendChild(make('span', 'tag', 'Host'));
    if (m.role === 'tv' && !m.mine) head.appendChild(make('span', 'tag', 'Screen'));
    var t = new Date(m.at);
    head.appendChild(make('span', 'at', ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2)));
    d.appendChild(head);
    d.appendChild(make('div', 'msg-text', m.text));
    return d;
  }
  function chatEmpty() {
    var log = $('chatLog');
    if (!messages.length && !log.firstChild) log.appendChild(make('p', 'none', 'No messages yet. Say hello.'));
  }
  function chatLoad(list, on) {
    messages = list.slice(-200);
    if (readAt === null) readAt = newest(); // what was said before we came isn't news
    chatOn = on;
    var log = $('chatLog');
    var from = log.scrollTop;
    empty(log);
    messages.forEach(function (m) { log.appendChild(row(m)); });
    chatEmpty();
    if (!on) { closeChat(); stopReacting(); empty($('chatter')); empty($('floats')); }
    if (follow) stickChat(); else log.scrollTop = from;
    unread();
    render();
    paint();
  }
  function chatAdd(m) {
    if (!m || messages.some(function (o) { return o.id === m.id; })) return;
    var log = $('chatLog');
    if (!messages.length) empty(log);
    messages.push(m);
    log.appendChild(row(m));
    if (messages.length > 200) {
      messages.shift();
      var before = log.scrollHeight;
      log.removeChild(log.firstChild);
      if (!follow) log.scrollTop -= before - log.scrollHeight; // keep the place while reading back
    }
    if (m.mine) { follow = true; lastSent = ''; }
    stickChat();
    unread();
    if (!chatOpen && !m.mine && chatterOn() && watching && document.visibilityState !== 'hidden') pop(m);
  }
  function chatGone(ids) {
    var gone = function (id) { return ids.indexOf(id) >= 0; };
    messages = messages.filter(function (m) { return !gone(m.id); });
    ['chatLog', 'chatter'].forEach(function (where) {
      Array.prototype.slice.call($(where).children).forEach(function (n) {
        var id = n.getAttribute('data-id');
        if (id !== null && ids.map(String).indexOf(id) >= 0) $(where).removeChild(n);
      });
    });
    chatEmpty();
    unread();
  }
  function chatNo(why) {
    if (lastSent && !$('chatText').value) $('chatText').value = lastSent;
    lastSent = '';
    note(why && / /.test(why) ? why : 'That wasn’t sent. Wait a moment and try again.');
  }

  /** One message over the picture, for a few seconds. */
  function pop(m) {
    var box = $('chatter');
    while (box.children.length >= 3) box.removeChild(box.firstChild);
    var d = make('div', 'pop');
    d.setAttribute('data-id', m.id);
    d.appendChild(make('b', m.role === 'admin' ? 'host' : '', m.name || 'Someone'));
    d.appendChild(make('span', '', m.text));
    box.appendChild(d);
    setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 7000);
  }

  function stickChat() { if (chatOpen && follow) $('chatLog').scrollTop = 1e7; }
  function unread() {
    if (chatOpen && follow && document.visibilityState !== 'hidden') readAt = newest();
    var n = 0;
    messages.forEach(function (m) { if (!m.mine && m.at > readAt) n++; });
    show('chatNew', chatOpen && !follow && n > 0);
    $('chatBtn').className = $('chatBtn').className.replace(/ news\b/, '') + (n ? ' news' : '');
    $('idleChat').className = $('idleChat').className.replace(/ news\b/, '') + (n ? ' news' : '');
    $('chatBtn').setAttribute('aria-label', n ? 'Chat, ' + n + ' new' : 'Chat');
  }
  $('chatLog').addEventListener('scroll', function () {
    var log = $('chatLog');
    follow = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    if (follow) unread();
  });
  $('chatNew').addEventListener('click', function () { follow = true; stickChat(); unread(); });

  function openChat() {
    if (!chatOn) return;
    if (sheet) closeSheet();
    if (reacting) stopReacting();
    chatOpen = true;
    follow = true;
    text('chatWho', isGuest() && you.name ? 'You’re ' + you.name : '');
    empty($('chatter'));
    show('chat', true);
    layout();
    render();
    stickChat();
    unread();
    // On a phone this would bring the keyboard up before anyone asked for it.
    if (!touch) setTimeout(function () { $('chatText').focus(); }, 0);
  }
  function closeChat() {
    if (!chatOpen) return;
    $('chatText').blur();
    if ($('chat').contains(document.activeElement)) document.activeElement.blur();
    chatOpen = typing = false;
    show('chat', false);
    layout();
    render();
    unread();
  }
  $('chatClose').addEventListener('click', closeChat);
  $('idleChat').addEventListener('click', openChat);
  $('pairInstead').addEventListener('click', function () { wasGuest(false); location.reload(); });

  $('chatText').addEventListener('focus', function () { typing = true; relayout(); render(); });
  $('chatText').addEventListener('blur', function () {
    typing = false;
    window.scrollTo(0, 0); // iPhones can leave the page pushed up
    relayout();
    render();
  });
  $('chatSend').addEventListener('mousedown', function (e) { e.preventDefault(); }); // or the keyboard closes
  $('chatForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var words = $('chatText').value.replace(/^\s+|\s+$/g, '');
    if (!words) return;
    if (link !== 'open') { note('Not connected. Try again in a moment.'); return; }
    lastSent = words;
    send({ t: 'chat', text: words });
    $('chatText').value = '';
  });

  // ---------- screens ----------
  var IDLE = {
    idle: ['Nothing playing', 'Pick something from the watch party controls.'],
    starting: ['', 'Getting the stream ready…'],
    ended: ['', 'Finished'],
    error: ['Playback stopped', '']
  };
  var flashText = '';
  var flashTimer = null;
  function flash(words) {
    flashText = words;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(function () { flashText = ''; render(); }, 3500);
    render();
  }

  var qrFor = null;
  function drawQr() {
    if (!code || code === qrFor || !window.qrcode) return;
    qrFor = code;
    try {
      var q = window.qrcode(0, 'M');
      q.addData(location.protocol + '//' + location.host + '/#pair=' + code);
      q.make();
      var n = q.getModuleCount();
      var cell = 10;
      var c = $('qr');
      var pad = 4 * cell;
      c.width = c.height = n * cell + pad * 2;
      var g = c.getContext('2d');
      g.fillStyle = '#fff';
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#000';
      for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) if (q.isDark(y, x)) g.fillRect(pad + x * cell, pad + y * cell, cell, cell);
      show('qrBox', true);
    } catch (e) { show('qrBox', false); }
  }

  function render() {
    var status = state ? state.status : null;
    var pairing = link === 'pairing';
    var gate = !pairing && !unlocked && !!state;
    watching = !pairing && unlocked && !!state && !!state.sid && status !== 'ended' && status !== 'error' && status !== 'idle';
    var idle = !pairing && !gate && !watching && !ended;

    show('screen', !watching);
    show('pair', pairing);
    show('gate', gate);
    show('idle', idle);
    show('ended', ended);
    show('idleChat', idle && chatOn && !chatOpen && input !== 'keys');
    show('chatNote', !!chatNote);
    text('chatNote', chatNote);
    if (reacting && !watching) stopReacting();
    show('home2', !!you.admin && !pairing && input !== 'keys');
    if (!watching) { if (uiOn) sleepUi(); if (sheet) { sheet = null; show('sheet', false); } }
    var cls = (watching && !uiOn && !sheet && !touch ? 'quiet ' : '') + (chatOpen ? 'chatting ' + (chatSide ? 'chat-side ' : 'chat-below ') : '') + (typing ? 'typing ' : '') + input + (touch && input !== 'touch' ? ' touch' : '');
    if (document.body.className !== cls) document.body.className = cls;

    if (pairing) {
      text('code', code ? code.slice(0, 3) + ' ' + code.slice(3) : 'Please wait');
      show('signin', touch || input === 'mouse');
      drawQr();
    }
    if (gate) {
      text('gateTitle', (state.sid && state.title) || 'Ready to watch');
      text('start', input === 'touch' ? 'Tap to start' : input === 'mouse' ? 'Click to start' : 'Press OK to start');
      text('who', isGuest() && you.name ? 'You’re watching as ' + you.name : '');
      show('who', isGuest() && !!you.name);
      if (document.activeElement !== $('start') && !typing) $('start').focus();
    }
    if (idle) {
      if (!state) {
        text('idleTitle', 'Connecting');
        text('idleText', 'Looking for the watch party server…');
      } else {
        var words = IDLE[status] || IDLE.starting;
        text('idleTitle', words[0] || state.title || '');
        text('idleText', status === 'error' ? (!isGuest() && state.error) || (isGuest() ? 'The host may try another one.' : 'Try another stream.')
          : status === 'idle' && isGuest() ? 'The host will start something soon.' : words[1]);
      }
    }

    var left = party.sleepAt ? (party.sleepAt - serverNow()) / 1000 : 0;
    var note = flashText;
    if (!note && watching && !uiOn) {
      if (held) note = 'Paused on this screen';
      else if (status === 'paused') note = 'Paused';
      else if (status === 'buffering' || status === 'starting') note = 'Buffering…';
      else if (video.readyState < 3 || video.seeking) note = 'Catching up…';
      else if (link !== 'open') note = 'Reconnecting to the server…';
      else if (left > 0 && left < 60) note = 'Sleep timer: stopping in ' + Math.ceil(left) + ' s';
    }
    text('toast', note);
    show('toast', !!note);

    var next = unlocked && !pairing && party.next;
    show('upnext', !!next);
    if (next) {
      text('upLabel', 'Up next in ' + Math.max(0, Math.ceil((next.at - serverNow()) / 1000)) + ' s');
      text('upTitle', next.title || '');
      show('upNow', !!you.admin);
      show('upCancel', !!you.admin);
      if (you.admin && input === 'keys' && !uiOn && !sheet && !reacting && !$('upnext').contains(document.activeElement)) $('upNow').focus();
    }
    drawSheet();
    mediaSession();
  }

  setInterval(function () {
    var d = new Date();
    text('clock', ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2));
    render();
    nativeSubs();
  }, 1000);
  setInterval(paint, 250);

  var rootSize = 0;
  var fullH = 0;           // height of the page without the on-screen keyboard
  var fullW = 0;
  var chatSide = false;
  function px(el, top, left, w, h2) {
    var s = $(el).style;
    s.top = top === null ? '' : top + 'px';
    s.left = left === null ? '' : left + 'px';
    s.width = w === null ? '' : w + 'px';
    s.height = h2 === null ? '' : h2 + 'px';
    s.right = s.bottom = w === null ? '' : 'auto';
  }
  function layout() {
    var W = root.clientWidth || window.innerWidth;
    var H = window.innerHeight;
    if (!typing || W !== fullW || H > fullH) { fullH = H; fullW = W; }
    // Phones and tablets are held close; a TV is read from across the room.
    var size = touch ? (Math.min(W, fullH) > 700 ? 19 : 16) : clamp(Math.round(Math.min(W, fullH * 1.78) / (input === 'keys' ? 62 : 78)), 15, 60);
    if (size !== rootSize) { rootSize = size; root.style.fontSize = size + 'px'; }

    if (chatOpen) {
      // The part of the page the keyboard leaves free; iPhones also scroll the page behind it.
      var vv = window.visualViewport;
      var top = 0;
      if (vv && Math.abs(vv.scale - 1) < 0.02) { top = Math.max(0, Math.round(vv.offsetTop)); H = Math.min(H, Math.round(vv.height)); }
      chatSide = W >= 560 && W > fullH;
      if (chatSide) {
        var side = Math.round(clamp(20 * size, 280, W * 0.45));
        px('stage', top, 0, W - side, H);
        px('chat', top, W - side, side, H);
      } else {
        var notch = typing ? 0 : parseFloat(window.getComputedStyle($('safe')).paddingTop) || 0;
        var pic0 = W * clamp((video.videoHeight || 9) / (video.videoWidth || 16), 0.42, 0.75);
        var film = Math.round(Math.max(Math.min(pic0, H * 0.5), Math.min(200, H * 0.4)));
        px('stage', top + notch, 0, W, film);
        px('chat', top + notch + film, 0, W, H - notch - film);
      }
      stickChat();
    } else { px('stage', null, null, null, null); px('chat', null, null, null, null); }
    var w = $('stage').clientWidth || W;
    var h = $('stage').clientHeight || H;
    flag('tight', chatOpen && h < 330);
    var vw = video.videoWidth || 16;
    var vh = video.videoHeight || 9;
    var scale = prefs.fill ? Math.max(w / vw, h / vh) : Math.min(w / vw, h / vh);
    var pic = Math.min(w, vw * scale);
    var gap = Math.max(0, (h - vh * scale) / 2);
    var subs = $('subs');
    subs.style.fontSize = Math.round(clamp(pic * 0.034, 15, 100) * { s: 0.78, m: 1, l: 1.35 }[prefs.size]) + 'px';
    subs.style.bottom = Math.round(Math.max(gap + (h - gap * 2) * 0.05, uiOn ? $('bottom').offsetHeight - 1.6 * size : 0)) + 'px';
    flag('filled', prefs.fill);
  }
  function relayout() { layout(); setTimeout(layout, 300); }
  window.addEventListener('resize', relayout);
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', function () { if (chatOpen) layout(); });
    visualViewport.addEventListener('scroll', function () { if (chatOpen) layout(); });
  }
  video.addEventListener('loadedmetadata', layout);
  video.addEventListener('resize', layout);
  ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'].forEach(function (n) {
    document.addEventListener(n, function () { layout(); wake(); });
  });

  // ---------- touch and mouse ----------
  var lastTouch = -1e9;
  function setInput(kind) { if (input !== kind) { input = kind; layout(); render(); } }
  document.addEventListener('touchstart', function () { lastTouch = local(); touch = true; setInput('touch'); if (uiOn) wake(); }, true);
  document.addEventListener('mousemove', function (e) {
    // Some browsers send a mousemove with no movement when the page changes.
    if (local() - lastTouch < 1000 || (e.movementX === 0 && e.movementY === 0)) return;
    setInput('mouse');
    wake();
  });
  document.addEventListener('mousedown', function () { if (local() - lastTouch > 1000) setInput('mouse'); }, true);

  var tapAt = -1e9;
  var tapSide = 0;
  $('tap').addEventListener('click', function (e) {
    if (sheet) { closeSheet(); return; }
    var x = e.clientX / ($('stage').clientWidth || 1);
    var side = x < 0.34 ? -1 : x > 0.66 ? 1 : 0;
    var now = local();
    var twice = now - tapAt < 320 && side === tapSide;
    tapAt = now;
    tapSide = side;
    if (input === 'touch') {
      if (twice && side && can()) { skip(side * 10); wake(); return; }
      if (uiOn && !twice) sleepUi(); else wake();
    } else if (twice) { tapAt = -1e9; toggleFs(); } else wake();
    render();
  });
  document.addEventListener('dblclick', function (e) { e.preventDefault(); });
  document.addEventListener('contextmenu', function (e) { if (touch && !$('chat').contains(e.target)) e.preventDefault(); });

  // ---------- buttons ----------
  function press(id, fn) { $(id).addEventListener('click', function () { fn(); wake(); render(); }); }
  press('toggle', togglePlay);
  press('back10', function () { skip(-10); });
  press('fwd10', function () { skip(10); });
  press('mute', toggleMute);
  press('golive', function () { pendingUi = null; control('live'); });
  press('nextBtn', function () { control('next'); });
  press('cc', function () { openSheet('subs'); });
  press('audio', function () { openSheet('audio'); });
  press('more', function () { openSheet('more'); });
  press('chatBtn', function () { if (chatOpen) closeChat(); else openChat(); });
  press('react', startReacting);
  press('full', toggleFs);
  press('pip', togglePip);
  press('air', function () { if (video.webkitShowPlaybackTargetPicker) video.webkitShowPlaybackTargetPicker(); });
  press('sheetClose', closeSheet);
  press('upNow', function () { control('next'); });
  press('upCancel', function () { control('cancelNext'); });
  var resyncAt = -1e9;
  press('resync', function () {
    burst(8);
    rateBroken = false;
    var again = local() - resyncAt < 15000;
    resyncAt = local();
    if (held) hold(false);
    else if (again) recreate(0); // still wrong after a plain jump: load the stream afresh
    else {
      var off = shift();
      resetSync();
      if (state && state.running && off !== null) { judgeSeek = true; jump(target() - off + seekCost); }
    }
    flash(again ? 'Reloading the video…' : 'Resyncing…');
  });

  // ---------- remote control and keyboard ----------
  function visible(n) { var b = n.getBoundingClientRect(); return b.width > 0 && b.height > 0 && n.tabIndex >= 0; }
  function move(dx, dy) {
    var box = sheet ? $('sheet') : reacting ? $('reactBar') : $('chat').contains(document.activeElement) ? $('chat') : uiOn ? $('ui') : !/hidden/.test($('upnext').className) ? $('upnext') : $('screen');
    var list = Array.prototype.filter.call(box.querySelectorAll('button, a[href], [role=slider]'), visible);
    var from = document.activeElement;
    if (list.indexOf(from) < 0) { if (list.length) list[0].focus(); return; }
    var a = from.getBoundingClientRect();
    var best = null;
    var bestCost = 1e9;
    list.forEach(function (n) {
      if (n === from) return;
      var b = n.getBoundingClientRect();
      // Gap in the direction pressed, plus a penalty for being off to the side.
      var along = dx ? dx * ((b.left + b.right) - (a.left + a.right)) / 2 : dy * ((b.top + b.bottom) - (a.top + a.bottom)) / 2;
      if (along < 4) return;
      var side = dx ? Math.max(0, b.top - a.bottom + 1, a.top - b.bottom + 1) : Math.max(0, b.left - a.right, a.left - b.right);
      if (dx && side > 0) return; // left and right stay on the same row
      var cost = along + side * 0.3;
      if (cost < bestCost) { bestCost = cost; best = n; }
    });
    if (best) { best.focus(); if (sheet && best.scrollIntoView) best.scrollIntoView({ block: 'nearest' }); }
  }

  function onKey(e) {
    var k = e.keyCode;
    var focus = document.activeElement || document.body;
    var name = e.key || '';
    if (e.ctrlKey || e.metaKey || e.altKey || k === 16 || k === 9) return;
    if (typing || focus.tagName === 'INPUT') { // every other key belongs to the message
      if (k === 27 || k === 461 || k === 10009) { e.preventDefault(); closeChat(); }
      return;
    }
    var back = k === 27 || k === 8 || k === 461 || k === 10009 || k === 166 || name === 'GoBack' || name === 'BrowserBack';
    var ok = k === 13 || k === 32;
    var arrow = k >= 37 && k <= 40;
    var dx = k === 39 ? 1 : k === 37 ? -1 : 0;
    var dy = k === 40 ? 1 : k === 38 ? -1 : 0;
    var desk = input === 'mouse'; // a computer: up and down mean volume there
    if (!desk) setInput('keys');

    if (k === 179 || name === 'MediaPlayPause') togglePlay();
    else if (k === 415 || name === 'MediaPlay') { if (held || (state && state.status === 'paused')) togglePlay(); }
    else if (k === 19 || name === 'MediaPause') { if (!held && state && state.running) togglePlay(); }
    else if (k === 417 || name === 'MediaFastForward') skip(10);
    else if (k === 412 || name === 'MediaRewind') skip(-10);
    else if (name === 'MediaTrackNext') { if (you.admin && hasNext()) control('next'); }
    else if (back) {
      if (sheet) closeSheet();
      else if (reacting) stopReacting();
      else if (chatOpen && $('chat').contains(focus)) closeChat();
      else if (uiOn) sleepUi();
      else return; // let the TV leave the page
    } else if (reacting) {
      if (arrow) { move(dx, 0); keepReacting(); } else return;
    } else if ($('chat').contains(focus) && (ok || arrow)) {
      if (arrow) move(dx, dy); else return;
    } else if ((name === 't' || name === 'T') && chatOn && state) openChat();
    else if (!watching || sheet) {
      if (arrow) move(dx, dy);
      else return; // OK presses the focused button by itself
    } else if (name === 'f' || name === 'F') toggleFs();
    else if (name === 'm' || name === 'M') { toggleMute(); wake(); }
    else if ((name === 'c' || name === 'C') && state.subId) { prefs.subs = !prefs.subs; savePrefs(); flash(prefs.subs ? 'Subtitles on' : 'Subtitles off'); }
    else if (desk && dy) {
      if (canVolume) { setVolume(prefs.volume - dy * 5, false); flash('Volume ' + prefs.volume + '%'); }
    } else if (!uiOn && /upNow|upCancel/.test(focus.id)) {
      if (arrow) move(dx, 0); else return;
    } else if (!uiOn) {
      if (ok) { if (can() || held) togglePlay(); wake('toggle'); }
      else if (dx) { if (can()) { wake('seek'); skip(dx * 10); } else wake('toggle'); }
      else if (arrow) wake('toggle');
      else return;
    } else if (dx && focus.id === 'volume') { setVolume(prefs.volume + dx * 5, false); wake(); }
    else if (dx && (desk || focus.id === 'seek')) { skip(dx * 10); wake(); }
    else if (arrow) { move(dx, dy); wake(); }
    else if (ok && (desk || focus === document.body || focus.id === 'seek' || focus.id === 'volume')) { togglePlay(); wake(); }
    else { wake(); return; }
    e.preventDefault();
    render();
  }
  document.addEventListener('keydown', onKey);

  // ---------- sound unlock, keep awake ----------
  var lockHandle = null;
  function stayAwake() {
    if (!navigator.wakeLock || document.visibilityState !== 'visible' || (lockHandle && !lockHandle.released)) return;
    navigator.wakeLock.request('screen').then(function (h) { lockHandle = h; }, function () {});
  }
  document.addEventListener('visibilitychange', function () {
    if (!unlocked || document.visibilityState !== 'visible') return;
    stayAwake();
    burst(4);
    tick();
  });

  $('start').addEventListener('click', function () {
    unlocked = true;
    // A computer may be sharing just this window, so leave its size alone.
    if (input !== 'mouse') enterFs();
    stayAwake();
    // Playing inside the press is what grants sound; it is fine that nothing is loaded yet.
    ourPlayAt = local();
    try { var p = video.play(); if (p && p.then) p.then(null, function () {}); } catch (e) { /* optional */ }
    if (!sid) { pauseVideo(); if (state && state.sid) load(); }
    if (state) quality();
    render();
    wake();
  });

  layout();
  connect();
  render();
}());
