import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, createOrder, setOrderStatus, purgeOrders, listOrders, ORDER_STATUSES } from '../src/db.js';
import { startDailyScheduler, zonedClock } from '../src/scheduler.js';
import { loadConfig } from '../src/config.js';

const order = (db, status) => {
  const { order } = createOrder(db, { table: 1, lines: [{ itemId: 'the-menthe', qty: 1 }] });
  if (status !== 'new') setOrderStatus(db, order.id, status, 'x@example.com');
  return order.id;
};
const statuses = (db) => listOrders(db, { statuses: ORDER_STATUSES }).map((o) => o.status).sort();

test('purge : payées seulement, puis toutes', () => {
  const db = openDb(':memory:');
  for (const s of ORDER_STATUSES) order(db, s);
  order(db, 'paid');

  assert.equal(purgeOrders(db, 'paid'), 2);
  assert.deepEqual(statuses(db), ['accepted', 'cancelled', 'new', 'served']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM order_lines').get().n, 4); // lignes supprimées en cascade

  assert.equal(purgeOrders(db, 'all'), 4);
  assert.deepEqual(statuses(db), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM order_lines').get().n, 0);
});

test('heure locale de Paris, été comme hiver', () => {
  assert.deepEqual(zonedClock(new Date('2026-12-10T23:30:00Z'), 'Europe/Paris'), { day: '2026-12-11', time: '00:30' }); // UTC+1
  assert.deepEqual(zonedClock(new Date('2026-07-10T22:30:00Z'), 'Europe/Paris'), { day: '2026-07-11', time: '00:30' }); // UTC+2
  assert.equal(zonedClock(new Date('2026-12-11T05:00:00Z'), 'Europe/Paris').time, '06:00');
});

test('planificateur : une seule exécution par jour, à la minute prévue', async () => {
  let clock = new Date('2026-12-10T23:29:50Z'); // 00:29 à Paris
  const runs = [];
  const stop = startDailyScheduler(
    [
      { name: 'paid', at: '00:30', run: () => runs.push(`paid@${zonedClock(clock, 'Europe/Paris').time}`) },
      { name: 'all', at: '06:00', run: () => runs.push('all') },
    ],
    { timeZone: 'Europe/Paris', now: () => clock, intervalMs: 5 },
  );
  const wait = () => new Promise((r) => setTimeout(r, 20));
  await wait();
  assert.deepEqual(runs, []); // pas encore l'heure
  clock = new Date('2026-12-10T23:30:05Z');
  await wait();
  await wait();
  assert.deepEqual(runs, ['paid@00:30']); // une seule fois malgré plusieurs passages dans la minute
  clock = new Date('2026-12-11T05:00:00Z');
  await wait();
  assert.deepEqual(runs, ['paid@00:30', 'all']);
  clock = new Date('2026-12-11T23:30:00Z'); // lendemain 00:30
  await wait();
  assert.deepEqual(runs, ['paid@00:30', 'all', 'paid@00:30']);
  stop();
});

test('configuration de la purge validée', () => {
  const base = { JWT_SECRET: 'x'.repeat(40), ALLOW_UNSIGNED_TABLES: '1' };
  assert.deepEqual(loadConfig(base).purge, { enabled: true, timeZone: 'Europe/Paris', paidAt: '00:30', allAt: '06:00' });
  assert.throws(() => loadConfig({ ...base, PURGE_ALL_AT: '6h' }), /PURGE_ALL_AT/);
  assert.throws(() => loadConfig({ ...base, PURGE_TIMEZONE: 'Mars/Olympus' }), /PURGE_TIMEZONE/);
  assert.equal(loadConfig({ ...base, PURGE_ENABLED: '0' }).purge.enabled, false);
});
