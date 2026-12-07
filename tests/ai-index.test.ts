import { describe, it, expect, vi } from 'vitest';
import { AiIndex, type IndexStorage } from '../src/ai/index-store.js';
import type { Config } from '../src/config.js';

const cfg: Config = {
  awsRegion: 'r', bucket: 'b', rootPrefix: 'p/', accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't', cfAccessAud: 'a', adminEmails: [], port: 3000,
};
const KEY = 'p/_ai/index.json';

/** In-memory S3 stand-in with an ETag counter and real conditional-write semantics. */
function fakeStorage() {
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
    putConditional: vi.fn(
      async (key: string, body: string, _ct: string, cond: { ifMatch: string } | { ifNoneMatch: '*' }) => {
        const f = files.get(key);
        if ('ifMatch' in cond ? f?.etag !== cond.ifMatch : f !== undefined) return 'conflict' as const;
        files.set(key, { text: body, etag: `"e${++n}"` });
        return 'ok' as const;
      },
    ),
  } satisfies IndexStorage;
  const calls = () =>
    storage.readTextWithEtag.mock.calls.length +
    storage.readTextIfChanged.mock.calls.length +
    storage.putConditional.mock.calls.length;
  const json = () => JSON.parse(files.get(KEY)!.text);
  return { storage, files, calls, json };
}

const clock = (iso = '2026-12-07T00:00:00.000Z') => {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
};

const entry = (seed = 1) => ({
  caption: `photo ${seed}`,
  tags: ['a', `t${seed}`],
  embedding: new Float32Array([0.1 * seed, -1 / 3, 1e-7, Math.PI]),
});

describe('AiIndex', () => {
  it('creates a missing file with ifNoneMatch and round-trips Float32 values exactly', async () => {
    const fs = fakeStorage();
    const c = clock();
    const a = new AiIndex(fs.storage, cfg, { captionModel: 'claude-haiku-5-5', now: c.now });
    a.upsert('al', 'x.jpg', entry(3));
    await a.flush();
    expect(fs.storage.putConditional).toHaveBeenCalledTimes(1);
    expect(fs.storage.putConditional.mock.calls[0]![3]).toEqual({ ifNoneMatch: '*' });
    expect(fs.storage.putConditional.mock.calls[0]![0]).toBe(KEY);

    const doc = fs.json();
    expect(doc).toMatchObject({ version: 1, captionModel: 'claude-haiku-5-5', embedModel: 'voyage-4', failed: {}, deleted: {} });
    expect(typeof doc.entries['al/x.jpg'].embedding).toBe('string');
    expect(doc.entries['al/x.jpg'].analyzedAt).toBe('2026-12-07T00:00:00.000Z');

    const b = new AiIndex(fs.storage, cfg);
    const got = (await b.entries()).get('al/x.jpg')!;
    expect(got.caption).toBe('photo 3');
    expect(got.tags).toEqual(['a', 't3']);
    expect(got.embedding).toBeInstanceOf(Float32Array);
    expect(Array.from(got.embedding)).toEqual(Array.from(entry(3).embedding));
  });

  it('flush is a no-op without pending ops', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg);
    await a.flush();
    expect(fs.storage.putConditional).not.toHaveBeenCalled();
  });

  it('two concurrent writers each upserting a different photo both survive', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg, { captionModel: 'm' });
    const b = new AiIndex(fs.storage, cfg, { captionModel: 'm' });
    await a.entries();
    await b.entries();
    a.upsert('al', 'a.jpg', entry(1));
    b.upsert('al', 'b.jpg', entry(2));
    await a.flush();
    await b.flush(); // conflicts (file created by A), re-reads, merges
    expect(Object.keys(fs.json().entries).sort()).toEqual(['al/a.jpg', 'al/b.jpg']);
    expect((await new AiIndex(fs.storage, cfg).entries()).size).toBe(2);
  });

  it('a stale upsert does not resurrect a photo another writer removed later', async () => {
    const fs = fakeStorage();
    const seed = new AiIndex(fs.storage, cfg, { now: clock('2026-12-01T00:00:00.000Z').now });
    seed.upsert('al', 'x.jpg', entry(1));
    await seed.flush();

    const a = new AiIndex(fs.storage, cfg, { now: clock('2026-12-05T00:00:00.000Z').now });
    await a.entries();
    const b = new AiIndex(fs.storage, cfg, { now: clock('2026-12-06T00:00:00.000Z').now });
    b.remove('al', 'x.jpg');
    await b.flush();
    expect(fs.json().deleted['al/x.jpg']).toBe('2026-12-06T00:00:00.000Z');

    a.upsert('al', 'x.jpg', entry(2)); // analyzedAt 12-05, older than the removal
    await a.flush();
    expect(fs.json().entries['al/x.jpg']).toBeUndefined();
    expect(fs.json().deleted['al/x.jpg']).toBe('2026-12-06T00:00:00.000Z');
    expect((await a.entries()).has('al/x.jpg')).toBe(false);
  });

  it('an upsert newer than the removal wins and clears failed + deleted', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg, { now: clock('2026-12-06T00:00:00.000Z').now });
    a.markFailed('al', 'x.jpg', 'boom');
    a.remove('al', 'x.jpg');
    await a.flush();
    const b = new AiIndex(fs.storage, cfg, { now: clock('2026-12-07T00:00:00.000Z').now });
    b.markFailed('al', 'x.jpg', 'boom again');
    b.upsert('al', 'x.jpg', entry(1));
    await b.flush();
    const doc = fs.json();
    expect(doc.entries['al/x.jpg'].caption).toBe('photo 1');
    expect(doc.failed).toEqual({});
    expect(doc.deleted).toEqual({});
  });

  it('remove(album) drops every key of that album only', async () => {
    const fs = fakeStorage();
    const c = clock();
    const a = new AiIndex(fs.storage, cfg, { now: c.now });
    a.upsert('al', 'a.jpg', entry(1));
    a.upsert('al2', 'a.jpg', entry(2));
    a.markFailed('al', 'b.jpg', 'too big');
    await a.flush();
    c.advance(1000);
    a.remove('al');
    expect([...(await a.entries()).keys()]).toEqual(['al2/a.jpg']);
    await a.flush();
    const doc = fs.json();
    expect(Object.keys(doc.entries)).toEqual(['al2/a.jpg']);
    expect(doc.failed).toEqual({});
    expect(Object.keys(doc.deleted).sort()).toEqual(['al/a.jpg', 'al/b.jpg']);
    expect(doc.deleted['al/a.jpg']).toBe('2026-12-07T00:00:01.000Z');
  });

  it('has() is true for entries and recorded failures', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg);
    a.upsert('al', 'a.jpg', entry(1));
    a.markFailed('al', 'b.jpg', 'refused');
    expect(await a.has('al', 'a.jpg')).toBe(true);
    expect(await a.has('al', 'b.jpg')).toBe(true);
    expect(await a.has('al', 'c.jpg')).toBe(false);
    await a.flush();
    expect(fs.json().failed['al/b.jpg']).toMatchObject({ reason: 'refused' });
    const b = new AiIndex(fs.storage, cfg);
    expect(await b.has('al', 'b.jpg')).toBe(true);
  });

  it('entries() re-checks the ETag at most every reloadMs', async () => {
    const fs = fakeStorage();
    const w = new AiIndex(fs.storage, cfg);
    w.upsert('al', 'a.jpg', entry(1));
    await w.flush();

    const c = clock();
    const r = new AiIndex(fs.storage, cfg, { now: c.now, reloadMs: 60_000 });
    const first = await r.entries();
    expect(first.size).toBe(1);
    const before = fs.calls();
    c.advance(59_999);
    await r.entries();
    expect(fs.calls()).toBe(before);

    c.advance(1);
    const same = await r.entries();
    expect(fs.storage.readTextIfChanged).toHaveBeenCalledTimes(1);
    expect(fs.storage.readTextIfChanged.mock.calls[0]![0]).toBe(KEY);
    expect(same).toBe(first);

    w.upsert('al', 'b.jpg', entry(2));
    await w.flush();
    c.advance(60_000);
    const reloaded = await r.entries();
    expect(fs.storage.readTextIfChanged).toHaveBeenCalledTimes(2);
    expect([...reloaded.keys()].sort()).toEqual(['al/a.jpg', 'al/b.jpg']);
  });

  it('keeps the remote captionModel when none is given', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg, { captionModel: 'claude-haiku-5-5' });
    a.upsert('al', 'a.jpg', entry(1));
    await a.flush();
    const b = new AiIndex(fs.storage, cfg);
    b.upsert('al', 'b.jpg', entry(2));
    await b.flush();
    expect(fs.json().captionModel).toBe('claude-haiku-5-5');
  });

  it('throws after 5 conflicting attempts and keeps the pending ops', async () => {
    const fs = fakeStorage();
    fs.storage.putConditional.mockImplementation(async () => 'conflict');
    const a = new AiIndex(fs.storage, cfg);
    a.upsert('al', 'a.jpg', entry(1));
    await expect(a.flush()).rejects.toThrow(/conflict/i);
    expect(fs.storage.putConditional).toHaveBeenCalledTimes(5);
    expect(await a.has('al', 'a.jpg')).toBe(true);
  });
});
