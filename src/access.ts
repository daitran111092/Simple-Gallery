import { parse, stringify } from 'yaml';
import { memo } from './cache.js';

export interface Policy {
  admins: Set<string>;
  users: Map<string, Set<string>>;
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
  const { admins, users } = doc as { admins?: unknown; users?: unknown };
  if (admins !== undefined && admins !== null && !isStringArray(admins)) {
    throw new Error('admins must be a list of strings');
  }
  const policy: Policy = {
    admins: new Set((admins ?? []).map((e) => e.toLowerCase())),
    users: new Map(),
  };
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

export function allowedAlbums(
  policy: Policy | null,
  email: string,
  allAlbums: string[],
  fallbackAdmins: string[],
): string[] {
  const e = email.toLowerCase();
  if (policy === null) {
    return fallbackAdmins.some((a) => a.toLowerCase() === e) ? [...allAlbums] : [];
  }
  if (policy.admins.has(e)) return [...allAlbums];
  const granted = policy.users.get(e);
  return granted ? allAlbums.filter((a) => granted.has(a)) : [];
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

export function viewersOf(policy: Policy | null, album: string): string[] {
  if (policy === null) return [];
  return [...policy.users].filter(([, set]) => set.has(album)).map(([email]) => email).sort();
}

const clonePolicy = (p: Policy): Policy => ({
  admins: new Set(p.admins),
  users: new Map([...p.users].map(([e, s]) => [e, new Set(s)])),
});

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

export function removeAlbum(p: Policy, album: string): Policy {
  const n = clonePolicy(p);
  for (const [email, set] of n.users) {
    set.delete(album);
    if (set.size === 0) n.users.delete(email);
  }
  return n;
}

/** Emits `admins` then `users`; emails sorted, album lists in insertion order. Strings that look like numbers/bools/null are quoted by `yaml`. */
export function serializePolicy(p: Policy): string {
  const users: Record<string, string[]> = {};
  for (const email of [...p.users.keys()].sort()) {
    const albums = [...p.users.get(email)!];
    if (albums.length > 0) users[email] = albums;
  }
  return stringify({ admins: [...p.admins].sort(), users });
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
        ? Object.keys(doc).filter((k) => k !== 'admins' && k !== 'users')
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
