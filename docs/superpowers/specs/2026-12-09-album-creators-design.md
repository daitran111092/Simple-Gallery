# Album creators — design

## Intent

The owner (admin) wants to let other people sign in and run their own albums: create albums, upload,
share them, delete them — without the admin seeing those photos, and without those people seeing or
touching the admin's albums. Today only admins can manage, and admins see every album.

## Goals

- A new role, **creator**, listed in `access.yaml` under `creators:`. The admin adds/removes creators on
  the Manage page.
- An album created by a creator is **owned** by them (`owners:` in `access.yaml`, top-level album → email).
  Sub-albums belong to the owner of their top-level album.
- The owner of an album manages it exactly as an admin manages albums today: viewers, uploads, photos,
  sub-albums, delete, process/analyze.
- **Albums without an owner** (every album that exists today, and albums admins create) belong to the
  admins: admins see and manage them as today.
- **Admins do not see or manage owned albums** unless the owner shares them (adds the admin as viewer,
  which gives view rights only). They are absent from the admin's home page, search, album pages and
  Manage tree. The Manage page shows each creator with the number of albums they own (no names).
- Creators see: albums they own (all of them, with sub-albums) + albums shared with them. They never
  see unowned (admin) albums unless shared.
- Viewers (users) are unchanged: they see what is shared with them, whoever shares it.

## Non-goals

- Admin deleting or taking over a creator's albums from the UI; transferring ownership.
- Storage quotas per creator.
- Real secrecy from the person who runs the system: the admin still holds the S3 bucket, AWS keys and
  Railway; this is privacy inside the app only. (Say this to the user.)

## Decisions (my calls)

- Removing a creator keeps their albums and ownership; viewers keep access; the creator can no longer
  manage (or see, unless shared) them until re-added.
- A creator can create only top-level albums (owned by them) and sub-albums inside albums they own.
  An admin creating a top-level album makes it unowned (admin-owned).
- Album names share one namespace; "Album already exists" may reveal that a name is taken.
- AI captioning/face analysis runs on every album as today (cost stays with the system).
- When `access.yaml` is missing or invalid, only `ADMIN_EMAILS` work (as today, seeing every album, owned ones included, since owners cannot be read); no creators.

## How

- `Policy` gains `creators: Set<email>` and `owners: Map<topAlbum, email>`; parse/serialize them;
  `readForWrite` accepts the two new top-level keys.
- `ownerOf(policy, album)` = owner of the album's top-level segment, or undefined.
- `canManage(policy, email, album)`: owned → email is the owner **and** still a creator; unowned → isAdmin.
- `allowedAlbums`/`canView`: manageable albums ∪ granted (inherited) albums. Admin no longer means "all".
- `isManager` (admin or creator) gates `/admin`; every album route there checks `canManage`.
- Creating a top-level album as a creator writes the owner entry **before** the S3 marker, so a
  half-done create never leaves an unowned (admin-visible) album.
- `removeAlbum` also drops the owner entry when deleting a top-level album.
- Admin-only API: `POST/DELETE /admin/api/creators`.
