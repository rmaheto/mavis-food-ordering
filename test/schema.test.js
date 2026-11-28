import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/connection.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  createCategory,
  createFoodItem,
  getFoodItem,
  insertOrderWithLines,
  getOrderLines,
  getOrder,
  updateOrderStatus,
  setFoodItemAvailability,
  softDeleteFoodItem,
  updateFoodItem,
  getSettings,
  setAcceptingOrders,
  createAdminUser,
  getAdminUserByUsername,
} from '../src/db/repositories.js';

function freshDb() {
  return openDatabase(':memory:');
}

function rawOrder(db, orderNumber, overrides = {}) {
  const o = {
    order_number: orderNumber,
    customer_name: 'Ann',
    phone: '07000000000',
    fulfilment_method: 'collection',
    delivery_address_line: null,
    delivery_town_city: null,
    delivery_postcode: null,
    ...overrides,
  };
  return db
    .prepare(
      `INSERT INTO customer_order
         (order_number, customer_name, phone, fulfilment_method,
          delivery_address_line, delivery_town_city, delivery_postcode
          ${o.status ? ', status' : ''})
       VALUES (@order_number, @customer_name, @phone, @fulfilment_method,
          @delivery_address_line, @delivery_town_city, @delivery_postcode
          ${o.status ? ', @status' : ''})`
    )
    .run(o);
}

test('migrations create all six entity tables and are idempotent', () => {
  const db = freshDb();
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  for (const t of ['category', 'food_item', 'customer_order', 'order_line', 'admin_user', 'settings']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  const before = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n;
  assert.ok(before >= 1);
  const applied = runMigrations(db);
  assert.deepEqual(applied, []);
  const after = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get().n;
  assert.equal(after, before);
  db.close();
});

test('connection helper enables foreign keys', () => {
  const db = freshDb();
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
  assert.throws(() =>
    db
      .prepare('INSERT INTO order_line (order_id, food_item_id, item_name_snapshot, unit_price_pence_snapshot, quantity) VALUES (999, 999, ?, 1, 1)')
      .run('x')
  );
  db.close();
});

test('order status accepts only the six D-9 values and defaults to Pending Acceptance', () => {
  const db = freshDb();
  rawOrder(db, 'N-1');
  assert.equal(db.prepare("SELECT status FROM customer_order WHERE order_number = 'N-1'").get().status, 'Pending Acceptance');
  const valid = ['Pending Acceptance', 'Confirmed', 'Preparing', 'Ready', 'Completed', 'Declined'];
  valid.forEach((s, i) => rawOrder(db, `S-${i}`, { status: s }));
  assert.throws(() => rawOrder(db, 'BAD', { status: 'Shipped' }), /CHECK/);
  db.close();
});

test('delivery orders need address line, town/city and postcode; collection does not', () => {
  const db = freshDb();
  rawOrder(db, 'C-1');
  const full = {
    fulfilment_method: 'delivery',
    delivery_address_line: '1 High St',
    delivery_town_city: 'London',
    delivery_postcode: 'N1 1AA',
  };
  rawOrder(db, 'D-OK', full);
  assert.throws(() => rawOrder(db, 'D-1', { ...full, delivery_address_line: null }), /CHECK/);
  assert.throws(() => rawOrder(db, 'D-2', { ...full, delivery_town_city: null }), /CHECK/);
  assert.throws(() => rawOrder(db, 'D-3', { ...full, delivery_postcode: null }), /CHECK/);
  assert.throws(() => rawOrder(db, 'D-4', { ...full, delivery_postcode: '  ' }), /CHECK/);
  assert.throws(() => rawOrder(db, 'X-1', { fulfilment_method: 'teleport' }), /CHECK/);
  db.close();
});

test('order lines keep their snapshot when the menu item changes', () => {
  const db = freshDb();
  const cat = createCategory(db, { name: 'Mains' });
  const item = createFoodItem(db, { name: 'Jollof', pricePence: 850, categoryId: cat.id });
  const order = insertOrderWithLines(
    db,
    { orderNumber: 'A-1', customerName: 'Ann', phone: '07000000000', fulfilmentMethod: 'collection' },
    [{ foodItemId: item.id, quantity: 2 }]
  );
  assert.equal(order.total_pence, 1700);

  updateFoodItem(db, item.id, { name: 'Jollof Rice', pricePence: 999 });
  let line = getOrderLines(db, order.id)[0];
  assert.equal(line.item_name_snapshot, 'Jollof');
  assert.equal(line.unit_price_pence_snapshot, 850);
  assert.equal(line.quantity, 2);

  setFoodItemAvailability(db, item.id, false);
  softDeleteFoodItem(db, item.id);
  line = getOrderLines(db, order.id)[0];
  assert.equal(line.item_name_snapshot, 'Jollof');
  assert.equal(line.unit_price_pence_snapshot, 850);

  const retired = getFoodItem(db, item.id);
  assert.equal(retired.is_available, 0);
  assert.ok(retired.deleted_at);
  db.close();
});

test('insertOrderWithLines is atomic when a line is invalid', () => {
  const db = freshDb();
  const item = createFoodItem(db, { name: 'Rice', pricePence: 300 });
  assert.throws(() =>
    insertOrderWithLines(
      db,
      { orderNumber: 'ATOM', customerName: 'Ann', phone: '1', fulfilmentMethod: 'collection' },
      [{ foodItemId: item.id, quantity: 1 }, { foodItemId: 9999, quantity: 1 }]
    )
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customer_order').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM order_line').get().n, 0);
  db.close();
});

test('quantity must be positive and price non-negative', () => {
  const db = freshDb();
  const item = createFoodItem(db, { name: 'Rice', pricePence: 300 });
  assert.throws(() =>
    insertOrderWithLines(
      db,
      { orderNumber: 'Q-1', customerName: 'Ann', phone: '1', fulfilmentMethod: 'collection' },
      [{ foodItemId: item.id, quantity: 0 }]
    )
  );
  assert.throws(() => createFoodItem(db, { name: 'Neg', pricePence: -1 }));
  db.close();
});

test('order status can still be updated', () => {
  const db = freshDb();
  const item = createFoodItem(db, { name: 'Rice', pricePence: 300 });
  const order = insertOrderWithLines(
    db,
    { orderNumber: 'U-1', customerName: 'Ann', phone: '1', fulfilmentMethod: 'collection' },
    [{ foodItemId: item.id, quantity: 1 }]
  );
  updateOrderStatus(db, order.id, 'Confirmed');
  assert.equal(getOrder(db, order.id).status, 'Confirmed');
  db.close();
});

test('settings table is a single row', () => {
  const db = freshDb();
  assert.equal(getSettings(db).accepting_orders, 1);
  assert.throws(() => db.prepare('INSERT INTO settings (id) VALUES (2)').run(), /CHECK/);
  assert.throws(() => db.prepare('INSERT INTO settings (id) VALUES (1)').run());
  setAcceptingOrders(db, false);
  assert.equal(getSettings(db).accepting_orders, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settings').get().n, 1);
  db.close();
});

test('category names and admin usernames are unique', () => {
  const db = freshDb();
  createCategory(db, { name: 'Drinks' });
  assert.throws(() => createCategory(db, { name: 'Drinks' }), /UNIQUE/);
  createAdminUser(db, { username: 'mavis', passwordHash: 'hash' });
  assert.equal(getAdminUserByUsername(db, 'mavis').password_hash, 'hash');
  assert.throws(() => createAdminUser(db, { username: 'mavis', passwordHash: 'h2' }), /UNIQUE/);
  db.close();
});

test('runMigrations is exported and works on a bare database', async () => {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  const applied = runMigrations(db);
  assert.ok(applied.length >= 1);
  db.close();
});
