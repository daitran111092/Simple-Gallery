import { Hono, type Context } from 'hono';
import type { Config } from '../config.js';
import type { Storage } from '../storage.js';
import { canEditPeople, type Policy } from '../access.js';
import { faceCropKey, isAlbumName } from '../keys.js';
import { notFoundPage } from '../views.js';
import { requireSameOrigin } from '../same-origin.js';
import type { FaceStore } from './face-store.js';
import { accentedKey, cleanName } from './names.js';

type Env = { Variables: { email: string } };

export interface PeopleDeps {
  cfg: Config;
  storage: Pick<Storage, 'listAlbums' | 'getBuffer'>;
  policies: { get(): Promise<Policy | null> };
  /** Late-bound: undefined until (or unless) faces are set up. Read per request. */
  faces?: () => { store: FaceStore } | undefined;
  /** The app's album access guard: non-null iff the album (and file, if given) exists and is viewable. */
  guard(email: string, album: string, file?: string): Promise<string[] | null>;
}

const INVALID_NAME = 'Name must be 1–50 characters';
const SAVE_FAILED = 'Could not save, try again';
const TOGETHER = "These two people appear together in a photo, so they can't be the same person.";
const mergeMessage = (name: string) =>
  `"${name}" already exists in this album. Merge this group into ${name}? All photos of both groups, in every album, will be treated as the same person.`;

/** Face crops (`GET /face/:faceId`) and naming/merging people (`POST /api/albums/:album/people/:personId/name`). Mount after auth. */
export function peopleRoutes(deps: PeopleDeps): Hono<Env> {
  const { cfg, storage, policies, guard } = deps;
  const app = new Hono<Env>();
  const notFoundJson = (c: Context<Env>) => c.json({ error: 'Not found' }, 404);

  app.get('/face/:faceId', async (c) => {
    const faces = deps.faces?.();
    if (!faces) return c.html(notFoundPage(), 404);
    const owner = await faces.store.personOfFace(c.req.param('faceId'));
    // Through the album guard: the photo must still be listed and the user must view its album.
    if (!owner || !(await guard(c.var.email, owner.album, owner.file))) return c.html(notFoundPage(), 404);
    const buf = await storage.getBuffer(faceCropKey(cfg, c.req.param('faceId')));
    if (!buf) return c.html(notFoundPage(), 404);
    return c.body(new Uint8Array(buf), 200, {
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'private, max-age=604800',
    });
  });

  app.post('/api/albums/:album{.+}/people/:personId/name', requireSameOrigin(cfg), async (c) => {
    const faces = deps.faces?.();
    if (!faces) return notFoundJson(c);
    const { album, personId } = c.req.param();
    const email = c.var.email;
    // Access first, before reading the body, so a stranger learns nothing from validation errors.
    if (!isAlbumName(album) || !(await storage.listAlbums()).includes(album)) return notFoundJson(c);
    if (!canEditPeople(await policies.get(), email, album, cfg.adminEmails)) return notFoundJson(c);
    const { store } = faces;
    const people = await store.peopleInAlbum(album);
    if (!people.some((p) => p.personId === personId)) return notFoundJson(c);

    const body: unknown = await c.req.json().catch(() => null);
    const { name: rawName, merge } = (body ?? {}) as { name?: unknown; merge?: unknown };
    if (merge !== undefined && typeof merge !== 'boolean') return c.json({ error: 'Invalid request' }, 400);
    const name = typeof rawName === 'string' ? cleanName(rawName) : null;
    if (name === null) return c.json({ error: INVALID_NAME }, 400);

    const save = async (result: Record<string, unknown>) => {
      try {
        await store.flush();
      } catch (err) {
        console.error(`saving people of ${album} failed`, err);
        return c.json({ error: SAVE_FAILED }, 500);
      }
      return c.json(result, 200);
    };

    if (name === undefined) {
      store.setName(album, personId, undefined);
      return save({ status: 'cleared' });
    }

    // peopleInAlbum is sorted by photos, most first: the first match is the merge target.
    const key = accentedKey(name);
    const same = people.find((p) => p.personId !== personId && p.name !== undefined && accentedKey(p.name) === key);
    if (!same) {
      store.setName(album, personId, name);
      return save({ status: 'named' });
    }
    if (await store.sharePhoto(personId, same.personId)) {
      store.setName(album, personId, name);
      return save({ status: 'kept-separate', message: TOGETHER });
    }
    if (merge === undefined) {
      return c.json({ status: 'confirm-merge', message: mergeMessage(same.name!), into: same.personId }, 409);
    }
    if (merge) {
      store.merge(personId, same.personId, album, email);
      return save({ status: 'merged', personId: same.personId });
    }
    store.setName(album, personId, name);
    return save({ status: 'named' });
  });

  return app;
}
