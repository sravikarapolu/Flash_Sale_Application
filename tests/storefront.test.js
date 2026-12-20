'use strict';
// The Shop page is static markup served by Express: these tests pin its structure and branding.
const request = require('supertest');
const { build } = require('./helpers');

let t;
beforeAll(async () => { t = await build(); });
afterAll(async () => { await t.close(); });
const page = async (path) => { const r = await request(t.app).get(path); expect(r.status).toBe(200); return r.text; };

describe('branding', () => {
  test.each([['/', 'Shop'], ['/how.html', 'How it works'], ['/customers.html', 'Live demo'], ['/sim.html', 'Load test']])(
    '%s is branded Carelon Marketplace and has the four plainly named nav links', async (path, label) => {
      const html = await page(path);
      expect(html).toContain('<b>Carelon Marketplace</b>');
      expect(html).toContain(`<title>Carelon Marketplace | ${label}</title>`);
      expect(html).not.toContain('<b>Diwali Mega Sale</b>');
      for (const href of ['href="/how.html"', 'href="/"', 'href="/customers.html"', 'href="/sim.html"']) expect(html).toContain(href);
      const nav = html.slice(html.indexOf('<nav'), html.indexOf('</nav>'));
      expect([...nav.matchAll(/>([^<]+)<\/a>/g)].map((m) => m[1])).toEqual(['How it works', 'Shop', 'Live demo', 'Load test']);
      expect(nav).not.toMatch(/Customers<|Stampede/);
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

  test('the header is a plain row of four links: no Demo tools label or group', () => {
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
    expect(html.indexOf('>Shop<')).toBeLessThan(html.indexOf('>Live demo<'));   // the shop comes before the demo pages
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

describe('Customers page default roster', () => {
  const html = read('customers.html');
  test('starts with 20 customers, within the 40-customer cap', () => {
    expect(html).toMatch(/ensure\(20\);/);
    expect(html).toMatch(/const MAX_CUSTOMERS = 40;/);
  });
  test('the starting message names the same number the page starts with', () => {
    expect(html).toContain('>20 customers are competing for the phones.');
    expect(html).not.toContain('>12 customers are competing');
  });

  const roster = () => { const m = html.match(/const NAMES = \[([^\]]*)\]/); return m ? m[1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')) : []; };
  test('every customer up to the 40 cap has their own real first name: no "Asha 2" repeats', () => {
    const names = roster();
    expect(names.length).toBeGreaterThanOrEqual(40);
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);   // all different
    for (const n of names) expect(n).toMatch(/^[A-Z][a-z]+$/);                     // a name, no digits or spaces
  });
  test('the names the earlier demos and answers refer to are still the first on the list', () => {
    expect(roster().slice(0, 16)).toEqual(['Asha','Ravi','Meera','Karan','Divya','Arjun','Sneha','Vikram','Pooja','Rohan','Nisha','Imran','Kavya','Sameer','Tara','Dev']);
  });
});

describe('Load test wording', () => {
  const sim = read('sim.html');
  test('says "cart holders", never "winners": the buttons, the tip, the verdict and the log', () => {
    expect(sim).not.toMatch(/winner/i);                                              // nowhere on the page, in markup or script text
    expect(sim).toMatch(/id="pay"[^>]*>Cart holders pay</);
    expect(sim).toMatch(/id="cancel"[^>]*>Cart holders cancel</);
    expect(sim).toMatch(/press <b>Cart holders cancel<\/b>/);
  });
});

// ================================================= a reviewer who has never seen the project must understand it
describe('reviewer guidance', () => {
  const how = () => read('how.html');
  const css = read('style.css');
  const demoPages = ['customers.html', 'sim.html'];

  test('every page says payments are simulated, in a visible strip under the header', () => {
    for (const p of [...PAGES, 'how.html']) {
      const html = read(p);
      expect(html).toMatch(/<div class="demo-strip" role="note">[^<]*(<b>[^<]*<\/b>)?[^<]*payments are simulated/i);
      expect(html.indexOf('class="demo-strip"')).toBeGreaterThan(html.indexOf('</header>'));
      expect(html.indexOf('class="demo-strip"')).toBeLessThan(html.indexOf('<main'));
    }
  });

  test('the How it works page answers all six questions, each with a Try it link that starts a real demo', () => {
    const html = how();
    for (let q = 1; q <= 6; q++) expect(html).toContain(`data-q="${q}"`);
    const tries = [...html.matchAll(/<a class="btn [^"]*" data-try="(\d)" href="([^"]+)"/g)];
    expect(tries.map((m) => m[1])).toEqual(['1', '2', '3', '4', '5', '6']);
    for (const [, , href] of tries) expect(href).toMatch(/^\/(customers|sim)\.html\?demo=[a-z0-9]+$/);
    expect(html).toContain('Which 10');
    expect(html).toContain('thousands');
  });

  test('How it works is kept simple: no simulated section, no live proof panel, no technology table or tech chips', () => {
    const html = how();
    expect(html).not.toMatch(/real-grid|Razorpay|What is real|Simulated/);
    expect(html).not.toMatch(/id="proof"|mountProof|src="\/common\.js"/);
    expect(html).not.toMatch(/<table|Technologies|class="chips?"/);
    const foot = html.slice(html.indexOf('<footer'), html.indexOf('</footer>'));
    expect(foot).not.toMatch(/Node|Redis|Postgre|Lua|simulated/i);          // the page's own footer is plain English too
  });

  // the journey section, from its heading to the next heading
  const journeySection = () => { const h = how(); const a = h.indexOf('What happens when you press Add to cart'); return h.slice(a, h.indexOf('<h2 class="sec-h">Six questions')); };

  test('"what happens when you press Add to cart" is a five-step timeline with the crowd, the 10 and 10 split, the two payment paths and a hand-over example', () => {
    const sec = journeySection();
    expect((sec.match(/class="jstep( last)?"/g) || []).length).toBe(5);
    expect((sec.match(/class="jnum"/g) || []).length).toBe(5);
    expect((sec.match(/class="shopper"/g) || []).length).toBe(20);            // twenty shoppers drawn
    expect(sec).not.toMatch(/class="person"/);                               // .person is the Live demo's card style: reusing it boxed the icons
    expect(sec).toMatch(/class="outcome"[\s\S]*?<span class="big">10<\/span>[\s\S]*?Phone reserved/);
    expect(sec).toMatch(/class="outcome wait"[\s\S]*?<span class="big">10<\/span>[\s\S]*?Waiting for a phone/);
    expect((sec.match(/class="phone"/g) || []).length).toBe(10);               // ten phones drawn
    expect(sec).toMatch(/Pays in time/); expect(sec).toMatch(/Does not pay/);
    expect(sec).toMatch(/class="handover"/);
    expect((sec.match(/class="rule"/g) || []).length).toBe(3);                 // three promises under the timeline
  });

  test('the timeline is plain English: no engineering words, short paragraphs, and the key ideas are all there', () => {
    const sec = journeySection();
    expect(sec).not.toMatch(/\b(OpenResty|NGINX|Node|Redis|Postgres|PostgreSQL|BullMQ|Lua|API|atomic|stateless|edge|servers?|databases?|workers?|rate.?limit|queues?|cache|constraints?|SSE)\b/i);   // whole words only: 'knowledge' is fine
    for (const para of sec.match(/<p(?:\s[^>]*)?>[\s\S]*?<\/p>/g) || []) {      // real <p> tags only, not <path>
      const words = para.replace(/<[^>]+>/g, ' ').trim().split(/\s+/).length;
      expect(words).toBeLessThanOrEqual(45);
    }
    for (const must of ['five minutes', 'waiting line', 'first come, first served', 'never']) expect(sec.toLowerCase()).toContain(must);
  });

  test('the timeline does not reuse the Live demo\'s customer-list classes, so that list keeps its own card grid', () => {
    expect(how()).not.toMatch(/class="people"/);
    const rules = css.match(/(?:^|\n)[ \t]*\.people[^{\n]*\{[^}]*\}/g) || [];        // every rule that starts with .people
    expect(rules.length).toBe(1);                                              // one .people rule: the Live demo's
    expect(rules[0]).toMatch(/repeat\(auto-fill,\s*minmax\(260px/);
    expect(css.slice(css.indexOf('@media(max-width:560px)'))).not.toMatch(/\.people\{/);
    expect(read('customers.html')).toMatch(/class="people" id="cust"/);        // the page still uses it
  });

  test('the old five-card strip is gone from How it works', () => {
    expect(how()).not.toMatch(/class="flow"|flow-step/);
  });

  test.each(demoPages)('%s has a four-step guide, a live proof panel and understands ?demo=', (p) => {
    const html = read(p);
    expect((html.match(/<ol class="guide"[\s\S]*?<\/ol>/) || [''])[0].match(/<li>/g)).toHaveLength(4);
    expect(html).toContain('id="proof"');
    expect(html).toContain("get('demo')");
    expect(html).toContain('id="demoNote"');
  });

  test('four nav links still fit one row on a 375px phone: tighter gap, padding and type than the three-link header', () => {
    const phone = css.slice(css.lastIndexOf('@media(max-width:560px)'));
    expect(phone).toMatch(/\.top nav\{[^}]*gap:0/);
    expect(phone).toMatch(/\.top nav a\{[^}]*padding:8px 7px[^}]*font-size:13\.5px/);
  });

  test('the Shop page points first-time visitors to How it works', () => {
    expect(read('index.html')).toMatch(/<a class="tour" href="\/how\.html">/);
  });

  test('the shared script provides the proof panel and the page polls it politely', () => {
    const js = read('common.js');
    expect(js).toContain('/api/dev/proof');
    expect(js).toMatch(/proof:\s*mountProof|mountProof/);
    expect(js).toMatch(/document\.hidden/);
  });

  test('the proof panel words every check plainly and shows no internal ids', () => {
    const js = read('common.js');
    for (const w of ['Nothing oversold', 'Every unit accounted for', 'Redis and the database agree', 'Audit log complete']) expect(js).toContain(w);
    expect(js).toContain('Got a phone');
    expect(js).toContain('Put in line');
    expect(js).not.toMatch(/reservationId/);
  });

  test('guide, proof and flow components are styled and stay one column on phones', () => {
    for (const sel of ['.demo-strip', '.guide', '.checks', '.journey', '.jstep', '.outcome', '.paths', '.qcard', '.tour']) expect(css).toContain(sel);
    const phone = css.slice(css.indexOf('@media(max-width:560px)'));
    expect(phone).toMatch(/\.guide\{[^}]*grid-template-columns:1fr/);
    expect(phone).toMatch(/\.branch[^{]*\{[^}]*grid-template-columns:1fr/);      // the 10 / 10 boxes stack on a phone
    expect(phone).toMatch(/\.paths[^{]*\{[^}]*grid-template-columns:1fr/);       // so do the two payment paths
    expect(css).not.toMatch(/\.flow\{|\.flow-step/);
  });
});
