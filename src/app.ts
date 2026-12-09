import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import type { Config } from './config.js';
import type { Storage } from './storage.js';
import type { Processor } from './processor.js';
import type { Policy } from './access.js';
import { allowedAlbums, canView, isManager } from './access.js';
import { authMiddleware, type VerifyFn } from './auth.js';
import { ancestorsOf, isAlbumName, isSafeName, isWithin, originalKey, splitKey, viewKey } from './keys.js';
import { isJpeg } from './renditions.js';
import { albumListPage, albumPage, notFoundPage, searchPage } from './views.js';
import type { SearchHit, Searcher } from './ai/searcher.js';
import { adminRoutes, type AdminDeps } from './admin/routes.js';
import type { FaceStore, Person } from './faces/face-store.js';
import { peopleRoutes } from './faces/people-routes.js';
import { findNames } from './faces/names.js';

export interface Deps {
  cfg: Config;
  storage: Pick<Storage, 'listAlbums' | 'listImages' | 'presignGet' | 'getBuffer'>;
  policies: { get(): Promise<Policy | null> };
  thumbnailer: { getOrCreate(album: string, file: string): Promise<Buffer | null> };
  processor: Pick<Processor, 'ensureView'>;
  verify: VerifyFn;
  admin: Omit<AdminDeps, 'cfg'>;
  /** AI photo search; undefined when AI is off. */
  search?: Pick<Searcher, 'search'>;
  /** Faces attach late (background setup): read per request; undefined while off. */
  faces?: () => { store: FaceStore } | undefined;
}

type Env = { Variables: { email: string } };

const NO_STORE = 'private, no-store';
const SEARCH_UNAVAILABLE = 'Search is unavailable right now, please try again.';

export function createApp(deps: Deps): Hono<Env> {
  const { cfg, storage, policies, thumbnailer, processor } = deps;
  const app = new Hono<Env>();

  const notFound = (c: Context<Env>) => c.html(notFoundPage(), 404);

  // Cloudflare caches by file extension (e.g. /photo/<album>/<file>.jpg) and ignores
  // the Access cookie, so every response is `private, no-store` unless a successful
  // response explicitly opted into caching (thumbnails/covers, static assets).
  app.use('*', async (c, next) => {
    await next();
    if (!(c.res.ok && c.res.headers.has('Cache-Control'))) {
      c.res.headers.set('Cache-Control', NO_STORE);
    }
  });

  /**
   * Single access guard for album routes. Returns the album's image list when
   * the album exists and is granted (and, if given, `file` is one of its
   * images); otherwise null. Order matters: listImages is only ever called for
   * an album that is a real, granted album.
   */
  async function guard(email: string, album: string, file?: string): Promise<string[] | null> {
    if (!isAlbumName(album)) return null;
    if (!(await storage.listAlbums()).includes(album)) return null;
    if (!canView(await policies.get(), email, album, cfg.adminEmails)) return null;
    if (file !== undefined && !isSafeName(file)) return null;
    const files = await storage.listImages(album);
    if (file !== undefined && !files.includes(file)) return null;
    return files;
  }

  const sendThumb = async (c: Context<Env>, album: string, file: string) => {
    const buf = await thumbnailer.getOrCreate(album, file);
    if (!buf) return notFound(c);
    return c.body(new Uint8Array(buf), 200, {
      'Content-Type': 'image/webp',
      'Cache-Control': 'private, max-age=604800',
    });
  };

  app.get('/healthz', (c) => c.text('ok'));
  app.use('/static/*', async (c, next) => {
    await next();
    if (c.res.ok) c.res.headers.set('Cache-Control', 'public, max-age=300');
  });
  app.use(
    '/static/*',
    serveStatic({ root: './public', rewriteRequestPath: (p) => p.replace(/^\/static/, '') }),
  );

  app.use('*', authMiddleware(cfg, deps.verify));

  app.get('/', async (c) => {
    const email = c.var.email;
    const policy = await policies.get();
    const visible = allowedAlbums(policy, email, await storage.listAlbums(), cfg.adminEmails);
    const seen = new Set(visible);
    // Sub-albums are reached from their parent's page; only albums with no visible parent are listed here.
    const albums = visible.filter((a) => !ancestorsOf(a).some((p) => seen.has(p)));
    return c.html(albumListPage(email, albums, isManager(policy, email, cfg.adminEmails), deps.search !== undefined));
  });

  /**
   * Person names in the query, resolved only against names set in `albums` (names are album-scoped).
   * `keys` are the candidates holding every named person, in listing order (album, then file).
   * Undefined — plain semantic search — when faces are off, nothing matched, or the face store fails.
   */
  async function resolveNames(
    query: string,
    albums: string[],
    candidates: ReadonlySet<string>,
  ): Promise<{ names: string[]; keys: Set<string>; rest: string } | undefined> {
    const faces = deps.faces?.();
    if (!faces) return undefined;
    try {
      const { matches, rest } = findNames(query, await faces.store.namesIn(albums));
      if (matches.length === 0) return undefined;
      const withAll = new Set(await faces.store.photosWithAll(matches.map((m) => m.personIds), albums));
      const keys = new Set([...candidates].filter((k) => withAll.has(k)));
      // Leftover punctuation alone ("Mon, Na!") is not something to search for.
      return { names: matches.map((m) => m.name), keys, rest: /[\p{L}\p{N}]/u.test(rest) ? rest : '' };
    } catch (err) {
      console.error(`name lookup failed for ${JSON.stringify(query)}`, err);
      return undefined;
    }
  }

  app.get('/search', async (c) => {
    const searcher = deps.search;
    if (!searcher) return notFound(c);
    const query = (c.req.query('q') ?? '').trim();
    if (!query) return c.redirect('/', 302);
    const email = c.var.email;
    // Policy, listing and searcher errors all render the friendly message (200) rather than a 500.
    let admin = false;
    try {
      const policy = await policies.get();
      admin = isManager(policy, email, cfg.adminEmails);
      const albums = allowedAlbums(policy, email, await storage.listAlbums(), cfg.adminEmails);
      const candidates = new Set<string>();
      for (const album of albums) {
        for (const file of await storage.listImages(album)) candidates.add(`${album}/${file}`);
      }
      const named = await resolveNames(query, albums, candidates);
      if (named) {
        const { names, keys, rest } = named;
        // The rest of the query ranks only the named people's photos, uncapped; a name-only query never calls the searcher.
        const ranked =
          rest && keys.size > 0
            ? (await searcher.search(rest, keys, keys.size)).filter((h) => keys.has(`${h.album}/${h.file}`))
            : [];
        const seen = new Set(ranked.map((h) => `${h.album}/${h.file}`));
        const hits: SearchHit[] = [...ranked];
        for (const key of keys) {
          if (seen.has(key)) continue;
          hits.push({ ...splitKey(key), caption: '', score: 0 });
        }
        return c.html(searchPage(email, query, hits, admin, undefined, names));
      }
      const hits = await searcher.search(query, candidates);
      // Never trust the searcher to stay inside the candidates: only granted photos are rendered.
      const visible = hits.filter((h) => candidates.has(`${h.album}/${h.file}`));
      return c.html(searchPage(email, query, visible, admin));
    } catch (err) {
      console.error(`search failed for ${JSON.stringify(query)}`, err);
      return c.html(searchPage(email, query, [], admin, SEARCH_UNAVAILABLE));
    }
  });

  /** Sub-albums of `album` (all viewable once `album` is), parents before children. */
  const subAlbumsOf = async (album: string): Promise<string[]> =>
    (await storage.listAlbums()).filter((a) => a !== album && isWithin(a, album));

  app.get('/a/:album{.+}', async (c) => {
    const album = c.req.param('album');
    const files = await guard(c.var.email, album);
    if (!files) return notFound(c);
    const policy = await policies.get();
    const admin = isManager(policy, c.var.email, cfg.adminEmails);
    const depth = album.split('/').length;
    const nav = {
      parents: ancestorsOf(album).map((a) => ({ album: a, visible: canView(policy, c.var.email, a, cfg.adminEmails) })),
      children: (await subAlbumsOf(album)).filter((a) => a.split('/').length === depth + 1),
    };
    // People are best effort: a faces failure never takes the album page down.
    let people: Person[] = [];
    const faces = deps.faces?.();
    if (faces) {
      try {
        people = await faces.store.peopleInAlbum(album, files); // live listing: skips photos deleted outside the app
      } catch (err) {
        console.error(`people lookup failed for ${album}`, err);
      }
    }
    let shown = files;
    let filter: { personId: string; label: string } | undefined;
    const wanted = c.req.query('person');
    const person = wanted === undefined ? undefined : people.find((p) => p.personId === wanted);
    if (faces && person) {
      try {
        const keys = new Set(await faces.store.photosWithAll([new Set([person.personId])], [album]));
        shown = files.filter((f) => keys.has(`${album}/${f}`));
        filter = { personId: person.personId, label: person.name ?? 'Unnamed' };
      } catch (err) {
        console.error(`person filter failed for ${album}`, err);
      }
    }
    return c.html(albumPage(c.var.email, album, shown, admin, people, filter, nav));
  });

  // First own photo, else the first photo of a sub-album (depth-first).
  app.get('/cover/:album{.+}', async (c) => {
    const album = c.req.param('album');
    const files = await guard(c.var.email, album);
    if (!files) return notFound(c);
    if (files.length > 0) return sendThumb(c, album, files[0]!);
    for (const sub of await subAlbumsOf(album)) {
      const subFiles = await storage.listImages(sub);
      if (subFiles.length > 0) return sendThumb(c, sub, subFiles[0]!);
    }
    return notFound(c);
  });

  /** Album page routes take `<album path>/<file>` as one param (album slashes literal or %2F); files hold no '/'. */
  const photoParam = (c: Context<Env>) => splitKey(c.req.param('key') ?? '');

  app.get('/thumb/:key{.+}', async (c) => {
    const { album, file } = photoParam(c);
    if (!(await guard(c.var.email, album, file))) return notFound(c);
    return sendThumb(c, album, file);
  });

  // 2560px viewing copy (generated on demand); falls back to the original when
  // there is no copy to make (non-JPG, missing or undecodable original).
  const sendView = async (c: Context<Env>) => {
    const { album, file } = photoParam(c);
    if (!(await guard(c.var.email, album, file))) return notFound(c);
    let hasView = false;
    if (isJpeg(file)) {
      try {
        hasView = await processor.ensureView(album, file);
      } catch (err) {
        console.error(`ensureView failed for ${album}/${file}`, err);
      }
    }
    const key = hasView ? viewKey(cfg, album, file) : originalKey(cfg, album, file);
    return c.redirect(await storage.presignGet(key), 302);
  };

  app.get('/view/:key{.+}', sendView);
  app.get('/photo/:key{.+}', sendView);

  app.get('/download/:key{.+}', async (c) => {
    const { album, file } = photoParam(c);
    if (!(await guard(c.var.email, album, file))) return notFound(c);
    return c.redirect(await storage.presignGet(originalKey(cfg, album, file), 600, file), 302);
  });

  app.route('/', peopleRoutes({ cfg, storage, policies, faces: deps.faces, guard }));

  app.route('/admin', adminRoutes({ cfg, ...deps.admin }));

  app.notFound(notFound);

  return app;
}
