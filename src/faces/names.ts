const MAX_NAME_LENGTH = 50;
const CONNECTORS = new Set(['và', 'với', 'and', 'with']);
const WORD = /[\p{L}\p{M}\p{N}]+/gu;

/** Trimmed name; undefined for empty (= remove); null when invalid. */
export function cleanName(raw: string): string | undefined | null {
  const name = raw.normalize('NFC').trim();
  if (name === '') return undefined;
  if (name.length > MAX_NAME_LENGTH || /\p{Cc}/u.test(name)) return null;
  return name;
}

export function accentedKey(s: string): string {
  return s.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function plainKey(s: string): string {
  return accentedKey(s)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .normalize('NFC');
}

export function hasDiacritics(s: string): boolean {
  return accentedKey(s) !== plainKey(s);
}

export type NameMatch = { name: string; personIds: Set<string> };

type Token = { text: string; start: number; end: number };

function tokenize(s: string): Token[] {
  return [...s.matchAll(WORD)].map((m) => ({ text: m[0], start: m.index, end: m.index + m[0].length }));
}

type Group = { name: string; personIds: Set<string>; accented: string[]; plain: string[] };

export function findNames(
  query: string,
  names: Map<string, Set<string>>,
): { matches: NameMatch[]; rest: string } {
  const q = query.normalize('NFC');
  const tokens = tokenize(q);
  const accentedTokens = tokens.map((t) => accentedKey(t.text));
  const plainTokens = tokens.map((t) => plainKey(t.text));
  const accentless = tokens.map((t) => !hasDiacritics(t.text));

  // Merge raw names that share an accented key.
  const groups = new Map<string, Group>();
  for (const [raw, personIds] of names) {
    const words = tokenize(raw.normalize('NFC')).map((t) => t.text);
    if (words.length === 0) continue;
    const key = words.map(accentedKey).join(' ');
    const existing = groups.get(key);
    if (existing) {
      for (const id of personIds) existing.personIds.add(id);
    } else {
      groups.set(key, {
        name: raw,
        personIds: new Set(personIds),
        accented: words.map(accentedKey),
        plain: words.map(plainKey),
      });
    }
  }
  const ordered = [...groups.values()].sort(
    (a, b) => b.accented.length - a.accented.length || b.name.length - a.name.length,
  );

  // owner[i] = span id (start index) occupying token i; identical spans may be shared.
  const owner: (string | undefined)[] = new Array(tokens.length).fill(undefined);
  const found: { first: number; group: Group }[] = [];
  const removed: [number, number][] = [];

  for (const group of ordered) {
    const n = group.accented.length;
    let first = -1;
    for (let i = 0; i + n <= tokens.length; i++) {
      let exact = true;
      let plain = true;
      for (let k = 0; k < n; k++) {
        if (accentedTokens[i + k] !== group.accented[k]) exact = false;
        if (!accentless[i + k] || plainTokens[i + k] !== group.plain[k]) plain = false;
      }
      const ok = exact || plain;
      if (!ok) continue;
      const span = `${i}-${n}`;
      let free = true;
      for (let k = 0; k < n; k++) {
        const o = owner[i + k];
        if (o !== undefined && o !== span) free = false;
      }
      if (!free) continue;
      for (let k = 0; k < n; k++) owner[i + k] = span;
      removed.push([tokens[i].start, tokens[i + n - 1].end]);
      if (first < 0) first = i;
    }
    if (first >= 0) found.push({ first, group });
  }

  found.sort((a, b) => a.first - b.first);

  let rest = '';
  let pos = 0;
  for (const [s, e] of removed.sort((a, b) => a[0] - b[0])) {
    if (s < pos) continue; // identical shared span already removed
    rest += q.slice(pos, s) + ' ';
    pos = e;
  }
  rest += q.slice(pos);
  rest = rest
    .replace(WORD, (w) => (CONNECTORS.has(w.toLowerCase()) ? ' ' : w))
    .replace(/\s+/g, ' ')
    .trim();

  return {
    matches: found.map(({ group }) => ({ name: group.name, personIds: group.personIds })),
    rest,
  };
}
