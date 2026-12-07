import pLimit from 'p-limit';
import type { Config } from '../config.js';
import { isImageFile, isSafeName, originalKey, viewKey } from '../keys.js';
import type { Processor } from '../processor.js';
import { isJpeg, makeAiInput } from '../renditions.js';
import type { Storage } from '../storage.js';
import { CaptionError, type Captioner } from './captioner.js';
import type { Embedder } from './embedder.js';
import type { AiIndex } from './index-store.js';

export type AnalyzerDeps = {
  captioner: Pick<Captioner, 'caption'>;
  embedder: Pick<Embedder, 'embed'>;
  index: AiIndex;
  storage: Pick<Storage, 'getBuffer'>;
  processor: Pick<Processor, 'ensureView'>;
  cfg: Config;
  concurrency?: number;
};

export type MissingOptions = { retryFailed?: boolean; force?: boolean };

/** Arguments of scripts/ai-index.ts: `[album] [--retry-failed] [--force]`, flags in any position. */
export function parseAiIndexArgs(argv: readonly string[]): { album: string | undefined; retryFailed: boolean; force: boolean } {
  let album: string | undefined;
  let retryFailed = false;
  let force = false;
  for (const arg of argv) {
    if (arg === '--retry-failed') retryFailed = true;
    else if (arg === '--force') force = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else if (album !== undefined) throw new Error('at most one album may be given');
    else album = arg;
  }
  return { album, retryFailed, force };
}

/** Captions and embeds photos into the AI index; on the server it runs as a background queue. */
export class Analyzer {
  private readonly limit: ReturnType<typeof pLimit>;
  /** `album/file` queued or in flight. */
  private readonly queued = new Set<string>();

  constructor(private readonly deps: AnalyzerDeps) {
    this.limit = pLimit(deps.concurrency ?? 2);
  }

  /** Caption + embed a local or fetched image; upserts on success, markFailed on CaptionError or decode error; rethrows other errors. */
  async analyzeBuffer(album: string, file: string, image: Buffer): Promise<'ok' | 'failed'> {
    const { captioner, embedder, index } = this.deps;
    let input: Buffer;
    try {
      input = await makeAiInput(image);
    } catch (err) {
      return this.fail(album, file, `cannot decode: ${(err as Error).message}`);
    }
    let caption: string;
    let tags: string[];
    try {
      ({ caption, tags } = await captioner.caption(input, album));
    } catch (err) {
      if (err instanceof CaptionError) return this.fail(album, file, `caption: ${err.message}`);
      throw err;
    }
    const [embedding] = await embedder.embed([`${caption}\n${tags.join(', ')}`], 'document');
    if (!embedding) throw new Error(`embedder returned no vector for ${album}/${file}`);
    index.upsert(album, file, { caption, tags, embedding });
    return 'ok';
  }

  /** Server source: JPG → ensureView then the view; other formats → the original. Never reads a JPG original. */
  async analyzeStored(album: string, file: string): Promise<'ok' | 'failed' | 'skipped'> {
    const { storage, processor, cfg } = this.deps;
    let key: string;
    if (isJpeg(file)) {
      if (!(await processor.ensureView(album, file))) return 'skipped';
      key = viewKey(cfg, album, file);
    } else {
      key = originalKey(cfg, album, file);
    }
    const image = await storage.getBuffer(key);
    if (!image) {
      console.warn(`analyze: ${key} missing, skipped`);
      return 'skipped';
    }
    return this.analyzeBuffer(album, file, image);
  }

  /**
   * Image files of the album (given list) to analyze: by default those the index has neither an entry
   * nor a failure for; `retryFailed` adds those with only a failure; `force` returns every image file.
   */
  async missing(album: string, files: string[], opts: MissingOptions = {}): Promise<string[]> {
    const out: string[] = [];
    for (const file of files) {
      if (!isImageFile(file)) continue;
      if (opts.force) {
        out.push(file);
        continue;
      }
      const status = await this.deps.index.status(album, file);
      if (status === undefined || (status === 'failed' && opts.retryFailed)) out.push(file);
    }
    return out;
  }

  /** Fire-and-forget, deduped; flushes the index when the queue drains; never throws. Returns number queued. */
  enqueue(album: string, files: string[]): number {
    let n = 0;
    for (const file of files) {
      if (!isSafeName(album) || !isSafeName(file) || !isImageFile(file)) continue;
      const id = `${album}/${file}`;
      if (this.queued.has(id)) continue;
      this.queued.add(id);
      n++;
      void this.limit(async () => {
        if (await this.deps.index.has(album, file)) return;
        await this.analyzeStored(album, file);
      })
        .catch((err) => console.error(`analyze: failed for ${id}:`, err))
        .finally(() => {
          this.queued.delete(id);
          if (this.queued.size === 0) this.flushQuietly();
        });
    }
    return n;
  }

  private fail(album: string, file: string, reason: string): 'failed' {
    console.warn(`analyze: ${album}/${file} failed: ${reason}`);
    this.deps.index.markFailed(album, file, reason);
    return 'failed';
  }

  private flushQuietly(): void {
    this.deps.index.flush().catch((err) => console.error('analyze: AI index flush failed:', err));
  }
}
