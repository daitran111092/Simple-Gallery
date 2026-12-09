import { describe, it, expect, vi } from 'vitest';
import { createApp, type Deps } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Policy } from '../src/access.js';
import { canEditPeople } from '../src/access.js';
import { FaceStore, type FaceRecord } from '../src/faces/face-store.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const ORIGIN = 'https://g.example.com';
const cfg: Config = {
  awsRegion: 'us-east-1',
  bucket: 'b',
  rootPrefix: '',
  accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't.cloudflareaccess.com',
  cfAccessAud: 'aud',
  adminEmails: [],
  publicOrigin: ORIGIN,
  port: 3000,
};

const images: Record<string, string[]> = {
  A: ['1.jpg', '2.jpg', '3.jpg', '4.jpg', '5.jpg'],
  'A/Sub': ['s.jpg'],
  B: ['b.jpg'],
};

const face = (faceId: string, personId: string): FaceRecord => ({
  faceId, personId, confidence: 99, box: { l: 0.1, t: 0.1, w: 0.2, h: 0.2 },
});

/**
 * Album A: p1 in 1.jpg and 2.jpg, p2 in 3.jpg, p3 and p4 together in 5.jpg.
 * Album B (alice cannot view): p1 in b.jpg.
 */
async function seed(store: FaceStore) {
  store.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
  store.recordPhoto('A', '2.jpg', [face('f2', 'p1')]);
  store.recordPhoto('A', '3.jpg', [face('f3', 'p2')]);
  store.recordPhoto('A', '5.jpg', [face('f5a', 'p3'), face('f5b', 'p4')]);
  store.recordPhoto('B', 'b.jpg', [face('fb', 'p1')]);
  await store.flush();
}

async function makeDeps(opts: { faces?: boolean; flushRejects?: boolean } = {}) {
  const policy: Policy = {
    admins: new Set(['admin@x.com']),
    users: new Map([['alice@x.com', new Set(['A'])]]),
  };
  const docs = fakeDocStorage('_ai/faces.json');
  const store = new FaceStore(docs.storage, cfg);
  await seed(store);
  if (opts.flushRejects) vi.spyOn(store, 'flush').mockRejectedValue(new Error('s3 boom'));
  const getBuffer = vi.fn(async (key: string) => (key.startsWith('_faces/') ? Buffer.from(`JPEG:${key}`) : null));
  const deps: Deps = {
    cfg,
    storage: {
      listAlbums: async () => Object.keys(images),
      listImages: async (album: string) => images[album] ?? [],
      presignGet: async (k) => k,
      getBuffer,
    },
    policies: { get: async () => policy },
    thumbnailer: { getOrCreate: async () => null },
    processor: { ensureView: async () => true },
    verify: async (token) => {
      if (token === 't-admin') return 'admin@x.com';
      if (token === 't-alice') return 'alice@x.com';
      if (token === 't-stranger') return 'stranger@x.com';
      throw new Error('bad token');
    },
    admin: {
      storage: {
        listAlbums: async () => Object.keys(images),
        listImages: async (album: string) => images[album] ?? [],
        listImagesFresh: async (album: string) => images[album] ?? [],
        invalidateAlbums: () => {},
        invalidateImages: () => {},
        createAlbumMarker: async () => {},
        deleteKeys: async () => {},
        deletePrefix: async () => 0,
        presignUpload: async () => ({ url: '', fields: {} }),
      },
      policies: { get: async () => policy, readForWrite: async () => ({ state: 'ok', policy, etag: 'e' }) },
      editor: { update: async () => 'ok' },
    },
    ...(opts.faces === false ? {} : { faces: () => ({ store }) }),
  };
  return { deps, store, docs, getBuffer };
}

const hdr = (token: string) => ({ 'Cf-Access-Jwt-Assertion': token });
const post = (token: string, body: unknown, extra: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { ...hdr(token), Origin: ORIGIN, 'Content-Type': 'application/json', ...extra },
  body: JSON.stringify(body),
});
const nameUrl = (album: string, personId: string) =>
  `/api/albums/${encodeURIComponent(album)}/people/${encodeURIComponent(personId)}/name`;

const TOGETHER = "These two people appear together in a photo, so they can't be the same person.";
const mergeMsg = (n: string) =>
  `"${n}" already exists in this album. Merge this group into ${n}? All photos of both groups, in every album, will be treated as the same person.`;

describe('canEditPeople', () => {
  it('equals canView', () => {
    const policy: Policy = { admins: new Set(['admin@x.com']), users: new Map([['alice@x.com', new Set(['A'])]]) };
    expect(canEditPeople(policy, 'alice@x.com', 'A', [])).toBe(true);
    expect(canEditPeople(policy, 'Alice@X.com', 'A', [])).toBe(true);
    expect(canEditPeople(policy, 'alice@x.com', 'B', [])).toBe(false);
    expect(canEditPeople(policy, 'admin@x.com', 'B', [])).toBe(true);
    expect(canEditPeople(null, 'x@x.com', 'A', ['x@x.com'])).toBe(true);
    expect(canEditPeople(null, 'alice@x.com', 'A', ['x@x.com'])).toBe(false);
  });
});

describe('GET /face/:faceId', () => {
  it('serves the crop to a viewer of the album, cached privately', async () => {
    const { deps, getBuffer } = await makeDeps();
    const res = await createApp(deps).request('/face/f1', { headers: hdr('t-alice') });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    expect(res.headers.get('cache-control')).toBe('private, max-age=604800');
    expect(await res.text()).toBe('JPEG:_faces/f1.jpg');
    expect(getBuffer).toHaveBeenCalledWith('_faces/f1.jpg');
  });

  it('404s a face of an album the user cannot view, without reading the crop', async () => {
    const { deps, getBuffer } = await makeDeps();
    const res = await createApp(deps).request('/face/fb', { headers: hdr('t-alice') });
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(getBuffer).not.toHaveBeenCalled();
    // An admin can view album B.
    expect((await createApp(deps).request('/face/fb', { headers: hdr('t-admin') })).status).toBe(200);
  });

  it('404s an unknown face id', async () => {
    const { deps, getBuffer } = await makeDeps();
    const res = await createApp(deps).request('/face/nope', { headers: hdr('t-alice') });
    expect(res.status).toBe(404);
    expect(getBuffer).not.toHaveBeenCalled();
  });

  it('404s when the photo of the face is no longer listed', async () => {
    const { deps, store } = await makeDeps();
    store.recordPhoto('A', 'gone.jpg', [face('fg', 'p9')]);
    await store.flush();
    expect((await createApp(deps).request('/face/fg', { headers: hdr('t-alice') })).status).toBe(404);
  });

  it('404s when the crop is missing', async () => {
    const { deps, getBuffer } = await makeDeps();
    getBuffer.mockResolvedValue(null);
    expect((await createApp(deps).request('/face/f1', { headers: hdr('t-alice') })).status).toBe(404);
  });

  it('404s when faces are off (no accessor, or accessor not attached yet)', async () => {
    const off = await makeDeps({ faces: false });
    expect((await createApp(off.deps).request('/face/f1', { headers: hdr('t-alice') })).status).toBe(404);
    const late = await makeDeps();
    let attached: { store: FaceStore } | undefined;
    const app = createApp({ ...late.deps, faces: () => attached });
    expect((await app.request('/face/f1', { headers: hdr('t-alice') })).status).toBe(404);
    attached = { store: late.store };
    expect((await app.request('/face/f1', { headers: hdr('t-alice') })).status).toBe(200);
  });

  it('requires authentication', async () => {
    const { deps } = await makeDeps();
    expect((await createApp(deps).request('/face/f1')).status).toBe(403);
  });
});

describe('POST /api/albums/:album/people/:personId/name', () => {
  it('names a person in a sub-album the viewer sees through its parent', async () => {
    const { deps, store, docs } = await makeDeps();
    store.recordPhoto('A/Sub', 's.jpg', [face('fs', 'p9')]);
    await store.flush();
    const res = await createApp(deps).request(nameUrl('A/Sub', 'p9'), post('t-alice', { name: 'Bé' }));
    expect(res.status).toBe(200);
    expect(docs.json().names).toEqual({ 'A/Sub': { p9: 'Bé' } });
    // ...also when a proxy has turned the encoded slash back into a literal one.
    const literal = await createApp(deps).request('/api/albums/A/Sub/people/p9/name', post('t-alice', { name: 'Na' }));
    expect(literal.status).toBe(200);
  });

  it('lets a non-admin viewer of the album name a person, saved before responding', async () => {
    const { deps, store, docs } = await makeDeps();
    const res = await createApp(deps).request(nameUrl('A', 'p1'), post('t-alice', { name: '  Mon ' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'named' });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(docs.json().names).toEqual({ A: { p1: 'Mon' } });
    expect((await store.peopleInAlbum('A')).find((p) => p.personId === 'p1')!.name).toBe('Mon');
  });

  it('clears a name with an empty string', async () => {
    const { deps, store, docs } = await makeDeps();
    store.setName('A', 'p1', 'Mon');
    await store.flush();
    const res = await createApp(deps).request(nameUrl('A', 'p1'), post('t-alice', { name: '   ' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'cleared' });
    expect(docs.json().names).toEqual({});
  });

  it('404s a stranger and a viewer of another album, changing nothing', async () => {
    const { deps, docs } = await makeDeps();
    const app = createApp(deps);
    const puts = docs.storage.putConditionalEtag.mock.calls.length;
    expect((await app.request(nameUrl('A', 'p1'), post('t-stranger', { name: 'Mon' }))).status).toBe(404);
    expect((await app.request(nameUrl('B', 'p1'), post('t-alice', { name: 'Mon' }))).status).toBe(404);
    expect(docs.storage.putConditionalEtag.mock.calls.length).toBe(puts);
    expect(docs.json().names).toEqual({});
  });

  it('404s a person without a face in this album, and an unknown album', async () => {
    const { deps } = await makeDeps();
    const app = createApp(deps);
    // p2 only has faces in A; the admin may view B but p2 is not in B.
    expect((await app.request(nameUrl('B', 'p2'), post('t-admin', { name: 'Mon' }))).status).toBe(404);
    expect((await app.request(nameUrl('A', 'nobody'), post('t-alice', { name: 'Mon' }))).status).toBe(404);
    expect((await app.request(nameUrl('Z', 'p1'), post('t-admin', { name: 'Mon' }))).status).toBe(404);
  });

  it('404s when faces are off', async () => {
    const { deps } = await makeDeps({ faces: false });
    expect((await createApp(deps).request(nameUrl('A', 'p1'), post('t-alice', { name: 'Mon' }))).status).toBe(404);
  });

  it.each([
    ['wrong Origin', { Origin: 'https://evil.example.com' }],
    ['no Origin', { Origin: '' }],
    ['form content type', { 'Content-Type': 'application/x-www-form-urlencoded' }],
    ['text content type', { 'Content-Type': 'text/plain' }],
  ])('403s a cross-site request (%s), changing nothing', async (_label, extra) => {
    const { deps, docs } = await makeDeps();
    const res = await createApp(deps).request(nameUrl('A', 'p1'), post('t-alice', { name: 'Mon' }, extra));
    expect(res.status).toBe(403);
    expect(docs.json().names).toEqual({});
  });

  it('403s when PUBLIC_ORIGIN is not configured', async () => {
    const { deps } = await makeDeps();
    const app = createApp({ ...deps, cfg: { ...cfg, publicOrigin: undefined } });
    expect((await app.request(nameUrl('A', 'p1'), post('t-alice', { name: 'Mon' }))).status).toBe(403);
  });

  it.each([
    ['too long', { name: 'x'.repeat(51) }],
    ['control character', { name: 'Mo\u0007n' }],
    ['not a string', { name: 42 }],
    ['missing', {}],
  ])('400s an invalid body (%s)', async (_label, body) => {
    const { deps, docs } = await makeDeps();
    const res = await createApp(deps).request(nameUrl('A', 'p1'), post('t-alice', body));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Name must be 1–50 characters' });
    expect(docs.json().names).toEqual({});
  });

  it('400s a non-boolean merge', async () => {
    const { deps, docs } = await makeDeps();
    const res = await createApp(deps).request(nameUrl('A', 'p1'), post('t-alice', { name: 'Mon', merge: 'yes' }));
    expect(res.status).toBe(400);
    expect(docs.json().names).toEqual({});
  });

  it('400s malformed JSON', async () => {
    const { deps } = await makeDeps();
    const res = await createApp(deps).request(nameUrl('A', 'p1'), {
      method: 'POST',
      headers: { ...hdr('t-alice'), Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: '{not json',
    });
    expect(res.status).toBe(400);
  });

  it('500s with a retry message when saving fails', async () => {
    const { deps } = await makeDeps({ flushRejects: true });
    const res = await createApp(deps).request(nameUrl('A', 'p1'), post('t-alice', { name: 'Mon' }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not save, try again' });
  });

  describe('same name as another person in the album', () => {
    async function named() {
      const m = await makeDeps();
      m.store.setName('A', 'p1', 'Mon');
      m.store.setName('A', 'p3', 'Tí');
      await m.store.flush();
      return { ...m, app: createApp(m.deps) };
    }

    it('asks to confirm a merge (409) without changing anything', async () => {
      const { app, docs } = await named();
      const before = JSON.stringify(docs.json());
      const res = await app.request(nameUrl('A', 'p2'), post('t-alice', { name: 'mon' }));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ status: 'confirm-merge', message: mergeMsg('Mon'), into: 'p1' });
      expect(JSON.stringify(docs.json())).toBe(before);
    });

    it('matches names by accented key, not accent-insensitively', async () => {
      const { app, docs } = await named();
      // "Ti" is a different accented key than "Tí": no merge question.
      const res = await app.request(nameUrl('A', 'p2'), post('t-alice', { name: 'Ti' }));
      expect(await res.json()).toEqual({ status: 'named' });
      expect(docs.json().names.A).toEqual({ p1: 'Mon', p2: 'Ti', p3: 'Tí' });
    });

    it('merge: true merges into the existing person, recording who merged', async () => {
      const { app, docs, store } = await named();
      const res = await app.request(nameUrl('A', 'p2'), post('t-alice', { name: 'Mon', merge: true }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'merged', personId: 'p1' });
      const doc = docs.json();
      expect(doc.faces.f3.personId).toBe('p1');
      expect(doc.merges).toEqual([expect.objectContaining({ from: 'p2', into: 'p1', album: 'A', by: 'alice@x.com' })]);
      const people = await store.peopleInAlbum('A');
      expect(people.find((p) => p.personId === 'p1')).toMatchObject({ name: 'Mon', photos: 3 });
      expect(people.find((p) => p.personId === 'p2')).toBeUndefined();
    });

    it('merge: false keeps two persons with the same name', async () => {
      const { app, docs } = await named();
      const res = await app.request(nameUrl('A', 'p2'), post('t-alice', { name: 'Mon', merge: false }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'named' });
      const doc = docs.json();
      expect(doc.names.A).toMatchObject({ p1: 'Mon', p2: 'Mon' });
      expect(doc.faces.f3.personId).toBe('p2');
      expect(doc.merges).toEqual([]);
    });

    it('never merges persons who appear together in a photo, even with merge: true', async () => {
      const { app, docs } = await named();
      for (const merge of [undefined, true]) {
        const res = await app.request(nameUrl('A', 'p4'), post('t-alice', { name: 'Tí', merge }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: 'kept-separate', message: TOGETHER });
      }
      const doc = docs.json();
      expect(doc.names.A).toMatchObject({ p3: 'Tí', p4: 'Tí' });
      expect(doc.faces.f5b.personId).toBe('p4');
      expect(doc.merges).toEqual([]);
    });

    it('renaming a person to its own name is not a merge question', async () => {
      const { app } = await named();
      const res = await app.request(nameUrl('A', 'p1'), post('t-alice', { name: 'MON' }));
      expect(await res.json()).toEqual({ status: 'named' });
    });

    it('with several matches, merges into the one with the most photos', async () => {
      const { app, store } = await named();
      store.setName('A', 'p3', 'Mon'); // p3: 1 photo, p1: 2 photos
      await store.flush();
      const res = await app.request(nameUrl('A', 'p2'), post('t-alice', { name: 'Mon' }));
      expect(res.status).toBe(409);
      expect((await res.json()).into).toBe('p1');
    });

    it('ignores a same-named person in an album the merge is not about', async () => {
      const m = await makeDeps();
      m.store.setName('B', 'p1', 'Mon');
      await m.store.flush();
      const res = await createApp(m.deps).request(nameUrl('A', 'p2'), post('t-alice', { name: 'Mon' }));
      expect(await res.json()).toEqual({ status: 'named' });
    });
  });
});
