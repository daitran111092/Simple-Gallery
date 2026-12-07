import { describe, it, expect } from 'vitest';
import { isSafeName, isAlbumName, isValidNewAlbumName, isImageFile, albumPrefix, originalKey, thumbKey, accessKey, viewKey, viewsPrefix, thumbsPrefix, aiIndexKey, facesDocKey, faceCropKey } from '../src/keys.js';
import type { Config } from '../src/config.js';

const cfg = (rootPrefix: string): Config => ({
  awsRegion: 'r', bucket: 'b', rootPrefix, accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't', cfAccessAud: 'a', adminEmails: [], port: 3000,
});

describe('isSafeName', () => {
  it('accepts normal names', () => {
    expect(isSafeName('Đà Lạt 2025')).toBe(true);
    expect(isSafeName('a#b+c%')).toBe(true);
  });
  it('rejects unsafe names', () => {
    for (const s of ['', '.', '..', 'a/b', 'a\\b', 'x\u0000', 'x\u001f', 'x\u007f']) expect(isSafeName(s)).toBe(false);
  });
});

describe('isAlbumName', () => {
  it('rejects reserved prefixes', () => {
    expect(isAlbumName('_thumbs')).toBe(false);
    expect(isAlbumName('.git')).toBe(false);
    expect(isAlbumName('a/b')).toBe(false);
    expect(isAlbumName('Trip')).toBe(true);
  });
});

describe('isValidNewAlbumName', () => {
  it('accepts normal names up to 100 chars', () => {
    expect(isValidNewAlbumName('Đà Lạt 2025')).toBe(true);
    expect(isValidNewAlbumName('x'.repeat(100))).toBe(true);
  });
  it('rejects reserved, untrimmed, too long and ${ names', () => {
    for (const s of ['', '_thumbs', '.git', 'a/b', ' Trip', 'Trip ', 'x'.repeat(101), 'a${b}']) {
      expect(isValidNewAlbumName(s)).toBe(false);
    }
  });
});

describe('isImageFile', () => {
  it('matches supported extensions case-insensitively', () => {
    for (const n of ['IMG.JPG', 'a.webp', 'b.gif', 'c.jpeg', 'd.PNG']) expect(isImageFile(n)).toBe(true);
    for (const n of ['c.heic', 'd.mp4', 'e.CR2', 'noext', 'jpg']) expect(isImageFile(n)).toBe(false);
  });
});

describe('key builders', () => {
  it('builds keys with root prefix', () => {
    const c = cfg('p/');
    expect(albumPrefix(c, 'al')).toBe('p/al/');
    expect(originalKey(c, 'al', 'x.jpg')).toBe('p/al/x.jpg');
    expect(thumbKey(c, 'al', 'x.jpg')).toBe('p/_thumbs/al/x.jpg.webp');
    expect(accessKey(c)).toBe('p/_config/access.yaml');
  });
  it('builds view and prefix keys', () => {
    const c = cfg('p/');
    expect(viewKey(c, 'al', 'a.jpg')).toBe('p/_views/al/a.jpg');
    expect(viewsPrefix(c, 'al')).toBe('p/_views/al/');
    expect(thumbsPrefix(c, 'al')).toBe('p/_thumbs/al/');
    expect(aiIndexKey(c)).toBe('p/_ai/index.json');
    expect(aiIndexKey(cfg(''))).toBe('_ai/index.json');
    expect(facesDocKey(c)).toBe('p/_ai/faces.json');
    expect(faceCropKey(c, 'abc-123')).toBe('p/_faces/abc-123.jpg');
    expect(facesDocKey(cfg(''))).toBe('_ai/faces.json');
  });
  it('works with empty root', () => {
    const c = cfg('');
    expect(albumPrefix(c, 'al')).toBe('al/');
    expect(thumbKey(c, 'al', 'x.jpg')).toBe('_thumbs/al/x.jpg.webp');
    expect(accessKey(c)).toBe('_config/access.yaml');
  });
});
