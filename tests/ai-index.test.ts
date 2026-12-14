import { describe, it, expect, vi } from 'vitest';
import { AiIndex } from '../src/ai/index-store.js';
import type { Config } from '../src/config.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const cfg: Config = {
  awsRegion: 'r', bucket: 'b', rootPrefix: 'p/', accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't', cfAccessAud: 'a', adminEmails: [], port: 3000,
};
const KEY = 'p/_ai/index.json';

const fakeStorage = () => fakeDocStorage(KEY);

const clock = (iso = '2026-12-07T00:00:00.000Z') => {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
};

/** A 1024-dim vector (voyage-4) whose first values are `head`, the rest 0. */
const vec = (head: number[], dim = 1024) => {
  const v = new Float32Array(dim);
  v.set(head);
  return v;
};

const entry = (seed = 1) => ({
  caption: `photo ${seed}`,
  tags: ['a', `t${seed}`],
  embedding: vec([0.1 * seed, -1 / 3, 1e-7, Math.PI]),
});

describe('AiIndex', () => {
  it('creates a missing file with ifNoneMatch and round-trips Float32 values exactly', async () => {
    const fs = fakeStorage();
    const c = clock();
    const a = new AiIndex(fs.storage, cfg, { captionModel: 'claude-haiku-5-5', now: c.now });
    a.upsert('al', 'x.jpg', entry(3));
    await a.flush();
    expect(fs.storage.putConditionalEtag).toHaveBeenCalledTimes(1);
    expect(fs.storage.putConditionalEtag.mock.calls[0]![3]).toEqual({ ifNoneMatch: '*' });
    expect(fs.storage.putConditionalEtag.mock.calls[0]![0]).toBe(KEY);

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
    expect(fs.storage.putConditionalEtag).not.toHaveBeenCalled();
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

  it('upsert rejects a vector that is not 1024-dim, queueing nothing', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg);
    for (const dim of [0, 4, 1023, 1025, 2048]) {
      expect(() => a.upsert('al', 'a.jpg', { ...entry(1), embedding: vec([], dim) })).toThrow(/1024/);
    }
    expect(await a.has('al', 'a.jpg')).toBe(false);
    await a.flush();
    expect(fs.storage.putConditionalEtag).not.toHaveBeenCalled();
  });

  it('a stored entry of the wrong dimension is skipped (logged) on load, the rest kept', async () => {
    const fs = fakeStorage();
    const w = new AiIndex(fs.storage, cfg);
    w.upsert('al', 'good.jpg', entry(1));
    w.upsert('al', 'bad.jpg', entry(2));
    await w.flush();
    const doc = fs.json();
    doc.entries['al/bad.jpg'].embedding = Buffer.alloc(512 * 4).toString('base64');
    fs.files.set(KEY, { text: JSON.stringify(doc), etag: '"x"' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const r = new AiIndex(fs.storage, cfg);
      const got = await r.entries();
      expect([...got.keys()]).toEqual(['al/good.jpg']);
      expect(await r.has('al', 'bad.jpg')).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('al/bad.jpg'));
    } finally {
      warn.mockRestore();
    }
  });

  it('status() tells entries, failures and unknown apart', async () => {
    const a = new AiIndex(fakeStorage().storage, cfg);
    a.upsert('al', 'a.jpg', entry(1));
    a.markFailed('al', 'b.jpg', 'refused');
    expect(await a.status('al', 'a.jpg')).toBe('entry');
    expect(await a.status('al', 'b.jpg')).toBe('failed');
    expect(await a.status('al', 'c.jpg')).toBeUndefined();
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
    fs.storage.putConditionalEtag.mockImplementation(async () => 'conflict' as const);
    const a = new AiIndex(fs.storage, cfg);
    a.upsert('al', 'a.jpg', entry(1));
    await expect(a.flush()).rejects.toThrow(/conflict/i);
    expect(fs.storage.putConditionalEtag).toHaveBeenCalledTimes(5);
    expect(await a.has('al', 'a.jpg')).toBe(true);
  });

  it('an older remove re-applied after a conflict does not delete a newer upsert', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg, { now: clock('2026-12-05T00:00:00.000Z').now });
    await a.entries(); // file missing → A will try ifNoneMatch and conflict
    const b = new AiIndex(fs.storage, cfg, { now: clock('2026-12-06T00:00:00.000Z').now });
    b.upsert('al', 'x.jpg', entry(1));
    b.markFailed('al', 'y.jpg', 'boom');
    await b.flush();
    a.remove('al', 'x.jpg');
    a.remove('al');
    await a.flush();
    const doc = fs.json();
    expect(doc.entries['al/x.jpg'].caption).toBe('photo 1');
    expect(doc.failed['al/y.jpg']).toMatchObject({ reason: 'boom' });
    expect(doc.deleted).toEqual({});
  });

  it('an op pushed while a flush is in flight stays pending and goes out with the next flush', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg);
    a.upsert('al', 'a.jpg', entry(1));
    let release!: () => void;
    fs.hold.promise = new Promise((r) => (release = r));
    const first = a.flush();
    await vi.waitFor(() => expect(fs.storage.putConditionalEtag).toHaveBeenCalledTimes(1));
    a.upsert('al', 'b.jpg', entry(2));
    release();
    await first;
    expect(Object.keys(fs.json().entries)).toEqual(['al/a.jpg']);
    expect(await a.has('al', 'b.jpg')).toBe(true);
    await a.flush();
    expect(Object.keys(fs.json().entries).sort()).toEqual(['al/a.jpg', 'al/b.jpg']);
  });

  it('consecutive flushes with no remote change reuse the written ETag and do not re-download', async () => {
    const fs = fakeStorage();
    const c = clock();
    const a = new AiIndex(fs.storage, cfg, { now: c.now, reloadMs: 60_000 });
    a.upsert('al', 'a.jpg', entry(1));
    await a.flush();
    const reads = fs.storage.readTextWithEtag.mock.calls.length;
    a.upsert('al', 'b.jpg', entry(2));
    await a.flush();
    expect(fs.storage.readTextWithEtag.mock.calls.length).toBe(reads);
    expect(fs.storage.putConditionalEtag.mock.calls[1]![3]).toEqual({ ifMatch: '"e1"' });
    c.advance(60_000);
    await a.entries();
    expect(fs.storage.readTextWithEtag.mock.calls.length).toBe(reads);
    expect(fs.storage.readTextIfChanged).toHaveBeenLastCalledWith(KEY, '"e2"');
  });

  it('skips the PUT when every pending op is a no-op after merging', async () => {
    const fs = fakeStorage();
    const seed = new AiIndex(fs.storage, cfg, { now: clock('2026-12-01T00:00:00.000Z').now });
    seed.upsert('al', 'x.jpg', entry(1));
    await seed.flush();
    const a = new AiIndex(fs.storage, cfg, { now: clock('2026-12-05T00:00:00.000Z').now });
    await a.entries();
    const b = new AiIndex(fs.storage, cfg, { now: clock('2026-12-06T00:00:00.000Z').now });
    b.remove('al', 'x.jpg');
    await b.flush();
    const etag = fs.files.get(KEY)!.etag;
    a.upsert('al', 'x.jpg', entry(2)); // dropped once merged with B's newer tombstone
    a.markFailed('al', 'x.jpg', 'stale');
    const puts = fs.storage.putConditionalEtag.mock.calls.length;
    await a.flush();
    expect(fs.storage.putConditionalEtag.mock.calls.length).toBe(puts + 1); // the conflicting attempt only
    expect(fs.files.get(KEY)!.etag).toBe(etag);
    await a.flush();
    expect(fs.storage.putConditionalEtag.mock.calls.length).toBe(puts + 1);
  });

  it('a remove that is a no-op on a stale cached copy is re-checked against the remote before skipping', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg, { now: clock('2026-12-06T00:00:00.000Z').now });
    a.upsert('other', 'z.jpg', entry(9));
    await a.flush(); // A now caches base + ETag without reading
    const b = new AiIndex(fs.storage, cfg, { now: clock('2026-12-05T00:00:00.000Z').now });
    b.upsert('al', 'c.jpg', entry(1));
    await b.flush();
    a.remove('al'); // nothing under al/ in A's cached copy
    await a.flush();
    expect(fs.json().entries['al/c.jpg']).toBeUndefined();
    expect(fs.json().deleted['al/c.jpg']).toBe('2026-12-06T00:00:00.000Z');
  });

  it('a failed periodic refresh logs, keeps the cached doc, and retries after reloadMs', async () => {
    const fs = fakeStorage();
    const w = new AiIndex(fs.storage, cfg);
    w.upsert('al', 'a.jpg', entry(1));
    await w.flush();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const c = clock();
      const r = new AiIndex(fs.storage, cfg, { now: c.now, reloadMs: 1000 });
      const first = await r.entries();

      fs.storage.readTextIfChanged.mockRejectedValueOnce(new Error('S3 down'));
      c.advance(1000);
      expect(await r.entries()).toBe(first);
      expect(warn).toHaveBeenCalledTimes(1);
      const calls = fs.calls();
      expect(await r.entries()).toBe(first);
      expect(fs.calls()).toBe(calls);

      const good = fs.files.get(KEY)!.text;
      fs.files.set(KEY, { text: '{not json', etag: '"bad"' });
      c.advance(1000);
      expect(await r.entries()).toBe(first);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(await r.entries()).toBe(first);
      expect(fs.calls()).toBe(calls + 1);

      const doc = JSON.parse(good);
      doc.entries['al/b.jpg'] = doc.entries['al/a.jpg'];
      fs.files.set(KEY, { text: JSON.stringify(doc), etag: '"fixed"' });
      c.advance(1000);
      expect([...(await r.entries()).keys()].sort()).toEqual(['al/a.jpg', 'al/b.jpg']);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('the first load and flush still throw on storage or parse errors', async () => {
    const fs = fakeStorage();
    fs.files.set(KEY, { text: '{not json', etag: '"bad"' });
    await expect(new AiIndex(fs.storage, cfg).entries()).rejects.toThrow();
    const a = new AiIndex(fs.storage, cfg);
    a.upsert('al', 'a.jpg', entry(1));
    await expect(a.flush()).rejects.toThrow();
    fs.storage.readTextWithEtag.mockRejectedValueOnce(new Error('S3 down'));
    await expect(new AiIndex(fs.storage, cfg).entries()).rejects.toThrow('S3 down');
  });
});

describe('AiIndex moderation', () => {
  const mod = (level: 0 | 1 | 2 | 3 = 1, score = 80) => ({ level, score, labels: [{ name: 'Suggestive', confidence: score }] });

  it('records, reloads and reports moderation status', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg, { now: clock().now });
    expect(await a.moderationStatus('al', 'x.jpg')).toBeUndefined();
    a.markModerationFailed('al', 'y.jpg', 'bad');
    a.setModeration('al', 'x.jpg', mod(2, 91.5));
    await a.flush();
    expect(fs.json().moderation['al/x.jpg']).toEqual({ ...mod(2, 91.5), at: '2026-12-07T00:00:00.000Z' });

    const b = new AiIndex(fs.storage, cfg);
    expect(await b.moderationStatus('al', 'x.jpg')).toBe('entry');
    expect(await b.moderationStatus('al', 'y.jpg')).toBe('failed');
    expect((await b.moderations()).get('al/x.jpg')?.level).toBe(2);
    // Moderation alone does not make the caption step done.
    expect(await b.status('al', 'x.jpg')).toBeUndefined();
  });

  it('a later success clears the recorded failure', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg);
    a.markModerationFailed('al', 'x.jpg', 'bad');
    a.setModeration('al', 'x.jpg', mod());
    await a.flush();
    expect(fs.json().moderationFailed).toEqual({});
    expect(await a.moderationStatus('al', 'x.jpg')).toBe('entry');
  });

  it('removing a photo or an album drops its moderation records', async () => {
    const fs = fakeStorage();
    const c = clock();
    const a = new AiIndex(fs.storage, cfg, { now: c.now });
    a.setModeration('al', 'x.jpg', mod());
    a.setModeration('al', 'y.jpg', mod());
    a.markModerationFailed('al', 'z.jpg', 'bad');
    a.setModeration('other', 'x.jpg', mod());
    c.advance(1000);
    a.remove('al', 'x.jpg');
    await a.flush();
    expect(Object.keys(fs.json().moderation).sort()).toEqual(['al/y.jpg', 'other/x.jpg']);
    c.advance(1000);
    a.remove('al');
    await a.flush();
    expect(Object.keys(fs.json().moderation)).toEqual(['other/x.jpg']);
    expect(fs.json().moderationFailed).toEqual({});
  });

  it('a stale moderation write does not resurrect a removed photo', async () => {
    const fs = fakeStorage();
    const stale = new AiIndex(fs.storage, cfg, { now: clock('2026-12-01T00:00:00.000Z').now });
    const remover = new AiIndex(fs.storage, cfg, { now: clock('2026-12-02T00:00:00.000Z').now });
    remover.remove('al', 'x.jpg');
    await remover.flush();
    stale.setModeration('al', 'x.jpg', mod());
    await stale.flush();
    expect(await new AiIndex(fs.storage, cfg).moderationStatus('al', 'x.jpg')).toBeUndefined();
  });

  it('reads documents written before moderation existed', async () => {
    const fs = fakeStorage();
    const a = new AiIndex(fs.storage, cfg);
    a.upsert('al', 'x.jpg', entry(1));
    await a.flush();
    const doc = fs.json();
    delete doc.moderation;
    delete doc.moderationFailed;
    const old = fakeStorage();
    await old.storage.putConditionalEtag(KEY, JSON.stringify(doc), 'application/json', { ifNoneMatch: '*' });
    const b = new AiIndex(old.storage, cfg);
    expect((await b.moderations()).size).toBe(0);
    expect(await b.status('al', 'x.jpg')).toBe('entry');
  });
});
