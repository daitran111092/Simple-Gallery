import type { Config } from '../config.js';
import { facesDocKey } from '../keys.js';
import { ConditionalJsonDoc, type DocCodec, type DocStorage } from '../ai/json-doc.js';

/** Face bounding box as fractions of the image width/height (Rekognition's BoundingBox). */
export type Box = { l: number; t: number; w: number; h: number };
export type FaceRecord = { faceId: string; box: Box; personId: string; confidence: number };
export type Person = { personId: string; name: string | undefined; photos: number; coverFaceId: string };

type PhotoEntry = { at: string; faceIds: string[] };
type Failure = { reason: string; at: string };
type FaceEntry = { album: string; file: string; box: Box; personId: string; confidence: number };
type MergeEntry = { from: string; into: string; album: string; at: string; by: string };

/** Decoded faces file. `deleted` holds tombstones so a stale writer cannot resurrect a removed photo. */
type Doc = {
  photos: Map<string, PhotoEntry>;
  failed: Map<string, Failure>;
  faces: Map<string, FaceEntry>;
  /** album → personId → name. Names are album-scoped: never read one outside its album's viewers. */
  names: Map<string, Map<string, string>>;
  merges: MergeEntry[];
  deleted: Map<string, string>;
};

type Op =
  | { kind: 'record'; album: string; file: string; faces: FaceRecord[]; at: string }
  | { kind: 'fail'; key: string; failure: Failure }
  | { kind: 'remove'; album: string; file?: string; at: string }
  | { kind: 'name'; album: string; personId: string; name: string | undefined }
  | { kind: 'merge'; merge: MergeEntry };

const VERSION = 1;

const keyOf = (album: string, file: string): string => `${album}/${file}`;

const emptyDoc = (): Doc => ({
  photos: new Map(),
  failed: new Map(),
  faces: new Map(),
  names: new Map(),
  merges: [],
  deleted: new Map(),
});

function parseDoc(text: string): Doc {
  const raw = JSON.parse(text) as {
    version?: unknown;
    photos?: Record<string, PhotoEntry>;
    failed?: Record<string, Failure>;
    faces?: Record<string, FaceEntry>;
    names?: Record<string, Record<string, string>>;
    merges?: MergeEntry[];
    deleted?: Record<string, string>;
  };
  if (raw?.version !== VERSION) throw new Error(`Face store: unsupported version ${JSON.stringify(raw?.version)}`);
  return {
    photos: new Map(Object.entries(raw.photos ?? {})),
    failed: new Map(Object.entries(raw.failed ?? {})),
    faces: new Map(Object.entries(raw.faces ?? {})),
    names: new Map(Object.entries(raw.names ?? {}).map(([album, m]) => [album, new Map(Object.entries(m))])),
    merges: raw.merges ?? [],
    deleted: new Map(Object.entries(raw.deleted ?? {})),
  };
}

function serializeDoc(d: Doc): string {
  const names: Record<string, Record<string, string>> = {};
  for (const [album, m] of d.names) if (m.size > 0) names[album] = Object.fromEntries(m);
  return JSON.stringify({
    version: VERSION,
    photos: Object.fromEntries(d.photos),
    failed: Object.fromEntries(d.failed),
    faces: Object.fromEntries(d.faces),
    names,
    merges: d.merges,
    deleted: Object.fromEntries(d.deleted),
  });
}

/** Entries are replaced, never mutated, so a shallow copy of each container suffices. */
const cloneDoc = (d: Doc): Doc => ({
  photos: new Map(d.photos),
  failed: new Map(d.failed),
  faces: new Map(d.faces),
  names: new Map([...d.names].map(([album, m]) => [album, new Map(m)])),
  merges: d.merges.slice(),
  deleted: new Map(d.deleted),
});

const isAfter = (a: string | undefined, b: string): boolean => a !== undefined && Date.parse(a) > Date.parse(b);

/** True when `key` was removed after `at`; such a write is stale and must be dropped. */
const removedAfter = (d: Doc, key: string, at: string): boolean => isAfter(d.deleted.get(key), at);

/**
 * The person `personId` ended up as after every recorded merge, in order (another writer may have merged it away).
 * Merges are stored with already-resolved ids, so one in-order pass reaches the final person.
 */
function resolvePerson(d: Doc, personId: string): string {
  let id = personId;
  for (const m of d.merges) if (m.from === id) id = m.into;
  return id;
}

/** Deletes the photo's faces; returns the person ids they belonged to. */
function dropFaces(d: Doc, key: string): Set<string> {
  const persons = new Set<string>();
  for (const id of d.photos.get(key)?.faceIds ?? []) {
    const f = d.faces.get(id);
    if (f) persons.add(f.personId);
    d.faces.delete(id);
  }
  return persons;
}

const hasFaceIn = (d: Doc, album: string, personId: string): boolean => {
  for (const f of d.faces.values()) if (f.album === album && f.personId === personId) return true;
  return false;
};

function applyRemove(d: Doc, op: { album: string; file?: string; at: string }): boolean {
  const prefix = `${op.album}/`;
  const keys =
    op.file !== undefined
      ? [keyOf(op.album, op.file)]
      : [...new Set([...d.photos.keys(), ...d.failed.keys()])].filter((k) => k.startsWith(prefix));
  let changed = false;
  let survivor = false;
  const orphaned = new Set<string>();
  for (const k of keys) {
    // A record written after this removal (by another writer) wins over it.
    if (isAfter(d.photos.get(k)?.at, op.at) || isAfter(d.failed.get(k)?.at, op.at)) {
      survivor = true;
      continue;
    }
    for (const p of dropFaces(d, k)) orphaned.add(p);
    changed = d.photos.delete(k) || changed;
    changed = d.failed.delete(k) || changed;
    if (!removedAfter(d, k, op.at) && d.deleted.get(k) !== op.at) {
      d.deleted.set(k, op.at);
      changed = true;
    }
  }
  const names = d.names.get(op.album);
  if (names) {
    if (op.file === undefined && !survivor) {
      d.names.delete(op.album);
      changed = true;
    } else {
      for (const p of orphaned) if (!hasFaceIn(d, op.album, p)) changed = names.delete(p) || changed;
    }
  }
  return changed;
}

function applyMerge(d: Doc, op: MergeEntry): boolean {
  // Either side may have been merged away by an earlier merge (possibly another writer's).
  const m = { ...op, from: resolvePerson(d, op.from), into: resolvePerson(d, op.into) };
  if (m.from === m.into) return false;
  // By id at apply time, so faces of `from` another writer recorded before this lands move too.
  for (const [id, f] of d.faces) if (f.personId === m.from) d.faces.set(id, { ...f, personId: m.into });
  for (const names of d.names.values()) {
    const name = names.get(m.from);
    if (name === undefined) continue;
    if (!names.has(m.into)) names.set(m.into, name);
    names.delete(m.from);
  }
  d.merges.push(m);
  return true;
}

/** Applies `op` to `d`; returns whether anything changed. */
function applyOp(d: Doc, op: Op): boolean {
  switch (op.kind) {
    case 'record': {
      const key = keyOf(op.album, op.file);
      if (removedAfter(d, key, op.at)) return false;
      dropFaces(d, key);
      for (const f of op.faces) {
        d.faces.set(f.faceId, {
          album: op.album,
          file: op.file,
          box: f.box,
          personId: resolvePerson(d, f.personId),
          confidence: f.confidence,
        });
      }
      d.photos.set(key, { at: op.at, faceIds: op.faces.map((f) => f.faceId) });
      d.failed.delete(key);
      d.deleted.delete(key);
      return true;
    }
    case 'fail':
      if (removedAfter(d, op.key, op.failure.at)) return false;
      d.failed.set(op.key, op.failure);
      return true;
    case 'remove':
      return applyRemove(d, op);
    case 'name': {
      // The person may have been merged away (possibly by another writer) since the rename was queued.
      const personId = resolvePerson(d, op.personId);
      let names = d.names.get(op.album);
      if (op.name === undefined) return names?.delete(personId) ?? false;
      if (names?.get(personId) === op.name) return false;
      if (!names) d.names.set(op.album, (names = new Map()));
      names.set(personId, op.name);
      return true;
    }
    case 'merge':
      return applyMerge(d, op.merge);
  }
}

const codec: DocCodec<Doc, Op> = {
  empty: emptyDoc,
  parse: parseDoc,
  serialize: serializeDoc,
  apply: applyOp,
  clone: cloneDoc,
};

const area = (b: Box): number => b.w * b.h;

/**
 * Recognized faces and people (`_ai/faces.json`), shared by the server and laptop CLIs.
 * Mutations queue as ops; `flush()` writes them with a conditional PUT and, on conflict,
 * re-reads the remote file and re-applies the ops. Reads see the remote copy plus pending ops.
 */
export class FaceStore {
  private readonly doc: ConditionalJsonDoc<Doc, Op>;

  constructor(storage: DocStorage, cfg: Config, opts: { now?: () => Date; reloadMs?: number } = {}) {
    this.doc = new ConditionalJsonDoc(storage, facesDocKey(cfg), codec, {
      now: opts.now,
      reloadMs: opts.reloadMs,
      label: 'Face store',
    });
  }

  /** 'done' once recognized (even with zero faces), 'failed' when only a failure is recorded. */
  async status(album: string, file: string): Promise<'done' | 'failed' | undefined> {
    const d = await this.doc.current();
    const k = keyOf(album, file);
    if (d.photos.has(k)) return 'done';
    return d.failed.has(k) ? 'failed' : undefined;
  }

  /** Replaces any previous faces of that photo. */
  recordPhoto(album: string, file: string, faces: FaceRecord[]): void {
    // Copied: the op may be replayed after a conflict, so later caller mutation must not reach it.
    const copy = faces.map((f) => ({ faceId: f.faceId, personId: f.personId, confidence: f.confidence, box: { ...f.box } }));
    this.doc.push({ kind: 'record', album, file, faces: copy, at: this.stamp() });
  }

  markFailed(album: string, file: string, reason: string): void {
    this.doc.push({ kind: 'fail', key: keyOf(album, file), failure: { reason, at: this.stamp() } });
  }

  /** `file` omitted → every face of the album. */
  async faceIdsOf(album: string, file?: string): Promise<string[]> {
    const d = await this.doc.current();
    if (file !== undefined) return d.photos.get(keyOf(album, file))?.faceIds.slice() ?? [];
    return [...d.faces].filter(([, f]) => f.album === album).map(([id]) => id);
  }

  /** Also drops names of persons left without a face in the album. */
  removePhoto(album: string, file: string): void {
    this.doc.push({ kind: 'remove', album, file, at: this.stamp() });
  }

  /** Also drops the album's names (unless another writer recorded a photo there after this). */
  removeAlbum(album: string): void {
    this.doc.push({ kind: 'remove', album, at: this.stamp() });
  }

  async personOfFace(faceId: string): Promise<{ personId: string; album: string; file: string } | undefined> {
    const f = (await this.doc.current()).faces.get(faceId);
    return f && { personId: f.personId, album: f.album, file: f.file };
  }

  /**
   * Persons with a face in the album, most photos first; name and cover (largest face) from this album only.
   * With `files` (the album's live listing), photos not in it (e.g. deleted outside the app) are ignored.
   */
  async peopleInAlbum(album: string, files?: readonly string[]): Promise<Person[]> {
    const d = await this.doc.current();
    const listed = files && new Set(files);
    const byPerson = new Map<string, { files: Set<string>; cover: string; coverArea: number }>();
    for (const [id, f] of d.faces) {
      if (f.album !== album || (listed && !listed.has(f.file))) continue;
      const p = byPerson.get(f.personId);
      if (!p) {
        byPerson.set(f.personId, { files: new Set([f.file]), cover: id, coverArea: area(f.box) });
        continue;
      }
      p.files.add(f.file);
      if (area(f.box) > p.coverArea) {
        p.cover = id;
        p.coverArea = area(f.box);
      }
    }
    const names = d.names.get(album);
    return [...byPerson]
      .map(([personId, p]) => ({ personId, name: names?.get(personId), photos: p.files.size, coverFaceId: p.cover }))
      .sort((a, b) => b.photos - a.photos || (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : 0));
  }

  async personIdsInPhoto(album: string, file: string): Promise<string[]> {
    return [...this.personsOf(await this.doc.current(), keyOf(album, file))];
  }

  /** Whether both persons appear together in any one photo, in any album. */
  async sharePhoto(a: string, b: string): Promise<boolean> {
    const d = await this.doc.current();
    for (const key of d.photos.keys()) {
      const persons = this.personsOf(d, key);
      if (persons.has(a) && persons.has(b)) return true;
    }
    return false;
  }

  /** Raw name → personIds, read from the given albums' names only. */
  async namesIn(albums: readonly string[]): Promise<Map<string, Set<string>>> {
    const d = await this.doc.current();
    const out = new Map<string, Set<string>>();
    for (const album of new Set(albums)) {
      for (const [personId, name] of d.names.get(album) ?? []) {
        let ids = out.get(name);
        if (!ids) out.set(name, (ids = new Set()));
        ids.add(personId);
      }
    }
    return out;
  }

  /** "album/file" keys of photos in `albums` holding a person of every set, sorted; none when no sets. */
  async photosWithAll(personSets: ReadonlyArray<ReadonlySet<string>>, albums: readonly string[]): Promise<string[]> {
    if (personSets.length === 0) return [];
    const d = await this.doc.current();
    const allowed = new Set(albums);
    const out: { album: string; file: string; key: string }[] = [];
    for (const key of d.photos.keys()) {
      const slash = key.indexOf('/'); // album names never contain '/'
      const album = key.slice(0, slash);
      if (!allowed.has(album)) continue;
      const persons = this.personsOf(d, key);
      if (personSets.every((set) => [...set].some((p) => persons.has(p)))) {
        out.push({ album, file: key.slice(slash + 1), key });
      }
    }
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return out.sort((a, b) => cmp(a.album, b.album) || cmp(a.file, b.file)).map((p) => p.key);
  }

  /** `undefined` clears the name. */
  setName(album: string, personId: string, name: string | undefined): void {
    this.doc.push({ kind: 'name', album, personId, name });
  }

  /** Every face of `from`, in every album, becomes `into`'s; names move where `into` has none. */
  merge(from: string, into: string, album: string, by: string): void {
    this.doc.push({ kind: 'merge', merge: { from, into, album, at: this.stamp(), by } });
  }

  /** Writes pending ops; no-op when none. */
  flush(): Promise<void> {
    return this.doc.flush();
  }

  private personsOf(d: Doc, key: string): Set<string> {
    const out = new Set<string>();
    for (const id of d.photos.get(key)?.faceIds ?? []) {
      const f = d.faces.get(id);
      if (f) out.add(f.personId);
    }
    return out;
  }

  private stamp(): string {
    return this.doc.now().toISOString();
  }
}
