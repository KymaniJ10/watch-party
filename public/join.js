/* Guest join page. The link's key stays in this page's memory only. */
(function () {
  'use strict';
  function $(id) { return document.getElementById(id); }
  var token = '';
  var busy = false;

  /** Take the key out of the address bar and the history before anything else happens. */
  function take() {
    var found = location.hash.slice(1);
    if (found) history.replaceState(null, '', location.pathname);
    return /^[\w-]{10,200}$/.test(found) ? found : '';
  }

  function request(method, url, payload, done) {
    var x = new XMLHttpRequest();
    var over = false;
    function finish() { if (!over) { over = true; done(x.status); } }
    x.open(method, url, true);
    x.timeout = 12000;
    if (payload) x.setRequestHeader('Content-Type', 'application/json');
    x.onload = x.onerror = x.ontimeout = x.onabort = finish;
    x.send(payload ? JSON.stringify(payload) : null);
  }

  function stop(title, lead) {
    token = '';
    $('form').className = 'hidden';
    $('title').textContent = title;
    $('lead').textContent = lead;
  }
  function ask() {
    $('form').className = '';
    $('title').textContent = 'Join the watch party';
    $('lead').textContent = 'Watch together, in sync, right here in your browser.';
    $('error').textContent = '';
    try { if (!$('name').value) $('name').value = localStorage.getItem('wp_name') || ''; } catch (e) { /* storage blocked */ }
    $('name').focus();
  }
  function setBusy(on) {
    busy = on;
    $('go').disabled = on;
    $('go').textContent = on ? 'Joining…' : 'Join';
  }

  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = $('name').value.replace(/^\s+|\s+$/g, '');
    if (busy || !token) return;
    if (!name) { $('error').textContent = 'Type a name first.'; $('name').focus(); return; }
    setBusy(true);
    $('error').textContent = '';
    request('POST', '/api/guest/join', { token: token, name: name }, function (status) {
      if (status >= 200 && status < 300) {
        token = '';
        try { localStorage.setItem('wp_name', name); localStorage.setItem('wp_guest', '1'); } catch (err) { /* storage blocked */ }
        location.replace('/tv');
        return;
      }
      setBusy(false);
      if (status === 404) stop('This link has ended', 'It may have run out or been turned off. Ask the host for a new one.');
      else if (status === 409) $('error').textContent = 'This link is full. Ask the host for another one.';
      else if (status === 429) $('error').textContent = 'Too many tries. Wait 15 minutes, then try again.';
      else if (status === 400) $('error').textContent = 'That name can’t be used. Try another one.';
      else if (!status) $('error').textContent = 'Can’t reach the party. Check your connection and try again.';
      else $('error').textContent = 'Something went wrong. Try again in a moment.';
    });
  });

  function begin() {
    token = take();
    if (token) { ask(); return; }
    // No key: someone reloaded this page, or came back after joining.
    request('GET', '/api/subs?from=0', null, function (status) {
      if (token) return;
      if (status === 200) location.replace('/tv');
      else stop('Open your link again', 'This page needs the full link you were sent. Tap it again, or ask the host for a new one.');
    });
  }
  // Tapping a link while this page is already open only changes the hash.
  window.addEventListener('hashchange', function () { var t = take(); if (t) { token = t; setBusy(false); ask(); } });
  begin();
}());
