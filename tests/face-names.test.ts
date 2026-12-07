import { describe, it, expect } from 'vitest';
import { cleanName, accentedKey, plainKey, hasDiacritics, findNames } from '../src/faces/names.js';

const names = new Map<string, Set<string>>([
  ['Mon', new Set(['p1'])],
  ['An', new Set(['p2'])],
  ['Minh Quân', new Set(['p3'])],
  ['Quân', new Set(['p4'])],
]);
const ids = (r: ReturnType<typeof findNames>) => r.matches.map((m) => m.name);

describe('keys', () => {
  it('normalizes accents', () => {
    expect(plainKey('Minh Quân')).toBe('minh quan');
    expect(plainKey('MINH QUAN')).toBe('minh quan');
    expect(plainKey('Đức')).toBe('duc');
    expect(accentedKey('  Minh   QUÂN ')).toBe('minh quân');
  });
  it('treats NFD input as NFC', () => {
    expect(accentedKey('Quân'.normalize('NFD'))).toBe('quân');
    expect(hasDiacritics('Quân'.normalize('NFD'))).toBe(true);
  });
  it('detects diacritics', () => {
    expect(hasDiacritics('Đức')).toBe(true);
    expect(hasDiacritics('duc')).toBe(false);
  });
});

describe('cleanName', () => {
  it('trims, empties, rejects invalid', () => {
    expect(cleanName('  Mon ')).toBe('Mon');
    expect(cleanName('')).toBeUndefined();
    expect(cleanName('a'.repeat(51))).toBeNull();
    expect(cleanName('a\u0007')).toBeNull();
  });
});

describe('findNames', () => {
  it('keeps accented words that are not names', () => {
    const r = findNames('Mon ăn kem', names);
    expect(ids(r)).toEqual(['Mon']);
    expect(r.rest).toBe('ăn kem');
  });
  it('matches unaccented queries', () => {
    const r = findNames('mon an kem', names);
    expect(ids(r)).toEqual(['Mon', 'An']);
    expect(r.rest).toBe('kem');
  });
  it('prefers longest name and drops connectors', () => {
    const r = findNames('Minh Quân và Mon', names);
    expect(ids(r)).toEqual(['Minh Quân', 'Mon']);
    expect(r.rest).toBe('');
  });
  it('whole words only', () => {
    expect(findNames('monday', names).matches).toEqual([]);
  });
  it('keeps the rest', () => {
    expect(findNames('Mon chơi pickleball', names).rest).toBe('chơi pickleball');
  });
  it('merges raw names sharing an accented key', () => {
    const m = new Map([['Mon', new Set(['a'])], ['mon', new Set(['b'])]]);
    const r = findNames('mon', m);
    expect(r.matches).toHaveLength(1);
    expect([...r.matches[0].personIds].sort()).toEqual(['a', 'b']);
  });
  it('does not match an accented span against a different accent', () => {
    expect(findNames('Quận', names).matches).toEqual([]);
    expect(ids(findNames('quan', names))).toEqual(['Quân']);
  });
  it('handles đ and NFD queries', () => {
    const m = new Map([['Đức', new Set(['d'])]]);
    expect(ids(findNames('duc', m))).toEqual(['Đức']);
    expect(ids(findNames('Đức'.normalize('NFD') + ' with Mon', m))).toEqual(['Đức']);
    expect(findNames('Đức with x', m).rest).toBe('x');
  });
});

describe('findNames span rules', () => {
  it('applies the unaccented fallback per span, not per token', () => {
    const m = new Map([['Mình Quân', new Set(['x'])]]);
    expect(findNames('Mình quan', m).matches).toEqual([]);
    expect(ids(findNames('minh quan', m))).toEqual(['Mình Quân']);
    expect(ids(findNames('Mình Quân', m))).toEqual(['Mình Quân']);
  });
  it('reports a repeated name once and removes every occurrence', () => {
    const r = findNames('Mon đi chơi với Mon', names);
    expect(ids(r)).toEqual(['Mon']);
    expect(r.rest).toBe('đi chơi');
  });
  it('lets distinct names share an identical span', () => {
    const m = new Map([['Mon', new Set(['a'])], ['Món', new Set(['b'])]]);
    const r = findNames('mon kem', m);
    expect(ids(r).sort()).toEqual(['Mon', 'Món']);
    expect(r.rest).toBe('kem');
  });
});
