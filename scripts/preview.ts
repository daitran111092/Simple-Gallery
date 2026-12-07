// Dev-only: serve every page with in-memory fake data (no S3, no Cloudflare) to check the UI in a browser.
// Usage: PORT=4321 npm run preview   (PREVIEW_BANNER=1 shows the admin "access.yaml invalid" state,
// PREVIEW_NO_HITS=1 shows the "No matching photos." search state)
import { serve } from '@hono/node-server';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { makeThumb } from '../src/thumbs.js';
import type { Policy, PolicyRead } from '../src/access.js';
import { FaceStore, type FaceRecord } from '../src/faces/face-store.js';

const email = process.env.PREVIEW_EMAIL ?? 'admin@example.com';
const port = Number(process.env.PORT ?? 4321);
const cfg = loadConfig({ S3_BUCKET: 'preview', DEV_USER_EMAIL: email, PORT: String(port) });

const ALBUMS = ['Đà Lạt 2025', 'Sinh nhật bé Na — một cái tên rất dài để thử xuống dòng', 'Trống'];
const SIZES: [number, number][] = [[1600, 1067], [1067, 1600], [1600, 1600], [1600, 900]];
const HUES = ['#b7a6ff', '#ffa9cf', '#7fd6c2', '#ffd36b', '#8fe8ff', '#ff7a8f'];

const originals = new Map<string, Buffer>();
const thumbs = new Map<string, Buffer>();
const images = new Map<string, string[]>();

async function photo(i: number): Promise<Buffer> {
  const [w, h] = SIZES[i % SIZES.length]!;
  const a = HUES[i % HUES.length]!, b = HUES[(i + 2) % HUES.length]!;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="#1d1850"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${w * 0.7}" cy="${h * 0.35}" r="${Math.min(w, h) * 0.16}" fill="${b}"/></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer();
}

for (const [ai, album] of ALBUMS.entries()) {
  const files = album === 'Trống' ? [] : Array.from({ length: 12 }, (_, i) => `IMG_${String(i + 1).padStart(4, '0')}.jpg`);
  images.set(album, files);
  for (const [i, f] of files.entries()) {
    const buf = await photo(i + ai * 3);
    originals.set(`${album}/${f}`, buf);
    thumbs.set(`${album}/${f}`, await makeThumb(buf));
  }
}

// Fake AI search: every photo gets a canned caption; a query matches captions sharing a word (any query
// that matches nothing returns the first few photos so the results grid is always visible).
const CAPTIONS = ['Bé Na cười bên bánh sinh nhật', 'Đồi thông Đà Lạt trong sương sớm', 'Cả nhà chụp ảnh trước hồ Xuân Hương', 'Bé đang khóc vì làm rơi kem'];
const search = async (query: string, candidates: ReadonlySet<string>) => {
  const words = query.toLowerCase().split(/\s+/);
  const hits = [...candidates].map((key, i) => {
    const slash = key.indexOf('/');
    const caption = CAPTIONS[i % CAPTIONS.length]!;
    const score = words.filter((w) => caption.toLowerCase().includes(w)).length;
    return { album: key.slice(0, slash), file: key.slice(slash + 1), caption, score };
  });
  const matched = hits.filter((h) => h.score > 0).sort((a, b) => b.score - a.score);
  return process.env.PREVIEW_NO_HITS ? [] : (matched.length ? matched : hits.slice(0, 8));
};

// Fake People: faces for the first album only (crops are served as the photo thumbnails).
const faceStore = new FaceStore(
  (() => {
    let file: { text: string; etag: string } | null = null;
    let n = 0;
    return {
      readTextWithEtag: async () => file && { ...file },
      readTextIfChanged: async (_k: string, etag: string) => (file ? (file.etag === etag ? ('unchanged' as const) : { ...file }) : null),
      putConditionalEtag: async (_k: string, text: string) => ((file = { text, etag: `"e${++n}"` }), { etag: file.etag }),
    };
  })(),
  cfg,
);
const faceRec = (faceId: string, personId: string): FaceRecord => ({ faceId, personId, confidence: 99, box: { l: 0.2, t: 0.2, w: 0.3, h: 0.3 } });
{
  const album = ALBUMS[0]!;
  const files = images.get(album)!;
  const cast = ['p1', 'p2', 'p3', 'p4', 'p5'];
  for (const [i, f] of files.entries()) {
    const ids = [cast[i % 3]!, ...(i === 0 ? ['p4'] : []), ...(i === 1 ? ['p5'] : [])];
    faceStore.recordPhoto(album, f, ids.map((p, j) => faceRec(`face-${i}-${j}`, p)));
  }
  faceStore.setName(album, 'p1', 'Mon');
}

let policy: Policy = { admins: new Set([email]), users: new Map([['ban@example.com', new Set([ALBUMS[0]!])]]) };
const read = async (): Promise<PolicyRead> =>
  process.env.PREVIEW_BANNER ? { state: 'invalid', etag: '"x"' } : { state: 'ok', policy, etag: '"x"' };

const storage = {
  // Storage's cached listers carry an .invalidate(); the fakes are never cached.
  listAlbums: Object.assign(async () => [...ALBUMS], { invalidate() {} }),
  listImages: Object.assign(async (a: string) => images.get(a) ?? [], { invalidate() {} }),
  listImagesFresh: async (a: string) => images.get(a) ?? [],
  presignGet: async (key: string) => `/preview-original/${key.split('/').map(encodeURIComponent).join('/')}`,
  invalidateAlbums: () => {},
  invalidateImages: () => {},
  createAlbumMarker: async (a: string) => { ALBUMS.push(a); images.set(a, []); },
  deleteKeys: async () => {},
  deletePrefix: async () => 0,
  presignUpload: async () => ({ url: '/preview-upload', fields: {} }),
  getBuffer: async (_key: string): Promise<Buffer | null> => null,
};

const app = createApp({
  cfg,
  storage,
  policies: { get: async () => policy },
  thumbnailer: { getOrCreate: async (a, f) => thumbs.get(`${a}/${f}`) ?? null },
  processor: { ensureView: async () => false },
  verify: async () => email,
  search: { search },
  faces: () => ({ store: faceStore }),
  admin: {
    storage,
    policies: { get: async () => policy, readForWrite: read },
    editor: { update: async (m) => { policy = m(policy); return 'ok'; } },
    processor: { enqueue: (_album, files) => files.length, pending: async () => [], forget: () => {} },
  },
});

// Originals are normally presigned S3 URLs; serve them from memory here. Registered on a wrapper so it runs first.
const server = {
  fetch: async (req: Request) => {
    const u = new URL(req.url);
    if (u.pathname.startsWith('/preview-original/')) {
      const key = decodeURIComponent(u.pathname.slice('/preview-original/'.length));
      const buf = originals.get(key);
      return buf ? new Response(new Uint8Array(buf), { headers: { 'Content-Type': 'image/jpeg' } }) : new Response('', { status: 404 });
    }
    return app.fetch(req);
  },
};

serve({ fetch: server.fetch, port }, (info) => console.log(`preview on http://localhost:${info.port} as ${email}`));
