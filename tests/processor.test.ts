import { describe, it, expect, vi, afterEach } from 'vitest';
import sharp from 'sharp';
import { Processor } from '../src/processor.js';
import type { Config } from '../src/config.js';

const cfg = { rootPrefix: '' } as Config;

const jpeg = (width = 600, height = 400) =>
  sharp({ create: { width, height, channels: 3, background: 'red' } }).jpeg().toBuffer();
const png = () => sharp({ create: { width: 60, height: 40, channels: 3, background: 'blue' } }).png().toBuffer();

type Entry = { body: Buffer; storageClass: string };

function fakeStorage(initial: Record<string, Buffer | Entry> = {}) {
  const m = new Map<string, Entry>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.isBuffer(v) ? { body: v, storageClass: 'STANDARD' } : v]),
  );
  const put = vi.fn(async (k: string, b: Buffer, _ct: string) => {
    m.set(k, { body: b, storageClass: 'STANDARD' });
  });
  const getBuffer = vi.fn(async (k: string) => m.get(k)?.body ?? null);
  const exists = vi.fn(async (k: string) => m.has(k));
  const listObjects = vi.fn(async (prefix: string) =>
    [...m.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, e]) => ({ key, size: e.body.length, storageClass: e.storageClass })),
  );
  const archiveInPlace = vi.fn(async (k: string) => {
    const e = m.get(k);
    if (!e) throw new Error(`NoSuchKey ${k}`);
    if (e.storageClass === 'GLACIER_IR') throw new Error('InvalidRequest: copy changes nothing');
    e.storageClass = 'GLACIER_IR';
  });
  return { m, put, getBuffer, exists, listObjects, archiveInPlace };
}

const glacier = (body: Buffer): Entry => ({ body, storageClass: 'GLACIER_IR' });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Processor.ensureView', () => {
  it('creates the view once and reuses it', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(3000, 2000) });
    const p = new Processor(st, cfg);
    expect(await p.ensureView('al', 'a.jpg')).toBe(true);
    expect(st.put).toHaveBeenCalledTimes(1);
    expect(st.put).toHaveBeenCalledWith('_views/al/a.jpg', expect.any(Buffer), 'image/jpeg');
    const meta = await sharp(st.m.get('_views/al/a.jpg')!.body).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(2560);
    expect(await p.ensureView('al', 'a.jpg')).toBe(true);
    expect(st.put).toHaveBeenCalledTimes(1);
  });

  it('remembers known views and skips the HEAD request on repeat calls', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(), '_views/al/a.jpg': await jpeg() });
    const p = new Processor(st, cfg);
    expect(await p.ensureView('al', 'a.jpg')).toBe(true);
    expect(await p.ensureView('al', 'a.jpg')).toBe(true);
    expect(st.exists).toHaveBeenCalledTimes(1);
    expect(st.getBuffer).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
  });

  it('dedupes concurrent calls', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg() });
    const p = new Processor(st, cfg);
    const res = await Promise.all([p.ensureView('al', 'a.jpg'), p.ensureView('al', 'a.jpg')]);
    expect(res).toEqual([true, true]);
    expect(st.put).toHaveBeenCalledTimes(1);
    expect(st.getBuffer).toHaveBeenCalledTimes(1);
  });

  it('returns false for non-JPG files without any reads', async () => {
    const st = fakeStorage({ 'al/b.png': await png() });
    const p = new Processor(st, cfg);
    expect(await p.ensureView('al', 'b.png')).toBe(false);
    expect(st.getBuffer).not.toHaveBeenCalled();
    expect(st.exists).not.toHaveBeenCalled();
    expect(st.listObjects).not.toHaveBeenCalled();
  });

  it('returns false for an undecodable JPG and does not put', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const st = fakeStorage({ 'al/bad.jpg': Buffer.from('not an image') });
    const p = new Processor(st, cfg);
    expect(await p.ensureView('al', 'bad.jpg')).toBe(false);
    expect(st.put).not.toHaveBeenCalled();
  });

  it('returns false when the original is missing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const st = fakeStorage();
    const p = new Processor(st, cfg);
    expect(await p.ensureView('al', 'nope.jpg')).toBe(false);
    expect(st.put).not.toHaveBeenCalled();
  });
});

describe('Processor.processPhoto', () => {
  it('fetches a STANDARD JPG once, puts thumb + view, then archives it', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg() });
    const p = new Processor(st, cfg);
    await p.processPhoto('al', 'a.jpg');
    expect(st.getBuffer.mock.calls.filter(([k]) => k === 'al/a.jpg')).toHaveLength(1);
    expect(st.put).toHaveBeenCalledWith('_thumbs/al/a.jpg.webp', expect.any(Buffer), 'image/webp');
    expect(st.put).toHaveBeenCalledWith('_views/al/a.jpg', expect.any(Buffer), 'image/jpeg');
    expect(st.put).toHaveBeenCalledTimes(2);
    expect(st.archiveInPlace).toHaveBeenCalledTimes(1);
    expect(st.archiveInPlace).toHaveBeenCalledWith('al/a.jpg');
    expect(st.m.get('al/a.jpg')!.storageClass).toBe('GLACIER_IR');
  });

  it('archives a STANDARD JPG without downloading when thumb + view exist', async () => {
    const st = fakeStorage({
      'al/a.jpg': await jpeg(),
      '_thumbs/al/a.jpg.webp': Buffer.from('t'),
      '_views/al/a.jpg': Buffer.from('v'),
    });
    const p = new Processor(st, cfg);
    await p.processPhoto('al', 'a.jpg');
    expect(st.getBuffer).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
    expect(st.archiveInPlace).toHaveBeenCalledWith('al/a.jpg');
  });

  it('does nothing for a GLACIER_IR JPG whose thumb + view exist', async () => {
    const st = fakeStorage({
      'al/a.jpg': glacier(await jpeg()),
      '_thumbs/al/a.jpg.webp': Buffer.from('t'),
      '_views/al/a.jpg': Buffer.from('v'),
    });
    const p = new Processor(st, cfg);
    await p.processPhoto('al', 'a.jpg');
    expect(st.getBuffer).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
    expect(st.archiveInPlace).not.toHaveBeenCalled();
  });

  it('creates a missing view for a GLACIER_IR JPG without archiving again', async () => {
    const st = fakeStorage({ 'al/a.jpg': glacier(await jpeg()), '_thumbs/al/a.jpg.webp': Buffer.from('t') });
    const p = new Processor(st, cfg);
    await p.processPhoto('al', 'a.jpg');
    expect(st.put).toHaveBeenCalledTimes(1);
    expect(st.put).toHaveBeenCalledWith('_views/al/a.jpg', expect.any(Buffer), 'image/jpeg');
    expect(st.archiveInPlace).not.toHaveBeenCalled();
  });

  it('only creates a missing thumb for non-JPG files: no view, no archive', async () => {
    const st = fakeStorage({ 'al/b.png': await png() });
    const p = new Processor(st, cfg);
    await p.processPhoto('al', 'b.png');
    expect(st.put).toHaveBeenCalledTimes(1);
    expect(st.put).toHaveBeenCalledWith('_thumbs/al/b.png.webp', expect.any(Buffer), 'image/webp');
    expect(st.archiveInPlace).not.toHaveBeenCalled();
    expect(st.m.get('al/b.png')!.storageClass).toBe('STANDARD');
  });

  it('does not archive an undecodable JPG', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const st = fakeStorage({ 'al/bad.jpg': Buffer.from('not an image') });
    const p = new Processor(st, cfg);
    await p.processPhoto('al', 'bad.jpg');
    expect(st.put).not.toHaveBeenCalled();
    expect(st.archiveInPlace).not.toHaveBeenCalled();
  });

  it('skips a missing original', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const st = fakeStorage();
    const p = new Processor(st, cfg);
    await p.processPhoto('al', 'nope.jpg');
    expect(st.getBuffer).not.toHaveBeenCalled();
    expect(st.put).not.toHaveBeenCalled();
    expect(st.archiveInPlace).not.toHaveBeenCalled();
  });

  it('shares one concurrency limit with ensureView', async () => {
    let active = 0;
    let peak = 0;
    const st = fakeStorage();
    st.getBuffer.mockImplementation(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return null;
    });
    st.listObjects.mockImplementation(async (k: string) => [{ key: k, size: 1, storageClass: 'STANDARD' }]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = new Processor(st, cfg, 2);
    await Promise.all([
      ...Array.from({ length: 4 }, (_, i) => p.ensureView('al', `v${i}.jpg`)),
      ...Array.from({ length: 4 }, (_, i) => p.processPhoto('al', `p${i}.jpg`)),
    ]);
    expect(peak).toBe(2);
  });
});

describe('Processor view dedupe across ensureView and processPhoto', () => {
  const viewPuts = (st: ReturnType<typeof fakeStorage>) =>
    st.put.mock.calls.filter(([k]) => k === '_views/al/a.jpg').length;
  const originalGets = (st: ReturnType<typeof fakeStorage>) =>
    st.getBuffer.mock.calls.filter(([k]) => k === 'al/a.jpg').length;

  it('processPhoto then ensureView: one download, one view put', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(), '_thumbs/al/a.jpg.webp': Buffer.from('t') });
    const p = new Processor(st, cfg);
    const [, ok] = await Promise.all([p.processPhoto('al', 'a.jpg'), p.ensureView('al', 'a.jpg')]);
    expect(ok).toBe(true);
    expect(viewPuts(st)).toBe(1);
    expect(originalGets(st)).toBe(1);
    expect(st.archiveInPlace).toHaveBeenCalledTimes(1);
  });

  it('ensureView then processPhoto: one download, one view put', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(), '_thumbs/al/a.jpg.webp': Buffer.from('t') });
    const p = new Processor(st, cfg);
    const [ok] = await Promise.all([p.ensureView('al', 'a.jpg'), p.processPhoto('al', 'a.jpg')]);
    expect(ok).toBe(true);
    expect(viewPuts(st)).toBe(1);
    expect(originalGets(st)).toBe(1);
    expect(st.archiveInPlace).toHaveBeenCalledTimes(1);
  });

  it('one view put in both orders when the thumb is missing too', async () => {
    for (const order of ['photo-first', 'view-first']) {
      const st = fakeStorage({ 'al/a.jpg': await jpeg() });
      const p = new Processor(st, cfg);
      const calls =
        order === 'photo-first'
          ? [p.processPhoto('al', 'a.jpg'), p.ensureView('al', 'a.jpg')]
          : [p.ensureView('al', 'a.jpg'), p.processPhoto('al', 'a.jpg')];
      await Promise.all(calls);
      expect(viewPuts(st)).toBe(1);
      expect(st.put).toHaveBeenCalledWith('_thumbs/al/a.jpg.webp', expect.any(Buffer), 'image/webp');
    }
  });

  it('ensureView joining a failed processPhoto still reports an existing view', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const st = fakeStorage({ 'al/a.jpg': await jpeg() });
    st.archiveInPlace.mockRejectedValueOnce(new Error('denied'));
    const p = new Processor(st, cfg);
    const photo = p.processPhoto('al', 'a.jpg');
    const view = p.ensureView('al', 'a.jpg');
    await expect(photo).rejects.toThrow('denied');
    expect(await view).toBe(true);
    expect(viewPuts(st)).toBe(1);
  });
});

describe('Processor.forget', () => {
  it('drops cached view existence for one file', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(), '_views/al/a.jpg': Buffer.from('v') });
    const p = new Processor(st, cfg);
    expect(await p.ensureView('al', 'a.jpg')).toBe(true);
    st.m.delete('_views/al/a.jpg');
    expect(await p.ensureView('al', 'a.jpg')).toBe(true); // cached, no HEAD
    expect(st.exists).toHaveBeenCalledTimes(1);
    p.forget('al', 'a.jpg');
    expect(await p.ensureView('al', 'a.jpg')).toBe(true);
    expect(st.exists).toHaveBeenCalledTimes(2);
    expect(st.put).toHaveBeenCalledWith('_views/al/a.jpg', expect.any(Buffer), 'image/jpeg');
  });

  it('drops every cached view of an album, leaving other albums alone', async () => {
    const st = fakeStorage({
      'al/a.jpg': await jpeg(),
      'al/b.jpg': await jpeg(),
      'al2/a.jpg': await jpeg(),
      '_views/al/a.jpg': Buffer.from('v'),
      '_views/al/b.jpg': Buffer.from('v'),
      '_views/al2/a.jpg': Buffer.from('v'),
    });
    const p = new Processor(st, cfg);
    for (const [a, f] of [['al', 'a.jpg'], ['al', 'b.jpg'], ['al2', 'a.jpg']]) await p.ensureView(a, f);
    expect(st.exists).toHaveBeenCalledTimes(3);
    p.forget('al');
    for (const [a, f] of [['al', 'a.jpg'], ['al', 'b.jpg'], ['al2', 'a.jpg']]) await p.ensureView(a, f);
    expect(st.exists).toHaveBeenCalledTimes(5);
    expect(st.exists.mock.calls.slice(3).map(([k]) => k).sort()).toEqual(['_views/al/a.jpg', '_views/al/b.jpg']);
  });
});

describe('Processor.pending', () => {
  it('lists JPGs that are STANDARD or lack a view', async () => {
    const st = fakeStorage({
      'al/a.jpg': glacier(await jpeg()),
      '_views/al/a.jpg': Buffer.from('v'),
      'al/c.jpg': Buffer.from('c'),
      '_views/al/c.jpg': Buffer.from('v'),
      'al/d.jpg': glacier(Buffer.from('d')),
      'al/b.png': Buffer.from('b'),
    });
    const p = new Processor(st, cfg);
    expect(await p.pending('al')).toEqual(['c.jpg', 'd.jpg']);
    expect(st.listObjects).toHaveBeenCalledTimes(2);
  });

  it('ignores keys nested below the album', async () => {
    const st = fakeStorage({ 'al/sub/x.jpg': Buffer.from('x') });
    const p = new Processor(st, cfg);
    expect(await p.pending('al')).toEqual([]);
  });
});

describe('Processor.enqueue', () => {
  it('dedupes queued files and processes them in the background', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg() });
    const p = new Processor(st, cfg);
    expect(p.enqueue('al', ['a.jpg', 'a.jpg'])).toBe(1);
    expect(p.enqueue('al', ['a.jpg'])).toBe(0);
    await vi.waitFor(() => expect(st.archiveInPlace).toHaveBeenCalledWith('al/a.jpg'));
    expect(st.put).toHaveBeenCalledTimes(2);
  });

  it('logs errors and never rejects', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const st = fakeStorage({ 'al/a.jpg': await jpeg() });
    st.getBuffer.mockRejectedValue(new Error('network'));
    const p = new Processor(st, cfg);
    expect(p.enqueue('al', ['a.jpg'])).toBe(1);
    await vi.waitFor(() => expect(err).toHaveBeenCalled());
    expect(String(err.mock.calls[0])).toContain('al/a.jpg');
    // the failure is not cached: the file can be queued again
    expect(p.enqueue('al', ['a.jpg'])).toBe(1);
    await vi.waitFor(() => expect(err).toHaveBeenCalledTimes(2));
  });
});

describe('shared limiter', () => {
  it('a Thumbnailer and a Processor sharing one limiter never exceed 2 concurrent generations combined', async () => {
    const { default: pLimit } = await import('p-limit');
    const { Thumbnailer } = await import('../src/thumbs.js');
    const img = await jpeg(60, 40);
    const initial: Record<string, Buffer> = {};
    for (let i = 0; i < 6; i++) initial[`al/${i}.jpg`] = img;
    const st = fakeStorage(initial);
    let active = 0;
    let peak = 0;
    const base = st.getBuffer.getMockImplementation()!;
    st.getBuffer.mockImplementation(async (k: string) => {
      if (k.startsWith('_')) return base(k); // existence lookups for thumbs/views, outside the limiter
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20));
      active--;
      return base(k);
    });
    const limit = pLimit(2);
    const t = new Thumbnailer(st, cfg, limit);
    const p = new Processor(st, cfg, limit);
    await Promise.all([
      ...[0, 1, 2].map((i) => t.getOrCreate('al', `${i}.jpg`)),
      ...[3, 4, 5].map((i) => p.ensureView('al', `${i}.jpg`)),
    ]);
    expect(peak).toBe(2);
  });
});

describe('Processor onProcessed hook', () => {
  it('is called once after a successful processPhoto', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg() });
    const onProcessed = vi.fn();
    const p = new Processor(st, cfg, 2, onProcessed);
    await p.processPhoto('al', 'a.jpg');
    expect(onProcessed).toHaveBeenCalledTimes(1);
    expect(onProcessed).toHaveBeenCalledWith('al', 'a.jpg');
  });

  it('is called when renditions already exist (nothing to generate)', async () => {
    const st = fakeStorage({ 'al/b.png': await png(), '_thumbs/al/b.png.webp': await png() });
    const onProcessed = vi.fn();
    const p = new Processor(st, cfg, 2, onProcessed);
    await p.processPhoto('al', 'b.png');
    expect(onProcessed).toHaveBeenCalledWith('al', 'b.png');
  });

  it('is not called when the original is missing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const onProcessed = vi.fn();
    const p = new Processor(fakeStorage(), cfg, 2, onProcessed);
    await p.processPhoto('al', 'a.jpg');
    await p.processPhoto('al', 'b.png');
    expect(onProcessed).not.toHaveBeenCalled();
  });

  it('is not called when the original cannot be decoded', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const st = fakeStorage({ 'al/bad.jpg': Buffer.from('not an image') });
    const onProcessed = vi.fn();
    const p = new Processor(st, cfg, 2, onProcessed);
    await p.processPhoto('al', 'bad.jpg');
    expect(onProcessed).not.toHaveBeenCalled();
  });

  it('a throwing hook is logged and does not reject processPhoto', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const st = fakeStorage({ 'al/a.jpg': await jpeg() });
    const p = new Processor(st, cfg, 2, () => {
      throw new Error('boom');
    });
    await expect(p.processPhoto('al', 'a.jpg')).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });
});
