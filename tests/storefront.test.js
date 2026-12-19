'use strict';
// The Shop page is static markup served by Express: these tests pin its structure and branding.
const request = require('supertest');
const { build } = require('./helpers');

let t;
beforeAll(async () => { t = await build(); });
afterAll(async () => { await t.close(); });
const page = async (path) => { const r = await request(t.app).get(path); expect(r.status).toBe(200); return r.text; };

describe('branding', () => {
  test.each([['/', 'Shop'], ['/customers.html', 'Customers'], ['/sim.html', 'Stampede test']])(
    '%s is branded Carelon Marketplace and keeps all three nav links', async (path, label) => {
      const html = await page(path);
      expect(html).toContain('<b>Carelon Marketplace</b>');
      expect(html).toContain(`<title>Carelon Marketplace | ${label}</title>`);
      expect(html).not.toContain('<b>Diwali Mega Sale</b>');
      for (const href of ['href="/"', 'href="/customers.html"', 'href="/sim.html"']) expect(html).toContain(href);
    });
});

describe('storefront grid on the Shop page', () => {
  let html;
  beforeAll(async () => { html = await page('/'); });
  const count = (re) => (html.match(re) || []).length;

  test('there are six product cards: one live and five coming soon', () => {
    expect(count(/<article class="pcard/g)).toBe(6);
    expect(count(/<article class="pcard live"/g)).toBe(1);
    expect(count(/<article class="pcard soon"/g)).toBe(5);
    for (const name of ['Mobile Phone', 'Smart LED TV', 'Split AC', 'Refrigerator', 'Washing Machine', 'Air Fryer']) expect(html).toContain(name);
  });

  test('each card shows a price and a star rating', () => {
    expect(count(/class="pprice"/g)).toBe(6);
    expect(count(/class="rating"/g)).toBe(6);
  });

  test('the five appliances have a Notify me button and no Add to cart', () => {
    expect(count(/class="btn btn-outline notify"/g)).toBe(5);
    expect(count(/id="cart"/g)).toBe(1);               // only the real phone order panel
  });

  test('appliance prices and ratings are labelled as sample data', () => {
    expect(html).toContain('Sample prices and ratings');
  });

  test('the flash-sale banner is present and the order panel exists once', () => {
    expect(html).toContain('class="flash-banner"');
    expect(html).toContain('Diwali Flash Sale');
    expect(count(/id="orderPanel"/g)).toBe(1);
  });

  test('the phone card has one Add to cart button of its own (no second copy lower down)', () => {
    expect(count(/id="cart"/g)).toBe(1);
    expect(html).not.toMatch(/cardCart|myStatus/);
  });

  test('every id the shop script reads exists exactly once, so the live phone flow still works', () => {
    const wanted = [...new Set([...html.matchAll(/\$\('([A-Za-z0-9_-]+)'\)/g)].map((m) => m[1]))];
    expect(wanted.length).toBeGreaterThan(20);
    for (const id of wanted) expect([id, count(new RegExp(`id="${id}"`, 'g'))]).toEqual([id, 1]);
  });
});

// ================================================================== UX review fixes (all three pages)
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const PAGES = ['index.html', 'customers.html', 'sim.html'];
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (rgb) => { const [r, g, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const contrast = (a, b) => { const x = lum(hexToRgb(a)), y = lum(hexToRgb(b)); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const cssVar = (css, name) => (css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`)) || [])[1];

describe('accessibility and readability (shared)', () => {
  const css = read('style.css');

  test('muted text colour meets 4.5:1 on white and on the page background', () => {
    const muted = cssVar(css, 'muted');
    expect(contrast(muted, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast(muted, cssVar(css, 'paper'))).toBeGreaterThanOrEqual(4.5);
  });

  test('the gold count text colour meets 4.5:1 on its tile', () => {
    const gold = cssVar(css, 'gold-text');
    expect(gold).toBeTruthy();
    expect(contrast(gold, cssVar(css, 'surface-2'))).toBeGreaterThanOrEqual(4.5);
    expect(css).toMatch(/\.stat\.gold b\{[^}]*var\(--gold-text\)/);
  });

  test('navigation links, buttons and inputs are at least 44px tall', () => {
    expect(css).toMatch(/\.top nav a\{[^}]*min-height:44px/);
    expect(css).toMatch(/\.btn\{[^}]*min-height:44px/);
    expect(css).toMatch(/input,select\{[^}]*min-height:44px/);
    expect(css).toMatch(/\.person \.row \.btn\{[^}]*min-height:44px/);
  });

  test('no text is set smaller than 12px, in the stylesheet or in inline styles', () => {
    const offenders = [];
    for (const [name, src] of [['style.css', css], ...PAGES.map((p) => [p, read(p)])]) {
      for (const m of src.matchAll(/font(?:-size)?:\s*[^;}"]*?\b(\d+(?:\.\d+)?)px/g)) if (Number(m[1]) < 12) offenders.push(`${name}: ${m[0].trim()}`);
    }
    expect(offenders).toEqual([]);
  });

  test('helper text is 13px or more (12.5px helper lines were raised)', () => {
    const offenders = [];
    for (const [name, src] of [['style.css', css], ...PAGES.map((p) => [p, read(p)])]) {
      for (const m of src.matchAll(/font(?:-size)?:\s*12\.5px/g)) offenders.push(`${name}: ${m[0]}`);
    }
    expect(offenders).toEqual([]);
  });

  test('product cards keep their own height, so a growing phone card does not stretch its neighbours', () => {
    expect(css).toMatch(/\.pgrid\{[^}]*align-items:start/);
  });

  test('block buttons are full width wherever they sit, and the order panel lands with a little room above its heading', () => {
    expect(css).toMatch(/\.btn-block\{[^}]*width:100%/);
    expect(css).toMatch(/\.order-panel\{[^}]*scroll-margin-top:\d+px/);
    expect(css).not.toMatch(/#payBox\{/);
  });

  test('stat numbers never wrap onto a second line', () => {
    expect(css).toMatch(/\.stat b\{[^}]*white-space:nowrap/);
  });

  test('the phone header drops the tagline to save space', () => {
    expect(css).toMatch(/@media\(max-width:560px\)\{[^}]*\.brand small\{display:none/);
  });

  test('on phones the nav fits one row because link padding tightens', () => {
    const phone = css.slice(css.indexOf('@media(max-width:560px)'));
    expect(phone).toMatch(/\.top nav a\{[^}]*padding:8px 10px/);
  });

  test('the header is a plain row of three links: no Demo tools label or group', () => {
    for (const p of PAGES) { expect(read(p)).not.toMatch(/Demo tools|navgrp|navlbl/); }
    expect(css).not.toMatch(/navgrp|navlbl/);
  });

  test('a skip link exists and is hidden until it has keyboard focus', () => {
    expect(css).toMatch(/\.skip\{/);
    expect(css).toMatch(/\.skip:focus/);
  });

  test.each(PAGES)('%s: skip link and main landmark target', (p) => {
    const html = read(p);
    expect(html).toContain('<a class="skip" href="#main">Skip to main content</a>');
    expect(html).toMatch(/<main id="main" tabindex="-1">/);
    expect(html.indexOf('>Shop<')).toBeLessThan(html.indexOf('>Customers<'));   // the shop comes first
  });

  test.each(PAGES)('%s: heading levels never skip (no h1 -> h3 jump)', (p) => {
    const levels = [...read(p).matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    for (let i = 1; i < levels.length; i++) expect([p, i, levels[i] - levels[i - 1] <= 1]).toEqual([p, i, true]);
  });
});

describe('Shop: reservation flow', () => {
  const html = read('index.html');

  test('the countdown message is not a live region; a separate announcer carries milestones only', () => {
    expect(html).toMatch(/<div class="notice" id="msg"(?![^>]*aria-live)(?![^>]*role="status")/);
    expect(html).toMatch(/id="announce"[^>]*aria-live="polite"/);
    expect(html).toMatch(/id="announce"[^>]*class="sr"|class="sr"[^>]*id="announce"/);
  });

  // The phone card only does one thing: Add to cart. Once reserved, the same button becomes Pay now, which takes the
  // customer down to the payment section, where they confirm the payment.
  const phoneCard = () => html.slice(html.indexOf('<article class="pcard live"'), html.indexOf('</article>', html.indexOf('<article class="pcard live"')));
  const panel = () => html.slice(html.indexOf('id="orderPanel"'), html.indexOf('</section>', html.indexOf('id="orderPanel"')));

  test('the phone card has just the one button, a compact status line and the timer bar', () => {
    const card = phoneCard();
    for (const id of ['cart', 'cardNote', 'holdwrap']) expect([id, card.includes('id="' + id + '"')]).toEqual([id, true]);
    for (const id of ['pay', 'cancel', 'summary', 'msg', 'payBox']) expect([id, card.includes('id="' + id + '"')]).toEqual([id, false]);
    expect(card).toMatch(/<button[^>]*id="cart"/);
  });

  test('the payment section holds the amount due, Confirm payment, Cancel, the message and the receipt', () => {
    const p = panel();
    for (const id of ['payBox', 'dueAmt', 'dueLeft', 'pay', 'cancel', 'msg', 'summary', 'uid', 's1', 's2', 's3', 'resetSale']) expect([id, p.includes('id="' + id + '"')]).toEqual([id, true]);
    expect(p.indexOf('id="payBox"')).toBeLessThan(p.indexOf('id="summary"'));
    expect(p).not.toContain('id="cart"');
  });

  test('the payment box and Cancel are hidden until they apply', () => {
    expect(html).toMatch(/<div[^>]*id="payBox"[^>]*hidden/);
    expect(html).toMatch(/<button[^>]*id="cancel"[^>]*hidden/);
  });

  test('once reserved the card button says Pay now, and pressing it goes down to the payment section', () => {
    expect(html).toMatch(/stage === 'cart'\) \{ label = 'Pay now'/);
    expect(html).toMatch(/function goPay\(\)/);
    expect(html).toMatch(/\$\('orderPanel'\)\.scrollIntoView\(\{ block: 'start' \}\)/);   // lands on the 'Your order and payment' heading, not past it
    expect(html).toMatch(/stage === 'cart' \? goPay\(\) : reserve\(\)/);
  });

  test('after Add to cart the card\'s button is brought into view only if it is off screen; paying never scrolls back up', () => {
    expect(html).toMatch(/function showActions\(\)/);
    expect(html).toMatch(/card-actions'\)\.scrollIntoView\(\{ block: 'nearest' \}\)/);
    expect(html).toMatch(/const withActions = \(fn\) => async \(\) => \{ await fn\(\); keepFocus\(\); showActions\(\); \};/);
    expect(html).toMatch(/\$\('pay'\)\.onclick = withFocus\(/);   // the payment section's buttons use the plain wrapper
  });

  test('once the payment is confirmed the message says Purchased. Your order is confirmed.', () => {
    expect(html).toContain("say('ok', 'Purchased.', 'Your order is confirmed.'");
    expect(html).not.toContain("'Order confirmed.'");
    // the phone card says the same, in its own status line
    expect(html).toContain("setNote('gold', 'Purchased. Your order is confirmed.')");
    expect(html).not.toContain('your receipt is in the order section below');
  });

  test('payment shows the real amount due', () => {
    expect(html).toMatch(/\$\('dueAmt'\)\.textContent = rupee\(/);
  });

  test('Notify me keeps focus (aria-disabled, not disabled) and is announced', () => {
    expect(html).toMatch(/aria-disabled/);
    expect(html).toMatch(/announce\(/);
    expect(read('style.css')).toMatch(/\.notify\[aria-disabled="true"\]/);
  });

  test('actions move focus somewhere sensible instead of dropping it', () => {
    expect(html).toMatch(/preventScroll:\s*true/);
    expect(html).toMatch(/id="msg"[^>]*tabindex="-1"/);
  });
});

describe('Customers and Stampede', () => {
  const customers = read('customers.html');
  const sim = read('sim.html');

  test('Customers explains every control in visible text, not only in tooltips', () => {
    expect(customers).toMatch(/id="tbhelp"/);
    for (const phrase of ['All click together', 'Click one by one', 'Expire unpaid carts now', 'Reset sale']) expect(customers.split('id="tbhelp"')[1]).toContain(phrase);
  });

  test('the standalone jump link is a 44px touch target', () => {
    expect(read('style.css')).toMatch(/\.hint-s a\{[^}]*min-height:44px/);
  });

  test('Customers has a jump link to the ledger', () => {
    expect(customers).toContain('href="#ledgerCard"');
    expect(customers).toMatch(/id="ledgerCard"/);
  });

  test('Customer cards only render the buttons that apply', () => {
    expect(customers).toMatch(/const showAdd\b/);
    expect(customers).toMatch(/const showPay\b/);
  });

  test('Stampede shows the verdict above the tiles and scrolls it into view', () => {
    expect(sim.indexOf('id="verdict"')).toBeLessThan(sim.indexOf('id="users"'));
    expect(sim).toMatch(/verdict[^;]*scrollIntoView|scrollIntoView[^;]*verdict/i);
  });

  test('Stampede stat tiles adapt instead of forcing two columns', () => {
    expect(sim).not.toContain('grid-template-columns:repeat(2,1fr)');
  });
});
