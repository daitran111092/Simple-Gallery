import { describe, it, expect, vi } from 'vitest';
import { ConditionalJsonDoc, type DocCodec } from '../src/ai/json-doc.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const KEY = 'p/_test/counter.json';

type Counter = { n: number };
type Add = { add: number };

const counter: DocCodec<Counter, Add> = {
  empty: () => ({ n: 0 }),
  parse: (text) => {
    const raw = JSON.parse(text) as { n?: unknown };
    if (typeof raw.n !== 'number') throw new Error('counter: n is not a number');
    return { n: raw.n };
  },
  serialize: (d) => JSON.stringify({ n: d.n }),
  apply: (d, op) => {
    if (op.add === 0) return false;
    d.n += op.add;
    return true;
  },
  clone: (d) => ({ ...d }),
};

const clock = (iso = '2026-12-07T00:00:00.000Z') => {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
};

describe('ConditionalJsonDoc', () => {
  it('preserves both writers’ ops when two instances add concurrently', async () => {
    const fs = fakeDocStorage(KEY);
    const a = new ConditionalJsonDoc(fs.storage, KEY, counter);
    const b = new ConditionalJsonDoc(fs.storage, KEY, counter);
    expect(await a.current()).toEqual({ n: 0 });
    expect(await b.current()).toEqual({ n: 0 });
    a.push({ add: 2 });
    b.push({ add: 5 });
    await Promise.all([a.flush(), b.flush()]);
    expect(fs.json()).toEqual({ n: 7 });
    a.push({ add: 1 });
    await a.flush();
    expect(fs.json()).toEqual({ n: 8 });
  });

  it('current() includes pending ops before flush', async () => {
    const fs = fakeDocStorage(KEY);
    const a = new ConditionalJsonDoc(fs.storage, KEY, counter);
    a.push({ add: 3 });
    expect(await a.current()).toEqual({ n: 3 });
    expect(fs.storage.putConditionalEtag).not.toHaveBeenCalled();
  });

  it('skips the PUT when the ops change nothing', async () => {
    const fs = fakeDocStorage(KEY);
    fs.files.set(KEY, { text: JSON.stringify({ n: 4 }), etag: '"x"' });
    const a = new ConditionalJsonDoc(fs.storage, KEY, counter);
    await a.current();
    a.push({ add: 0 });
    await a.flush();
    expect(fs.storage.putConditionalEtag).not.toHaveBeenCalled();
    expect(fs.files.get(KEY)!.etag).toBe('"x"');
  });

  it('second flush with an unchanged remote does no read', async () => {
    const fs = fakeDocStorage(KEY);
    const a = new ConditionalJsonDoc(fs.storage, KEY, counter);
    a.push({ add: 1 });
    await a.flush();
    const reads = () =>
      fs.storage.readTextWithEtag.mock.calls.length + fs.storage.readTextIfChanged.mock.calls.length;
    const before = reads();
    a.push({ add: 1 });
    await a.flush();
    expect(reads()).toBe(before);
    expect(fs.storage.putConditionalEtag).toHaveBeenCalledTimes(2);
    expect(fs.json()).toEqual({ n: 2 });
  });

  it('keeps the cached copy when a later refresh fails, and throws on a failed first load', async () => {
    const fs = fakeDocStorage(KEY);
    fs.files.set(KEY, { text: JSON.stringify({ n: 9 }), etag: '"x"' });
    const c = clock();
    const a = new ConditionalJsonDoc(fs.storage, KEY, counter, { now: c.now, reloadMs: 1000, label: 'counter' });
    expect(await a.current()).toEqual({ n: 9 });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      fs.files.set(KEY, { text: '{not json', etag: '"bad"' });
      c.advance(1000);
      expect(await a.current()).toEqual({ n: 9 });
      expect(warn).toHaveBeenCalledTimes(1);
      // No retry until reloadMs passes again.
      const calls = fs.calls();
      expect(await a.current()).toEqual({ n: 9 });
      expect(fs.calls()).toBe(calls);
    } finally {
      warn.mockRestore();
    }

    const b = new ConditionalJsonDoc(fs.storage, KEY, counter);
    await expect(b.current()).rejects.toThrow();
  });

  it('now() uses the injected clock', () => {
    const c = clock('2026-01-02T03:04:05.000Z');
    const a = new ConditionalJsonDoc(fakeDocStorage(KEY).storage, KEY, counter, { now: c.now });
    expect(a.now().toISOString()).toBe('2026-01-02T03:04:05.000Z');
  });
});
