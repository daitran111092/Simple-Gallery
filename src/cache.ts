export function memoBy<T>(
  ttlMs: number,
  fn: (k: string) => Promise<T>,
): ((k: string) => Promise<T>) & { invalidate(k?: string): void } {
  const store = new Map<string, { at: number; p: Promise<T> }>();
  const get = (k: string): Promise<T> => {
    const hit = store.get(k);
    if (hit && Date.now() - hit.at < ttlMs) return hit.p;
    const p = fn(k);
    const entry = { at: Date.now(), p };
    store.set(k, entry);
    p.catch(() => {
      if (store.get(k) === entry) store.delete(k);
    });
    return p;
  };
  return Object.assign(get, {
    invalidate(k?: string): void {
      if (k === undefined) store.clear();
      else store.delete(k);
    },
  });
}

export function memo<T>(ttlMs: number, fn: () => Promise<T>): (() => Promise<T>) & { invalidate(): void } {
  const m = memoBy(ttlMs, () => fn());
  return Object.assign(() => m(''), { invalidate: () => m.invalidate('') });
}
