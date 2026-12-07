import { describe, it, expect, vi } from 'vitest';
import { Embedder, EmbedError, cosine } from '../src/ai/embedder.js';

type Resp = { status: number; body: unknown; headers?: Record<string, string> };

const okBody = (n: number, offset = 0, shuffle = false) => {
  const data = Array.from({ length: n }, (_, i) => ({ embedding: [offset + i, 0], index: i }));
  if (shuffle) data.reverse();
  return { data, usage: { total_tokens: n } };
};

function fakeFetch(responses: Resp[] | ((body: any, call: number) => Resp)) {
  const calls: { url: string; init: any; body: any }[] = [];
  const fn = vi.fn(async (url: any, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), init, body });
    const r = typeof responses === 'function' ? responses(body, calls.length - 1) : responses[Math.min(calls.length - 1, responses.length - 1)];
    return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const mk = (f: typeof fetch, extra = {}) => {
  const sleeps: number[] = [];
  const e = new Embedder('key-1', { fetch: f, sleep: async (ms) => void sleeps.push(ms), ...extra });
  return { e, sleeps };
};

describe('Embedder', () => {
  it('sends auth + body and orders results by index', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: okBody(3, 0, true) }]);
    const { e } = mk(fn);
    const out = await e.embed(['a', 'b', 'c'], 'query');
    expect(calls[0].url).toBe('https://api.voyageai.com/v1/embeddings');
    expect(calls[0].init.headers.Authorization).toBe('Bearer key-1');
    expect(calls[0].init.headers['Content-Type']).toBe('application/json');
    expect(calls[0].body).toEqual({ input: ['a', 'b', 'c'], model: 'voyage-4', input_type: 'query' });
    expect(out.map((v) => v[0])).toEqual([0, 1, 2]);
    expect(out[0]).toBeInstanceOf(Float32Array);
  });

  it('batches 250 texts into 100/100/50 in order', async () => {
    const { fn, calls } = fakeFetch((body, call) => ({
      status: 200,
      body: okBody(body.input.length, call * 100),
    }));
    const { e } = mk(fn);
    const out = await e.embed(Array.from({ length: 250 }, (_, i) => `t${i}`), 'document');
    expect(calls.map((c) => c.body.input.length)).toEqual([100, 100, 50]);
    expect(out).toHaveLength(250);
    expect(out.map((v) => v[0])).toEqual(Array.from({ length: 250 }, (_, i) => i));
  });

  it('retries 429 with increasing backoff then succeeds', async () => {
    const { fn, calls } = fakeFetch([
      { status: 429, body: { detail: 'rate' } },
      { status: 429, body: { detail: 'rate' } },
      { status: 200, body: okBody(1) },
    ]);
    const { e, sleeps } = mk(fn);
    await expect(e.embed(['a'], 'document')).resolves.toHaveLength(1);
    expect(calls).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBeGreaterThanOrEqual(1000);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0]);
  });

  it('honors Retry-After seconds', async () => {
    const { fn } = fakeFetch([
      { status: 429, body: { detail: 'rate' }, headers: { 'Retry-After': '7' } },
      { status: 200, body: okBody(1) },
    ]);
    const { e, sleeps } = mk(fn);
    await e.embed(['a'], 'document');
    expect(sleeps).toEqual([7000]);
  });

  it('caps Retry-After at 30000 ms', async () => {
    const { fn } = fakeFetch([
      { status: 429, body: { detail: 'rate' }, headers: { 'Retry-After': '3600' } },
      { status: 200, body: okBody(1) },
    ]);
    const { e, sleeps } = mk(fn);
    await e.embed(['a'], 'document');
    expect(sleeps).toEqual([30000]);
  });

  it('throws EmbedError on a 200 with non-JSON body', async () => {
    const fn = vi.fn(async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    await expect(mk(fn).e.embed(['a'], 'document')).rejects.toBeInstanceOf(EmbedError);
  });

  it('throws EmbedError on a 200 without data', async () => {
    const { fn } = fakeFetch([{ status: 200, body: { usage: {} } }]);
    await expect(mk(fn).e.embed(['a'], 'document')).rejects.toBeInstanceOf(EmbedError);
  });

  it('throws EmbedError on a 200 with fewer items than inputs', async () => {
    const { fn } = fakeFetch([{ status: 200, body: okBody(1) }]);
    await expect(mk(fn).e.embed(['a', 'b'], 'document')).rejects.toBeInstanceOf(EmbedError);
  });

  it('retries network errors (timeouts) then fails with EmbedError', async () => {
    const fn = vi.fn(async () => { throw new Error('timeout'); }) as unknown as typeof fetch;
    const { e, sleeps } = mk(fn);
    await expect(e.embed(['a'], 'document')).rejects.toBeInstanceOf(EmbedError);
    expect(fn).toHaveBeenCalledTimes(5);
    expect(sleeps).toHaveLength(4);
  });

  it('throws EmbedError after maxAttempts of 500', async () => {
    const { fn, calls } = fakeFetch([{ status: 500, body: { detail: 'boom' } }]);
    const { e } = mk(fn);
    await expect(e.embed(['a'], 'document')).rejects.toBeInstanceOf(EmbedError);
    expect(calls).toHaveLength(5);
  });

  it('throws EmbedError immediately on 400', async () => {
    const { fn, calls } = fakeFetch([{ status: 400, body: { detail: 'bad' } }]);
    const { e, sleeps } = mk(fn);
    await expect(e.embed(['a'], 'document')).rejects.toThrow(EmbedError);
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('returns [] for empty input without a request', async () => {
    const { fn, calls } = fakeFetch([{ status: 200, body: okBody(0) }]);
    const { e } = mk(fn);
    expect(await e.embed([], 'query')).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('cosine', () => {
  it('is 1 for identical and 0 for orthogonal vectors', () => {
    expect(cosine(new Float32Array([1, 2, 3]), new Float32Array([1, 2, 3]))).toBeCloseTo(1);
    expect(cosine(new Float32Array([1, 0]), new Float32Array([0, 1]))).toBeCloseTo(0);
  });
});
