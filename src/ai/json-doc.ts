import type { Storage } from '../storage.js';

export type DocStorage = Pick<Storage, 'readTextWithEtag' | 'readTextIfChanged' | 'putConditionalEtag'>;

/** How a document type is decoded, encoded and mutated by ops. */
export interface DocCodec<D, Op> {
  empty(): D;
  /** May throw on invalid input. */
  parse(text: string): D;
  serialize(doc: D): string;
  /** Mutates `doc` (always a clone); returns whether anything changed. */
  apply(doc: D, op: Op): boolean;
  clone(doc: D): D;
}

const MAX_WRITE_ATTEMPTS = 5;

/**
 * A JSON file in S3 shared by several concurrent writers (server and laptop CLIs).
 * Mutations queue as ops; `flush()` writes them with a conditional PUT and, on conflict,
 * re-reads the remote file and re-applies the ops so no writer's ops are lost.
 */
export class ConditionalJsonDoc<D, Op> {
  private readonly nowFn: () => Date;
  private readonly reloadMs: number;
  private readonly label: string;
  /** Remote state as last read or written; undefined until first load. */
  private base: D | undefined;
  /** ETag of `base`: null when the file is missing, undefined when unknown (S3 returned none on our write). */
  private etag: string | null | undefined;
  private checkedAt = 0;
  private pending: Op[] = [];
  private view: D | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: DocStorage,
    private readonly key: string,
    private readonly codec: DocCodec<D, Op>,
    opts: { now?: () => Date; reloadMs?: number; label?: string } = {},
  ) {
    this.nowFn = opts.now ?? (() => new Date());
    this.reloadMs = opts.reloadMs ?? 60_000;
    this.label = opts.label ?? 'Document';
  }

  now(): Date {
    return this.nowFn();
  }

  /**
   * Base plus pending ops. Loads on first use (throwing on failure); afterwards re-checks
   * the ETag at most every reloadMs (default 60000), keeping the cached copy if that fails.
   */
  async current(): Promise<D> {
    await this.serial(() => this.refreshIfDue());
    this.view ??= this.applyAll(this.base ?? this.codec.empty(), this.pending).doc;
    return this.view;
  }

  push(op: Op): void {
    this.pending.push(op);
    this.view = undefined;
  }

  /** Writes pending ops; no-op when none. */
  flush(): Promise<void> {
    return this.serial(() => this.write());
  }

  private applyAll(base: D, ops: readonly Op[]): { doc: D; changed: boolean } {
    const doc = this.codec.clone(base);
    let changed = false;
    for (const op of ops) changed = this.codec.apply(doc, op) || changed;
    return { doc, changed };
  }

  /** Runs storage work one at a time so a refresh never interleaves with a write. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async refreshIfDue(): Promise<void> {
    const now = this.now().getTime();
    if (!this.base) return this.load();
    if (now - this.checkedAt < this.reloadMs) return;
    try {
      if (typeof this.etag === 'string') {
        const res = await this.storage.readTextIfChanged(this.key, this.etag);
        if (res !== 'unchanged') this.setBase(res);
      } else {
        this.setBase(await this.storage.readTextWithEtag(this.key));
      }
    } catch (err) {
      // Keep serving the cached copy; retry after reloadMs rather than on every call.
      console.warn(`${this.label}: refresh of ${this.key} failed, keeping cached copy:`, err);
    }
    this.checkedAt = now;
  }

  /** Cheap check that the cached base still matches S3; reloads it (and returns false) when not. */
  private async isCurrent(): Promise<boolean> {
    const res =
      typeof this.etag === 'string'
        ? await this.storage.readTextIfChanged(this.key, this.etag)
        : await this.storage.readTextWithEtag(this.key);
    if (res === 'unchanged' || (res === null && this.etag === null)) return true;
    this.setBase(res);
    this.checkedAt = this.now().getTime();
    return false;
  }

  private async load(): Promise<void> {
    const now = this.now().getTime();
    this.setBase(await this.storage.readTextWithEtag(this.key));
    this.checkedAt = now;
  }

  private setBase(res: { text: string; etag: string } | null): void {
    this.base = res ? this.codec.parse(res.text) : this.codec.empty();
    this.etag = res ? res.etag : null;
    this.view = undefined;
  }

  private async write(): Promise<void> {
    if (this.pending.length === 0) return;
    let fresh = false; // base was read from S3 during this flush
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      if (!fresh && (attempt > 1 || !this.base || this.etag === undefined)) {
        await this.load();
        fresh = true;
      }
      // Ops pushed while the PUT is in flight stay queued for the next flush.
      const ops = this.pending.slice();
      const { doc: merged, changed } = this.applyAll(this.base!, ops);
      if (!changed) {
        // A no-op against a cached copy may not be one against the remote.
        if (!fresh && !(await this.isCurrent())) {
          fresh = true;
          continue;
        }
        this.pending.splice(0, ops.length);
        this.view = undefined;
        return;
      }
      const cond = this.etag === null ? { ifNoneMatch: '*' as const } : { ifMatch: this.etag! };
      const res = await this.storage.putConditionalEtag(this.key, this.codec.serialize(merged), 'application/json', cond);
      if (res !== 'conflict') {
        // Our merged doc is now the remote state; keep its ETag so the next flush/reload needs no download.
        this.base = merged;
        this.etag = res.etag || undefined;
        this.pending.splice(0, ops.length);
        this.view = undefined;
        return;
      }
      fresh = false;
    }
    throw new Error(`${this.label} write conflicted ${MAX_WRITE_ATTEMPTS} times in a row: ${this.key}`);
  }
}
