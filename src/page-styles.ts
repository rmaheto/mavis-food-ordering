export const PAGE_STYLES = `
/* Mavis design tokens: grouped colour, type, spacing, borders, radii, shadows and layout. */
:root{
 color-scheme:light;--color-page:#fffaf3;--color-surface:#fff;--color-surface-soft:#f5eadc;
 --color-ink:#2b2118;--color-muted:#665447;--color-accent:#a83208;--color-accent-hover:#852805;
 --color-focus:#8a2d08;--color-border:#d8c8b8;--color-control-border:#806a57;
 --color-disabled-bg:#e5ddd4;--color-disabled-ink:#51463c;--color-error-bg:#fff0ed;--color-error-border:#a83208;--color-success-bg:#edf7ee;
 --page:#fffaf3;--card:#fff;--ink:#2b2118;--muted:#665447;--accent:#a83208;--accent-hover:#852805;--border:#d8c8b8;--soft:#f5eadc;
 --font-body:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--font-size-small:.875rem;--font-size-body:1rem;--font-size-large:1.25rem;--font-size-heading:clamp(1.65rem,4vw,2.25rem);--line-height-body:1.55;
 --space-1:.25rem;--space-2:.5rem;--space-3:.75rem;--space-4:1rem;--space-5:1.5rem;--space-6:2rem;
 --border-width:1px;--radius-small:.4rem;--radius-control:.5rem;--radius-card:.75rem;--radius-panel:.8rem;--shadow-panel:0 2px 8px #2b211812;--shadow-sticky:0 -3px 12px #2b211822;
 /* Breakpoint tokens mirror media queries because CSS does not allow variables there. */
 --breakpoint-compact:40rem;--breakpoint-menu-card:16rem;--content-width:72rem;
 font-family:var(--font-body);font-size:var(--font-size-body);line-height:var(--line-height-body);color:var(--color-ink);background:var(--color-page)}
*{box-sizing:border-box}html{min-width:320px;background:var(--color-page);scroll-behavior:smooth}
body{width:min(100% - var(--space-6),var(--content-width));margin:0 auto;padding:var(--space-4) 0 var(--space-6);color:var(--color-ink);background:var(--color-page)}main{min-width:0}
h1,h2,h3{line-height:1.25;overflow-wrap:anywhere}h1{margin-block:var(--space-3);font-size:var(--font-size-heading)}h2{font-size:clamp(1.25rem,3vw,1.6rem)}h2{overflow-wrap:anywhere;word-break:break-word}p{line-height:var(--line-height-body)}
a{color:var(--color-accent);text-underline-offset:.15em}a:hover{color:var(--color-accent-hover)}:focus-visible{outline:3px solid var(--color-focus);outline-offset:3px}
button,input,textarea,select{max-width:100%;font:inherit;color:var(--color-ink)}button,input[type="submit"]{min-height:44px;padding:var(--space-2) var(--space-3);border:var(--border-width) solid var(--color-accent);border-radius:var(--radius-control);background:var(--color-accent);color:#fff;font-weight:650;cursor:pointer}
button:hover:not(:disabled),input[type="submit"]:hover{background:var(--color-accent-hover)}button:disabled,input[type="submit"]:disabled{border-color:var(--color-disabled-bg);background:var(--color-disabled-bg);color:var(--color-disabled-ink);cursor:not-allowed}
input:not([type="checkbox"]):not([type="radio"]):not([type="file"]),textarea,select{width:100%;min-height:44px;padding:var(--space-2) var(--space-3);border:var(--border-width) solid var(--color-control-border);border-radius:var(--radius-small);background:var(--color-surface)}input[type="checkbox"]{width:1.2rem;height:1.2rem;accent-color:var(--color-accent)}input[type="radio"]{width:1.2rem;height:1.2rem;accent-color:var(--color-accent)}input[type="file"]{max-width:100%;min-height:44px}
label{color:var(--color-ink)}form label{display:grid;gap:var(--space-2);margin-block:var(--space-3)}form label:has(input[type="radio"]),form label:has(input[type="checkbox"]){display:flex;min-height:44px;align-items:center;gap:var(--space-2)}form textarea{min-height:5rem;resize:vertical}
.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
section{min-width:0;margin-block:var(--space-5);padding:var(--space-4);border:var(--border-width) solid var(--color-border);border-radius:var(--radius-panel);background:var(--color-surface);box-shadow:var(--shadow-panel)}
#message,.status{min-height:1.5em;color:var(--color-muted)}#message:empty,.status:empty{margin:0}.empty{padding:var(--space-4);border-left:4px solid var(--color-border);background:var(--color-surface-soft)}
.error,[role="alert"]{padding:var(--space-3);border:var(--border-width) solid var(--color-error-border);border-radius:var(--radius-small);background:var(--color-error-bg);color:var(--color-ink)}.success{padding:var(--space-3);border-radius:var(--radius-small);background:var(--color-success-bg)}.muted,.status{color:var(--color-muted)}ul,ol{padding-inline-start:var(--space-5)}
.menu-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%, 16rem), 1fr));gap:var(--space-4);padding:0;list-style:none}.menu-grid>li{min-width:0;margin:0;padding:0 0 var(--space-4);overflow:hidden;border:var(--border-width) solid var(--color-border);border-radius:var(--radius-card);background:var(--color-surface);box-shadow:var(--shadow-panel)}
.menu-grid>li>img,.menu-grid>li>.fallback{display:grid;width:100%;aspect-ratio:4 / 3;margin:0 0 var(--space-3);object-fit:cover;place-items:center;background:var(--color-surface-soft);color:var(--color-muted)}.menu-grid>li>h3,.menu-grid>li>p,.menu-grid>li>form{margin-inline:var(--space-4)}.menu-grid>li>h3{margin-block:var(--space-2)}.menu-grid>li>p{color:var(--color-muted)}.menu-grid>li.unavailable{border-color:var(--color-border);background:var(--color-surface-soft)}.menu-grid>li.unavailable>p{color:var(--color-ink);font-weight:600}.fallback{font-size:2rem;font-weight:700}
.add{display:flex;align-items:end;flex-wrap:wrap;gap:var(--space-2)}.add label{display:grid;gap:var(--space-1);margin:0}.menu-header,.page-header{display:flex;align-items:center;justify-content:space-between;flex-wrap:nowrap;gap:var(--space-2);padding-block:var(--space-2)}.menu-header h1,.page-header h1{margin:0}.brand{font-size:var(--font-size-large);font-weight:750}.customer-nav{display:flex;flex-wrap:nowrap;align-items:center;gap:var(--space-2)}
.customer-nav>a:not(.cart-link){display:inline-flex;min-height:44px;align-items:center;justify-content:center;padding:var(--space-2) var(--space-3);border-radius:var(--radius-control);color:var(--color-accent);font-weight:650}.cart-link{position:relative;display:inline-flex;width:44px;height:44px;min-width:44px;align-items:center;justify-content:center;border:var(--border-width) solid var(--color-accent);border-radius:var(--radius-control);background:var(--color-accent);color:#fff}.cart-link:hover{background:var(--color-accent-hover);color:#fff}.cart-link svg{width:24px;height:24px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:2}.cart-badge{position:absolute;top:-.4rem;right:-.4rem;display:grid;min-width:1.25rem;height:1.25rem;padding-inline:.2rem;place-items:center;border:2px solid var(--color-page);border-radius:999px;background:var(--color-ink);color:#fff;font-size:.7rem;font-weight:750;line-height:1}.cart-badge[hidden]{display:none}
#items>li,#categories>li{min-width:0;margin-block:var(--space-3);padding:var(--space-3);border:var(--border-width) solid var(--color-border);border-radius:var(--radius-control);background:var(--color-surface);overflow-wrap:anywhere}#items button,#categories button{margin:var(--space-1)}
#items.cart-list>li{display:grid;grid-template-columns:minmax(0, 1fr) auto;align-items:center;gap:var(--space-3)}#items.cart-list>li>div{min-width:0}#items.cart-list>li>div:first-child strong,#items.cart-list>li>div:first-child p{overflow-wrap:break-word;word-break:normal}#items.cart-list>li>div:first-child strong{display:block}#items.cart-list>li>div:last-child{display:flex;align-items:center;flex-wrap:wrap;gap:var(--space-2)}#items.cart-list label{margin:0}#items.cart-list input{width:6rem}#items{padding:0;list-style:none}#total{font-size:var(--font-size-large);font-weight:700}
@media (max-width: 40rem){body{width:min(100% - 1.25rem,var(--content-width));padding-bottom:var(--space-6)}#items.cart-list>li{grid-template-columns: minmax(0, 1fr); align-items: stretch;}#items.cart-list>li>div:last-child{justify-content:flex-start}}
@media (prefers-reduced-motion: reduce){*,*::before,*::after{scroll-behavior:auto!important;animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}
`;

export interface CartBadge {
  total: number;
  count: string;
  accessibleName: string;
  hidden: boolean;
}

export function cartBadge(lines: readonly { quantity: number }[]): CartBadge {
  const total = lines.reduce((sum, line) => sum + line.quantity, 0);
  const quantity = total === 1 ? "1 item" : `${total} items`;
  return { total, count: total > 99 ? "99+" : String(total), accessibleName: `View cart, ${quantity}`, hidden: total === 0 };
}

export function customerHeader(active: "menu" | "cart" | "order-status"): string {
  return `<span class="brand">Mavis</span>
      <nav class="customer-nav" aria-label="Customer navigation">
        <a href="/menu"${active === "menu" ? ' aria-current="page"' : ""}>Menu</a>
        <a href="/order-status"${active === "order-status" ? ' aria-current="page"' : ""}>Order status</a>
        <a class="cart-link" id="cartLink" href="/cart" aria-label="View cart, 0 items"${active === "cart" ? ' aria-current="page"' : ""}>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 4h2l2.2 11.1a2 2 0 0 0 2 1.6h8.9a2 2 0 0 0 2-1.6L22 8H6"/><circle cx="10" cy="20" r="1"/><circle cx="18" cy="20" r="1"/></svg>
          <span class="cart-badge" id="cartBadge" aria-hidden="true" hidden>0</span>
        </a>
      </nav>`;
}

export function pageStyleTag(): string {
  return `<style>${PAGE_STYLES}</style>`;
}
