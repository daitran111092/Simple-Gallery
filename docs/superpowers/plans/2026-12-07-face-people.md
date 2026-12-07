# Face People Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect faces with AWS Rekognition, group them into global persons, let anyone who can view an album name the people in it (album-scoped names, confirm-before-merge), filter an album by person, and make the search box understand person names across all albums the user can view.

**Architecture:** The conditional-write JSON machinery of `AiIndex` is extracted into a generic `ConditionalJsonDoc`, reused by a new `FaceStore` (`_ai/faces.json`). A `FaceRecognizer` wraps Rekognition (serial calls, adaptive retry) and assigns faces to persons. The existing `Analyzer` gains an optional face step, so upload/import/`ai-index`/"Analyze now" pick faces up without new queues. New public routes (face crop, rename) and the album "People" row sit behind the existing album `guard`; `/search` resolves names to persons before semantic ranking.

**Tech Stack:** Node 22, TypeScript NodeNext ESM, Hono, sharp, p-limit, AWS SDK v3 (`@aws-sdk/client-rekognition`, new), vitest + aws-sdk-client-mock.

**Spec:** `docs/superpowers/specs/2026-12-07-face-people-design.md` (builds on `docs/superpowers/specs/2026-12-06-ai-search-design.md`). Spike code (not committed): `.spike/faces.ts`.

## Global Constraints

- Enabled only when `FACES_ENABLED=true` **and** `cfg.ai` is set; collection `FACES_COLLECTION` (default `gallery-faces`), region `AWS_REGION`; created if missing.
- Face input image: long side **1920px** JPEG q85, EXIF-rotated, never enlarged; server source = 2560px view for JPG, original for PNG/WebP/GIF; import = local file. Never read a JPG original from S3.
- `IndexFaces`: `QualityFilter: 'AUTO'`, `MaxFaces: 20`, `ExternalImageId` = sha1 hex of `album/file`. `SearchFaces`: `FaceMatchThreshold: 90`, `MaxFaces: 10`. All Rekognition calls serial (pLimit 1), client `maxAttempts: 10, retryMode: 'adaptive'`.
- Face crop: 160×160 JPEG with 25% padding, key `<root>_faces/<faceId>.jpg`.
- Data file `<root>_ai/faces.json`, conditional writes only (same merge/tombstone rules as `_ai/index.json`).
- Names: trimmed, 1–50 chars, no control chars; empty = remove. Who may rename: `canEditPeople(policy, email, album, adminEmails)` = `canView` for now (single function).
- Merge in the same album: refused (kept separate, names may repeat) when the two persons share a photo — message `These two people appear together in a photo, so they can't be the same person.`; otherwise needs confirmation — message `"<name>" already exists in this album. Merge this group into <name>? All photos of both groups, in every album, will be treated as the same person.` with **Merge** / **Keep separate**.
- Name matching in search: a query span matches a name when the accented-normalized forms are equal, or when the span has no diacritics and the unaccented forms are equal; longest names first; connectors `và`, `với`, `and`, `with` dropped from the remaining text. Multiple names = AND. Name filter is hard (all matching photos, no 60 cap): captioned photos ranked by `Searcher`, uncaptioned appended; empty rest → album then file order. Header `Showing photos with <names>`.
- `ai-index`: faces run by default with captions; `--retry-failed` retries face failures too; `--force` does **not** re-index faces.
- People row: persons with faces in the album, by photo count desc; persons in only 1 photo collapse under `+ N more`; unnamed shows `Unnamed`. `/a/:album?person=<id>` filters the grid.
- UI copy English; commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A name or face from album A reaching a user who cannot view A (people row, `/face/:id`, rename API, search name dictionary, `?person=` filter) — Tasks 7, 8, 9.
2. Two writers merging/naming/recording faces at once (server + CLI): no lost faces, a merge re-applied after a conflict stays correct — Task 2.
3. Rekognition throttled/failing or `faces.json` unreadable: album page and search still render (People row hidden / names ignored), photos not marked done — Tasks 5, 8, 9.
4. Merge rules: same-photo persons never merged; no merge without `merge: true`; `merge: false` keeps both persons with the same name — Task 7.
5. "Mon ăn kem" with a person named "An" does not filter on An; "mon an kem" does — Task 3.

---

### Task 1: Extract ConditionalJsonDoc from AiIndex

**Files:**
- Create: `src/ai/json-doc.ts`
- Modify: `src/ai/index-store.ts`
- Test: `tests/json-doc.test.ts` (existing `tests/ai-index.test.ts` must pass unchanged)

**Interfaces:**
- Produces:
  ```ts
  export type DocStorage = Pick<Storage, 'readTextWithEtag' | 'readTextIfChanged' | 'putConditionalEtag'>;
  export interface DocCodec<D, Op> {
    empty(): D;
    parse(text: string): D;                 // may throw on invalid
    serialize(doc: D): string;
    apply(doc: D, op: Op): boolean;         // mutates a clone; returns whether anything changed
    clone(doc: D): D;
  }
  export class ConditionalJsonDoc<D, Op> {
    constructor(storage: DocStorage, key: string, codec: DocCodec<D, Op>, opts?: { now?: () => Date; reloadMs?: number; label?: string });
    current(): Promise<D>;   // base + pending ops; first load throws, later refresh failures keep cache (reloadMs, default 60000)
    push(op: Op): void;
    flush(): Promise<void>;  // conditional PUT, re-read + re-apply on conflict (max 5), skip no-op writes after isCurrent check, keep returned ETag
    now(): Date;
  }
  ```
  Behaviour moves verbatim from `AiIndex` (serial queue, refreshIfDue, isCurrent, load, setBase, write); `AiIndex` keeps its public API and becomes a thin layer over it.

- [ ] **Step 1: Write failing tests** in `tests/json-doc.test.ts` with a tiny counter codec (`{ n: number }`, op `{ add: number }`) over the same in-memory conditional fake storage used by `tests/ai-index.test.ts` (move that fake into `tests/helpers/fake-doc-storage.ts` and import it from both): two instances add concurrently → sum preserved; no-op op skips PUT; second flush with unchanged remote does no read; refresh failure keeps cache.
- [ ] **Step 2: Run** `npx vitest run tests/json-doc.test.ts` — FAIL.
- [ ] **Step 3: Implement** and refactor `AiIndex` onto it.
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS, `tests/ai-index.test.ts` unchanged.
- [ ] **Step 5: Commit** `refactor(ai): extract conditional JSON document store`

---

### Task 2: FaceStore

**Files:**
- Create: `src/faces/face-store.ts`
- Modify: `src/keys.ts` (`facesDocKey(cfg) = ${root}_ai/faces.json`, `faceCropKey(cfg, faceId) = ${root}_faces/${faceId}.jpg`)
- Test: `tests/face-store.test.ts`

**Interfaces:**
- Consumes: Task 1 `ConditionalJsonDoc`, `DocStorage`.
- Produces:
  ```ts
  export type Box = { l: number; t: number; w: number; h: number };
  export type FaceRecord = { faceId: string; box: Box; personId: string; confidence: number };
  export type Person = { personId: string; name: string | undefined; photos: number; coverFaceId: string };
  export class FaceStore {
    constructor(storage: DocStorage, cfg: Config, opts?: { now?: () => Date; reloadMs?: number });
    status(album: string, file: string): Promise<'done' | 'failed' | undefined>;
    recordPhoto(album: string, file: string, faces: FaceRecord[]): void;   // replaces previous faces of that photo
    markFailed(album: string, file: string, reason: string): void;
    faceIdsOf(album: string, file?: string): Promise<string[]>;           // file omitted → whole album
    removePhoto(album: string, file: string): void;
    removeAlbum(album: string): void;                                     // also drops names[album]
    personOfFace(faceId: string): Promise<{ personId: string; album: string; file: string } | undefined>;
    peopleInAlbum(album: string): Promise<Person[]>;                      // photo count desc, name from names[album]
    personIdsInPhoto(album: string, file: string): Promise<string[]>;
    sharePhoto(a: string, b: string): Promise<boolean>;                   // both persons in one photo anywhere
    namesIn(albums: readonly string[]): Promise<Map<string, Set<string>>>; // raw name → personIds, from those albums only
    photosWithAll(personSets: ReadonlyArray<ReadonlySet<string>>, albums: readonly string[]): Promise<string[]>; // "album/file" keys
    setName(album: string, personId: string, name: string | undefined): void;
    merge(from: string, into: string, album: string, by: string): void;
    flush(): Promise<void>;
  }
  ```
  File format: `{ version: 1, photos: { "<album>/<file>": { at, faceIds } }, failed: { key: { reason, at } }, faces: { faceId: { album, file, box, personId, confidence } }, names: { album: { personId: name } }, merges: [{ from, into, album, at, by }], deleted: { key: at } }`. Tombstone rules as `AiIndex` (a recordPhoto older than a later remove is dropped; a remove does not delete a newer record). Merge op: every face with `personId === from` → `into`; names per album: `into`'s name wins where both exist, otherwise `from`'s moves over; appended to `merges`. Cover face = largest box area in that album.

- [ ] **Step 1: Write failing tests** (fake storage helper from Task 1)
  - record two photos; `peopleInAlbum` counts photos per person, sorted desc, names applied, cover = largest box.
  - `removePhoto` / `removeAlbum` remove faces, names (album), and `faceIdsOf` before removal returns the ids.
  - merge: faces move to `into`; names transfer rules; `merges` appended; a merge re-applied after a conflict with another writer's new face of `from` (recorded concurrently) still moves that face (Review Focus 2).
  - two instances record different photos concurrently → both present.
  - `namesIn(['B'])` excludes names set only in album A (Review Focus 1); `photosWithAll([{p1}], ['A','B'])` returns photos of p1 in both albums, none from album C.
  - `sharePhoto` true only when both persons appear in one photo.
- [ ] **Step 2: Run** `npx vitest run tests/face-store.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(faces): face store on S3`

---

### Task 3: Name normalization and query parsing

**Files:**
- Create: `src/faces/names.ts`
- Test: `tests/face-names.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function cleanName(raw: string): string | undefined | null; // trimmed name; undefined for empty (= remove); null when invalid (>50 chars or control chars)
  export function accentedKey(s: string): string;   // lower-case, NFC, collapsed spaces
  export function plainKey(s: string): string;      // accentedKey without Vietnamese diacritics, đ→d
  export function hasDiacritics(s: string): boolean;
  export type NameMatch = { name: string; personIds: Set<string> };
  export function findNames(query: string, names: Map<string, Set<string>>): { matches: NameMatch[]; rest: string };
  ```
  Matching per Global Constraints; whole-word spans only; longest name first and spans do not overlap; the same name matched once; `rest` = query minus matched spans minus connector words, whitespace collapsed.

- [ ] **Step 1: Write failing tests**
  - `plainKey('Minh Quân') === plainKey('MINH QUAN') === 'minh quan'`; `plainKey('Đức') === 'duc'`.
  - names {Mon:{p1}, An:{p2}, 'Minh Quân':{p3}, Quân:{p4}}: `'Mon ăn kem'` → matches [Mon], rest `ăn kem` (Review Focus 5); `'mon an kem'` → [Mon, An], rest `kem`; `'Minh Quân và Mon'` → [Minh Quân, Mon] (not Quân), rest `''`; `'monday'` → none; `'Mon chơi pickleball'` → rest `chơi pickleball`.
  - `cleanName('  Mon ')==='Mon'`, `cleanName('')===undefined`, `cleanName('a'.repeat(51))===null`, `cleanName('a\u0007')===null`.
- [ ] **Step 2: Run** `npx vitest run tests/face-names.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(faces): name normalization and query parsing`

---

### Task 4: FaceRecognizer (Rekognition) + config

**Files:**
- Create: `src/faces/recognizer.ts`
- Modify: `src/config.ts`, `src/renditions.ts`, `package.json` (`@aws-sdk/client-rekognition` at the client-s3 version line)
- Test: `tests/face-recognizer.test.ts`, `tests/config.test.ts`, `tests/renditions.test.ts`

**Interfaces:**
- Consumes: Task 2 `FaceStore` (`personOfFace`, `faceIdsOf`), `FaceRecord`; `Storage.put`, `Storage.deleteKeys`; `faceCropKey`.
- Produces:
  - `Config.faces?: { collection: string }` — set only when `FACES_ENABLED` is `true` (case-insensitive) and `ai` is set.
  - `makeFaceInput(buf: Buffer): Promise<Buffer>` (1920px JPEG q85).
  - ```ts
    export class FaceRecognizer {
      constructor(deps: { rek: RekognitionClient; store: FaceStore; storage: Pick<Storage, 'put' | 'deleteKeys'>; cfg: Config; newId?: () => string });
      /** Creates the collection when missing (ResourceAlreadyExistsException = ok). */
      ensureCollection(): Promise<void>;
      /** image = makeFaceInput output. IndexFaces, SearchFaces per new face, assigns persons, saves crops; returns records (caller records them). */
      recognize(album: string, file: string, image: Buffer): Promise<FaceRecord[]>;
      /** DeleteFaces (chunks of 1000) + delete crops; tolerant of already-missing ids. */
      deleteFaces(faceIds: string[]): Promise<void>;
    }
    ```
  Assignment: for each new face, SearchFaces matches sorted by similarity; the first match whose face is known to the store (or to an earlier face of the same `recognize` call) and is **not in the same photo** gives the personId; otherwise `newId()` (default `crypto.randomUUID()`). One Rekognition call at a time across all methods (internal pLimit 1).

- [ ] **Step 1: Write failing tests** (aws-sdk-client-mock on a RekognitionClient; fake store/storage)
  - config: `FACES_ENABLED=true` + AI keys → `faces = { collection: 'gallery-faces' }`; `FACES_COLLECTION=x` overrides; without AI keys → undefined; `FACES_ENABLED=1` → undefined.
  - `makeFaceInput` 4000×3000 → 1920×1440.
  - `recognize`: IndexFaces called with `ExternalImageId` = sha1 hex of `al/a.jpg`, `QualityFilter: 'AUTO'`, `MaxFaces: 20`; two faces; face 1 SearchFaces → match known face of person `p1` (similarity 97) → `p1`; face 2 no known match → new id; a match pointing to a face of the same photo is ignored; crops `put` to `_faces/<id>.jpg` as `image/jpeg`.
  - zero faces → `[]`, no SearchFaces.
  - `ensureCollection` swallows `ResourceAlreadyExistsException`, rethrows others.
  - `deleteFaces([...1500 ids])` → 2 DeleteFaces calls + crops deleted.
  - calls never overlap (track max in-flight = 1).
- [ ] **Step 2: Run** `npx vitest run tests/face-recognizer.test.ts tests/config.test.ts tests/renditions.test.ts` — FAIL.
- [ ] **Step 3: Implement** (`npm i @aws-sdk/client-rekognition`; client `new RekognitionClient({ region, maxAttempts: 10, retryMode: 'adaptive' })` is built by the caller).
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(faces): Rekognition recognizer and config`

---

### Task 5: Face step in Analyzer + wiring (server, import, ai-index)

**Files:**
- Modify: `src/ai/analyzer.ts`, `src/server.ts`, `scripts/import.ts`, `scripts/ai-index.ts`, `src/importer.ts` (only if the `ImportAnalyze.has` semantics need it)
- Test: `tests/ai-analyzer.test.ts`, `tests/importer.test.ts`

**Interfaces:**
- Consumes: Task 2 `FaceStore.status/recordPhoto/markFailed/flush`; Task 4 `FaceRecognizer.recognize`, `makeFaceInput`.
- Produces: `AnalyzerDeps.faces?: { recognizer: Pick<FaceRecognizer, 'recognize'>; store: FaceStore }`. Behaviour:
  - `analyzeBuffer(album, file, image)` runs the caption step when the AI index lacks it (or `force`) and the face step when `faces` is set and the store lacks it; result `'ok'` only if every step that ran succeeded, `'failed'` if any step recorded a failure. Face errors from Rekognition are recorded with `markFailed` only for non-retryable errors (`InvalidImageFormatException`, `ImageTooLargeException`, `InvalidParameterException`); throttling/other errors propagate (photo stays not-done).
  - `missing(album, files, { retryFailed, force })` includes a file when either step is missing (face failures count as missing only with `retryFailed`; `force` never re-includes faces that are done).
  - `enqueue` drain also flushes the face store; flush errors logged.
  - Import: the existing `analyze.has()` becomes "both steps done" (via a new `Analyzer.isComplete(album, file)` used by `scripts/import.ts`).
  - server.ts: when `cfg.faces`, build `RekognitionClient`, `FaceStore`, `FaceRecognizer`; `ensureCollection()` once at start (failure logs and disables faces for this process); pass `faces` to the Analyzer. Same in `scripts/import.ts` and `scripts/ai-index.ts` (prints `faces on (collection <name>)` / `faces off`).

- [ ] **Step 1: Write failing tests**
  - with `faces`: `analyzeStored('al','a.jpg')` calls `recognize` with a 1920px image made from the view (never `getBuffer('al/a.jpg')`), records faces, flushes on drain.
  - caption already done, faces missing → only `recognize` runs; both done → nothing runs; `missing` lists it until faces are done.
  - `recognize` throws a throttling error → not recorded, `status` stays undefined, queue continues (Review Focus 3); throws `InvalidImageFormatException` → `markFailed`.
  - `--retry-failed` semantics: face failure re-included only with `retryFailed`; `force: true` does not re-include a done face step.
  - importer: an up-to-date file with captions done but faces missing is analyzed.
- [ ] **Step 2: Run** `npx vitest run tests/ai-analyzer.test.ts tests/importer.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(faces): face step in the analysis pipeline`

---

### Task 6: Face cleanup on delete and re-upload

**Files:**
- Modify: `src/admin/routes.ts`, `src/server.ts`
- Test: `tests/admin.test.ts`

**Interfaces:**
- Consumes: Task 2 `FaceStore.faceIdsOf/removePhoto/removeAlbum/flush`; Task 4 `FaceRecognizer.deleteFaces`.
- Produces: `AdminDeps.faces?: { store: Pick<FaceStore, 'faceIdsOf' | 'removePhoto' | 'removeAlbum' | 'flush'>; recognizer: Pick<FaceRecognizer, 'deleteFaces'> }`.
  - Photo delete (after S3 deletes): `ids = faceIdsOf(album, file)` → `removePhoto` → `flush` → `deleteFaces(ids)`; album delete likewise with `removeAlbum`. Errors logged; the delete still returns 200.
  - Upload presign for an accepted name: same cleanup for any stale faces of that name (fire-and-forget, logged), next to the existing AI-index cleanup.

- [ ] **Step 1: Write failing tests** for photo delete, album delete, failing `deleteFaces` still 200, re-upload cleanup; faces undefined → nothing called.
- [ ] **Step 2: Run** `npx vitest run tests/admin.test.ts` — FAIL.
- [ ] **Step 3: Implement**; wire `admin.faces` in server.ts.
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(faces): remove faces with deleted photos and albums`

---

### Task 7: Face crop route and rename/merge API

**Files:**
- Create: `src/faces/people-routes.ts`, `src/same-origin.ts` (extract the admin `requireSameOrigin` middleware so both use one implementation)
- Modify: `src/app.ts`, `src/admin/routes.ts` (import the shared middleware), `src/access.ts` (`canEditPeople`)
- Test: `tests/people.test.ts`

**Interfaces:**
- Consumes: Task 2 `FaceStore` (`personOfFace`, `peopleInAlbum`, `sharePhoto`, `setName`, `merge`, `flush`); Task 3 `cleanName`, `accentedKey`; existing `guard`, `canView`.
- Produces:
  - `canEditPeople(policy, email, album, adminEmails): boolean` (= `canView`).
  - `Deps.faces?: { store: FaceStore; storage: Pick<Storage, 'getBuffer'> }`.
  - `GET /face/:faceId` → 404 unless faces on, the face exists and the user can view its album (via `guard(album, file)`); 200 `image/jpeg` from `_faces/<faceId>.jpg`, `Cache-Control: private, max-age=604800`.
  - `POST /api/albums/:album/people/:personId/name` JSON `{ name: string, merge?: boolean }`, same-origin + JSON required (403 otherwise), 404 unless faces on and `canEditPeople` and the person has a face in the album. Responses:
    - invalid name → 400 `{ error: 'Name must be 1–50 characters' }`
    - another person in the album has the same `accentedKey` name and the two share a photo → 200 `{ status: 'kept-separate', message: <together message> }`, name set
    - same name, not sharing, `merge` undefined → 409 `{ status: 'confirm-merge', message: <merge message>, into: <personId> }`, nothing changed
    - `merge: true` → merge into the existing person, 200 `{ status: 'merged', personId: <into> }`; `merge: false` → name set, 200 `{ status: 'named' }`
    - otherwise → 200 `{ status: 'named' }` (or `'cleared'` for an empty name)
    - every change flushed before responding; flush failure → 500 `{ error: 'Could not save, try again' }`.

- [ ] **Step 1: Write failing tests**
  - `/face/:id` of an album alice cannot view → 404; unknown id → 404; faces off → 404 (Review Focus 1).
  - rename as a non-admin viewer of the album → 200 named; as a stranger → 404; wrong Origin → 403; person not in this album → 404.
  - merge flow: 409 confirm without `merge`; `merge: true` merges; `merge: false` keeps two persons with the same name; persons sharing a photo → kept-separate even with `merge: true` (Review Focus 4).
  - admin routes still enforce same-origin (existing tests pass).
- [ ] **Step 2: Run** `npx vitest run tests/people.test.ts tests/admin.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(faces): face crops and rename/merge API`

---

### Task 8: Album page People row and person filter

**Files:**
- Modify: `src/views.ts`, `src/app.ts`, `public/style.css`, `scripts/preview.ts`
- Create: `public/people.js`
- Test: `tests/app.test.ts`

**Interfaces:**
- Consumes: Task 2 `peopleInAlbum`, `personIdsInPhoto`/`photosWithAll`; Task 7 rename API.
- Produces: `albumPage(email, album, files, admin, people?: Person[], filter?: { personId: string; label: string })`. Markup: `<section class="people" data-album="…">` with `<a class="person" href="/a/<album>?person=<id>"><img src="/face/<coverFaceId>" alt=""><span class="name">Mon</span> <span class="count">24</span></a><button class="rename" data-person="<id>" aria-label="Rename">✎</button>`; persons with `photos === 1` inside `<details class="more"><summary>+ N more</summary>…</details>`; filter active → heading `Photos with Mon` and a `Show all` link. `public/people.js`: rename via `prompt()` prefilled, POST JSON; on 409 `confirm-merge` show `confirm(message)` → resend `merge: true` (OK) / `false` (Cancel); show `kept-separate` message via `alert`; reload on success.

- [ ] **Step 1: Write failing tests**
  - faces on: album page lists people with names/`Unnamed`, counts, one-photo persons under `+ 1 more`; `?person=p1` shows only p1's photos of that album; `?person=` of a person not in the album → full album (no leak of other albums) (Review Focus 1).
  - `peopleInAlbum` rejecting → page 200 without a People section (Review Focus 3); faces off → no section, no `people.js`.
- [ ] **Step 2: Run** `npx vitest run tests/app.test.ts` — FAIL.
- [ ] **Step 3: Implement**; preview fakes for a People row so it can be eyeballed; style in the existing theme (round 56px faces, horizontal scroll on mobile).
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS; curl the preview album page and check the markup.
- [ ] **Step 5: Commit** `feat(faces): People row and person filter on album pages`

---

### Task 9: Name-aware search

**Files:**
- Modify: `src/app.ts`, `src/views.ts`
- Test: `tests/app.test.ts`

**Interfaces:**
- Consumes: Task 2 `namesIn`, `photosWithAll`; Task 3 `findNames`; existing `Searcher.search(query, candidates, limit)`.
- Produces: `/search` behaviour per Global Constraints. When faces are on: `names = namesIn(allowedAlbums)`; `{ matches, rest } = findNames(q, names)`; no matches → unchanged behaviour; matches → `keys = photosWithAll(matches.map(m => m.personIds), allowedAlbums) ∩ candidates`; `rest` non-empty → `searcher.search(rest, keys, keys.size)` then append keys without a hit (album, file order); `rest` empty → all keys in album, file order. `searchPage(..., withNames?: string[])` renders `Showing photos with Mon and Minh Quân`. Face-store failures → fall back to plain semantic search (logged).

- [ ] **Step 1: Write failing tests**
  - alice views A and B, name Mon in A, Minh Quân in B for the same person → `q=Mon` returns that person's photos in A and B; bob (views only B) `q=Mon` → plain semantic search, no name header (Review Focus 1).
  - `q=Mon chơi pickleball` → searcher called with `chơi pickleball` and only Mon's photos; uncaptioned Mon photos appended; result count not capped at 60.
  - `q=Mon và Na` → only photos with both.
  - `namesIn` rejecting → falls back to semantic search, 200 (Review Focus 3).
- [ ] **Step 2: Run** `npx vitest run tests/app.test.ts` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat(faces): search understands person names`

---

### Task 10: Docs

**Files:**
- Modify: `README.md`

- [ ] **Step 1:** README (Vietnamese, like the rest): `FACES_ENABLED`, `FACES_COLLECTION`; requires AI search keys; IAM add `rekognition:DeleteFaces` to `gallery-app-rekognition`; how naming/merging works (anyone who can view the album; confirm before merge; same-photo people never merged; merges logged in `_ai/faces.json` for manual fixes); `ai-index` runs faces too, `--force` does not re-index faces; cost (~0.001 USD per IndexFaces/SearchFaces call, ~7–8 USD per 3000 photos, verify on the AWS price page); privacy (face vectors kept in the Rekognition collection of the owner's AWS account; full removal = delete the collection, `_ai/faces.json` and `_faces/`); Rekognition throttling on new accounts.
- [ ] **Step 2: Verify** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 3: Commit** `docs: face people setup, privacy and cost`
