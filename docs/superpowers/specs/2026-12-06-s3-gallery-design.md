# S3 Gallery — Design

Date: 2026-12-06
Status: Draft for approval

## Intent

A private web gallery for browsing photos stored in an S3 bucket. Each top-level
folder in the bucket is an album. Access is gated by Cloudflare Zero Trust
(Google login), and the owner decides per-person which albums they may see.

The owner is the only person who grants access. Viewers are people the owner
invites by Google email.

## Goals

- Browse albums you are allowed to see; nothing else is visible or reachable.
- Fast grid browsing via small thumbnails; click a thumbnail to view the original.
- Granting/revoking access = editing one file, no redeploy.
- Bucket stays private; no public S3 access.

## Non-goals (for now)

- Nested albums (only one folder level; deeper keys are ignored).
- Uploading, deleting, renaming photos from the web UI (owner manages S3 directly).
- Admin UI for permissions.
- Video playback, RAW files, HEIC (see "File types").
- Sharing links to non-logged-in people.

## Anti-goals

- Any path that lets someone see a photo from an album they weren't granted
  (including via the raw `*.up.railway.app` URL, guessed URLs, or listing).
- Making the S3 bucket or any prefix public.

## Constraints

- Hosting: Railway (Docker deploy).
- Auth: Cloudflare Access in front of a custom domain, Google as IdP.
- Storage: existing S3 bucket; folders = albums.

## Approaches considered

1. **Cloudflare Workers** — serverless, native Access integration, ~free. But
   Workers can't run image processing; thumbnails would need Cloudflare Image
   Resizing (paid per use) or an AWS Lambda, splitting the system across vendors.
2. **Small Node server on Railway** (chosen) — one container does auth check,
   listing, thumbnail generation (sharp), and presigning. Simple to reason
   about, no per-image fees. Cost: one always-on Railway service.
3. *(dropped)* Self-hosted server + `cloudflared` tunnel — owner prefers Railway;
   tunnel is unnecessary when the domain is proxied by Cloudflare and the app
   verifies the Access JWT.

Owner picked approach 2 on Railway.

## Architecture

```
Browser ──► Cloudflare (proxied custom domain + Access app, Google IdP)
              │  adds Cf-Access-Jwt-Assertion
              ▼
         Railway: Node/TS server (Hono)
              │  verify JWT → email → allowed albums (access.yaml)
              ├─► S3: list album, read/write thumbnails, read access.yaml
              └─► returns presigned URL for originals (browser fetches S3 directly)
```

### Auth (every request)

- Read `Cf-Access-Jwt-Assertion` header (fall back to `CF_Authorization` cookie).
- Verify signature against `https://<TEAM_DOMAIN>/cdn-cgi/access/certs` (JWKS,
  cached), check `aud` = Access application AUD tag and `iss` = team domain.
- Missing/invalid → 403. This is what blocks direct hits on `*.up.railway.app`.
- Email from the verified token is the identity (lower-cased).
- Local dev only: `DEV_USER_EMAIL` env bypasses JWT verification; refuse to start
  with it set when `NODE_ENV=production`.
- Logout link → `/cdn-cgi/access/logout`.

### Permissions — `access.yaml`

Stored in the bucket (key configurable, default `_config/access.yaml`), cached
in memory ~60s.

```yaml
admins:            # see every album
  - owner@gmail.com
users:
  alice@gmail.com: [wedding-2025, dalat-trip]
  bob@gmail.com:   [dalat-trip]
```

- Album names are folder names exactly as in S3.
- Email not listed → logged in but sees "no albums" page (not an error).
- If the file is missing or invalid YAML → only `ADMIN_EMAILS` (env) get access;
  log an error. Never fail open. When the file is valid, `ADMIN_EMAILS` is
  ignored — the file is the single source of truth (so anyone can be revoked by
  editing it).

### S3 layout

```
<bucket>/<ROOT_PREFIX?>
  wedding-2025/IMG_0001.jpg
  dalat-trip/...
  _thumbs/<album>/<file>.webp     # generated, app-managed
  _config/access.yaml
```

- All app keys (`_thumbs/`, `ACCESS_FILE_KEY`) are relative to `S3_ROOT_PREFIX`
  when it is set.
- Albums = common prefixes at root (delimiter `/`), excluding names starting with
  `_` or `.`.
- Images in an album = objects directly under it with supported extensions;
  sub-folders and other files ignored.

### File types

JPEG, PNG, WebP, GIF (first frame for thumbnail). HEIC/RAW/video are skipped
(not shown) in v1 — sharp's prebuilt binaries don't decode HEIC, and video is
out of scope.

### Thumbnails

- Generated lazily on first request: `GET /thumb/:album/:file`
  1. Permission check.
  2. Try `_thumbs/<album>/<file>.webp` in S3; if present, stream it.
  3. Else download original, `sharp().rotate()` (respect EXIF orientation)
     `.resize({ width: 480, withoutEnlargement: true }).webp({ quality: 75 })`,
     upload to `_thumbs/...`, stream it.
- Thumbnails are streamed through the server (small) with
  `Cache-Control: private, max-age=604800` so the browser caches them.
- Concurrency limit on generation (e.g. 4 at a time) to keep Railway memory
  in check; dedupe concurrent requests for the same file.
- Stale thumbnail if the original is replaced with the same name: accepted in
  v1 (compare ETag/LastModified later if needed).

### Originals

`GET /photo/:album/:file` → permission check → 302 redirect to a presigned S3
GET URL (expires ~10 min). Browser downloads directly from S3, so Railway
bandwidth isn't spent on full-size images.

### UI

- `/` — album list the user may see: album name + cover thumbnail. The page
  only needs the root prefix listing (cheap regardless of album count); each
  cover is lazy-loaded via `/cover/:album` (lists that album, cached, serves the
  first image's thumbnail). No photo count on the home page.
- `/a/:album` — responsive grid of thumbnails, lazy-loaded (`loading="lazy"`),
  sorted by filename.
- Click → lightbox with original, prev/next (buttons, arrow keys, swipe on
  mobile), Esc to close, link to open/download original.
- Header shows logged-in email + logout.
- Server-rendered HTML + a small amount of vanilla JS for the lightbox; no SPA
  framework needed.

### API surface (all permission-checked)

| Route | Purpose |
|-------|---------|
| `GET /` | album list page |
| `GET /a/:album` | album page |
| `GET /cover/:album` | thumbnail of the album's first image |
| `GET /thumb/:album/:file` | thumbnail (generate if missing) |
| `GET /photo/:album/:file` | redirect to presigned original |
| `GET /healthz` | health check (no auth, returns nothing sensitive) |

`:album` / `:file` are validated: no `/`, no `..`, must match an existing listed
object — prevents path traversal into `_config/` or other albums.

Album listings cached in memory ~60s.

### Scale

Expected: ~1,000 photos per album, light originals (a few MB), album count
unknown and growing.

- Album listing uses `ListObjectsV2` with continuation tokens (≥2 calls per
  1k-photo album), cached ~60s.
- Album page renders all items in one page; `loading="lazy"` means only visible
  thumbnails are requested. No pagination in v1.
- Backfill CLI (`npm run thumbs [album]`) pre-generates missing thumbnails for
  one or all albums, so a new album isn't slow on first visit. Run locally or as
  a Railway one-off command.

## Configuration (env)

`AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `S3_BUCKET`,
`S3_ROOT_PREFIX` (optional), `ACCESS_FILE_KEY` (default `_config/access.yaml`),
`CF_TEAM_DOMAIN` (e.g. `myteam.cloudflareaccess.com`), `CF_ACCESS_AUD`,
`ADMIN_EMAILS` (fallback), `PORT`.

IAM policy for the app: `s3:ListBucket` on the bucket; `s3:GetObject` on all;
`s3:PutObject` only on `<S3_ROOT_PREFIX>_thumbs/*`.

## Deployment

1. Railway service from Dockerfile (Node 22 slim; sharp prebuilt).
2. Custom domain on Railway; CNAME in Cloudflare, **proxied** (orange cloud).
3. Cloudflare Zero Trust: Google IdP; Access Application for the domain with a
   policy allowing the emails/group the owner wants (or any Google account —
   album-level authorization is enforced by the app either way).
4. Copy the Application AUD tag into `CF_ACCESS_AUD`.
5. Remove the `*.up.railway.app` domain if possible (JWT check blocks it anyway).
6. A short README covering the above setup.

## Decided by the owner

- Owner alone grants access.
- Thumbnails for browsing, click for the original.
- Server approach, hosted on Railway.
- One folder level only.
- HEIC not needed; originals are light; ~1k photos per album.

## Calls made by the designer (correctable)

- Node + TypeScript + Hono + sharp + AWS SDK v3.
- Permissions in `access.yaml` on S3, 60s cache.
- Lazy thumbnail generation stored under `_thumbs/`, 480px WebP.
- Originals via presigned redirect; thumbnails streamed.
- Server-rendered HTML + vanilla JS lightbox.
- HEIC/RAW/video skipped (owner confirmed HEIC is out).
- Home page: no photo counts, covers lazy-loaded (album count unknown).
- Backfill CLI for thumbnails.
- `ADMIN_EMAILS` only applies when `access.yaml` is missing/invalid.
- App keys (`_thumbs/`, access file) live under `S3_ROOT_PREFIX`.

## Left to the builder

Project structure, testing approach, exact styling, caching library choice,
lightbox implementation details, Dockerfile specifics.
