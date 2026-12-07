import { RekognitionClient } from '@aws-sdk/client-rekognition';
import type { Config } from '../config.js';
import type { Storage } from '../storage.js';
import type { DocStorage } from '../ai/json-doc.js';
import { FaceStore } from './face-store.js';
import { FaceRecognizer } from './recognizer.js';

export type Faces = { recognizer: FaceRecognizer; store: FaceStore };

/**
 * Face store + Rekognition recognizer when `cfg.faces` is set and the collection can be ensured;
 * otherwise undefined (logged, never thrown): the caller runs without faces.
 */
export async function createFaces(
  storage: DocStorage & Pick<Storage, 'put' | 'deleteKeys'>,
  cfg: Config,
  log: (line: string) => void = (line) => console.log(line),
): Promise<Faces | undefined> {
  if (!cfg.faces) {
    log('faces off');
    return undefined;
  }
  const store = new FaceStore(storage, cfg);
  const rek = new RekognitionClient({ region: cfg.awsRegion, maxAttempts: 10, retryMode: 'adaptive' });
  const recognizer = new FaceRecognizer({ rek, store, storage, cfg });
  try {
    await recognizer.ensureCollection();
  } catch (err) {
    log(`faces off: Rekognition collection ${cfg.faces.collection} unavailable: ${(err as Error).message}`);
    return undefined;
  }
  log(`faces on (collection ${cfg.faces.collection})`);
  return { recognizer, store };
}

/** Flushes the AI index and the face store (if any), both even if one fails; throws the first error. */
export async function flushAll(
  index: { flush(): Promise<void> },
  faces: { store: { flush(): Promise<void> } } | undefined,
): Promise<void> {
  const [i, s] = await Promise.allSettled([index.flush(), faces?.store.flush()]);
  if (i.status === 'rejected') throw i.reason;
  if (s.status === 'rejected') throw s.reason;
}

/**
 * Drops the face records of one photo (or a whole album when `file` is omitted), flushes the store, then
 * deletes the Rekognition faces. Ids are read first, and deleted only after the store no longer lists them.
 * A photo the store has never recorded is left alone (no write).
 */
export async function clearFacesOf(
  faces: {
    store: Pick<FaceStore, 'faceIdsOf' | 'status' | 'removePhoto' | 'removeAlbum' | 'flush'>;
    recognizer: Pick<FaceRecognizer, 'deleteFaces'>;
  },
  album: string,
  file?: string,
): Promise<void> {
  const ids = file === undefined ? await faces.store.faceIdsOf(album) : await faces.store.faceIdsOf(album, file);
  // A never-recorded photo (every new import or upload) has nothing to clear: no tombstone, no PUT.
  if (file !== undefined && ids.length === 0 && (await faces.store.status(album, file)) === undefined) return;
  if (file === undefined) faces.store.removeAlbum(album);
  else faces.store.removePhoto(album, file);
  await faces.store.flush();
  await faces.recognizer.deleteFaces(ids);
}
