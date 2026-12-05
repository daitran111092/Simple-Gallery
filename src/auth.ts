import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { getCookie } from 'hono/cookie';
import type { MiddlewareHandler } from 'hono';
import type { Config } from './config.js';

export type VerifyFn = (token: string) => Promise<string>;

export function createVerifier(opts: {
  teamDomain: string;
  aud: string;
  jwks?: JWTVerifyGetKey;
}): VerifyFn {
  const jwks =
    opts.jwks ?? createRemoteJWKSet(new URL(`https://${opts.teamDomain}/cdn-cgi/access/certs`));
  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: `https://${opts.teamDomain}`,
      audience: opts.aud,
    });
    const email = payload.email;
    if (typeof email !== 'string' || !email) throw new Error('JWT has no email claim');
    return email.toLowerCase();
  };
}

export function authMiddleware(
  cfg: Config,
  verify: VerifyFn,
): MiddlewareHandler<{ Variables: { email: string } }> {
  return async (c, next) => {
    if (cfg.devUserEmail) {
      c.set('email', cfg.devUserEmail);
      return next();
    }
    const token = c.req.header('Cf-Access-Jwt-Assertion') ?? getCookie(c, 'CF_Authorization');
    if (!token) return c.text('Forbidden', 403);
    try {
      c.set('email', await verify(token));
    } catch {
      return c.text('Forbidden', 403);
    }
    return next();
  };
}
