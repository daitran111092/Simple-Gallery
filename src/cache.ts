export function memoBy<T>(ttlMs: number, fn: (k: string) => Promise<T>): (k: string) => Promise<T> {
  const store = new Map<string, { at: number; p: Promise<T> }>();
  return (k) => {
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
}

export function memo<T>(ttlMs: number, fn: () => Promise<T>): () => Promise<T> {
  const m = memoBy(ttlMs, () => fn());
  return () => m('');
}
