# Nested albums — design

## Intent

Albums can hold sub-albums to any depth (e.g. `Gia đình/2024/Đà Lạt`). Sharing an album shares
everything under it: a viewer of `Gia đình` sees `Gia đình/2024` and `Gia đình/2024/Đà Lạt`, including
sub-albums created later. Today an album is one S3 folder directly under the root; photos in deeper
folders are silently ignored.

## Goals

- An album is any S3 folder under the root whose every path segment is a valid album name; its id is
  the folder path (`Parent/Child`). Existing top-level albums keep their ids, grants and data.
- An album may hold both photos and sub-albums.
- Access is inherited: a grant on `A` covers `A` and every descendant. Admins see everything.
- Viewer UI: the home page lists the top-most albums the user can see (a user granted only `A/B`
  sees `A/B` there, labelled `A › B`). The album page shows a breadcrumb (ancestors linked only when
  viewable), sub-album cards, then its own photos.
- An album cover is its first photo, else the first photo of its first sub-album (depth-first).
- Search covers every visible album, sub-albums included; results show the album path.
- Admin: the album list is a tree (indented); "Create album" accepts a path (`A/B`), and each album
  page has a "New sub-album" form. The viewers section lists direct viewers and, read-only, the
  viewers inherited from ancestors.
- Deleting an album deletes all its sub-albums (the confirm dialog says how many), with each one's
  grants, AI index entries, face records/Rekognition faces and queued work.
- The import CLI accepts a nested album path.

## Non-goals

- Renaming or moving albums.
- Hiding a sub-album from viewers of its parent (no "deny" rules).
- An album page that also lists its sub-albums' photos; the People row stays per-album.

## Constraints

- Each segment follows today's album-name rule (not `_`/`.`-prefixed, no `\`, no control chars,
  trimmed, no `${`, ≤ 100 chars); a whole path ≤ 300 chars; no empty segments.
- Files never contain `/`, so an "album/file" key splits at its **last** `/`.

## Approaches

1. **Folder path as album id (chosen).** S3 already nests folders; thumbnails, views, AI index and face
   keys are all `album/file`-shaped and work unchanged with a path. Album listing walks folders level
   by level (one delimited LIST per album, cached 60 s as today).
2. Flat albums plus a `parent:` map in `access.yaml` — a second source of truth that drifts from S3
   and leaves deep folders in the bucket ignored. Rejected.
3. Album id encoded as a single opaque URL segment everywhere — works, but ugly URLs and relies on
   proxies keeping `%2F` intact. Pages use literal-slash URLs; the JSON APIs keep sending the album as
   one `encodeURIComponent` segment, and the server accepts both forms.

## How

- Routes use Hono regex params (`/a/:album{.+}`, `/thumb/:album{.+}/:file`, `/api/albums/:album{.+}/…`).
- `allowedAlbums`/`canView` grant an album when it or any ancestor is granted.
- `removeAlbum(policy)` drops grants on the album and its descendants.
- Fix the `indexOf('/')` key splits (search, name filter, face store) to `lastIndexOf('/')`.

## Left to the builder

Markup/CSS of breadcrumb, sub-album cards and the admin tree, in the existing style.
