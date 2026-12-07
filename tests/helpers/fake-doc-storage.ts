import { vi } from 'vitest';
import type { DocStorage } from '../../src/ai/json-doc.js';

/**
 * In-memory S3 stand-in with an ETag counter and real conditional-write semantics.
 * `json()` parses the file at `key`.
 */
export function fakeDocStorage(key: string) {
  const files = new Map<string, { text: string; etag: string }>();
  let n = 0;
  const storage = {
    readTextWithEtag: vi.fn(async (key: string) => {
      const f = files.get(key);
      return f ? { ...f } : null;
    }),
    readTextIfChanged: vi.fn(async (key: string, etag: string) => {
      const f = files.get(key);
      if (!f) return null;
      return f.etag === etag ? ('unchanged' as const) : { ...f };
    }),
    putConditionalEtag: vi.fn(
      async (key: string, body: string, _ct: string, cond: { ifMatch: string } | { ifNoneMatch: '*' }) => {
        await hold.promise;
        const f = files.get(key);
        if ('ifMatch' in cond ? f?.etag !== cond.ifMatch : f !== undefined) return 'conflict' as const;
        const etag = `"e${++n}"`;
        files.set(key, { text: body, etag });
        return { etag };
      },
    ),
  } satisfies DocStorage;
  /** Replace with a pending promise to pause PUTs mid-flight. */
  const hold = { promise: Promise.resolve() };
  const calls = () =>
    storage.readTextWithEtag.mock.calls.length +
    storage.readTextIfChanged.mock.calls.length +
    storage.putConditionalEtag.mock.calls.length;
  const json = () => JSON.parse(files.get(key)!.text);
  return { storage, files, calls, json, hold };
}
