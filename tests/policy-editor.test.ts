import { describe, it, expect, vi } from 'vitest';
import { PolicyEditor } from '../src/policy-editor.js';
import { grantViewer, removeAlbum, revokeViewer, parsePolicy, PolicyStore, type PolicyRead } from '../src/access.js';

const policy = parsePolicy('admins: [o@x.com]\nusers:\n  a@x.com: [al]\n');

function setup(read: PolicyRead, putResult: 'ok' | 'conflict' = 'ok') {
  const store = { readForWrite: vi.fn(async () => read), invalidate: vi.fn() };
  const put = vi.fn(async () => putResult);
  return { store, put, ed: new PolicyEditor(store, put, 'k/access.yaml', ['fb@x.com']) };
}

describe('PolicyEditor', () => {
  it('ok: conditional on etag, invalidates', async () => {
    const { store, put, ed } = setup({ state: 'ok', policy, etag: '"e1"' });
    expect(await ed.update((p) => grantViewer(p, 'b@x.com', 'al'))).toBe('ok');
    expect(put).toHaveBeenCalledTimes(1);
    const [key, body, ct, cond] = put.mock.calls[0] as unknown as [string, string, string, unknown];
    expect(key).toBe('k/access.yaml');
    expect(ct).toBe('text/yaml; charset=utf-8');
    expect(cond).toEqual({ ifMatch: '"e1"' });
    expect([...parsePolicy(body).users.get('b@x.com')!]).toEqual(['al']);
    expect(store.invalidate).toHaveBeenCalledTimes(1);
  });
  it('conflict: no invalidate', async () => {
    const { store, ed } = setup({ state: 'ok', policy, etag: 'e' }, 'conflict');
    expect(await ed.update((p) => grantViewer(p, 'b@x.com', 'al'))).toBe('conflict');
    expect(store.invalidate).not.toHaveBeenCalled();
  });
  it('invalid: no write', async () => {
    const { put, ed } = setup({ state: 'invalid', etag: 'e' });
    expect(await ed.update((p) => p)).toBe('invalid');
    expect(put).not.toHaveBeenCalled();
  });
  it('missing: IfNoneMatch *, seeded admins', async () => {
    const { put, ed } = setup({ state: 'missing' });
    expect(await ed.update((p) => grantViewer(p, 'b@x.com', 'al'))).toBe('ok');
    const [, body, , cond] = put.mock.calls[0] as unknown as [string, string, string, unknown];
    expect(cond).toEqual({ ifNoneMatch: '*' });
    expect([...parsePolicy(body).admins]).toEqual(['fb@x.com']);
  });
  it('missing + removeAlbum: unchanged, no write', async () => {
    const { store, put, ed } = setup({ state: 'missing' });
    expect(await ed.update((p) => removeAlbum(p, 'al'))).toBe('unchanged');
    expect(put).not.toHaveBeenCalled();
    expect(store.invalidate).not.toHaveBeenCalled();
  });
  it('missing + revoke: unchanged, no write', async () => {
    const { put, ed } = setup({ state: 'missing' });
    expect(await ed.update((p) => revokeViewer(p, 'a@x.com', 'al'))).toBe('unchanged');
    expect(put).not.toHaveBeenCalled();
  });
  it('unchanged: no write', async () => {
    const { store, put, ed } = setup({ state: 'ok', policy, etag: 'e' });
    expect(await ed.update((p) => grantViewer(p, 'a@x.com', 'al'))).toBe('unchanged');
    expect(put).not.toHaveBeenCalled();
    expect(store.invalidate).not.toHaveBeenCalled();
  });
  it('unknown top-level key via real store: invalid, no write', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const text = 'user:\n  a@x.com: [al]\nadmins: [o@x.com]';
    const store = new PolicyStore(async () => ({ text, etag: 'e' }), 'k');
    const put = vi.fn(async () => 'ok' as const);
    const ed = new PolicyEditor(store, put, 'k', []);
    expect(await ed.update((p) => grantViewer(p, 'b@x.com', 'al'))).toBe('invalid');
    expect(put).not.toHaveBeenCalled();
  });
});
