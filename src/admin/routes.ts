import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Config } from '../config.js';
import type { Storage } from '../storage.js';
import type { Processor } from '../processor.js';
import type { Analyzer } from '../ai/analyzer.js';
import type { AiIndex } from '../ai/index-store.js';
import type { FaceStore } from '../faces/face-store.js';
import type { FaceRecognizer } from '../faces/recognizer.js';
import { clearFacesOf } from '../faces/setup.js';
import {
  grantViewer,
  inheritedViewersOf,
  isAdmin,
  removeAlbum,
  revokeViewer,
  viewersOf,
  type Policy,
  type PolicyRead,
} from '../access.js';
import type { EditResult } from '../policy-editor.js';
import { accessKey, albumPrefix, isAlbumName, isWithin, isImageFile, isValidNewAlbumName, isSafeName, originalKey, thumbKey, thumbsPrefix, viewKey, viewsPrefix } from '../keys.js';
import { notFoundPage } from '../views.js';
import { requireSameOrigin } from '../same-origin.js';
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
  /** Present only when AI search is configured. */
  ai?: { analyzer: Pick<Analyzer, 'missing' | 'enqueue'>; index: Pick<AiIndex, 'remove' | 'flush'> };
  /**
   * Late-bound: faces attach in the background after the server starts, so this is read per request
   * (undefined while not attached or when faces are off).
   */
  faces?: () =>
    | {
        store: Pick<FaceStore, 'faceIdsOf' | 'status' | 'removePhoto' | 'removeAlbum' | 'flush'>;
        recognizer: Pick<FaceRecognizer, 'deleteFaces'>;
      }
    | undefined;
}

type Env = { Variables: { email: string } };

const INVALID_POLICY = 'access.yaml is invalid — fix the file on S3 first';
const NO_ORIGIN = 'PUBLIC_ORIGIN is not set — editing is disabled';
const CONFLICT = 'The data just changed — reload the page';
const MAX_UPLOAD_BYTES = 31457280;
const MAX_UPLOAD_FILES = 50;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function adminRoutes(deps: AdminDeps): Hono<Env> {
  const { cfg, storage, policies, processor, ai } = deps;
  const app = new Hono<Env>();

  /** Non-admins get the same 404 as an unknown page, before any S3 call. */
  const requireAdmin: MiddlewareHandler<Env> = async (c, next) => {
    if (!isAdmin(await policies.get(), c.var.email, cfg.adminEmails)) {
      return c.html(notFoundPage(), 404);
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
      return c.json({ error: 'Server error, try again' }, 500);
    }
    console.error(err);
    return c.text('Internal Server Error', 500);
  });

  /** Drops index entries after the S3 deletes succeeded; a failed flush must not fail the delete. */
  const dropFromIndex = async (album: string, file?: string): Promise<void> => {
    if (!ai) return;
    try {
      if (file === undefined) ai.index.remove(album);
      else ai.index.remove(album, file);
      await ai.index.flush();
    } catch (err) {
      console.error('ai index cleanup failed', err);
    }
  };

  /** Removes face records + Rekognition faces of a photo (or album); never throws: a failure is logged. */
  const dropFaces = async (album: string, file?: string): Promise<void> => {
    const faces = deps.faces?.();
    if (!faces) return;
    try {
      await clearFacesOf(faces, album, file);
    } catch (err) {
      console.error('face cleanup failed', err);
    }
  };

  const albumNotFound = (c: Context<Env>) => c.json({ error: 'Album not found' }, 404);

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
  app.use('*', requireSameOrigin(cfg));

  app.get('/', async (c) => {
    const read = await policies.readForWrite();
    const policy = read.state === 'ok' ? read.policy : null;
    const albums = await storage.listAlbums();
    const rows = await Promise.all(
      albums.map(async (album) => ({
        album,
        depth: album.split('/').length - 1,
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
    if (typeof name !== 'string' || !isValidNewAlbumName(name)) {
      return c.json({ error: 'Invalid album name' }, 400);
    }
    if (await adminAlbum(name)) return c.json({ error: 'Album already exists' }, 409);
    await storage.createAlbumMarker(name);
    storage.invalidateAlbums();
    return c.json({ album: name }, 201);
  });

  app.get('/a/:album{.+}', async (c) => {
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return c.html(notFoundPage(), 404);
    const read = await policies.readForWrite();
    const policy = read.state === 'ok' ? read.policy : null;
    const viewers = viewersOf(policy, album);
    const inherited = inheritedViewersOf(policy, album).filter((v) => !viewers.includes(v.email));
    const subAlbums = (await storage.listAlbums()).filter((a) => a !== album && isWithin(a, album));
    const files = await storage.listImages(album);
    const pending = (await processor.pending(album)).length;
    // Photos with a caption or face step still missing. The album page is where photos are deleted and
    // viewers managed: a broken AI index or face store must not 500 it.
    let unanalyzed: number | 'unavailable' = 0;
    if (ai) {
      try {
        unanalyzed = (await ai.analyzer.missing(album, files)).length;
      } catch (err) {
        console.error(`AI index / face store unavailable for album ${album}`, err);
        unanalyzed = 'unavailable';
      }
    }
    return c.html(
      adminAlbumPage(c.var.email, album, viewers, files, banner(read), pending, unanalyzed, { inherited, subAlbums }),
    );
  });

  app.post('/api/albums/:album/viewers', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const body: unknown = await c.req.json().catch(() => null);
    const raw = (body as { email?: unknown } | null)?.email;
    const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email)) return c.json({ error: 'Invalid email' }, 400);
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
      return c.json({ error: 'Photo not found' }, 404);
    }
    await storage.deleteKeys([
      originalKey(cfg, album, file),
      thumbKey(cfg, album, file),
      viewKey(cfg, album, file),
    ]);
    storage.invalidateImages(album);
    processor.forget(album, file);
    await dropFromIndex(album, file);
    await dropFaces(album, file);
    return c.json({});
  });

  app.delete('/api/albums/:album', async (c) => {
    const blocked = await writeGate(c);
    if (blocked) return blocked;
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const body: unknown = await c.req.json().catch(() => null);
    if ((body as { confirm?: unknown } | null)?.confirm !== album) {
      return c.json({ error: 'The name you typed does not match' }, 400);
    }
    if (accessKey(cfg).startsWith(albumPrefix(cfg, album))) {
      return c.json({ error: 'Cannot delete the folder that holds access.yaml' }, 409);
    }
    // The album and its sub-albums, deepest first: a parent's face cleanup only sees its own faces.
    const doomed = (await storage.listAlbums())
      .filter((a) => isWithin(a, album))
      .sort((a, b) => b.split('/').length - a.split('/').length);
    // Grants first: a failed/conflicting policy write must leave the data untouched.
    const failed = editFailure(c, await deps.editor.update((p) => removeAlbum(p, album)));
    if (failed) return failed;
    // The prefixes hold the sub-albums' objects too.
    await storage.deletePrefix(albumPrefix(cfg, album));
    await storage.deletePrefix(thumbsPrefix(cfg, album));
    await storage.deletePrefix(viewsPrefix(cfg, album));
    storage.invalidateAlbums();
    for (const a of doomed) {
      storage.invalidateImages(a);
      processor.forget(a);
    }
    await dropFromIndex(album); // removes the sub-albums' entries too ("album/" prefix)
    for (const a of doomed) await dropFaces(a);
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
      return c.json({ error: 'Invalid file list' }, 400);
    }
    const wellFormed = files.every(
      (f): f is { name: string; size: number; type: string } =>
        typeof f === 'object' &&
        f !== null &&
        typeof (f as { name?: unknown }).name === 'string' &&
        typeof (f as { type?: unknown }).type === 'string' &&
        Number.isFinite((f as { size?: unknown }).size),
    );
    if (!wellFormed) return c.json({ error: 'Invalid file list' }, 400);
    const items = files as { name: string; size: number; type: string }[];

    const taken = new Set(await storage.listImagesFresh(album));
    const results: UploadResult[] = [];
    const stale: string[] = [];
    const accepted: string[] = [];
    for (const { name, size, type } of items) {
      const fail = (error: string) => results.push({ name, ok: false, error });
      // S3 presigned POST treats ${...} anywhere in the key as a substitution variable.
      if (!isSafeName(name) || originalKey(cfg, album, name).includes('${')) fail('Invalid file name');
      else if (!isImageFile(name) || !type.startsWith('image/')) fail('Not a supported image');
      else if (size <= 0) fail('Empty file');
      else if (size > MAX_UPLOAD_BYTES) fail('Larger than 30 MB');
      else if (taken.has(name)) fail('Already exists');
      else {
        taken.add(name);
        stale.push(thumbKey(cfg, album, name), viewKey(cfg, album, name));
        processor.forget(album, name);
        accepted.push(name);
        const { url, fields } = await storage.presignUpload(originalKey(cfg, album, name), type);
        results.push({ name, ok: true, url, fields });
      }
    }
    // A same-named original deleted outside the app may have left a thumbnail and a view behind.
    if (stale.length > 0) await storage.deleteKeys(stale);
    // ...and an AI index record (caption of the old photo) that the new photo must not inherit.
    if (ai && accepted.length > 0) {
      for (const name of accepted) ai.index.remove(album, name);
      ai.index.flush().catch((err) => console.error('ai index cleanup after upload failed', err));
    }
    // ...and its face records, whose faces the new photo must not inherit (fire-and-forget, logged).
    if (accepted.length > 0 && deps.faces?.()) {
      void Promise.all(accepted.map((name) => dropFaces(album, name)));
    }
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
        return c.json({ error: 'Invalid file list' }, 400);
      }
      files = requested;
    }
    return c.json({ queued: processor.enqueue(album, files) }, 202);
  });

  // Queues captioning + embedding of photos missing from the AI index; 404 when AI search is off.
  app.post('/api/albums/:album/analyze', async (c) => {
    if (!ai) return c.json({ error: 'Not found' }, 404);
    const album = c.req.param('album');
    if (!(await adminAlbum(album))) return albumNotFound(c);
    const files = await ai.analyzer.missing(album, await storage.listImagesFresh(album));
    return c.json({ queued: ai.analyzer.enqueue(album, files) }, 202);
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
