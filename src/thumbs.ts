import sharp from 'sharp';
import pLimit from 'p-limit';
import type { Config } from './config.js';
import type { Storage } from './storage.js';
import { originalKey, thumbKey } from './keys.js';

export function makeThumb(buf: Buffer): Promise<Buffer> {
  return sharp(buf).rotate().resize({ width: 480, withoutEnlargement: true }).webp({ quality: 75 }).toBuffer();
}

export class Thumbnailer {
  private readonly limit: ReturnType<typeof pLimit>;
  private readonly inflight = new Map<string, Promise<Buffer | null>>();
  private readonly warned = new Set<string>();

  constructor(
    private readonly storage: Pick<Storage, 'getBuffer' | 'put'>,
    private readonly cfg: Config,
    concurrency = 4,
  ) {
    this.limit = pLimit(concurrency);
  }

  getOrCreate(album: string, file: string): Promise<Buffer | null> {
    const key = thumbKey(this.cfg, album, file);
    let p = this.inflight.get(key);
    if (!p) {
      p = this.limit(() => this.generate(album, file, key)).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async generate(album: string, file: string, key: string): Promise<Buffer | null> {
    const existing = await this.storage.getBuffer(key);
    if (existing) return existing;

    const original = await this.storage.getBuffer(originalKey(this.cfg, album, file));
    if (!original) {
      this.warnOnce(key, `thumbnail: original missing for ${album}/${file}`);
      return null;
    }
    let thumb: Buffer;
    try {
      thumb = await makeThumb(original);
    } catch (err) {
      this.warnOnce(key, `thumbnail: cannot decode ${album}/${file}: ${(err as Error).message}`);
      return null;
    }
    await this.storage.put(key, thumb, 'image/webp');
    return thumb;
  }

  private warnOnce(key: string, msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(msg);
  }
}
