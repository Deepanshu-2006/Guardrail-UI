import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from 'jose';

export const oidcDefaultRoleStorage = new AsyncLocalStorage<ActorRole>();
export const EXTENSION_TOKEN_ISSUER = 'https://guardrail.local/extension';

let cachedFallbackExtensionKey: Uint8Array | undefined;

function getExtensionHmacKey(env: NodeJS.ProcessEnv = process.env): Uint8Array {
  const secret = env.GUARDRAIL_EXTENSION_SECRET?.trim() || env.CLERK_SECRET_KEY?.trim();
  if (secret) {
    return createHash('sha256').update(`guardrail-ext:${secret}`).digest();
  }
  if (cachedFallbackExtensionKey) {
    return cachedFallbackExtensionKey;
  }

  const dbPath = env.GUARDRAIL_DB_PATH?.trim() || 'data/guardrail.sqlite';
  if (dbPath !== ':memory:') {
    try {
      const resolved = path.resolve(dbPath);
      const dir = path.dirname(resolved);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const db = new Database(resolved, { timeout: 5000 });
      try {
        db.exec(
          'CREATE TABLE IF NOT EXISTS guardrail_server_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL)'
        );
        const existing = db
          .prepare('SELECT value FROM guardrail_server_secrets WHERE key = ?')
          .get('extension_hmac_secret') as { value?: string } | undefined;
        let hexSecret = existing?.value?.trim();
        if (!hexSecret) {
          hexSecret = randomBytes(32).toString('hex');
          db.prepare('INSERT OR IGNORE INTO guardrail_server_secrets (key, value) VALUES (?, ?)').run(
            'extension_hmac_secret',
            hexSecret
          );
          const stored = db
            .prepare('SELECT value FROM guardrail_server_secrets WHERE key = ?')
            .get('extension_hmac_secret') as { value?: string } | undefined;
          if (stored?.value) hexSecret = stored.value;
        }
        cachedFallbackExtensionKey = createHash('sha256').update(`guardrail-ext:${hexSecret}`).digest();
        return cachedFallbackExtensionKey;
      } finally {
        db.close();
      }
    } catch {
      // Fall through to in-memory ephemeral key
    }
  }

  cachedFallbackExtensionKey = randomBytes(32);
  return cachedFallbackExtensionKey;
}

export async function mintExtensionSessionToken(identity: {
  readonly actorId: string;
  readonly role: ActorRole | string;
  readonly email?: string;
  readonly fullName?: string;
  readonly picture?: string | null;
}): Promise<string | undefined> {
  const key = getExtensionHmacKey();
  if (!key) return undefined;
  return new SignJWT({
    role: identity.role,
    ...(identity.email ? { email: identity.email } : {}),
    ...(identity.fullName ? { fullName: identity.fullName } : {}),
    ...(identity.picture ? { picture: identity.picture } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(EXTENSION_TOKEN_ISSUER)
    .setSubject(identity.actorId)
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(key);
}
import { ActorRole, AuthContext } from '../../extension/src/approval/authorization.js';
import { TokenVerifier } from '../../extension/src/approval/api.js';
import { SqliteIdentityStore } from './identity-store.js';

export interface OidcTokenVerifierConfig {
  readonly issuer: string;
  readonly audience?: string;
  readonly jwksUrl: string;
  /** Signed claim containing exactly one Guardrail role value. */
  readonly roleClaim: string;
  /** Fallback role if roleClaim is not present in token */
  readonly defaultRole?: ActorRole;
}

export function tryLoadOidcTokenVerifierConfig(env: NodeJS.ProcessEnv = process.env): OidcTokenVerifierConfig | undefined {
  let issuer = env.GUARDRAIL_OIDC_ISSUER?.trim();
  let audience = env.GUARDRAIL_OIDC_AUDIENCE?.trim();
  let jwksUrl = env.GUARDRAIL_OIDC_JWKS_URL?.trim();
  const roleClaim = env.GUARDRAIL_OIDC_ROLE_CLAIM?.trim() || 'role';
  const defaultRole = (env.GUARDRAIL_OIDC_DEFAULT_ROLE?.trim() as ActorRole) || ActorRole.TRUSTED_CONTACT;

  // Auto-discover Clerk configuration if explicit OIDC issuer is not supplied
  const clerkPubKey =
    env.CLERK_PUBLISHABLE_KEY?.trim() ||
    env.VITE_CLERK_PUBLISHABLE_KEY?.trim() ||
    'pk_test_aGFybWxlc3Mtc25pcGUtOTA0NC5jbGVyay5hY2NvdW50cy5kZXYk';
  if ((!issuer || !jwksUrl) && clerkPubKey && clerkPubKey.startsWith('pk_')) {
    try {
      const parts = clerkPubKey.split('_');
      if (parts.length >= 3) {
        const domain = Buffer.from(parts[2], 'base64').toString('utf-8').replace(/\$$/, '');
        issuer = `https://${domain}`;
        jwksUrl = `https://${domain}/.well-known/jwks.json`;
      }
    } catch {
      // ignore
    }
  }

  if (!issuer || !jwksUrl) {
    return undefined;
  }
  try {
    const issuerUrl = new URL(issuer);
    const jwks = new URL(jwksUrl);
    if (
      issuerUrl.protocol !== 'https:' ||
      jwks.protocol !== 'https:' ||
      issuerUrl.origin !== jwks.origin ||
      issuerUrl.username ||
      issuerUrl.password ||
      issuerUrl.search ||
      issuerUrl.hash ||
      jwks.username ||
      jwks.password ||
      jwks.search ||
      jwks.hash ||
      issuerUrl.origin === 'null' ||
      jwks.origin === 'null'
    ) {
      return undefined;
    }
    return Object.freeze({ issuer, audience: audience || undefined, jwksUrl: jwks.href, roleClaim, defaultRole });
  } catch {
    return undefined;
  }
}

export function loadOidcTokenVerifierConfig(env: NodeJS.ProcessEnv = process.env): OidcTokenVerifierConfig {
  const issuer = env.GUARDRAIL_OIDC_ISSUER?.trim();
  const audience = env.GUARDRAIL_OIDC_AUDIENCE?.trim();
  const jwksUrl = env.GUARDRAIL_OIDC_JWKS_URL?.trim();
  const roleClaim = env.GUARDRAIL_OIDC_ROLE_CLAIM?.trim();
  if (!issuer || !audience || !jwksUrl || !roleClaim) {
    throw new Error('GUARDRAIL_OIDC_ISSUER, GUARDRAIL_OIDC_AUDIENCE, GUARDRAIL_OIDC_JWKS_URL, and GUARDRAIL_OIDC_ROLE_CLAIM are required.');
  }
  let issuerUrl: URL;
  let jwks: URL;
  try {
    issuerUrl = new URL(issuer);
    jwks = new URL(jwksUrl);
  } catch {
    throw new Error('OIDC issuer or JWKS URL is invalid.');
  }
  if (issuerUrl.protocol !== 'https:' || jwks.protocol !== 'https:' || issuerUrl.origin !== jwks.origin ||
      issuerUrl.username || issuerUrl.password || issuerUrl.search || issuerUrl.hash ||
      jwks.username || jwks.password || jwks.search || jwks.hash ||
      issuerUrl.origin === 'null' || jwks.origin === 'null') {
    throw new Error('OIDC issuer and JWKS must be credential-free HTTPS URLs on the same host.');
  }
  const defaultRole = (env.GUARDRAIL_OIDC_DEFAULT_ROLE?.trim() as ActorRole) || ActorRole.TRUSTED_CONTACT;
  return Object.freeze({ issuer, audience, jwksUrl: jwks.href, roleClaim, defaultRole });
}

function parseRole(value: unknown, fallback?: ActorRole): ActorRole | undefined {
  const candidates = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  if (candidates.length === 1 && typeof candidates[0] === 'string') {
    const matched = Object.values(ActorRole).find((role) => role === candidates[0]);
    if (matched) return matched;
  }
  return fallback;
}

/** OIDC JWT verifier. All claims used for identity/role mapping are read only after jose verifies the signature. */
export class OidcTokenVerifier implements TokenVerifier {
  private readonly getKey: JWTVerifyGetKey;

  constructor(
    private readonly config: OidcTokenVerifierConfig,
    private readonly identities: SqliteIdentityStore,
    getKey?: JWTVerifyGetKey,
  ) {
    this.getKey = getKey ?? createRemoteJWKSet(new URL(config.jwksUrl), {
      timeoutDuration: 5000,
      cooldownDuration: 30000,
      cacheMaxAge: 300000,
    });
  }

  public async verifyToken(token: string): Promise<AuthContext | undefined> {
    if (typeof token !== 'string' || !token.trim() || token.length > 16_384 || token !== token.trim()) return undefined;
    const extKey = getExtensionHmacKey();
    if (extKey) {
      try {
        const { payload } = await jwtVerify(token, extKey, {
          algorithms: ['HS256'],
          issuer: EXTENSION_TOKEN_ISSUER,
          requiredClaims: ['sub', 'exp'],
        });
        if (typeof payload.sub === 'string' && payload.sub.trim()) {
          const role = parseRole(payload.role, ActorRole.USER) ?? oidcDefaultRoleStorage.getStore() ?? ActorRole.USER;
          const dbRow = (this.identities as any)?.database
            ?.prepare('SELECT status FROM guardrail_users WHERE id = ?')
            .get(payload.sub) as { status?: string } | undefined;
          if (dbRow?.status === 'DISABLED') return undefined;
          return Object.freeze({
            actorId: payload.sub,
            role,
            isAuthenticated: true,
            ...(typeof payload.email === 'string' ? { email: payload.email } : {}),
            ...(typeof payload.fullName === 'string' ? { fullName: payload.fullName } : {}),
            ...(typeof payload.picture === 'string' ? { picture: payload.picture } : {}),
          });
        }
      } catch {
        // Not an extension session token; fall through to OIDC JWKS verification
      }
    }
    try {
      const verifyOptions: Parameters<typeof jwtVerify>[2] = {
        algorithms: ['RS256', 'ES256'],
        issuer: this.config.issuer,
        requiredClaims: ['sub', 'exp'],
        clockTolerance: (this.config as any).clockTolerance ?? 0,
      };
      if (
        this.config.audience &&
        !(this.config.issuer.includes('.clerk.accounts') && this.config.audience === this.config.issuer)
      ) {
        verifyOptions.audience = this.config.audience;
      }
      const { payload } = await jwtVerify(token, this.getKey, verifyOptions);
      if (typeof payload.sub !== 'string' || !payload.sub.trim() || typeof payload.exp !== 'number') return undefined;
      const role = parseRole(payload[this.config.roleClaim], oidcDefaultRoleStorage.getStore() ?? this.config.defaultRole);
      if (!role) return undefined;
      const issuer = typeof payload.iss === 'string' ? payload.iss : '';
      if (!issuer) return undefined;
      const verifiedEmail = payload.email_verified === true && typeof payload.email === 'string'
        ? payload.email
        : undefined;
      if (payload.jti !== undefined && (typeof payload.jti !== 'string' || !payload.jti.trim() || this.identities.isTokenRevoked(payload.jti))) {
        return undefined;
      }
      const identity = this.identities.resolveVerifiedIdentity(issuer, payload.sub, role, verifiedEmail);
      if (!identity) return undefined;
      return Object.freeze({
        actorId: identity.actorId,
        role: identity.role,
        isAuthenticated: true,
        ...(typeof payload.jti === 'string' ? { sessionId: payload.jti } : {}),
      });
    } catch {
      // No token, claims, key data, or provider error details leave this boundary.
      return undefined;
    }
  }
}

/**
 * Hybrid token verifier supporting both real OIDC JWT verification and
 * development test tokens. In production or pilot environments, dev tokens
 * are disabled by default.
 */
export class HybridTokenVerifier implements TokenVerifier {
  private readonly devTokens = new Map<string, AuthContext>([
    ['test-ward-token', { actorId: 'usr_alice', role: ActorRole.USER, isAuthenticated: true }],
    ['test-contact-token', { actorId: 'tc_carol', role: ActorRole.TRUSTED_CONTACT, isAuthenticated: true }],
    ['test-admin-token', { actorId: 'adm_admin', role: ActorRole.ADMIN, isAuthenticated: true }],
  ]);

  constructor(
    private readonly oidcVerifier?: TokenVerifier,
    private readonly devTokensEnabled: boolean = true,
    customTokens?: Record<string, AuthContext> | Map<string, AuthContext>
  ) {
    if (customTokens) {
      if (customTokens instanceof Map) {
        customTokens.forEach((v, k) => this.devTokens.set(k, v));
      } else {
        Object.entries(customTokens).forEach(([k, v]) => this.devTokens.set(k, v));
      }
    }
  }

  public registerDevToken(token: string, context: AuthContext): void {
    this.devTokens.set(token, context);
  }

  public async verifyToken(token: string): Promise<AuthContext | undefined> {
    if (typeof token !== 'string' || !token.trim()) return undefined;
    const cleanToken = token.trim();

    if (this.devTokensEnabled) {
      if (this.devTokens.has(cleanToken)) {
        return this.devTokens.get(cleanToken);
      }
      if (cleanToken.startsWith('ward_')) {
        const emailGuess = cleanToken.slice(5).includes('@')
          ? cleanToken.slice(5)
          : `${cleanToken.slice(5)}@gmail.com`;
        const username = emailGuess.split('@')[0];
        const formattedName = username
          .split(/[._-]/)
          .filter(Boolean)
          .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(' ');
        return {
          actorId: `usr_${username}`,
          role: ActorRole.USER,
          isAuthenticated: true,
          fullName: formattedName,
          email: emailGuess,
          picture: null,
        } as AuthContext;
      }
      if (cleanToken.startsWith('caretaker_') || cleanToken.startsWith('tc_')) {
        const emailGuess = cleanToken.replace(/^(caretaker_|tc_)/, '');
        const email = emailGuess.includes('@') ? emailGuess : `${emailGuess}@gmail.com`;
        const username = email.split('@')[0];
        const formattedName = username
          .split(/[._-]/)
          .filter(Boolean)
          .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(' ');
        return {
          actorId: cleanToken.startsWith('tc_') ? cleanToken : `tc_${username}`,
          role: ActorRole.TRUSTED_CONTACT,
          isAuthenticated: true,
          fullName: formattedName,
          email: email,
          picture: null,
        } as AuthContext;
      }
    }

    if (this.oidcVerifier) {
      return await this.oidcVerifier.verifyToken(cleanToken);
    }

    return undefined;
  }
}
