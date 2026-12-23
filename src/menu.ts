import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";
import { MAX_CART_LINES } from "./cart.ts";
import { customerHeader, pageStyleTag } from "./page-styles.ts";

export interface MenuDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Menu management</title>
  ${pageStyleTag()}
</head>
<body>
  <main>
    <h1>Menu management</h1>
    <p id="message" role="status" aria-live="polite"></p>
    <section id="login">
      <h2>Administrator sign in</h2>
      <form id="loginForm">
        <label>Email <input name="email" type="email" required></label>
        <label>Password <input name="password" type="password" required></label>
        <button>Sign in</button>
      </form>
    </section>
    <div id="management" hidden>
      <a href="/admin/orders">Orders</a>
      <button id="signout" type="button">Sign out</button>
      <section>
        <h2>Order acceptance</h2>
        <p id="orderingStatus">Checking order acceptance…</p>
        <button id="orderingToggle" type="button">Pause orders</button>
      </section>
      <section>
        <h2>Categories</h2>
        <form id="categoryForm">
          <label>New category name <input name="name" required maxlength="100"></label>
          <button>Add category</button>
        </form>
        <ol id="categories"></ol>
      </section>
      <section>
        <h2 id="itemHeading">Add food item</h2>
        <form id="itemForm">
          <input name="id" type="hidden">
          <label>Name <input name="name" required maxlength="200"></label>
          <label>Description <textarea name="description" maxlength="2000"></textarea></label>
          <label>Ingredients <textarea name="ingredients" maxlength="4000"></textarea></label>
          <label>Price (£) <input name="price" required></label>
          <label>Category <select name="categoryId" required></select></label>
          <label><input name="available" type="checkbox" checked> Available to order</label>
          <label>Food image <input name="image" type="file" accept="image/jpeg,image/png,image/webp"></label>
          <p id="currentImage" class="muted"></p>
          <button>Save item</button>
          <button id="cancelEdit" type="button" hidden>Cancel edit</button>
        </form>
      </section>
      <section>
        <h2>Food items</h2>
        <ul id="items"></ul>
      </section>
    </div>
  </main>
  <script>
    (() => {
      const $ = id => document.getElementById(id);
      let csrf = '', categories = [], items = [];
      const message = text => { $('message').textContent = text; };

      async function api(path, method = 'GET', body) {
        const headers = {};
        if (body !== undefined) {
          headers['content-type'] = 'application/json';
          headers['x-csrf-token'] = csrf;
        }
        const response = await fetch(path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        let data = {};
        try { data = await response.json(); } catch {}
        if (!response.ok) throw new Error(response.status === 401 ? 'Please sign in again.' : 'The request could not be completed. Check the details and try again.');
        return data;
      }

      function button(text, fn) {
        const element = document.createElement('button');
        element.type = 'button';
        element.textContent = text;
        element.onclick = fn;
        return element;
      }

      async function refresh() {
        const data = await api('/admin/api/menu');
        categories = data.categories;
        items = data.items;
        draw();
      }

      async function refreshOrdering() {
        const data = await api('/admin/api/ordering');
        $('orderingStatus').textContent = data.enabled ? 'Orders are currently being accepted.' : 'Orders are not currently being accepted.';
        $('orderingToggle').textContent = data.enabled ? 'Pause orders' : 'Resume orders';
      }

      async function toggleOrdering() {
        try {
          const status = await api('/admin/api/ordering');
          await api('/admin/api/ordering', 'POST', { enabled: !status.enabled });
          await refreshOrdering();
          message('Order acceptance updated.');
        } catch (error) { message(error.message); }
      }

      function draw() {
        const list = $('categories');
        list.replaceChildren();
        for (const [index, category] of categories.entries()) {
          const li = document.createElement('li');
          li.append(document.createTextNode(category.name + ' '), button('Rename', () => renameCategory(category)), button('Move up', () => moveCategory(index, -1)), button('Move down', () => moveCategory(index, 1)));
          li.querySelectorAll('button')[1].disabled = index === 0;
          li.querySelectorAll('button')[2].disabled = index === categories.length - 1;
          list.append(li);
        }
        const select = $('itemForm').elements.categoryId;
        const current = select.value;
        select.replaceChildren();
        const blank = document.createElement('option');
        blank.value = '';
        blank.textContent = 'Choose a category';
        select.append(blank);
        for (const category of categories) {
          const option = document.createElement('option');
          option.value = category.id;
          option.textContent = category.name;
          select.append(option);
        }
        if (categories.some(category => category.id === current)) select.value = current;
        const itemList = $('items');
        itemList.replaceChildren();
        for (const item of items) {
          const li = document.createElement('li');
          li.append(document.createTextNode(item.name + ' — £' + (item.pricePence / 100).toFixed(2) + ' · ' + (item.categoryName || 'Uncategorised') + ' · ' + (item.available ? 'Available' : 'Unavailable')));
          if (item.imageRef) li.append(document.createTextNode(' · Image saved'));
          li.append(button('Edit', () => edit(item)), button(item.available ? 'Mark unavailable' : 'Mark available', async () => {
            try {
              await api('/admin/api/menu/items', 'POST', { id: item.id, available: !item.available });
              await refresh();
              message('Availability updated. Past orders are unchanged.');
            } catch (error) { message(error.message); }
          }));
          itemList.append(li);
        }
      }

      async function renameCategory(category) {
        const name = prompt('Rename category', category.name);
        if (name === null) return;
        try {
          await api('/admin/api/menu/categories/rename', 'POST', { id: category.id, name });
          await refresh();
          message('Category renamed.');
        } catch (error) { message(error.message); }
      }

      async function moveCategory(index, offset) {
        const target = index + offset;
        if (target < 0 || target >= categories.length) return;
        const ids = categories.map(category => category.id);
        [ids[index], ids[target]] = [ids[target], ids[index]];
        try {
          await api('/admin/api/menu/categories/reorder', 'POST', { categoryIds: ids });
          await refresh();
          message('Category order updated.');
        } catch (error) { message(error.message); }
      }

      function edit(item) {
        const f = $('itemForm');
        f.elements.id.value = item.id;
        f.elements.name.value = item.name;
        f.elements.description.value = item.description || '';
        f.elements.ingredients.value = item.ingredients || '';
        f.elements.price.value = (item.pricePence / 100).toFixed(2);
        f.elements.categoryId.value = item.categoryId;
        f.elements.available.checked = item.available;
        $('itemHeading').textContent = 'Edit food item';
        $('currentImage').textContent = item.imageRef ? 'An image is saved. Choose another file to replace it.' : '';
        $('cancelEdit').hidden = false;
      }

      function reset() {
        const f = $('itemForm');
        f.reset();
        f.elements.id.value = '';
        f.elements.available.checked = true;
        $('itemHeading').textContent = 'Add food item';
        $('currentImage').textContent = '';
        $('cancelEdit').hidden = true;
      }

      $('orderingToggle').onclick = toggleOrdering;

      $('loginForm').onsubmit = async event => {
        event.preventDefault();
        const f = event.currentTarget;
        try {
          const response = await fetch('/admin/api/sign-in', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: f.elements.email.value, password: f.elements.password.value }),
          });
          if (!response.ok) throw Error('Sign in failed. Check your email and password.');
          csrf = (await response.json()).csrfToken;
          $('login').hidden = true;
          $('management').hidden = false;
          await refresh();
          await refreshOrdering();
          message('Signed in.');
        } catch (error) { message(error.message); }
      };

      $('signout').onclick = async () => {
        try { await api('/admin/api/sign-out', 'POST', {}); } catch {}
        csrf = '';
        $('management').hidden = true;
        $('login').hidden = false;
        message('Signed out.');
      };

      $('categoryForm').onsubmit = async event => {
        event.preventDefault();
        try {
          await api('/admin/api/menu/categories', 'POST', { name: event.currentTarget.elements.name.value });
          event.currentTarget.reset();
          await refresh();
          message('Category created.');
        } catch (error) { message(error.message); }
      };

      $('itemForm').onsubmit = async event => {
        event.preventDefault();
        const f = event.currentTarget;
        const file = f.elements.image.files[0];
        const oldId = f.elements.id.value;
        const body = {
          id: oldId || undefined,
          name: f.elements.name.value,
          description: f.elements.description.value,
          ingredients: f.elements.ingredients.value,
          price: f.elements.price.value,
          categoryId: f.elements.categoryId.value,
          available: f.elements.available.checked,
        };
        try {
          const saved = await api('/admin/api/menu/items', 'POST', body);
          f.elements.id.value=saved.id;
          if(file){const data=new FormData();data.append('itemId',saved.id);data.append('image',file);const response=await fetch('/admin/api/menu/items/image',{method:'POST',headers:{'x-csrf-token':csrf},body:data});if(!response.ok)throw Error('The image could not be saved. Choose a JPEG, PNG or WebP image up to 10 MB and try again.')}
          reset();
          await refresh();
          message(file ? 'Food item and image saved.' : 'Food item saved.');
        } catch (error) {
          message(error.message);
          await refresh().catch(() => {});
        }
      };

      $('cancelEdit').onclick = reset;
    })();
  </script>
</body>
</html>`;

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function rec(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

async function body(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += part.length;
    if (size > 16384) return undefined;
    chunks.push(part);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString());
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function str(value: unknown, max: number, required = false): string | undefined {
  if (typeof value !== 'string') return;
  const result = value.trim();
  return result.length <= max && (!required || result.length > 0) ? result : undefined;
}

function validId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const id = String(value);
  return /^[1-9][0-9]{0,18}$/.test(id) ? id : undefined;
}

export function poundsToPence(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const text = String(value).trim();
  if (!/^(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{1,2})?$/.test(text)) return;
  const [pounds, fraction = ''] = text.split('.');
  const pence = Number(pounds) * 100 + Number((fraction + '00').slice(0, 2));
  return Number.isSafeInteger(pence) ? pence : undefined;
}

async function getMenu(database: MenuDatabase, res: ServerResponse) {
  const [categories, items] = await Promise.all([
    database.queryRows('SELECT id, name, sort_order FROM categories ORDER BY sort_order, id'),
    database.queryRows('SELECT m.id, m.category_id, m.name, m.description, m.ingredients, m.price_pence, m.is_available, m.image_ref, m.thumbnail_ref, c.name AS category_name FROM menu_items m LEFT JOIN categories c ON c.id = m.category_id ORDER BY c.sort_order NULLS LAST, c.id NULLS LAST, m.name, m.id'),
  ]);
  send(res, 200, {
    categories: categories.map(value => {
      const row = rec(value);
      return { id: String(row.id), name: row.name, sortOrder: row.sort_order };
    }),
    items: items.map(value => {
      const row = rec(value);
      return {
        id: String(row.id), categoryId: row.category_id === null ? null : String(row.category_id),
        categoryName: row.category_name ?? 'Uncategorised', name: row.name, description: row.description,
        ingredients: row.ingredients, pricePence: row.price_pence, available: row.is_available,
        imageRef: row.image_ref, thumbnailRef: row.thumbnail_ref,
      };
    }),
  });
}

async function saveItem(database: MenuDatabase, req: IncomingMessage, res: ServerResponse) {
  const input = await body(req);
  if (!input) return send(res, 400, { error: 'invalid_request' });
  if (Object.keys(input).length === 2 && Object.hasOwn(input, 'id') && Object.hasOwn(input, 'available')) {
    const id = validId(input.id);
    if (!id || typeof input.available !== 'boolean') return send(res, 400, { error: 'invalid_request' });
    const rows = await database.queryRows('UPDATE menu_items SET is_available = $1 WHERE id = $2 RETURNING id', [input.available, id]);
    return rows.length ? send(res, 200, { id }) : send(res, 404, { error: 'not_found' });
  }
  const name = str(input.name, 200, true);
  const description = str(input.description ?? '', 2000);
  const ingredients = str(input.ingredients ?? '', 4000);
  const categoryId = validId(input.categoryId);
  const price = poundsToPence(input.price);
  const itemId = input.id === undefined || input.id === '' ? undefined : validId(input.id);
  if (!name || description === undefined || ingredients === undefined || !categoryId || price === undefined || (input.id !== undefined && input.id !== '' && !itemId) || (input.available !== undefined && typeof input.available !== 'boolean')) return send(res, 400, { error: 'invalid_request' });
  if ((await database.queryRows('SELECT id FROM categories WHERE id = $1', [categoryId])).length === 0) return send(res, 400, { error: 'invalid_request' });
  const available = input.available ?? true;
  if (itemId === undefined) {
    const rows = await database.queryRows('INSERT INTO menu_items (category_id, name, description, ingredients, price_pence, is_available) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id', [categoryId, name, description || null, ingredients || null, price, available]);
    return send(res, rows.length ? 201 : 409, rows.length ? { id: String(rec(rows[0]).id), name, sortOrder: rec(rows[0]).sort_order } : { error: 'conflict' });
  }
  const rows = await database.queryRows('UPDATE menu_items SET category_id = $1, name = $2, description = $3, ingredients = $4, price_pence = $5, is_available = $6, updated_at = now() WHERE id = $7 RETURNING id', [categoryId, name, description || null, ingredients || null, price, available, itemId]);
  send(res, rows.length ? 200 : 404, rows.length ? { id: itemId } : { error: 'not_found' });
}

async function category(database: MenuDatabase, req: IncomingMessage, res: ServerResponse, mode: string) {
  const input = await body(req);
  if (mode === 'create') {
    const name = str(input?.name, 100, true);
    if (!name) return send(res, 400, { error: 'invalid_request' });
    const rows = await database.queryRows('INSERT INTO categories (name, sort_order) VALUES ($1, COALESCE((SELECT MAX(sort_order) + 1 FROM categories), 0)) ON CONFLICT (lower(name)) DO NOTHING RETURNING id, name, sort_order', [name]);
    return send(res, rows.length ? 201 : 409, rows.length ? { id: String(rec(rows[0]).id), name, sortOrder: rec(rows[0]).sort_order } : { error: 'conflict' });
  }
  if (mode === 'rename') {
    const id = validId(input?.id), name = str(input?.name, 100, true);
    if (!id || !name) return send(res, 400, { error: 'invalid_request' });
    const rows = await database.queryRows('UPDATE categories SET name = $1, updated_at = now() WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM categories WHERE lower(name) = lower($1) AND id <> $2) RETURNING id', [name, id]);
    if (rows.length) return send(res, 200, { id, name });
    const exists = await database.queryRows('SELECT id FROM categories WHERE id = $1', [id]);
    return send(res, exists.length ? 409 : 404, { error: exists.length ? 'conflict' : 'not_found' });
  }
  const raw = input?.categoryIds;
  if (!Array.isArray(raw) || raw.length > 500) return send(res, 400, { error: 'invalid_request' });
  const ids = raw.map(validId);
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) return send(res, 400, { error: 'invalid_request' });
  const existing = await database.queryRows('SELECT id FROM categories ORDER BY id');
  const all = existing.map(value => String(rec(value).id));
  if (all.length !== ids.length || all.some(id => !ids.includes(id))) return send(res, 400, { error: 'invalid_request' });
  const changed = await database.queryRows('UPDATE categories AS c SET sort_order = ordered.position - 1, updated_at = now() FROM unnest($1::bigint[]) WITH ORDINALITY AS ordered(id, position) WHERE c.id = ordered.id RETURNING c.id', [ids]);
  send(res, changed.length === ids.length ? 200 : 400, { status: changed.length === ids.length ? 'updated' : 'invalid_request' });
}

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] as string));
}

function thumb(base: string | undefined, reference: unknown): string | undefined {
  if (!base || typeof reference !== 'string' || !reference || reference.startsWith('/') || reference.includes('\\') || /[?#%\u0000-\u0020\u007f]/.test(reference)) return;
  const parts = reference.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part))) return;
  return `${base.replace(/\/+$/, '')}/${parts.map(encodeURIComponent).join('/')}`;
}

async function orderingState(database: MenuDatabase): Promise<{ enabled: boolean; missing: boolean }> {
  try {
    const rows = await database.queryRows('SELECT ordering_enabled FROM ordering_status');
    if (!rows.length) return { enabled: false, missing: true };
    return { enabled: rec(rows[0]).ordering_enabled === true, missing: false };
  } catch {
    return { enabled: false, missing: false };
  }
}

async function orderingEnabled(database: MenuDatabase): Promise<boolean> {
  return (await orderingState(database)).enabled;
}

async function publicMenu(database: MenuDatabase, base: string | undefined, res: ServerResponse) {
  const [categoryRows, itemRows, ordering] = await Promise.all([
    database.queryRows('SELECT id, name, sort_order FROM categories ORDER BY sort_order, id'),
    database.queryRows('SELECT m.id, m.category_id, m.name, m.price_pence, m.is_available, m.thumbnail_ref FROM menu_items m LEFT JOIN categories c ON c.id = m.category_id ORDER BY c.sort_order NULLS LAST, c.id NULLS LAST, m.name, m.id'),
    orderingState(database),
  ]);
  const acceptsOrders = ordering.enabled;
  const categories = categoryRows.map(rec), items = itemRows.map(rec);
  const groups = categories.map(category => ({ name: category.name, items: items.filter(item => String(item.category_id) === String(category.id)) }));
  const uncategorised = items.filter(item => item.category_id === null || !groups.some(group => group.items.includes(item)));
  if (uncategorised.length) groups.push({ name: 'Uncategorised', items: uncategorised });
  const html = groups.map(group => `<section><h2>${esc(group.name)}</h2>${group.items.length ? `<ul class="menu-grid">${group.items.map(item => {
    const source = thumb(base, item.thumbnail_ref);
    const price = Number(item.price_pence);
    const id = validId(item.id);
    const available = acceptsOrders && item.is_available === true;
    const name = esc(item.name);
    const photo = source
      ? `<img width="320" height="240" src="${esc(source)}" alt="" loading="lazy">`
      : `<div class="fallback" role="img" aria-label="Thumbnail unavailable">${esc(String(item.name ?? '').slice(0, 1) || '?')}</div>`;
    return `<li class="${available ? '' : 'unavailable'}">${photo}<h3>${name}</h3><p>${Number.isSafeInteger(price) && price >= 0 ? '£' + (price / 100).toFixed(2) : 'Price unavailable'} · ${available ? 'Available' : 'Unavailable'}</p>${available && id ? `<form class="add" data-id="${id}"><label>Quantity <input name="quantity" type="number" min="1" max="99" value="1" required aria-label="Quantity for ${name}"></label><button type="submit">Add to cart</button></form>` : ''}</li>`;
  }).join('')}</ul>` : '<p class="empty">There are no items in this category yet.</p>'}</section>`).join('');
  const canAdd = acceptsOrders && items.some(item => item.is_available === true && validId(item.id));
  const showCustomerHeader = canAdd || (ordering.missing && items.some(item => validId(item.id)));
  const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Menu</title>
  ${pageStyleTag()}
</head>
<body>
  <main>
    <header class="menu-header">
      ${showCustomerHeader ? customerHeader("menu") : '<span class="brand">Mavis</span>'}
    </header>
    <h1 class="visually-hidden">Menu</h1>
    ${acceptsOrders ? '' : '<p class="status" role="status">We are not currently accepting orders.</p>'}
    <p class="status" id="message" role="status" aria-live="polite" aria-atomic="true"></p>
    ${html || '<p class="empty">There are no menu items available right now.</p>'}
  </main>
  <script>
    (() => {
      const key = 'cart-items';
      const message = document.getElementById('message');
      const limit = ${MAX_CART_LINES};
      const link = document.getElementById('cartLink');
      const badge = document.getElementById('cartBadge');

      function updateCount(lines) {
        const total = lines.reduce((sum, line) => sum + line.quantity, 0);
        const quantity = total + (total === 1 ? ' item' : ' items');
        if (badge) {
          badge.textContent = total > 99 ? '99+' : String(total);
          badge.hidden = total === 0;
        }
        if (link && typeof link.setAttribute === 'function') link.setAttribute('aria-label', 'View cart, ' + quantity);
      }

      function storedLines() {
        try {
          const stored = JSON.parse(sessionStorage.getItem(key) || '[]');
          return Array.isArray(stored) ? stored.filter(line => line && typeof line.id === 'string' && Number.isSafeInteger(line.quantity) && line.quantity > 0 && line.quantity <= 99) : [];
        } catch {
          return [];
        }
      }
      updateCount(storedLines());

      document.addEventListener('submit', event => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.matches('.add')) return;
        event.preventDefault();
        const quantity = Number(form.elements.quantity.value);
        const id = form.dataset.id;
        if (!id || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
          message.textContent = 'Enter a quantity from 1 to 99.';
          return;
        }
        try {
          const lines = storedLines().slice(0, limit);
          const found = lines.find(line => line.id === id);
          if (found) {
            if (found.quantity + quantity > 99) {
              message.textContent = 'The maximum quantity is 99.';
              return;
            }
            found.quantity += quantity;
          } else {
            if (lines.length >= limit) {
              message.textContent = 'Your cart can contain no more than 100 different items. Remove an item before adding another.';
              return;
            }
            lines.push({ id, quantity });
          }
          sessionStorage.setItem(key, JSON.stringify(lines));
          updateCount(lines);
          message.textContent = 'Added to your cart.';
        } catch {
          message.textContent = 'Cart storage is unavailable in this browser session.';
        }
      });
    })();
  </script>
</body>
</html>`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(page);
}

async function getOrdering(database: MenuDatabase, res: ServerResponse) {
  send(res, 200, { enabled: await orderingEnabled(database) });
}

async function setOrdering(database: MenuDatabase, req: IncomingMessage, res: ServerResponse) {
  const input = await body(req);
  if (!input || Object.keys(input).length !== 1 || !Object.hasOwn(input, 'enabled') || typeof input.enabled !== 'boolean') {
    return send(res, 400, { error: 'invalid_request' });
  }
  const rows = await database.queryRows('UPDATE settings SET ordering_enabled = $1 WHERE id = true RETURNING ordering_enabled', [input.enabled]);
  if (!rows.length) return send(res, 503, { error: 'unavailable' });
  send(res, 200, { enabled: rec(rows[0]).ordering_enabled === true });
}

export function createMenuRoutes(database: MenuDatabase, imageBaseUrl?: string): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey('GET', '/admin'), (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    res.end(PAGE);
  });
  routes.set(routeKey('GET', '/admin/api/menu'), (_req, res) => getMenu(database, res));
  routes.set(routeKey('GET', '/admin/api/ordering'), (_req, res) => getOrdering(database, res));
  routes.set(routeKey('POST', '/admin/api/ordering'), (req, res) => setOrdering(database, req, res));
  routes.set(routeKey('POST', '/admin/api/menu/items'), (req, res) => saveItem(database, req, res));
  routes.set(routeKey('POST', '/admin/api/menu/categories'), (req, res) => category(database, req, res, 'create'));
  routes.set(routeKey('POST', '/admin/api/menu/categories/rename'), (req, res) => category(database, req, res, 'rename'));
  routes.set(routeKey('POST', '/admin/api/menu/categories/reorder'), (req, res) => category(database, req, res, 'reorder'));
  routes.set(routeKey('GET', '/menu'), (_req, res) => publicMenu(database, imageBaseUrl, res));
  return routes;
}
