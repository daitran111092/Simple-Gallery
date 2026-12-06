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

export function isJpeg(name: string): boolean {
  return /\.jpe?g$/i.test(name);
}
