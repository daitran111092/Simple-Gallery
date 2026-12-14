import pLimit from 'p-limit';
import type { Config } from '../config.js';
import { isImageFile, isSafeName, originalKey, viewKey } from '../keys.js';
import type { Processor } from '../processor.js';
import { isJpeg, makeAiInput, makeFaceInput } from '../renditions.js';
import type { Storage } from '../storage.js';
import type { FaceStore } from '../faces/face-store.js';
import type { FaceRecognizer } from '../faces/recognizer.js';
import { CaptionError, type Captioner } from './captioner.js';
import type { Embedder } from './embedder.js';
import type { AiIndex } from './index-store.js';
import type { Moderator } from './moderator.js';

export type AnalyzerFaces = { recognizer: Pick<FaceRecognizer, 'recognize'>; store: FaceStore };

export type AnalyzerDeps = {
  captioner: Pick<Captioner, 'caption'>;
  embedder: Pick<Embedder, 'embed'>;
  index: AiIndex;
  storage: Pick<Storage, 'getBuffer'>;
  processor: Pick<Processor, 'ensureView'>;
  cfg: Config;
  concurrency?: number;
  /** Face step; absent when face recognition is off (or not attached yet, see setFaces). */
  faces?: AnalyzerFaces;
  /** Sensitivity step; absent when moderation is off. */
  moderator?: Pick<Moderator, 'moderate'>;
};

/**
 * Which steps count as missing: by default those with neither a result nor a failure recorded;
 * `retryFailed` adds failed ones; `force` re-runs the caption and moderation steps even when done (never a done face step).
 */
export type MissingOptions = { retryFailed?: boolean; force?: boolean };

type Steps = { caption: boolean; faces: boolean; moderation: boolean };

const anyStep = (s: Steps): boolean => s.caption || s.faces || s.moderation;

/** Rekognition errors that retrying the same image cannot fix; the face or moderation step is then recorded as failed. */
const PERMANENT_REK_ERRORS = new Set(['InvalidImageFormatException', 'ImageTooLargeException', 'InvalidParameterException']);

const pending = (status: string | undefined, retryFailed: boolean | undefined): boolean =>
  status === undefined || (status === 'failed' && !!retryFailed);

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

/**
 * Captions and embeds photos into the AI index, with `faces` recognizes their faces and with
 * `moderator` scores how suggestive they are; each step runs only when missing. On the server it runs as a background queue.
 */
export class Analyzer {
  private readonly limit: ReturnType<typeof pLimit>;
  /** `album/file` queued or in flight. */
  private readonly queued = new Set<string>();
  private faces: AnalyzerFaces | undefined;

  constructor(private readonly deps: AnalyzerDeps) {
    this.limit = pLimit(deps.concurrency ?? 2);
    this.faces = deps.faces;
  }

  /**
   * Turns the face step on after construction (the server sets faces up in the background).
   * Photos analyzed before have their face step pending and are picked up by a later run.
   */
  setFaces(faces: AnalyzerFaces): void {
    this.faces = faces;
  }

  /**
   * Runs the missing steps (see MissingOptions) on a local or fetched image. 'ok' when every step that ran
   * succeeded (also when none ran), 'failed' when a step recorded a failure; other errors are rethrown
   * after nothing was recorded for the step that threw.
   */
  async analyzeBuffer(album: string, file: string, image: Buffer, opts: MissingOptions = {}): Promise<'ok' | 'failed'> {
    return this.runSteps(album, file, image, await this.steps(album, file, opts));
  }

  /** Server source: JPG → ensureView then the view; other formats → the original. Never reads a JPG original. */
  async analyzeStored(album: string, file: string, opts: MissingOptions = {}): Promise<'ok' | 'failed' | 'skipped'> {
    const { storage, processor, cfg } = this.deps;
    const steps = await this.steps(album, file, opts);
    if (!anyStep(steps)) return 'skipped';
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
    return this.runSteps(album, file, image, steps);
  }

  /** Image files of the album (given list) with at least one missing step (see MissingOptions). */
  async missing(album: string, files: string[], opts: MissingOptions = {}): Promise<string[]> {
    const out: string[] = [];
    const faceStore = { broken: false };
    for (const file of files) {
      if (!isImageFile(file)) continue;
      const steps = await this.steps(album, file, opts, faceStore);
      if (anyStep(steps)) out.push(file);
    }
    return out;
  }

  /** True when no step is missing (a recorded failure counts as done). */
  async isComplete(album: string, file: string): Promise<boolean> {
    return !anyStep(await this.steps(album, file, {}));
  }

  /** Fire-and-forget, deduped; flushes the index and face store when the queue drains; never throws. Returns number queued. */
  enqueue(album: string, files: string[]): number {
    let n = 0;
    for (const file of files) {
      if (!isSafeName(album) || !isSafeName(file) || !isImageFile(file)) continue;
      const id = `${album}/${file}`;
      if (this.queued.has(id)) continue;
      this.queued.add(id);
      n++;
      void this.limit(() => this.analyzeStored(album, file))
        .catch((err) => console.error(`analyze: failed for ${id}:`, err))
        .finally(() => {
          this.queued.delete(id);
          if (this.queued.size === 0) this.flushQuietly();
        });
    }
    return n;
  }

  /**
   * An unreadable face store must not stop captions: the face step then counts as not runnable.
   * `faceStore.broken` is shared across one call's photos so the failure is logged once per call, not per photo.
   */
  private async steps(
    album: string,
    file: string,
    opts: MissingOptions,
    faceStore: { broken: boolean } = { broken: false },
  ): Promise<Steps> {
    const { index, moderator } = this.deps;
    const caption = !!opts.force || pending(await index.status(album, file), opts.retryFailed);
    const moderation = !!moderator && (!!opts.force || pending(await index.moderationStatus(album, file), opts.retryFailed));
    const faces = this.faces;
    if (!faces || faceStore.broken) return { caption, faces: false, moderation };
    try {
      return { caption, faces: pending(await faces.store.status(album, file), opts.retryFailed), moderation };
    } catch (err) {
      faceStore.broken = true;
      console.error(`analyze: face store unavailable, face step skipped (${album}/${file}):`, err);
      return { caption, faces: false, moderation };
    }
  }

  private async runSteps(album: string, file: string, image: Buffer, steps: Steps): Promise<'ok' | 'failed'> {
    let failed = false;
    if (steps.caption && (await this.captionStep(album, file, image)) === 'failed') failed = true;
    if (steps.faces && (await this.faceStep(album, file, image)) === 'failed') failed = true;
    if (steps.moderation && (await this.moderationStep(album, file, image)) === 'failed') failed = true;
    return failed ? 'failed' : 'ok';
  }

  /** Caption + embed; upserts on success, markFailed on CaptionError or decode error; rethrows other errors. */
  private async captionStep(album: string, file: string, image: Buffer): Promise<'ok' | 'failed'> {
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

  /**
   * Recognize faces (the recognizer records the photo itself); markFailed on a decode error or a
   * permanent Rekognition error; rethrows other errors (throttling etc.) with nothing recorded.
   */
  private async faceStep(album: string, file: string, image: Buffer): Promise<'ok' | 'failed'> {
    // Only called when steps() saw faces set, and they are never unset.
    const { recognizer, store } = this.faces!;
    let input: Buffer;
    try {
      input = await makeFaceInput(image);
    } catch (err) {
      return this.failFaces(store, album, file, `cannot decode: ${(err as Error).message}`);
    }
    try {
      await recognizer.recognize(album, file, input);
    } catch (err) {
      const name = (err as { name?: unknown })?.name;
      if (typeof name === 'string' && PERMANENT_REK_ERRORS.has(name)) {
        return this.failFaces(store, album, file, `${name}: ${(err as Error).message}`);
      }
      throw err;
    }
    return 'ok';
  }

  /**
   * Scores how suggestive the photo is (same 1920px input as the face step); records a failure on a decode
   * error or a permanent Rekognition error; rethrows other errors (throttling etc.) with nothing recorded.
   */
  private async moderationStep(album: string, file: string, image: Buffer): Promise<'ok' | 'failed'> {
    const { index, moderator } = this.deps;
    let input: Buffer;
    try {
      input = await makeFaceInput(image);
    } catch (err) {
      return this.failModeration(album, file, `cannot decode: ${(err as Error).message}`);
    }
    try {
      index.setModeration(album, file, await moderator!.moderate(input));
    } catch (err) {
      const name = (err as { name?: unknown })?.name;
      if (typeof name === 'string' && PERMANENT_REK_ERRORS.has(name)) {
        return this.failModeration(album, file, `${name}: ${(err as Error).message}`);
      }
      throw err;
    }
    return 'ok';
  }

  private failModeration(album: string, file: string, reason: string): 'failed' {
    console.warn(`analyze: ${album}/${file} moderation failed: ${reason}`);
    this.deps.index.markModerationFailed(album, file, reason);
    return 'failed';
  }

  private fail(album: string, file: string, reason: string): 'failed' {
    console.warn(`analyze: ${album}/${file} failed: ${reason}`);
    this.deps.index.markFailed(album, file, reason);
    return 'failed';
  }

  private failFaces(store: FaceStore, album: string, file: string, reason: string): 'failed' {
    console.warn(`analyze: ${album}/${file} faces failed: ${reason}`);
    store.markFailed(album, file, reason);
    return 'failed';
  }

  private flushQuietly(): void {
    this.deps.index.flush().catch((err) => console.error('analyze: AI index flush failed:', err));
    this.faces?.store.flush().catch((err) => console.error('analyze: face store flush failed:', err));
  }
}
