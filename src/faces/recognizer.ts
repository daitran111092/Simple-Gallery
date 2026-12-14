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
const CROP_QUALITY = 80;
/**
 * A just-indexed face is not always searchable at once: SearchFaces then says the faceId is not in
 * the collection (about half the faces in a 2026-12 probe; all searchable after 300ms). Waits before each retry.
 */
const SEARCH_RETRY_WAITS_MS = [300, 1000, 3000];

const hasName = (err: unknown, name: string): boolean => (err as { name?: string })?.name === name;
const notSearchableYet = (err: unknown): boolean =>
  hasName(err, 'InvalidParameterException') && /faceId was not found/i.test((err as Error).message ?? '');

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
    .jpeg({ quality: CROP_QUALITY })
    .toBuffer();
}

/**
 * Rekognition face indexing and person assignment. Every call runs one at a time, end to end;
 * `recognize` records the photo in the store before releasing its slot, so the photo recognized
 * next sees its persons instead of starting duplicate ones.
 */
export class FaceRecognizer {
  private readonly rek: RekognitionClient;
  private readonly store: FaceStore;
  private readonly storage: Pick<Storage, 'put' | 'deleteKeys'>;
  private readonly cfg: Config;
  private readonly collection: string;
  private readonly newId: () => string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly limit = pLimit(1);

  constructor(deps: {
    rek: RekognitionClient;
    store: FaceStore;
    storage: Pick<Storage, 'put' | 'deleteKeys'>;
    cfg: Config;
    newId?: () => string;
    sleep?: (ms: number) => Promise<void>;
  }) {
    if (!deps.cfg.faces) throw new Error('FaceRecognizer needs cfg.faces');
    this.rek = deps.rek;
    this.store = deps.store;
    this.storage = deps.storage;
    this.cfg = deps.cfg;
    this.collection = deps.cfg.faces.collection;
    this.newId = deps.newId ?? randomUUID;
    this.sleep = deps.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms)));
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

  /**
   * image = makeFaceInput output. IndexFaces, SearchFaces per new face, assigns persons, saves crops,
   * records the photo (`store.recordPhoto`, also with zero faces) and returns the records. Callers must not record again.
   * On failure nothing is recorded and this call's faces and crops are removed (best effort).
   */
  recognize(album: string, file: string, image: Buffer): Promise<FaceRecord[]> {
    return this.serial(() => this.recognizeNow(album, file, image));
  }

  /** DeleteFaces (chunks of 1000) + delete crops; tolerant of already-missing ids. */
  deleteFaces(faceIds: string[]): Promise<void> {
    if (faceIds.length === 0) return Promise.resolve();
    return this.serial(() => this.deleteNow(faceIds));
  }

  /**
   * Every chunk and every crop is attempted even when DeleteFaces fails; the ids left in Rekognition
   * are then logged (so they can be removed by hand) and the first error is rethrown.
   */
  private async deleteNow(faceIds: string[]): Promise<void> {
    const left: string[] = [];
    let firstError: unknown;
    try {
      for (let i = 0; i < faceIds.length; i += DELETE_CHUNK) {
        const chunk = faceIds.slice(i, i + DELETE_CHUNK);
        try {
          // Unknown ids come back as UnsuccessfulFaceDeletions, not as an error.
          await this.rek.send(new DeleteFacesCommand({ CollectionId: this.collection, FaceIds: chunk }));
        } catch (err) {
          // No collection means no faces left to delete.
          if (!hasName(err, 'ResourceNotFoundException')) {
            left.push(...chunk);
            firstError ??= err;
          }
        }
        await this.storage.deleteKeys(chunk.map((id) => faceCropKey(this.cfg, id)));
      }
    } finally {
      // Also when a crop delete threw: the ids already known to be left in Rekognition are not lost.
      if (left.length > 0) {
        console.error(
          `faces: could not delete ${left.length} face(s) from Rekognition collection ${this.collection}: ${left.join(' ')}`,
          firstError,
        );
      }
    }
    if (left.length > 0) throw firstError;
  }

  /** Runs `fn` alone: one Rekognition operation at a time across all methods. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    return this.limit(fn);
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

    const ownIds = faces.map((f) => f.faceId);
    try {
      // Two faces in one photo are two people: neither this photo's faces nor a person already
      // given to one of them decide another face's person.
      const records: FaceRecord[] = [];
      const taken = new Set<string>();
      for (const f of faces) {
        const personId = (await this.matchPerson(f.faceId, album, file, new Set(ownIds), taken)) ?? this.newId();
        taken.add(personId);
        records.push({ ...f, personId });
      }
      if (records.length > 0) {
        const { width = 0, height = 0 } = await sharp(image).metadata();
        for (const f of records) {
          await this.storage.put(faceCropKey(this.cfg, f.faceId), await cropFace(image, width, height, f.box), 'image/jpeg');
        }
      }
      this.store.recordPhoto(album, file, records);
      return records;
    } catch (err) {
      // Faces nobody recorded would only be noise in later searches; crops are deleted with them.
      if (ownIds.length > 0) await this.deleteNow(ownIds).catch(() => {});
      throw err;
    }
  }

  /** Person of the most similar known face from another photo, if any, skipping persons in `taken`. */
  private async matchPerson(
    faceId: string,
    album: string,
    file: string,
    ownIds: Set<string>,
    taken: Set<string>,
  ): Promise<string | undefined> {
    const res = await this.searchFaces(faceId);
    const matches = (res.FaceMatches ?? []).slice().sort((a, b) => (b.Similarity ?? 0) - (a.Similarity ?? 0));
    for (const m of matches) {
      const id = m.Face?.FaceId;
      if (!id || ownIds.has(id)) continue;
      const known = await this.store.personOfFace(id);
      if (!known || (known.album === album && known.file === file) || taken.has(known.personId)) continue;
      return known.personId;
    }
    return undefined;
  }

  /** SearchFaces, retried after each of SEARCH_RETRY_WAITS_MS while the face is not searchable yet. */
  private async searchFaces(faceId: string) {
    const command = new SearchFacesCommand({
      CollectionId: this.collection,
      FaceId: faceId,
      FaceMatchThreshold: MATCH_THRESHOLD,
      MaxFaces: MAX_MATCHES,
    });
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.rek.send(command);
      } catch (err) {
        const wait = SEARCH_RETRY_WAITS_MS[attempt];
        if (wait === undefined || !notSearchableYet(err)) throw err;
        await this.sleep(wait);
      }
    }
  }
}
