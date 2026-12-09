import { describe, it, expect } from 'vitest';
import { FaceStore, type FaceRecord } from '../src/faces/face-store.js';
import type { Config } from '../src/config.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const cfg: Config = {
  awsRegion: 'r', bucket: 'b', rootPrefix: 'p/', accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't', cfAccessAud: 'a', adminEmails: [], port: 3000,
};
const KEY = 'p/_ai/faces.json';

const clock = (iso = '2026-12-07T00:00:00.000Z') => {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
};

const face = (faceId: string, personId: string, size = 0.1): FaceRecord => ({
  faceId, personId, confidence: 99.5, box: { l: 0.1, t: 0.2, w: size, h: size },
});

describe('FaceStore', () => {
  it('writes the documented file format to _ai/faces.json', async () => {
    const fs = fakeDocStorage(KEY);
    const s = new FaceStore(fs.storage, cfg, { now: clock().now });
    s.recordPhoto('A', 'x.jpg', [face('f1', 'p1')]);
    s.markFailed('A', 'bad.jpg', 'InvalidImageFormatException');
    s.setName('A', 'p1', 'Mon');
    await s.flush();
    expect(fs.storage.putConditionalEtag.mock.calls[0]![0]).toBe(KEY);
    expect(fs.json()).toEqual({
      version: 1,
      photos: { 'A/x.jpg': { at: '2026-12-07T00:00:00.000Z', faceIds: ['f1'] } },
      failed: { 'A/bad.jpg': { reason: 'InvalidImageFormatException', at: '2026-12-07T00:00:00.000Z' } },
      faces: { f1: { album: 'A', file: 'x.jpg', box: { l: 0.1, t: 0.2, w: 0.1, h: 0.1 }, personId: 'p1', confidence: 99.5 } },
      names: { A: { p1: 'Mon' } },
      merges: [],
      deleted: {},
    });
    const t = new FaceStore(fs.storage, cfg);
    expect(await t.status('A', 'x.jpg')).toBe('done');
    expect(await t.status('A', 'bad.jpg')).toBe('failed');
    expect(await t.status('A', 'none.jpg')).toBeUndefined();
    expect(await t.personOfFace('f1')).toEqual({ personId: 'p1', album: 'A', file: 'x.jpg' });
    expect(await t.personOfFace('nope')).toBeUndefined();
  });

  it('records a photo with zero faces as done, and recording again replaces its faces', async () => {
    const fs = fakeDocStorage(KEY);
    const s = new FaceStore(fs.storage, cfg);
    s.markFailed('A', 'x.jpg', 'boom');
    s.recordPhoto('A', 'x.jpg', [face('f1', 'p1'), face('f2', 'p2')]);
    expect(await s.status('A', 'x.jpg')).toBe('done');
    s.recordPhoto('A', 'x.jpg', [face('f3', 'p1')]);
    s.recordPhoto('A', 'empty.jpg', []);
    expect(await s.faceIdsOf('A', 'x.jpg')).toEqual(['f3']);
    expect(await s.personOfFace('f1')).toBeUndefined();
    expect(await s.status('A', 'empty.jpg')).toBe('done');
    await s.flush();
    expect(Object.keys(fs.json().faces)).toEqual(['f3']);
    expect(fs.json().failed).toEqual({});
  });

  it('peopleInAlbum counts photos per person, sorted desc, with album names and largest-box cover', async () => {
    const fs = fakeDocStorage(KEY);
    const s = new FaceStore(fs.storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1', 0.1), face('f2', 'p2', 0.3)]);
    s.recordPhoto('A', '2.jpg', [face('f3', 'p2', 0.2), face('f4', 'p3', 0.1)]);
    s.recordPhoto('A', '3.jpg', [face('f5', 'p2', 0.1)]);
    s.recordPhoto('B', '1.jpg', [face('f6', 'p1', 0.9)]);
    s.setName('A', 'p2', 'Mon');
    s.setName('B', 'p1', 'Na');
    const people = await s.peopleInAlbum('A');
    expect(people[0]).toEqual({ personId: 'p2', name: 'Mon', photos: 3, coverFaceId: 'f2' });
    expect(people.slice(1).map((p) => p.photos)).toEqual([1, 1]);
    // p1's name is set only in B and its larger face in B is not this album's cover.
    expect(people.find((p) => p.personId === 'p1')).toEqual({ personId: 'p1', name: undefined, photos: 1, coverFaceId: 'f1' });
    expect(await s.peopleInAlbum('C')).toEqual([]);
    expect((await s.personIdsInPhoto('A', '2.jpg')).sort()).toEqual(['p2', 'p3']);
    expect(await s.personIdsInPhoto('A', 'none.jpg')).toEqual([]);
  });

  it('peopleInAlbum with a file list counts and picks covers among those files only', async () => {
    const s = new FaceStore(fakeDocStorage(KEY).storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1', 0.1), face('f2', 'p2', 0.1)]);
    s.recordPhoto('A', '2.jpg', [face('f3', 'p1', 0.5)]); // deleted outside the app
    s.recordPhoto('A', 'gone.jpg', [face('f4', 'p3', 0.1)]); // deleted outside the app
    expect(await s.peopleInAlbum('A', ['1.jpg', 'new.jpg'])).toEqual([
      { personId: 'p1', name: undefined, photos: 1, coverFaceId: 'f1' },
      { personId: 'p2', name: undefined, photos: 1, coverFaceId: 'f2' },
    ]);
    expect((await s.peopleInAlbum('A')).map((p) => p.personId)).toEqual(['p1', 'p2', 'p3']);
    expect(await s.peopleInAlbum('A', [])).toEqual([]);
  });

  it('counts a person once per photo even with two faces in it', async () => {
    const s = new FaceStore(fakeDocStorage(KEY).storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1', 0.1), face('f2', 'p1', 0.2)]);
    expect(await s.peopleInAlbum('A')).toEqual([{ personId: 'p1', name: undefined, photos: 1, coverFaceId: 'f2' }]);
    expect(await s.personIdsInPhoto('A', '1.jpg')).toEqual(['p1']);
  });

  it('recordPhoto keeps its own copy of the faces', async () => {
    const fs = fakeDocStorage(KEY);
    const s = new FaceStore(fs.storage, cfg);
    const faces = [face('f1', 'p1')];
    s.recordPhoto('A', '1.jpg', faces);
    faces[0]!.box.w = 0.9;
    faces[0]!.personId = 'p9';
    faces.push(face('f2', 'p2'));
    await s.flush();
    expect(fs.json().faces).toEqual({
      f1: { album: 'A', file: '1.jpg', box: { l: 0.1, t: 0.2, w: 0.1, h: 0.1 }, personId: 'p1', confidence: 99.5 },
    });
  });

  it('setName with undefined clears the name', async () => {
    const s = new FaceStore(fakeDocStorage(KEY).storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
    s.setName('A', 'p1', 'Mon');
    s.setName('A', 'p1', undefined);
    expect((await s.peopleInAlbum('A'))[0]!.name).toBeUndefined();
    expect((await s.namesIn(['A'])).size).toBe(0);
  });

  it('removePhoto removes its faces and names of persons left without faces in the album', async () => {
    const fs = fakeDocStorage(KEY);
    const s = new FaceStore(fs.storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1'), face('f2', 'p2')]);
    s.recordPhoto('A', '2.jpg', [face('f3', 'p2')]);
    s.setName('A', 'p1', 'Na');
    s.setName('A', 'p2', 'Mon');
    expect(await s.faceIdsOf('A', '1.jpg')).toEqual(['f1', 'f2']);
    s.removePhoto('A', '1.jpg');
    expect(await s.faceIdsOf('A', '1.jpg')).toEqual([]);
    expect(await s.status('A', '1.jpg')).toBeUndefined();
    expect(await s.personOfFace('f1')).toBeUndefined();
    expect(await s.peopleInAlbum('A')).toEqual([{ personId: 'p2', name: 'Mon', photos: 1, coverFaceId: 'f3' }]);
    await s.flush();
    expect(fs.json().names).toEqual({ A: { p2: 'Mon' } });
    expect(Object.keys(fs.json().deleted)).toEqual(['A/1.jpg']);
  });

  it('removeAlbum removes every face and the album names, leaving other albums', async () => {
    const fs = fakeDocStorage(KEY);
    const s = new FaceStore(fs.storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
    s.recordPhoto('A', '2.jpg', [face('f2', 'p2'), face('f3', 'p1')]);
    s.markFailed('A', '3.jpg', 'x');
    s.recordPhoto('AB', '1.jpg', [face('f4', 'p1')]);
    s.setName('A', 'p1', 'Mon');
    s.setName('AB', 'p1', 'Mon');
    expect((await s.faceIdsOf('A')).sort()).toEqual(['f1', 'f2', 'f3']);
    s.removeAlbum('A');
    expect(await s.faceIdsOf('A')).toEqual([]);
    expect(await s.status('A', '3.jpg')).toBeUndefined();
    expect(await s.faceIdsOf('AB')).toEqual(['f4']);
    await s.flush();
    expect(fs.json().names).toEqual({ AB: { p1: 'Mon' } });
    expect(Object.keys(fs.json().faces)).toEqual(['f4']);
  });

  it('a stale recordPhoto does not resurrect a photo another writer removed later', async () => {
    const fs = fakeDocStorage(KEY);
    const c1 = clock('2026-12-01T00:00:00.000Z');
    const a = new FaceStore(fs.storage, cfg, { now: c1.now });
    const b = new FaceStore(fs.storage, cfg, { now: clock('2026-12-02T00:00:00.000Z').now });
    await a.status('A', 'x.jpg');
    a.recordPhoto('A', 'x.jpg', [face('f1', 'p1')]); // stamped 12-01
    b.removePhoto('A', 'x.jpg'); // stamped 12-02
    await b.flush();
    await a.flush();
    expect(fs.json().faces).toEqual({});
    expect(fs.json().photos).toEqual({});
  });

  it('a remove does not delete a photo recorded after it', async () => {
    const fs = fakeDocStorage(KEY);
    const a = new FaceStore(fs.storage, cfg, { now: clock('2026-12-01T00:00:00.000Z').now });
    const b = new FaceStore(fs.storage, cfg, { now: clock('2026-12-02T00:00:00.000Z').now });
    await a.status('A', 'x.jpg');
    a.removeAlbum('A'); // stamped 12-01
    b.recordPhoto('A', 'x.jpg', [face('f1', 'p1')]); // stamped 12-02
    b.setName('A', 'p1', 'Mon');
    await b.flush();
    await a.flush();
    expect(Object.keys(fs.json().faces)).toEqual(['f1']);
    expect(fs.json().names).toEqual({ A: { p1: 'Mon' } });
  });

  it('two instances recording different photos concurrently both survive', async () => {
    const fs = fakeDocStorage(KEY);
    const a = new FaceStore(fs.storage, cfg);
    const b = new FaceStore(fs.storage, cfg);
    await a.status('A', '1.jpg');
    await b.status('A', '1.jpg');
    a.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
    b.recordPhoto('A', '2.jpg', [face('f2', 'p2')]);
    await a.flush();
    await b.flush(); // conflicts, re-reads, re-applies
    expect(Object.keys(fs.json().photos).sort()).toEqual(['A/1.jpg', 'A/2.jpg']);
    expect(Object.keys(fs.json().faces).sort()).toEqual(['f1', 'f2']);
  });

  describe('merge', () => {
    it('moves every face of from (in every album) to into, transfers names and logs the merge', async () => {
      const fs = fakeDocStorage(KEY);
      const s = new FaceStore(fs.storage, cfg, { now: clock().now });
      s.recordPhoto('A', '1.jpg', [face('f1', 'p1'), face('f2', 'p2')]);
      s.recordPhoto('B', '1.jpg', [face('f3', 'p1')]);
      s.recordPhoto('C', '1.jpg', [face('f4', 'p1'), face('f5', 'p2')]);
      s.setName('A', 'p2', 'Mon');
      s.setName('A', 'p1', 'Mon');
      s.setName('B', 'p1', 'Bé Mon'); // only from named in B → moves over
      s.setName('C', 'p1', 'Monny');
      s.setName('C', 'p2', 'Mon C'); // both named in C → into's name wins
      s.merge('p1', 'p2', 'A', 'alice@x');
      expect(await s.personOfFace('f3')).toEqual({ personId: 'p2', album: 'B', file: '1.jpg' });
      expect(await s.peopleInAlbum('A')).toEqual([{ personId: 'p2', name: 'Mon', photos: 1, coverFaceId: 'f1' }]);
      await s.flush();
      const doc = fs.json();
      expect(Object.values(doc.faces).map((f: any) => f.personId)).toEqual(['p2', 'p2', 'p2', 'p2', 'p2']);
      expect(doc.names).toEqual({ A: { p2: 'Mon' }, B: { p2: 'Bé Mon' }, C: { p2: 'Mon C' } });
      expect(doc.merges).toEqual([{ from: 'p1', into: 'p2', album: 'A', at: '2026-12-07T00:00:00.000Z', by: 'alice@x' }]);
    });

    it('re-applied after a conflict, still moves a face of from that another writer recorded meanwhile', async () => {
      const fs = fakeDocStorage(KEY);
      const seed = new FaceStore(fs.storage, cfg);
      seed.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
      seed.recordPhoto('A', '2.jpg', [face('f2', 'p2')]);
      await seed.flush();
      const a = new FaceStore(fs.storage, cfg);
      const b = new FaceStore(fs.storage, cfg);
      await a.status('A', '1.jpg');
      await b.status('A', '1.jpg');
      a.merge('p1', 'p2', 'A', 'alice@x');
      b.recordPhoto('A', '3.jpg', [face('f3', 'p1')]);
      await b.flush();
      await a.flush(); // conflicts with b's write; merge re-applied on the fresh copy
      expect(fs.json().faces.f3.personId).toBe('p2');
      expect(fs.json().faces.f1.personId).toBe('p2');
      expect(fs.json().photos['A/3.jpg']).toBeDefined();
    });

    it('a face of from recorded after the merge landed goes to into', async () => {
      const fs = fakeDocStorage(KEY);
      const seed = new FaceStore(fs.storage, cfg);
      seed.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
      seed.recordPhoto('A', '2.jpg', [face('f2', 'p2')]);
      await seed.flush();
      const a = new FaceStore(fs.storage, cfg);
      const b = new FaceStore(fs.storage, cfg);
      await a.status('A', '1.jpg');
      await b.status('A', '1.jpg');
      a.merge('p1', 'p2', 'A', 'alice@x');
      b.recordPhoto('A', '3.jpg', [face('f3', 'p1')]); // b matched against its stale copy
      await a.flush();
      await b.flush();
      expect(fs.json().faces.f3.personId).toBe('p2');
    });

    it('a rename replayed after another writer\'s merge lands on the surviving person', async () => {
      const fs = fakeDocStorage(KEY);
      const seed = new FaceStore(fs.storage, cfg);
      seed.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
      seed.recordPhoto('A', '2.jpg', [face('f2', 'p2')]);
      await seed.flush();
      const a = new FaceStore(fs.storage, cfg);
      const b = new FaceStore(fs.storage, cfg);
      await a.status('A', '1.jpg');
      await b.status('A', '1.jpg');
      a.setName('A', 'p1', 'Mon'); // a still sees p1
      b.merge('p1', 'p2', 'A', 'bob@x');
      await b.flush();
      await a.flush(); // conflicts; the rename is re-applied after the merge
      expect(fs.json().names).toEqual({ A: { p2: 'Mon' } });
      expect(await new FaceStore(fs.storage, cfg).peopleInAlbum('A')).toEqual([
        { personId: 'p2', name: 'Mon', photos: 2, coverFaceId: 'f1' },
      ]);
    });

    it('resolves a person through merge history in order, including a merge back', async () => {
      const fs = fakeDocStorage(KEY);
      const at = '2026-12-01T00:00:00.000Z';
      fs.files.set(KEY, {
        etag: '"x"',
        text: JSON.stringify({
          version: 1, photos: {}, failed: {}, faces: {}, names: {}, deleted: {},
          merges: [{ from: 'p1', into: 'p2', album: 'A', at, by: 'x' }, { from: 'p2', into: 'p1', album: 'A', at, by: 'x' }],
        }),
      });
      const s = new FaceStore(fs.storage, cfg);
      s.recordPhoto('A', '1.jpg', [face('f1', 'p2'), face('f2', 'p1')]);
      expect((await s.personOfFace('f1'))!.personId).toBe('p1');
      expect((await s.personOfFace('f2'))!.personId).toBe('p1');
    });

    it('merging back a person that was merged away is a no-op, and later faces stay together', async () => {
      const fs = fakeDocStorage(KEY);
      const s = new FaceStore(fs.storage, cfg);
      s.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
      s.recordPhoto('A', '2.jpg', [face('f2', 'p2')]);
      s.merge('p1', 'p2', 'A', 'x');
      s.merge('p2', 'p1', 'A', 'x'); // p1 is already p2
      s.recordPhoto('A', '3.jpg', [face('f3', 'p1')]);
      await s.flush();
      const doc = fs.json();
      expect(Object.values(doc.faces).map((f: any) => f.personId)).toEqual(['p2', 'p2', 'p2']);
      expect(doc.merges.map((m: any) => [m.from, m.into])).toEqual([['p1', 'p2']]);
    });

    it('resolves the target through a merge another writer landed first', async () => {
      const fs = fakeDocStorage(KEY);
      const seed = new FaceStore(fs.storage, cfg);
      seed.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
      seed.recordPhoto('A', '2.jpg', [face('f2', 'p2')]);
      seed.recordPhoto('B', '1.jpg', [face('f3', 'p3'), face('f4', 'p1')]);
      seed.setName('A', 'p1', 'Mon');
      seed.setName('A', 'p2', 'Mon');
      seed.setName('B', 'p1', 'Bé Mon');
      seed.setName('B', 'p3', 'Ba');
      await seed.flush();
      const a = new FaceStore(fs.storage, cfg, { now: clock('2026-12-08T00:00:00.000Z').now });
      const b = new FaceStore(fs.storage, cfg);
      await a.status('A', '1.jpg');
      await b.status('A', '1.jpg');
      a.merge('p1', 'p2', 'A', 'alice@x');
      b.merge('p2', 'p3', 'A', 'bob@x');
      await b.flush();
      await a.flush(); // conflicts; p2 is now p3, so p1 merges into p3
      const doc = fs.json();
      expect(Object.values(doc.faces).map((f: any) => f.personId)).toEqual(['p3', 'p3', 'p3', 'p3']);
      // A: p2's "Mon" moved to p3, then p1's "Mon" lost to it; B: p3 keeps "Ba" over p1's "Bé Mon".
      expect(doc.names).toEqual({ A: { p3: 'Mon' }, B: { p3: 'Ba' } });
      expect(doc.merges.map((m: any) => [m.from, m.into, m.by])).toEqual([['p2', 'p3', 'bob@x'], ['p1', 'p3', 'alice@x']]);
    });

    it('merging a person into itself changes nothing', async () => {
      const fs = fakeDocStorage(KEY);
      const s = new FaceStore(fs.storage, cfg);
      s.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
      await s.flush();
      s.merge('p1', 'p1', 'A', 'x');
      await s.flush();
      expect(fs.json().merges).toEqual([]);
    });
  });

  it('namesIn only reads names of the given albums', async () => {
    const s = new FaceStore(fakeDocStorage(KEY).storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1')]);
    s.recordPhoto('B', '1.jpg', [face('f2', 'p1'), face('f3', 'p2')]);
    s.recordPhoto('C', '1.jpg', [face('f4', 'p3')]);
    s.setName('A', 'p1', 'Mon');
    s.setName('B', 'p1', 'Minh Quân');
    s.setName('B', 'p2', 'Na');
    s.setName('C', 'p3', 'Na');
    expect(await s.namesIn(['B'])).toEqual(new Map([['Minh Quân', new Set(['p1'])], ['Na', new Set(['p2'])]]));
    expect((await s.namesIn(['B'])).has('Mon')).toBe(false);
    expect(await s.namesIn(['B', 'C'])).toEqual(
      new Map([['Minh Quân', new Set(['p1'])], ['Na', new Set(['p2', 'p3'])]]),
    );
    expect((await s.namesIn([])).size).toBe(0);
  });

  it('photosWithAll returns photos holding a person of every set, from the given albums only', async () => {
    const s = new FaceStore(fakeDocStorage(KEY).storage, cfg);
    s.recordPhoto('A', '2.jpg', [face('f1', 'p1')]);
    s.recordPhoto('A', '1.jpg', [face('f2', 'p1'), face('f3', 'p2')]);
    s.recordPhoto('A', '3.jpg', [face('f4', 'p2')]);
    s.recordPhoto('B', '1.jpg', [face('f5', 'p1')]);
    s.recordPhoto('C', '1.jpg', [face('f6', 'p1'), face('f7', 'p2')]);
    expect(await s.photosWithAll([new Set(['p1'])], ['A', 'B'])).toEqual(['A/1.jpg', 'A/2.jpg', 'B/1.jpg']);
    expect(await s.photosWithAll([new Set(['p1']), new Set(['p2'])], ['A', 'B'])).toEqual(['A/1.jpg']);
    expect(await s.photosWithAll([new Set(['p1', 'p2'])], ['A'])).toEqual(['A/1.jpg', 'A/2.jpg', 'A/3.jpg']);
    expect(await s.photosWithAll([], ['A'])).toEqual([]);
  });

  it('photosWithAll matches photos of sub-albums by their full album path', async () => {
    const s = new FaceStore(fakeDocStorage(KEY).storage, cfg);
    s.recordPhoto('A/2024', '1.jpg', [face('f1', 'p1')]);
    s.recordPhoto('A', '1.jpg', [face('f2', 'p1')]);
    expect(await s.photosWithAll([new Set(['p1'])], ['A/2024'])).toEqual(['A/2024/1.jpg']);
    expect(await s.photosWithAll([new Set(['p1'])], ['A', 'A/2024'])).toEqual(['A/1.jpg', 'A/2024/1.jpg']);
  });

  it('sharePhoto is true only when both persons appear in one photo', async () => {
    const s = new FaceStore(fakeDocStorage(KEY).storage, cfg);
    s.recordPhoto('A', '1.jpg', [face('f1', 'p1'), face('f2', 'p2')]);
    s.recordPhoto('A', '2.jpg', [face('f3', 'p3')]);
    s.recordPhoto('B', '1.jpg', [face('f4', 'p1')]);
    expect(await s.sharePhoto('p1', 'p2')).toBe(true);
    expect(await s.sharePhoto('p2', 'p1')).toBe(true);
    expect(await s.sharePhoto('p1', 'p3')).toBe(false);
    expect(await s.sharePhoto('p1', 'nobody')).toBe(false);
  });

  it('rejects a file of an unknown version', async () => {
    const fs = fakeDocStorage(KEY);
    fs.files.set(KEY, { text: JSON.stringify({ version: 2 }), etag: '"x"' });
    await expect(new FaceStore(fs.storage, cfg).status('A', 'x.jpg')).rejects.toThrow(/version/);
  });
});
