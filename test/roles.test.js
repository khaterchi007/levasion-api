import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from 'jose';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { loadConfig } from '../src/config.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
let app, base, googleKey;

before(async () => {
  const config = loadConfig({
    JWT_SECRET: 'y'.repeat(40),
    TABLE_SIGNING_SECRET: 'table-secret-for-tests',
    GOOGLE_CLIENT_IDS: CLIENT_ID,
    ADMIN_EMAILS: 'patron@example.com',
  });
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  googleKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  app = await buildApp({ config, db: openDb(':memory:'), googleJwks: createLocalJWKSet({ keys: [jwk] }), logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

const req = async (method, path, body, token) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const login = async (email) => {
  const idToken = await new SignJWT({ email, email_verified: true, name: email.split('@')[0] })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer('https://accounts.google.com')
    .setAudience(CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(googleKey);
  return req('POST', '/api/auth/google', { idToken });
};

test('admin principal (ADMIN_EMAILS) : connexion avec le rôle admin', async () => {
  const r = await login('patron@example.com');
  assert.equal(r.status, 200);
  assert.equal(r.body.user.role, 'admin');
});

test('un email inconnu ne peut pas se connecter', async () => {
  assert.equal((await login('inconnu@example.com')).status, 403);
});

test("l'admin gère l'équipe ; un serveur (staff) n'a pas accès au back-office", async () => {
  const admin = (await login('patron@example.com')).body.token;

  assert.equal((await req('POST', '/api/admin/users', { email: 'Serveur@Example.com', role: 'staff' }, admin)).status, 201);
  assert.equal((await req('POST', '/api/admin/users', { email: 'serveur@example.com', role: 'staff' }, admin)).status, 409);
  assert.equal((await req('POST', '/api/admin/users', { email: 'pas-un-email', role: 'staff' }, admin)).status, 400);

  const staffLogin = await login('serveur@example.com');
  assert.equal(staffLogin.status, 200);
  assert.equal(staffLogin.body.user.role, 'staff');
  const staff = staffLogin.body.token;

  // Le serveur garde ses droits habituels : commandes + disponibilité
  assert.equal((await req('GET', '/api/admin/orders', null, staff)).status, 200);
  assert.equal((await req('PATCH', '/api/admin/menu/items/coca', { available: false }, staff)).status, 200);

  // ... mais pas le back-office
  assert.equal((await req('PATCH', '/api/admin/menu/items/coca', { priceCents: 1 }, staff)).status, 403);
  assert.equal((await req('DELETE', '/api/admin/menu/items/coca', null, staff)).status, 403);
  assert.equal((await req('POST', '/api/admin/menu/categories', { name: 'X' }, staff)).status, 403);
  assert.equal((await req('GET', '/api/admin/users', null, staff)).status, 403);

  // Promotion : effet immédiat, sans reconnexion
  assert.equal((await req('PATCH', '/api/admin/users/serveur@example.com', { role: 'admin' }, admin)).body.role, 'admin');
  assert.equal((await req('GET', '/api/admin/users', null, staff)).status, 200);
  assert.equal((await req('PATCH', '/api/admin/users/serveur@example.com', { role: 'staff' }, admin)).status, 200);

  // Suppression : la session existante est immédiatement invalide
  assert.equal((await req('DELETE', '/api/admin/users/serveur@example.com', null, admin)).status, 204);
  assert.equal((await req('GET', '/api/admin/orders', null, staff)).status, 401);
});

test("l'admin principal est protégé", async () => {
  const admin = (await login('patron@example.com')).body.token;
  assert.equal((await req('DELETE', '/api/admin/users/patron@example.com', null, admin)).status, 409);
  assert.equal((await req('PATCH', '/api/admin/users/patron@example.com', { role: 'staff' }, admin)).status, 409);
  const users = (await req('GET', '/api/admin/users', null, admin)).body.users;
  assert.equal(users.find((u) => u.email === 'patron@example.com').locked, true);
});

test("back-office : l'admin crée, modifie et supprime catégories et articles", async () => {
  const admin = (await login('patron@example.com')).body.token;

  const cat = await req('POST', '/api/admin/menu/categories', { name: ' Bières sans alcool ' }, admin);
  assert.equal(cat.status, 201);
  assert.equal(cat.body.name, 'Bières sans alcool');
  assert.equal((await req('PATCH', `/api/admin/menu/categories/${cat.body.id}`, { name: 'Bières 0 %' }, admin)).body.name, 'Bières 0 %');

  const item = await req('POST', '/api/admin/menu/items', { categoryId: cat.body.id, name: 'Blonde', priceCents: 500 }, admin);
  assert.equal(item.status, 201);

  // Catégorie non vide : suppression refusée
  assert.equal((await req('DELETE', `/api/admin/menu/categories/${cat.body.id}`, null, admin)).status, 409);

  const upd = await req('PATCH', `/api/admin/menu/items/${item.body.id}`, { priceCents: 650, description: 'Pression 33cl' }, admin);
  assert.equal(upd.body.priceCents, 650);
  assert.equal(upd.body.description, 'Pression 33cl');
  assert.equal((await req('PATCH', '/api/admin/menu/items/coca', { priceCents: -1 }, admin)).status, 400);

  // Le prix modifié est appliqué aux nouvelles commandes ; une commande passée garde son prix
  const menu = (await req('GET', '/api/menu')).body.categories;
  assert.equal(menu.find((c) => c.id === cat.body.id).items[0].priceCents, 650);

  assert.equal((await req('DELETE', `/api/admin/menu/items/${item.body.id}`, null, admin)).status, 204);
  assert.equal((await req('DELETE', `/api/admin/menu/items/${item.body.id}`, null, admin)).status, 404);
  assert.equal((await req('DELETE', `/api/admin/menu/categories/${cat.body.id}`, null, admin)).status, 204);
  assert.ok(!(await req('GET', '/api/menu')).body.categories.some((c) => c.id === cat.body.id));
});
