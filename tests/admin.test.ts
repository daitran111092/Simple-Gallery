import { describe, it, expect, vi } from 'vitest';
import { createApp, type Deps } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Policy, PolicyRead } from '../src/access.js';
import type { EditResult } from '../src/policy-editor.js';

const ORIGIN = 'https://g.example.com';
const WEIRD = 'Đà Lạt #1';

const baseCfg: Config = {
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

const IMAGES: Record<string, string[]> = {
  al: ['a.jpg', 'b.png'],
  empty: [],
  [WEIRD]: ['ảnh 50%.jpg', 'x.png'],
};

function makeDeps(
  opts: {
    read?: PolicyRead['state'];
    publicOrigin?: string | null;
    edit?: EditResult;
    accessFileKey?: string;
    pending?: string[];
    ai?: boolean;
    missing?: string[];
    flushRejects?: boolean;
    missingRejects?: boolean;
    counts?: { any: number; caption: number; faces: number; moderation: number };
    steps?: ('caption' | 'faces' | 'moderation')[];
    faces?: boolean;
    deleteFacesRejects?: boolean;
    images?: Record<string, string[]>;
    users?: [string, string[]][];
    creators?: string[];
    owners?: [string, string][];
  } = {},
) {
  const images = opts.images ?? IMAGES;
  const log: string[] = [];
  const mutated: { policy: Policy | null } = { policy: null };
  let policy: Policy = {
    admins: new Set(['admin@x.com']),
    users: opts.users
      ? new Map(opts.users.map(([e, a]) => [e, new Set(a)]))
      : new Map([
          ['alice@x.com', new Set(['al'])],
          ['bob@x.com', new Set(['al', 'empty'])],
        ]),
    creators: new Set(opts.creators ?? []),
    owners: new Map(opts.owners ?? []),
  };
  const readNow = (): PolicyRead =>
    opts.read === 'invalid'
      ? { state: 'invalid', etag: 'e' }
      : opts.read === 'missing'
        ? { state: 'missing' }
        : { state: 'ok', policy, etag: 'e' };
  const cfg: Config = {
    ...baseCfg,
    accessFileKey: opts.accessFileKey ?? baseCfg.accessFileKey,
    publicOrigin: opts.publicOrigin === null ? undefined : (opts.publicOrigin ?? ORIGIN),
  };
  const spies = {
    listImages: vi.fn(async (album: string) => images[album] ?? []),
    listImagesFresh: vi.fn(async (album: string) => images[album] ?? []),
    invalidateAlbums: vi.fn(),
    invalidateImages: vi.fn(),
    createAlbumMarker: vi.fn(async (_album: string) => {}),
    deleteKeys: vi.fn(async (_keys: string[]) => {
      log.push('deleteKeys');
    }),
    deletePrefix: vi.fn(async (prefix: string) => {
      log.push(`deletePrefix:${prefix}`);
      return 0;
    }),
    presignUpload: vi.fn(async (_key: string, _type: string) => ({ url: 'u', fields: {} })),
    readForWrite: vi.fn(async () => readNow()),
    enqueue: vi.fn((_album: string, files: string[]) => files.length),
    pending: vi.fn(async (_album: string) => opts.pending ?? []),
    forget: vi.fn((_album: string, _file?: string) => {}),
    missing: vi.fn(async (_album: string, _files: string[]) => {
      if (opts.missingRejects) throw new Error('index boom');
      return opts.missing ?? [];
    }),
    missingCounts: vi.fn(async (_album: string, _files: string[]) => {
      if (opts.missingRejects) throw new Error('index boom');
      return opts.counts ?? { any: 0, caption: 0, faces: 0, moderation: 0 };
    }),
    enabledSteps: vi.fn(() => opts.steps ?? ['caption', 'faces', 'moderation']),
    aiEnqueue: vi.fn((_album: string, files: string[], _only?: string) => files.length),
    remove: vi.fn((_album: string, _file?: string) => {
      log.push('remove');
    }),
    flush: vi.fn(async () => {
      log.push('flush');
      if (opts.flushRejects) throw new Error('flush boom');
    }),
    faceIdsOf: vi.fn(async (_album: string, file?: string) => {
      log.push('faceIdsOf');
      return file === undefined ? ['f1', 'f2', 'f3'] : [`${file}-1`, `${file}-2`];
    }),
    removePhoto: vi.fn((_album: string, _file: string) => {
      log.push('removePhoto');
    }),
    removeAlbum: vi.fn((_album: string) => {
      log.push('removeAlbum');
    }),
    faceFlush: vi.fn(async () => {
      log.push('faceFlush');
    }),
    deleteFaces: vi.fn(async (_ids: string[]) => {
      log.push('deleteFaces');
      if (opts.deleteFacesRejects) throw new Error('rek boom');
    }),
    update: vi.fn(async (m: (p: Policy) => Policy) => {
      log.push('update');
      mutated.policy = m(policy);
      const result = opts.edit ?? ('ok' as EditResult);
      if (result === 'ok') policy = mutated.policy; // stateful: later reads see the change
      return result;
    }),
  };
  const listAlbums = vi.fn(async () => Object.keys(images));
  const deps: Deps = {
    cfg,
    storage: { listAlbums, listImages: spies.listImages, presignGet: async (k) => k, getBuffer: async () => null },
    policies: { get: async () => policy },
    thumbnailer: { getOrCreate: async () => null },
    verify: async (token) => {
      if (token === 't-admin') return 'admin@x.com';
      if (token === 't-alice') return 'alice@x.com';
      if (token === 't-cara') return 'cara@x.com';
      throw new Error('bad token');
    },
    admin: {
      storage: {
        listAlbums,
        listImages: spies.listImages,
        listImagesFresh: spies.listImagesFresh,
        invalidateAlbums: spies.invalidateAlbums,
        invalidateImages: spies.invalidateImages,
        createAlbumMarker: spies.createAlbumMarker,
        deleteKeys: spies.deleteKeys,
        deletePrefix: spies.deletePrefix,
        presignUpload: spies.presignUpload,
      },
      policies: { get: async () => policy, readForWrite: spies.readForWrite },
      editor: { update: spies.update },
      processor: { enqueue: spies.enqueue, pending: spies.pending, forget: spies.forget },
      ...(opts.ai
        ? {
            ai: {
              analyzer: {
                missing: spies.missing,
                missingCounts: spies.missingCounts,
                enabledSteps: spies.enabledSteps,
                enqueue: spies.aiEnqueue,
              },
              index: { remove: spies.remove, flush: spies.flush },
            },
          }
        : {}),
      ...(opts.faces
        ? {
            faces: () => ({
              store: {
                faceIdsOf: spies.faceIdsOf,
                status: async () => 'done' as const,
                removePhoto: spies.removePhoto,
                removeAlbum: spies.removeAlbum,
                flush: spies.faceFlush,
              },
              recognizer: { deleteFaces: spies.deleteFaces },
            }),
          }
        : {}),
    },
  };
  return { deps, spies, listAlbums, log, mutated };
}

const hdr = (token: string) => ({ 'Cf-Access-Jwt-Assertion': token });
const del = (token: string, body?: unknown, extra: Record<string, string> = {}) => ({
  method: 'DELETE',
  headers: { ...hdr(token), Origin: ORIGIN, 'Content-Type': 'application/json', ...extra },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const post = (token: string, body: unknown, extra: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { ...hdr(token), Origin: ORIGIN, 'Content-Type': 'application/json', ...extra },
  body: JSON.stringify(body),
});

function expectNoWrites(spies: ReturnType<typeof makeDeps>['spies']) {
  for (const k of [
    'createAlbumMarker',
    'deleteKeys',
    'deletePrefix',
    'presignUpload',
    'invalidateAlbums',
    'invalidateImages',
    'update',
  ] as const) {
    expect(spies[k], k).not.toHaveBeenCalled();
  }
}

describe('admin guard', () => {
  it.each([
    ['GET', '/admin'],
    ['POST', '/admin/api/albums'],
  ])('non-admin %s %s → 404 page, no storage/editor calls', async (method, url) => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(
      url,
      method === 'GET' ? { headers: hdr('t-alice') } : post('t-alice', { name: 'x' }),
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Page not found.');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expectNoWrites(spies);
    expect(spies.listImages).not.toHaveBeenCalled();
    expect(spies.readForWrite).not.toHaveBeenCalled();
  });

  it('unauthenticated /admin → 403', async () => {
    const app = createApp(makeDeps().deps);
    expect((await app.request('/admin')).status).toBe(403);
  });

  it('uses ADMIN_EMAILS when the policy is unavailable', async () => {
    const { deps } = makeDeps({ read: 'missing' });
    deps.cfg = { ...deps.cfg, adminEmails: ['alice@x.com'] };
    deps.policies = { get: async () => null };
    deps.admin.policies = { ...deps.admin.policies, get: async () => null };
    const app = createApp(deps);
    expect((await app.request('/admin', { headers: hdr('t-alice') })).status).toBe(200);
  });
});

describe('GET /admin', () => {
  it('lists albums with photo and viewer counts', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/admin', { headers: hdr('t-admin') });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    const body = await res.text();
    expect(body).toContain('href="/admin/a/al"');
    expect(body).toContain('2 photos');
    expect(body).toContain('2 viewers');
    expect(body).toContain('href="/admin/a/empty"');
    expect(body).toContain('0 photos');
    expect(body).toContain('1 viewer<');
    expect(body).toContain('id="create-album"');
    expect(body).toContain('src="/static/admin.js"');
    expect(body).toContain('<a href="/admin">Manage</a>');
    expect(body).not.toContain('class="banner"');
  });

  it('shows the invalid-policy banner and still renders rows', async () => {
    const app = createApp(makeDeps({ read: 'invalid' }).deps);
    const body = await (await app.request('/admin', { headers: hdr('t-admin') })).text();
    expect(body).toContain('access.yaml is invalid — fix the file on S3 first');
    expect(body).toContain('href="/admin/a/al"');
  });

  it('shows the PUBLIC_ORIGIN banner when unset', async () => {
    const app = createApp(makeDeps({ publicOrigin: null }).deps);
    const body = await (await app.request('/admin', { headers: hdr('t-admin') })).text();
    expect(body).toContain('PUBLIC_ORIGIN is not set — editing is disabled');
    expect(body).toContain('href="/admin/a/al"');
  });

  it('shows Manage in the header for admins only', async () => {
    const app = createApp(makeDeps().deps);
    const asAdmin = await (await app.request('/', { headers: hdr('t-admin') })).text();
    expect(asAdmin).toContain('<a href="/admin">Manage</a>');
    const asAdminAlbum = await (await app.request('/a/al', { headers: hdr('t-admin') })).text();
    expect(asAdminAlbum).toContain('<a href="/admin">Manage</a>');
    for (const url of ['/', '/a/al']) {
      const body = await (await app.request(url, { headers: hdr('t-alice') })).text();
      expect(body, url).not.toContain('href="/admin"');
    }
  });
});

describe('CSRF', () => {
  it.each([
    ['missing Origin', { Origin: '' }, ORIGIN],
    ['foreign Origin', { Origin: 'https://evil.com' }, ORIGIN],
    ['text/plain', { 'Content-Type': 'text/plain' }, ORIGIN],
    ['publicOrigin unset', {}, null],
  ] as const)('%s → 403', async (_label, extra, publicOrigin) => {
    const { deps, spies } = makeDeps({ publicOrigin });
    const app = createApp(deps);
    const init = post('t-admin', { name: 'new' }, extra);
    if (extra.Origin === '') delete (init.headers as Record<string, string>).Origin;
    const res = await app.request('/admin/api/albums', init);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expectNoWrites(spies);
  });

  it('accepts a JSON content type with a charset', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(
      '/admin/api/albums',
      post('t-admin', { name: 'new' }, { 'Content-Type': 'application/json; charset=utf-8' }),
    );
    expect(res.status).toBe(201);
    expect(spies.createAlbumMarker).toHaveBeenCalledWith('new');
  });
});

describe('POST /admin/api/albums', () => {
  it('creates an album with the exact name and invalidates the album list', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name: 'Mới #2 ảnh' }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ album: 'Mới #2 ảnh' });
    expect(spies.createAlbumMarker).toHaveBeenCalledTimes(1);
    expect(spies.createAlbumMarker).toHaveBeenCalledWith('Mới #2 ảnh');
    expect(spies.invalidateAlbums).toHaveBeenCalledTimes(1);
  });

  it.each([['_x'], ['a//b'], ['a/_x'], ['..'], ['x'.repeat(101)], [''], [' x'], ['x '], ['\tx']])('rejects %j → 400', async (name) => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid album name' });
    expectNoWrites(spies);
  });

  it.each([[{}], [{ name: 5 }], ['not json']])('rejects malformed body %j → 400', async (body) => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const init = post('t-admin', body);
    if (body === 'not json') init.body = '{oops';
    const res = await app.request('/admin/api/albums', init);
    expect(res.status).toBe(400);
    expectNoWrites(spies);
  });

  it('accepts a 100-character name', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name: 'x'.repeat(100) }));
    expect(res.status).toBe(201);
    expect(spies.createAlbumMarker).toHaveBeenCalledWith('x'.repeat(100));
  });

  it('rejects an existing album → 409', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name: 'al' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Album already exists' });
    expectNoWrites(spies);
  });

  it('refuses writes while access.yaml is invalid → 409', async () => {
    const { deps, spies } = makeDeps({ read: 'invalid' });
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name: 'new' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'access.yaml is invalid — fix the file on S3 first' });
    expectNoWrites(spies);
  });
});

const WEIRD_ENC = encodeURIComponent(WEIRD);
const FILE_ENC = encodeURIComponent('ảnh 50%.jpg');

describe('album admin: guard', () => {
  it.each([
    ['GET', `/admin/a/${WEIRD_ENC}`],
    ['POST', `/admin/api/albums/${WEIRD_ENC}/viewers`],
    ['DELETE', `/admin/api/albums/${WEIRD_ENC}/viewers/bob%40x.com`],
    ['DELETE', `/admin/api/albums/${WEIRD_ENC}/photos/${FILE_ENC}`],
    ['DELETE', `/admin/api/albums/${WEIRD_ENC}`],
  ])('non-admin %s %s → 404, nothing called', async (method, url) => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(
      url,
      method === 'GET'
        ? { headers: hdr('t-alice') }
        : method === 'POST'
          ? post('t-alice', { email: 'bob@x.com' })
          : del('t-alice', { confirm: WEIRD }),
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Page not found.');
    expectNoWrites(spies);
    expect(spies.listImages).not.toHaveBeenCalled();
    expect(spies.readForWrite).not.toHaveBeenCalled();
  });

  it('non-admin POST without Origin still gets 404 (admin check before CSRF)', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const init = post('t-alice', { name: 'x' });
    delete (init.headers as Record<string, string>).Origin;
    const res = await app.request('/admin/api/albums', init);
    expect(res.status).toBe(404);
    expectNoWrites(spies);
  });

  it('API route that throws → JSON 500', async () => {
    const { deps, spies } = makeDeps();
    spies.createAlbumMarker.mockRejectedValueOnce(new Error('boom'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name: 'new' }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Server error, try again' });
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it.each([
    ['POST', '/admin/api/albums/nope/viewers'],
    ['DELETE', '/admin/api/albums/nope/viewers/bob%40x.com'],
    ['DELETE', '/admin/api/albums/nope/photos/a.jpg'],
    ['DELETE', '/admin/api/albums/nope'],
  ])('unknown album %s %s → 404 JSON', async (method, url) => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const init = method === 'POST' ? post('t-admin', { email: 'bob@x.com' }) : del('t-admin', { confirm: 'nope' });
    const res = await app.request(url, init);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Album not found' });
    expectNoWrites(spies);
  });

  it('unknown album page → 404 page', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/admin/a/nope', { headers: hdr('t-admin') });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Page not found.');
  });
});

describe('GET /admin/a/:album', () => {
  it('renders viewers, photos with encoded thumb URLs, and sections', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request(`/admin/a/${WEIRD_ENC}`, { headers: hdr('t-admin') });
    expect(res.status).toBe(200);
    const body = await res.text();
    for (const id of ['viewers', 'upload', 'photos', 'danger']) expect(body).toContain(`id="${id}"`);
    expect(body).toContain(`data-album="${WEIRD}"`);
    expect(body).toContain(`src="/thumb/${WEIRD_ENC}/${FILE_ENC}"`);
    expect(body).toContain('data-file="ảnh 50%.jpg"');
    expect(body).toContain('src="/static/admin.js"');
    expect(body).toContain(`<a href="/a/${WEIRD_ENC}">View album</a>`);
    expect(body).not.toContain('class="banner"');
  });

  it('lists viewers of the album', async () => {
    const app = createApp(makeDeps().deps);
    const body = await (await app.request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).toContain('alice@x.com');
    expect(body).toContain('bob@x.com');
  });

  it('shows the banner when access.yaml is invalid', async () => {
    const app = createApp(makeDeps({ read: 'invalid' }).deps);
    const body = await (await app.request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).toContain('class="banner"');
    expect(body).toContain('access.yaml is invalid — fix the file on S3 first');
  });
});

describe('GET /admin/a/:album pending', () => {
  it('shows the pending count and process button', async () => {
    const app = createApp(makeDeps({ pending: ['a.jpg', 'b.jpg', 'c.jpg'] }).deps);
    const body = await (await app.request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).toContain('3 photos not processed yet');
    expect(body).toContain('id="process-pending"');
    expect(body).toContain('Process now');
  });

  it('shows neither when nothing is pending', async () => {
    const app = createApp(makeDeps().deps);
    const body = await (await app.request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).not.toContain('not processed');
    expect(body).not.toContain('process-pending');
  });
});

describe('GET /admin/a/:album unanalyzed', () => {
  it('shows the counts per step, Analyze all and one button per step (disabled when nothing is missing)', async () => {
    const { deps, spies } = makeDeps({ ai: true, counts: { any: 3, caption: 1, faces: 0, moderation: 3 } });
    const body = await (await createApp(deps).request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).toContain('3 photos not fully analyzed yet');
    expect(body).toContain('content 1 · faces 0 · moderation 3');
    expect(body).toMatch(/<button type="button" id="analyze-pending" class="analyze" data-only="">Analyze all<\/button>/);
    expect(body).toMatch(/<button type="button" class="analyze" data-only="caption">Content only<\/button>/);
    expect(body).toMatch(/<button type="button" class="analyze" data-only="faces" disabled>Faces only<\/button>/);
    expect(body).toMatch(/<button type="button" class="analyze" data-only="moderation">Moderation only<\/button>/);
    expect(spies.missingCounts).toHaveBeenCalledWith('al', ['a.jpg', 'b.png']);
  });

  it('only shows the steps that are on', async () => {
    const { deps } = makeDeps({ ai: true, steps: ['caption'], counts: { any: 2, caption: 2, faces: 0, moderation: 0 } });
    const body = await (await createApp(deps).request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).toContain('content 2');
    expect(body).not.toContain('moderation 0');
    expect(body).toContain('data-only="caption"');
    expect(body).not.toContain('data-only="faces"');
    expect(body).not.toContain('data-only="moderation"');
  });

  it('shows nothing when ai is off', async () => {
    const body = await (await createApp(makeDeps().deps).request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).not.toContain('not analyzed');
    expect(body).not.toContain('analyze-pending');
  });

  it('index unavailable → page still renders 200 with a notice, no analyze button', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = makeDeps({ ai: true, missingRejects: true });
    const res = await createApp(deps).request('/admin/a/al', { headers: hdr('t-admin') });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('Analysis status unavailable');
    expect(body).not.toContain('analyze-pending');
    expect(body).toContain('id="viewers"');
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('shows nothing when none are missing', async () => {
    const body = await (await createApp(makeDeps({ ai: true }).deps).request('/admin/a/al', { headers: hdr('t-admin') })).text();
    expect(body).not.toContain('analyze-pending');
  });
});

describe('POST analyze', () => {
  it('enqueues the missing files → 202 with its count', async () => {
    const { deps, spies } = makeDeps({ ai: true, missing: ['b.png'] });
    const res = await createApp(deps).request('/admin/api/albums/al/analyze', post('t-admin', {}));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ queued: 1 });
    expect(spies.missing).toHaveBeenCalledWith('al', ['a.jpg', 'b.png'], {});
    expect(spies.aiEnqueue).toHaveBeenCalledWith('al', ['b.png'], undefined);
  });

  it('only: enqueues the photos missing that step, for that step only', async () => {
    const { deps, spies } = makeDeps({ ai: true, missing: ['a.jpg'] });
    const res = await createApp(deps).request('/admin/api/albums/al/analyze', post('t-admin', { only: 'moderation' }));
    expect(res.status).toBe(202);
    expect(spies.missing).toHaveBeenCalledWith('al', ['a.jpg', 'b.png'], { only: 'moderation' });
    expect(spies.aiEnqueue).toHaveBeenCalledWith('al', ['a.jpg'], 'moderation');
  });

  it.each([['unknown step', 'colors'], ['a step that is off', 'faces'], ['not a string', 3]])(
    'only = %s → 400, nothing queued',
    async (_label, only) => {
      const { deps, spies } = makeDeps({ ai: true, steps: ['caption', 'moderation'], missing: ['a.jpg'] });
      const res = await createApp(deps).request('/admin/api/albums/al/analyze', post('t-admin', { only }));
      expect(res.status).toBe(400);
      expect(spies.aiEnqueue).not.toHaveBeenCalled();
    },
  );

  it('ai undefined → 404', async () => {
    const res = await createApp(makeDeps().deps).request('/admin/api/albums/al/analyze', post('t-admin', {}));
    expect(res.status).toBe(404);
  });

  it('non-admin → 404, wrong origin → 403', async () => {
    const { deps, spies } = makeDeps({ ai: true, missing: ['b.png'] });
    const app = createApp(deps);
    expect((await app.request('/admin/api/albums/al/analyze', post('t-alice', {}))).status).toBe(404);
    const res = await app.request('/admin/api/albums/al/analyze', post('t-admin', {}, { Origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(spies.aiEnqueue).not.toHaveBeenCalled();
  });
});

describe('index cleanup on delete', () => {
  it('delete photo removes the index entry after the S3 delete, then flushes', async () => {
    const { deps, spies, log } = makeDeps({ ai: true });
    const res = await createApp(deps).request('/admin/api/albums/al/photos/a.jpg', del('t-admin'));
    expect(res.status).toBe(200);
    expect(spies.remove).toHaveBeenCalledWith('al', 'a.jpg');
    expect(log).toEqual(['deleteKeys', 'remove', 'flush']);
  });

  it('delete album removes the album from the index, then flushes', async () => {
    const { deps, spies, log } = makeDeps({ ai: true });
    const res = await createApp(deps).request('/admin/api/albums/al', del('t-admin', { confirm: 'al' }));
    expect(res.status).toBe(200);
    expect(spies.remove).toHaveBeenCalledWith('al');
    expect(log.slice(-2)).toEqual(['remove', 'flush']);
  });

  it('a rejecting flush is logged and the delete still returns 200', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = makeDeps({ ai: true, flushRejects: true });
    const res = await createApp(deps).request('/admin/api/albums/al/photos/a.jpg', del('t-admin'));
    expect(res.status).toBe(200);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe('face cleanup', () => {
  const FACE_STEPS = ['faceIdsOf', 'removePhoto', 'faceFlush', 'deleteFaces'];
  const f = (name: string) => ({ name, size: 1024, type: 'image/jpeg' });

  it('delete photo: ids read, record removed, flushed, then Rekognition faces deleted', async () => {
    const { deps, spies, log } = makeDeps({ faces: true });
    const res = await createApp(deps).request('/admin/api/albums/al/photos/a.jpg', del('t-admin'));
    expect(res.status).toBe(200);
    expect(spies.faceIdsOf).toHaveBeenCalledWith('al', 'a.jpg');
    expect(spies.removePhoto).toHaveBeenCalledWith('al', 'a.jpg');
    expect(spies.deleteFaces).toHaveBeenCalledWith(['a.jpg-1', 'a.jpg-2']);
    expect(log).toEqual(['deleteKeys', ...FACE_STEPS]);
  });

  it('delete album: removeAlbum, flush, then deleteFaces of every face in the album', async () => {
    const { deps, spies, log } = makeDeps({ faces: true });
    const res = await createApp(deps).request('/admin/api/albums/al', del('t-admin', { confirm: 'al' }));
    expect(res.status).toBe(200);
    expect(spies.faceIdsOf).toHaveBeenCalledWith('al');
    expect(spies.removeAlbum).toHaveBeenCalledWith('al');
    expect(spies.deleteFaces).toHaveBeenCalledWith(['f1', 'f2', 'f3']);
    expect(log.slice(-4)).toEqual(['faceIdsOf', 'removeAlbum', 'faceFlush', 'deleteFaces']);
  });

  it('a failing deleteFaces is logged and the delete still returns 200', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = makeDeps({ faces: true, deleteFacesRejects: true });
    const res = await createApp(deps).request('/admin/api/albums/al/photos/a.jpg', del('t-admin'));
    expect(res.status).toBe(200);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });

  it('faces accessor returning undefined (not attached yet): nothing called, delete 200', async () => {
    const { deps, spies } = makeDeps({ faces: true });
    deps.admin!.faces = () => undefined;
    const app = createApp(deps);
    expect((await app.request('/admin/api/albums/al/photos/a.jpg', del('t-admin'))).status).toBe(200);
    expect((await app.request('/admin/api/albums/al', del('t-admin', { confirm: 'al' }))).status).toBe(200);
    expect(spies.faceIdsOf).not.toHaveBeenCalled();
    expect(spies.deleteFaces).not.toHaveBeenCalled();
  });

  it('faces not configured: nothing called', async () => {
    const { deps, spies } = makeDeps();
    expect((await createApp(deps).request('/admin/api/albums/al/photos/a.jpg', del('t-admin'))).status).toBe(200);
    expect(spies.faceIdsOf).not.toHaveBeenCalled();
  });

  it('the accessor is read at request time (faces attached after startup)', async () => {
    const { deps, spies } = makeDeps({ faces: true });
    const attached = deps.admin!.faces!;
    let current: ReturnType<typeof attached> = undefined;
    deps.admin!.faces = () => current;
    const app = createApp(deps);
    await app.request('/admin/api/albums/al/photos/a.jpg', del('t-admin'));
    expect(spies.deleteFaces).not.toHaveBeenCalled();
    current = attached();
    await app.request('/admin/api/albums/al/photos/b.png', del('t-admin'));
    expect(spies.deleteFaces).toHaveBeenCalledWith(['b.png-1', 'b.png-2']);
  });

  it('upload presign: stale faces of each accepted name are cleaned (fire-and-forget)', async () => {
    const { deps, spies } = makeDeps({ faces: true });
    const res = await createApp(deps).request(
      '/admin/api/albums/al/uploads',
      post('t-admin', { files: [f('new.jpg'), f('a.jpg'), f('two.jpg')] }),
    );
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(spies.deleteFaces).toHaveBeenCalledTimes(2));
    expect(spies.removePhoto.mock.calls).toEqual([
      ['al', 'new.jpg'],
      ['al', 'two.jpg'],
    ]);
    expect(spies.deleteFaces).toHaveBeenCalledWith(['new.jpg-1', 'new.jpg-2']);
  });

  it('upload presign: a failing cleanup is logged, the upload still succeeds', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = makeDeps({ faces: true, deleteFacesRejects: true });
    const res = await createApp(deps).request('/admin/api/albums/al/uploads', post('t-admin', { files: [f('new.jpg')] }));
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(err).toHaveBeenCalled());
    err.mockRestore();
  });

  it('upload presign: nothing accepted or no faces → no face calls', async () => {
    const a = makeDeps({ faces: true });
    await createApp(a.deps).request('/admin/api/albums/al/uploads', post('t-admin', { files: [f('a.jpg')] }));
    expect(a.spies.faceIdsOf).not.toHaveBeenCalled();
    const b = makeDeps();
    await createApp(b.deps).request('/admin/api/albums/al/uploads', post('t-admin', { files: [f('new.jpg')] }));
    expect(b.spies.faceIdsOf).not.toHaveBeenCalled();
  });
});

describe('POST process', () => {
  it('enqueues the listed files → 202', async () => {
    const { deps, spies } = makeDeps();
    const res = await createApp(deps).request('/admin/api/albums/al/process', post('t-admin', { files: ['a.jpg'] }));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ queued: 1 });
    expect(spies.enqueue).toHaveBeenCalledWith('al', ['a.jpg']);
  });

  it('files not in the album → 400, nothing queued', async () => {
    const { deps, spies } = makeDeps();
    const res = await createApp(deps).request('/admin/api/albums/al/process', post('t-admin', { files: ['nope.jpg'] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid file list' });
    expect(spies.enqueue).not.toHaveBeenCalled();
  });

  it('no files → enqueues the pending list', async () => {
    const { deps, spies } = makeDeps({ pending: ['b.jpg'] });
    const res = await createApp(deps).request('/admin/api/albums/al/process', post('t-admin', {}));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ queued: 1 });
    expect(spies.pending).toHaveBeenCalledWith('al');
    expect(spies.enqueue).toHaveBeenCalledWith('al', ['b.jpg']);
  });

  it('non-admin → 404, wrong origin → 403', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    expect((await app.request('/admin/api/albums/al/process', post('t-alice', {}))).status).toBe(404);
    const res = await app.request('/admin/api/albums/al/process', post('t-admin', {}, { Origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expect(spies.enqueue).not.toHaveBeenCalled();
  });
});

describe('viewers API', () => {
  it('adds a trimmed, lower-cased viewer and returns sorted viewers', async () => {
    const { deps, mutated } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(
      `/admin/api/albums/${WEIRD_ENC}/viewers`,
      post('t-admin', { email: ' Bob@X.com ' }),
    );
    expect(res.status).toBe(200);
    expect(mutated.policy!.users.get('bob@x.com')).toEqual(new Set(['al', 'empty', WEIRD]));
    expect(await res.json()).toEqual({ viewers: ['bob@x.com'] });
  });

  it('rejects an invalid email → 400', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al/viewers', post('t-admin', { email: 'bob@' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid email' });
    expectNoWrites(spies);
  });

  it('editor conflict → 409', async () => {
    const { deps } = makeDeps({ edit: 'conflict' });
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al/viewers', post('t-admin', { email: 'c@x.com' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'The data just changed — reload the page' });
  });

  it('invalid policy → 409, no edit', async () => {
    const { deps, spies } = makeDeps({ read: 'invalid' });
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al/viewers', post('t-admin', { email: 'c@x.com' }));
    expect(res.status).toBe(409);
    expectNoWrites(spies);
  });

  it('removes a viewer addressed by an encoded email', async () => {
    const { deps, mutated } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al/viewers/Bob%40x.com', del('t-admin'));
    expect(res.status).toBe(200);
    expect(mutated.policy!.users.get('bob@x.com')).toEqual(new Set(['empty']));
    expect(await res.json()).toEqual({ viewers: ['alice@x.com'] });
  });
});

describe('DELETE photo', () => {
  it('deletes the exact original and thumb keys, then invalidates', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(`/admin/api/albums/${WEIRD_ENC}/photos/${FILE_ENC}`, del('t-admin'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(spies.deleteKeys).toHaveBeenCalledWith([
      `${WEIRD}/ảnh 50%.jpg`,
      `_thumbs/${WEIRD}/ảnh 50%.jpg.webp`,
      `_views/${WEIRD}/ảnh 50%.jpg`,
    ]);
    expect(spies.invalidateImages).toHaveBeenCalledWith(WEIRD);
    expect(spies.forget).toHaveBeenCalledWith(WEIRD, 'ảnh 50%.jpg');
  });

  it('file not in the album → 404, nothing deleted', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al/photos/nope.jpg', del('t-admin'));
    expect(res.status).toBe(404);
    expectNoWrites(spies);
  });
});

describe('DELETE album', () => {
  it('confirm mismatch → 400, nothing called', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    for (const body of [{ confirm: 'AL' }, {}, undefined]) {
      const res = await app.request('/admin/api/albums/al', del('t-admin', body));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'The name you typed does not match' });
    }
    expectNoWrites(spies);
  });

  it('removes grants, then the album, thumbs and views prefixes, then invalidates', async () => {
    const { deps, spies, log } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(`/admin/api/albums/${WEIRD_ENC}`, del('t-admin', { confirm: WEIRD }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(log).toEqual(['update', `deletePrefix:${WEIRD}/`, `deletePrefix:_thumbs/${WEIRD}/`, `deletePrefix:_views/${WEIRD}/`]);
    expect(spies.forget).toHaveBeenCalledWith(WEIRD);
    expect(spies.invalidateAlbums).toHaveBeenCalledTimes(1);
    expect(spies.invalidateImages).toHaveBeenCalledWith(WEIRD);
    for (const [prefix] of spies.deletePrefix.mock.calls) {
      expect(prefix.startsWith('_config/')).toBe(false);
    }
  });

  it('refuses when access.yaml lives inside the album prefix → 409, nothing called', async () => {
    const { deps, spies } = makeDeps({ accessFileKey: 'al/access.yaml' });
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al', del('t-admin', { confirm: 'al' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Cannot delete the folder that holds access.yaml' });
    expectNoWrites(spies);
  });

  it.each([['conflict'], ['invalid']] as const)('editor %s → 409, no deletes', async (edit) => {
    const { deps, spies } = makeDeps({ edit });
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al', del('t-admin', { confirm: 'al' }));
    expect(res.status).toBe(409);
    expect(spies.deletePrefix).not.toHaveBeenCalled();
    expect(spies.invalidateAlbums).not.toHaveBeenCalled();
  });
});

describe('POST uploads', () => {
  const MB = 1024 * 1024;
  const f = (name: string, size = MB, type = 'image/jpeg') => ({ name, size, type });
  const up = (album: string, files: unknown, token = 't-admin') =>
    [`/admin/api/albums/${album}/uploads`, post(token, { files })] as const;

  it('drops any stale AI index record for each accepted name and flushes', async () => {
    const { deps, spies } = makeDeps({ ai: true });
    const res = await createApp(deps).request(...up('al', [f('new.jpg'), f('a.jpg'), f('two.jpg')]));
    expect(res.status).toBe(200);
    expect(spies.remove.mock.calls).toEqual([
      ['al', 'new.jpg'],
      ['al', 'two.jpg'],
    ]);
    await vi.waitFor(() => expect(spies.flush).toHaveBeenCalled());
  });

  it('a rejecting index flush after an upload is logged, the upload still succeeds', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = makeDeps({ ai: true, flushRejects: true });
    const res = await createApp(deps).request(...up('al', [f('new.jpg')]));
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(err).toHaveBeenCalled());
    err.mockRestore();
  });

  it('no index calls when nothing is accepted', async () => {
    const { deps, spies } = makeDeps({ ai: true });
    await createApp(deps).request(...up('al', [f('a.jpg')]));
    expect(spies.remove).not.toHaveBeenCalled();
    expect(spies.flush).not.toHaveBeenCalled();
  });

  it('mixed batch: only the first valid file is presigned, others get their error', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(
      ...up('al', [
        f('ok.jpg'),
        f('a.jpg'),
        f('a.heic', MB, 'image/heic'),
        f('big.jpg', 31457281),
        f('../x.jpg'),
        f('note.jpg', MB, 'text/plain'),
        f('empty.jpg', 0),
        f('ok.jpg'),
        f('${filename}.jpg'),
        f('top.jpg', 31457280),
      ]),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [
        { name: 'ok.jpg', ok: true, url: 'u', fields: {} },
        { name: 'a.jpg', ok: false, error: 'Already exists' },
        { name: 'a.heic', ok: false, error: 'Not a supported image' },
        { name: 'big.jpg', ok: false, error: 'Larger than 30 MB' },
        { name: '../x.jpg', ok: false, error: 'Invalid file name' },
        { name: 'note.jpg', ok: false, error: 'Not a supported image' },
        { name: 'empty.jpg', ok: false, error: 'Empty file' },
        { name: 'ok.jpg', ok: false, error: 'Already exists' },
        { name: '${filename}.jpg', ok: false, error: 'Invalid file name' },
        { name: 'top.jpg', ok: true, url: 'u', fields: {} },
      ],
    });
    expect(spies.presignUpload.mock.calls).toEqual([
      ['al/ok.jpg', 'image/jpeg'],
      ['al/top.jpg', 'image/jpeg'],
    ]);
    expect(spies.listImagesFresh).toHaveBeenCalledWith('al');
  });

  it('deletes leftover thumbnails and views only for presigned files, and forgets the cached view', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    await app.request(...up('al', [f('new.jpg'), f('a.jpg'), f('bad.txt')]));
    expect(spies.deleteKeys).toHaveBeenCalledTimes(1);
    expect(spies.deleteKeys).toHaveBeenCalledWith(['_thumbs/al/new.jpg.webp', '_views/al/new.jpg']);
    expect(spies.forget).toHaveBeenCalledTimes(1);
    expect(spies.forget).toHaveBeenCalledWith('al', 'new.jpg');
  });

  it('no presigned files → no thumbnail cleanup', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    await app.request(...up('al', [f('a.jpg')]));
    expect(spies.deleteKeys).not.toHaveBeenCalled();
  });

  it('album name containing ${ → every file rejected, nothing presigned', async () => {
    const { deps, spies, listAlbums } = makeDeps();
    listAlbums.mockResolvedValue(['a${filename}']);
    const app = createApp(deps);
    const res = await app.request(...up(encodeURIComponent('a${filename}'), [f('x.jpg'), f('y.png')]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [
        { name: 'x.jpg', ok: false, error: 'Invalid file name' },
        { name: 'y.png', ok: false, error: 'Invalid file name' },
      ],
    });
    expect(spies.presignUpload).not.toHaveBeenCalled();
  });

  it('uses the fresh listing, never the cached one', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    await app.request(...up('al', [f('new.jpg')]));
    expect(spies.listImagesFresh).toHaveBeenCalledTimes(1);
    expect(spies.listImages).not.toHaveBeenCalled();
  });

  it('presigns the exact key for a Vietnamese file in an odd album', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(...up(WEIRD_ENC, [f('ảnh mới 50%.jpg')]));
    expect(res.status).toBe(200);
    expect(spies.presignUpload).toHaveBeenCalledWith(`${WEIRD}/ảnh mới 50%.jpg`, 'image/jpeg');
  });

  it.each([
    ['not an array', 'x'],
    ['empty', []],
    ['51 files', Array.from({ length: 51 }, (_, i) => f(`${i}.jpg`))],
    ['non-object item', ['a.jpg']],
    ['non-string name', [{ name: 1, size: 1, type: 'image/jpeg' }]],
    ['non-number size', [{ name: 'a.jpg', size: '1', type: 'image/jpeg' }]],
    ['non-finite size', [{ name: 'a.jpg', size: null, type: 'image/jpeg' }]],
    ['non-string type', [{ name: 'a.jpg', size: 1, type: 5 }]],
  ])('%s → 400, nothing presigned', async (_n, files) => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(...up('al', files));
    expect(res.status).toBe(400);
    expectNoWrites(spies);
  });

  it('unknown album → 404; non-admin → 404', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    expect((await app.request(...up('nope', [f('a.jpg')]))).status).toBe(404);
    expect((await app.request(...up('al', [f('n.jpg')], 't-alice'))).status).toBe(404);
    expectNoWrites(spies);
  });

  it('CSRF failure → 403', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al/uploads', post('t-admin', { files: [f('n.jpg')] }, { Origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    expectNoWrites(spies);
  });

  it('invalid policy → 409', async () => {
    const { deps, spies } = makeDeps({ read: 'invalid' });
    const app = createApp(deps);
    const res = await app.request(...up('al', [f('n.jpg')]));
    expect(res.status).toBe(409);
    expectNoWrites(spies);
  });
});

describe('POST refresh', () => {
  it('invalidates the album listing and the album list', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums/al/refresh', post('t-admin', {}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    expect(spies.invalidateImages).toHaveBeenCalledWith('al');
    expect(spies.invalidateAlbums).toHaveBeenCalledTimes(1);
  });
});

describe('POST create album ${ guard', () => {
  it('rejects names containing ${ with 400', async () => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name: 'x${filename}' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid album name' });
    expect(spies.createAlbumMarker).not.toHaveBeenCalled();
  });
});

describe('nested albums (admin)', () => {
  const NESTED: Record<string, string[]> = { A: ['a.jpg'], 'A/B': ['b.jpg'], 'A/B/C': [], Z: [] };
  const USERS: [string, string[]][] = [['amy@x.com', ['A']], ['bob@x.com', ['A/B']], ['cat@x.com', ['A/B/C', 'Z']]];
  const nested = (o: Parameters<typeof makeDeps>[0] = {}) => makeDeps({ images: NESTED, users: USERS, ...o });

  it('lists albums as a tree with literal-slash links', async () => {
    const { deps } = nested();
    const body = await (await createApp(deps).request('/admin', { headers: hdr('t-admin') })).text();
    expect(body).toContain('href="/admin/a/A/B/C"');
    expect(body).toMatch(/class="admin-row depth-2" href="\/admin\/a\/A\/B\/C"><span class="name">C<\/span>/);
  });

  it('creates an album from a path', async () => {
    const { deps, spies } = nested();
    const res = await createApp(deps).request('/admin/api/albums', post('t-admin', { name: 'A/New' }));
    expect(res.status).toBe(201);
    expect(spies.createAlbumMarker).toHaveBeenCalledWith('A/New');
  });

  it('album page shows sub-albums, a sub-album form and viewers inherited from parents', async () => {
    const { deps } = nested();
    const body = await (await createApp(deps).request('/admin/a/A/B', { headers: hdr('t-admin') })).text();
    expect(body).toContain('id="create-sub-album"');
    expect(body).toContain('href="/admin/a/A/B/C"');
    expect(body).toContain('<span class="email">bob@x.com</span>');
    expect(body).toMatch(/amy@x.com<\/span> <span class="via">via <a href="\/admin\/a\/A">A<\/a>/);
    expect(body).not.toContain('cat@x.com');
    expect(body).toContain('data-sub-albums="1"');
  });

  it('grants a viewer on a sub-album addressed as one encoded segment', async () => {
    const { deps, mutated } = nested();
    const res = await createApp(deps).request(`/admin/api/albums/${encodeURIComponent('A/B')}/viewers`, post('t-admin', { email: 'dan@x.com' }));
    expect(res.status).toBe(200);
    expect([...mutated.policy!.users.get('dan@x.com')!]).toEqual(['A/B']);
  });

  it('deletes a photo of a sub-album', async () => {
    const { deps, spies } = nested();
    const res = await createApp(deps).request(`/admin/api/albums/${encodeURIComponent('A/B')}/photos/b.jpg`, del('t-admin'));
    expect(res.status).toBe(200);
    expect(spies.deleteKeys).toHaveBeenCalledWith(['A/B/b.jpg', '_thumbs/A/B/b.jpg.webp', '_views/A/B/b.jpg']);
  });

  it('deleting an album deletes its sub-albums: grants, data, queue and faces (deepest first)', async () => {
    const { deps, spies, mutated } = nested({ ai: true, faces: true });
    const res = await createApp(deps).request(`/admin/api/albums/A`, del('t-admin', { confirm: 'A' }));
    expect(res.status).toBe(200);
    expect([...mutated.policy!.users.keys()]).toEqual(['cat@x.com']);
    expect([...mutated.policy!.users.get('cat@x.com')!]).toEqual(['Z']);
    expect(spies.deletePrefix.mock.calls.map(([p]) => p)).toEqual(['A/', '_thumbs/A/', '_views/A/']);
    for (const a of ['A', 'A/B', 'A/B/C']) {
      expect(spies.invalidateImages).toHaveBeenCalledWith(a);
      expect(spies.forget).toHaveBeenCalledWith(a);
    }
    expect(spies.faceIdsOf.mock.calls.map(([a]) => a)).toEqual(['A/B/C', 'A/B', 'A']);
    expect(spies.remove).toHaveBeenCalledWith('A');
  });

  it('never deletes a parent when a sub-album is deleted', async () => {
    const { deps, spies } = nested();
    const res = await createApp(deps).request(`/admin/api/albums/${encodeURIComponent('A/B')}`, del('t-admin', { confirm: 'A/B' }));
    expect(res.status).toBe(200);
    expect(spies.deletePrefix.mock.calls.map(([p]) => p)).toEqual(['A/B/', '_thumbs/A/B/', '_views/A/B/']);
    expect(spies.invalidateImages).not.toHaveBeenCalledWith('A');
  });

  it('a literal-slash album delete URL never deletes anything', async () => {
    const { deps, spies } = nested();
    const res = await createApp(deps).request('/admin/api/albums/A/B', del('t-admin', { confirm: 'A/B' }));
    expect(res.status).toBe(404);
    expect(spies.deletePrefix).not.toHaveBeenCalled();
  });
});

describe('creators', () => {
  const OWNED: Record<string, string[]> = { al: ['a.jpg'], Cara: ['c.jpg'], 'Cara/Sub': [] };
  const withCara = (o: Parameters<typeof makeDeps>[0] = {}) =>
    makeDeps({ images: OWNED, creators: ['cara@x.com'], owners: [['Cara', 'cara@x.com']], ...o });
  const get = (url: string, token: string) => ({ url, init: { headers: hdr(token) } });

  it('a creator opens Manage and sees only the albums they own', async () => {
    const { deps } = withCara();
    const res = await createApp(deps).request('/admin', { headers: hdr('t-cara') });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('href="/admin/a/Cara"');
    expect(body).not.toContain('href="/admin/a/al"');
    expect(body).not.toContain('id="creators"');
  });

  it('an admin never sees owned albums in Manage, only a count per creator', async () => {
    const { deps } = withCara();
    const body = await (await createApp(deps).request('/admin', { headers: hdr('t-admin') })).text();
    expect(body).toContain('href="/admin/a/al"');
    expect(body).not.toContain('/admin/a/Cara');
    expect(body).toMatch(/id="creators"[\s\S]*cara@x.com[\s\S]*1 album/);
  });

  it('owned album routes 404 for an admin and work for the owner', async () => {
    const { deps } = withCara();
    const app = createApp(deps);
    for (const { url, init } of [get('/admin/a/Cara', 't-admin'), get('/admin/a/Cara/Sub', 't-admin')]) {
      expect((await app.request(url, init)).status, url).toBe(404);
    }
    expect((await app.request('/admin/api/albums/Cara/viewers', post('t-admin', { email: 'z@x.com' }))).status).toBe(404);
    expect((await app.request('/admin/a/Cara/Sub', { headers: hdr('t-cara') })).status).toBe(200);
    expect((await app.request('/admin/a/al', { headers: hdr('t-cara') })).status).toBe(404);
  });

  it('a creator creating a top-level album records ownership before the S3 marker', async () => {
    const { deps, spies, mutated, log } = withCara();
    spies.createAlbumMarker.mockImplementation(async () => {
      log.push('marker');
    });
    const res = await createApp(deps).request('/admin/api/albums', post('t-cara', { name: 'Cara 2' }));
    expect(res.status).toBe(201);
    expect(mutated.policy!.owners!.get('Cara 2')).toBe('cara@x.com');
    expect(log.indexOf('update')).toBeLessThan(log.indexOf('marker'));
  });

  it('a failed ownership write creates nothing', async () => {
    const { deps, spies } = withCara({ edit: 'conflict' });
    const res = await createApp(deps).request('/admin/api/albums', post('t-cara', { name: 'Cara 2' }));
    expect(res.status).toBe(409);
    expect(spies.createAlbumMarker).not.toHaveBeenCalled();
  });

  it('a creator may add sub-albums only under albums they own', async () => {
    const { deps, spies } = withCara();
    const app = createApp(deps);
    expect((await app.request('/admin/api/albums', post('t-cara', { name: 'Cara/New' }))).status).toBe(201);
    expect(spies.update).not.toHaveBeenCalled();
    expect((await app.request('/admin/api/albums', post('t-cara', { name: 'al/New' }))).status).toBe(404);
    expect((await app.request('/admin/api/albums', post('t-admin', { name: 'Cara/X' }))).status).toBe(404);
  });

  it('a creator creating a/b with a brand-new top level owns the top level', async () => {
    const { deps, mutated } = withCara();
    expect((await createApp(deps).request('/admin/api/albums', post('t-cara', { name: 'Fresh/Day' }))).status).toBe(201);
    expect(mutated.policy!.owners!.get('Fresh')).toBe('cara@x.com');
  });

  it('an admin creating a top-level album leaves it unowned', async () => {
    const { deps, spies } = withCara();
    expect((await createApp(deps).request('/admin/api/albums', post('t-admin', { name: 'Mine' }))).status).toBe(201);
    expect(spies.update).not.toHaveBeenCalled();
  });

  it('only admins add and remove creators', async () => {
    const { deps, mutated } = withCara();
    const app = createApp(deps);
    const add = await app.request('/admin/api/creators', post('t-admin', { email: ' Dan@X.com ' }));
    expect(add.status).toBe(200);
    expect(await add.json()).toEqual({ creators: ['cara@x.com', 'dan@x.com'] });
    expect((await app.request('/admin/api/creators', post('t-cara', { email: 'e@x.com' }))).status).toBe(404);
    expect((await app.request('/admin/api/creators', post('t-admin', { email: 'nope' }))).status).toBe(400);
    const rm = await app.request(`/admin/api/creators/${encodeURIComponent('cara@x.com')}`, del('t-admin'));
    expect(rm.status).toBe(200);
    expect(mutated.policy!.creators!.has('cara@x.com')).toBe(false);
    expect(mutated.policy!.owners!.get('Cara')).toBe('cara@x.com');
  });

  it('a viewer who is neither admin nor creator still gets 404 on Manage', async () => {
    const { deps } = withCara();
    expect((await createApp(deps).request('/admin', { headers: hdr('t-alice') })).status).toBe(404);
  });
});
