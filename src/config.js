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
  };

  const errors = [];
  if (config.jwtSecret.length < 32) errors.push('JWT_SECRET doit faire au moins 32 caractères');
  if (!config.allowUnsignedTables && config.tableSigningSecret.length < 16)
    errors.push('TABLE_SIGNING_SECRET doit faire au moins 16 caractères');
  if (!Number.isInteger(config.maxTables) || config.maxTables < 1)
    errors.push('MAX_TABLES doit être un entier >= 1');
  if (errors.length) throw new Error(`Configuration invalide :\n - ${errors.join('\n - ')}`);

  return config;
}
