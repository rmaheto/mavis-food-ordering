export const PAGE_STYLES = `
:root {
  color-scheme: light;
  --page: #fffaf3;
  --card: #ffffff;
  --ink: #2b2118;
  --muted: #665447;
  --accent: #a83208;
  --accent-hover: #852805;
  --border: #d8c8b8;
  --soft: #f5eadc;
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: var(--ink);
  background: var(--page);
}
* { box-sizing: border-box; }
html { min-width: 320px; background: var(--page); }
body {
  width: min(100% - 2rem, 72rem);
  margin: 0 auto;
  padding: 1rem 0 2rem;
  color: var(--ink);
  background: var(--page);
  overflow-wrap: anywhere;
}
main { min-width: 0; }
h1, h2, h3, p, li, label, a, button { overflow-wrap: anywhere; }
h1 { line-height: 1.2; }
a { color: var(--accent); text-underline-offset: .15em; }
a:hover { color: var(--accent-hover); }
:focus-visible { outline: 3px solid #8a2d08; outline-offset: 3px; }
button, input, textarea, select { font: inherit; color: var(--ink); }
button, input[type="submit"] {
  min-height: 44px;
  padding: .55rem .85rem;
  border: 1px solid var(--accent);
  border-radius: .5rem;
  background: var(--accent);
  color: #fff;
  cursor: pointer;
}
button:hover { background: var(--accent-hover); }
button:disabled { opacity: .62; cursor: not-allowed; }
input:not([type="checkbox"]):not([type="file"]), textarea, select {
  max-width: 100%;
  min-height: 44px;
  padding: .55rem .65rem;
  border: 1px solid #806a57;
  border-radius: .4rem;
  background: #fff;
}
input[type="checkbox"] { width: 1.2rem; height: 1.2rem; accent-color: var(--accent); }
input[type="file"] { max-width: 100%; min-height: 44px; }
label { color: var(--ink); }
#message, .status { min-height: 1.5em; color: var(--muted); }
section { margin-block: 1.25rem; padding: 1rem; border: 1px solid var(--border); border-radius: .8rem; background: var(--card); }
ul, ol { padding-inline-start: 1.5rem; }
.menu-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); gap: 1rem; padding: 0; list-style: none; }
.menu-grid > li { min-width: 0; margin: 0; padding: 0 0 1rem; overflow: hidden; border: 1px solid var(--border); border-radius: .75rem; background: var(--card); }
.menu-grid > li > img, .menu-grid > li > .fallback { display: grid; width: 100%; height: clamp(11rem, 30vw, 18rem); margin: 0 0 .85rem; object-fit: cover; place-items: center; background: var(--soft); color: var(--muted); }
.menu-grid > li > h3, .menu-grid > li > p, .menu-grid > li > form { margin-inline: 1rem; }
.menu-grid > li > h3 { margin-block: .5rem; }
.menu-grid > li > p { color: var(--muted); }
.fallback { font-size: 2rem; font-weight: 700; }
.add { display: flex; align-items: end; flex-wrap: wrap; gap: .6rem; }
.add label { display: grid; gap: .25rem; }
.menu-header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 1rem; }
.cart-link { display: inline-flex; min-height: 44px; align-items: center; gap: .45rem; padding: .5rem .75rem; border: 1px solid var(--accent); border-radius: .5rem; background: var(--accent); color: #fff; text-decoration: none; }
.cart-link:hover { background: var(--accent-hover); color: #fff; }
.sticky-review { display: none; }
#items > li, #categories > li { margin-block: .7rem; padding: .8rem; border: 1px solid var(--border); border-radius: .6rem; background: var(--card); }
#items button, #categories button { margin: .25rem; }
#items.cart-list > li { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: .75rem; }
#items.cart-list > li > div { min-width: 0; }
form label { display: grid; gap: .35rem; margin-block: .8rem; }
form textarea { width: 100%; min-height: 5rem; }
#items { padding: 0; list-style: none; }
.muted { color: var(--muted); }
#total { font-size: 1.35rem; font-weight: 700; }
#cart-items > li, #items > li { min-width: 0; }
@media (max-width: 40rem) {
  body { width: min(100% - 1.25rem, 72rem); padding-bottom: 5.5rem; }
  .sticky-review { position: fixed; z-index: 2; right: 0; bottom: 0; left: 0; display: flex; align-items: center; justify-content: space-between; gap: .75rem; padding: .7rem max(.75rem, env(safe-area-inset-right)) calc(.7rem + env(safe-area-inset-bottom)) max(.75rem, env(safe-area-inset-left)); border-top: 1px solid var(--border); background: var(--card); box-shadow: 0 -3px 12px #2b211822; }
  .sticky-review a { display: inline-flex; min-height: 44px; align-items: center; padding: .45rem .75rem; border-radius: .5rem; background: var(--accent); color: #fff; text-decoration: none; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { scroll-behavior: auto !important; animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; }
}
`;

export function pageStyleTag(): string {
  return `<style>${PAGE_STYLES}</style>`;
}
