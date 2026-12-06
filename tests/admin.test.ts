import { describe, it, expect, vi } from 'vitest';
import { createApp, type Deps } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Policy, PolicyRead } from '../src/access.js';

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

const images: Record<string, string[]> = {
  al: ['a.jpg', 'b.png'],
  empty: [],
};

function makeDeps(opts: { read?: PolicyRead['state']; publicOrigin?: string | null } = {}) {
  const policy: Policy = {
    admins: new Set(['admin@x.com']),
    users: new Map([
      ['alice@x.com', new Set(['al'])],
      ['bob@x.com', new Set(['al', 'empty'])],
    ]),
  };
  const read: PolicyRead =
    opts.read === 'invalid'
      ? { state: 'invalid', etag: 'e' }
      : opts.read === 'missing'
        ? { state: 'missing' }
        : { state: 'ok', policy, etag: 'e' };
  const cfg: Config = {
    ...baseCfg,
    publicOrigin: opts.publicOrigin === null ? undefined : (opts.publicOrigin ?? ORIGIN),
  };
  const spies = {
    listImages: vi.fn(async (album: string) => images[album] ?? []),
    listImagesFresh: vi.fn(async (album: string) => images[album] ?? []),
    invalidateAlbums: vi.fn(),
    invalidateImages: vi.fn(),
    createAlbumMarker: vi.fn(async (_album: string) => {}),
    deleteKeys: vi.fn(async (_keys: string[]) => {}),
    deletePrefix: vi.fn(async (_prefix: string) => 0),
    presignUpload: vi.fn(async (_key: string, _type: string) => ({ url: 'u', fields: {} })),
    readForWrite: vi.fn(async () => read),
    update: vi.fn(async () => 'ok' as const),
  };
  const listAlbums = vi.fn(async () => Object.keys(images));
  const deps: Deps = {
    cfg,
    storage: { listAlbums, listImages: spies.listImages, presignGet: async (k) => k },
    policies: { get: async () => policy },
    thumbnailer: { getOrCreate: async () => null },
    verify: async (token) => {
      if (token === 't-admin') return 'admin@x.com';
      if (token === 't-alice') return 'alice@x.com';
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
    },
  };
  return { deps, spies, listAlbums };
}

const hdr = (token: string) => ({ 'Cf-Access-Jwt-Assertion': token });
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
    expect(await res.text()).toContain('Không tìm thấy trang này.');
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
    const body = await res.text();
    expect(body).toContain('href="/admin/a/al"');
    expect(body).toContain('2 ảnh');
    expect(body).toContain('2 người xem');
    expect(body).toContain('href="/admin/a/empty"');
    expect(body).toContain('0 ảnh');
    expect(body).toContain('1 người xem');
    expect(body).toContain('id="create-album"');
    expect(body).toContain('src="/static/admin.js"');
    expect(body).toContain('<a href="/admin">Quản lý</a>');
    expect(body).not.toContain('class="banner"');
  });

  it('shows the invalid-policy banner and still renders rows', async () => {
    const app = createApp(makeDeps({ read: 'invalid' }).deps);
    const body = await (await app.request('/admin', { headers: hdr('t-admin') })).text();
    expect(body).toContain('access.yaml đang lỗi — sửa file trên S3 trước');
    expect(body).toContain('href="/admin/a/al"');
  });

  it('shows the PUBLIC_ORIGIN banner when unset', async () => {
    const app = createApp(makeDeps({ publicOrigin: null }).deps);
    const body = await (await app.request('/admin', { headers: hdr('t-admin') })).text();
    expect(body).toContain('Chưa cấu hình PUBLIC_ORIGIN — không thể chỉnh sửa');
    expect(body).toContain('href="/admin/a/al"');
  });

  it('shows Quản lý in the header for admins only', async () => {
    const app = createApp(makeDeps().deps);
    const asAdmin = await (await app.request('/', { headers: hdr('t-admin') })).text();
    expect(asAdmin).toContain('<a href="/admin">Quản lý</a>');
    const asAdminAlbum = await (await app.request('/a/al', { headers: hdr('t-admin') })).text();
    expect(asAdminAlbum).toContain('<a href="/admin">Quản lý</a>');
    for (const url of ['/', '/a/al']) {
      const body = await (await app.request(url, { headers: hdr('t-alice') })).text();
      expect(body, url).not.toContain('Quản lý');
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
    const res = await app.request('/admin/api/albums', post('t-admin', { name: WEIRD }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ album: WEIRD });
    expect(spies.createAlbumMarker).toHaveBeenCalledTimes(1);
    expect(spies.createAlbumMarker).toHaveBeenCalledWith(WEIRD);
    expect(spies.invalidateAlbums).toHaveBeenCalledTimes(1);
  });

  it.each([['_x'], ['a/b'], ['..'], ['x'.repeat(101)], ['']])('rejects %j → 400', async (name) => {
    const { deps, spies } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Tên album không hợp lệ' });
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
    expect(await res.json()).toEqual({ error: 'Album đã tồn tại' });
    expectNoWrites(spies);
  });

  it('refuses writes while access.yaml is invalid → 409', async () => {
    const { deps, spies } = makeDeps({ read: 'invalid' });
    const app = createApp(deps);
    const res = await app.request('/admin/api/albums', post('t-admin', { name: 'new' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'access.yaml đang lỗi — sửa file trên S3 trước' });
    expectNoWrites(spies);
  });
});
