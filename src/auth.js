import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';
import { getUser, recordLogin } from './db.js';

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const SESSION_TTL = '12h';

/**
 * Vérifie un ID token Google (obtenu par l'app tablette via Google Sign-In)
 * et retourne l'utilisateur s'il est enregistré dans la table users (rôle admin ou staff).
 */
export async function verifyGoogleIdToken(config, db, idToken, { jwks = GOOGLE_JWKS } = {}) {
  if (!config.googleClientIds.length) throw new AuthError('GOOGLE_CLIENT_IDS non configuré', 500);
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, jwks, {
      issuer: GOOGLE_ISSUERS,
      audience: config.googleClientIds,
    }));
  } catch {
    throw new AuthError('Jeton Google invalide', 401);
  }
  const email = String(payload.email ?? '').toLowerCase();
  if (!email || payload.email_verified !== true) throw new AuthError('Email Google non vérifié', 401);
  const user = getUser(db, email);
  if (!user) throw new AuthError(`${email} n'est pas autorisé`, 403);
  const name = payload.name ?? email;
  recordLogin(db, email, name);
  return { email, name, picture: payload.picture ?? null, role: user.role };
}

export async function issueSession(config, user) {
  return new SignJWT({ name: user.name, role: user.role })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.email)
    .setIssuedAt()
    .setExpirationTime(SESSION_TTL)
    .setIssuer('levasion-api')
    .sign(new TextEncoder().encode(config.jwtSecret));
}

/** Retourne { email, name, role } — rôle relu en base à chaque appel : un changement est immédiat. */
export async function verifySession(config, db, token) {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(config.jwtSecret), {
      issuer: 'levasion-api',
      algorithms: ['HS256'],
    });
    // Un utilisateur supprimé de l'équipe perd l'accès immédiatement.
    const user = getUser(db, String(payload.sub));
    if (!user) return null;
    return { email: user.email, name: user.name || payload.name, role: user.role };
  } catch {
    return null;
  }
}

export class AuthError extends Error {
  constructor(message, statusCode) {
    super(message);
    this.statusCode = statusCode;
  }
}
