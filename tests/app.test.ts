import { describe, it, expect, vi } from 'vitest';
import { createApp, type Deps } from '../src/app.js';
import type { Config } from '../src/config.js';
import type { Policy } from '../src/access.js';
import { FaceStore, type FaceRecord } from '../src/faces/face-store.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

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

const IMAGES: Record<string, string[]> = {
  al: ['a.jpg', 'b.png'],
  empty: [],
  secret: ['s.jpg'],
  [WEIRD]: [WEIRD_FILE],
  [XSS]: [],
};

function makeDeps(
  overrides: { thumb?: Buffer | null; view?: boolean; images?: Record<string, string[]>; grants?: string[] } = {},
) {
  const images = overrides.images ?? IMAGES;
  const policy: Policy = {
    admins: new Set(),
    users: new Map([['alice@x.com', new Set(overrides.grants ?? ['al', 'empty', WEIRD, XSS])]]),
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
      getBuffer: async () => null,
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
    for (const [album] of listImages.mock.calls) expect(Object.keys(IMAGES)).toContain(album);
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

describe('search', () => {
  const FORM = '<form class="search" action="/search" method="get">';
  type Hit = { album: string; file: string; caption: string; score: number };

  function withSearch(impl: (q: string, candidates: ReadonlySet<string>) => Promise<Hit[]>) {
    const made = makeDeps();
    const search = vi.fn(impl);
    made.deps.search = { search };
    return { ...made, search, app: createApp(made.deps) };
  }

  it('is off without a searcher: no form on / and /search is 404', async () => {
    const app = createApp(makeDeps().deps);
    expect(await (await app.request('/', alice)).text()).not.toContain('class="search"');
    expect((await app.request('/search?q=x', alice)).status).toBe(404);
  });

  it('shows the search form above the albums when enabled', async () => {
    const { app } = withSearch(async () => []);
    const body = await (await app.request('/', alice)).text();
    expect(body).toContain(
      `${FORM}<input type="search" name="q" placeholder="Describe a photo… (Vietnamese or English)" required><button>Search</button></form>`,
    );
    expect(body.indexOf(FORM)).toBeLessThan(body.indexOf('<div class="albums">'));
  });

  it('searches only photos of albums the user can see', async () => {
    const { app, search } = withSearch(async () => []);
    const res = await app.request('/search?q=cat', alice);
    expect(res.status).toBe(200);
    const candidates = search.mock.calls[0]![1];
    expect(candidates.has('al/a.jpg')).toBe(true);
    expect(candidates.has('al/b.png')).toBe(true);
    expect(candidates.has(`${WEIRD}/${WEIRD_FILE}`)).toBe(true);
    expect([...candidates].some((k) => k.startsWith('secret/'))).toBe(false);
  });

  it('drops hits outside the candidates even if the searcher returns them', async () => {
    const { app } = withSearch(async () => [
      { album: 'secret', file: 's.jpg', caption: 'leaked-caption', score: 0.9 },
      { album: 'al', file: 'a.jpg', caption: 'a cat', score: 0.5 },
    ]);
    const body = await (await app.request('/search?q=cat', alice)).text();
    expect(body).not.toContain('secret');
    expect(body).not.toContain('leaked-caption');
    expect(body).toContain('a cat');
  });

  it('renders hits as lightbox grid items with caption and album name, escaped', async () => {
    const { app } = withSearch(async () => [
      { album: 'al', file: 'a.jpg', caption: 'bé <script>x</script>', score: 0.9 },
      { album: WEIRD, file: WEIRD_FILE, caption: 'Đà Lạt', score: 0.5 },
    ]);
    const res = await app.request('/search?q=cat', alice);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = await res.text();
    expect(body).toContain('<div class="grid">');
    expect(body).toContain('href="/view/al/a.jpg" data-full="/view/al/a.jpg" data-download="/download/al/a.jpg"');
    expect(body).toContain('src="/thumb/al/a.jpg"');
    expect(body).toContain('alt="bé &lt;script&gt;x&lt;/script&gt;" title="bé &lt;script&gt;x&lt;/script&gt;"');
    expect(body).not.toContain('<script>x');
    expect(body).toContain('<span class="album-name">al</span>');
    expect(body).toContain(`data-full="/view/${enc(WEIRD, WEIRD_FILE)}"`);
    expect(body).toContain(`<span class="album-name">${WEIRD}</span>`);
    // form pre-filled with the query
    expect(body).toContain('name="q" value="cat"');
  });

  it('says so when nothing matches', async () => {
    const { app } = withSearch(async () => []);
    expect(await (await app.request('/search?q=cat', alice)).text()).toContain('No matching photos.');
  });

  it('redirects an empty or blank query home without searching', async () => {
    const { app, search } = withSearch(async () => []);
    for (const url of ['/search?q=%20', '/search?q=', '/search']) {
      const res = await app.request(url, alice);
      expect(res.status, url).toBe(302);
      expect(res.headers.get('location'), url).toBe('/');
    }
    expect(search).not.toHaveBeenCalled();
  });

  it('shows a friendly message with 200 when the searcher fails', async () => {
    const { EmbedError } = await import('../src/ai/embedder.js');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const err of [new EmbedError('voyage down'), new Error('index read failed')]) {
      const { app } = withSearch(async () => Promise.reject(err));
      const res = await app.request('/search?q=cat', alice);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.text()).toContain('Search is unavailable right now, please try again.');
    }
    expect(spy).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('shows the friendly message with 200 when listing or the policy fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const listing = withSearch(async () => []);
    listing.listImages.mockRejectedValue(new Error('s3 list failed'));
    const policy = makeDeps();
    policy.deps.search = { search: vi.fn(async () => []) };
    policy.deps.policies = { get: async () => Promise.reject(new Error('access.yaml unreadable')) };
    for (const app of [listing.app, createApp(policy.deps)]) {
      const res = await app.request('/search?q=cat', alice);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('Search is unavailable right now, please try again.');
    }
    expect(listing.search).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it('passes a Vietnamese query decoded', async () => {
    const { app, search } = withSearch(async () => []);
    await app.request('/search?q=b%C3%A9%20%C4%91ang%20kh%C3%B3c', alice);
    expect(search.mock.calls[0]![0]).toBe('bé đang khóc');
  });

  it('escapes the query in the pre-filled form', async () => {
    const { app } = withSearch(async () => []);
    const body = await (await app.request(`/search?q=${encodeURIComponent('"><script>x')}`, alice)).text();
    expect(body).toContain('value="&quot;&gt;&lt;script&gt;x"');
    expect(body).not.toContain('<script>x');
  });

  it('requires a token', async () => {
    const { app } = withSearch(async () => []);
    expect((await app.request('/search?q=x')).status).toBe(403);
  });
});

describe('album page people', () => {
  const face = (faceId: string, personId: string): FaceRecord => ({
    faceId, personId, confidence: 99, box: { l: 0.1, t: 0.1, w: 0.2, h: 0.2 },
  });

  async function withFaces() {
    const { deps } = makeDeps();
    const store = new FaceStore(fakeDocStorage('_ai/faces.json').storage, cfg);
    store.recordPhoto('al', 'a.jpg', [face('f1', 'p1'), face('f2', 'p2')]);
    store.recordPhoto('al', 'b.png', [face('f3', 'p1')]);
    store.recordPhoto('secret', 's.jpg', [face('f4', 'p9')]);
    await store.flush();
    return { deps, store, app: createApp({ ...deps, faces: () => ({ store }) }) };
  }

  it('lists people with names, counts and one-photo people under "+ 1 more"', async () => {
    const { app, store } = await withFaces();
    store.setName('al', 'p1', 'Mon');
    const body = await (await app.request('/a/al', alice)).text();
    expect(body).toContain('<section class="people" data-album="al">');
    expect(body).toContain('href="/a/al?person=p1"');
    expect(body).toContain('src="/face/f1"');
    expect(body).toContain('<span class="name">Mon</span>');
    expect(body).toContain('<span class="count">2</span>');
    expect(body).toContain('data-person="p1"');
    expect(body).toContain('<details class="more"><summary>+ 1 more</summary>');
    const more = body.slice(body.indexOf('<details class="more">'));
    expect(more).toContain('href="/a/al?person=p2"');
    expect(more).toContain('<span class="name">Unnamed</span>');
    expect(body.slice(0, body.indexOf('<details class="more">'))).not.toContain('person=p2');
    expect(body).toContain('<script src="/static/people.js" defer></script>');
  });

  it('ignores faces of photos no longer listed (deleted outside the app)', async () => {
    const { app, store } = await withFaces();
    store.recordPhoto('al', 'gone.jpg', [face('f9', 'p5'), face('f8', 'p1')]);
    const body = await (await app.request('/a/al', alice)).text();
    expect(body).not.toContain('person=p5');
    expect(body).not.toContain('/face/f9');
    expect(body).toContain('href="/a/al?person=p1"');
    expect(body).toContain('<span class="count">2</span>');
    expect(body).not.toContain('<span class="count">3</span>');
  });

  it('escapes names', async () => {
    const { app, store } = await withFaces();
    store.setName('al', 'p1', '<b>x</b>');
    const body = await (await app.request('/a/al', alice)).text();
    expect(body).not.toContain('<b>x</b>');
    expect(body).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('?person= shows only that person\'s photos with a heading and Show all', async () => {
    const { app, store } = await withFaces();
    store.setName('al', 'p2', 'Na');
    const body = await (await app.request('/a/al?person=p2', alice)).text();
    expect(body).toContain('Photos with Na');
    expect(body).toContain('Show all');
    expect(body).toContain('data-full="/view/al/a.jpg"');
    expect(body).not.toContain('data-full="/view/al/b.png"');
  });

  it('filters by Unnamed when the person has no name', async () => {
    const { app } = await withFaces();
    const body = await (await app.request('/a/al?person=p1', alice)).text();
    expect(body).toContain('Photos with Unnamed');
  });

  it('a person that is not in this album renders the full album with no filter', async () => {
    const { app } = await withFaces();
    const body = await (await app.request('/a/al?person=p9', alice)).text();
    expect(body).toContain('data-full="/view/al/a.jpg"');
    expect(body).toContain('data-full="/view/al/b.png"');
    expect(body).not.toContain('Photos with');
    expect(body).not.toContain('Show all');
  });

  it('renders the page without a People section when peopleInAlbum rejects', async () => {
    const { deps, store } = await withFaces();
    vi.spyOn(store, 'peopleInAlbum').mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await createApp({ ...deps, faces: () => ({ store }) }).request('/a/al?person=p1', alice);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('class="people"');
    expect(body).toContain('data-full="/view/al/b.png"');
  });

  it('has no People section or people.js when faces are off', async () => {
    const body = await (await createApp(makeDeps().deps).request('/a/al?person=p1', alice)).text();
    expect(body).not.toContain('class="people"');
    expect(body).not.toContain('people.js');
  });

  it('has none when the album has no people', async () => {
    const { app } = await withFaces();
    const body = await (await app.request('/a/empty', alice)).text();
    expect(body).not.toContain('class="people"');
  });
});

describe('name-aware search', () => {
  type Hit = { album: string; file: string; caption: string; score: number };
  const face = (faceId: string, personId: string): FaceRecord => ({
    faceId, personId, confidence: 99, box: { l: 0.1, t: 0.1, w: 0.2, h: 0.2 },
  });
  // Listed the way storage lists them: albums sorted, files numeric-aware.
  const library: Record<string, string[]> = {
    A: ['1.jpg', '2.jpg', '10.jpg', 'x.jpg'],
    B: ['b1.jpg', 'b2.jpg'],
    C: ['c1.jpg'],
  };
  const bob = as('t-bob');

  async function withNames(impl: (q: string, candidates: ReadonlySet<string>, limit?: number) => Promise<Hit[]> = async () => []) {
    const { deps } = makeDeps();
    const policy: Policy = {
      admins: new Set(),
      users: new Map([
        ['alice@x.com', new Set(['A', 'B'])],
        ['bob@x.com', new Set(['B'])],
      ]),
    };
    deps.storage = { ...deps.storage, listAlbums: async () => Object.keys(library), listImages: async (a: string) => library[a] ?? [] };
    deps.policies = { get: async () => policy };
    deps.verify = async (token) => {
      if (token === 't-alice') return 'alice@x.com';
      if (token === 't-bob') return 'bob@x.com';
      throw new Error('bad token');
    };
    const search = vi.fn(impl);
    deps.search = { search };
    const store = new FaceStore(fakeDocStorage('_ai/faces.json').storage, cfg);
    // p1 is Mon in A and Minh Quân in B; p2 is Na in A; p3 is Mon in C (alice can't see C).
    store.recordPhoto('A', '1.jpg', [face('f1', 'p1'), face('f2', 'p2')]);
    store.recordPhoto('A', '2.jpg', [face('f3', 'p1')]);
    store.recordPhoto('A', '10.jpg', [face('f4', 'p1')]);
    store.recordPhoto('A', 'x.jpg', [face('f5', 'p2')]);
    store.recordPhoto('B', 'b1.jpg', [face('f6', 'p1')]);
    store.recordPhoto('B', 'b2.jpg', [face('f7', 'p4')]);
    store.recordPhoto('C', 'c1.jpg', [face('f8', 'p3')]);
    store.setName('A', 'p1', 'Mon');
    store.setName('B', 'p1', 'Minh Quân');
    store.setName('A', 'p2', 'Na');
    store.setName('C', 'p3', 'Mon');
    await store.flush();
    return { deps, store, search, app: createApp({ ...deps, faces: () => ({ store }) }) };
  }

  const shown = (body: string) => [...body.matchAll(/data-full="\/view\/([^"]+)"/g)].map((m) => decodeURIComponent(m[1]!));

  it('a name finds that person in every album the user can see, without calling the searcher', async () => {
    const { app, search } = await withNames();
    const res = await app.request('/search?q=Mon', alice);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(shown(body)).toEqual(['A/1.jpg', 'A/2.jpg', 'A/10.jpg', 'B/b1.jpg']);
    expect(body).toContain('Showing photos with Mon');
    expect(body).toContain('alt="1.jpg"');
    expect(search).not.toHaveBeenCalled();
  });

  it('a name set only in an album the user cannot see is plain semantic search', async () => {
    const { app, search } = await withNames(async () => [{ album: 'B', file: 'b2.jpg', caption: 'a dog', score: 0.4 }]);
    const body = await (await app.request('/search?q=Mon', bob)).text();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0]![0]).toBe('Mon');
    expect([...search.mock.calls[0]![1]]).toEqual(['B/b1.jpg', 'B/b2.jpg']);
    expect(body).not.toContain('Showing photos with');
    expect(shown(body)).toEqual(['B/b2.jpg']);
  });

  it('the rest of the query ranks only that person\'s photos; unranked ones follow, uncapped', async () => {
    const { app, search } = await withNames(async () => [
      { album: 'A', file: '10.jpg', caption: 'chơi pickleball', score: 0.8 },
      { album: 'A', file: 'x.jpg', caption: 'not Mon', score: 0.7 },
    ]);
    const body = await (await app.request(`/search?q=${encodeURIComponent('Mon chơi pickleball')}`, alice)).text();
    expect(search).toHaveBeenCalledTimes(1);
    const [q, candidates, limit] = search.mock.calls[0]!;
    expect(q).toBe('chơi pickleball');
    expect([...candidates].sort()).toEqual(['A/1.jpg', 'A/10.jpg', 'A/2.jpg', 'B/b1.jpg']);
    expect(limit).toBe(4);
    expect(shown(body)).toEqual(['A/10.jpg', 'A/1.jpg', 'A/2.jpg', 'B/b1.jpg']);
    expect(body).toContain('alt="chơi pickleball"');
    expect(body).toContain('Showing photos with Mon');
  });

  it('two names keep only photos with both', async () => {
    const { app, search } = await withNames();
    for (const q of ['Mon và Na', 'Mon, Na!']) {
      const body = await (await app.request(`/search?q=${encodeURIComponent(q)}`, alice)).text();
      expect(shown(body), q).toEqual(['A/1.jpg']);
      expect(body, q).toContain('Showing photos with Mon and Na');
    }
    expect(search).not.toHaveBeenCalled();
  });

  it('an accentless name matching two people ("Mon" and "Món") finds photos of either', async () => {
    const { app, store, search } = await withNames();
    store.setName('A', 'p2', 'Món');
    const body = await (await app.request('/search?q=mon', alice)).text();
    expect(shown(body)).toEqual(['A/1.jpg', 'A/2.jpg', 'A/10.jpg', 'A/x.jpg', 'B/b1.jpg']);
    expect(body).toContain('Showing photos with Mon<');
    expect(body).not.toContain('Mon and');
    expect(search).not.toHaveBeenCalled();
  });

  it('lists three names as "A, B and C", escaped', async () => {
    const { app, store } = await withNames();
    store.setName('A', 'p2', 'Na <i>');
    store.setName('B', 'p4', 'Bé');
    const body = await (await app.request(`/search?q=${encodeURIComponent('Mon, Na i và Bé')}`, alice)).text();
    expect(body).toContain('Showing photos with Mon, Na &lt;i&gt; and Bé');
    expect(body).not.toContain('Na <i>');
    expect(shown(body)).toEqual([]);
    expect(body).toContain('No matching photos.');
  });

  it('falls back to plain semantic search when the face store fails', async () => {
    for (const method of ['namesIn', 'photosWithAll'] as const) {
      const { app, store, search } = await withNames(async () => [{ album: 'A', file: '2.jpg', caption: 'cap', score: 0.5 }]);
      vi.spyOn(store, method).mockRejectedValue(new Error('faces down'));
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await app.request('/search?q=Mon', alice);
      expect(res.status, method).toBe(200);
      const body = await res.text();
      expect(search.mock.calls[0]![0], method).toBe('Mon');
      expect(search.mock.calls[0]![1].size, method).toBe(6);
      expect(body, method).not.toContain('Showing photos with');
      expect(shown(body), method).toEqual(['A/2.jpg']);
      expect(spy, method).toHaveBeenCalled();
      vi.restoreAllMocks();
    }
  });

  it('is plain semantic search while faces are not attached', async () => {
    const { deps, search } = await withNames();
    await createApp({ ...deps, faces: () => undefined }).request('/search?q=Mon', alice);
    expect(search.mock.calls[0]![0]).toBe('Mon');
  });
});

describe('nested albums', () => {
  const NESTED: Record<string, string[]> = {
    Family: ['f.jpg'],
    'Family/2024': [],
    'Family/2024/Đà Lạt': ['d.jpg'],
    'Family/2025': ['e.jpg'],
    Work: ['w.jpg'],
  };
  const nested = (grants: string[]) => createApp(makeDeps({ images: NESTED, grants }).deps);

  it('home lists only the top-most visible albums, labelled with their path', async () => {
    const body = await (await nested(['Family', 'Family/2024/Đà Lạt']).request('/', alice)).text();
    expect(body).toContain('href="/a/Family"');
    expect(body).not.toContain('href="/a/Family/2024"');
    const only = await (await nested(['Family/2024']).request('/', alice)).text();
    expect(only).toContain('href="/a/Family/2024"');
    expect(only).toContain('Family › 2024');
    expect(only).not.toContain('href="/a/Family"');
  });

  it('album page shows its sub-albums and own photos', async () => {
    const res = await nested(['Family']).request('/a/Family', alice);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('href="/a/Family/2024"');
    expect(body).toContain('href="/a/Family/2025"');
    expect(body).not.toContain('href="/a/Family/2024/%C4%90%C3%A0%20L%E1%BA%A1t"');
    expect(body).toContain('src="/thumb/Family/f.jpg"');
    expect(body).not.toContain('/thumb/Family/2025/e.jpg');
  });

  it('a grant on a parent opens every sub-album route', async () => {
    const app = nested(['Family']);
    const deep = `/${enc('Family', '2024', 'Đà Lạt')}`;
    for (const url of [`/a${deep}`, `/thumb${deep}/d.jpg`, `/cover${deep}`, `/download${deep}/d.jpg`]) {
      expect((await app.request(url, alice)).status, url).not.toBe(404);
    }
  });

  it('a grant on a sub-album never opens its parent or siblings', async () => {
    const app = nested(['Family/2024']);
    for (const url of ['/a/Family', '/thumb/Family/f.jpg', '/a/Family/2025', '/thumb/Family/2025/e.jpg']) {
      expect((await app.request(url, alice)).status, url).toBe(404);
    }
    expect((await app.request(`/a/${enc('Family', '2024', 'Đà Lạt')}`, alice)).status).toBe(200);
  });

  it('accepts the album as one encoded segment too', async () => {
    const res = await nested(['Family']).request(`/a/${encodeURIComponent('Family/2025')}`, alice);
    expect(res.status).toBe(200);
  });

  it('breadcrumb links only the parents the viewer can see', async () => {
    const body = await (await nested(['Family/2024']).request(`/a/${enc('Family', '2024', 'Đà Lạt')}`, alice)).text();
    expect(body).toContain('href="/a/Family/2024"');
    expect(body).not.toContain('href="/a/Family"');
    expect(body).toContain('<span>Family</span>');
    expect(body).toContain('<h1>Đà Lạt</h1>');
  });

  it('an album without own photos takes its cover from the first sub-album holding one', async () => {
    const { deps, getOrCreate } = makeDeps({ images: NESTED, grants: ['Family'] });
    const res = await createApp(deps).request('/cover/Family/2024', alice);
    expect(res.status).toBe(200);
    expect(getOrCreate).toHaveBeenCalledWith('Family/2024/Đà Lạt', 'd.jpg');
  });

  it('search covers sub-albums of a granted album', async () => {
    const search = vi.fn(async (_q: string, candidates: ReadonlySet<string>) =>
      [...candidates].map((k) => ({ album: k.slice(0, k.lastIndexOf('/')), file: k.slice(k.lastIndexOf('/') + 1), caption: '', score: 1 })),
    );
    const { deps } = makeDeps({ images: NESTED, grants: ['Family/2024'] });
    const body = await (await createApp({ ...deps, search: { search } }).request('/search?q=x', alice)).text();
    expect([...search.mock.calls[0]![1]]).toEqual(['Family/2024/Đà Lạt/d.jpg']);
    expect(body).toContain(`src="/thumb/${enc('Family', '2024', 'Đà Lạt')}/d.jpg"`);
  });
});

describe('creators (viewer side)', () => {
  const ALBUMS: Record<string, string[]> = { Mine: ['m.jpg'], Theirs: ['t.jpg'] };
  function deps(email: string) {
    const { deps } = makeDeps({ images: ALBUMS, grants: [] });
    deps.policies = {
      get: async () => ({
        admins: new Set(['alice@x.com']),
        users: new Map(),
        creators: new Set(['cara@x.com']),
        owners: new Map([['Theirs', 'cara@x.com']]),
      }),
    };
    deps.verify = async () => email;
    return deps;
  }

  it('an admin sees neither the home card, the page nor the photos of a creator-owned album', async () => {
    const app = createApp(deps('alice@x.com'));
    const body = await (await app.request('/', alice)).text();
    expect(body).toContain('href="/a/Mine"');
    expect(body).not.toContain('Theirs');
    for (const url of ['/a/Theirs', '/thumb/Theirs/t.jpg', '/download/Theirs/t.jpg', '/cover/Theirs']) {
      expect((await app.request(url, alice)).status, url).toBe(404);
    }
  });

  it('a creator sees their album and the Manage link', async () => {
    const app = createApp(deps('cara@x.com'));
    const body = await (await app.request('/', alice)).text();
    expect(body).toContain('href="/a/Theirs"');
    expect(body).not.toContain('href="/a/Mine"');
    expect(body).toContain('href="/admin"');
  });
});

describe('sensitivity filter', () => {
  const ALBUMS: Record<string, string[]> = { al: ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg'] };
  const m = (level: 0 | 1 | 2 | 3, score: number) => ({ level, score, labels: [], at: '2026-12-15T00:00:00.000Z' });
  const SCORES = new Map([
    ['al/a.jpg', m(0, 0)],
    ['al/b.jpg', m(1, 60)],
    ['al/c.jpg', m(3, 90)],
    ['al/d.jpg', m(1, 95)],
  ]);

  function app(opts: { admin?: boolean; moderation?: boolean } = {}) {
    const { deps } = makeDeps({ images: ALBUMS, grants: ['al'] });
    const policy: Policy = {
      admins: new Set(opts.admin === false ? [] : ['alice@x.com']),
      users: new Map([['alice@x.com', new Set(['al'])]]),
    };
    deps.policies = { get: async () => policy };
    if (opts.moderation !== false) deps.moderation = { moderations: async () => SCORES };
    return createApp(deps);
  }

  const order = (body: string) => [...body.matchAll(/<a class="item" href="\/view\/al\/([^"]+)"/g)].map((x) => x[1]);

  it('managers see chips with per-level counts; the album is unchanged without a filter', async () => {
    const body = await (await app().request('/a/al', alice)).text();
    expect(body).toContain('<nav class="sens"');
    expect(body).toContain('<a href="/a/al" class="on" aria-current="true">All <span class="count">4</span></a>');
    expect(body).toContain('<a href="/a/al?sens=0">Safe <span class="count">1</span></a>');
    expect(body).toContain('<a href="/a/al?sens=1">Suggestive+ <span class="count">3</span></a>');
    expect(body).toContain('<a href="/a/al?sens=2">Nudity+ <span class="count">1</span></a>');
    expect(order(body)).toEqual(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg']);
  });

  it('?sens=1 keeps level 1+ most suggestive first; ?sens=0 keeps safe ones; unscored are left out', async () => {
    expect(order(await (await app().request('/a/al?sens=1', alice)).text())).toEqual(['c.jpg', 'd.jpg', 'b.jpg']);
    expect(order(await (await app().request('/a/al?sens=3', alice)).text())).toEqual(['c.jpg']);
    expect(order(await (await app().request('/a/al?sens=0', alice)).text())).toEqual(['a.jpg']);
    expect(order(await (await app().request('/a/al?sens=9', alice)).text())).toHaveLength(5);
  });

  it('viewers who cannot manage the album see no chips and ?sens= is ignored', async () => {
    const body = await (await app({ admin: false }).request('/a/al?sens=3', alice)).text();
    expect(body).not.toContain('class="sens"');
    expect(order(body)).toHaveLength(5);
  });

  it('no chips when moderation is off, or when the scores cannot be read', async () => {
    expect(await (await app({ moderation: false }).request('/a/al', alice)).text()).not.toContain('class="sens"');
    const { deps } = makeDeps({ images: ALBUMS, grants: ['al'] });
    deps.policies = { get: async () => ({ admins: new Set(['alice@x.com']), users: new Map() }) };
    deps.moderation = { moderations: async () => Promise.reject(new Error('s3 down')) };
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    const res = await createApp(deps).request('/a/al?sens=1', alice);
    expect(res.status).toBe(200);
    expect(order(await res.text())).toHaveLength(5);
  });

  it('search: managers can filter hits, keeping the query in the chip links', async () => {
    const { deps } = makeDeps({ images: ALBUMS, grants: ['al'] });
    deps.policies = { get: async () => ({ admins: new Set(['alice@x.com']), users: new Map() }) };
    deps.moderation = { moderations: async () => SCORES };
    deps.search = {
      search: async () => ['a.jpg', 'b.jpg', 'c.jpg'].map((file, i) => ({ album: 'al', file, caption: '', score: 1 - i / 10 })),
    };
    const body = await (await createApp(deps).request('/search?q=beach&sens=1', alice)).text();
    expect(body).toContain('<a href="/search?q=beach">All <span class="count">3</span></a>');
    expect(body).toContain('<a href="/search?q=beach&amp;sens=1" class="on" aria-current="true">');
    expect(order(body)).toEqual(['b.jpg', 'c.jpg']);
  });
});
