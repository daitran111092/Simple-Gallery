import type { Config } from '../config.js';
import { aiIndexKey } from '../keys.js';
import { ConditionalJsonDoc, type DocCodec, type DocStorage } from './json-doc.js';

export type AiEntry = { caption: string; tags: string[]; embedding: Float32Array; analyzedAt: string };
export type IndexStorage = DocStorage;

/** 0 safe, 1 suggestive, 2 nudity, 3 explicit (see ai/moderator.ts). */
export type ModerationLevel = 0 | 1 | 2 | 3;
export type ModerationLabel = { name: string; confidence: number };
/** `score`: highest confidence among the labels at `level` (0 when safe); ranks photos within a level. */
export type Moderation = { level: ModerationLevel; score: number; labels: ModerationLabel[]; at: string };

type Failure = { reason: string; at: string };

/** Decoded index file. `deleted` holds tombstones so a stale writer cannot resurrect a removed photo. */
type Doc = {
  captionModel: string;
  entries: Map<string, AiEntry>;
  failed: Map<string, Failure>;
  deleted: Map<string, string>;
  moderation: Map<string, Moderation>;
  moderationFailed: Map<string, Failure>;
};

type Op =
  | { kind: 'upsert'; key: string; entry: AiEntry }
  | { kind: 'fail'; key: string; failure: Failure }
  | { kind: 'moderate'; key: string; moderation: Moderation }
  | { kind: 'moderationFail'; key: string; failure: Failure }
  | { kind: 'remove'; album: string; file?: string; at: string };

const VERSION = 1;
const EMBED_MODEL = 'voyage-4';
/** voyage-4's default output dimension; a vector of any other length came from a different model/setting. */
export const EMBED_DIM = 1024;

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

const emptyDoc = (): Doc => ({
  captionModel: '',
  entries: new Map(),
  failed: new Map(),
  deleted: new Map(),
  moderation: new Map(),
  moderationFailed: new Map(),
});

function parseDoc(text: string): Doc {
  const raw = JSON.parse(text) as {
    version?: unknown;
    captionModel?: string;
    entries?: Record<string, { caption: string; tags: string[]; embedding: string; analyzedAt: string }>;
    failed?: Record<string, Failure>;
    deleted?: Record<string, string>;
    moderation?: Record<string, Moderation>;
    moderationFailed?: Record<string, Failure>;
  };
  if (raw?.version !== VERSION) throw new Error(`AI index: unsupported version ${JSON.stringify(raw?.version)}`);
  const entries = new Map<string, AiEntry>();
  for (const [k, e] of Object.entries(raw.entries ?? {})) {
    const embedding = decodeEmbedding(e.embedding);
    if (embedding.length !== EMBED_DIM) {
      // Comparing vectors of different models/dimensions would silently score prefixes: drop it, re-analyze.
      console.warn(`AI index: skipping ${k}, embedding has ${embedding.length} dims, expected ${EMBED_DIM}`);
      continue;
    }
    entries.set(k, { caption: e.caption, tags: e.tags, embedding, analyzedAt: e.analyzedAt });
  }
  return {
    captionModel: raw.captionModel ?? '',
    entries,
    failed: new Map(Object.entries(raw.failed ?? {})),
    deleted: new Map(Object.entries(raw.deleted ?? {})),
    // Documents written before moderation existed have neither map.
    moderation: new Map(Object.entries(raw.moderation ?? {})),
    moderationFailed: new Map(Object.entries(raw.moderationFailed ?? {})),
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
    moderation: Object.fromEntries(d.moderation),
    moderationFailed: Object.fromEntries(d.moderationFailed),
  });
}

const isAfter = (a: string | undefined, b: string): boolean => a !== undefined && Date.parse(a) > Date.parse(b);

/** True when `key` was removed after `at`; such a write is stale and must be dropped. */
const removedAfter = (d: Doc, key: string, at: string): boolean => isAfter(d.deleted.get(key), at);

/** Applies `op` to `d`; returns whether anything changed. */
function applyOp(d: Doc, op: Op): boolean {
  switch (op.kind) {
    case 'upsert':
      if (removedAfter(d, op.key, op.entry.analyzedAt)) return false;
      d.entries.set(op.key, op.entry);
      d.failed.delete(op.key);
      d.deleted.delete(op.key);
      return true;
    case 'fail':
      if (removedAfter(d, op.key, op.failure.at)) return false;
      d.failed.set(op.key, op.failure);
      return true;
    case 'moderate':
      if (removedAfter(d, op.key, op.moderation.at)) return false;
      d.moderation.set(op.key, op.moderation);
      d.moderationFailed.delete(op.key);
      return true;
    case 'moderationFail':
      if (removedAfter(d, op.key, op.failure.at)) return false;
      d.moderationFailed.set(op.key, op.failure);
      return true;
    case 'remove': {
      const prefix = `${op.album}/`;
      const keys =
        op.file !== undefined
          ? [keyOf(op.album, op.file)]
          : [...new Set([...d.entries.keys(), ...d.failed.keys(), ...d.moderation.keys(), ...d.moderationFailed.keys()])].filter(
              (k) => k.startsWith(prefix),
            );
      let changed = false;
      for (const k of keys) {
        // A record written after this removal (by another writer) wins over it.
        if (
          isAfter(d.entries.get(k)?.analyzedAt, op.at) ||
          isAfter(d.failed.get(k)?.at, op.at) ||
          isAfter(d.moderation.get(k)?.at, op.at) ||
          isAfter(d.moderationFailed.get(k)?.at, op.at)
        ) {
          continue;
        }
        changed = d.entries.delete(k) || changed;
        changed = d.failed.delete(k) || changed;
        changed = d.moderation.delete(k) || changed;
        changed = d.moderationFailed.delete(k) || changed;
        if (!removedAfter(d, k, op.at) && d.deleted.get(k) !== op.at) {
          d.deleted.set(k, op.at);
          changed = true;
        }
      }
      return changed;
    }
  }
}

/** Index codec; `captionModel`, when given, replaces the stored one on every write. */
function indexCodec(captionModel: string | undefined): DocCodec<Doc, Op> {
  return {
    empty: emptyDoc,
    parse: parseDoc,
    serialize: serializeDoc,
    apply: applyOp,
    clone: (d) => ({
      captionModel: captionModel ?? d.captionModel,
      entries: new Map(d.entries),
      failed: new Map(d.failed),
      deleted: new Map(d.deleted),
      moderation: new Map(d.moderation),
      moderationFailed: new Map(d.moderationFailed),
    }),
  };
}

/**
 * The AI search index (`_ai/index.json`), shared by the server and laptop CLIs.
 * Mutations queue as ops; `flush()` writes them with a conditional PUT and, on conflict,
 * re-reads the remote file and re-applies the ops so concurrent writers never lose entries.
 */
export class AiIndex {
  private readonly doc: ConditionalJsonDoc<Doc, Op>;

  constructor(
    storage: IndexStorage,
    cfg: Config,
    opts: { captionModel?: string; now?: () => Date; reloadMs?: number } = {},
  ) {
    this.doc = new ConditionalJsonDoc(storage, aiIndexKey(cfg), indexCodec(opts.captionModel), {
      now: opts.now,
      reloadMs: opts.reloadMs,
      label: 'AI index',
    });
  }

  /** Loads on first use; afterwards re-checks the ETag at most every reloadMs (default 60000). */
  async entries(): Promise<ReadonlyMap<string, AiEntry>> {
    return (await this.doc.current()).entries;
  }

  /** Entry or failure recorded. */
  async has(album: string, file: string): Promise<boolean> {
    return (await this.status(album, file)) !== undefined;
  }

  /** 'entry' when analyzed, 'failed' when only a failure is recorded, undefined when unknown. */
  async status(album: string, file: string): Promise<'entry' | 'failed' | undefined> {
    const d = await this.doc.current();
    const k = keyOf(album, file);
    if (d.entries.has(k)) return 'entry';
    return d.failed.has(k) ? 'failed' : undefined;
  }

  /** Throws when the embedding is not EMBED_DIM long. */
  upsert(album: string, file: string, e: Omit<AiEntry, 'analyzedAt'>): void {
    if (e.embedding.length !== EMBED_DIM) {
      throw new Error(`AI index: embedding for ${keyOf(album, file)} has ${e.embedding.length} dims, expected ${EMBED_DIM}`);
    }
    const entry: AiEntry = { caption: e.caption, tags: e.tags, embedding: e.embedding, analyzedAt: this.stamp() };
    this.doc.push({ kind: 'upsert', key: keyOf(album, file), entry });
  }

  markFailed(album: string, file: string, reason: string): void {
    this.doc.push({ kind: 'fail', key: keyOf(album, file), failure: { reason, at: this.stamp() } });
  }

  /** Moderation records by "album/file". */
  async moderations(): Promise<ReadonlyMap<string, Moderation>> {
    return (await this.doc.current()).moderation;
  }

  /** 'entry' when scored, 'failed' when only a failure is recorded, undefined when unknown. */
  async moderationStatus(album: string, file: string): Promise<'entry' | 'failed' | undefined> {
    const d = await this.doc.current();
    const k = keyOf(album, file);
    if (d.moderation.has(k)) return 'entry';
    return d.moderationFailed.has(k) ? 'failed' : undefined;
  }

  setModeration(album: string, file: string, m: Omit<Moderation, 'at'>): void {
    const moderation: Moderation = { level: m.level, score: m.score, labels: m.labels, at: this.stamp() };
    this.doc.push({ kind: 'moderate', key: keyOf(album, file), moderation });
  }

  markModerationFailed(album: string, file: string, reason: string): void {
    this.doc.push({ kind: 'moderationFail', key: keyOf(album, file), failure: { reason, at: this.stamp() } });
  }

  /** `file` omitted → every key of the album (captions and moderation). */
  remove(album: string, file?: string): void {
    this.doc.push({ kind: 'remove', album, file, at: this.stamp() });
  }

  /** Writes pending ops; no-op when none. */
  flush(): Promise<void> {
    return this.doc.flush();
  }

  private stamp(): string {
    return this.doc.now().toISOString();
  }
}
