# Carelon Marketplace storefront (Shop page)

## Intent
The Shop page is what a company reviewer opens first. It should read as a real marketplace, with the working flash-sale phone as its centrepiece, instead of a single bare product card.

## Goals
- Brand the page **Carelon Marketplace** with a tagline.
- A flash-sale banner (Diwali Flash Sale, LIVE badge, live countdown / units left).
- Six product cards in a 3x2 grid, each with an icon, name, star rating and review count, discounted price, struck-through old price, % OFF badge, and a button.
- The Mobile Phone card is the live one: real price, real units left from the server, **Add to cart** jumps to the existing "Your order" panel.
- The other five (Smart LED TV, Split AC, Refrigerator, Washing Machine, Air Fryer) are display-only: "Coming soon" ribbon and a **Notify me** button.

## Non-goals
- No new server endpoints and no multi-product inventory (the server sells one SKU; other SKUs 404). Decided: the five appliances stay display-only.
- No real product photos, no cart for the appliances.
- Customers and Stampede pages are not redesigned (they only get the new brand name in the header).

## Anti-goals
- A card that looks buyable but silently does nothing. "Notify me" must give clear feedback, and the page must say the appliance prices and ratings are sample data.
- Breaking the working phone flow (reserve, pay, cancel, waitlist, live stock, line-closed message).

## Constraints
- Plain HTML/CSS/JS served by the Node server, existing design system in `public/style.css`, no build step, no new dependencies, no external images or fonts.
- Existing element ids used by the Shop script (`pill`, `price`, `old`, `disc`, `mLeft`, `mHold`, `stock`, `fill`, `barwrap`, `cd`, `cdt`, `conn`, `msg`, `uid`, buttons) must keep working.
- Responsive: 3 columns on desktop, 2 on tablet, 1 on phone.

## Approaches considered
1. **Rebuild the phone card as grid card #1 and keep all its live elements inside it** (chosen). One source of truth for the phone, the grid stays uniform.
2. Add a separate "catalogue" strip above the existing big phone card. Less change, but the phone appears twice.
3. Make the appliances really sellable. Needs multi-SKU server work; rejected by the user.

## Decisions
- Appliance names, prices and ratings are hard-coded sample data in the page; labelled as sample.
- Notify me stores nothing; it flips the button to "We'll let you know" and is clearly a demo.
- Product art is inline SVG, drawn in the existing maroon / gold palette.

## Left to the builder
Exact sample prices and ratings, SVG drawing details, spacing and breakpoints.
