# Gallery Admin Screen — Design

Date: 2026-12-06
Status: Draft for approval
Builds on: `docs/superpowers/specs/2026-12-06-s3-gallery-design.md` (the shipped v1)

## Intent

The owner wants to manage the gallery from the web instead of the S3 Console and
hand-editing `access.yaml`: create albums, upload photos into them, choose who may
view each album, and delete photos or whole albums. Only admins may do any of this.

## Goals

- Admin-only screens to: create an album, upload many photos at once, add/remove
  viewer emails per album, delete a photo, delete an album.
- Uploads go **browser → S3 directly** (presigned POST); photo bytes never pass
  through Railway.
- Permission edits are written back to `access.yaml` on S3 and take effect
  immediately.
- Never lose a concurrent/manual edit to `access.yaml` (conditional writes).

## Non-goals

- Editing the admin list from the web (stays in `access.yaml` by hand, so an admin
  can't lock themselves out).
- Renaming albums or photos; moving photos between albums.
- Nested albums (still one level).
- Image processing on upload (thumbnails stay lazy, as in v1).
- Multi-instance consistency (Railway runs one instance; caches are in-process).

## Anti-goals

- A non-admin reaching any admin page, API, or upload URL.
- An upload URL usable for any key other than the one file it was issued for, or
  for non-images / oversized files.
- Silently overwriting a manual edit of `access.yaml`.
- Losing the comments/structure of `access.yaml` is accepted (see Approaches); losing
  its *data* is not.

## Approaches considered (owner picked 1)

1. **App rewrites `access.yaml` on S3 with conditional writes** (chosen). No new
   infra; manual editing still possible. Writes use S3 `If-Match: <ETag>` (or
   `If-None-Match: *` when the file doesn't exist yet); a mismatch (HTTP 412) means
   someone changed the file → the UI says "Dữ liệu vừa thay đổi, tải lại trang".
   Cost: rewriting drops YAML comments; whole-file rewrite per change (fine for one
   admin).
2. Railway Postgres for permissions — robust for many editors, but a new service,
   backups, and a migration. Overkill for one admin.
3. One permission file per album — no cross-album conflicts, but permissions are
   scattered and "what can alice see" needs reading every file.

Uploads: only one sensible way — presigned POST (supports exact key, size range and
content-type conditions); presigned PUT can't enforce a size limit.

## Who is an admin

Same rule as v1 viewing: emails in `admins:` of a valid `access.yaml`; if the file
is missing/invalid, `ADMIN_EMAILS`. All admin routes and APIs return the same 404 as
an unknown page for non-admins (no existence leak).

## Screens

```
/admin
┌──────────────────────────────────────────────┐
│ Quản lý album                [+ Tạo album]   │
├──────────────────────────────────────────────┤
│ wedding-2025    120 ảnh   3 người xem   ›    │
│ dalat-trip       85 ảnh   1 người xem   ›    │
└──────────────────────────────────────────────┘

/admin/a/:album
┌──────────────────────────────────────────────┐
│ wedding-2025                    [Xem album]  │
│ Người được xem                               │
│  alice@gmail.com   [x]                       │
│  [ email...            ] [Thêm]              │
│ Upload ảnh                                   │
│  ┌ Kéo thả ảnh vào đây hoặc bấm để chọn ┐    │
│  IMG_001.jpg ███████░░ 70%   [Thử lại]       │
│ Ảnh (120)                                    │
│  [thumb][thumb][thumb] … each with [Xóa]     │
│ Vùng nguy hiểm: [Xóa album]                  │
└──────────────────────────────────────────────┘
```

- Header shows a "Quản lý" link for admins only.
- "Tạo album": a name field; on success go to `/admin/a/:album`.
- Viewers: list of emails granted this album; remove (x) and add.
- Photos grid: thumbnails (existing `/thumb` route) with a delete button each
  (confirm dialog).
- "Xóa album": confirm dialog requiring the album name to be typed exactly.
- Server-rendered pages + a vanilla `public/admin.js` for create/grant/upload/delete
  (same style as v1; no SPA framework).
- If `access.yaml` is invalid: a red banner "access.yaml đang lỗi — sửa file trên S3
  trước" and every write action disabled (server refuses too).

## Behaviour

### Create album
- Name must pass `isAlbumName` (no `/`, `\`, control chars, not `.`/`..`, not
  starting with `_` or `.`), max 100 chars, and not already exist (case-sensitive
  match against `listAlbums`).
- Creates a zero-byte marker object `<root><album>/` so the empty album appears in
  `listAlbums` (CommonPrefixes). `listImages` already ignores it (empty name).
- Invalidate the album-list cache.

### Upload
1. Browser asks `POST /admin/api/albums/:album/uploads` with `{ files: [{ name,
   size, type }] }` (batch, up to 50 per request).
2. Server, per file: album exists; `isSafeName(name) && isImageFile(name)`; size
   ≤ **30 MB**; type starts with `image/`; file not already in the album (duplicates
   are rejected with reason "đã tồn tại" — no overwrite, so no stale thumbnails).
   Returns per-file either a presigned POST `{ url, fields }` or an error reason.
3. Presigned POST conditions: exact `key = <root><album>/<name>`,
   `content-length-range 1..31457280`, `Content-Type` equal to the declared type;
   expires in **10 minutes**.
4. Browser uploads directly to S3 with `FormData` + `XMLHttpRequest` (progress bar),
   **3 files at a time**, retry button on failure.
5. After the batch finishes, browser calls `POST /admin/api/albums/:album/refresh` →
   invalidate that album's listing cache (and album list), so the photos show
   immediately. Thumbnails generate lazily on first view, as in v1.

### Viewers (grants)
- `POST /admin/api/albums/:album/viewers` `{ email }` add;
  `DELETE /admin/api/albums/:album/viewers/:email` remove.
- Email: trimmed, lower-cased, must match a simple `x@y.z` pattern.
- Read-modify-write of `access.yaml`: read text + ETag → parse → modify `users` map
  (users whose list becomes empty are removed) → serialize → `PutObject` with
  `If-Match: <etag>`. 412 → respond 409 with the "tải lại" message.
- If the file doesn't exist (v1 fallback mode): create it with `If-None-Match: *`,
  seeding `admins:` from `ADMIN_EMAILS` (otherwise the new valid file would drop
  every admin).
- If the file exists but is invalid: refuse (409, banner message). Never overwrite.
- After a successful write: invalidate the `PolicyStore` cache.
- Serialization: `admins` then `users`, emails sorted, album lists in insertion
  order; integer-looking album names are written quoted (the yaml library does
  this when values are strings).

### Delete photo
- `DELETE /admin/api/albums/:album/photos/:file` — guard (album exists, file in
  `listImages`) → `DeleteObjects` for the original and its thumbnail → invalidate
  the album's listing cache.

### Delete album
- `DELETE /admin/api/albums/:album` with body `{ confirm: "<album>" }` (must equal).
- Order (fail-safe): 1) remove the album from every user in `access.yaml`
  (conditional write as above; skipped if no one has it), 2) list and
  `DeleteObjects` (batches of 1000) everything under `<root><album>/` (including the
  marker and any stray sub-keys) and `<root>_thumbs/<album>/`, 3) invalidate caches.
- If step 2 fails midway the album may remain partially, but with no grants
  (fail-closed); retrying the delete finishes it.

## Security

- Every `/admin*` page and `/admin/api/*` call: authenticated (existing JWT
  middleware) **and** admin, else 404.
- CSRF: all mutating APIs require `Content-Type: application/json` and an `Origin`
  header exactly equal to the configured public origin; otherwise 403. (CF Access
  cookies are sent on cross-site requests in some configurations.) The `Host` header
  isn't trusted for this because behind Cloudflare → Railway it may be the Railway
  hostname.
- New env `PUBLIC_ORIGIN` (e.g. `https://gallery.example.com`, no trailing slash):
  required in production for admin writes (if unset, admin write APIs return 403 and
  the admin page shows a banner; viewing still works). In dev (`DEV_USER_EMAIL` set)
  it defaults to `http://localhost:<PORT>`. The same value goes into the bucket CORS
  `AllowedOrigins`.
- All responses keep v1's `Cache-Control: private, no-store`.
- Album/file names validated with the existing helpers before any S3 call; S3 keys
  are only ever built from validated names.
- Presigned POST is the only write path from the browser and is scoped to one key.

## Storage details

- `access.yaml` key is `accessKey(cfg)` = `S3_ROOT_PREFIX + ACCESS_FILE_KEY`, i.e. it
  already lives under the root, so the `<ROOT>*` IAM grant covers it. Album delete
  only touches `<root><album>/` and `<root>_thumbs/<album>/`, never `_config/`.
- Target store is **AWS S3** only. Conditional writes (`IfMatch` / `IfNoneMatch: '*'`
  on `PutObjectCommand`) are supported by AWS S3 and the installed SDK; both 412
  (precondition failed) and 409 (conditional request conflict) from S3 map to the
  app's 409 "tải lại" response, including the first-time create.
- `PolicyStore` grows a raw read returning a tri-state for writers:
  `{ state: 'missing' } | { state: 'invalid', etag } | { state: 'ok', policy, etag }`
  (read uncached for writes). Viewing keeps the cached `Policy | null` path.
- Serialization uses the `yaml` library with all album names as strings, so names
  that look like other scalars (`2025`, `2025.10`, `true`, `null`) are quoted and
  read back identically.
- Duplicate-name check on upload uses a **fresh, uncached** listing of the album.
- Stale grants for albums that no longer exist (e.g. deleted via S3 Console) are
  left as-is (harmless: they're intersected with existing albums); album delete via
  the app removes its grants.

## Known limitations (accepted)

- Delete a photo then re-upload the same name: browsers that cached the old
  thumbnail (`private, max-age=604800`) may show it until their cache expires.
- Concurrent uploads of the same new name from two tabs can overwrite each other
  (the duplicate check is not atomic with the upload).

## AWS changes (README must document)

IAM policy for `gallery-app` grows to:

- `s3:ListBucket` on the bucket (unchanged).
- `s3:GetObject` on `BUCKET/*` (unchanged).
- `s3:PutObject` and `s3:DeleteObject` on `BUCKET/<ROOT>*` (was: Put on `_thumbs/*`
  only). Needed for album markers, uploads (presigned POST is signed with the app's
  credentials), `access.yaml` writes, and deletes.

Bucket CORS (S3 → Permissions → CORS):

```json
[
  {
    "AllowedOrigins": ["<PUBLIC_ORIGIN>"],
    "AllowedMethods": ["POST"],
    "AllowedHeaders": ["*"],
    "MaxAgeSeconds": 3000
  }
]
```

Presigned GETs for originals are plain navigations/`<img>` loads and need no CORS.

## Decided by the owner

- Admin screen for creating albums, admin-only.
- Upload photos from the browser directly to S3 (not through Railway).
- Choose viewers per album on the admin screen.
- Delete photos and delete albums.
- Permissions stay in `access.yaml`, rewritten by the app (approach 1).

## Calls made by the designer (correctable)

- Admin list not editable on the web.
- Album delete requires typing the album name; photo delete is a simple confirm.
- Duplicate file names rejected on upload (no overwrite).
- 30 MB per file, 3 parallel uploads, 50 files per presign request, 10-minute
  presign expiry.
- Album name max 100 chars.
- Album delete removes grants first, then objects.
- Missing `access.yaml` is created (seeded with `ADMIN_EMAILS`) on first grant;
  invalid file blocks all writes.
- CSRF via JSON content-type + same-origin `Origin` check.
- `PUBLIC_ORIGIN` env for CSRF/CORS; AWS S3 only; tri-state policy read; fresh
  listing for duplicate checks; accepted limitations listed above.
- Photo counts/viewer counts shown on `/admin` (lists each album; admin-only, cached).

## Left to the builder

Module layout for admin code, exact copy beyond what's above, styling, test
structure, how caches expose invalidation.
