import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { makeView, makeAiInput, makeFaceInput, isJpeg } from '../src/renditions.js';

const jpeg = (width: number, height: number, orientation?: number) => {
  let s = sharp({ create: { width, height, channels: 3, background: 'red' } }).jpeg();
  if (orientation) s = s.withMetadata({ orientation });
  return s.toBuffer();
};

describe('makeView', () => {
  it('downsizes landscape to 2560 wide JPEG', async () => {
    const meta = await sharp(await makeView(await jpeg(6000, 4000))).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(2560);
    expect(Math.abs(meta.height! - 1707)).toBeLessThanOrEqual(1);
  });
  it('downsizes portrait to 2560 tall', async () => {
    const meta = await sharp(await makeView(await jpeg(4000, 6000))).metadata();
    expect(meta.height).toBe(2560);
  });
  it('does not enlarge small images', async () => {
    const meta = await sharp(await makeView(await jpeg(1200, 800))).metadata();
    expect(meta.width).toBe(1200);
  });
  it('applies EXIF rotation and strips metadata', async () => {
    const meta = await sharp(await makeView(await jpeg(3000, 2000, 6))).metadata();
    expect(meta.width!).toBeLessThan(meta.height!);
    expect(meta.orientation).toBeUndefined();
    expect(meta.exif).toBeUndefined();
  });
});

describe('isJpeg', () => {
  it('matches jpeg extensions only', () => {
    for (const n of ['a.jpg', 'A.JPG', 'b.jpeg']) expect(isJpeg(n)).toBe(true);
    for (const n of ['c.png', 'd.gif', 'e.jpg.png']) expect(isJpeg(n)).toBe(false);
  });
});

describe('makeAiInput', () => {
  it('downsizes to 1024 long side JPEG', async () => {
    const meta = await sharp(await makeAiInput(await jpeg(4000, 3000))).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(1024);
    expect(meta.height).toBe(768);
  });
  it('does not enlarge', async () => {
    expect((await sharp(await makeAiInput(await jpeg(600, 400))).metadata()).width).toBe(600);
  });
  it('applies EXIF orientation', async () => {
    const meta = await sharp(await makeAiInput(await jpeg(400, 300, 6))).metadata();
    expect(meta.width!).toBeLessThan(meta.height!);
  });
});

describe('makeFaceInput', () => {
  it('downsizes to 1920 long side JPEG', async () => {
    const meta = await sharp(await makeFaceInput(await jpeg(4000, 3000))).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(1920);
    expect(meta.height).toBe(1440);
  });
  it('does not enlarge', async () => {
    expect((await sharp(await makeFaceInput(await jpeg(600, 400))).metadata()).width).toBe(600);
  });
  it('applies EXIF orientation', async () => {
    const meta = await sharp(await makeFaceInput(await jpeg(400, 300, 6))).metadata();
    expect(meta.width!).toBeLessThan(meta.height!);
  });
});
