// Thin persistence functions. Each takes an open better-sqlite3 database.
// No feature logic: order-number policy and status transition rules belong elsewhere.

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

// ---- categories ----

export function createCategory(db, { name, sortOrder = 0 }) {
  const info = db
    .prepare('INSERT INTO category (name, sort_order) VALUES (?, ?)')
    .run(name, sortOrder);
  return getCategory(db, info.lastInsertRowid);
}

export function getCategory(db, id) {
  return db.prepare('SELECT * FROM category WHERE id = ?').get(id);
}

export function listCategories(db) {
  return db.prepare('SELECT * FROM category ORDER BY sort_order, name').all();
}

export function updateCategory(db, id, { name, sortOrder }) {
  db.prepare(
    'UPDATE category SET name = COALESCE(?, name), sort_order = COALESCE(?, sort_order) WHERE id = ?'
  ).run(name ?? null, sortOrder ?? null, id);
  return getCategory(db, id);
}

export function deleteCategory(db, id) {
  return db.prepare('DELETE FROM category WHERE id = ?').run(id).changes;
}

// ---- food items ----

export function createFoodItem(
  db,
  { name, description = null, ingredients = null, pricePence, isAvailable = true, imageRef = null, categoryId = null }
) {
  const info = db
    .prepare(
      `INSERT INTO food_item
         (name, description, ingredients, price_pence, is_available, image_ref, category_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(name, description, ingredients, pricePence, isAvailable ? 1 : 0, imageRef, categoryId);
  return getFoodItem(db, info.lastInsertRowid);
}

export function getFoodItem(db, id) {
  return db.prepare('SELECT * FROM food_item WHERE id = ?').get(id);
}

export function listFoodItems(db, { includeDeleted = false } = {}) {
  const where = includeDeleted ? '' : 'WHERE deleted_at IS NULL';
  return db.prepare(`SELECT * FROM food_item ${where} ORDER BY name`).all();
}

export function updateFoodItem(db, id, { name, description, ingredients, pricePence, imageRef, categoryId }) {
  db.prepare(
    `UPDATE food_item SET
       name = COALESCE(?, name),
       description = COALESCE(?, description),
       ingredients = COALESCE(?, ingredients),
       price_pence = COALESCE(?, price_pence),
       image_ref = COALESCE(?, image_ref),
       category_id = COALESCE(?, category_id),
       updated_at = ${NOW}
     WHERE id = ?`
  ).run(
    name ?? null,
    description ?? null,
    ingredients ?? null,
    pricePence ?? null,
    imageRef ?? null,
    categoryId ?? null,
    id
  );
  return getFoodItem(db, id);
}

export function setFoodItemAvailability(db, id, isAvailable) {
  db.prepare(`UPDATE food_item SET is_available = ?, updated_at = ${NOW} WHERE id = ?`).run(
    isAvailable ? 1 : 0,
    id
  );
  return getFoodItem(db, id);
}

/** Soft-delete: the row is kept so historical orders stay intact. */
export function softDeleteFoodItem(db, id) {
  db.prepare(
    `UPDATE food_item SET deleted_at = COALESCE(deleted_at, ${NOW}), is_available = 0, updated_at = ${NOW} WHERE id = ?`
  ).run(id);
  return getFoodItem(db, id);
}

// ---- orders ----

/**
 * Insert an order and its lines in one transaction. Each line copies the
 * food item's current name and price into the snapshot columns.
 * lines: [{ foodItemId, quantity }]. The caller supplies a unique order number.
 */
export function insertOrderWithLines(db, order, lines) {
  const run = db.transaction(() => {
    const getItem = db.prepare('SELECT id, name, price_pence FROM food_item WHERE id = ?');
    const resolved = lines.map((l) => {
      const item = getItem.get(l.foodItemId);
      if (!item) throw new Error(`Unknown food item ${l.foodItemId}`);
      if (!Number.isInteger(l.quantity) || l.quantity <= 0) {
        throw new Error('Line quantity must be a positive integer');
      }
      return { item, quantity: l.quantity };
    });
    const total = resolved.reduce((sum, r) => sum + r.item.price_pence * r.quantity, 0);

    const info = db
      .prepare(
        `INSERT INTO customer_order
           (order_number, customer_name, phone, email, fulfilment_method,
            delivery_address_line, delivery_town_city, delivery_postcode,
            instructions, total_pence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        order.orderNumber,
        order.customerName,
        order.phone,
        order.email ?? null,
        order.fulfilmentMethod,
        order.deliveryAddressLine ?? null,
        order.deliveryTownCity ?? null,
        order.deliveryPostcode ?? null,
        order.instructions ?? null,
        total
      );
    const orderId = Number(info.lastInsertRowid);

    const insertLine = db.prepare(
      `INSERT INTO order_line
         (order_id, food_item_id, item_name_snapshot, unit_price_pence_snapshot, quantity)
       VALUES (?, ?, ?, ?, ?)`
    );
    for (const r of resolved) {
      insertLine.run(orderId, r.item.id, r.item.name, r.item.price_pence, r.quantity);
    }
    return orderId;
  });
  return getOrder(db, run());
}

export function getOrder(db, id) {
  return db.prepare('SELECT * FROM customer_order WHERE id = ?').get(id);
}

export function getOrderByNumber(db, orderNumber) {
  return db.prepare('SELECT * FROM customer_order WHERE order_number = ?').get(orderNumber);
}

export function getOrderLines(db, orderId) {
  return db.prepare('SELECT * FROM order_line WHERE order_id = ? ORDER BY id').all(orderId);
}

/** Sets the status as given; transition rules are left to later work. */
export function updateOrderStatus(db, id, status) {
  db.prepare(`UPDATE customer_order SET status = ?, updated_at = ${NOW} WHERE id = ?`).run(status, id);
  return getOrder(db, id);
}

// ---- settings ----

export function getSettings(db) {
  return db.prepare('SELECT * FROM settings WHERE id = 1').get();
}

export function setAcceptingOrders(db, accepting) {
  db.prepare(`UPDATE settings SET accepting_orders = ?, updated_at = ${NOW} WHERE id = 1`).run(
    accepting ? 1 : 0
  );
  return getSettings(db);
}

// ---- admin users (hash only) ----

export function createAdminUser(db, { username, passwordHash }) {
  const info = db
    .prepare('INSERT INTO admin_user (username, password_hash) VALUES (?, ?)')
    .run(username, passwordHash);
  return db.prepare('SELECT * FROM admin_user WHERE id = ?').get(info.lastInsertRowid);
}

export function getAdminUserByUsername(db, username) {
  return db.prepare('SELECT * FROM admin_user WHERE username = ?').get(username);
}
