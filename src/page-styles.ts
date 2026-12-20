export const PAGE_STYLES = `
/* Foundation */
:root {
  color-scheme: light;
  --page: #fffaf3;
  --card: #ffffff;
  --ink: #2b2118;
  --muted: #685547;
  --accent: #a83208;
  --accent-hover: #852805;
  --border: #e7d9c9;
  --soft: #f5eadc;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: var(--ink);
  background: var(--page);
}
* { box-sizing: border-box; }
body {
  max-width: 72rem;
  margin: 0 auto;
  padding: 1rem;
  font: 1rem/1.55 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  overflow-wrap: anywhere;
  background: var(--page);
}
main { width: 100%; min-width: 0; }
h1, h2, h3 { line-height: 1.2; }
h1 { margin: 0 0 1rem; font-size: clamp(1.8rem, 5vw, 2.5rem); }
h2 { margin: 0 0 .75rem; }
h2{overflow-wrap:anywhere;word-break:break-word}
p { color: var(--muted); }

/* Navigation and page regions */
.page-header, .menu-heading, .cart-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
}
section { margin: 1.25rem 0; }
#message, .status { min-height: 1.5em; }

/* Cards and lists */
.menu-group, .admin-card, #items li, .cart-row, .menu-item {
  border: 1px solid var(--border);
  border-radius: .9rem;
  background: var(--card);
  box-shadow: 0 .2rem .7rem rgb(68 43 23 / 7%);
}
.menu-group { padding: 1rem; margin: 1.25rem 0; }
.menu-group ul, #items, #categories { list-style: none; padding: 0; margin: 0; }
.menu-group ul { display: grid; gap: .85rem; }
.menu-item { padding: .85rem; min-width: 0; }
.menu-item img, .fallback {
  display: grid;
  width: 100%;
  height: 10rem;
  object-fit: cover;
  place-items: center;
  border-radius: .65rem;
  background: var(--soft);
}
.fallback { color: var(--muted); font-size: 2rem; font-weight: 700; }
.menu-item h3 { margin: .75rem 0 .3rem; }
.menu-item p { margin: .35rem 0; }
.menu-item.unavailable { opacity: .72; }
#items li, .cart-row {
  margin: .75rem 0;
  padding: 1rem;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: .8rem;
}
#items li > *, .cart-row > * { min-width: 0; }
#total { color: var(--ink); font-size: 1.35rem; font-weight: 750; }
.admin-card { padding: 1rem; }
#categories li { padding: .75rem 0; border-bottom: 1px solid var(--border); }
#categories li:last-child { border-bottom: 0; }

/* Inputs and actions */
label { display: grid; gap: .35rem; color: var(--ink); }
input, textarea, select, button, .button-link {
  max-width: 100%;
  min-height: 44px;
  border: 1px solid #9a806b;
  border-radius: .55rem;
  padding: .55rem .75rem;
  font: inherit;
}
textarea { width: 100%; min-height: 5rem; }
button, .button-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: #ffffff;
  background: var(--accent);
  border-color: var(--accent);
  font-weight: 650;
  text-decoration: none;
  cursor: pointer;
}
button:hover, .button-link:hover { background: var(--accent-hover); }
button:disabled { opacity: .55; cursor: not-allowed; }
a { color: var(--accent); font-weight: 650; }
input[type="checkbox"] { width: 1.25rem; min-height: 1.25rem; accent-color: var(--accent); }
.add { display: flex; align-items: end; gap: .65rem; flex-wrap: wrap; }
.add label { min-width: 7rem; }
.admin-form { display: grid; gap: .75rem; }
.actions { display: flex; flex-wrap: wrap; gap: .5rem; }

/* Keyboard access and motion */
:focus-visible { outline: 3px solid #7c2d12; outline-offset: 3px; }
@media (prefers-reduced-motion: no-preference) {
  button, a { transition: background-color .15s ease, color .15s ease; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; animation-duration: .01ms !important; transition-duration: .01ms !important; }
}

/* Small screens */
.sticky-review { display: none; }
@media (max-width: 40rem) {
  body { padding: .8rem .8rem 6.5rem; }
  #items li, .cart-row { grid-template-columns: 1fr; }
  .sticky-review {
    position: fixed;
    z-index: 5;
    right: 0;
    bottom: 0;
    left: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: .75rem max(1rem, env(safe-area-inset-right)) calc(.75rem + env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
    border-top: 1px solid var(--border);
    background: var(--card);
    box-shadow: 0 -.25rem 1rem rgb(43 33 24 / 10%);
  }
}
@media (min-width: 42rem) {
  .menu-group ul { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .menu-item { display: grid; grid-template-columns: minmax(8rem, 12rem) minmax(0, 1fr); column-gap: 1rem; }
  .menu-item img, .menu-item .fallback { grid-row: span 4; height: 100%; min-height: 10rem; }
}
@media (min-width: 64rem) {
  body { padding: 2rem; }
  .menu-group ul { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
`;

export function styleElement(): string {
  return `<style>${PAGE_STYLES}</style>`;
}

export function itemCountLabel(count: number): string {
  const safeCount = Number.isSafeInteger(count) && count > 0 ? count : 0;
  return `${safeCount} ${safeCount === 1 ? "item" : "items"}`;
}
