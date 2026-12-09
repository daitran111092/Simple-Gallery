import { describe, it, expect } from 'vitest';
import { isSafeName, isAlbumName, isAlbumSegment, isValidNewAlbumName, ancestorsOf, isWithin, splitKey, isImageFile, albumPrefix, originalKey, thumbKey, accessKey, viewKey, viewsPrefix, thumbsPrefix, aiIndexKey, facesDocKey, faceCropKey } from '../src/keys.js';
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
    expect(isAlbumName('Trip')).toBe(true);
  });
  it('accepts nested paths whose every segment is an album name', () => {
    expect(isAlbumName('Gia đình/2024/Đà Lạt')).toBe(true);
    for (const s of ['a//b', '/a', 'a/', 'a/_thumbs', 'a/.x', 'a/..', 'a\\b']) expect(isAlbumName(s)).toBe(false);
  });
});

describe('isAlbumSegment', () => {
  it('is one album name without slashes', () => {
    expect(isAlbumSegment('Trip')).toBe(true);
    expect(isAlbumSegment('a/b')).toBe(false);
    expect(isAlbumSegment('_thumbs')).toBe(false);
  });
});

describe('album path helpers', () => {
  it('ancestorsOf lists parents, nearest last', () => {
    expect(ancestorsOf('A')).toEqual([]);
    expect(ancestorsOf('A/B/C')).toEqual(['A', 'A/B']);
  });
  it('isWithin matches the album itself and descendants only', () => {
    expect(isWithin('A', 'A')).toBe(true);
    expect(isWithin('A/B', 'A')).toBe(true);
    expect(isWithin('AB', 'A')).toBe(false);
    expect(isWithin('A', 'A/B')).toBe(false);
  });
  it('splitKey splits album/file at the last slash', () => {
    expect(splitKey('A/B/x.jpg')).toEqual({ album: 'A/B', file: 'x.jpg' });
    expect(splitKey('A/x.jpg')).toEqual({ album: 'A', file: 'x.jpg' });
  });
});

describe('isValidNewAlbumName', () => {
  it('accepts normal names up to 100 chars', () => {
    expect(isValidNewAlbumName('Đà Lạt 2025')).toBe(true);
    expect(isValidNewAlbumName('x'.repeat(100))).toBe(true);
  });
  it('rejects reserved, untrimmed, too long and ${ names', () => {
    for (const s of ['', '_thumbs', '.git', ' Trip', 'Trip ', 'x'.repeat(101), 'a${b}']) {
      expect(isValidNewAlbumName(s)).toBe(false);
    }
  });
  it('accepts nested paths: segments trimmed and up to 100 chars, whole path up to 300', () => {
    expect(isValidNewAlbumName('Gia đình/2024')).toBe(true);
    expect(isValidNewAlbumName(['x'.repeat(100), 'y'.repeat(100), 'z'.repeat(98)].join('/'))).toBe(true);
    for (const s of ['a/ b', 'a /b', 'a//b', 'a/', '/a', 'a/_x', `a/${'x'.repeat(101)}`, ['x'.repeat(100), 'y'.repeat(100), 'z'.repeat(99)].join('/')]) {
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
    expect(originalKey(c, 'A/B', 'x.jpg')).toBe('p/A/B/x.jpg');
    expect(thumbKey(c, 'A/B', 'x.jpg')).toBe('p/_thumbs/A/B/x.jpg.webp');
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
