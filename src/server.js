import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { buildApp } from './app.js';
import { startDailyScheduler } from './scheduler.js';

const config = loadConfig();
const db = openDb(config.databasePath);
const app = await buildApp({ config, db });

// « Cron » : 00:30 commandes payées, 06:00 toutes les commandes restantes (heure de Paris par défaut)
const stopScheduler = config.purge.enabled
  ? startDailyScheduler(
      [
        { name: 'purge-paid', at: config.purge.paidAt, run: () => app.purgeOrders('paid') },
        { name: 'purge-all', at: config.purge.allAt, run: () => app.purgeOrders('all') },
      ],
      { timeZone: config.purge.timeZone, log: app.log },
    )
  : () => {};
if (config.purge.enabled)
  app.log.info(config.purge, 'purge planifiée des commandes');

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    stopScheduler();
    await app.close();
    db.close();
    process.exit(0);
  });
}

await app.listen({ port: config.port, host: config.host });
