import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Config } from '../config.js';
import type { Storage } from '../storage.js';
import type { Processor } from '../processor.js';
import {
  grantViewer,
  isAdmin,
  removeAlbum,
  revokeViewer,
  viewersOf,
  type Policy,
  type PolicyRead,
} from '../access.js';
import type { EditResult } from '../policy-editor.js';
import { accessKey, albumPrefix, isAlbumName, isImageFile, isSafeName, originalKey, thumbKey, thumbsPrefix, viewKey, viewsPrefix } from '../keys.js';
import { notFoundPage } from '../views.js';
import { adminAlbumPage, adminListPage } from './views.js';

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
  processor: Pick<Processor, 'enqueue' | 'pending' | 'forget'>;
}

type Env = { Variables: { email: string } };

const INVALID_POLICY = 'access.yaml đang lỗi — sửa file trên S3 trước';
const NO_ORIGIN = 'Chưa cấu hình PUBLIC_ORIGIN — không thể chỉnh sửa';
const MAX_ALBUM_NAME = 100;
const CONFLICT = 'Dữ liệu vừa thay đổi, tải lại trang';
const MAX_UPLOAD_BYTES = 31457280;
const MAX_UPLOAD_FILES = 50;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function adminRoutes(deps: AdminDeps): Hono<Env> {
  const { cfg, storage, policies, processor } = deps;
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

  app.onError((err, c) => {
    if (c.req.path.startsWith('/admin/api/')) {
      console.error('admin api error', err);
      return c.json({ error: 'Lỗi máy chủ, thử lại' }, 500);
    }
    console.error(err);
    return c.text('Internal Server Error', 500);
  });

  const albumNotFound = (c: Context<Env>) => c.json({ error: 'Không tìm thấy album' }, 404);

  /** Maps a failed policy edit to its 409 response; null when the edit succeeded. */
  const editFailure = (c: Context<Env>, r: EditResult): Response | null =>
    r === 'conflict'
      ? c.json({ error: CONFLICT }, 409)
      : r === 'invalid'
        ? c.json({ error: INVALID_POLICY }, 409)
        : null;

  const currentViewers = async (album: string): Promise<string[]> => {
    const read = await policies.readForWrite();
    return viewersOf(read.state === 'ok' ? read.policy : null, album);
  };

  /** Admin pages must never be framed (clickjacking). */
  app.use('*', async (c, next) => {
    await next();
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
  });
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
    if (typeof name !== 'string' || name.length > MAX_ALBUM_NAME || name.includes('${') || name !== name.trim() || !isAlbumName(name)) {
      return c.json({ error: 'Tên album không hợp lệ' }, 400);
    }
    if (await adminAlbum(name)) return c.json({ error: 'Album đã tồn tại' }, 409);
    await storage.createAlbumMarker(name);
    storage.invalidateAlbums();
    return c.json({ album: name }, 201);
  });

  app.get('/a/:album', async (c) => {
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return c.html(notFoundPage(), 404);
    const read = await policies.readForWrite();
    const viewers = viewersOf(read.state === 'ok' ? read.policy : null, album);
    const files = await storage.listImages(album);
    const pending = (await processor.pending(album)).length;
    return c.html(adminAlbumPage(c.var.email, album, viewers, files, banner(read), pending));
  });

  app.post('/api/albums/:album/viewers', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const body: unknown = await c.req.json().catch(() => null);
    const raw = (body as { email?: unknown } | null)?.email;
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email)) return c.json({ error: 'Email không hợp lệ' }, 400);
    const failed = editFailure(c, await deps.editor.update((p) => grantViewer(p, email, album)));
    if (failed) return failed;
    return c.json({ viewers: await currentViewers(album) });
  });

  app.delete('/api/albums/:album/viewers/:email', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const email = c.req.param('email');
    const failed = editFailure(c, await deps.editor.update((p) => revokeViewer(p, email, album)));
    if (failed) return failed;
    return c.json({ viewers: await currentViewers(album) });
  });

  app.delete('/api/albums/:album/photos/:file', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const file = c.req.param('file');
    if (!(await storage.listImages(album)).includes(file)) {
      return c.json({ error: 'Không tìm thấy ảnh' }, 404);
    }
    await storage.deleteKeys([
      originalKey(cfg, album, file),
      thumbKey(cfg, album, file),
      viewKey(cfg, album, file),
    ]);
    storage.invalidateImages(album);
    processor.forget(album, file);
    return c.json({});
  });

  app.delete('/api/albums/:album', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const body: unknown = await c.req.json().catch(() => null);
    if ((body as { confirm?: unknown } | null)?.confirm !== album) {
      return c.json({ error: 'Tên xác nhận không khớp' }, 400);
    }
    if (accessKey(cfg).startsWith(albumPrefix(cfg, album))) {
      return c.json({ error: 'Không thể xoá thư mục chứa access.yaml' }, 409);
    }
    // Grants first: a failed/conflicting policy write must leave the data untouched.
    const failed = editFailure(c, await deps.editor.update((p) => removeAlbum(p, album)));
    if (failed) return failed;
    await storage.deletePrefix(albumPrefix(cfg, album));
    await storage.deletePrefix(thumbsPrefix(cfg, album));
    await storage.deletePrefix(viewsPrefix(cfg, album));
    storage.invalidateAlbums();
    storage.invalidateImages(album);
    processor.forget(album);
    return c.json({});
  });

  type UploadResult =
    | { name: string; ok: true; url: string; fields: Record<string, string> }
    | { name: string; ok: false; error: string };

  app.post('/api/albums/:album/uploads', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const body: unknown = await c.req.json().catch(() => null);
    const files = (body as { files?: unknown } | null)?.files;
    if (!Array.isArray(files) || files.length === 0 || files.length > MAX_UPLOAD_FILES) {
      return c.json({ error: 'Danh sách file không hợp lệ' }, 400);
    }
    const wellFormed = files.every(
      (f): f is { name: string; size: number; type: string } =>
        typeof f === 'object' &&
        f !== null &&
        typeof (f as { name?: unknown }).name === 'string' &&
        typeof (f as { type?: unknown }).type === 'string' &&
        Number.isFinite((f as { size?: unknown }).size),
    );
    if (!wellFormed) return c.json({ error: 'Danh sách file không hợp lệ' }, 400);
    const items = files as { name: string; size: number; type: string }[];

    const taken = new Set(await storage.listImagesFresh(album));
    const results: UploadResult[] = [];
    const staleThumbs: string[] = [];
    for (const { name, size, type } of items) {
      const fail = (error: string) => results.push({ name, ok: false, error });
      // S3 presigned POST treats ${...} anywhere in the key as a substitution variable.
      if (!isSafeName(name) || originalKey(cfg, album, name).includes('${')) fail('Tên file không hợp lệ');
      else if (!isImageFile(name) || !type.startsWith('image/')) fail('Không phải ảnh được hỗ trợ');
      else if (size <= 0) fail('File rỗng');
      else if (size > MAX_UPLOAD_BYTES) fail('Ảnh lớn hơn 30 MB');
      else if (taken.has(name)) fail('Đã tồn tại');
      else {
        taken.add(name);
        staleThumbs.push(thumbKey(cfg, album, name));
        const { url, fields } = await storage.presignUpload(originalKey(cfg, album, name), type);
        results.push({ name, ok: true, url, fields });
      }
    }
    // A same-named original deleted outside the app may have left a thumbnail behind.
    if (staleThumbs.length > 0) await storage.deleteKeys(staleThumbs);
    return c.json({ results });
  });

  // Queues view generation + archiving; does not touch access.yaml, so no writeGate.
  app.post('/api/albums/:album/process', async (c) => {
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const body: unknown = await c.req.json().catch(() => null);
    const requested = (body as { files?: unknown } | null)?.files;
    let files: string[];
    if (requested === undefined) {
      files = await processor.pending(album);
    } else {
      const inAlbum = new Set(await storage.listImagesFresh(album));
      if (
        !Array.isArray(requested) ||
        requested.length > MAX_UPLOAD_FILES ||
        !requested.every((f): f is string => typeof f === 'string' && inAlbum.has(f))
      ) {
        return c.json({ error: 'Danh sách file không hợp lệ' }, 400);
      }
      files = requested;
    }
    return c.json({ queued: processor.enqueue(album, files) }, 202);
  });

  app.post('/api/albums/:album/refresh', async (c) => {
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    storage.invalidateImages(album);
    storage.invalidateAlbums();
    return c.json({});
  });

  return app;
}
