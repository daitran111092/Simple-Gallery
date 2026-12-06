import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { memo, memoBy } from '../src/cache.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('memo', () => {
  it('calls fn once within TTL and again after', async () => {
    const fn = vi.fn(async () => 1);
    const m = memo(1000, fn);
    await m(); await m();
    expect(fn).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1001);
    await m();
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it('does not cache rejections', async () => {
    const fn = vi.fn<() => Promise<number>>().mockRejectedValueOnce(new Error('x')).mockResolvedValue(2);
    const m = memo(1000, fn);
    await expect(m()).rejects.toThrow('x');
    await expect(m()).resolves.toBe(2);
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it('shares an in-flight call', async () => {
    const fn = vi.fn(async () => 1);
    const m = memo(1000, fn);
    await Promise.all([m(), m()]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('invalidate', () => {
  it('memo refetches after invalidate', async () => {
    const fn = vi.fn(async () => 1);
    const m = memo(1000, fn);
    await m(); m.invalidate(); await m();
    expect(fn).toHaveBeenCalledTimes(2);
  });
  it('memoBy invalidates one key or all', async () => {
    const fn = vi.fn(async (k: string) => k);
    const m = memoBy(1000, fn);
    await m('a'); await m('b');
    m.invalidate('a');
    await m('a'); await m('b');
    expect(fn).toHaveBeenCalledTimes(3);
    m.invalidate();
    await m('a'); await m('b');
    expect(fn).toHaveBeenCalledTimes(5);
  });
});

describe('memoBy', () => {
  it('caches per key', async () => {
    const fn = vi.fn(async (k: string) => k + '!');
    const m = memoBy(1000, fn);
    expect(await m('a')).toBe('a!');
    await m('a'); await m('b');
    expect(fn).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1001);
    await m('a');
    expect(fn).toHaveBeenCalledTimes(3);
  });
  it('does not cache rejections', async () => {
    const fn = vi.fn<(k: string) => Promise<string>>().mockRejectedValueOnce(new Error('x')).mockResolvedValue('ok');
    const m = memoBy(1000, fn);
    await expect(m('a')).rejects.toThrow();
    await expect(m('a')).resolves.toBe('ok');
  });
});
