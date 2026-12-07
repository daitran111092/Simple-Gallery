import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { RekognitionClient, CreateCollectionCommand } from '@aws-sdk/client-rekognition';
import { createFaces, flushAll, clearFacesOf } from '../src/faces/setup.js';
import { FaceRecognizer } from '../src/faces/recognizer.js';
import { FaceStore } from '../src/faces/face-store.js';
import type { Config } from '../src/config.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const cfg: Config = {
  awsRegion: 'ap-southeast-1', bucket: 'b', rootPrefix: 'p/', accessFileKey: '_config/access.yaml',
  cfTeamDomain: 't', cfAccessAud: 'a', adminEmails: [], port: 3000,
  faces: { collection: 'col' },
};

// Mocks every RekognitionClient instance, including the one createFaces builds.
const mock = mockClient(RekognitionClient);

const storage = () => ({
  ...fakeDocStorage('p/_ai/faces.json').storage,
  put: vi.fn(async (_k: string, _b: Buffer, _ct: string) => {}),
  deleteKeys: vi.fn(async (_k: string[]) => {}),
});

beforeEach(() => mock.reset());

describe('createFaces', () => {
  it('builds store + recognizer, ensures the collection, logs faces on', async () => {
    mock.on(CreateCollectionCommand).resolves({});
    const log = vi.fn();
    const faces = await createFaces(storage(), cfg, log);
    expect(faces?.store).toBeInstanceOf(FaceStore);
    expect(faces?.recognizer).toBeInstanceOf(FaceRecognizer);
    expect(mock.commandCalls(CreateCollectionCommand).map((c) => c.args[0].input)).toEqual([{ CollectionId: 'col' }]);
    expect(log).toHaveBeenCalledWith('faces on (collection col)');
    const client = mock.commandCalls(CreateCollectionCommand)[0]!.thisValue as RekognitionClient;
    expect(await client.config.region()).toBe('ap-southeast-1');
    expect(await client.config.maxAttempts()).toBe(10);
    expect(client.config.retryMode).toBe('adaptive');
  });

  it('collection already exists → still on', async () => {
    mock.on(CreateCollectionCommand).rejects(Object.assign(new Error('exists'), { name: 'ResourceAlreadyExistsException' }));
    expect(await createFaces(storage(), cfg, vi.fn())).toBeDefined();
  });

  it('ensureCollection failure → undefined, logged, not thrown', async () => {
    mock.on(CreateCollectionCommand).rejects(Object.assign(new Error('no access'), { name: 'AccessDeniedException' }));
    const log = vi.fn();
    expect(await createFaces(storage(), cfg, log)).toBeUndefined();
    expect(log).toHaveBeenCalledWith('faces off: Rekognition collection col unavailable: no access');
  });

  it('faces not configured → undefined without calling Rekognition, logs faces off', async () => {
    const log = vi.fn();
    expect(await createFaces(storage(), { ...cfg, faces: undefined }, log)).toBeUndefined();
    expect(mock.calls()).toHaveLength(0);
    expect(log).toHaveBeenCalledWith('faces off');
  });
});

describe('flushAll', () => {
  const store = (flush: () => Promise<void>) => ({ store: { flush: vi.fn(flush) } });

  it('flushes both, even when the index flush fails; throws the first error', async () => {
    const index = { flush: vi.fn(async () => Promise.reject(new Error('index down'))) };
    const faces = store(async () => Promise.reject(new Error('faces down')));
    await expect(flushAll(index, faces)).rejects.toThrow('index down');
    expect(faces.store.flush).toHaveBeenCalledTimes(1);
  });

  it('a face store failure alone is thrown; no faces → only the index', async () => {
    const index = { flush: vi.fn(async () => {}) };
    await expect(flushAll(index, store(async () => Promise.reject(new Error('faces down'))))).rejects.toThrow('faces down');
    await expect(flushAll(index, undefined)).resolves.toBeUndefined();
    expect(index.flush).toHaveBeenCalledTimes(2);
  });
});

describe('clearFacesOf', () => {
  const box = { l: 0.1, t: 0.1, w: 0.2, h: 0.2 };
  async function setup() {
    const docs = fakeDocStorage('p/_ai/faces.json');
    const store = new FaceStore(docs.storage, cfg);
    store.recordPhoto('A', 'known.jpg', [{ faceId: 'f1', personId: 'p1', confidence: 99, box }]);
    store.markFailed('A', 'bad.jpg', 'boom');
    await store.flush();
    docs.storage.putConditionalEtag.mockClear();
    const recognizer = { deleteFaces: vi.fn(async (_ids: string[]) => {}) };
    vi.spyOn(store, 'removePhoto');
    return { docs, store, recognizer };
  }

  it('a never-recorded photo is a no-op: no remove, no PUT', async () => {
    const { docs, store, recognizer } = await setup();
    await clearFacesOf({ store, recognizer }, 'A', 'new.jpg');
    expect(store.removePhoto).not.toHaveBeenCalled();
    expect(docs.storage.putConditionalEtag).not.toHaveBeenCalled();
    expect(recognizer.deleteFaces).not.toHaveBeenCalled();
  });

  it('a recorded photo is removed, flushed, then its faces deleted', async () => {
    const { docs, store, recognizer } = await setup();
    await clearFacesOf({ store, recognizer }, 'A', 'known.jpg');
    expect(store.removePhoto).toHaveBeenCalledWith('A', 'known.jpg');
    expect(docs.storage.putConditionalEtag).toHaveBeenCalledTimes(1);
    expect(recognizer.deleteFaces).toHaveBeenCalledWith(['f1']);
    expect(await store.status('A', 'known.jpg')).toBeUndefined();
  });

  it('a photo with only a failure recorded is still cleared', async () => {
    const { docs, store, recognizer } = await setup();
    await clearFacesOf({ store, recognizer }, 'A', 'bad.jpg');
    expect(store.removePhoto).toHaveBeenCalledWith('A', 'bad.jpg');
    expect(docs.storage.putConditionalEtag).toHaveBeenCalledTimes(1);
    expect(await store.status('A', 'bad.jpg')).toBeUndefined();
  });
});
