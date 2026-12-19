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

  window.FS = { $, rupee, esc, mmss, clock, api, explain, validId, fresh, SKU: 'phone' };
})();
