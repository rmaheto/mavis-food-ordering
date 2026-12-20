import type { IncomingMessage, ServerResponse } from "node:http";
import { routeKey } from "./http.ts";
import type { Routes } from "./http.ts";

export interface MenuDatabase {
  queryRows(text: string, values?: readonly unknown[]): Promise<unknown[]>;
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Menu management</title>
<style>body{font:16px system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#222}label{display:block;margin:.7rem 0}input,textarea,select,button{font:inherit;padding:.45rem}input,textarea,select{max-width:100%;box-sizing:border-box}textarea{width:100%;min-height:4rem}section{border-top:1px solid #bbb;padding:1rem 0}li{margin:.7rem 0}.muted{color:#555}#message{min-height:1.5em}</style></head>
<body><main><h1>Menu management</h1><p class="muted">Manage food, availability and flat menu categories. Changes to the current menu do not change past orders.</p>
<p id="message" role="status" aria-live="polite"></p>
<section id="login"><h2>Administrator sign in</h2><form id="loginForm"><label>Email <input name="email" type="email" autocomplete="username" required maxlength="320"></label><label>Password <input name="password" type="password" autocomplete="current-password" required maxlength="1024"></label><button>Sign in</button></form></section>
<div id="management" hidden><button id="signout" type="button">Sign out</button>
<section><h2>Categories</h2><form id="categoryForm"><label>New category name <input name="name" required maxlength="100"></label><button>Add category</button></form><ol id="categories"></ol><p class="muted">Use move up and move down to change the category order.</p></section>
<section><h2 id="itemHeading">Add food item</h2><form id="itemForm"><input name="id" type="hidden"><label>Name <input name="name" required maxlength="200"></label><label>Description <textarea name="description" maxlength="2000"></textarea></label><label>Ingredients <textarea name="ingredients" maxlength="4000"></textarea></label><label>Price (£) <input name="price" inputmode="decimal" placeholder="e.g. 8.50" required></label><label>Category <select name="categoryId" required></select></label><label><input name="available" type="checkbox" checked> Available to order</label><button id="saveItem">Save item</button><button id="cancelEdit" type="button" hidden>Cancel edit</button></form></section>
<section><h2>Food items</h2><ul id="items"></ul></section></div></main>
<script>
(() => {
 const $=id=>document.getElementById(id), msg=$('message'); let csrf='', categories=[], items=[];
 async function api(path,method='GET',body){const headers={};if(body!==undefined){headers['content-type']='application/json';headers['x-csrf-token']=csrf;}const response=await fetch(path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});let data={};try{data=await response.json()}catch{}if(!response.ok)throw new Error(response.status===401?'Please sign in again.':'The request could not be completed. Check the details and try again.');return data;}
 function message(text){msg.textContent=text;}
 function button(text,fn){const b=document.createElement('button');b.type='button';b.textContent=text;b.addEventListener('click',fn);return b;}
 async function refresh(){const data=await api('/admin/api/menu');categories=data.categories;items=data.items;draw();}
 function draw(){const list=$('categories');list.replaceChildren();for(let i=0;i<categories.length;i++){const c=categories[i],li=document.createElement('li');li.append(document.createTextNode(c.name+' '));li.append(button('Rename',async()=>{const name=prompt('Category name',c.name);if(name===null)return;try{await api('/admin/api/menu/categories/rename','POST',{id:c.id,name});await refresh();message('Category renamed.');}catch(e){message(e.message);}}));if(i>0)li.append(button('Move up',()=>move(i,-1)));if(i<categories.length-1)li.append(button('Move down',()=>move(i,1)));list.append(li);}
 const select=$('itemForm').elements.categoryId, current=select.value;select.replaceChildren();const blank=document.createElement('option');blank.value='';blank.textContent='Choose a category';select.append(blank);for(const c of categories){const o=document.createElement('option');o.value=c.id;o.textContent=c.name;select.append(o);}if(categories.some(c=>c.id===current))select.value=current;
 const itemList=$('items');itemList.replaceChildren();for(const item of items){const li=document.createElement('li'),title=document.createElement('strong');title.textContent=item.name+' — £'+(item.pricePence/100).toFixed(2);li.append(title,document.createTextNode(' · '+(item.categoryName||'Uncategorised')+' · '+(item.available?'Available':'Unavailable')));if(item.description){const p=document.createElement('p');p.textContent=item.description;li.append(p);}li.append(button('Edit',()=>edit(item)),button(item.available?'Mark unavailable':'Mark available',async()=>{try{await api('/admin/api/menu/items','POST',{id:item.id,available:!item.available});await refresh();message('Availability updated. Past orders are unchanged.');}catch(e){message(e.message);}}));itemList.append(li);}}
 async function move(index,delta){const next=categories.map(c=>c.id);[next[index],next[index+delta]]=[next[index+delta],next[index]];try{await api('/admin/api/menu/categories/reorder','POST',{categoryIds:next});await refresh();message('Category order saved.');}catch(e){message(e.message);}}
 function edit(item){const f=$('itemForm');f.elements.id.value=item.id;f.elements.name.value=item.name;f.elements.description.value=item.description||'';f.elements.ingredients.value=item.ingredients||'';f.elements.price.value=(item.pricePence/100).toFixed(2);f.elements.categoryId.value=item.categoryId;f.elements.available.checked=item.available;$('itemHeading').textContent='Edit food item';$('cancelEdit').hidden=false;f.scrollIntoView({behavior:'smooth'});}
 function reset(){const f=$('itemForm');f.reset();f.elements.id.value='';f.elements.available.checked=true;$('itemHeading').textContent='Add food item';$('cancelEdit').hidden=true;}
 $('loginForm').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;try{const result=await fetch('/admin/api/sign-in',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:f.elements.email.value,password:f.elements.password.value})});if(!result.ok)throw new Error('Sign in failed. Check your email and password.');csrf=(await result.json()).csrfToken;$('login').hidden=true;$('management').hidden=false;await refresh();message('Signed in.');}catch(err){message(err.message);}});
 $('signout').addEventListener('click',async()=>{try{await api('/admin/api/sign-out','POST',{});}catch{}csrf='';$('management').hidden=true;$('login').hidden=false;message('Signed out.');});
 $('categoryForm').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;try{await api('/admin/api/menu/categories','POST',{name:f.elements.name.value});f.reset();await refresh();message('Category created.');}catch(err){message(err.message);}});
 $('itemForm').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;const body={id:f.elements.id.value||undefined,name:f.elements.name.value,description:f.elements.description.value,ingredients:f.elements.ingredients.value,price:f.elements.price.value,categoryId:f.elements.categoryId.value,available:f.elements.available.checked};try{await api('/admin/api/menu/items','POST',body);reset();await refresh();message('Food item saved.');}catch(err){message(err.message);}});
 $('cancelEdit').addEventListener('click',reset);
})();
</script></body></html>`;

function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return char;
    }
  });
}

function thumbnailUrl(base: string | undefined, reference: unknown): string | undefined {
  if (base === undefined || typeof reference !== "string" || reference.length === 0 || reference.length > 2048) return undefined;
  if (reference.startsWith("/") || reference.includes("\\") || /[\u0000-\u001f\u007f]/.test(reference)) return undefined;
  const segments = reference.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return undefined;
  return `${base}/${segments.map(encodeURIComponent).join("/")}`;
}

function publicPage(categories: Record<string, unknown>[], items: Record<string, unknown>[], imageBaseUrl?: string): string {
  const groups = new Map<string, { title: string; items: Record<string, unknown>[] }>();
  for (const category of categories) {
    const key = String(category["id"]);
    groups.set(key, { title: String(category["name"] ?? ""), items: [] });
  }
  const uncategorised: { title: string; items: Record<string, unknown>[] } = { title: "Uncategorised", items: [] };
  for (const item of items) {
    const key = item["category_id"] === null || item["category_id"] === undefined ? "" : String(item["category_id"]);
    (groups.get(key) ?? uncategorised).items.push(item);
  }
  if (uncategorised.items.length > 0) groups.set("__uncategorised__", uncategorised);
  const sections = [...groups.values()].map((group) => {
    const cards = group.items.map((item) => {
      const name = escapeHtml(item["name"]);
      const pence = Number(item["price_pence"]);
      const price = Number.isSafeInteger(pence) && pence >= 0 ? `£${(pence / 100).toFixed(2)}` : "Price unavailable";
      const available = item["is_available"] === true;
      const image = thumbnailUrl(imageBaseUrl, item["thumbnail_ref"]);
      const picture = image === undefined
        ? '<div class="thumbnail fallback" aria-label="Image unavailable">Image unavailable</div>'
        : `<img class="thumbnail" src="${escapeHtml(image)}" alt="${name}" loading="lazy" decoding="async">`;
      return `<li class="item"><div class="picture">${picture}</div><div class="details"><h3>${name}</h3><p class="price">${price}</p><p class="availability ${available ? "available" : "unavailable"}">${available ? "Available" : "Unavailable"}</p></div></li>`;
    }).join("");
    return `<section class="category"><h2>${escapeHtml(group.title)}</h2>${cards ? `<ul class="items">${cards}</ul>` : '<p class="empty">No items in this category yet.</p>'}</section>`;
  }).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="Browse the current food menu."><title>Menu</title><style>
*{box-sizing:border-box}html{overflow-x:hidden}body{margin:0;color:#25221f;background:#fff;font:16px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}main{width:min(100% - 2rem,64rem);margin:0 auto;padding:1rem 0 3rem}h1{font-size:clamp(2rem,7vw,3rem);line-height:1.1;margin:1.5rem 0}.category{border-top:1px solid #ddd;padding:1rem 0}.category h2{font-size:1.5rem;margin:.25rem 0 1rem}.items{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:1rem}.item{min-width:0;display:flex;gap:1rem;align-items:center;border:1px solid #ddd;border-radius:.75rem;padding:.75rem}.picture{flex:0 0 clamp(5rem,24vw,8rem);width:clamp(5rem,24vw,8rem)}.thumbnail{display:block;width:100%;aspect-ratio:1;object-fit:cover;border-radius:.5rem;background:#f2f0ed}.fallback{display:grid;place-items:center;text-align:center;padding:.4rem;color:#555;font-size:.85rem}.details{min-width:0;overflow-wrap:anywhere}.details h3{font-size:1.1rem;line-height:1.25;margin:0 0 .35rem}.details p{margin:.2rem 0}.price{font-weight:700}.availability{font-weight:600}.available{color:#176b36}.unavailable{color:#8a2525}.empty{color:#555}@media(max-width:360px){main{width:calc(100% - 1.25rem)}.item{gap:.65rem;padding:.6rem}}
</style></head><body><main><h1>Our menu</h1>${sections || '<p>The menu is currently empty.</p>'}</main></body></html>`;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > 16384) return undefined;
    chunks.push(bytes);
  }
  try { return record(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { return undefined; }
}

function text(value: unknown, max: number, required = false): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  if (normalized.length > max || (required && normalized.length === 0)) return undefined;
  return normalized;
}

function id(value: unknown): string | undefined {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return undefined;
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const str = String(value);
  return /^[1-9][0-9]{0,18}$/.test(str) ? str : undefined;
}

export function poundsToPence(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const input = String(value).trim();
  if (!/^(?:0|[1-9][0-9]{0,6})(?:\.[0-9]{1,2})?$/.test(input)) return undefined;
  const [pounds, fraction = ""] = input.split(".");
  const result = Number(pounds) * 100 + Number((fraction + "00").slice(0, 2));
  return Number.isSafeInteger(result) ? result : undefined;
}

function sendBadRequest(res: ServerResponse): void { sendJson(res, 400, { error: "invalid_request" }); }

async function getMenu(database: MenuDatabase, _req: IncomingMessage, res: ServerResponse): Promise<void> {
  const [categoryRows, itemRows] = await Promise.all([
    database.queryRows("SELECT id, name, sort_order FROM categories ORDER BY sort_order, id"),
    database.queryRows("SELECT m.id, m.category_id, m.name, m.description, m.ingredients, m.price_pence, m.is_available, c.name AS category_name FROM menu_items m LEFT JOIN categories c ON c.id = m.category_id ORDER BY c.sort_order NULLS LAST, c.id NULLS LAST, m.name, m.id"),
  ]);
  const categories = categoryRows.map((value) => { const row = record(value) ?? {}; return { id: String(row["id"]), name: row["name"], sortOrder: row["sort_order"] }; });
  const items = itemRows.map((value) => { const row = record(value) ?? {}; return { id: String(row["id"]), categoryId: row["category_id"] === null ? null : String(row["category_id"]), categoryName: row["category_name"] ?? "Uncategorised", name: row["name"], description: row["description"], ingredients: row["ingredients"], pricePence: row["price_pence"], available: row["is_available"] }; });
  sendJson(res, 200, { categories, items });
}

async function getPublicMenu(database: MenuDatabase, imageBaseUrl: string | undefined, res: ServerResponse): Promise<void> {
  const [categoryRows, itemRows] = await Promise.all([
    database.queryRows("SELECT id, name, sort_order FROM categories ORDER BY sort_order, id"),
    database.queryRows("SELECT m.id, m.category_id, m.name, m.price_pence, m.is_available, m.thumbnail_ref FROM menu_items m LEFT JOIN categories c ON c.id = m.category_id ORDER BY c.sort_order NULLS LAST, c.id NULLS LAST, m.name, m.id"),
  ]);
  const headers: Record<string, unknown>[] = categoryRows.map((row) => record(row) ?? {});
  const items: Record<string, unknown>[] = itemRows.map((row) => record(row) ?? {});
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
  res.end(publicPage(headers, items, imageBaseUrl));
}

async function saveItem(database: MenuDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  if (body === undefined) return sendBadRequest(res);
  if (Object.keys(body).length === 2 && Object.hasOwn(body, "id") && Object.hasOwn(body, "available")) {
    const itemId = id(body["id"]);
    if (itemId === undefined || typeof body["available"] !== "boolean") return sendBadRequest(res);
    const rows = await database.queryRows("UPDATE menu_items SET is_available = $1 WHERE id = $2 RETURNING id", [body["available"], itemId]);
    if (rows.length === 0) { sendJson(res, 404, { error: "not_found" }); return; }
    sendJson(res, 200, { id: itemId });
    return;
  }
  const name = text(body["name"], 200, true), description = text(body["description"] ?? "", 2000), ingredients = text(body["ingredients"] ?? "", 4000);
  const categoryId = id(body["categoryId"]), pricePence = poundsToPence(body["price"]);
  const itemId = body["id"] === undefined || body["id"] === "" ? undefined : id(body["id"]);
  if (name === undefined || description === undefined || ingredients === undefined || categoryId === undefined || pricePence === undefined || (body["id"] !== undefined && body["id"] !== "" && itemId === undefined) || (body["available"] !== undefined && typeof body["available"] !== "boolean")) return sendBadRequest(res);
  const category = await database.queryRows("SELECT id FROM categories WHERE id = $1", [categoryId]);
  if (category.length === 0) return sendBadRequest(res);
  const available = body["available"] ?? true;
  if (itemId === undefined) {
    const rows = await database.queryRows("INSERT INTO menu_items (category_id, name, description, ingredients, price_pence, is_available) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [categoryId, name, description || null, ingredients || null, pricePence, available]);
    sendJson(res, 201, { id: String((record(rows[0]) ?? {})["id"]) });
    return;
  }
  const rows = await database.queryRows("UPDATE menu_items SET category_id = $1, name = $2, description = $3, ingredients = $4, price_pence = $5, is_available = $6, updated_at = now() WHERE id = $7 RETURNING id", [categoryId, name, description || null, ingredients || null, pricePence, available, itemId]);
  if (rows.length === 0) { sendJson(res, 404, { error: "not_found" }); return; }
  sendJson(res, 200, { id: itemId });
}

async function createCategory(database: MenuDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req), name = text(body?.["name"], 100, true);
  if (name === undefined) return sendBadRequest(res);
  const rows = await database.queryRows("INSERT INTO categories (name, sort_order) VALUES ($1, COALESCE((SELECT MAX(sort_order) + 1 FROM categories), 0)) ON CONFLICT (lower(name)) DO NOTHING RETURNING id, name, sort_order", [name]);
  if (rows.length === 0) { sendJson(res, 409, { error: "conflict" }); return; }
  const result = record(rows[0]) ?? {};
  sendJson(res, 201, { id: String(result["id"]), name: result["name"], sortOrder: result["sort_order"] });
}

async function renameCategory(database: MenuDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req), categoryId = id(body?.["id"]), name = text(body?.["name"], 100, true);
  if (categoryId === undefined || name === undefined) return sendBadRequest(res);
  const rows = await database.queryRows("UPDATE categories SET name = $1, updated_at = now() WHERE id = $2 AND NOT EXISTS (SELECT 1 FROM categories WHERE lower(name) = lower($1) AND id <> $2) RETURNING id", [name, categoryId]);
  if (rows.length === 0) {
    const exists = await database.queryRows("SELECT id FROM categories WHERE id = $1", [categoryId]);
    sendJson(res, exists.length === 0 ? 404 : 409, { error: exists.length === 0 ? "not_found" : "conflict" });
    return;
  }
  sendJson(res, 200, { id: categoryId, name });
}

async function reorderCategories(database: MenuDatabase, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req), raw = body?.["categoryIds"];
  if (!Array.isArray(raw) || raw.length > 500) return sendBadRequest(res);
  const ids: string[] = [];
  for (const value of raw) { const parsed = id(value); if (parsed === undefined) return sendBadRequest(res); ids.push(parsed); }
  if (new Set(ids).size !== ids.length) return sendBadRequest(res);
  const existing = await database.queryRows("SELECT id FROM categories ORDER BY id");
  const currentIds = existing.map((value) => String((record(value) ?? {})["id"]));
  if (currentIds.length !== ids.length || currentIds.some((value) => !ids.includes(value))) return sendBadRequest(res);
  const updated = await database.queryRows("UPDATE categories AS c SET sort_order = ordered.position - 1, updated_at = now() FROM unnest($1::bigint[]) WITH ORDINALITY AS ordered(id, position) WHERE c.id = ordered.id RETURNING c.id", [ids]);
  if (updated.length !== ids.length) return sendBadRequest(res);
  sendJson(res, 200, { status: "updated" });
}

export function createMenuRoutes(database: MenuDatabase, imageBaseUrl?: string): Routes {
  const routes: Routes = new Map();
  routes.set(routeKey("GET", "/menu"), (_req, res) => getPublicMenu(database, imageBaseUrl, res));
  routes.set(routeKey("GET", "/admin"), (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(PAGE);
  });
  routes.set(routeKey("GET", "/admin/api/menu"), (req, res) => getMenu(database, req, res));
  routes.set(routeKey("POST", "/admin/api/menu/items"), (req, res) => saveItem(database, req, res));
  routes.set(routeKey("POST", "/admin/api/menu/categories"), (req, res) => createCategory(database, req, res));
  routes.set(routeKey("POST", "/admin/api/menu/categories/rename"), (req, res) => renameCategory(database, req, res));
  routes.set(routeKey("POST", "/admin/api/menu/categories/reorder"), (req, res) => reorderCategories(database, req, res));
  return routes;
}
