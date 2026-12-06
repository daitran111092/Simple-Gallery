import { parse } from 'yaml';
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

export class PolicyStore {
  readonly get: () => Promise<Policy | null>;

  constructor(
    readText: (key: string) => Promise<string | null>,
    key: string,
    ttlMs = 60_000,
  ) {
    this.get = memo(ttlMs, async () => {
      const text = await readText(key);
      if (text === null) {
        console.error(`access policy ${key} not found; falling back to ADMIN_EMAILS only`);
        return null;
      }
      try {
        return parsePolicy(text);
      } catch (err) {
        console.error(`access policy ${key} invalid; falling back to ADMIN_EMAILS only:`, err);
        return null;
      }
    });
  }
}
