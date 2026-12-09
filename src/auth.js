import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';

const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const SESSION_TTL = '12h';

/**
 * Vérifie un ID token Google (obtenu par l'app tablette via Google Sign-In)
 * et retourne l'email s'il fait partie de la liste blanche ADMIN_EMAILS.
 */
export async function verifyGoogleIdToken(config, idToken, { jwks = GOOGLE_JWKS } = {}) {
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
  if (!config.adminEmails.includes(email)) throw new AuthError(`${email} n'est pas autorisé`, 403);
  return { email, name: payload.name ?? email, picture: payload.picture ?? null };
}

export async function issueSession(config, user) {
  return new SignJWT({ name: user.name, role: 'admin' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(user.email)
    .setIssuedAt()
    .setExpirationTime(SESSION_TTL)
    .setIssuer('levasion-api')
    .sign(new TextEncoder().encode(config.jwtSecret));
}

export async function verifySession(config, token) {
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(config.jwtSecret), {
      issuer: 'levasion-api',
      algorithms: ['HS256'],
    });
    // Un admin retiré de ADMIN_EMAILS perd l'accès immédiatement (au prochain redémarrage de l'API).
    if (!config.adminEmails.includes(String(payload.sub).toLowerCase())) return null;
    return { email: payload.sub, name: payload.name };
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
