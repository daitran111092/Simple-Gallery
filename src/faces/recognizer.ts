import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import pLimit from 'p-limit';
import {
  type RekognitionClient,
  CreateCollectionCommand,
  DeleteFacesCommand,
  IndexFacesCommand,
  SearchFacesCommand,
} from '@aws-sdk/client-rekognition';
import type { Config } from '../config.js';
import type { Storage } from '../storage.js';
import { faceCropKey } from '../keys.js';
import type { Box, FaceRecord, FaceStore } from './face-store.js';

const MAX_FACES = 20;
const MATCH_THRESHOLD = 90;
const MAX_MATCHES = 10;
const DELETE_CHUNK = 1000;
const CROP_SIZE = 160;
const CROP_PAD = 0.25;

const hasName = (err: unknown, name: string): boolean => (err as { name?: string })?.name === name;

/** Square-ish face crop with padding, clamped to the image; `box` is in fractions of the image size. */
async function cropFace(image: Buffer, width: number, height: number, box: Box): Promise<Buffer> {
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const left = clamp(Math.floor((box.l - box.w * CROP_PAD) * width), 0, width - 1);
  const top = clamp(Math.floor((box.t - box.h * CROP_PAD) * height), 0, height - 1);
  const right = clamp(Math.ceil((box.l + box.w * (1 + CROP_PAD)) * width), left + 1, width);
  const bottom = clamp(Math.ceil((box.t + box.h * (1 + CROP_PAD)) * height), top + 1, height);
  return sharp(image)
    .extract({ left, top, width: right - left, height: bottom - top })
    .resize(CROP_SIZE, CROP_SIZE, { fit: 'cover' })
    .jpeg({ quality: 80 })
    .toBuffer();
}

/**
 * Rekognition face indexing and person assignment. Every call runs one at a time, end to end
 * (a whole `recognize` included), so a photo recognized next sees the persons the caller recorded
 * from the previous one instead of starting duplicate persons.
 */
export class FaceRecognizer {
  private readonly rek: RekognitionClient;
  private readonly store: FaceStore;
  private readonly storage: Pick<Storage, 'put' | 'deleteKeys'>;
  private readonly cfg: Config;
  private readonly collection: string;
  private readonly newId: () => string;
  private readonly limit = pLimit(1);

  constructor(deps: {
    rek: RekognitionClient;
    store: FaceStore;
    storage: Pick<Storage, 'put' | 'deleteKeys'>;
    cfg: Config;
    newId?: () => string;
  }) {
    if (!deps.cfg.faces) throw new Error('FaceRecognizer needs cfg.faces');
    this.rek = deps.rek;
    this.store = deps.store;
    this.storage = deps.storage;
    this.cfg = deps.cfg;
    this.collection = deps.cfg.faces.collection;
    this.newId = deps.newId ?? randomUUID;
  }

  /** Creates the collection when missing (ResourceAlreadyExistsException = ok). */
  ensureCollection(): Promise<void> {
    return this.serial(async () => {
      try {
        await this.rek.send(new CreateCollectionCommand({ CollectionId: this.collection }));
      } catch (err) {
        if (!hasName(err, 'ResourceAlreadyExistsException')) throw err;
      }
    });
  }

  /** image = makeFaceInput output. IndexFaces, SearchFaces per new face, assigns persons, saves crops; returns records (caller records them). */
  recognize(album: string, file: string, image: Buffer): Promise<FaceRecord[]> {
    return this.serial(() => this.recognizeNow(album, file, image));
  }

  /** DeleteFaces (chunks of 1000) + delete crops; tolerant of already-missing ids. */
  deleteFaces(faceIds: string[]): Promise<void> {
    if (faceIds.length === 0) return Promise.resolve();
    return this.serial(async () => {
      for (let i = 0; i < faceIds.length; i += DELETE_CHUNK) {
        const chunk = faceIds.slice(i, i + DELETE_CHUNK);
        try {
          // Unknown ids come back as UnsuccessfulFaceDeletions, not as an error.
          await this.rek.send(new DeleteFacesCommand({ CollectionId: this.collection, FaceIds: chunk }));
        } catch (err) {
          // No collection means no faces left to delete.
          if (!hasName(err, 'ResourceNotFoundException')) throw err;
        }
        await this.storage.deleteKeys(chunk.map((id) => faceCropKey(this.cfg, id)));
      }
    });
  }

  /**
   * Runs `fn` alone. The slot is held until the macrotask after `fn` settles, so the caller's
   * continuation (e.g. `store.recordPhoto` right after `await recognize(...)`) runs before the next call starts.
   */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      void this.limit(async () => {
        try {
          resolve(await fn());
        } catch (err) {
          reject(err);
        }
        await new Promise((r) => setImmediate(r));
      });
    });
  }

  private async recognizeNow(album: string, file: string, image: Buffer): Promise<FaceRecord[]> {
    const res = await this.rek.send(
      new IndexFacesCommand({
        CollectionId: this.collection,
        Image: { Bytes: image },
        ExternalImageId: createHash('sha1').update(`${album}/${file}`).digest('hex'),
        MaxFaces: MAX_FACES,
        QualityFilter: 'AUTO',
      }),
    );
    const faces = (res.FaceRecords ?? []).flatMap((r) => {
      const f = r.Face;
      const b = f?.BoundingBox;
      if (!f?.FaceId || !b) return [];
      const box: Box = { l: b.Left ?? 0, t: b.Top ?? 0, w: b.Width ?? 0, h: b.Height ?? 0 };
      return [{ faceId: f.FaceId, box, confidence: f.Confidence ?? 0 }];
    });
    if (faces.length === 0) return [];

    // Faces of this photo never decide each other's person: two faces in one photo are two people.
    const ownIds = new Set(faces.map((f) => f.faceId));
    const records: FaceRecord[] = [];
    for (const f of faces) {
      records.push({ ...f, personId: (await this.matchPerson(f.faceId, album, file, ownIds)) ?? this.newId() });
    }

    const { width = 0, height = 0 } = await sharp(image).metadata();
    for (const f of records) {
      await this.storage.put(faceCropKey(this.cfg, f.faceId), await cropFace(image, width, height, f.box), 'image/jpeg');
    }
    return records;
  }

  /** Person of the most similar known face from another photo, if any. */
  private async matchPerson(faceId: string, album: string, file: string, ownIds: Set<string>): Promise<string | undefined> {
    const res = await this.rek.send(
      new SearchFacesCommand({
        CollectionId: this.collection,
        FaceId: faceId,
        FaceMatchThreshold: MATCH_THRESHOLD,
        MaxFaces: MAX_MATCHES,
      }),
    );
    const matches = (res.FaceMatches ?? []).slice().sort((a, b) => (b.Similarity ?? 0) - (a.Similarity ?? 0));
    for (const m of matches) {
      const id = m.Face?.FaceId;
      if (!id || ownIds.has(id)) continue;
      const known = await this.store.personOfFace(id);
      if (known && !(known.album === album && known.file === file)) return known.personId;
    }
    return undefined;
  }
}
