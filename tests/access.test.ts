import { describe, it, expect, vi } from 'vitest';
import {
  parsePolicy,
  allowedAlbums,
  canView,
  PolicyStore,
  isAdmin,
  viewersOf,
  inheritedViewersOf,
  canManage,
  isManager,
  ownerOf,
  grantCreator,
  revokeCreator,
  setOwner,
  grantViewer,
  revokeViewer,
  removeAlbum,
  serializePolicy,
  type Policy,
} from '../src/access.js';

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
    expect(await new PolicyStore(async () => ({ text: 'users: [1]', etag: 'e' }), 'k').get()).toBeNull();
  });
  it('caches for TTL and passes key', async () => {
    const read = vi.fn(async () => ({ text: YAML, etag: 'e1' }));
    const s = new PolicyStore(read, 'my/key', 60_000);
    const a = await s.get();
    await s.get();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith('my/key');
    expect(a?.admins.has('owner@gmail.com')).toBe(true);
  });
  it('rejects (uncached) when readText throws', async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error('net')).mockResolvedValue({ text: YAML, etag: 'e1' });
    const s = new PolicyStore(read, 'k');
    await expect(s.get()).rejects.toThrow('net');
    expect((await s.get())?.admins.size).toBe(1);
  });
  it('readForWrite: missing / invalid / ok (uncached)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await new PolicyStore(async () => null, 'k').readForWrite()).toEqual({ state: 'missing' });
    expect(
      await new PolicyStore(async () => ({ text: 'a: [', etag: 'e2' }), 'k').readForWrite(),
    ).toEqual({ state: 'invalid', etag: 'e2' });
    const read = vi.fn(async () => ({ text: YAML, etag: 'e3' }));
    const s = new PolicyStore(read, 'k');
    const r = await s.readForWrite();
    expect(r.state === 'ok' && r.etag === 'e3' && r.policy.admins.has('owner@gmail.com')).toBe(true);
    await s.readForWrite();
    expect(read).toHaveBeenCalledTimes(2);
  });
  it('readForWrite: unknown top-level key is invalid; get() still parses', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const text = 'user:\n  a@x.com: [al]\nadmins: [o@x.com]';
    const s = new PolicyStore(async () => ({ text, etag: 'e9' }), 'k');
    expect(await s.readForWrite()).toEqual({ state: 'invalid', etag: 'e9' });
    expect((await s.get())?.admins.has('o@x.com')).toBe(true);
  });
  it('invalidate makes get() re-read', async () => {
    const read = vi.fn(async () => ({ text: YAML, etag: 'e' }));
    const s = new PolicyStore(read, 'k');
    await s.get();
    s.invalidate();
    await s.get();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

const mk = (): Policy => ({
  admins: new Set(['z@x.com', 'a@x.com']),
  users: new Map([
    ['bob@x.com', new Set(['al', 'b2'])],
    ['amy@x.com', new Set(['al'])],
  ]),
});

describe('policy edits', () => {
  it('grantViewer lowercases, does not mutate', () => {
    const p = mk();
    const n = grantViewer(p, 'Carl@X.com', 'al');
    expect([...n.users.get('carl@x.com')!]).toEqual(['al']);
    expect(p.users.has('carl@x.com')).toBe(false);
    const m = grantViewer(p, 'bob@x.com', 'new');
    expect([...m.users.get('bob@x.com')!]).toEqual(['al', 'b2', 'new']);
    expect(p.users.get('bob@x.com')!.has('new')).toBe(false);
  });
  it('revokeViewer drops emptied users, does not mutate', () => {
    const p = mk();
    const n = revokeViewer(p, 'AMY@x.com', 'al');
    expect(n.users.has('amy@x.com')).toBe(false);
    expect(p.users.has('amy@x.com')).toBe(true);
    expect([...revokeViewer(p, 'bob@x.com', 'al').users.get('bob@x.com')!]).toEqual(['b2']);
  });
  it('removeAlbum strips from all and drops emptied users', () => {
    const p = mk();
    const n = removeAlbum(p, 'al');
    expect(n.users.has('amy@x.com')).toBe(false);
    expect([...n.users.get('bob@x.com')!]).toEqual(['b2']);
    expect(p.users.get('amy@x.com')!.has('al')).toBe(true);
  });
  it('viewersOf sorted, excludes admins', () => {
    expect(viewersOf(mk(), 'al')).toEqual(['amy@x.com', 'bob@x.com']);
    expect(viewersOf(null, 'al')).toEqual([]);
  });
  it('isAdmin', () => {
    expect(isAdmin(null, 'A@x.com', ['a@x.com'])).toBe(true);
    expect(isAdmin(mk(), 'fb@x.com', ['fb@x.com'])).toBe(false);
    expect(isAdmin(mk(), 'A@x.com', [])).toBe(true);
  });
});

describe('serializePolicy', () => {
  it('round-trips tricky album names; admins before users; sorted emails', () => {
    const names = ['2025', '2025.10', 'true', 'null', 'Đà Lạt #1'];
    const p: Policy = {
      admins: new Set(['z@x.com', 'a@x.com']),
      users: new Map([
        ['b@x.com', new Set(names)],
        ['a@x.com', new Set(['x'])],
      ]),
    };
    const out = serializePolicy(p);
    const q = parsePolicy(out);
    expect([...q.admins].sort()).toEqual(['a@x.com', 'z@x.com']);
    expect([...q.users.get('b@x.com')!]).toEqual(names);
    expect([...q.users.get('a@x.com')!]).toEqual(['x']);
    expect(out.indexOf('admins')).toBeLessThan(out.indexOf('users'));
    expect(out.indexOf('a@x.com:')).toBeLessThan(out.indexOf('b@x.com:'));
    expect(out.indexOf('- a@x.com')).toBeLessThan(out.indexOf('- z@x.com'));
  });
  it('empty policy emits both keys', () => {
    const out = serializePolicy({ admins: new Set(), users: new Map() });
    expect(out).toContain('admins: []');
    expect(out).toContain('users: {}');
  });
});

describe('nested albums', () => {
  const p = parsePolicy(`
users:
  amy@x.com: [Family]
  bob@x.com: [Family/2024]
  cat@x.com: [Family/2024/Dalat, Work]
`);
  const albums = ['Family', 'Family/2024', 'Family/2024/Dalat', 'Family2', 'Work', 'Work/Q1'];
  it('a grant covers the album and every descendant, not look-alike names', () => {
    expect(allowedAlbums(p, 'amy@x.com', albums, [])).toEqual(['Family', 'Family/2024', 'Family/2024/Dalat']);
    expect(allowedAlbums(p, 'bob@x.com', albums, [])).toEqual(['Family/2024', 'Family/2024/Dalat']);
    expect(allowedAlbums(p, 'cat@x.com', albums, [])).toEqual(['Family/2024/Dalat', 'Work', 'Work/Q1']);
  });
  it('canView follows ancestors, never descendants', () => {
    expect(canView(p, 'bob@x.com', 'Family/2024/Dalat', [])).toBe(true);
    expect(canView(p, 'bob@x.com', 'Family', [])).toBe(false);
    expect(canView(p, 'cat@x.com', 'Family/2024', [])).toBe(false);
  });
  it('removeAlbum also drops grants on descendants', () => {
    const n = removeAlbum(p, 'Family/2024');
    expect(n.users.has('bob@x.com')).toBe(false);
    expect([...n.users.get('cat@x.com')!]).toEqual(['Work']);
    expect([...n.users.get('amy@x.com')!]).toEqual(['Family']);
  });
  it('inheritedViewersOf lists viewers granted on an ancestor, with that ancestor', () => {
    expect(inheritedViewersOf(p, 'Family/2024/Dalat')).toEqual([
      { email: 'amy@x.com', from: 'Family' },
      { email: 'bob@x.com', from: 'Family/2024' },
    ]);
    expect(inheritedViewersOf(p, 'Family')).toEqual([]);
    expect(inheritedViewersOf(null, 'Family/2024')).toEqual([]);
  });
});

describe('creators and owned albums', () => {
  const p = parsePolicy(`
admins: [boss@x.com]
creators: [Cara@x.com, dan@x.com]
owners:
  Cara Trip: CARA@x.com
  Gone: old@x.com
users:
  vic@x.com: [Cara Trip/Day 1, Family]
  boss@x.com: [Gone]
`);
  const all = ['Cara Trip', 'Cara Trip/Day 1', 'Family', 'Family/2024', 'Gone'];
  it('parses creators and owners lower-cased', () => {
    expect([...p.creators!]).toEqual(['cara@x.com', 'dan@x.com']);
    expect(ownerOf(p, 'Cara Trip/Day 1')).toBe('cara@x.com');
    expect(ownerOf(p, 'Family')).toBeUndefined();
  });
  it('admins see unowned albums and albums shared with them, never other owned ones', () => {
    expect(allowedAlbums(p, 'boss@x.com', all, [])).toEqual(['Family', 'Family/2024', 'Gone']);
    expect(canManage(p, 'boss@x.com', 'Family/2024', [])).toBe(true);
    expect(canManage(p, 'boss@x.com', 'Gone', [])).toBe(false);
    expect(canManage(p, 'boss@x.com', 'Cara Trip', [])).toBe(false);
  });
  it('a creator sees and manages only what they own, plus what is shared', () => {
    expect(allowedAlbums(p, 'cara@x.com', all, [])).toEqual(['Cara Trip', 'Cara Trip/Day 1']);
    expect(canManage(p, 'cara@x.com', 'Cara Trip/Day 1', [])).toBe(true);
    expect(canManage(p, 'cara@x.com', 'Family', [])).toBe(false);
    expect(allowedAlbums(p, 'dan@x.com', all, [])).toEqual([]);
  });
  it('an owner who is no longer a creator loses manage and view rights; viewers keep theirs', () => {
    expect(canManage(p, 'old@x.com', 'Gone', [])).toBe(false);
    expect(canView(p, 'old@x.com', 'Gone', [])).toBe(false);
    expect(allowedAlbums(p, 'vic@x.com', all, [])).toEqual(['Cara Trip/Day 1', 'Family', 'Family/2024']);
  });
  it('isManager is admin or creator', () => {
    expect(isManager(p, 'boss@x.com', [])).toBe(true);
    expect(isManager(p, 'DAN@x.com', [])).toBe(true);
    expect(isManager(p, 'vic@x.com', [])).toBe(false);
    expect(isManager(null, 'fb@x.com', ['fb@x.com'])).toBe(true);
  });
  it('null policy: fallback admins see and manage every album', () => {
    expect(allowedAlbums(null, 'fb@x.com', all, ['fb@x.com'])).toEqual(all);
    expect(canManage(null, 'fb@x.com', 'Cara Trip', ['fb@x.com'])).toBe(true);
  });
  it('edits creators and owners without mutating; removeAlbum drops a top-level owner', () => {
    const n = setOwner(grantCreator(p, 'Eve@x.com'), 'Eve Album', 'eve@x.com');
    expect(n.creators!.has('eve@x.com')).toBe(true);
    expect(ownerOf(n, 'Eve Album/x')).toBe('eve@x.com');
    expect(p.creators!.has('eve@x.com')).toBe(false);
    expect(revokeCreator(n, 'EVE@x.com').creators!.has('eve@x.com')).toBe(false);
    expect(ownerOf(removeAlbum(p, 'Cara Trip'), 'Cara Trip')).toBeUndefined();
    expect(ownerOf(removeAlbum(p, 'Cara Trip/Day 1'), 'Cara Trip')).toBe('cara@x.com');
  });
  it('serializes creators and owners, round-trips', () => {
    const text = serializePolicy(p);
    expect(text).toContain('creators:');
    expect(text).toContain('owners:');
    const back = parsePolicy(text);
    expect([...back.creators!]).toEqual(['cara@x.com', 'dan@x.com']);
    expect(ownerOf(back, 'Gone')).toBe('old@x.com');
  });
  it('omits empty creators/owners so existing files serialize unchanged', () => {
    expect(serializePolicy(parsePolicy('admins: [a@x.com]\nusers:\n  b@x.com: [x]\n'))).not.toContain('creators');
  });
  it('readForWrite accepts creators and owners keys', async () => {
    const s = new PolicyStore(async () => ({ text: 'creators: [a@x.com]\nowners:\n  T: a@x.com\n', etag: 'e' }), 'k');
    expect((await s.readForWrite()).state).toBe('ok');
  });
  it('rejects malformed creators/owners', () => {
    expect(() => parsePolicy('creators: x')).toThrow();
    expect(() => parsePolicy('owners: [a]')).toThrow();
    expect(() => parsePolicy('owners:\n  T: [a]')).toThrow();
  });
});
