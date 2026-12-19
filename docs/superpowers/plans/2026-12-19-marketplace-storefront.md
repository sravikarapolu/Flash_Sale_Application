# Carelon Marketplace storefront Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Shop page into a branded "Carelon Marketplace" storefront with a flash-sale banner and a 3x2 grid of six product cards, the Mobile Phone card staying fully live.

**Architecture:** Static HTML/CSS/JS in `public/`, served by Express. The phone card becomes grid card #1 and keeps every element id the existing Shop script reads. The five appliance cards are static markup with a tiny "Notify me" handler. No server change.

**Tech Stack:** HTML, CSS (existing design system in `public/style.css`), inline SVG, vanilla JS, Jest + supertest for markup tests.

**Spec:** `docs/superpowers/specs/2026-12-19-marketplace-storefront-design.md`

## Global Constraints

- Brand text is exactly **Carelon Marketplace**; no logo image, no external fonts or images, no new dependencies, no build step.
- The five appliances are display-only: **Smart LED TV, Split AC, Refrigerator, Washing Machine, Air Fryer**, each with a "Coming soon" ribbon and a **Notify me** button.
- Appliance prices and ratings are sample data, and the page says so in one visible note.
- Grid: 3 columns on desktop, 2 on tablet (<= 900px), 1 on phone (<= 560px).
- Every id read by the Shop script must still exist in `public/index.html` (`barwrap cancel cart cd cdt conn conntxt demoTools disc fill hold holdwrap mHold mLeft msg offline old pay pill pilltxt price resetSale s1 s2 s3 stock stockhint summary uid uiderr`).
- No git commands are run by the agent; the user commits and pushes.

## Review Focus

- A card id removed while restyling breaks the live phone flow: test every id the script reads exists exactly once.
- A phone-sized screen: the six cards must stack to one column without horizontal scroll (check in the browser at 375px).
- "Notify me" pressed twice or on several cards: no error, button stays in its "We'll let you know" state, other cards unaffected.
- Reviewer opens the page before the sale starts or after it ends: the banner and phone card show UPCOMING/ENDED text from the server, not "LIVE".
- Text from the page's own markup must not be double-escaped or break the order panel layout at 800px width.

---

### Task 1: Rebrand all three pages

**Files:**
- Modify: `public/index.html`, `public/customers.html`, `public/sim.html` (header brand block and `<title>`)
- Test: `tests/storefront.test.js` (create)

**Interfaces:**
- Produces: `tests/storefront.test.js` exporting nothing; uses `build()` from `tests/helpers.js` and `supertest` to GET `/`, `/customers.html`, `/sim.html`.

- [ ] **Step 1: Write the failing test** `each page is branded Carelon Marketplace`: for the three paths, status 200, body contains `<b>Carelon Marketplace</b>`, `<title>` contains `Carelon Marketplace`, and the nav still links `/`, `/customers.html`, `/sim.html`.
- [ ] **Step 2: Run** `npx jest tests/storefront.test.js --runInBand --forceExit`. Expected: FAIL (pages still say "Diwali Mega Sale").
- [ ] **Step 3: Change the header** in the three files: brand `<b>` becomes `Carelon Marketplace`, `<small>` becomes `Shop smarter. Every day, every festival.`; titles become `Carelon Marketplace | Shop`, `| Customers`, `| Stampede test`.
- [ ] **Step 4: Run the same command.** Expected: PASS.

### Task 2: Flash-sale banner and six-card grid

**Files:**
- Modify: `public/index.html` (replace the `.grid-shop` first card and page title block; move the "Your order" card below the grid), `public/style.css` (append storefront rules)
- Test: `tests/storefront.test.js`

**Interfaces:**
- Consumes: the element ids listed in Global Constraints (moved into phone card / order panel, names unchanged).
- Produces: markup contract: `<section class="flash-banner">`, six `<article class="pcard">` inside `<div class="pgrid">`; the phone one has `id="phoneCard"` and class `pcard live`; the five others have class `pcard soon`, each with a `<button class="btn btn-outline notify" type="button">Notify me</button>`; the Add to cart button `#cart` stays in the order panel, and the phone card has `<a class="btn btn-primary" href="#orderPanel">Add to cart</a>` pointing at `id="orderPanel"` on the order panel.

- [ ] **Step 1: Write failing tests** in `tests/storefront.test.js`:
  - `shop page has six product cards, one live and five coming soon` (count `class="pcard` = 6; `pcard live` = 1; `pcard soon` = 5; each of the five appliance names present).
  - `every id the shop script reads exists exactly once`: parse `$('x')` calls from the script in the served HTML, assert each `id="x"` occurs exactly once.
  - `appliance data is labelled as sample`: body contains `Sample prices and ratings`.
  - `each card shows a rating and a price`: six elements with class `rating` and six with class `price`.
- [ ] **Step 2: Run** the file. Expected: FAIL on the new tests.
- [ ] **Step 3: Implement the banner** (`Diwali Flash Sale`, blinking LIVE badge reusing the existing `#pill`, units-left text bound to `#mLeft`, countdown block `#cd/#cdt` kept) and the grid markup. Phone card keeps `#price #old #disc #stock #stockhint #fill #barwrap #conn`; the other five use static sample values (name, rating like `4.4 (1,280)`, price, old price, % OFF). Product art is inline SVG in maroon/gold.
- [ ] **Step 4: Implement the notify handler** in the page script: delegated click on `.notify`: set text to `We'll let you know`, add `disabled`; idempotent.
- [ ] **Step 5: Append CSS** to `public/style.css`: `.pgrid` (3/2/1 columns at the stated breakpoints), `.pcard`, `.ribbon`, `.flash-banner`, `.stars`; reuse existing variables only.
- [ ] **Step 6: Run** `npx jest --runInBand --forceExit`. Expected: all suites pass (previous 146 tests plus the new ones).
- [ ] **Step 7: Verify in the browser** against the running stack: desktop width shows 3x2; 375px width shows one column with no horizontal scroll; Add to cart on the phone card scrolls to the order panel and reserving, paying and cancelling still work; Notify me flips twice without error; the sale status shows from the server before reset and after reset.
