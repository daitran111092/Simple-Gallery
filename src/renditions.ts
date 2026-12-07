import sharp from 'sharp';

export function makeThumb(buf: Buffer): Promise<Buffer> {
  return sharp(buf).rotate().resize({ width: 480, withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
}

/** Viewing copy: long side max 2560px, never enlarged, EXIF-rotated, metadata stripped (sharp default), sRGB JPEG. */
export function makeView(buf: Buffer): Promise<Buffer> {
  return sharp(buf)
    .rotate()
    .resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true })
    .toColorspace('srgb')
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
}

/** Input for AI captioning: long side max 1024px, never enlarged, EXIF-rotated JPEG. */
export function makeAiInput(buf: Buffer): Promise<Buffer> {
  return sharp(buf)
    .rotate()
    .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80 })
    .toBuffer();
}

/** Input for face recognition: long side max 1920px (small faces need more pixels), never enlarged, EXIF-rotated JPEG. */
export function makeFaceInput(buf: Buffer): Promise<Buffer> {
  return sharp(buf)
    .rotate()
    .resize({ width: 1920, height: 1920, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer();
}

export function isJpeg(name: string): boolean {
  return /\.jpe?g$/i.test(name);
}
