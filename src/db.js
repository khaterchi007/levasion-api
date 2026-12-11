import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS categories (
  id        TEXT PRIMARY KEY,
  name      TEXT NOT NULL,
  position  INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS items (
  id           TEXT PRIMARY KEY,
  category_id  TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  price_cents  INTEGER NOT NULL CHECK (price_cents >= 0),
  available    INTEGER NOT NULL DEFAULT 1,
  position     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  public_token  TEXT NOT NULL,
  table_number  INTEGER NOT NULL,
  status        TEXT NOT NULL DEFAULT 'new',
  note          TEXT NOT NULL DEFAULT '',
  total_cents   INTEGER NOT NULL,
  handled_by    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status, created_at);
CREATE TABLE IF NOT EXISTS users (
  email          TEXT PRIMARY KEY,
  name           TEXT NOT NULL DEFAULT '',
  role           TEXT NOT NULL CHECK (role IN ('admin', 'staff')),
  created_at     TEXT NOT NULL,
  last_login_at  TEXT
);
CREATE TABLE IF NOT EXISTS order_lines (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id          TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id           TEXT NOT NULL,
  name              TEXT NOT NULL,
  unit_price_cents  INTEGER NOT NULL,
  qty               INTEGER NOT NULL,
  note              TEXT NOT NULL DEFAULT ''
);
`;

/**
 * Cycle de vie d'une commande :
 *   new (reçue) → accepted (acceptée par un serveur = en préparation) → served (servie) → paid (payée)
 *   cancelled possible à tout moment avant le paiement.
 * Une commande payée n'est plus visible par le client (la table peut être réattribuée).
 */
export const ORDER_STATUSES = ['new', 'accepted', 'served', 'paid', 'cancelled'];
/** Commandes à suivre côté tablette : tant qu'elles ne sont ni payées ni annulées. */
export const ACTIVE_STATUSES = ['new', 'accepted', 'served'];

export function openDb(path, seedFile = new URL('../data/menu.seed.json', import.meta.url)) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // Migration : l'ancien statut « preparing » est devenu « accepted »
  db.exec("UPDATE orders SET status = 'accepted' WHERE status = 'preparing'");

  const { n } = db.prepare('SELECT COUNT(*) AS n FROM categories').get();
  if (n === 0 && seedFile) seedMenu(db, JSON.parse(readFileSync(seedFile, 'utf8')));

  return db;
}

function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function seedMenu(db, menu) {
  const insCat = db.prepare('INSERT INTO categories (id, name, position) VALUES (?, ?, ?)');
  const insItem = db.prepare(
    'INSERT INTO items (id, category_id, name, description, price_cents, available, position) VALUES (?, ?, ?, ?, ?, 1, ?)',
  );
  tx(db, () => {
    menu.categories.forEach((c, ci) => {
      insCat.run(c.id, c.name, ci);
      c.items.forEach((it, ii) => insItem.run(it.id, c.id, it.name, it.description ?? '', it.price_cents, ii));
    });
  });
}

const mapItem = (r) => ({
  id: r.id,
  categoryId: r.category_id,
  name: r.name,
  description: r.description,
  priceCents: r.price_cents,
  available: r.available === 1,
});

export function getMenu(db, { includeUnavailable = false } = {}) {
  const cats = db.prepare('SELECT * FROM categories ORDER BY position, name').all();
  const items = db
    .prepare(
      `SELECT * FROM items ${includeUnavailable ? '' : 'WHERE available = 1'} ORDER BY position, name`,
    )
    .all()
    .map(mapItem);
  return cats.map((c) => ({
    id: c.id,
    name: c.name,
    items: items.filter((i) => i.categoryId === c.id),
  }));
}

export function updateItem(db, id, patch) {
  const fields = [];
  const values = [];
  if (patch.name !== undefined) (fields.push('name = ?'), values.push(patch.name));
  if (patch.description !== undefined) (fields.push('description = ?'), values.push(patch.description));
  if (patch.priceCents !== undefined) (fields.push('price_cents = ?'), values.push(patch.priceCents));
  if (patch.available !== undefined) (fields.push('available = ?'), values.push(patch.available ? 1 : 0));
  if (fields.length) db.prepare(`UPDATE items SET ${fields.join(', ')} WHERE id = ?`).run(...values, id);
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  return row ? mapItem(row) : null;
}

export function createItem(db, { categoryId, name, description = '', priceCents }) {
  const cat = db.prepare('SELECT id FROM categories WHERE id = ?').get(categoryId);
  if (!cat) return null;
  const id = randomUUID();
  const { pos } = db
    .prepare('SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM items WHERE category_id = ?')
    .get(categoryId);
  db.prepare(
    'INSERT INTO items (id, category_id, name, description, price_cents, available, position) VALUES (?, ?, ?, ?, ?, 1, ?)',
  ).run(id, categoryId, name, description, priceCents, pos);
  return mapItem(db.prepare('SELECT * FROM items WHERE id = ?').get(id));
}

/**
 * Crée une commande. Les prix sont TOUJOURS recalculés côté serveur.
 * Retourne { order } ou { error }.
 */
export function createOrder(db, { table, lines, note = '' }) {
  const getItem = db.prepare('SELECT * FROM items WHERE id = ?');
  const resolved = [];
  for (const l of lines) {
    const item = getItem.get(l.itemId);
    if (!item) return { error: `Article inconnu : ${l.itemId}` };
    if (item.available !== 1) return { error: `« ${item.name} » n'est plus disponible` };
    resolved.push({ item, qty: l.qty, note: l.note ?? '' });
  }
  const total = resolved.reduce((s, r) => s + r.item.price_cents * r.qty, 0);
  const id = randomUUID();
  const publicToken = randomBytes(18).toString('base64url');
  const now = new Date().toISOString();

  const insLine = db.prepare(
    'INSERT INTO order_lines (order_id, item_id, name, unit_price_cents, qty, note) VALUES (?, ?, ?, ?, ?, ?)',
  );
  tx(db, () => {
    db.prepare(
      'INSERT INTO orders (id, public_token, table_number, status, note, total_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, publicToken, table, 'new', note, total, now, now);
    for (const r of resolved) insLine.run(id, r.item.id, r.item.name, r.item.price_cents, r.qty, r.note);
  });
  return { order: getOrder(db, id), publicToken };
}

export function getOrder(db, id) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!o) return null;
  const lines = db.prepare('SELECT * FROM order_lines WHERE order_id = ? ORDER BY id').all(id);
  return {
    id: o.id,
    table: o.table_number,
    status: o.status,
    note: o.note,
    totalCents: o.total_cents,
    handledBy: o.handled_by,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
    lines: lines.map((l) => ({
      itemId: l.item_id,
      name: l.name,
      unitPriceCents: l.unit_price_cents,
      qty: l.qty,
      note: l.note,
    })),
  };
}

export function getOrderPublic(db, id, token) {
  const o = db.prepare('SELECT public_token FROM orders WHERE id = ?').get(id);
  if (!o || o.public_token !== token) return null;
  const { handledBy, ...order } = getOrder(db, id);
  // Payée = fin de la visite : le client ne la voit plus (un autre client peut s'installer à la table)
  return order.status === 'paid' ? null : order;
}

export function listOrders(db, { statuses = ACTIVE_STATUSES, since } = {}) {
  const placeholders = statuses.map(() => '?').join(',');
  const params = [...statuses];
  let sql = `SELECT id FROM orders WHERE status IN (${placeholders})`;
  if (since) (sql += ' AND created_at >= ?'), params.push(since);
  sql += ' ORDER BY created_at ASC LIMIT 200';
  return db
    .prepare(sql)
    .all(...params)
    .map((r) => getOrder(db, r.id));
}

/** handled_by = le serveur qui a accepté la commande (ou, à défaut, le premier qui l'a modifiée). */
export function setOrderStatus(db, id, status, by) {
  const now = new Date().toISOString();
  const r = db
    .prepare(
      `UPDATE orders SET status = ?,
         handled_by = CASE WHEN ? = 'accepted' THEN ? ELSE COALESCE(handled_by, ?) END,
         updated_at = ?
       WHERE id = ?`,
    )
    .run(status, status, by, by, now, id);
  return r.changes ? getOrder(db, id) : null;
}

/**
 * Suppression définitive (les lignes suivent via ON DELETE CASCADE).
 * kind 'paid' = commandes payées ; 'all' = toutes les commandes. Retourne le nombre supprimé.
 */
export function purgeOrders(db, kind) {
  const r =
    kind === 'paid'
      ? db.prepare("DELETE FROM orders WHERE status = 'paid'").run()
      : db.prepare('DELETE FROM orders').run();
  return Number(r.changes);
}

// ---------------------------------------------------------------- Menu : catégories / suppression

export function createCategory(db, name) {
  const id = randomUUID();
  const { pos } = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM categories').get();
  db.prepare('INSERT INTO categories (id, name, position) VALUES (?, ?, ?)').run(id, name, pos);
  return { id, name, items: [] };
}

export function renameCategory(db, id, name) {
  const r = db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(name, id);
  return r.changes ? { id, name } : null;
}

/** Retourne 'ok' | 'not_found' | 'not_empty' (on refuse de supprimer une catégorie qui contient des articles). */
export function deleteCategory(db, id) {
  if (!db.prepare('SELECT 1 FROM categories WHERE id = ?').get(id)) return 'not_found';
  if (db.prepare('SELECT 1 FROM items WHERE category_id = ? LIMIT 1').get(id)) return 'not_empty';
  db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  return 'ok';
}

/** Les commandes passées gardent le nom et le prix de l'article (copiés dans order_lines). */
export function deleteItem(db, id) {
  return db.prepare('DELETE FROM items WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------- Utilisateurs (rôles)

export const ROLES = ['admin', 'staff'];

const mapUser = (u) => ({ email: u.email, name: u.name, role: u.role, createdAt: u.created_at, lastLoginAt: u.last_login_at });

/** Les emails de ADMIN_EMAILS (variable d'environnement) sont toujours admins : impossible de s'enfermer dehors. */
export function ensureBootstrapAdmins(db, emails) {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO users (email, role, created_at) VALUES (?, 'admin', ?)
     ON CONFLICT(email) DO UPDATE SET role = 'admin'`,
  );
  for (const e of emails) stmt.run(e.toLowerCase(), now);
}

export function getUser(db, email) {
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).toLowerCase());
  return u ? mapUser(u) : null;
}

export function listUsers(db) {
  return db.prepare("SELECT * FROM users ORDER BY role = 'staff', email").all().map(mapUser);
}

export function addUser(db, { email, role, name = '' }) {
  const e = email.trim().toLowerCase();
  if (getUser(db, e)) return null;
  db.prepare('INSERT INTO users (email, name, role, created_at) VALUES (?, ?, ?, ?)').run(e, name, role, new Date().toISOString());
  return getUser(db, e);
}

export function setUserRole(db, email, role) {
  const r = db.prepare('UPDATE users SET role = ? WHERE email = ?').run(role, email.toLowerCase());
  return r.changes ? getUser(db, email) : null;
}

export function deleteUser(db, email) {
  return db.prepare('DELETE FROM users WHERE email = ?').run(email.toLowerCase()).changes > 0;
}

export function recordLogin(db, email, name) {
  db.prepare('UPDATE users SET name = ?, last_login_at = ? WHERE email = ?').run(name, new Date().toISOString(), email);
}
