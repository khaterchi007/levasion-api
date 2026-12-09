import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Chaque QR code contient le numéro de table + une clé courte (HMAC).
 * Sans la clé, impossible de passer une commande pour une autre table
 * en modifiant simplement le numéro dans l'URL.
 *
 * L'algorithme DOIT rester identique à levasion-deploy/scripts/generate-qr.mjs
 */
export function tableKey(secret, table) {
  return createHmac('sha256', secret).update(`table:${table}`).digest('base64url').slice(0, 16);
}

export function verifyTable(config, table, key) {
  if (!Number.isInteger(table) || table < 1 || table > config.maxTables) return false;
  if (config.allowUnsignedTables) return true;
  if (typeof key !== 'string' || key.length !== 16) return false;
  const expected = Buffer.from(tableKey(config.tableSigningSecret, table));
  const given = Buffer.from(key);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
