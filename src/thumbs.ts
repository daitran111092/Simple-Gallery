import pLimit from 'p-limit';
import type { Config } from './config.js';
import type { Storage } from './storage.js';
import { originalKey, thumbKey } from './keys.js';
import { makeThumb } from './renditions.js';

export { makeThumb };

export interface ThumbStatus {
  /** The thumbnail, or null when the original is missing or cannot be decoded. */
  buf: Buffer | null;
  /** True when this call generated the thumbnail (it did not already exist). */
  created: boolean;
  /** True when the thumbnail is persisted in storage (pre-existing or saved now). */
  stored: boolean;
}

const MISSING: ThumbStatus = { buf: null, created: false, stored: false };

export class Thumbnailer {
  private readonly limit: ReturnType<typeof pLimit>;
  private readonly inflight = new Map<string, Promise<ThumbStatus>>();
  private readonly warned = new Set<string>();

  constructor(
    private readonly storage: Pick<Storage, 'getBuffer' | 'put'>,
    private readonly cfg: Config,
    /** Max concurrent generations, or a limiter shared with other image work (keeps total decodes bounded). */
    concurrency: number | ReturnType<typeof pLimit> = 4,
  ) {
    this.limit = typeof concurrency === 'number' ? pLimit(concurrency) : concurrency;
  }

  async getOrCreate(album: string, file: string): Promise<Buffer | null> {
    return (await this.getOrCreateWithStatus(album, file)).buf;
  }

  /** Deduped per thumbnail key; only generation (download + sharp + put) is concurrency-limited. */
  getOrCreateWithStatus(album: string, file: string): Promise<ThumbStatus> {
    const key = thumbKey(this.cfg, album, file);
    let p = this.inflight.get(key);
    if (!p) {
      p = this.resolve(album, file, key).finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }

  private async resolve(album: string, file: string, key: string): Promise<ThumbStatus> {
    const existing = await this.storage.getBuffer(key);
    if (existing) return { buf: existing, created: false, stored: true };
    return this.limit(() => this.generate(album, file, key));
  }

  private async generate(album: string, file: string, key: string): Promise<ThumbStatus> {
    const original = await this.storage.getBuffer(originalKey(this.cfg, album, file));
    if (!original) {
      this.warnOnce(key, `thumbnail: original missing for ${album}/${file}`);
      return MISSING;
    }
    let thumb: Buffer;
    try {
      thumb = await makeThumb(original);
    } catch (err) {
      this.warnOnce(key, `thumbnail: cannot decode ${album}/${file}: ${(err as Error).message}`);
      return MISSING;
    }
    try {
      await this.storage.put(key, thumb, 'image/webp');
    } catch (err) {
      console.error(`thumbnail: cannot save ${key}:`, err);
      return { buf: thumb, created: true, stored: false };
    }
    return { buf: thumb, created: true, stored: true };
  }

  private warnOnce(key: string, msg: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    console.warn(msg);
  }
}
