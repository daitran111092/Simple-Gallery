import { parse, stringify } from 'yaml';
import { memo } from './cache.js';
import { ancestorsOf, isWithin } from './keys.js';

export interface Policy {
  admins: Set<string>;
  users: Map<string, Set<string>>;
  /** Emails allowed to create and manage their own albums. Absent = none. */
  creators?: Set<string>;
  /** Top-level album → owner email. Unowned albums belong to the admins. Absent = none. */
  owners?: Map<string, string>;
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Album lists may contain unquoted integer names (YAML `2025` parses as a number). Non-integers are rejected: `2025.10` would silently become "2025.1". */
function albumList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x === 'string') out.push(x);
    else if (typeof x === 'number' && Number.isSafeInteger(x)) out.push(String(x));
    else return null;
  }
  return out;
}

export function parsePolicy(text: string): Policy {
  const doc: unknown = parse(text);
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('access policy must be a mapping');
  }
  const { admins, users, creators, owners } = doc as { admins?: unknown; users?: unknown; creators?: unknown; owners?: unknown };
  if (admins !== undefined && admins !== null && !isStringArray(admins)) {
    throw new Error('admins must be a list of strings');
  }
  if (creators !== undefined && creators !== null && !isStringArray(creators)) {
    throw new Error('creators must be a list of strings');
  }
  const policy: Policy = {
    admins: new Set((admins ?? []).map((e) => e.toLowerCase())),
    users: new Map(),
    creators: new Set((creators ?? []).map((e) => e.toLowerCase())),
    owners: new Map(),
  };
  if (owners !== undefined && owners !== null) {
    if (typeof owners !== 'object' || Array.isArray(owners)) throw new Error('owners must be a mapping');
    for (const [album, email] of Object.entries(owners)) {
      if (typeof email !== 'string') throw new Error(`owner of ${album} must be an email`);
      policy.owners!.set(album, email.toLowerCase());
    }
  }
  if (users !== undefined && users !== null) {
    if (typeof users !== 'object' || Array.isArray(users)) {
      throw new Error('users must be a mapping');
    }
    for (const [email, value] of Object.entries(users)) {
      const albums = albumList(value);
      if (!albums) throw new Error(`albums for ${email} must be a list of album names`);
      const key = email.toLowerCase();
      const set = policy.users.get(key) ?? new Set<string>();
      for (const a of albums) set.add(a);
      policy.users.set(key, set);
    }
  }
  return policy;
}

/** Owner of `album` (the owner of its top-level album); undefined when the admins own it. */
export function ownerOf(policy: Policy | null, album: string): string | undefined {
  return policy?.owners?.get(album.split('/')[0]!);
}

/**
 * Who manages `album` (viewers, uploads, delete…): its owner while still a creator, or — for an unowned
 * album — an admin. Admins never manage owned albums. Without a readable policy, the fallback admins manage all.
 */
export function canManage(policy: Policy | null, email: string, album: string, fallbackAdmins: string[]): boolean {
  const e = email.toLowerCase();
  if (policy === null) return fallbackAdmins.some((a) => a.toLowerCase() === e);
  const owner = ownerOf(policy, album);
  if (owner === undefined) return policy.admins.has(e);
  return owner === e && (policy.creators?.has(e) ?? false);
}

/** May open the Manage pages: an admin or a creator. */
export function isManager(policy: Policy | null, email: string, fallbackAdmins: string[]): boolean {
  return isAdmin(policy, email, fallbackAdmins) || (policy?.creators?.has(email.toLowerCase()) ?? false);
}

/** Albums `email` may view: those they manage, plus those granted to them (a grant covers every sub-album). */
export function allowedAlbums(
  policy: Policy | null,
  email: string,
  allAlbums: string[],
  fallbackAdmins: string[],
): string[] {
  const e = email.toLowerCase();
  const granted = policy?.users.get(e);
  return allAlbums.filter(
    (a) =>
      canManage(policy, e, a, fallbackAdmins) ||
      (granted !== undefined && (granted.has(a) || ancestorsOf(a).some((p) => granted.has(p)))),
  );
}

export function canView(
  policy: Policy | null,
  email: string,
  album: string,
  fallbackAdmins: string[],
): boolean {
  return allowedAlbums(policy, email, [album], fallbackAdmins).length > 0;
}

/** Who may name/merge people in an album. The one place to change when edit rights split from view rights. */
export function canEditPeople(
  policy: Policy | null,
  email: string,
  album: string,
  fallbackAdmins: string[],
): boolean {
  return canView(policy, email, album, fallbackAdmins);
}

export function isAdmin(policy: Policy | null, email: string, fallbackAdmins: string[]): boolean {
  const e = email.toLowerCase();
  if (policy === null) return fallbackAdmins.some((a) => a.toLowerCase() === e);
  return policy.admins.has(e);
}

/** Viewers granted on `album` itself. */
export function viewersOf(policy: Policy | null, album: string): string[] {
  if (policy === null) return [];
  return [...policy.users].filter(([, set]) => set.has(album)).map(([email]) => email).sort();
}

/** Viewers who see `album` through a grant on a parent album, each with the outermost such parent; sorted by email. */
export function inheritedViewersOf(policy: Policy | null, album: string): { email: string; from: string }[] {
  if (policy === null) return [];
  const out: { email: string; from: string }[] = [];
  for (const [email, set] of policy.users) {
    const from = ancestorsOf(album).find((a) => set.has(a));
    if (from !== undefined) out.push({ email, from });
  }
  return out.sort((a, b) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0));
}

const clonePolicy = (p: Policy): Policy => ({
  admins: new Set(p.admins),
  users: new Map([...p.users].map(([e, s]) => [e, new Set(s)])),
  creators: new Set(p.creators),
  owners: new Map(p.owners),
});

export function grantCreator(p: Policy, email: string): Policy {
  const n = clonePolicy(p);
  n.creators!.add(email.toLowerCase());
  return n;
}

/** The creator's albums stay owned by them (viewers keep access); they just can no longer manage them. */
export function revokeCreator(p: Policy, email: string): Policy {
  const n = clonePolicy(p);
  n.creators!.delete(email.toLowerCase());
  return n;
}

/** Records `email` as owner of the top-level `album`. */
export function setOwner(p: Policy, album: string, email: string): Policy {
  const n = clonePolicy(p);
  n.owners!.set(album, email.toLowerCase());
  return n;
}

export function grantViewer(p: Policy, email: string, album: string): Policy {
  const n = clonePolicy(p);
  const key = email.toLowerCase();
  const set = n.users.get(key) ?? new Set<string>();
  set.add(album);
  n.users.set(key, set);
  return n;
}

export function revokeViewer(p: Policy, email: string, album: string): Policy {
  const n = clonePolicy(p);
  const key = email.toLowerCase();
  const set = n.users.get(key);
  if (set) {
    set.delete(album);
    if (set.size === 0) n.users.delete(key);
  }
  return n;
}

/** Drops grants on `album` and on every sub-album under it. */
export function removeAlbum(p: Policy, album: string): Policy {
  const n = clonePolicy(p);
  for (const [email, set] of n.users) {
    for (const a of [...set]) if (isWithin(a, album)) set.delete(a);
    if (set.size === 0) n.users.delete(email);
  }
  n.owners!.delete(album); // only top-level albums are keys
  return n;
}

/**
 * Emits `admins`, `creators`, `owners`, then `users`; emails and album keys sorted, album lists in insertion
 * order; empty creators/owners are left out. Strings that look like numbers/bools/null are quoted by `yaml`.
 */
export function serializePolicy(p: Policy): string {
  const users: Record<string, string[]> = {};
  for (const email of [...p.users.keys()].sort()) {
    const albums = [...p.users.get(email)!];
    if (albums.length > 0) users[email] = albums;
  }
  const doc: Record<string, unknown> = { admins: [...p.admins].sort() };
  if (p.creators && p.creators.size > 0) doc.creators = [...p.creators].sort();
  if (p.owners && p.owners.size > 0) {
    doc.owners = Object.fromEntries([...p.owners].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
  doc.users = users;
  return stringify(doc);
}

export type PolicyRead =
  | { state: 'missing' }
  | { state: 'invalid'; etag: string }
  | { state: 'ok'; policy: Policy; etag: string };

export class PolicyStore {
  readonly get: (() => Promise<Policy | null>) & { invalidate(): void };

  constructor(
    private readonly readTextWithEtag: (key: string) => Promise<{ text: string; etag: string } | null>,
    private readonly key: string,
    ttlMs = 60_000,
  ) {
    this.get = memo(ttlMs, async () => {
      const res = await this.readTextWithEtag(key);
      if (res === null) {
        console.error(`access policy ${key} not found; falling back to ADMIN_EMAILS only`);
        return null;
      }
      try {
        return parsePolicy(res.text);
      } catch (err) {
        console.error(`access policy ${key} invalid; falling back to ADMIN_EMAILS only:`, err);
        return null;
      }
    });
  }

  /** Uncached read that also reports the ETag. Files with top-level keys other than admins/users are 'invalid' so edits never silently drop them. */
  readForWrite = async (): Promise<PolicyRead> => {
    const res = await this.readTextWithEtag(this.key);
    if (res === null) return { state: 'missing' };
    try {
      const doc: unknown = parse(res.text);
      const unknown = doc && typeof doc === 'object' && !Array.isArray(doc)
        ? Object.keys(doc).filter((k) => !['admins', 'users', 'creators', 'owners'].includes(k))
        : [];
      if (unknown.length > 0) throw new Error(`unknown top-level keys: ${unknown.join(', ')}`);
      return { state: 'ok', policy: parsePolicy(res.text), etag: res.etag };
    } catch (err) {
      console.error(`access policy ${this.key} not safe to edit:`, err);
      return { state: 'invalid', etag: res.etag };
    }
  };

  invalidate = (): void => this.get.invalidate();
}
