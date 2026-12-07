import type { Config } from './config.js';

export function isSafeName(s: string): boolean {
  if (!s || s === '.' || s === '..') return false;
  if (s.includes('/') || s.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(s);
}

export function isAlbumName(s: string): boolean {
  return isSafeName(s) && !s.startsWith('_') && !s.startsWith('.');
}

const MAX_ALBUM_NAME = 100;

/** Rule for creating an album (admin UI and import CLI): album-safe, trimmed, at most 100 chars, no `${` (S3 presigned POST variable). */
export function isValidNewAlbumName(s: string): boolean {
  return s.length <= MAX_ALBUM_NAME && !s.includes('${') && s === s.trim() && isAlbumName(s);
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
