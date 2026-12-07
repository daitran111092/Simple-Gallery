import type { Config } from '../config.js';
import { aiIndexKey } from '../keys.js';
import type { Storage } from '../storage.js';

export type AiEntry = { caption: string; tags: string[]; embedding: Float32Array; analyzedAt: string };
export type IndexStorage = Pick<Storage, 'readTextWithEtag' | 'readTextIfChanged' | 'putConditional'>;

type Failure = { reason: string; at: string };

/** Decoded index file. `deleted` holds tombstones so a stale writer cannot resurrect a removed photo. */
type Doc = {
  captionModel: string;
  entries: Map<string, AiEntry>;
  failed: Map<string, Failure>;
  deleted: Map<string, string>;
};

type Op =
  | { kind: 'upsert'; key: string; entry: AiEntry }
  | { kind: 'fail'; key: string; failure: Failure }
  | { kind: 'remove'; album: string; file?: string; at: string };

const VERSION = 1;
const EMBED_MODEL = 'voyage-4';
const MAX_WRITE_ATTEMPTS = 5;

const keyOf = (album: string, file: string): string => `${album}/${file}`;

function encodeEmbedding(v: Float32Array): string {
  const buf = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => buf.writeFloatLE(x, i * 4));
  return buf.toString('base64');
}

function decodeEmbedding(s: string): Float32Array {
  const buf = Buffer.from(s, 'base64');
  if (buf.length % 4 !== 0) throw new Error('AI index: embedding is not a whole number of float32 values');
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

const emptyDoc = (): Doc => ({ captionModel: '', entries: new Map(), failed: new Map(), deleted: new Map() });

function parseDoc(text: string): Doc {
  const raw = JSON.parse(text) as {
    version?: unknown;
    captionModel?: string;
    entries?: Record<string, { caption: string; tags: string[]; embedding: string; analyzedAt: string }>;
    failed?: Record<string, Failure>;
    deleted?: Record<string, string>;
  };
  if (raw?.version !== VERSION) throw new Error(`AI index: unsupported version ${JSON.stringify(raw?.version)}`);
  const entries = new Map<string, AiEntry>();
  for (const [k, e] of Object.entries(raw.entries ?? {})) {
    entries.set(k, { caption: e.caption, tags: e.tags, embedding: decodeEmbedding(e.embedding), analyzedAt: e.analyzedAt });
  }
  return {
    captionModel: raw.captionModel ?? '',
    entries,
    failed: new Map(Object.entries(raw.failed ?? {})),
    deleted: new Map(Object.entries(raw.deleted ?? {})),
  };
}

function serializeDoc(d: Doc): string {
  const entries: Record<string, unknown> = {};
  for (const [k, e] of d.entries) {
    entries[k] = { caption: e.caption, tags: e.tags, embedding: encodeEmbedding(e.embedding), analyzedAt: e.analyzedAt };
  }
  return JSON.stringify({
    version: VERSION,
    captionModel: d.captionModel,
    embedModel: EMBED_MODEL,
    entries,
    failed: Object.fromEntries(d.failed),
    deleted: Object.fromEntries(d.deleted),
  });
}

/** True when `key` was removed after `at`; such a write is stale and must be dropped. */
function removedAfter(d: Doc, key: string, at: string): boolean {
  const del = d.deleted.get(key);
  return del !== undefined && Date.parse(del) > Date.parse(at);
}

function applyOp(d: Doc, op: Op): void {
  switch (op.kind) {
    case 'upsert':
      if (removedAfter(d, op.key, op.entry.analyzedAt)) return;
      d.entries.set(op.key, op.entry);
      d.failed.delete(op.key);
      d.deleted.delete(op.key);
      return;
    case 'fail':
      if (removedAfter(d, op.key, op.failure.at)) return;
      d.failed.set(op.key, op.failure);
      return;
    case 'remove': {
      const prefix = `${op.album}/`;
      const keys =
        op.file !== undefined
          ? [keyOf(op.album, op.file)]
          : [...new Set([...d.entries.keys(), ...d.failed.keys()])].filter((k) => k.startsWith(prefix));
      for (const k of keys) {
        d.entries.delete(k);
        d.failed.delete(k);
        if (!removedAfter(d, k, op.at)) d.deleted.set(k, op.at);
      }
      return;
    }
  }
}

function applyAll(base: Doc, ops: readonly Op[], captionModel: string | undefined): Doc {
  const d: Doc = {
    captionModel: captionModel ?? base.captionModel,
    entries: new Map(base.entries),
    failed: new Map(base.failed),
    deleted: new Map(base.deleted),
  };
  for (const op of ops) applyOp(d, op);
  return d;
}

/**
 * The AI search index (`_ai/index.json`), shared by the server and laptop CLIs.
 * Mutations queue as ops; `flush()` writes them with a conditional PUT and, on conflict,
 * re-reads the remote file and re-applies the ops so concurrent writers never lose entries.
 */
export class AiIndex {
  private readonly key: string;
  private readonly now: () => Date;
  private readonly reloadMs: number;
  private readonly captionModel: string | undefined;
  /** Remote state as last read or written; undefined until first load. */
  private base: Doc | undefined;
  /** ETag of `base`: null when the file is missing, undefined when unknown (after our own write). */
  private etag: string | null | undefined;
  private checkedAt = 0;
  private pending: Op[] = [];
  private view: Doc | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: IndexStorage,
    cfg: Config,
    opts: { captionModel?: string; now?: () => Date; reloadMs?: number } = {},
  ) {
    this.key = aiIndexKey(cfg);
    this.now = opts.now ?? (() => new Date());
    this.reloadMs = opts.reloadMs ?? 60_000;
    this.captionModel = opts.captionModel;
  }

  /** Loads on first use; afterwards re-checks the ETag at most every reloadMs (default 60000). */
  async entries(): Promise<ReadonlyMap<string, AiEntry>> {
    return (await this.current()).entries;
  }

  /** Entry or failure recorded. */
  async has(album: string, file: string): Promise<boolean> {
    const d = await this.current();
    const k = keyOf(album, file);
    return d.entries.has(k) || d.failed.has(k);
  }

  upsert(album: string, file: string, e: Omit<AiEntry, 'analyzedAt'>): void {
    const entry: AiEntry = { caption: e.caption, tags: e.tags, embedding: e.embedding, analyzedAt: this.stamp() };
    this.push({ kind: 'upsert', key: keyOf(album, file), entry });
  }

  markFailed(album: string, file: string, reason: string): void {
    this.push({ kind: 'fail', key: keyOf(album, file), failure: { reason, at: this.stamp() } });
  }

  /** `file` omitted → every key of the album. */
  remove(album: string, file?: string): void {
    this.push({ kind: 'remove', album, file, at: this.stamp() });
  }

  /** Writes pending ops; no-op when none. */
  flush(): Promise<void> {
    return this.serial(() => this.write());
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  private push(op: Op): void {
    this.pending.push(op);
    this.view = undefined;
  }

  private async current(): Promise<Doc> {
    await this.serial(() => this.refreshIfDue());
    this.view ??= applyAll(this.base ?? emptyDoc(), this.pending, this.captionModel);
    return this.view;
  }

  /** Runs storage work one at a time so a refresh never interleaves with a write. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async refreshIfDue(): Promise<void> {
    const now = this.now().getTime();
    if (this.base && now - this.checkedAt < this.reloadMs) return;
    if (this.base && typeof this.etag === 'string') {
      const res = await this.storage.readTextIfChanged(this.key, this.etag);
      this.checkedAt = now;
      if (res !== 'unchanged') this.setBase(res);
      return;
    }
    await this.load();
  }

  private async load(): Promise<void> {
    const now = this.now().getTime();
    this.setBase(await this.storage.readTextWithEtag(this.key));
    this.checkedAt = now;
  }

  private setBase(res: { text: string; etag: string } | null): void {
    this.base = res ? parseDoc(res.text) : emptyDoc();
    this.etag = res ? res.etag : null;
    this.view = undefined;
  }

  private async write(): Promise<void> {
    if (this.pending.length === 0) return;
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      if (attempt > 1 || !this.base || this.etag === undefined) await this.load();
      // Ops pushed while the PUT is in flight stay queued for the next flush.
      const ops = this.pending.slice();
      const merged = applyAll(this.base!, ops, this.captionModel);
      const cond = this.etag === null ? { ifNoneMatch: '*' as const } : { ifMatch: this.etag! };
      const res = await this.storage.putConditional(this.key, serializeDoc(merged), 'application/json', cond);
      if (res === 'ok') {
        this.base = merged;
        this.etag = undefined;
        this.pending.splice(0, ops.length);
        this.view = undefined;
        return;
      }
    }
    throw new Error(`AI index write conflicted ${MAX_WRITE_ATTEMPTS} times in a row: ${this.key}`);
  }
}
