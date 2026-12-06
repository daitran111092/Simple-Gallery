import { describe, it, expect, vi } from 'vitest';
import { createApp, type Deps } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Policy } from '../src/access.js';

const cfg: Config = {
  awsRegion: 'us-east-1',
  bucket: 'b',
  rootPrefix: '',
  accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't.cloudflareaccess.com',
  cfAccessAud: 'aud',
  adminEmails: [],
  port: 3000,
};

const WEIRD = 'Đà Lạt #1 + bạn';
const WEIRD_FILE = 'ảnh 50%.jpg';
const XSS = '<script>alert(1)';

const images: Record<string, string[]> = {
  al: ['a.jpg', 'b.png'],
  empty: [],
  secret: ['s.jpg'],
  [WEIRD]: [WEIRD_FILE],
  [XSS]: [],
};

function makeDeps(overrides: { thumb?: Buffer | null; view?: boolean } = {}) {
  const policy: Policy = {
    admins: new Set(),
    users: new Map([['alice@x.com', new Set(['al', 'empty', WEIRD, XSS])]]),
  };
  const listImages = vi.fn(async (album: string) => images[album] ?? []);
  const getOrCreate = vi.fn(async (_album: string, _file: string) =>
    overrides.thumb === undefined ? Buffer.from('WEBP') : overrides.thumb,
  );
  const ensureView = vi.fn(async (_album: string, _file: string) => overrides.view ?? true);
  const presignGet = vi.fn(async (key: string, _expiresIn?: number, _downloadName?: string) => `https://s3.example/${encodeURIComponent(key)}?sig=1`);
  const deps: Deps = {
    cfg,
    storage: {
      listAlbums: async () => Object.keys(images),
      listImages,
      presignGet,
    },
    policies: { get: async () => policy },
    thumbnailer: { getOrCreate },
    processor: { ensureView },
    verify: async (token) => {
      if (token === 't-alice') return 'alice@x.com';
      if (token === 't-stranger') return 'stranger@x.com';
      throw new Error('bad token');
    },
    admin: {
      storage: {
        listAlbums: async () => Object.keys(images),
        listImages,
        listImagesFresh: listImages,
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
  };
  return { deps, listImages, getOrCreate, presignGet, ensureView };
}

const as = (token: string) => ({ headers: { 'Cf-Access-Jwt-Assertion': token } });
const alice = as('t-alice');
const enc = (...segs: string[]) => segs.map(encodeURIComponent).join('/');

describe('auth', () => {
  it('returns 403 without a token on protected routes', async () => {
    const app = createApp(makeDeps().deps);
    for (const url of ['/', '/a/x', '/thumb/x/y.jpg']) {
      const res = await app.request(url);
      expect(res.status, url).toBe(403);
    }
  });

  it('serves /healthz without a token', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });
});

describe('GET /', () => {
  it('lists only granted albums', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/', alice);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('alice@x.com');
    expect(body).toContain('href="/cdn-cgi/access/logout"');
    expect(body).toContain('Sign out');
    expect(body).toContain('href="/a/al"');
    expect(body).toContain(`href="/a/${encodeURIComponent(WEIRD)}"`);
    expect(body).toContain('src="/cover/al"');
    expect(body).toContain(`<img loading="lazy" src="/cover/al" alt="" onerror="this.classList.add('broken')">`);
    expect(body).not.toContain('secret');
  });

  it('renders the astronaut layout: fonts, brand, decor and its script', async () => {
    const app = createApp(makeDeps().deps);
    const body = await (await app.request('/', alice)).text();
    expect(body).toContain('fonts.googleapis.com/css2?family=Fredoka');
    expect(body).toContain('<div class="decor" aria-hidden="true">');
    expect(body).toContain('<canvas id="sky"></canvas>');
    expect(body).toContain('<script src="/static/decor.js" defer></script>');
    expect(body).toMatch(/<a class="brand" href="\/">[\s\S]*Photos<\/a>/);
  });

  it('shows an empty state for a user with no grants', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/', as('t-stranger'));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('No albums have been shared with you yet.');
  });
});

describe('album page', () => {
  it('encodes links per segment and routes back to exact names', async () => {
    const { deps, getOrCreate } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(`/a/${encodeURIComponent(WEIRD)}`, alice);
    expect(res.status).toBe(200);
    const body = await res.text();
    const thumbSrc = `/thumb/${enc(WEIRD, WEIRD_FILE)}`;
    const photoHref = `/view/${enc(WEIRD, WEIRD_FILE)}`;
    const dlHref = `/download/${enc(WEIRD, WEIRD_FILE)}`;
    expect(body).toContain(`src="${thumbSrc}"`);
    expect(body).toContain(`href="${photoHref}"`);
    expect(body).toContain(`data-full="${photoHref}"`);
    expect(body).toContain(`data-download="${dlHref}"`);
    expect(body).toContain('loading="lazy"');
    expect(body).toContain('/static/style.css');
    expect(body).toContain('/static/gallery.js');

    const thumb = await app.request(thumbSrc, alice);
    expect(thumb.status).toBe(200);
    expect(getOrCreate).toHaveBeenCalledWith(WEIRD, WEIRD_FILE);
  });

  it('shows an empty state for an album with no images', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/a/empty', alice);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('This album has no photos yet.');
  });

  it('escapes album names in HTML', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request(`/a/${encodeURIComponent(XSS)}`, alice);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('<script>alert');
    expect(body).toContain('&lt;script&gt;');
  });
});

describe('guard', () => {
  it.each([
    '/a/_config',
    '/thumb/_thumbs/x.jpg.webp',
    '/photo/..%2F_config/access.yaml',
    '/view/secret/s.jpg',
    '/download/secret/s.jpg',
    '/view/al/missing.jpg',
    '/download/al/missing.jpg',
    '/a/secret',
    '/thumb/secret/s.jpg',
    '/photo/secret/s.jpg',
    '/cover/secret',
    '/a/nope',
    '/thumb/al/missing.jpg',
    '/photo/al/missing.jpg',
    '/cover/empty',
  ])('%s → 404', async (url) => {
    const { deps, listImages, getOrCreate, presignGet, ensureView } = makeDeps();
    const app = createApp(deps);
    const res = await app.request(url, alice);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('<html');
    expect(presignGet).not.toHaveBeenCalled();
    expect(ensureView).not.toHaveBeenCalled();
    expect(getOrCreate).not.toHaveBeenCalled();
    for (const [album] of listImages.mock.calls) expect(Object.keys(images)).toContain(album);
  });

  it('never lists images for an unchecked album name, even for admins', async () => {
    const { deps, listImages } = makeDeps();
    deps.policies = { get: async () => ({ admins: new Set(['alice@x.com']), users: new Map() }) };
    const app = createApp(deps);
    const res = await app.request('/a/nope', alice);
    expect(res.status).toBe(404);
    expect(listImages).not.toHaveBeenCalled();
  });

  it('returns 500 when the policy store fails', async () => {
    const { deps } = makeDeps();
    deps.policies = { get: async () => Promise.reject(new Error('network')) };
    const app = createApp(deps);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await app.request('/a/al', alice);
    expect(res.status).toBe(500);
    vi.restoreAllMocks();
  });
});

describe('photo and thumb', () => {
  it('redirects /view to the presigned 2560px view', async () => {
    const { deps, presignGet, ensureView } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/view/al/a.jpg', alice);
    expect(res.status).toBe(302);
    expect(ensureView).toHaveBeenCalledWith('al', 'a.jpg');
    expect(presignGet).toHaveBeenCalledWith('_views/al/a.jpg');
    expect(res.headers.get('location')).toBe(await presignGet.mock.results[0]!.value);
  });

  it('falls back to the original when no view can be made', async () => {
    const { deps, presignGet } = makeDeps({ view: false });
    const res = await createApp(deps).request('/view/al/a.jpg', alice);
    expect(res.status).toBe(302);
    expect(presignGet).toHaveBeenCalledWith('al/a.jpg');
  });

  it('falls back to the original when ensureView rejects', async () => {
    const { deps, presignGet, ensureView } = makeDeps();
    ensureView.mockRejectedValueOnce(new Error('s3 down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await createApp(deps).request('/view/al/a.jpg', alice);
    expect(res.status).toBe(302);
    expect(presignGet).toHaveBeenCalledWith('al/a.jpg');
    expect(spy).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('serves non-JPG originals directly without ensureView', async () => {
    const { deps, presignGet, ensureView } = makeDeps();
    const res = await createApp(deps).request('/view/al/b.png', alice);
    expect(res.status).toBe(302);
    expect(presignGet).toHaveBeenCalledWith('al/b.png');
    expect(ensureView).not.toHaveBeenCalled();
  });

  it('treats /photo exactly like /view', async () => {
    const app = createApp(makeDeps().deps);
    const v = await app.request('/view/al/a.jpg', alice);
    const p = await app.request('/photo/al/a.jpg', alice);
    expect(p.status).toBe(302);
    expect(p.headers.get('location')).toBe(v.headers.get('location'));
  });

  it('redirects /download to the presigned original with a download name', async () => {
    const { deps, presignGet } = makeDeps();
    const res = await createApp(deps).request('/download/al/a.jpg', alice);
    expect(res.status).toBe(302);
    expect(presignGet).toHaveBeenCalledWith('al/a.jpg', 600, 'a.jpg');
  });

  it('builds keys from decoded names for /view and /download', async () => {
    const { deps, presignGet } = makeDeps();
    const app = createApp(deps);
    expect((await app.request(`/view/${enc(WEIRD, WEIRD_FILE)}`, alice)).status).toBe(302);
    expect(presignGet).toHaveBeenLastCalledWith(`_views/${WEIRD}/${WEIRD_FILE}`);
    expect((await app.request(`/download/${enc(WEIRD, WEIRD_FILE)}`, alice)).status).toBe(302);
    expect(presignGet).toHaveBeenLastCalledWith(`${WEIRD}/${WEIRD_FILE}`, 600, WEIRD_FILE);
  });

  it('serves thumbnails as webp with cache header', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/thumb/al/a.jpg', alice);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toBe('private, max-age=604800');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('WEBP');
  });

  it('returns 404 when the thumbnail cannot be made', async () => {
    const app = createApp(makeDeps({ thumb: null }).deps);
    const res = await app.request('/thumb/al/a.jpg', alice);
    expect(res.status).toBe(404);
  });

  it('serves the first image thumbnail as album cover', async () => {
    const { deps, getOrCreate } = makeDeps();
    const app = createApp(deps);
    const res = await app.request('/cover/al', alice);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/webp');
    expect(res.headers.get('cache-control')).toBe('private, max-age=604800');
    expect(getOrCreate).toHaveBeenCalledWith('al', 'a.jpg');
  });
});

describe('cache headers', () => {
  const NO_STORE = 'private, no-store';

  it('marks the /photo 302 redirect as no-store', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/photo/al/a.jpg', alice);
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
  });

  it.each(['/thumb/secret/s.jpg', '/photo/al/missing.jpg', '/cover/empty', '/nope'])(
    'marks 404 %s as no-store',
    async (url) => {
      const app = createApp(makeDeps().deps);
      const res = await app.request(url, alice);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe(NO_STORE);
    },
  );

  it('marks a 404 from a failed thumbnail as no-store', async () => {
    const app = createApp(makeDeps({ thumb: null }).deps);
    const res = await app.request('/thumb/al/a.jpg', alice);
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
  });

  it('marks HTML pages as no-store', async () => {
    const app = createApp(makeDeps().deps);
    for (const url of ['/', '/a/al']) {
      const res = await app.request(url, alice);
      expect(res.status, url).toBe(200);
      expect(res.headers.get('cache-control'), url).toBe(NO_STORE);
    }
  });

  it('marks 403 (no token) as no-store, including image-like URLs', async () => {
    const app = createApp(makeDeps().deps);
    for (const url of ['/', '/photo/al/a.jpg', '/thumb/al/a.jpg']) {
      const res = await app.request(url);
      expect(res.status, url).toBe(403);
      expect(res.headers.get('cache-control'), url).toBe(NO_STORE);
    }
  });

  it('marks 500 as no-store', async () => {
    const { deps } = makeDeps();
    deps.policies = { get: async () => Promise.reject(new Error('network')) };
    const app = createApp(deps);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await app.request('/a/al', alice);
    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
    vi.restoreAllMocks();
  });

  it('keeps the private max-age header on successful thumbnails and covers', async () => {
    const app = createApp(makeDeps().deps);
    for (const url of ['/thumb/al/a.jpg', '/cover/al']) {
      const res = await app.request(url, alice);
      expect(res.status, url).toBe(200);
      expect(res.headers.get('cache-control'), url).toBe('private, max-age=604800');
    }
  });

  it('serves static assets without a token with a short public cache', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/static/style.css');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
  });

  it('marks a missing static asset as no-store', async () => {
    const app = createApp(makeDeps().deps);
    const res = await app.request('/static/missing.css');
    expect(res.headers.get('cache-control')).toBe(NO_STORE);
  });
});
