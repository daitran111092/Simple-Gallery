import { describe, it, expect, vi } from 'vitest';
import sharp from 'sharp';
import { makeThumb, Thumbnailer } from '../src/thumbs.js';
import type { Config } from '../src/config.js';

const cfg = { rootPrefix: '' } as Config;

const jpeg = (width: number, height: number, orientation?: number) => {
  let s = sharp({ create: { width, height, channels: 3, background: 'red' } }).jpeg();
  if (orientation) s = s.withMetadata({ orientation });
  return s.toBuffer();
};

function fakeStorage(initial: Record<string, Buffer> = {}) {
  const m = new Map(Object.entries(initial));
  const put = vi.fn(async (k: string, b: Buffer) => {
    m.set(k, b);
  });
  const getBuffer = vi.fn(async (k: string) => m.get(k) ?? null);
  return { m, put, getBuffer };
}

describe('makeThumb', () => {
  it('outputs webp at width 480', async () => {
    const meta = await sharp(await makeThumb(await jpeg(2000, 1000))).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(480);
  });
  it('does not enlarge small images', async () => {
    const meta = await sharp(await makeThumb(await jpeg(300, 200))).metadata();
    expect(meta.width).toBe(300);
  });
  it('applies EXIF orientation', async () => {
    const meta = await sharp(await makeThumb(await jpeg(2000, 1000, 6))).metadata();
    expect(meta.width!).toBeLessThan(meta.height!);
  });
});

describe('Thumbnailer', () => {
  it('generates once then reuses stored thumb', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(2000, 1000) });
    const t = new Thumbnailer(st, cfg);
    const first = await t.getOrCreate('al', 'a.jpg');
    expect(first).not.toBeNull();
    expect(st.put).toHaveBeenCalledWith('_thumbs/al/a.jpg.webp', expect.any(Buffer), 'image/webp');
    const second = await t.getOrCreate('al', 'a.jpg');
    expect(second).toEqual(first);
    expect(st.put).toHaveBeenCalledTimes(1);
  });
  it('dedupes concurrent calls', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(2000, 1000) });
    const t = new Thumbnailer(st, cfg);
    await Promise.all([t.getOrCreate('al', 'a.jpg'), t.getOrCreate('al', 'a.jpg')]);
    expect(st.put).toHaveBeenCalledTimes(1);
  });
  it('returns null for undecodable original and keeps working', async () => {
    const st = fakeStorage({ 'al/bad.jpg': Buffer.from('not an image'), 'al/ok.jpg': await jpeg(600, 400) });
    const t = new Thumbnailer(st, cfg);
    expect(await t.getOrCreate('al', 'bad.jpg')).toBeNull();
    expect(await t.getOrCreate('al', 'ok.jpg')).not.toBeNull();
  });
  it('returns null for missing original', async () => {
    const t = new Thumbnailer(fakeStorage(), cfg);
    expect(await t.getOrCreate('al', 'nope.jpg')).toBeNull();
  });
  it('rejects on storage errors and does not cache the failure', async () => {
    const st = fakeStorage({ 'al/a.jpg': await jpeg(600, 400) });
    st.getBuffer.mockRejectedValueOnce(new Error('network'));
    const t = new Thumbnailer(st, cfg);
    await expect(t.getOrCreate('al', 'a.jpg')).rejects.toThrow('network');
    expect(await t.getOrCreate('al', 'a.jpg')).not.toBeNull();
  });
});
