// Small helpers shared by the three pages. No framework, no build step.
(function () {
  const $ = (id) => document.getElementById(id);
  const rupee = (n) => '\u20B9' + Number(n).toLocaleString('en-IN');
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  const clock = () => new Date().toLocaleTimeString([], { hour12: false });

  // fetch that never throws: always resolves {status, ok, body, networkError}. status 0 = could not reach the server.
  async function api(url, { method = 'GET', headers = {}, body, timeout = 10000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const r = await fetch(url, { method, headers, body, signal: ctrl.signal, cache: 'no-store' });
      let b = {}; try { b = await r.json(); } catch (_) { /* empty body */ }
      return { status: r.status, ok: r.ok, body: b };
    } catch (_) {
      return { status: 0, ok: false, body: {}, networkError: true };
    } finally { clearTimeout(timer); }
  }

  // One place that turns a server answer into words a customer understands.
  function explain(res) {
    const e = res.body && res.body.error;
    if (res.status === 0) return "We couldn't reach the shop. Check your connection and try again.";
    if (res.status === 401) return 'Please enter a valid customer id.';
    if (res.status === 410) return 'This sale has ended.';
    if (res.status === 425) return 'The sale has not started yet.';
    if (res.status === 429) return 'Too many requests from you. Please wait a few seconds.';
    if (res.status === 503) return 'The shop is very busy right now. Please try again in a moment.';
    return 'Something went wrong' + (e ? ' (' + e + ')' : '') + '. Please try again.';
  }

  // The whole app is demonstrated with browser-side demo identities: ids are letters, digits, "_" or "-".
  const validId = (s) => /^[A-Za-z0-9_-]{1,64}$/.test(s);

  // The edge caches the public sale status for 1 s (that is how it absorbs a browsing storm). The test pages
  // must read the TRUE stock, so they add a throwaway query string, which makes the edge fetch a fresh copy.
  const fresh = (url) => url + (url.includes('?') ? '&' : '?') + '_=' + Date.now() + Math.random().toString(36).slice(2, 6);

  // ---------------------------------------------------------------- live proof panel
  // Shows, from the server's own records, that nothing is oversold. Polled every 2 s, and only while the tab is visible.
  const WHAT = {
    RESERVED: 'Got a phone', WAITLISTED: 'Put in line', PROMOTED: 'Phone handed on from the line', RELEASED: 'Phone given back',
    CONFIRMED: 'Paid', REJECTED: 'Sold out', RULES_LOCKED: 'Sale rules locked', RULE_CHANGE_IGNORED: 'Rule change ignored',
  };
  const check = (ok, title, detail, badge) =>
    '<li class="chk ' + (ok === null ? 'warn' : ok ? 'ok' : 'bad') + '"><span class="chk-dot" aria-hidden="true">' + (ok === null ? '!' : ok ? '\u2713' : '\u2715') + '</span>' +
    '<span class="chk-body"><b>' + title + '</b><span>' + detail + '</span></span><span class="chk-badge">' + badge + '</span></li>';

  function renderProof(box, p) {
    const when = (iso) => new Date(iso).toLocaleTimeString([], { hour12: false });
    const lines = [
      check(p.oversold === 0, 'Nothing oversold', (p.held + p.paid) + ' phone(s) handed out, ' + p.total + ' in stock', p.oversold === 0 ? 'Oversold: 0' : 'Oversold: ' + p.oversold),
      check(p.accounted, 'Every unit accounted for', p.available + ' on the shelf + ' + p.held + ' in carts + ' + p.paid + ' paid = ' + p.total + ' &middot; ' + p.waiting + ' waiting in line', p.accounted ? 'Adds up' : 'Mismatch'),
      check(p.storesAgree ? true : null, 'Redis and the database agree', p.storesAgree ? 'Both stores show the same stock' : 'They differ by ' + p.drift + ' for a moment while a save is in flight', p.storesAgree ? 'In sync' : 'Settling'),
      check(p.audit.ok, 'Audit log complete', p.audit.logged + ' of ' + p.audit.reservations + ' reservations recorded' + (p.audit.missing ? ', ' + p.audit.missing + ' missing' : ''), p.audit.ok ? 'Complete' : 'Gaps'),
    ].join('');
    const rows = p.trail.length
      ? p.trail.map((e) => '<tr><td>' + esc(when(e.at)) + '</td><td>' + esc(e.userId || '\u2013') + '</td><td>' + esc(WHAT[e.event] || e.event) + '</td><td class="num">' + (e.seq == null ? '' : '#' + e.seq) + '</td></tr>').join('')
      : '<tr><td colspan="4" class="empty-row">No decisions yet. Run a demo and each one appears here, newest first.</td></tr>';
    box.innerHTML =
      '<div class="proof-head"><h2>Live proof</h2><span class="live-pill"><i aria-hidden="true"></i>Live</span></div>' +
      '<p class="hint">Read from the server every two seconds. These are the checks that show nothing is oversold.</p>' +
      '<ul class="checks">' + lines + '</ul>' +
      '<h3 class="trail-h">Latest decisions <small>newest first &middot; #n is the order Redis decided</small></h3>' +
      '<div class="trail-wrap"><table class="tbl trail"><thead><tr><th>Time</th><th>Customer</th><th>What happened</th><th class="num">Order</th></tr></thead><tbody>' + rows + '</tbody></table></div>';
  }

  function mountProof(id) {
    const box = $(id); if (!box) return;
    box.setAttribute('aria-live', 'off');
    let busy = false;
    async function tick() {
      if (busy || document.hidden) return; busy = true;
      const r = await api(fresh('/api/dev/proof'));
      busy = false;
      if (r.ok && r.body && r.body.audit) return renderProof(box, r.body);
      box.innerHTML = '<div class="proof-head"><h2>Live proof</h2></div><div class="notice ' + (r.status === 404 ? 'info' : 'bad') + '">' +
        (r.status === 404 ? 'The live proof needs demo mode, which is switched off on this server.' : 'Cannot reach the server. Retrying&hellip;') + '</div>';
    }
    tick(); setInterval(tick, 2000);
    document.addEventListener('visibilitychange', tick);
  }

  window.FS = { $, rupee, esc, mmss, clock, api, explain, validId, fresh, mountProof, SKU: 'phone' };
})();
