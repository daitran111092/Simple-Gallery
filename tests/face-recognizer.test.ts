import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { mockClient } from 'aws-sdk-client-mock';
import {
  RekognitionClient,
  CreateCollectionCommand,
  IndexFacesCommand,
  SearchFacesCommand,
  DeleteFacesCommand,
  type FaceMatch,
} from '@aws-sdk/client-rekognition';
import { FaceRecognizer } from '../src/faces/recognizer.js';
import { FaceStore, type FaceRecord } from '../src/faces/face-store.js';
import type { Config } from '../src/config.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const cfg: Config = {
  awsRegion: 'r', bucket: 'b', rootPrefix: 'p/', accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't', cfAccessAud: 'a', adminEmails: [], port: 3000,
  faces: { collection: 'col' },
};

const rek = new RekognitionClient({ region: 'us-east-1' });
const mock = mockClient(rek);

const image = () => sharp({ create: { width: 400, height: 300, channels: 3, background: 'blue' } }).jpeg().toBuffer();

const indexed = (...ids: string[]) => ({
  FaceRecords: ids.map((id, i) => ({
    Face: { FaceId: id, Confidence: 99 - i, BoundingBox: { Left: 0.1 + i * 0.4, Top: 0.2, Width: 0.2, Height: 0.3 } },
  })),
});
const match = (id: string, sim: number): FaceMatch => ({ Face: { FaceId: id }, Similarity: sim });
const known = (faceId: string, personId: string): FaceRecord => ({
  faceId, personId, confidence: 99, box: { l: 0, t: 0, w: 0.1, h: 0.1 },
});

function setup() {
  const store = new FaceStore(fakeDocStorage('p/_ai/faces.json').storage, cfg);
  const storage = { put: vi.fn(async (_k: string, _b: Buffer, _ct: string) => {}), deleteKeys: vi.fn(async (_k: string[]) => {}) };
  let n = 0;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); };
  const r = new FaceRecognizer({ rek, store, storage, cfg, newId: () => `new-${++n}`, sleep });
  return { store, storage, r, sleeps };
}

const notYetSearchable = () =>
  Object.assign(new Error('faceId was not found in the collection.'), { name: 'InvalidParameterException' });

beforeEach(() => mock.reset());

describe('FaceRecognizer.recognize', () => {
  it('indexes the photo, assigns persons from known faces of other photos, saves crops', async () => {
    const { store, storage, r } = setup();
    store.recordPhoto('old', 'x.jpg', [known('k1', 'p1'), known('k2', 'p2')]);
    store.recordPhoto('al', 'a.jpg', [known('k0', 'p0')]); // an earlier run of the same photo
    mock.on(IndexFacesCommand).resolves(indexed('n1', 'n2'));
    mock.on(SearchFacesCommand, { FaceId: 'n1' }).resolves({
      FaceMatches: [match('k2', 92), match('n2', 99.9), match('k0', 99), match('zz', 98), match('k1', 97)],
    });
    mock.on(SearchFacesCommand, { FaceId: 'n2' }).resolves({ FaceMatches: [match('n1', 99), match('zz', 95)] });

    const recs = await r.recognize('al', 'a.jpg', await image());

    expect(recs).toEqual([
      { faceId: 'n1', personId: 'p1', confidence: 99, box: { l: 0.1, t: 0.2, w: 0.2, h: 0.3 } },
      { faceId: 'n2', personId: 'new-1', confidence: 98, box: { l: 0.5, t: 0.2, w: 0.2, h: 0.3 } },
    ]);
    const index = mock.commandCalls(IndexFacesCommand);
    expect(index).toHaveLength(1);
    expect(index[0]!.args[0].input).toMatchObject({
      CollectionId: 'col',
      ExternalImageId: createHash('sha1').update('al/a.jpg').digest('hex'),
      QualityFilter: 'AUTO',
      MaxFaces: 20,
    });
    expect(index[0]!.args[0].input.Image?.Bytes).toBeInstanceOf(Uint8Array);
    expect(mock.commandCalls(SearchFacesCommand).map((c) => c.args[0].input)).toEqual([
      { CollectionId: 'col', FaceId: 'n1', FaceMatchThreshold: 90, MaxFaces: 10 },
      { CollectionId: 'col', FaceId: 'n2', FaceMatchThreshold: 90, MaxFaces: 10 },
    ]);
    expect(storage.put.mock.calls.map((c) => [c[0], c[2]])).toEqual([
      ['p/_faces/n1.jpg', 'image/jpeg'],
      ['p/_faces/n2.jpg', 'image/jpeg'],
    ]);
    const crop = await sharp(storage.put.mock.calls[0]![1]).metadata();
    expect([crop.format, crop.width, crop.height]).toEqual(['jpeg', 160, 160]);
    expect(await store.faceIdsOf('al', 'a.jpg')).toEqual(['n1', 'n2']);
    expect(await store.personOfFace('n2')).toEqual({ personId: 'new-1', album: 'al', file: 'a.jpg' });
  });

  it('never gives two faces of one photo the same person', async () => {
    const { store, r } = setup();
    store.recordPhoto('old', 'x.jpg', [known('k1', 'p1'), known('k2', 'p2')]);
    mock.on(IndexFacesCommand).resolves(indexed('n1', 'n2', 'n3'));
    mock.on(SearchFacesCommand, { FaceId: 'n1' }).resolves({ FaceMatches: [match('k1', 99)] });
    mock.on(SearchFacesCommand, { FaceId: 'n2' }).resolves({ FaceMatches: [match('k1', 98), match('k2', 91)] });
    mock.on(SearchFacesCommand, { FaceId: 'n3' }).resolves({ FaceMatches: [match('k1', 97)] });
    const recs = await r.recognize('al', 'a.jpg', await image());
    expect(recs.map((f) => f.personId)).toEqual(['p1', 'p2', 'new-1']);
  });

  it('on failure removes the faces it indexed and their crops, records nothing, rethrows', async () => {
    const { store, storage, r } = setup();
    mock.on(IndexFacesCommand).resolves(indexed('n1', 'n2'));
    mock.on(SearchFacesCommand, { FaceId: 'n1' }).resolves({ FaceMatches: [] });
    mock.on(SearchFacesCommand, { FaceId: 'n2' }).rejects(Object.assign(new Error('slow down'), { name: 'ThrottlingException' }));
    mock.on(DeleteFacesCommand).resolves({});
    await expect(r.recognize('al', 'a.jpg', await image())).rejects.toThrow('slow down');
    expect(mock.commandCalls(DeleteFacesCommand).map((c) => c.args[0].input)).toEqual([
      { CollectionId: 'col', FaceIds: ['n1', 'n2'] },
    ]);
    expect(storage.deleteKeys.mock.calls.flatMap((c) => c[0])).toEqual(['p/_faces/n1.jpg', 'p/_faces/n2.jpg']);
    expect(await store.status('al', 'a.jpg')).toBeUndefined();
    expect(await store.personOfFace('n1')).toBeUndefined();
  });

  it('waits and searches again while a just-indexed face is not searchable yet', async () => {
    const { store, r, sleeps } = setup();
    store.recordPhoto('old', 'x.jpg', [known('k1', 'p1')]);
    mock.on(IndexFacesCommand).resolves(indexed('n1'));
    mock
      .on(SearchFacesCommand)
      .rejectsOnce(notYetSearchable())
      .rejectsOnce(notYetSearchable())
      .resolves({ FaceMatches: [match('k1', 97)] });
    const recs = await r.recognize('al', 'a.jpg', await image());
    expect(recs.map((f) => f.personId)).toEqual(['p1']);
    expect(mock.commandCalls(SearchFacesCommand)).toHaveLength(3);
    expect(sleeps).toEqual([300, 1000]);
    expect(await store.status('al', 'a.jpg')).toBe('done');
  });

  it('gives up after the last wait: cleans up and rethrows the not-found error', async () => {
    const { store, r, sleeps } = setup();
    mock.on(IndexFacesCommand).resolves(indexed('n1'));
    mock.on(SearchFacesCommand).rejects(notYetSearchable());
    mock.on(DeleteFacesCommand).resolves({});
    await expect(r.recognize('al', 'a.jpg', await image())).rejects.toThrow('faceId was not found');
    expect(sleeps).toEqual([300, 1000, 3000]);
    expect(mock.commandCalls(SearchFacesCommand)).toHaveLength(4);
    expect(mock.commandCalls(DeleteFacesCommand)).toHaveLength(1);
    expect(await store.status('al', 'a.jpg')).toBeUndefined();
  });

  it('does not retry other InvalidParameterExceptions', async () => {
    const { r, sleeps } = setup();
    mock.on(IndexFacesCommand).resolves(indexed('n1'));
    mock.on(SearchFacesCommand).rejects(Object.assign(new Error('bad threshold'), { name: 'InvalidParameterException' }));
    mock.on(DeleteFacesCommand).resolves({});
    await expect(r.recognize('al', 'a.jpg', await image())).rejects.toThrow('bad threshold');
    expect(sleeps).toEqual([]);
    expect(mock.commandCalls(SearchFacesCommand)).toHaveLength(1);
  });

  it('rethrows the original error when a crop upload fails, even if cleanup fails too', async () => {
    const { store, storage, r } = setup();
    mock.on(IndexFacesCommand).resolves(indexed('n1', 'n2'));
    mock.on(SearchFacesCommand).resolves({ FaceMatches: [] });
    mock.on(DeleteFacesCommand).rejects(new Error('cleanup failed'));
    storage.put.mockResolvedValueOnce().mockRejectedValueOnce(new Error('s3 down'));
    await expect(r.recognize('al', 'a.jpg', await image())).rejects.toThrow('s3 down');
    expect(mock.commandCalls(DeleteFacesCommand)).toHaveLength(1);
    expect(await store.status('al', 'a.jpg')).toBeUndefined();
  });

  it('crops faces at the image edge', async () => {
    const { storage, r } = setup();
    mock.on(IndexFacesCommand).resolves({
      FaceRecords: [{ Face: { FaceId: 'e1', Confidence: 90, BoundingBox: { Left: -0.05, Top: 0.9, Width: 0.2, Height: 0.2 } } }],
    });
    mock.on(SearchFacesCommand).resolves({ FaceMatches: [] });
    const recs = await r.recognize('al', 'edge.jpg', await image());
    expect(recs.map((f) => f.personId)).toEqual(['new-1']);
    const crop = await sharp(storage.put.mock.calls[0]![1]).metadata();
    expect([crop.width, crop.height]).toEqual([160, 160]);
  });

  it('returns [] without searching when no face is found', async () => {
    const { store, storage, r } = setup();
    mock.on(IndexFacesCommand).resolves({ FaceRecords: [], UnindexedFaces: [{}] });
    expect(await r.recognize('al', 'a.jpg', await image())).toEqual([]);
    expect(mock.commandCalls(SearchFacesCommand)).toHaveLength(0);
    expect(storage.put).not.toHaveBeenCalled();
    expect(await store.status('al', 'a.jpg')).toBe('done');
  });

  it('records each photo before the next call starts, so the next photo joins its persons', async () => {
    const { store, r } = setup();
    mock.on(IndexFacesCommand).callsFake((input: { ExternalImageId: string }) =>
      input.ExternalImageId === createHash('sha1').update('al/a.jpg').digest('hex') ? indexed('a1') : indexed('b1'),
    );
    mock.on(SearchFacesCommand, { FaceId: 'a1' }).resolves({ FaceMatches: [] });
    mock.on(SearchFacesCommand, { FaceId: 'b1' }).resolves({ FaceMatches: [match('a1', 99)] });
    const img = await image();
    // A slow caller: it does not record, and resumes only after a real macrotask.
    const analyze = async (file: string) => {
      await r.recognize('al', file, img);
      await new Promise((res) => setTimeout(res, 5));
    };
    await Promise.all([analyze('a.jpg'), analyze('b.jpg')]);
    expect(await store.personOfFace('a1')).toMatchObject({ personId: 'new-1' });
    expect(await store.personOfFace('b1')).toMatchObject({ personId: 'new-1' });
  });

  it('never has two Rekognition calls in flight', async () => {
    const { r } = setup();
    let inFlight = 0;
    let max = 0;
    const slow = <T>(out: T) => async () => {
      max = Math.max(max, ++inFlight);
      await new Promise((res) => setTimeout(res, 2));
      inFlight--;
      return out;
    };
    mock.on(IndexFacesCommand).callsFake(slow(indexed('f1', 'f2')));
    mock.on(SearchFacesCommand).callsFake(slow({ FaceMatches: [] }));
    mock.on(DeleteFacesCommand).callsFake(slow({}));
    mock.on(CreateCollectionCommand).callsFake(slow({}));
    const img = await image();
    await Promise.all([
      r.ensureCollection(),
      r.recognize('al', 'a.jpg', img),
      r.recognize('al', 'b.jpg', img),
      r.deleteFaces(['x', 'y']),
      r.recognize('al', 'c.jpg', img),
    ]);
    expect(mock.calls().length).toBe(1 + 3 * 3 + 1);
    expect(max).toBe(1);
  });
});

describe('FaceRecognizer.ensureCollection', () => {
  it('creates the collection', async () => {
    mock.on(CreateCollectionCommand).resolves({});
    await setup().r.ensureCollection();
    expect(mock.commandCalls(CreateCollectionCommand)[0]!.args[0].input).toEqual({ CollectionId: 'col' });
  });
  it('accepts an existing collection', async () => {
    mock.on(CreateCollectionCommand).rejects(Object.assign(new Error('exists'), { name: 'ResourceAlreadyExistsException' }));
    await expect(setup().r.ensureCollection()).resolves.toBeUndefined();
  });
  it('rethrows other errors', async () => {
    mock.on(CreateCollectionCommand).rejects(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await expect(setup().r.ensureCollection()).rejects.toThrow('denied');
  });
});

describe('FaceRecognizer.deleteFaces', () => {
  it('deletes faces in chunks of 1000 and their crops', async () => {
    const { storage, r } = setup();
    mock.on(DeleteFacesCommand).resolves({});
    const ids = Array.from({ length: 1500 }, (_, i) => `f${i}`);
    await r.deleteFaces(ids);
    const calls = mock.commandCalls(DeleteFacesCommand).map((c) => c.args[0].input);
    expect(calls.map((c) => c.FaceIds?.length)).toEqual([1000, 500]);
    expect(calls[0]!.CollectionId).toBe('col');
    expect(calls.flatMap((c) => c.FaceIds)).toEqual(ids);
    expect(storage.deleteKeys.mock.calls.flatMap((c) => c[0])).toEqual(ids.map((id) => `p/_faces/${id}.jpg`));
  });
  it('tolerates already-missing faces and a missing collection', async () => {
    const { storage, r } = setup();
    mock.on(DeleteFacesCommand).resolves({ DeletedFaces: [], UnsuccessfulFaceDeletions: [{ FaceId: 'x', Reasons: ['FACE_NOT_FOUND'] }] });
    await r.deleteFaces(['x']);
    mock.on(DeleteFacesCommand).rejects(Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }));
    await r.deleteFaces(['y']);
    expect(storage.deleteKeys.mock.calls.flatMap((c) => c[0])).toEqual(['p/_faces/x.jpg', 'p/_faces/y.jpg']);
  });
  it('a DeleteFaces failure still deletes every crop and logs the ids left in Rekognition, then rethrows', async () => {
    const { storage, r } = setup();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    mock.on(DeleteFacesCommand).rejectsOnce(Object.assign(new Error('throttled'), { name: 'ThrottlingException' })).resolves({});
    const ids = Array.from({ length: 1001 }, (_, i) => `f${i}`);
    await expect(r.deleteFaces(ids)).rejects.toThrow('throttled');
    expect(mock.commandCalls(DeleteFacesCommand)).toHaveLength(2);
    expect(storage.deleteKeys.mock.calls.flatMap((c) => c[0])).toEqual(ids.map((id) => `p/_faces/${id}.jpg`));
    expect(err).toHaveBeenCalledTimes(1);
    const logged = err.mock.calls[0]!.map(String).join(' ');
    expect(logged).toContain('f0');
    expect(logged).toContain('f999');
    expect(logged).not.toContain('f1000');
    err.mockRestore();
  });
  it('does nothing for no ids', async () => {
    const { storage, r } = setup();
    await r.deleteFaces([]);
    expect(mock.calls()).toHaveLength(0);
    expect(storage.deleteKeys).not.toHaveBeenCalled();
  });
});
