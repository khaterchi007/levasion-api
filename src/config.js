const list = (v) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export function loadConfig(env = process.env) {
  const config = {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    databasePath: env.DATABASE_PATH ?? './levasion.db',
    jwtSecret: env.JWT_SECRET ?? '',
    tableSigningSecret: env.TABLE_SIGNING_SECRET ?? '',
    maxTables: Number(env.MAX_TABLES ?? 30),
    googleClientIds: list(env.GOOGLE_CLIENT_IDS),
    adminEmails: list(env.ADMIN_EMAILS).map((e) => e.toLowerCase()),
    allowUnsignedTables: env.ALLOW_UNSIGNED_TABLES === '1',
    corsOrigins: list(env.CORS_ORIGINS),
    // Purge automatique des commandes (heure locale du bar). PURGE_ENABLED=0 pour désactiver.
    purge: {
      enabled: env.PURGE_ENABLED !== '0',
      timeZone: env.PURGE_TIMEZONE ?? 'Europe/Paris',
      paidAt: env.PURGE_PAID_AT ?? '00:30', // commandes payées
      allAt: env.PURGE_ALL_AT ?? '06:00', // toutes les commandes restantes
    },
  };

  const errors = [];
  if (config.jwtSecret.length < 32) errors.push('JWT_SECRET doit faire au moins 32 caractères');
  if (!config.allowUnsignedTables && config.tableSigningSecret.length < 16)
    errors.push('TABLE_SIGNING_SECRET doit faire au moins 16 caractères');
  if (!Number.isInteger(config.maxTables) || config.maxTables < 1)
    errors.push('MAX_TABLES doit être un entier >= 1');
  for (const k of ['paidAt', 'allAt'])
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(config.purge[k])) errors.push(`PURGE_${k === 'paidAt' ? 'PAID' : 'ALL'}_AT doit être au format HH:MM`);
  try {
    new Intl.DateTimeFormat('fr-FR', { timeZone: config.purge.timeZone });
  } catch {
    errors.push(`PURGE_TIMEZONE inconnu : ${config.purge.timeZone}`);
  }
  if (errors.length) throw new Error(`Configuration invalide :\n - ${errors.join('\n - ')}`);

  return config;
}
