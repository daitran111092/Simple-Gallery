import { describe, it, expect, vi } from 'vitest';
import sharp from 'sharp';
import { importFolder } from '../src/importer.js';
import type { Config } from '../src/config.js';
import { Analyzer } from '../src/ai/analyzer.js';
import { AiIndex } from '../src/ai/index-store.js';
import { FaceStore } from '../src/faces/face-store.js';
import { flushAll, clearFacesOf } from '../src/faces/setup.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const cfg = { rootPrefix: 'root/' } as Config;
const DIR = '/media/card';

const jpeg = (width = 600, height = 400) =>
  sharp({ create: { width, height, channels: 3, background: 'red' } }).jpeg().toBuffer();

type Entry = { body: Buffer; storageClass: string };

function fakeStorage(initial: Record<string, Buffer | Entry> = {}, albums: string[] = []) {
  const m = new Map<string, Entry>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.isBuffer(v) ? { body: v, storageClass: 'STANDARD' } : v]),
  );
  const albumSet = new Set(albums);
  const listAlbums = vi.fn(async () => [...albumSet]);
  const createAlbumMarker = vi.fn(async (album: string) => {
    albumSet.add(album);
    m.set(`${cfg.rootPrefix}${album}/`, { body: Buffer.alloc(0), storageClass: 'STANDARD' });
  });
  const listObjects = vi.fn(async (prefix: string) =>
    [...m.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, e]) => ({ key, size: e.body.length, storageClass: e.storageClass })),
  );
  const uploadFile = vi.fn(
    async (k: string, b: Buffer, _ct: string, sc?: 'GLACIER_IR', _o?: { ifNoneMatch?: '*' }): Promise<'ok' | 'conflict'> => {
      m.set(k, { body: b, storageClass: sc ?? 'STANDARD' });
      return 'ok';
    },
  );
  const put = vi.fn(async (k: string, b: Buffer, _ct: string) => {
    m.set(k, { body: b, storageClass: 'STANDARD' });
  });
  const archiveInPlace = vi.fn(async (k: string) => {
    const e = m.get(k);
    if (!e) throw new Error(`NoSuchKey ${k}`);
    if (e.storageClass === 'GLACIER_IR') throw new Error('InvalidRequest: copy changes nothing');
    e.storageClass = 'GLACIER_IR';
  });
  return { m, listAlbums, createAlbumMarker, listObjects, uploadFile, put, archiveInPlace };
}

function fakeFs(files: Record<string, Buffer>, failing: string[] = []) {
  const listDir = vi.fn(async (_dir: string) => Object.keys(files));
  const readFile = vi.fn(async (p: string) => {
    const name = p.slice(DIR.length + 1);
    if (failing.includes(name)) throw new Error(`EIO: ${p}`);
    const b = files[name];
    if (!b) throw new Error(`ENOENT: ${p}`);
    return b;
  });
  const fileSize = vi.fn(async (p: string) => {
    const b = files[p.slice(DIR.length + 1)];
    if (!b) throw new Error(`ENOENT: ${p}`);
    return b.length;
  });
  return { listDir, readFile, fileSize };
}

const glacier = (body: Buffer): Entry => ({ body, storageClass: 'GLACIER_IR' });

function run(st: ReturnType<typeof fakeStorage>, fs: ReturnType<typeof fakeFs>, album = 'Trip') {
  return importFolder({ dir: DIR, album, storage: st, cfg, ...fs, log: () => {} });
}

describe('importFolder', () => {
  it('imports into a nested album path, leaving the parent and its other photos alone', async () => {
    const a = await jpeg();
    const st = fakeStorage({ 'root/Trip/a.jpg': glacier(await jpeg(10, 10)) }, ['Trip']);
    const summary = await run(st, fakeFs({ 'a.jpg': a }), 'Trip/Day 1');
    expect(summary.uploaded).toBe(1);
    expect(st.createAlbumMarker).toHaveBeenCalledWith('Trip/Day 1');
    expect(st.m.get('root/Trip/Day 1/a.jpg')?.storageClass).toBe('GLACIER_IR');
    expect(st.m.has('root/_views/Trip/Day 1/a.jpg')).toBe(true);
    expect(st.m.has('root/_thumbs/Trip/Day 1/a.jpg.webp')).toBe(true);
    expect(st.m.get('root/Trip/a.jpg')!.body.length).toBeLessThan(a.length);
  });

  it('rejects an album path with an empty or reserved segment', async () => {
    for (const album of ['Trip//Day', 'Trip/_x', '/Trip']) {
      await expect(run(fakeStorage(), fakeFs({}), album)).rejects.toThrow('Invalid album name');
    }
  });

  it('imports a fresh album: originals to GLACIER_IR, views and thumbs rendered locally', async () => {
    const a = await jpeg(3000, 2000);
    const b = await jpeg(800, 600);
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': a, 'B.JPEG': b, 'c.png': Buffer.from('png'), 'notes.txt': Buffer.from('hi') });
    const sum = await run(st, fs);

    expect(st.createAlbumMarker).toHaveBeenCalledWith('Trip');
    expect(st.uploadFile).toHaveBeenCalledTimes(2);
    expect(st.uploadFile).toHaveBeenCalledWith('root/Trip/a.jpg', a, 'image/jpeg', 'GLACIER_IR', { ifNoneMatch: '*' });
    expect(st.uploadFile).toHaveBeenCalledWith('root/Trip/B.JPEG', b, 'image/jpeg', 'GLACIER_IR', { ifNoneMatch: '*' });
    expect(st.put).toHaveBeenCalledWith('root/_views/Trip/a.jpg', expect.any(Buffer), 'image/jpeg');
    expect(st.put).toHaveBeenCalledWith('root/_views/Trip/B.JPEG', expect.any(Buffer), 'image/jpeg');
    expect(st.put).toHaveBeenCalledWith('root/_thumbs/Trip/a.jpg.webp', expect.any(Buffer), 'image/webp');
    expect(st.put).toHaveBeenCalledWith('root/_thumbs/Trip/B.JPEG.webp', expect.any(Buffer), 'image/webp');
    expect(st.put).toHaveBeenCalledTimes(4);
    expect((await sharp(st.m.get('root/_views/Trip/a.jpg')!.body).metadata()).width).toBe(2560);
    expect(fs.readFile).not.toHaveBeenCalledWith(`${DIR}/c.png`);
    expect(fs.readFile).not.toHaveBeenCalledWith(`${DIR}/notes.txt`);
    expect(fs.readFile).toHaveBeenCalledTimes(2);
    expect(st.listObjects).toHaveBeenCalledTimes(3);
    expect(sum).toEqual({ uploaded: 2, archived: 0, viewsOrThumbs: 4, skipped: 0, conflicts: [], failed: [], analyzed: 0, analysisFailed: [] });
  });

  it('re-running on the same state uploads, puts and reads nothing', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg(), 'B.JPEG': await jpeg() });
    await run(st, fs);
    for (const f of [st.uploadFile, st.put, st.createAlbumMarker, st.archiveInPlace, fs.readFile]) f.mockClear();

    const sum = await run(st, fs);
    expect(st.createAlbumMarker).not.toHaveBeenCalled();
    expect(st.uploadFile).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
    expect(st.archiveInPlace).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(sum).toEqual({ uploaded: 0, archived: 0, viewsOrThumbs: 0, skipped: 2, conflicts: [], failed: [], analyzed: 0, analysisFailed: [] });
  });

  it('original already in GLACIER_IR with the same size, view missing: only the view is put', async () => {
    const a = await jpeg();
    const st = fakeStorage(
      { 'root/Trip/': Buffer.alloc(0), 'root/Trip/a.jpg': glacier(a), 'root/_thumbs/Trip/a.jpg.webp': Buffer.from('t') },
      ['Trip'],
    );
    const fs = fakeFs({ 'a.jpg': a });
    const sum = await run(st, fs);
    expect(st.createAlbumMarker).not.toHaveBeenCalled();
    expect(st.uploadFile).not.toHaveBeenCalled();
    expect(st.archiveInPlace).not.toHaveBeenCalled();
    expect(st.put).toHaveBeenCalledTimes(1);
    expect(st.put).toHaveBeenCalledWith('root/_views/Trip/a.jpg', expect.any(Buffer), 'image/jpeg');
    expect(sum).toEqual({ uploaded: 0, archived: 0, viewsOrThumbs: 1, skipped: 0, conflicts: [], failed: [], analyzed: 0, analysisFailed: [] });
  });

  it('original present in STANDARD with the same size: archived in place once', async () => {
    const a = await jpeg();
    const st = fakeStorage(
      {
        'root/Trip/a.jpg': a,
        'root/_views/Trip/a.jpg': Buffer.from('v'),
        'root/_thumbs/Trip/a.jpg.webp': Buffer.from('t'),
      },
      ['Trip'],
    );
    const fs = fakeFs({ 'a.jpg': a });
    const sum = await run(st, fs);
    expect(st.archiveInPlace).toHaveBeenCalledTimes(1);
    expect(st.archiveInPlace).toHaveBeenCalledWith('root/Trip/a.jpg');
    expect(st.uploadFile).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(sum).toEqual({ uploaded: 0, archived: 1, viewsOrThumbs: 0, skipped: 0, conflicts: [], failed: [], analyzed: 0, analysisFailed: [] });
  });

  it('original present with a different size: conflict, nothing touched for that file', async () => {
    const remote = await jpeg(600, 400);
    const local = await jpeg(900, 700);
    const other = await jpeg();
    const st = fakeStorage({ 'root/Trip/a.jpg': remote }, ['Trip']);
    const fs = fakeFs({ 'a.jpg': local, 'b.jpg': other });
    const sum = await run(st, fs);
    expect(sum.conflicts).toEqual(['a.jpg']);
    expect(st.uploadFile).not.toHaveBeenCalledWith('root/Trip/a.jpg', expect.anything(), expect.anything(), expect.anything());
    expect(st.archiveInPlace).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalledWith('root/_views/Trip/a.jpg', expect.anything(), expect.anything());
    expect(st.put).not.toHaveBeenCalledWith('root/_thumbs/Trip/a.jpg.webp', expect.anything(), expect.anything());
    expect(fs.readFile).not.toHaveBeenCalledWith(`${DIR}/a.jpg`);
    expect(st.m.get('root/Trip/a.jpg')!.body).toBe(remote);
    expect(sum.uploaded).toBe(1);
  });

  it('an original that appears after the listing is not overwritten: conflict, no renditions', async () => {
    const st = fakeStorage();
    st.uploadFile.mockImplementation(async (k: string) => (k.endsWith('/a.jpg') ? 'conflict' : 'ok'));
    const fs = fakeFs({ 'a.jpg': await jpeg(), 'b.jpg': await jpeg() });
    const sum = await run(st, fs);
    for (const call of st.uploadFile.mock.calls) expect(call[4]).toEqual({ ifNoneMatch: '*' });
    expect(sum.conflicts).toEqual(['a.jpg']);
    expect(st.put).not.toHaveBeenCalledWith('root/_views/Trip/a.jpg', expect.anything(), expect.anything());
    expect(st.put).not.toHaveBeenCalledWith('root/_thumbs/Trip/a.jpg.webp', expect.anything(), expect.anything());
    expect(st.put).toHaveBeenCalledTimes(2);
    expect(sum.uploaded).toBe(1);
  });

  it('logs one line for a file that is already up to date', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg() });
    await run(st, fs);
    const lines: string[] = [];
    await importFolder({ dir: DIR, album: 'Trip', storage: st, cfg, ...fs, log: (l) => lines.push(l) });
    expect(lines).toContain('a.jpg: up to date');
  });

  it('a file that cannot be read is listed in failed; others still processed', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'bad.jpg': await jpeg(), 'good.jpg': await jpeg() }, ['bad.jpg']);
    const sum = await run(st, fs);
    expect(sum.failed).toEqual(['bad.jpg']);
    expect(sum.uploaded).toBe(1);
    expect(st.uploadFile).toHaveBeenCalledWith('root/Trip/good.jpg', expect.any(Buffer), 'image/jpeg', 'GLACIER_IR', {
      ifNoneMatch: '*',
    });
    expect(st.m.has('root/Trip/bad.jpg')).toBe(false);
  });

  it('unsafe file names go to failed without touching storage for them', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'x${y}.jpg': await jpeg(), 'bad\u0001.jpg': await jpeg(), 'ok.jpg': await jpeg() });
    const sum = await run(st, fs);
    expect(sum.failed.sort()).toEqual(['bad\u0001.jpg', 'x${y}.jpg'].sort());
    expect(sum.uploaded).toBe(1);
    expect(st.uploadFile).toHaveBeenCalledTimes(1);
  });

  it.each(['_x', 'a${b}', '.hidden', '', ' Trip', 'Trip ', 'x'.repeat(101)])('rejects album %j before any storage call', async (album) => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg() });
    await expect(run(st, fs, album)).rejects.toThrow();
    for (const f of [st.listAlbums, st.listObjects, st.uploadFile, st.put, st.archiveInPlace, st.createAlbumMarker]) {
      expect(f).not.toHaveBeenCalled();
    }
  });

  it('a new file that does not decode goes to failed; nothing is uploaded or put for it', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'broken.jpg': Buffer.from('definitely not a jpeg') });
    const lines: string[] = [];
    const sum = await importFolder({ dir: DIR, album: 'Trip', storage: st, cfg, ...fs, log: (l) => lines.push(l) });
    expect(sum.failed).toEqual(['broken.jpg']);
    expect(sum.uploaded).toBe(0);
    expect(st.uploadFile).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
    expect(lines.some((l) => l.startsWith('broken.jpg: FAILED'))).toBe(true);
  });

  it('logs .jpg directory entries that are not regular files (e.g. symlinks)', async () => {
    const { mkdtemp, writeFile, symlink, mkdir, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'gallery-import-'));
    try {
      await writeFile(join(dir, 'a.jpg'), await jpeg());
      await symlink(join(dir, 'a.jpg'), join(dir, 'link.jpg'));
      await mkdir(join(dir, 'folder.jpeg'));
      await writeFile(join(dir, 'notes.txt'), 'hi');
      const st = fakeStorage();
      const lines: string[] = [];
      const sum = await importFolder({ dir, album: 'Trip', storage: st, cfg, log: (l) => lines.push(l) });
      expect(sum.uploaded).toBe(1);
      expect(lines).toContain('link.jpg: skipped (not a regular file)');
      expect(lines).toContain('folder.jpeg: skipped (not a regular file)');
      expect(lines.some((l) => l.startsWith('notes.txt'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function fakeAnalyze(done: string[] = [], result: (file: string) => Promise<'ok' | 'failed'> = async () => 'ok') {
  const analyzed = new Set(done);
  const has = vi.fn(async (_album: string, file: string) => analyzed.has(file));
  const run = vi.fn(async (_album: string, file: string, _image: Buffer, _opts: { force: boolean }) => {
    const r = await result(file);
    analyzed.add(file);
    return r;
  });
  const flush = vi.fn(async () => {});
  return { has, run, flush };
}

function runWith(
  st: ReturnType<typeof fakeStorage>,
  fs: ReturnType<typeof fakeFs>,
  analyze: ReturnType<typeof fakeAnalyze>,
  log: (l: string) => void = () => {},
) {
  return importFolder({ dir: DIR, album: 'Trip', storage: st, cfg, ...fs, analyze, log });
}

describe('importFolder with analyze', () => {
  it('a new file is analyzed once from the local buffer, after the upload; flushed at the end', async () => {
    const a = await jpeg();
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': a });
    const an = fakeAnalyze();
    const sum = await runWith(st, fs, an);
    expect(an.run).toHaveBeenCalledTimes(1);
    expect(an.run).toHaveBeenCalledWith('Trip', 'a.jpg', a, { force: true });
    expect(an.run.mock.invocationCallOrder[0]).toBeGreaterThan(st.uploadFile.mock.invocationCallOrder[0]!);
    expect(fs.readFile).toHaveBeenCalledTimes(1);
    expect(sum.analyzed).toBe(1);
    expect(sum.analysisFailed).toEqual([]);
    expect(an.flush).toHaveBeenCalledTimes(1);
    expect(an.flush.mock.invocationCallOrder[0]).toBeGreaterThan(an.run.mock.invocationCallOrder[0]!);
  });

  it('an up-to-date file not yet analyzed is analyzed without any upload or put', async () => {
    const a = await jpeg();
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': a });
    await run(st, fs);
    for (const f of [st.uploadFile, st.put, st.archiveInPlace]) f.mockClear();
    const an = fakeAnalyze();
    const sum = await runWith(st, fs, an);
    expect(st.uploadFile).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
    expect(st.archiveInPlace).not.toHaveBeenCalled();
    expect(an.run).toHaveBeenCalledWith('Trip', 'a.jpg', a, { force: false });
    expect(sum.analyzed).toBe(1);
    expect(sum.skipped).toBe(1);
  });

  it('an already analyzed file is not analyzed again (and not read)', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg() });
    await run(st, fs);
    fs.readFile.mockClear();
    const an = fakeAnalyze(['a.jpg']);
    const sum = await runWith(st, fs, an);
    expect(an.has).toHaveBeenCalledWith('Trip', 'a.jpg');
    expect(an.run).not.toHaveBeenCalled();
    expect(fs.readFile).not.toHaveBeenCalled();
    expect(sum.analyzed).toBe(0);
  });

  it('conflicts and decode failures are not analyzed', async () => {
    const st = fakeStorage({ 'root/Trip/a.jpg': await jpeg(600, 400) }, ['Trip']);
    st.uploadFile.mockImplementation(async (k: string) => (k.endsWith('/c.jpg') ? 'conflict' : 'ok'));
    const fs = fakeFs({ 'a.jpg': await jpeg(900, 700), 'broken.jpg': Buffer.from('nope'), 'c.jpg': await jpeg() });
    const an = fakeAnalyze();
    const sum = await runWith(st, fs, an);
    expect(sum.conflicts.sort()).toEqual(['a.jpg', 'c.jpg']);
    expect(sum.failed).toEqual(['broken.jpg']);
    expect(an.run).not.toHaveBeenCalled();
    expect(sum.analyzed).toBe(0);
  });

  it("'failed' and thrown analyses go to analysisFailed; import results and failed are unchanged", async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg(), 'b.jpg': await jpeg(), 'c.jpg': await jpeg() });
    const an = fakeAnalyze([], async (file) => {
      if (file === 'b.jpg') return 'failed';
      if (file === 'c.jpg') throw new Error('voyage 500');
      return 'ok';
    });
    const lines: string[] = [];
    const sum = await runWith(st, fs, an, (l) => lines.push(l));
    expect(sum.uploaded).toBe(3);
    expect(sum.failed).toEqual([]);
    expect(sum.conflicts).toEqual([]);
    expect(sum.analyzed).toBe(1);
    expect(sum.analysisFailed.sort()).toEqual(['b.jpg', 'c.jpg']);
    expect(lines.some((l) => l.startsWith('c.jpg:') && l.includes('voyage 500'))).toBe(true);
    expect(an.flush).toHaveBeenCalledTimes(1);
  });

  it('a failing flush is logged and does not fail the import', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg() });
    const an = fakeAnalyze();
    an.flush.mockRejectedValue(new Error('s3 down'));
    const lines: string[] = [];
    const sum = await runWith(st, fs, an, (l) => lines.push(l));
    expect(sum.uploaded).toBe(1);
    expect(sum.failed).toEqual([]);
    expect(lines.some((l) => l.includes('s3 down'))).toBe(true);
  });

  it('a NEW original uploaded this run is analyzed even if the index already has a (stale) record', async () => {
    const a = await jpeg();
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': a });
    const an = fakeAnalyze(['a.jpg']);
    const sum = await runWith(st, fs, an);
    expect(sum.uploaded).toBe(1);
    expect(an.run).toHaveBeenCalledWith('Trip', 'a.jpg', a, { force: true });
    expect(sum.analyzed).toBe(1);
  });

  it('clearStale runs for a NEW original before analysis, never for an existing one', async () => {
    const a = await jpeg();
    const order: string[] = [];
    const an = { ...fakeAnalyze(), clearStale: vi.fn(async (_album: string, _file: string) => void order.push('clear')) };
    an.run.mockImplementation(async () => (order.push('run'), 'ok' as const));
    const st = fakeStorage();
    await runWith(st, fakeFs({ 'a.jpg': a }), an);
    expect(an.clearStale).toHaveBeenCalledWith('Trip', 'a.jpg');
    expect(order).toEqual(['clear', 'run']);

    const an2 = { ...fakeAnalyze(), clearStale: vi.fn(async () => {}) };
    const st2 = fakeStorage({ 'root/Trip/a.jpg': { body: a, storageClass: 'GLACIER_IR' } }, ['Trip']);
    await runWith(st2, fakeFs({ 'a.jpg': a }), an2);
    expect(an2.clearStale).not.toHaveBeenCalled();
  });

  it('a failing clearStale is logged and the photo is still imported and analyzed', async () => {
    const a = await jpeg();
    const lines: string[] = [];
    const an = { ...fakeAnalyze(), clearStale: vi.fn(async () => { throw new Error('rek down'); }) };
    const sum = await runWith(fakeStorage(), fakeFs({ 'a.jpg': a }), an, (l) => lines.push(l));
    expect(sum.uploaded).toBe(1);
    expect(sum.failed).toEqual([]);
    expect(an.run).toHaveBeenCalled();
    expect(sum.analyzed).toBe(1);
    expect(lines.some((l) => l.includes('rek down'))).toBe(true);
  });

  it('a failing final flush: the summary says the analyses were NOT saved', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg() });
    const an = fakeAnalyze();
    an.flush.mockRejectedValue(new Error('s3 down'));
    const lines: string[] = [];
    await runWith(st, fs, an, (l) => lines.push(l));
    const done = lines.find((l) => l.startsWith('done:'))!;
    expect(done).toContain('1 analyzed (NOT saved: index flush failed)');
  });

  it('a successful final flush: the summary has no NOT saved note', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg() });
    const an = fakeAnalyze();
    const lines: string[] = [];
    await runWith(st, fs, an, (l) => lines.push(l));
    const done = lines.find((l) => l.startsWith('done:'))!;
    expect(done).toContain('1 analyzed,');
    expect(done).not.toContain('NOT saved');
  });

  it('a failing mid-run flush followed by a successful final flush: saved', async () => {
    const img = await jpeg(64, 48);
    const files: Record<string, Buffer> = {};
    for (let i = 1; i <= 101; i++) files[`p${i}.jpg`] = img;
    const st = fakeStorage();
    const fs = fakeFs(files);
    const an = fakeAnalyze();
    an.flush.mockRejectedValueOnce(new Error('blip'));
    const lines: string[] = [];
    await runWith(st, fs, an, (l) => lines.push(l));
    expect(an.flush).toHaveBeenCalledTimes(2);
    expect(lines.find((l) => l.startsWith('done:'))).not.toContain('NOT saved');
  });

  it('120 files: flushed after the 100th analysis and at the end', async () => {
    const img = await jpeg(64, 48);
    const files: Record<string, Buffer> = {};
    for (let i = 1; i <= 120; i++) files[`p${i}.jpg`] = img;
    const st = fakeStorage();
    const fs = fakeFs(files);
    const an = fakeAnalyze();
    const sum = await runWith(st, fs, an);
    expect(sum.analyzed).toBe(120);
    expect(an.flush).toHaveBeenCalledTimes(2);
    const firstFlush = an.flush.mock.invocationCallOrder[0]!;
    const runsBefore = an.run.mock.invocationCallOrder.filter((o) => o < firstFlush).length;
    expect(runsBefore).toBeGreaterThanOrEqual(100);
    expect(runsBefore).toBeLessThan(120);
  });
});

describe('importFolder with the Analyzer (as scripts/import.ts wires it)', () => {
  it('an up-to-date file with its caption done but faces missing is analyzed (faces only)', async () => {
    const a = await jpeg();
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': a });
    await run(st, fs);

    const index = new AiIndex(fakeDocStorage('root/_ai/index.json').storage, cfg);
    index.upsert('Trip', 'a.jpg', { caption: 'c', tags: [], embedding: new Float32Array(1024) });
    const store = new FaceStore(fakeDocStorage('root/_ai/faces.json').storage, cfg);
    const captioner = { caption: vi.fn(async () => ({ caption: 'x', tags: [] })) };
    const recognizer = {
      recognize: vi.fn(async (album: string, file: string, _image: Buffer) => {
        store.recordPhoto(album, file, []);
        return [];
      }),
    };
    const analyzer = new Analyzer({
      captioner,
      embedder: { embed: vi.fn(async (t: string[]) => t.map(() => new Float32Array(1024))) },
      index,
      storage: { getBuffer: vi.fn(async () => null) },
      processor: { ensureView: async () => false },
      cfg,
      faces: { recognizer, store },
    });
    const sum = await importFolder({
      dir: DIR,
      album: 'Trip',
      storage: st,
      cfg,
      ...fs,
      log: () => {},
      analyze: {
        has: (al, f) => analyzer.isComplete(al, f),
        run: (al, f, image, opts) => analyzer.analyzeBuffer(al, f, image, opts),
        flush: () => flushAll(index, { store }),
      },
    });
    expect(sum.analyzed).toBe(1);
    expect(captioner.caption).not.toHaveBeenCalled();
    expect(recognizer.recognize).toHaveBeenCalledTimes(1);
    expect(await store.status('Trip', 'a.jpg')).toBe('done');
  });

  it('clearing stale faces of new files on an empty store writes faces.json only at the batched flush', async () => {
    const st = fakeStorage();
    const fs = fakeFs({ 'a.jpg': await jpeg(), 'b.jpg': await jpeg(), 'c.jpg': await jpeg() });
    const docs = fakeDocStorage('root/_ai/faces.json');
    const store = new FaceStore(docs.storage, cfg);
    const recognizer = { deleteFaces: vi.fn(async (_ids: string[]) => {}) };
    const sum = await importFolder({
      dir: DIR,
      album: 'Trip',
      storage: st,
      cfg,
      ...fs,
      log: () => {},
      analyze: {
        has: async () => false,
        run: async (al, f) => (store.recordPhoto(al, f, []), 'ok' as const),
        flush: () => store.flush(),
        clearStale: (al, f) => clearFacesOf({ store, recognizer }, al, f),
      },
    });
    expect(sum.uploaded).toBe(3);
    expect(docs.storage.putConditionalEtag).toHaveBeenCalledTimes(1);
    expect(Object.keys(docs.json().photos).sort()).toEqual(['Trip/a.jpg', 'Trip/b.jpg', 'Trip/c.jpg']);
  });
});
