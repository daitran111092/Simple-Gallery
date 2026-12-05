import { describe, it, expect, beforeAll } from 'vitest';
import { Hono } from 'hono';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet, type JWK, type CryptoKey } from 'jose';
import { createVerifier, authMiddleware } from '../src/auth.js';
import type { Config } from '../src/config.js';

const teamDomain = 'myteam.cloudflareaccess.com';
const aud = 'test-aud';
const issuer = `https://${teamDomain}`;

let privateKey: CryptoKey;
let otherKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  jwks = createLocalJWKSet({ keys: [jwk] });
  otherKey = (await generateKeyPair('RS256')).privateKey;
});

async function sign(
  opts: { iss?: string; aud?: string; email?: string | null; exp?: string | number; key?: CryptoKey } = {},
) {
  const payload: Record<string, unknown> = {};
  if (opts.email !== null) payload.email = opts.email ?? 'Bob@X.com';
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.iss ?? issuer)
    .setAudience(opts.aud ?? aud)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(opts.key ?? privateKey);
}

describe('createVerifier', () => {
  const mk = () => createVerifier({ teamDomain, aud, jwks });

  it('returns lower-cased email for a valid token', async () => {
    expect(await mk()(await sign())).toBe('bob@x.com');
  });
  it('rejects wrong aud', async () => {
    await expect(mk()(await sign({ aud: 'nope' }))).rejects.toThrow();
  });
  it('rejects wrong iss', async () => {
    await expect(mk()(await sign({ iss: 'https://evil.example.com' }))).rejects.toThrow();
  });
  it('rejects expired token', async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    await expect(mk()(await sign({ exp: past }))).rejects.toThrow();
  });
  it('rejects missing email', async () => {
    await expect(mk()(await sign({ email: null }))).rejects.toThrow();
  });
  it('rejects token signed by another key', async () => {
    await expect(mk()(await sign({ key: otherKey }))).rejects.toThrow();
  });
});

describe('authMiddleware', () => {
  const baseCfg: Config = {
    awsRegion: 'us-east-1',
    bucket: 'b',
    rootPrefix: '',
    accessFileKey: '_config/access.yaml',
    cfTeamDomain: teamDomain,
    cfAccessAud: aud,
    adminEmails: [],
    port: 3000,
  };
  const build = (cfg: Config) => {
    const app = new Hono<{ Variables: { email: string } }>();
    app.use('*', authMiddleware(cfg, createVerifier({ teamDomain, aud, jwks })));
    app.get('/', (c) => c.text(c.get('email')));
    return app;
  };

  it('403 without token', async () => {
    const res = await build(baseCfg).request('/');
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('Forbidden');
  });
  it('403 with invalid token', async () => {
    const res = await build(baseCfg).request('/', { headers: { 'Cf-Access-Jwt-Assertion': 'garbage' } });
    expect(res.status).toBe(403);
  });
  it('accepts header token', async () => {
    const res = await build(baseCfg).request('/', { headers: { 'Cf-Access-Jwt-Assertion': await sign() } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('bob@x.com');
  });
  it('accepts cookie-only token', async () => {
    const res = await build(baseCfg).request('/', {
      headers: { Cookie: `foo=bar; CF_Authorization=${await sign()}` },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('bob@x.com');
  });
  it('dev email bypasses verification', async () => {
    const res = await build({ ...baseCfg, devUserEmail: 'dev@x.com' }).request('/');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('dev@x.com');
  });
});
