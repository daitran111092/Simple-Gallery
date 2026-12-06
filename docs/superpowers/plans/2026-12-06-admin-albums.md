# Gallery Admin Screen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admin-only screens to create albums, upload photos browser→S3 via presigned POST, manage per-album viewers (written back to `access.yaml` with conditional writes), and delete photos/albums.

**Architecture:** Extends the existing Hono app. New `src/admin/` module (routes + views) mounted at `/admin` behind the existing JWT middleware plus an admin guard and CSRF check. Storage gains write/delete/presign-POST/cache-invalidation methods; access policy gains pure edit functions, YAML serialization, and a tri-state read with ETag; a `PolicyEditor` does read-modify-conditional-write. Client logic in vanilla `public/admin.js`.

**Tech Stack:** existing (Node 22, TS ESM, Hono, AWS SDK v3, yaml, vitest, aws-sdk-client-mock) + `@aws-sdk/s3-presigned-post`.

**Spec:** `docs/superpowers/specs/2026-12-06-admin-albums-design.md` (builds on `docs/superpowers/specs/2026-12-06-s3-gallery-design.md`)

## Global Constraints

- Admin = email in `admins:` of a valid `access.yaml`; if missing/invalid → `ADMIN_EMAILS`. Non-admin on any `/admin*` page or API → **404** with `notFoundPage()` (same as unknown page), no S3 call.
- Mutating APIs (POST/DELETE) require `Content-Type: application/json` and `Origin` exactly equal to `cfg.publicOrigin`; else **403** `{ "error": "Forbidden" }`. If `publicOrigin` is unset → 403 for all writes.
- `PUBLIC_ORIGIN` env: trimmed, trailing `/` stripped; required for writes in production; when `DEV_USER_EMAIL` set and unset → `http://localhost:<PORT>`.
- If `access.yaml` is invalid → every admin write returns **409** `{ "error": "access.yaml đang lỗi — sửa file trên S3 trước" }`; nothing is written.
- Conflicting policy write (S3 412 or 409) → **409** `{ "error": "Dữ liệu vừa thay đổi, tải lại trang" }`.
- Missing `access.yaml` on first policy write → created with `IfNoneMatch: '*'`, `admins:` seeded from `ADMIN_EMAILS`.
- Album name: `isAlbumName` and length ≤ 100; must not already exist. Marker object key `<root><album>/`, empty body.
- Upload: `isSafeName(name) && isImageFile(name)`; size 1..31457280 (30 MB); `type` starts with `image/`; not in a **fresh** listing; ≤ 50 files per request; presigned POST conditions exact key, `content-length-range 1 31457280`, `Content-Type` equal to declared type; expires 600 s. Client uploads 3 at a time.
- Email: trimmed, lower-cased, matches `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`.
- Album delete requires body `{ confirm: <album> }` exactly; order: remove grants → delete `<root><album>/` and `<root>_thumbs/<album>/` (DeleteObjects batches ≤ 1000) → invalidate caches.
- Photo delete removes original and `thumbKey` then invalidates the album listing.
- Policy serialization: `admins` (sorted) then `users` (emails sorted, album lists in insertion order), all album names as strings; users with empty lists removed.
- All responses keep `Cache-Control: private, no-store` (existing global middleware).
- UI copy Vietnamese; error JSON shape `{ "error": string }`.
- AWS S3 only.

## Review Focus

1. A granted non-admin viewer hitting every `/admin` page and API (incl. uploads, deletes) → 404 and zero storage/editor calls. (Task 3, 4, 5 tests)
2. `access.yaml` changed by hand between read and write → 409, file not overwritten. (Task 2 test)
3. Album/file names with Vietnamese, spaces, `#`, `+`, `%` through create, grant, upload, delete → exact S3 keys / policy entries. (Task 3, 4, 5 tests)
4. Upload batch mixing valid, duplicate, `.heic`, 31 MB, `../x.jpg`, `type: text/plain` → per-file errors, presign only for valid ones. (Task 5 test)
5. Deleting an album with 2,500 objects + thumbs → all deleted in ≤1000 batches, `_config/` untouched. (Task 1 test)

## File Structure

```
src/config.ts              + publicOrigin
src/cache.ts               memo/memoBy gain .invalidate()
src/storage.ts             + write/delete/presign POST/fresh listing/invalidation
src/access.ts              + isAdmin, viewersOf, grant/revoke/removeAlbum, serializePolicy, PolicyStore tri-state
src/policy-editor.ts       NEW: read-modify-conditional-write
src/admin/routes.ts        NEW: /admin pages + /admin/api/*
src/admin/views.ts         NEW: admin pages
src/app.ts                 mount admin, header link
src/views.ts               layout gains admin link + optional extra script
src/server.ts              wire PolicyEditor
public/admin.js            NEW
public/style.css           admin styles
README.md, .env.example    IAM/CORS/PUBLIC_ORIGIN
tests/*.test.ts
```

---

### Task 1: Config, cache invalidation, storage write methods

**Files:**
- Modify: `src/config.ts`, `src/cache.ts`, `src/storage.ts`, `package.json` (add `@aws-sdk/s3-presigned-post`)
- Test: `tests/config.test.ts`, `tests/cache.test.ts`, `tests/storage.test.ts`

**Interfaces:**
- Produces:
  - `Config.publicOrigin?: string`
  - `memoBy` return type `((k: string) => Promise<T>) & { invalidate(k?: string): void }` (no arg = clear all); `memo` return type `(() => Promise<T>) & { invalidate(): void }`.
  - `Storage` additions:
    - `invalidateAlbums(): void`, `invalidateImages(album: string): void`
    - `listImagesFresh(album: string): Promise<string[]>` — uncached, same filtering/sort as `listImages`
    - `readTextWithEtag(key: string): Promise<{ text: string; etag: string } | null>`
    - `putConditional(key: string, body: string, contentType: string, cond: { ifMatch: string } | { ifNoneMatch: '*' }): Promise<'ok' | 'conflict'>` — `'conflict'` on S3 status 412 or 409; other errors throw
    - `createAlbumMarker(album: string): Promise<void>` — `PutObject` key `albumPrefix(cfg, album)`, empty body
    - `deleteKeys(keys: string[]): Promise<void>` — `DeleteObjects` in chunks of 1000; throws if the response lists `Errors`
    - `deletePrefix(prefix: string): Promise<number>` — lists **without** delimiter (all pages) then `deleteKeys`; returns count
    - `presignUpload(key: string, contentType: string): Promise<{ url: string; fields: Record<string, string> }>` — `createPresignedPost` with `Conditions: [['content-length-range', 1, 31457280], ['eq', '$Content-Type', contentType]]`, `Fields: { 'Content-Type': contentType }`, `Expires: 600`

- [ ] **Step 1: Write failing tests**
  - config: `PUBLIC_ORIGIN=" https://g.example.com/ "` → `"https://g.example.com"`; unset with `DEV_USER_EMAIL` and `PORT=4000` → `"http://localhost:4000"`; unset without dev → `undefined`.
  - cache: `memo` invalidate → next call re-fetches; `memoBy` invalidate('a') re-fetches only `a`; invalidate() clears all.
  - storage (aws-sdk-client-mock):
    - `listImages('al')` twice → 1 list round; `invalidateImages('al')` → next call lists again; `listImagesFresh` always lists.
    - `readTextWithEtag` returns `{ text, etag: '"abc"' }` from `GetObject` `ETag`; `NoSuchKey` → `null`.
    - `putConditional(..., { ifMatch: '"abc"' })` sends `IfMatch: '"abc"'`; `{ ifNoneMatch: '*' }` sends `IfNoneMatch: '*'`; mock rejecting with `$metadata.httpStatusCode` 412 → `'conflict'`; 409 → `'conflict'`; 500 → throws.
    - `createAlbumMarker('Đà Lạt #1')` with root `p/` → `PutObject` Key `p/Đà Lạt #1/`.
    - `deletePrefix('p/al/')` over 2,500 keys in 3 pages → `DeleteObjects` called 3 times (1000, 1000, 500), no `Delimiter` on list; returns 2500. `DeleteObjects` response with `Errors: [{Key:'x'}]` → throws.
    - `presignUpload('p/al/a.jpg','image/jpeg')` (static fake creds) → `url` contains bucket, `fields.key === 'p/al/a.jpg'`, `fields['Content-Type'] === 'image/jpeg'`, `fields.Policy` base64 JSON decodes to conditions including `["content-length-range",1,31457280]`.
- [ ] **Step 2:** `npx vitest run tests/config.test.ts tests/cache.test.ts tests/storage.test.ts` → FAIL.
- [ ] **Step 3:** Implement; `npm i @aws-sdk/s3-presigned-post`.
- [ ] **Step 4:** Full suite + `npx tsc --noEmit` → PASS.
- [ ] **Step 5:** Commit `feat: storage write/delete/presign and cache invalidation`.

### Task 2: Policy editing

**Files:**
- Modify: `src/access.ts`, `src/server.ts`
- Create: `src/policy-editor.ts`
- Test: `tests/access.test.ts`, `tests/policy-editor.test.ts`

**Interfaces:**
- Consumes: `Storage.readTextWithEtag`, `Storage.putConditional` (Task 1); `memo` with `invalidate`.
- Produces in `src/access.ts`:
  - `isAdmin(policy: Policy | null, email: string, fallbackAdmins: string[]): boolean`
  - `viewersOf(policy: Policy | null, album: string): string[]` — sorted emails whose grants include album (admins not included)
  - `grantViewer(p: Policy, email: string, album: string): Policy`, `revokeViewer(p: Policy, email: string, album: string): Policy`, `removeAlbum(p: Policy, album: string): Policy` — return new Policy, never mutate input; users with empty sets dropped
  - `serializePolicy(p: Policy): string` (per Global Constraints; must round-trip through `parsePolicy`)
  - `type PolicyRead = { state: 'missing' } | { state: 'invalid'; etag: string } | { state: 'ok'; policy: Policy; etag: string }`
  - `PolicyStore` constructor becomes `(readTextWithEtag: (key: string) => Promise<{ text: string; etag: string } | null>, key: string, ttlMs = 60_000)`; keeps `get(): Promise<Policy | null>` (cached); adds `readForWrite(): Promise<PolicyRead>` (uncached) and `invalidate(): void`.
- Produces in `src/policy-editor.ts`:
  - `type EditResult = 'ok' | 'unchanged' | 'conflict' | 'invalid'`
  - `class PolicyEditor { constructor(store: Pick<PolicyStore, 'readForWrite' | 'invalidate'>, put: Storage['putConditional'], key: string, fallbackAdmins: string[]); update(mutate: (p: Policy) => Policy): Promise<EditResult> }` — missing → base `{ admins: fallbackAdmins, users: {} }`, write with `IfNoneMatch '*'`; invalid → `'invalid'` (no write); ok → write with `IfMatch etag`; if serialized output equals serialized input → `'unchanged'` (no write); after `'ok'` call `store.invalidate()`.
- `server.ts`: pass `(k) => storage.readTextWithEtag(k)` to `PolicyStore`; construct `PolicyEditor(policies, (...a) => storage.putConditional(...a), accessKey(cfg), cfg.adminEmails)`.

- [ ] **Step 1: Write failing tests**
  - `serializePolicy` round-trip: policy with album names `2025`, `2025.10`, `true`, `null`, `Đà Lạt #1` → `parsePolicy(serializePolicy(p))` has identical sets; output lists `admins` before `users`, emails sorted.
  - `grantViewer(p,'Bob@X.com','al')` → users has `bob@x.com` → {al}; input `p` unchanged; `revokeViewer` last album → user removed; `removeAlbum` strips album from all users and drops emptied users.
  - `viewersOf` sorted; `isAdmin(null, 'A@x.com', ['a@x.com'])` true; valid policy ignores fallback.
  - `PolicyStore.readForWrite`: null → `{state:'missing'}`; bad YAML → `{state:'invalid', etag}`; good → `{state:'ok', policy, etag}`; `invalidate()` makes `get()` re-read.
  - `PolicyEditor.update`:
    - ok path: put called with `{ ifMatch: etag }`, body parses to mutated policy, `invalidate` called, returns `'ok'`.
    - put returns `'conflict'` → `'conflict'`, no invalidate (Review Focus 2).
    - invalid → `'invalid'`, put never called.
    - missing → put with `{ ifNoneMatch: '*' }`, body's admins = fallback admins.
    - mutate returns equivalent policy → `'unchanged'`, no put.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; update existing `PolicyStore` tests/fakes to the new constructor.
- [ ] **Step 4:** Full suite + tsc → PASS.
- [ ] **Step 5:** Commit `feat: policy edit functions and conditional policy writer`.

### Task 3: Admin guard, CSRF, album list, create album

**Files:**
- Create: `src/admin/routes.ts`, `src/admin/views.ts`
- Modify: `src/app.ts`, `src/views.ts`, `src/server.ts`
- Test: `tests/admin.test.ts`, `tests/app.test.ts` (fakes updated)

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `interface AdminDeps { cfg: Config; storage: Pick<Storage, 'listAlbums' | 'listImages' | 'listImagesFresh' | 'invalidateAlbums' | 'invalidateImages' | 'createAlbumMarker' | 'deleteKeys' | 'deletePrefix' | 'presignUpload'>; policies: { get(): Promise<Policy | null>; readForWrite(): Promise<PolicyRead> }; editor: { update(m: (p: Policy) => Policy): Promise<EditResult> } }`
  - `adminRoutes(deps: AdminDeps): Hono<Env>` where `Env = { Variables: { email: string } }`; mounted in `createApp` via `app.route('/admin', adminRoutes(...))` after `authMiddleware`.
  - `Deps` (app.ts) gains `admin: Omit<AdminDeps, 'cfg'>`; `createApp` passes `cfg`.
  - Internal helpers in routes.ts (one each, reused by later tasks): `requireAdmin` middleware (404 via `notFoundPage`), `requireSameOrigin` middleware for non-GET (403 JSON), `writeGate(c)` returning a 409 response when `policies.readForWrite()` is `invalid` else null, `adminAlbum(album)` returning true iff `isAlbumName(album)` and in `listAlbums()`.
  - `views.ts`: `layout` gets `opts: { admin?: boolean; script?: string }` — admin shows `<a href="/admin">Quản lý</a>` in header; `script` adds a second deferred script. `albumListPage(email, albums, admin = false)` and `albumPage(email, album, files, admin = false)`; app passes `isAdmin(...)`.
  - `src/admin/views.ts`: `adminListPage(email: string, rows: { album: string; photos: number; viewers: number }[], banner: string | null): HtmlEscapedString` (includes create form `#create-album`, loads `/static/admin.js`).
  - Routes: `GET /admin` (rows from `listAlbums` + `listImages` + `viewersOf`; banner when policy invalid: "access.yaml đang lỗi — sửa file trên S3 trước", or when `publicOrigin` unset: "Chưa cấu hình PUBLIC_ORIGIN — không thể chỉnh sửa"); `POST /admin/api/albums` `{ name }` → 400 `{ error: "Tên album không hợp lệ" }` / 409 `{ error: "Album đã tồn tại" }` / 201 `{ album }` after `createAlbumMarker` + `invalidateAlbums`.

- [ ] **Step 1: Write failing tests** (fake deps; `verify` maps `t-admin`→admin email in policy, `t-alice`→granted viewer; mutating requests send `Origin: https://g.example.com`, `Content-Type: application/json`, cfg.publicOrigin = that):
  - alice: `GET /admin`, `POST /admin/api/albums` → 404; storage/editor spies not called (Review Focus 1).
  - admin: `GET /admin` lists rows with counts; header has `Quản lý`; alice's `/` has no `Quản lý`.
  - CSRF: missing Origin, `Origin: https://evil.com`, `Content-Type: text/plain`, `publicOrigin` undefined → 403 and `createAlbumMarker` not called.
  - create: `{name:'Đà Lạt #1'}` → 201, marker called with exact name, `invalidateAlbums` called (Review Focus 3); `_x`, `a/b`, `..`, 101 chars, `''` → 400; existing name → 409; policy invalid → 409 with the access.yaml message.
  - Existing app tests still pass with updated fakes.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Full suite + tsc → PASS.
- [ ] **Step 5:** Commit `feat: admin guard, CSRF check, album list and create`.

### Task 4: Album admin page — viewers, delete photo, delete album

**Files:**
- Modify: `src/admin/routes.ts`, `src/admin/views.ts`
- Test: `tests/admin.test.ts`

**Interfaces:**
- Consumes: Task 3 helpers; `grantViewer`, `revokeViewer`, `removeAlbum`, `viewersOf`; `thumbKey`, `originalKey`, `albumPrefix`.
- Produces:
  - `adminAlbumPage(email: string, album: string, viewers: string[], files: string[], banner: string | null): HtmlEscapedString` — sections with ids `#viewers` (list + form), `#upload` (drop zone, `data-album`), `#photos` (grid; each item `data-file`, `<img src=/thumb/...>`, delete button), `#danger` (delete album button). Uses encoded paths like v1 views.
  - Routes (all behind `requireAdmin`; mutating behind `requireSameOrigin` + `writeGate`; unknown album → 404 JSON `{ error: "Không tìm thấy album" }` for APIs, notFoundPage for pages):
    - `GET /admin/a/:album`
    - `POST /admin/api/albums/:album/viewers` `{ email }` → 400 `{ error: "Email không hợp lệ" }` / 409 conflict / 200 `{ viewers }`
    - `DELETE /admin/api/albums/:album/viewers/:email` → 200 `{ viewers }`
    - `DELETE /admin/api/albums/:album/photos/:file` → file must be in `listImages(album)` else 404; `deleteKeys([originalKey, thumbKey])`, `invalidateImages(album)` → 200 `{}`
    - `DELETE /admin/api/albums/:album` `{ confirm }` → mismatch 400 `{ error: "Tên xác nhận không khớp" }`; `editor.update(p => removeAlbum(p, album))` (`'conflict'` → 409, `'invalid'` → 409); then `deletePrefix(albumPrefix)` and `deletePrefix(<root>_thumbs/<album>/)`; `invalidateAlbums()`, `invalidateImages(album)` → 200 `{}`
  - `'conflict'` maps to 409 "Dữ liệu vừa thay đổi, tải lại trang"; `'unchanged'` is success.

- [ ] **Step 1: Write failing tests:**
  - alice on every route above → 404, no spies called (Review Focus 1).
  - add viewer `' Bob@X.com '` to `Đà Lạt #1` → editor mutation yields bob → {Đà Lạt #1}; response viewers sorted; bad email `bob@` → 400; editor `'conflict'` → 409 message.
  - remove viewer with encoded email in path → mutation removes it.
  - delete photo `ảnh 50%.jpg` → `deleteKeys` got exact original + thumb keys; file not in album → 404, no delete.
  - delete album: confirm mismatch → 400, nothing called; success → call order `editor.update` → `deletePrefix(album)` → `deletePrefix(thumbs)` (assert via shared call log); editor `'conflict'` → 409 and `deletePrefix` never called; prefixes never equal or start with `<root>_config/`.
  - album page renders viewers, photos with encoded thumb URLs, banner when invalid.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Full suite + tsc → PASS.
- [ ] **Step 5:** Commit `feat: manage viewers and delete photos/albums`.

### Task 5: Upload API

**Files:**
- Modify: `src/admin/routes.ts`
- Test: `tests/admin.test.ts`

**Interfaces:**
- Consumes: `presignUpload`, `listImagesFresh`, `invalidateImages`, `invalidateAlbums`, `originalKey`.
- Produces:
  - `POST /admin/api/albums/:album/uploads` `{ files: { name: string; size: number; type: string }[] }` → 400 if not an array, empty, or > 50; else 200 `{ results: ({ name; ok: true; url; fields } | { name; ok: false; error })[] }` in input order. Per-file errors (Vietnamese): `"Tên file không hợp lệ"` (unsafe), `"Không phải ảnh được hỗ trợ"` (extension or type), `"Ảnh lớn hơn 30 MB"`, `"File rỗng"`, `"Đã tồn tại"` (in fresh listing or duplicated within the batch).
  - `POST /admin/api/albums/:album/refresh` → `invalidateImages(album)`, `invalidateAlbums()` → 200 `{}`.

- [ ] **Step 1: Write failing tests:**
  - batch `[ok.jpg (image/jpeg, 1MB), dup.jpg (exists), a.heic, big.jpg (31457281), '../x.jpg', note.jpg (text/plain), empty.jpg (size 0), ok.jpg again]` → only first gets `ok:true`; each other has the listed error; `presignUpload` called once with `originalKey(cfg, album, 'ok.jpg')`, `'image/jpeg'`; `listImagesFresh` used, not `listImages` (Review Focus 4).
  - Vietnamese file `ảnh 50%.jpg` in album `Đà Lạt #1` → presign key exact (Review Focus 3).
  - 51 files → 400; alice → 404; CSRF failure → 403; invalid policy → 409.
  - refresh → both invalidations called.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Full suite + tsc → PASS.
- [ ] **Step 5:** Commit `feat: presigned direct-to-S3 upload API`.

### Task 6: Admin client JS, styles, docs

**Files:**
- Create: `public/admin.js`
- Modify: `public/style.css`, `README.md`, `.env.example`

**Interfaces:**
- Consumes: markup ids/attributes from Tasks 3–4; API contracts from Tasks 3–5.

- [ ] **Step 1:** `admin.js` (vanilla, deferred, no deps): `api(method, url, body)` helper always sending `Content-Type: application/json` and JSON body (`{}` for DELETE), showing `error` text in a page-level message area; create album form → navigate to `/admin/a/<encoded>`; add/remove viewer → re-render list from response; delete photo → `confirm('Xóa ảnh này?')` then remove tile; delete album → `prompt('Gõ tên album để xác nhận xóa')` must equal album, then go to `/admin`; upload: drag-drop + file input (`multiple`, `accept="image/*"`), request presign in batches of ≤50, upload with `XMLHttpRequest` + `FormData` (all `fields` first, then `file`) 3 concurrent, per-file progress bar and status (error text from API or "Lỗi upload" + `Thử lại` button), after all settle call refresh then reload the photo grid (simple `location.reload()` acceptable).
- [ ] **Step 2:** Styles for admin tables, forms, drop zone (highlight on dragover), progress bars, danger zone; reuse existing CSS variables.
- [ ] **Step 3: Verify** with a jsdom script in `/tmp` (not committed): stub `fetch`/`XMLHttpRequest`; create album posts `{name}` with JSON header and navigates; upload of 5 files makes ≤3 concurrent XHRs, sends fields before file, calls refresh once at the end; failed XHR shows `Thử lại`. `node --check public/admin.js`; full vitest suite still passes.
- [ ] **Step 4:** README (Vietnamese): new "Quản lý album" section (what admins can do; admin list still edited in file); `PUBLIC_ORIGIN` in env table; IAM policy updated to `s3:PutObject` + `s3:DeleteObject` on `arn:aws:s3:::BUCKET/ROOT*` (keep ListBucket and GetObject); bucket CORS JSON from the spec with `<PUBLIC_ORIGIN>`; note that editing in the web rewrites `access.yaml` and drops comments. `.env.example` adds `PUBLIC_ORIGIN=`.
- [ ] **Step 5:** Commit `feat: admin client, styles and docs`.
