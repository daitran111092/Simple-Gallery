import pLimit from 'p-limit';
import type { Config } from './config.js';
import type { Storage } from './storage.js';
import { albumPrefix, isImageFile, isSafeName, originalKey, thumbKey, viewKey, viewsPrefix } from './keys.js';
import { isJpeg, makeThumb, makeView } from './renditions.js';

export type ProcessorStorage = Pick<Storage, 'getBuffer' | 'put' | 'exists' | 'listObjects' | 'archiveInPlace'>;

/**
 * Viewing copies (2560px JPEG), thumbnails and archiving of originals to GLACIER_IR.
 * All image work (download + sharp + put) shares one concurrency limit.
 */
export class Processor {
  private readonly limit: ReturnType<typeof pLimit>;
  /** ensureView in flight, keyed by view key. */
  private readonly viewsInflight = new Map<string, Promise<boolean>>();
  /** processPhoto in flight or queued, keyed by `album/file`. */
  private readonly photosInflight = new Map<string, Promise<void>>();
  /** View keys known to exist, so repeat ensureView calls skip the HEAD request. */
  private readonly knownViews = new Set<string>();

  constructor(
    private readonly storage: ProcessorStorage,
    private readonly cfg: Config,
    /** Max concurrent generations, or a limiter shared with other image work (keeps total decodes bounded). */
    concurrency: number | ReturnType<typeof pLimit> = 2,
    /** Fire-and-forget notice that a photo's renditions are in place (not called when the original is missing or undecodable). */
    private readonly onProcessed?: (album: string, file: string) => void,
  ) {
    this.limit = typeof concurrency === 'number' ? pLimit(concurrency) : concurrency;
  }

  /** JPG only. true = view exists or was just created; false = not a JPG, original missing or undecodable. Deduped per key. */
  ensureView(album: string, file: string): Promise<boolean> {
    if (!isJpeg(file)) return Promise.resolve(false);
    const key = viewKey(this.cfg, album, file);
    if (this.knownViews.has(key)) return Promise.resolve(true);
    let p = this.viewsInflight.get(key);
    if (!p) {
      const created: Promise<boolean> = this.resolveView(album, file, key).finally(() => this.dropView(key, created));
      this.viewsInflight.set(key, (p = created));
    }
    return p;
  }

  /** Removes a view in-flight entry only if it is still the given promise (processPhoto may have replaced it). */
  private dropView(key: string, p: Promise<boolean>): void {
    if (this.viewsInflight.get(key) === p) this.viewsInflight.delete(key);
  }

  /** Forget cached view existence for one file, or every file of the album when `file` is omitted (call after deletes). */
  forget(album: string, file?: string): void {
    if (file !== undefined) {
      this.knownViews.delete(viewKey(this.cfg, album, file));
      return;
    }
    const prefix = viewsPrefix(this.cfg, album);
    for (const key of this.knownViews) if (key.startsWith(prefix)) this.knownViews.delete(key);
  }

  private async resolveView(album: string, file: string, key: string): Promise<boolean> {
    if (await this.storage.exists(key)) {
      this.knownViews.add(key);
      return true;
    }
    return this.limit(async () => {
      const original = await this.storage.getBuffer(originalKey(this.cfg, album, file));
      if (!original) {
        console.warn(`view: original missing for ${album}/${file}`);
        return false;
      }
      let view: Buffer;
      try {
        view = await makeView(original);
      } catch (err) {
        console.warn(`view: cannot decode ${album}/${file}: ${(err as Error).message}`);
        return false;
      }
      await this.storage.put(key, view, 'image/jpeg');
      this.knownViews.add(key);
      return true;
    });
  }

  /** Thumb (if missing) + view (JPG, if missing) from one download of the original, then archiveInPlace if JPG and STANDARD. */
  processPhoto(album: string, file: string): Promise<void> {
    const id = `${album}/${file}`;
    const existing = this.photosInflight.get(id);
    if (existing) return existing;

    const vKey = isJpeg(file) ? viewKey(this.cfg, album, file) : undefined;
    // Wait (outside the limiter, so no nested-limit deadlock) for a view generation already in flight;
    // process() then finds the view in knownViews and does not generate it again.
    const prior = vKey ? this.viewsInflight.get(vKey) : undefined;
    const p = (async () => {
      if (prior) await prior.catch(() => {});
      const done = await this.limit(() => this.process(album, file));
      if (done) this.notifyProcessed(album, file);
    })().finally(() => this.photosInflight.delete(id));
    this.photosInflight.set(id, p);

    if (vKey) {
      // Later ensureView calls join this run instead of generating the view themselves.
      const view: Promise<boolean> = p
        .then(
          () => this.knownViews.has(vKey),
          (err) => {
            if (this.knownViews.has(vKey)) return true;
            throw err;
          },
        )
        .finally(() => this.dropView(vKey, view));
      view.catch(() => {}); // failures are reported through p; avoid an unhandled rejection when nobody joins
      this.viewsInflight.set(vKey, view);
    }
    return p;
  }

  /** The hook must never make processPhoto reject. */
  private notifyProcessed(album: string, file: string): void {
    try {
      this.onProcessed?.(album, file);
    } catch (err) {
      console.error(`process: onProcessed hook failed for ${album}/${file}:`, err);
    }
  }

  /** false = skipped because the original is missing or cannot be decoded. */
  private async process(album: string, file: string): Promise<boolean> {
    const oKey = originalKey(this.cfg, album, file);
    const tKey = thumbKey(this.cfg, album, file);
    const vKey = viewKey(this.cfg, album, file);
    const jpg = isJpeg(file);

    const needThumb = !(await this.storage.exists(tKey));
    let needView = false;
    let storageClass: string | undefined;
    if (jpg) {
      needView = !this.knownViews.has(vKey) && !(await this.storage.exists(vKey));
      if (!needView) this.knownViews.add(vKey);
      // Prefix = exact key; a longer key sharing the prefix (e.g. a.jpg.bak) is ignored.
      const info = (await this.storage.listObjects(oKey)).find((o) => o.key === oKey);
      if (!info) {
        console.warn(`process: original missing for ${album}/${file}`);
        return false;
      }
      storageClass = info.storageClass;
    }

    if (needThumb || needView) {
      const original = await this.storage.getBuffer(oKey);
      if (!original) {
        console.warn(`process: original missing for ${album}/${file}`);
        return false;
      }
      let thumb: Buffer | undefined;
      let view: Buffer | undefined;
      try {
        if (needThumb) thumb = await makeThumb(original);
        if (needView) view = await makeView(original);
      } catch (err) {
        // Leave an undecodable original in STANDARD so it is not archived without renditions.
        console.warn(`process: cannot decode ${album}/${file}: ${(err as Error).message}`);
        return false;
      }
      if (thumb) await this.storage.put(tKey, thumb, 'image/webp');
      if (view) {
        await this.storage.put(vKey, view, 'image/jpeg');
        this.knownViews.add(vKey);
      }
    }

    // S3 rejects archiving an object that is already GLACIER_IR, so only STANDARD is archived.
    if (jpg && storageClass === 'STANDARD') await this.storage.archiveInPlace(oKey);
    return true;
  }

  /** Fire-and-forget: queue files (deduped against queued/in-flight), log errors, never throw. Returns number newly queued. */
  enqueue(album: string, files: string[]): number {
    let queued = 0;
    for (const file of files) {
      if (!isSafeName(album) || !isSafeName(file) || !isImageFile(file)) continue;
      if (this.photosInflight.has(`${album}/${file}`)) continue;
      queued++;
      this.processPhoto(album, file).catch((err) => console.error(`process: failed for ${album}/${file}:`, err));
    }
    return queued;
  }

  /** JPG files in the album that are STANDARD or lack a view. Two listObjects calls (album prefix + views prefix). */
  async pending(album: string): Promise<string[]> {
    const prefix = albumPrefix(this.cfg, album);
    const vPrefix = viewsPrefix(this.cfg, album);
    const [originals, views] = await Promise.all([
      this.storage.listObjects(prefix),
      this.storage.listObjects(vPrefix),
    ]);
    const viewNames = new Set(views.map((o) => o.key.slice(vPrefix.length)));
    const out: string[] = [];
    for (const o of originals) {
      const name = o.key.slice(prefix.length);
      if (!isSafeName(name) || !isJpeg(name)) continue;
      if (o.storageClass === 'STANDARD' || !viewNames.has(name)) out.push(name);
    }
    return out.sort();
  }
}
