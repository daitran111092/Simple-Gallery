import { describe, it, expect, vi } from 'vitest';
import sharp from 'sharp';
import { importFolder } from '../src/importer.js';
import type { Config } from '../src/config.js';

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
    expect(sum).toEqual({ uploaded: 2, archived: 0, viewsOrThumbs: 4, skipped: 0, conflicts: [], failed: [] });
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
    expect(sum).toEqual({ uploaded: 0, archived: 0, viewsOrThumbs: 0, skipped: 2, conflicts: [], failed: [] });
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
    expect(sum).toEqual({ uploaded: 0, archived: 0, viewsOrThumbs: 1, skipped: 0, conflicts: [], failed: [] });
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
    expect(sum).toEqual({ uploaded: 0, archived: 1, viewsOrThumbs: 0, skipped: 0, conflicts: [], failed: [] });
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
