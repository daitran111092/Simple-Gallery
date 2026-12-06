import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Config } from '../config.js';
import type { Storage } from '../storage.js';
import { isAdmin, viewersOf, type Policy, type PolicyRead } from '../access.js';
import type { EditResult } from '../policy-editor.js';
import { isAlbumName } from '../keys.js';
import { notFoundPage } from '../views.js';
import { adminListPage } from './views.js';

export interface AdminDeps {
  cfg: Config;
  storage: Pick<
    Storage,
    | 'listAlbums'
    | 'listImages'
    | 'listImagesFresh'
    | 'invalidateAlbums'
    | 'invalidateImages'
    | 'createAlbumMarker'
    | 'deleteKeys'
    | 'deletePrefix'
    | 'presignUpload'
  >;
  policies: { get(): Promise<Policy | null>; readForWrite(): Promise<PolicyRead> };
  editor: { update(m: (p: Policy) => Policy): Promise<EditResult> };
}

type Env = { Variables: { email: string } };

const INVALID_POLICY = 'access.yaml đang lỗi — sửa file trên S3 trước';
const NO_ORIGIN = 'Chưa cấu hình PUBLIC_ORIGIN — không thể chỉnh sửa';
const MAX_ALBUM_NAME = 100;

export function adminRoutes(deps: AdminDeps): Hono<Env> {
  const { cfg, storage, policies } = deps;
  const app = new Hono<Env>();

  /** Non-admins get the same 404 as an unknown page, before any S3 call. */
  const requireAdmin: MiddlewareHandler<Env> = async (c, next) => {
    if (!isAdmin(await policies.get(), c.var.email, cfg.adminEmails)) {
      return c.html(notFoundPage(), 404);
    }
    await next();
  };

  /** CSRF: every non-GET/HEAD request must be JSON from exactly PUBLIC_ORIGIN. */
  const requireSameOrigin: MiddlewareHandler<Env> = async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
    const type = (c.req.header('Content-Type') ?? '').split(';')[0]!.trim().toLowerCase();
    const origin = c.req.header('Origin');
    if (!cfg.publicOrigin || origin !== cfg.publicOrigin || type !== 'application/json') {
      return c.json({ error: 'Forbidden' }, 403);
    }
    await next();
  };

  /** Returns a 409 response when access.yaml is invalid (no write allowed), else null. */
  const writeGate = async (c: Context<Env>): Promise<Response | null> => {
    const read = await policies.readForWrite();
    return read.state === 'invalid' ? c.json({ error: INVALID_POLICY }, 409) : null;
  };

  /** True iff `album` is a valid album name that exists in the bucket. */
  const adminAlbum = async (album: string): Promise<boolean> =>
    isAlbumName(album) && (await storage.listAlbums()).includes(album);

  const banner = (read: PolicyRead): string | null => {
    const msgs = [
      read.state === 'invalid' ? INVALID_POLICY : null,
      cfg.publicOrigin ? null : NO_ORIGIN,
    ].filter((m): m is string => m !== null);
    return msgs.length === 0 ? null : msgs.join(' · ');
  };

  app.use('*', requireAdmin);
  app.use('*', requireSameOrigin);

  app.get('/', async (c) => {
    const read = await policies.readForWrite();
    const policy = read.state === 'ok' ? read.policy : null;
    const albums = await storage.listAlbums();
    const rows = await Promise.all(
      albums.map(async (album) => ({
        album,
        photos: (await storage.listImages(album)).length,
        viewers: viewersOf(policy, album).length,
      })),
    );
    return c.html(adminListPage(c.var.email, rows, banner(read)));
  });

  app.post('/api/albums', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const body: unknown = await c.req.json().catch(() => null);
    const name = (body as { name?: unknown } | null)?.name;
    if (typeof name !== 'string' || name.length > MAX_ALBUM_NAME || !isAlbumName(name)) {
      return c.json({ error: 'Tên album không hợp lệ' }, 400);
    }
    if (await adminAlbum(name)) return c.json({ error: 'Album đã tồn tại' }, 409);
    await storage.createAlbumMarker(name);
    storage.invalidateAlbums();
    return c.json({ album: name }, 201);
  });

  return app;
}
