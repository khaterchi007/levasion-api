import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, exportJWK, SignJWT, createLocalJWKSet } from 'jose';
import { io as ioClient } from 'socket.io-client';
import { buildApp } from '../src/app.js';
import { openDb } from '../src/db.js';
import { loadConfig } from '../src/config.js';
import { tableKey } from '../src/tables.js';

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
let app, base, googleKey, config;

before(async () => {
  config = loadConfig({
    JWT_SECRET: 'x'.repeat(40),
    TABLE_SIGNING_SECRET: 'table-secret-for-tests',
    MAX_TABLES: '10',
    GOOGLE_CLIENT_IDS: CLIENT_ID,
    ADMIN_EMAILS: 'boss@example.com',
  });
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  googleKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  app = await buildApp({ config, db: openDb(':memory:'), googleJwks: createLocalJWKSet({ keys: [jwk] }), logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.close());

const googleToken = (email, aud = CLIENT_ID) =>
  new SignJWT({ email, email_verified: true, name: 'Boss' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer('https://accounts.google.com')
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(googleKey);

const req = async (method, path, body, token) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

const login = async () => (await req('POST', '/api/auth/google', { idToken: await googleToken('boss@example.com') })).body.token;

test('menu public', async () => {
  const { status, body } = await req('GET', '/api/menu');
  assert.equal(status, 200);
  assert.ok(body.categories.length > 0);
  assert.ok(body.categories[0].items[0].priceCents > 0);
});

test('commande refusée sans clé de table valide', async () => {
  const r = await req('POST', '/api/orders', { table: 3, key: 'AAAAAAAAAAAAAAAA', lines: [{ itemId: 'coca', qty: 1 }] });
  assert.equal(r.status, 403);
  const r2 = await req('POST', '/api/orders', { table: 99, key: tableKey(config.tableSigningSecret, 99), lines: [{ itemId: 'coca', qty: 1 }] });
  assert.equal(r2.status, 403);
});

test('SSO : email hors liste blanche ou mauvaise audience refusés', async () => {
  assert.equal((await req('POST', '/api/auth/google', { idToken: await googleToken('intrus@example.com') })).status, 403);
  assert.equal((await req('POST', '/api/auth/google', { idToken: await googleToken('boss@example.com', 'other') })).status, 401);
  assert.equal((await req('GET', '/api/admin/orders')).status, 401);
});

test('parcours complet : commande -> tablette temps réel -> changement de statut', async () => {
  const token = await login();
  assert.ok(token);

  const socket = ioClient(base, { path: '/socket.io', auth: { token }, transports: ['websocket'] });
  await new Promise((ok, ko) => (socket.on('connect', ok), socket.on('connect_error', ko)));
  const received = new Promise((ok) => socket.on('order:new', ok));

  const key = tableKey(config.tableSigningSecret, 4);
  const created = await req('POST', '/api/orders', {
    table: 4,
    key,
    note: 'près de la fenêtre',
    lines: [
      { itemId: 'chicha-classique', qty: 1, note: 'menthe' },
      { itemId: 'coca', qty: 2 },
    ],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.totalCents, 1800 + 2 * 400);

  const pushed = await received;
  assert.equal(pushed.table, 4);
  assert.equal(pushed.lines.length, 2);
  socket.close();

  const list = await req('GET', '/api/admin/orders', null, token);
  assert.equal(list.body.orders.length, 1);

  const upd = await req('PATCH', `/api/admin/orders/${created.body.id}`, { status: 'accepted' }, token);
  assert.equal(upd.body.status, 'accepted');
  assert.equal(upd.body.handledBy, 'boss@example.com');

  const pubUrl = `/api/orders/${created.body.id}?t=${created.body.token}`;
  const pub = await req('GET', pubUrl);
  assert.equal(pub.body.status, 'accepted');
  assert.equal(pub.body.handledBy, undefined);
  assert.equal((await req('GET', `/api/orders/${created.body.id}?t=wrong`)).status, 404);

  // Servie : toujours visible par le client et toujours active côté tablette (reste à encaisser)
  await req('PATCH', `/api/admin/orders/${created.body.id}`, { status: 'served' }, token);
  assert.equal((await req('GET', pubUrl)).body.status, 'served');
  assert.equal((await req('GET', '/api/admin/orders', null, token)).body.orders.length, 1);

  // Payée : disparaît pour le client et de la liste active ; consultable par le staff via ?status=paid
  const paid = await req('PATCH', `/api/admin/orders/${created.body.id}`, { status: 'paid' }, token);
  assert.equal(paid.body.status, 'paid');
  assert.equal(paid.body.handledBy, 'boss@example.com');
  assert.equal((await req('GET', pubUrl)).status, 404);
  assert.equal((await req('GET', '/api/admin/orders', null, token)).body.orders.length, 0);
  assert.equal((await req('GET', '/api/admin/orders?status=paid', null, token)).body.orders.length, 1);

  assert.equal((await req('PATCH', `/api/admin/orders/${created.body.id}`, { status: 'preparing' }, token)).status, 400);
});

test('article indisponible non commandable', async () => {
  const token = await login();
  await req('PATCH', '/api/admin/menu/items/red-bull', { available: false }, token);
  const menu = await req('GET', '/api/menu');
  assert.ok(!menu.body.categories.flatMap((c) => c.items).some((i) => i.id === 'red-bull'));
  const r = await req('POST', '/api/orders', { table: 1, key: tableKey(config.tableSigningSecret, 1), lines: [{ itemId: 'red-bull', qty: 1 }] });
  assert.equal(r.status, 409);
});

test('socket refusé sans jeton', async () => {
  const socket = ioClient(base, { path: '/socket.io', auth: { token: 'nope' }, transports: ['websocket'] });
  const err = await new Promise((ok) => socket.on('connect_error', ok));
  assert.equal(err.message, 'unauthorized');
  socket.close();
});
