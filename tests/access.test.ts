import { describe, it, expect, vi } from 'vitest';
import { parsePolicy, allowedAlbums, canView, PolicyStore } from '../src/access.js';

const YAML = `
admins:
  - owner@gmail.com
users:
  alice@gmail.com: [wedding-2025, dalat-trip]
  bob@gmail.com:   [dalat-trip]
`;
const all = ['dalat-trip', 'wedding-2025', 'other'];

describe('allowedAlbums', () => {
  const p = parsePolicy(YAML);
  it('alice follows allAlbums order', () => {
    expect(allowedAlbums(p, 'alice@gmail.com', all, [])).toEqual(['dalat-trip', 'wedding-2025']);
  });
  it('bob', () => expect(allowedAlbums(p, 'bob@gmail.com', all, [])).toEqual(['dalat-trip']));
  it('admin gets all', () => expect(allowedAlbums(p, 'owner@gmail.com', all, [])).toEqual(all));
  it('stranger gets none', () => expect(allowedAlbums(p, 'x@gmail.com', all, [])).toEqual([]));
  it('is case-insensitive on token email', () => {
    expect(allowedAlbums(p, 'Alice@Gmail.com', all, [])).toEqual(['dalat-trip', 'wedding-2025']);
  });
  it('omits albums not in bucket', () => {
    expect(allowedAlbums(p, 'alice@gmail.com', ['wedding-2025'], [])).toEqual(['wedding-2025']);
  });
  it('ignores fallback admins when policy valid', () => {
    expect(allowedAlbums(p, 'fb@x.com', all, ['fb@x.com'])).toEqual([]);
  });
  it('null policy: fallback admin gets all, others none', () => {
    expect(allowedAlbums(null, 'FB@x.com', all, ['fb@x.com'])).toEqual(all);
    expect(allowedAlbums(null, 'o@x.com', all, ['fb@x.com'])).toEqual([]);
  });
});

describe('canView', () => {
  const p = parsePolicy(YAML);
  it('works', () => {
    expect(canView(p, 'bob@gmail.com', 'dalat-trip', [])).toBe(true);
    expect(canView(p, 'bob@gmail.com', 'wedding-2025', [])).toBe(false);
    expect(canView(p, 'owner@gmail.com', 'anything', [])).toBe(true);
    expect(canView(null, 'fb@x.com', 'a', ['fb@x.com'])).toBe(true);
    expect(canView(null, 'z@x.com', 'a', ['fb@x.com'])).toBe(false);
  });
});

describe('parsePolicy', () => {
  it('throws on bad shapes', () => {
    expect(() => parsePolicy('users: [1,2]')).toThrow();
    expect(() => parsePolicy('users:\n  a@x.com: wedding')).toThrow();
    expect(() => parsePolicy('admins: foo')).toThrow();
    expect(() => parsePolicy('a: [')).toThrow();
    expect(() => parsePolicy('- x')).toThrow();
  });
  it('rejects non-integer numeric album names (YAML 2025.10 would become "2025.1")', () => {
    expect(() => parsePolicy('users:\n  a@x.com: [2025.10]')).toThrow();
    expect(() => parsePolicy('users:\n  a@x.com: [1.5]')).toThrow();
  });

  it('accepts numeric album names as strings', () => {
    const p = parsePolicy('users:\n  a@x.com: [2025, dalat, "2024"]');
    expect([...p.users.get('a@x.com')!]).toEqual(['2025', 'dalat', '2024']);
    expect(canView(p, 'a@x.com', '2025', [])).toBe(true);
  });
  it('still rejects other non-string album entries', () => {
    expect(() => parsePolicy('users:\n  a@x.com: [true]')).toThrow();
    expect(() => parsePolicy('users:\n  a@x.com: [null]')).toThrow();
    expect(() => parsePolicy('users:\n  a@x.com: [[x]]')).toThrow();
    expect(() => parsePolicy('users:\n  a@x.com: [{a: 1}]')).toThrow();
  });
  it('empty-ish file gives empty policy', () => {
    const p = parsePolicy('admins: []');
    expect(p.users.size).toBe(0);
  });
});

describe('PolicyStore', () => {
  it('null when missing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await new PolicyStore(async () => null, 'k').get()).toBeNull();
  });
  it('null when invalid', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await new PolicyStore(async () => 'users: [1]', 'k').get()).toBeNull();
  });
  it('caches for TTL and passes key', async () => {
    const read = vi.fn(async () => YAML);
    const s = new PolicyStore(read, 'my/key', 60_000);
    const a = await s.get();
    await s.get();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('my/key');
    expect(a?.admins.has('owner@gmail.com')).toBe(true);
  });
  it('rejects (uncached) when readText throws', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('net')).mockResolvedValue(YAML);
    const s = new PolicyStore(read, 'k');
    await expect(s.get()).rejects.toThrow('net');
    expect((await s.get())?.admins.size).toBe(1);
  });
});
