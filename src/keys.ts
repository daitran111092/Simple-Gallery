import type { Config } from './config.js';

export function isSafeName(s: string): boolean {
  if (!s || s === '.' || s === '..') return false;
  if (s.includes('/') || s.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(s);
}

/** One folder name of an album path. */
export function isAlbumSegment(s: string): boolean {
  return isSafeName(s) && !s.startsWith('_') && !s.startsWith('.');
}

/** An album id is its folder path under the root (`Parent/Child`): every segment is an album segment. */
export function isAlbumName(s: string): boolean {
  return s.split('/').every(isAlbumSegment);
}

const MAX_ALBUM_NAME = 100;
const MAX_ALBUM_PATH = 300;

/**
 * Rule for creating an album (admin UI and import CLI): album-safe path, each segment trimmed and at most
 * 100 chars, at most 300 chars in all, no `${` (S3 presigned POST variable).
 */
export function isValidNewAlbumName(s: string): boolean {
  return (
    s.length <= MAX_ALBUM_PATH &&
    !s.includes('${') &&
    isAlbumName(s) &&
    s.split('/').every((seg) => seg.length <= MAX_ALBUM_NAME && seg === seg.trim())
  );
}

/** Parent albums of `album`, outermost first: `A/B/C` → `['A', 'A/B']`. */
export function ancestorsOf(album: string): string[] {
  const segs = album.split('/');
  return segs.slice(1).map((_, i) => segs.slice(0, i + 1).join('/'));
}

/** True when `album` is `root` itself or one of its sub-albums. */
export const isWithin = (album: string, root: string): boolean =>
  album === root || album.startsWith(`${root}/`);

/** Orders album paths segment by segment, so a parent comes right before its sub-albums. */
export function compareAlbums(a: string, b: string): number {
  const x = a.split('/');
  const y = b.split('/');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const c = x[i]!.localeCompare(y[i]!);
    if (c !== 0) return c;
  }
  return x.length - y.length;
}

/** Splits an "album/file" key; files never hold '/', album paths may. */
export function splitKey(key: string): { album: string; file: string } {
  const slash = key.lastIndexOf('/');
  return { album: key.slice(0, slash), file: key.slice(slash + 1) };
}

const IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i;

export function isImageFile(name: string): boolean {
  return IMAGE_EXT.test(name);
}

export const albumPrefix = (cfg: Config, album: string): string => `${cfg.rootPrefix}${album}/`;
export const originalKey = (cfg: Config, album: string, file: string): string =>
  `${cfg.rootPrefix}${album}/${file}`;
export const thumbKey = (cfg: Config, album: string, file: string): string =>
  `${cfg.rootPrefix}_thumbs/${album}/${file}.webp`;
export const viewKey = (cfg: Config, album: string, file: string): string =>
  `${cfg.rootPrefix}_views/${album}/${file}`;
export const viewsPrefix = (cfg: Config, album: string): string => `${cfg.rootPrefix}_views/${album}/`;
export const thumbsPrefix = (cfg: Config, album: string): string => `${cfg.rootPrefix}_thumbs/${album}/`;
export const accessKey = (cfg: Config): string => `${cfg.rootPrefix}${cfg.accessFileKey}`;
export const aiIndexKey = (cfg: Config): string => `${cfg.rootPrefix}_ai/index.json`;
export const facesDocKey = (cfg: Config): string => `${cfg.rootPrefix}_ai/faces.json`;
export const faceCropKey = (cfg: Config, faceId: string): string => `${cfg.rootPrefix}_faces/${faceId}.jpg`;
