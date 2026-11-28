import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/connection.js';
import {
  createFoodItem,
  createCategory,
  insertOrderWithLines,
  getOrderLines,
  getOrder,
  updateOrderStatus,
  softDeleteFoodItem,
} from '../src/db/repositories.js';

function setup() {
  const db = openDatabase(':memory:');
  const item = createFoodItem(db, { name: 'Jollof', pricePence: 850 });
  const other = createFoodItem(db, { name: 'Plantain', pricePence: 400 });
  const base = { customerName: 'Ann', phone: '07000000000', fulfilmentMethod: 'collection' };
  const orderA = insertOrderWithLines(db, { ...base, orderNumber: 'A' }, [{ foodItemId: item.id, quantity: 2 }]);
  const orderB = insertOrderWithLines(db, { ...base, orderNumber: 'B' }, [{ foodItemId: other.id, quantity: 1 }]);
  const lineA = getOrderLines(db, orderA.id)[0];
  return { db, item, other, orderA, orderB, lineA };
}

test('an existing order line cannot be reassigned to another order', () => {
  const { db, orderA, orderB, lineA } = setup();
  assert.throws(
    () => db.prepare('UPDATE order_line SET order_id = ? WHERE id = ?').run(orderB.id, lineA.id),
    /immutable/
  );
  assert.equal(getOrderLines(db, orderA.id).length, 1);
  assert.equal(getOrderLines(db, orderB.id).length, 1);
  db.close();
});

test('order line snapshot fields, quantity and food item cannot be changed', () => {
  const { db, other, lineA } = setup();
  const stmts = [
    ['UPDATE order_line SET item_name_snapshot = ? WHERE id = ?', 'Changed'],
    ['UPDATE order_line SET unit_price_pence_snapshot = ? WHERE id = ?', 1],
    ['UPDATE order_line SET quantity = ? WHERE id = ?', 99],
    ['UPDATE order_line SET food_item_id = ? WHERE id = ?', other.id],
    ['UPDATE order_line SET id = ? WHERE id = ?', 12345],
  ];
  for (const [sql, value] of stmts) {
    assert.throws(() => db.prepare(sql).run(value, lineA.id), /immutable/, sql);
  }
  const after = getOrderLines(db, lineA.order_id)[0];
  assert.deepEqual(after, lineA);
  db.close();
});

test('a no-op update of an order line is allowed', () => {
  const { db, lineA } = setup();
  db.prepare('UPDATE order_line SET quantity = quantity WHERE id = ?').run(lineA.id);
  assert.deepEqual(getOrderLines(db, lineA.order_id)[0], lineA);
  db.close();
});

test('order lines and orders cannot be deleted', () => {
  const { db, orderA, lineA } = setup();
  assert.throws(() => db.prepare('DELETE FROM order_line WHERE id = ?').run(lineA.id), /cannot be deleted/);
  assert.throws(() => db.prepare('DELETE FROM customer_order WHERE id = ?').run(orderA.id), /cannot be deleted/);
  assert.equal(getOrderLines(db, orderA.id).length, 1);
  db.close();
});

test('food items cannot be hard-deleted, referenced or not', () => {
  const { db, item } = setup();
  const unreferenced = createFoodItem(db, { name: 'Unused', pricePence: 100 });
  assert.throws(() => db.prepare('DELETE FROM food_item WHERE id = ?').run(item.id), /hard-deleted/);
  assert.throws(() => db.prepare('DELETE FROM food_item WHERE id = ?').run(unreferenced.id), /hard-deleted/);
  assert.throws(() => db.prepare('DELETE FROM food_item').run(), /hard-deleted/);
  db.close();
});

test('categories in use cannot be deleted (RESTRICT)', () => {
  const db = openDatabase(':memory:');
  const cat = createCategory(db, { name: 'Mains' });
  createFoodItem(db, { name: 'Jollof', pricePence: 850, categoryId: cat.id });
  assert.throws(() => db.prepare('DELETE FROM category WHERE id = ?').run(cat.id), /FOREIGN KEY/);
  db.close();
});

test('soft-deleted items keep history and order status can still change', () => {
  const { db, item, orderA } = setup();
  softDeleteFoodItem(db, item.id);
  const updated = updateOrderStatus(db, orderA.id, 'Declined');
  assert.equal(updated.status, 'Declined');
  assert.equal(getOrder(db, orderA.id).status, 'Declined');
  assert.equal(getOrderLines(db, orderA.id)[0].item_name_snapshot, 'Jollof');
  db.close();
});
