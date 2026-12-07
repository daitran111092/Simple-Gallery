import type { MiddlewareHandler } from 'hono';
import type { Config } from './config.js';

/**
 * CSRF guard: every non-GET/HEAD request must be JSON from exactly PUBLIC_ORIGIN
 * (403 otherwise, and always 403 when PUBLIC_ORIGIN is unset).
 */
export function requireSameOrigin(cfg: Pick<Config, 'publicOrigin'>): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
    const type = (c.req.header('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
    const origin = c.req.header('Origin');
    if (!cfg.publicOrigin || origin !== cfg.publicOrigin || type !== 'application/json') {
      return c.json({ error: 'Forbidden' }, 403);
    }
    await next();
  };
}
