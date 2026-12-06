# Preview + Archive + Bulk Import Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every JPG gets a 2560px viewing copy used by the lightbox, originals live in S3 Glacier Instant Retrieval and are only fetched by a "Tải ảnh gốc" button, and a laptop-side `npm run import` uploads tens of GB cheaply.

**Architecture:** A shared `renditions` module produces thumb + view buffers (used by server and import CLI). A server `Processor` creates missing views lazily, runs a 2-wide background queue for web uploads (thumb + view + in-place copy of the original to GLACIER_IR), and reports pending counts. The import CLI does all image work locally and uploads originals straight to GLACIER_IR, never downloading from S3.

**Tech Stack:** Node 22, TypeScript (NodeNext ESM), Hono, sharp, AWS SDK v3 (`@aws-sdk/client-s3`, new `@aws-sdk/lib-storage`), p-limit, vitest + aws-sdk-client-mock.

**Spec:** `docs/superpowers/specs/2026-12-06-preview-archive-design.md`

## Global Constraints

- View copy: long side max **2560px**, never enlarged, JPEG quality **82**, EXIF-rotated, **all metadata stripped**, sRGB.
- S3 layout: original `<root><album>/<file>` (unchanged location); thumb `<root>_thumbs/<album>/<file>.webp`; view `<root>_views/<album>/<file>` (same file name, it is already `.jpg`/`.jpeg`).
- Only JPG (`/\.jpe?g$/i`) gets a view copy and is moved to `GLACIER_IR`. PNG/WebP/GIF: `/view` serves the original, stays in Standard, never processed for archive.
- Server processing concurrency: **2** images at a time.
- Import never overwrites: existing original with a different size → conflict, skip.
- Anyone who can view an album may download its originals (owner decision).
- All responses keep the existing `private, no-store` default; UI copy is Vietnamese.
- Commits use the repo identity (`daitran111092` noreply) and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. File names with spaces, Vietnamese diacritics, `%`, `#` in `/view`, `/download` and the download filename (needs RFC 5987 `filename*=UTF-8''…`) — Task 2 and Task 4 tests.
2. Import re-run after a partial run (original present, view/thumb missing) uploads only what is missing and does not re-upload the original — Task 6 test.
3. Same-named file of a different size already on S3 → reported as conflict, nothing written — Task 6 test.
4. Non-JPG files (`.png`, `.gif`) through `/view`, the process queue and import → served/skipped as originals, never archived — Task 3, 4, 6 tests.
5. The upload hook and a lazy `/view` hitting the same photo at once → one generation, one put — Task 3 test.

---

### Task 1: Renditions module and keys

**Files:**
- Create: `src/renditions.ts`
- Modify: `src/keys.ts`, `src/thumbs.ts` (move `makeThumb` into `renditions.ts`, re-export from `thumbs.ts` so existing imports keep working)
- Test: `tests/renditions.test.ts`, `tests/keys.test.ts`

**Interfaces:**
- Produces:
  - `makeThumb(buf: Buffer): Promise<Buffer>` (unchanged behaviour, now in `renditions.ts`)
  - `makeView(buf: Buffer): Promise<Buffer>` — JPEG per Global Constraints
  - `isJpeg(name: string): boolean`
  - `viewKey(cfg: Config, album: string, file: string): string` → `${root}_views/${album}/${file}`
  - `viewsPrefix(cfg: Config, album: string): string` → `${root}_views/${album}/`
  - `thumbsPrefix(cfg: Config, album: string): string` → `${root}_thumbs/${album}/`

- [ ] **Step 1: Write failing tests** (`tests/renditions.test.ts`, reuse the `jpeg()` helper style from `tests/thumbs.test.ts`)
  - `makeView` of 6000×4000 → format `jpeg`, width 2560, height 1707 (±1).
  - `makeView` of 4000×6000 → height 2560.
  - `makeView` of 1200×800 → width 1200 (no enlarge).
  - `makeView` of a JPEG with `withMetadata({ orientation: 6 })` 3000×2000 → output width < height, and `metadata().orientation` is undefined, `metadata().exif` is undefined.
  - `isJpeg`: true for `a.jpg`, `A.JPG`, `b.jpeg`; false for `c.png`, `d.gif`, `e.jpg.png`.
  - keys test: with `rootPrefix: 'p/'`, `viewKey(cfg,'al','a.jpg') === 'p/_views/al/a.jpg'`, `viewsPrefix` → `'p/_views/al/'`, `thumbsPrefix` → `'p/_thumbs/al/'`.
- [ ] **Step 2: Run** `npx vitest run tests/renditions.test.ts tests/keys.test.ts` — expect FAIL (module not found).
- [ ] **Step 3: Implement** in `src/renditions.ts`: `sharp(buf).rotate().resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true }).toColorspace('srgb').jpeg({ quality: 82, mozjpeg: true }).toBuffer()` (sharp strips metadata by default; do not call `withMetadata`). Add the key helpers in `src/keys.ts`. Replace the hard-coded `_thumbs/${album}/` in `src/admin/routes.ts` album delete with `thumbsPrefix`.
- [ ] **Step 4: Run** `npx vitest run` — all PASS (existing thumbs tests included).
- [ ] **Step 5: Commit** `feat: view rendition (2560px JPEG) and view keys`

---

### Task 2: Storage additions

**Files:**
- Modify: `src/storage.ts`, `package.json` (add `@aws-sdk/lib-storage` at the same version line as `@aws-sdk/client-s3`)
- Test: `tests/storage.test.ts`

**Interfaces:**
- Produces (methods on `Storage`, arrow-function style like `getBuffer`):
  - `type ObjectInfo = { key: string; size: number; storageClass: string }` (export)
  - `listObjects(prefix: string): Promise<ObjectInfo[]>` — non-delimited, paginated, `storageClass` = `StorageClass ?? 'STANDARD'`
  - `exists(key: string): Promise<boolean>` — HeadObject; 404 → false
  - `archiveInPlace(key: string): Promise<void>` — `CopyObjectCommand` with `CopySource: encodeURIComponent(\`${bucket}/${key}\`)`-style encoding (encode each path segment, keep `/`), same `Key`, `StorageClass: 'GLACIER_IR'`, `MetadataDirective: 'COPY'`
  - `uploadFile(key: string, body: Buffer, contentType: string, storageClass?: 'GLACIER_IR'): Promise<void>` — `Upload` from `@aws-sdk/lib-storage` (multipart for large bodies), `queueSize: 4`, `partSize: 8 * 1024 * 1024`
  - `presignGet(key: string, expiresIn = 600, downloadName?: string): Promise<string>` — when `downloadName` is given, set `ResponseContentDisposition` to `attachment; filename="<ascii fallback>"; filename*=UTF-8''<encodeURIComponent(name)>` (ASCII fallback: replace non-ASCII and `"` `\` with `_`)

- [ ] **Step 1: Write failing tests** with `aws-sdk-client-mock`:
  - `listObjects` paginates two pages and maps a missing `StorageClass` to `'STANDARD'`, keeps `'GLACIER_IR'`.
  - `exists` → true on HeadObject success, false on `{ $metadata: { httpStatusCode: 404 }, name: 'NotFound' }`, rethrows a 500.
  - `archiveInPlace('al/ảnh 1.jpg')` sends CopyObject with `Key: 'al/ảnh 1.jpg'`, `StorageClass: 'GLACIER_IR'`, `MetadataDirective: 'COPY'`, and `CopySource` equal to `'my-bucket/al/%E1%BA%A3nh%201.jpg'`.
  - `uploadFile(k, Buffer.alloc(10), 'image/jpeg', 'GLACIER_IR')` results in a PutObject with `StorageClass: 'GLACIER_IR'`, `ContentType: 'image/jpeg'` (small bodies go through a single PutObject in lib-storage).
  - `presignGet('al/ảnh 50%.jpg', 600, 'ảnh 50%.jpg')` returns a URL whose `response-content-disposition` query param decodes to `attachment; filename="_nh 50%.jpg"; filename*=UTF-8''%E1%BA%A3nh%2050%25.jpg` (adjust the ASCII-fallback expectation to whatever exact rule you implement, but assert both parts are present).
- [ ] **Step 2: Run** `npx vitest run tests/storage.test.ts` — FAIL.
- [ ] **Step 3: Implement** the methods; `npm i @aws-sdk/lib-storage`.
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS.
- [ ] **Step 5: Commit** `feat: storage listing with classes, archive in place, multipart upload, download presign`

---

### Task 3: Processor (lazy views, background queue, pending count)

**Files:**
- Create: `src/processor.ts`
- Test: `tests/processor.test.ts`

**Interfaces:**
- Consumes: Task 1 `makeThumb`, `makeView`, `isJpeg`, `viewKey`, `viewsPrefix`, `thumbsPrefix`; Task 2 `ObjectInfo`, `listObjects`, `exists`, `archiveInPlace`; existing `getBuffer`, `put`, `originalKey`, `albumPrefix`, `thumbKey`, `isImageFile`, `isSafeName`.
- Produces:
  ```ts
  export type ProcessorStorage = Pick<Storage, 'getBuffer' | 'put' | 'exists' | 'listObjects' | 'archiveInPlace'>;
  export class Processor {
    constructor(storage: ProcessorStorage, cfg: Config, concurrency = 2);
    /** JPG only. true = view exists or was just created; false = not a JPG, original missing or undecodable. Deduped per key. */
    ensureView(album: string, file: string): Promise<boolean>;
    /** Thumb (if missing) + view (JPG, if missing) from one download of the original, then archiveInPlace if JPG and STANDARD. */
    processPhoto(album: string, file: string): Promise<void>;
    /** Fire-and-forget: queue files (deduped against queued/in-flight), log errors, never throw. Returns number newly queued. */
    enqueue(album: string, files: string[]): number;
    /** JPG files in the album that are STANDARD or lack a view. Two listObjects calls (album prefix + views prefix). */
    pending(album: string): Promise<string[]>;
  }
  ```
  All image work (`ensureView` generation and `processPhoto`) shares one `pLimit(concurrency)`.

- [ ] **Step 1: Write failing tests** with an in-memory fake storage (pattern of `fakeStorage` in `tests/thumbs.test.ts`, extended with `exists`, `listObjects` returning `{key,size,storageClass}` and `archiveInPlace` that flips the stored class):
  - `ensureView('al','a.jpg')` with only the original → puts `_views/al/a.jpg` (`image/jpeg`), returns true; second call does not put again.
  - Two concurrent `ensureView` calls → exactly one `put` (Review Focus 5).
  - `ensureView('al','b.png')` → false, no reads.
  - `ensureView` on undecodable JPG → false, no put.
  - `processPhoto('al','a.jpg')` with STANDARD original → original fetched once, thumb + view put, `archiveInPlace('al/a.jpg')` called once.
  - `processPhoto` when original already `GLACIER_IR` and thumb + view exist → no `getBuffer` of the original, no put, no archive.
  - `processPhoto('al','b.png')` → thumb created if missing, no view, no archive (Review Focus 4).
  - `pending('al')` with `a.jpg` (GLACIER_IR + view), `c.jpg` (STANDARD + view), `d.jpg` (GLACIER_IR, no view), `b.png` (STANDARD) → `['c.jpg','d.jpg']`.
  - `enqueue('al',['a.jpg','a.jpg'])` returns 1; after the queue drains (expose nothing extra — await `vi.waitFor`) the work happened; a throwing `getBuffer` is logged and does not reject.
- [ ] **Step 2: Run** `npx vitest run tests/processor.test.ts` — FAIL.
- [ ] **Step 3: Implement** `src/processor.ts`. In-flight map keyed by view key (for `ensureView`) and by `album/file` (for `processPhoto`/queue), cleared in `finally`, same as `Thumbnailer`.
- [ ] **Step 4: Run** `npx vitest run` — PASS.
- [ ] **Step 5: Commit** `feat: processor for views, archiving and background queue`

---

### Task 4: Viewer routes, lightbox download button

**Files:**
- Modify: `src/app.ts`, `src/views.ts`, `public/gallery.js`, `public/style.css` (only if the new link needs a style), `src/server.ts`, `scripts/preview.ts`
- Test: `tests/app.test.ts`

**Interfaces:**
- Consumes: Task 3 `Processor.ensureView`; Task 2 `presignGet(key, expiresIn, downloadName)`; Task 1 `viewKey`, `isJpeg`.
- Produces: `Deps.processor: Pick<Processor, 'ensureView'>`; routes `GET /view/:album/:file`, `GET /download/:album/:file`; `/photo/:album/:file` behaves exactly like `/view`. Album grid items: `href` and `data-full` = `/view/...`, new `data-download` = `/download/...`.

- [ ] **Step 1: Write failing tests** in `tests/app.test.ts` (extend `makeDeps` with `ensureView` mock, default true):
  - `/view/al/a.jpg` as alice → 302 to the presigned URL of `_views/al/a.jpg`; `ensureView` called with `('al','a.jpg')`.
  - `/view/al/a.jpg` when `ensureView` resolves false → 302 to presigned original `al/a.jpg`.
  - `/view/al/b.png` → 302 to presigned original; `ensureView` not called.
  - `/photo/al/a.jpg` → same Location as `/view/al/a.jpg`.
  - `/download/al/a.jpg` → 302; `presignGet` called with `('al/a.jpg', 600, 'a.jpg')`.
  - `/view/<WEIRD>/<WEIRD_FILE>` and `/download/...` (encoded) → 302 with keys built from the decoded names (Review Focus 1).
  - `/view/secret/s.jpg` and `/download/secret/s.jpg` as alice → 404; unknown file → 404.
  - Album page HTML contains `data-full="/view/al/a.jpg"` and `data-download="/download/al/a.jpg"`.
- [ ] **Step 2: Run** `npx vitest run tests/app.test.ts` — FAIL.
- [ ] **Step 3: Implement** routes behind the existing `guard`. In `public/gallery.js`, rename the `lb-open` link text to `Tải ảnh gốc`, set its `href` from `data-download`, add the `download` attribute, drop `target="_blank"`. Wire `new Processor(storage, cfg)` in `src/server.ts`; give `scripts/preview.ts` a fake `ensureView` (returns false so the preview serves its in-memory originals) so `tsc` passes.
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS. Run `PORT=4321 npm run preview`, open an album, open the lightbox: image shows, "Tải ảnh gốc" points at `/download/...`.
- [ ] **Step 5: Commit** `feat: lightbox uses 2560px view, download button for originals`

---

### Task 5: Admin processing hook, pending count, delete views

**Files:**
- Modify: `src/admin/routes.ts`, `src/admin/views.ts`, `public/admin.js`, `src/app.ts` (pass processor into admin deps), `src/server.ts`, `scripts/preview.ts`
- Test: `tests/admin.test.ts`

**Interfaces:**
- Consumes: Task 3 `Processor.enqueue`, `Processor.pending`; Task 1 `viewKey`, `viewsPrefix`.
- Produces: `AdminDeps.processor: Pick<Processor, 'enqueue' | 'pending'>`; `POST /admin/api/albums/:album/process` body `{ files?: string[] }` → `202 { queued: number }`; `adminAlbumPage(email, album, viewers, files, banner, pending: number)`.

- [ ] **Step 1: Write failing tests** in `tests/admin.test.ts` (same-origin JSON requests like existing tests):
  - `POST .../process` `{ files: ['a.jpg'] }` → 202 `{ queued: 1 }`, `enqueue('al', ['a.jpg'])`.
  - `{ files: ['nope.jpg'] }` (not in album) → 400 `{ error: 'Danh sách file không hợp lệ' }`, nothing queued.
  - `{}` → enqueues the result of `pending('al')`.
  - Non-admin → 404; wrong Origin → 403 (existing middleware, one assertion each).
  - Delete photo `a.jpg` → `deleteKeys` receives original, thumb **and** `_views/al/a.jpg`.
  - Delete album → `deletePrefix` also called with `_views/al/`.
  - Admin album page with `pending` = 3 shows `3 ảnh chưa xử lý` and a `Xử lý ngay` button (`id="process-pending"`); with 0 shows neither.
- [ ] **Step 2: Run** `npx vitest run tests/admin.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `/process` uses `requireAdmin` + `requireSameOrigin` but not `writeGate` (it does not touch `access.yaml`). In `public/admin.js`: track names of successful uploads; in `settle()`, before `/refresh`, call `api('POST', base + '/process', { files: succeededNames })` (do not block reload on its result beyond the request). Wire the `Xử lý ngay` button to `POST /process` `{}` then show `Đã xếp hàng N ảnh` via `showMessage`.
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS. Check the admin album page in `npm run preview`.
- [ ] **Step 5: Commit** `feat: process uploaded photos (view + archive), pending counter, delete views`

---

### Task 6: Laptop import CLI

**Files:**
- Create: `src/importer.ts`, `scripts/import.ts`
- Modify: `package.json` (`"import": "tsx scripts/import.ts"`)
- Test: `tests/importer.test.ts`

**Interfaces:**
- Consumes: Task 1 renditions + keys; Task 2 `listObjects`, `uploadFile`, `archiveInPlace`; existing `put`, `createAlbumMarker`, `listAlbums`, `isAlbumName`, `isSafeName`, `originalKey`.
- Produces:
  ```ts
  export interface ImportSummary { uploaded: number; archived: number; viewsOrThumbs: number; skipped: number; conflicts: string[]; failed: string[] }
  export type ImportStorage = Pick<Storage, 'listAlbums' | 'listObjects' | 'uploadFile' | 'archiveInPlace' | 'put' | 'createAlbumMarker'>;
  export function importFolder(opts: {
    dir: string; album: string; storage: ImportStorage; cfg: Config;
    readFile?: (p: string) => Promise<Buffer>; listDir?: (dir: string) => Promise<string[]>;
    concurrency?: number; log?: (line: string) => void;
  }): Promise<ImportSummary>;
  ```

Behaviour (from spec): only `.jpg/.jpeg` directly in `dir`; invalid names (`!isSafeName` or key contains `${`) go to `failed`; album must pass `isAlbumName` and not contain `${` (throw otherwise); create album marker if missing; one `listObjects` each for album prefix, views prefix, thumbs prefix up front; per file: original missing → `uploadFile(..., 'image/jpeg', 'GLACIER_IR')`; present with same size and `STANDARD` → `archiveInPlace`; present with different size → `conflicts`, nothing else for that file; view/thumb missing → render from the local buffer and `put` (`image/jpeg` / `image/webp`). Local file is read only when something needs it. Default concurrency 3. Log one line per file action and a final summary.

- [ ] **Step 1: Write failing tests** with fake `listDir`/`readFile` and an in-memory `ImportStorage`:
  - Fresh album, `a.jpg`, `B.JPEG`, `c.png`, `notes.txt` → album marker created; 2 originals uploaded with `GLACIER_IR`; 2 views + 2 thumbs put; `c.png` and `notes.txt` ignored; `uploaded === 2`.
  - Re-run on the same state → no uploads, no puts, no reads; `skipped === 2` (Review Focus 2).
  - Original present (same size, `GLACIER_IR`), view missing → only the view put, original not uploaded (Review Focus 2).
  - Original present, same size, `STANDARD` → `archiveInPlace` once, `archived === 1`.
  - Original present with a different size → `conflicts` contains `a.jpg`; no upload, no put, no archive for it (Review Focus 3).
  - A file whose `readFile` rejects → listed in `failed`, others still processed.
  - Album `_x` or `a${b}` → throws before any storage call.
- [ ] **Step 2: Run** `npx vitest run tests/importer.test.ts` — FAIL.
- [ ] **Step 3: Implement** `src/importer.ts` (p-limit). `scripts/import.ts`: parse `<dir> <album>`, print usage and exit 2 if missing; config via `loadConfig({ ...process.env, NODE_ENV: undefined, DEV_USER_EMAIL: process.env.DEV_USER_EMAIL || 'import@localhost' })` (only storage fields are used; comment why); exit code 1 when `conflicts` or `failed` is non-empty.
- [ ] **Step 4: Run** `npx vitest run && npx tsc --noEmit` — PASS. Smoke: `npm run import` with no args prints usage and exits 2.
- [ ] **Step 5: Commit** `feat: laptop import CLI (local renditions, originals straight to Glacier IR)`

---

### Task 7: README and AWS setup docs

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Update README** (Vietnamese, existing tone):
  - S3 layout block: add `_views/<album>/<file>` and note originals (JPG) are in `GLACIER_IR`.
  - New section "Đưa nhiều ảnh lên (import từ máy)": `.env` with `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_BUCKET`, optional `S3_ROOT_PREFIX`; command `node --env-file=.env --import tsx scripts/import.ts <thư-mục> <album>` (or `npm run import -- <thư-mục> <album>` with env exported); re-run is safe; conflicts are never overwritten; time estimate (~6 h at 20 Mbps for 50 GB).
  - IAM policy: add `"s3:AbortMultipartUpload"` to the Put/Delete statement.
  - Lifecycle rule steps (S3 console → Management → Lifecycle rule, whole bucket, "Delete expired object delete markers or incomplete multipart uploads" → incomplete multipart uploads after 7 days).
  - Cost note: Glacier IR ~1/5 Standard, retrieval fee per GB on download, 90-day minimum.
  - Admin: "Xử lý ngay" button.
- [ ] **Step 2: Verify** `npx vitest run && npx tsc --noEmit` still PASS (no code change).
- [ ] **Step 3: Commit** `docs: import CLI, Glacier IR originals, IAM and lifecycle setup`
