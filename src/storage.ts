import {
  S3Client,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  CopyObjectCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config.js';
import { albumPrefix, compareAlbums, isAlbumSegment, isImageFile, isSafeName } from './keys.js';
import { memo, memoBy } from './cache.js';

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}

function isNotModified(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NotModified' || e?.$metadata?.httpStatusCode === 304;
}

/** A conditional write lost: the If-Match/If-None-Match precondition failed or raced another write. */
function isPreconditionConflict(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = e?.$metadata?.httpStatusCode;
  return (
    status === 412 || status === 409 || e?.name === 'PreconditionFailed' || e?.name === 'ConditionalRequestConflict'
  );
}

function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${rfc5987(name)}`;
}

export type ObjectInfo = { key: string; size: number; storageClass: string };

export class Storage {
  readonly listAlbums: (() => Promise<string[]>) & { invalidate(): void };
  readonly listImages: ((album: string) => Promise<string[]>) & { invalidate(k?: string): void };

  constructor(
    private readonly s3: S3Client,
    private readonly cfg: Config,
    ttlMs = 60_000,
  ) {
    this.listAlbums = memo(ttlMs, () => this.fetchAlbums());
    this.listImages = memoBy(ttlMs, (album) => this.fetchImages(album));
  }

  invalidateAlbums(): void {
    this.listAlbums.invalidate();
  }

  invalidateImages(album: string): void {
    this.listImages.invalidate(album);
  }

  listImagesFresh(album: string): Promise<string[]> {
    return this.fetchImages(album);
  }

  private async listAll(
    prefix: string,
    delimited = true,
  ): Promise<{ keys: string[]; prefixes: string[] }> {
    const keys: string[] = [];
    const prefixes: string[] = [];
    let token: string | undefined;
    do {
      const res: ListObjectsV2CommandOutput = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.cfg.bucket,
          Prefix: prefix,
          Delimiter: delimited ? '/' : undefined,
          ContinuationToken: token,
        }),
      );
      for (const o of res.Contents ?? []) if (o.Key) keys.push(o.Key);
      for (const p of res.CommonPrefixes ?? []) if (p.Prefix) prefixes.push(p.Prefix);
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return { keys, prefixes };
  }

  /** Every album at any depth: one delimited listing per folder, level by level; reserved folders are never walked. */
  private async fetchAlbums(): Promise<string[]> {
    const root = this.cfg.rootPrefix;
    const albums: string[] = [];
    let level = [''];
    while (level.length > 0) {
      const found = await Promise.all(
        level.map(async (parent) => {
          const prefix = parent ? `${root}${parent}/` : root;
          const { prefixes } = await this.listAll(prefix);
          return prefixes
            .filter((p) => p.startsWith(prefix) && p.endsWith('/'))
            .map((p) => p.slice(prefix.length, -1))
            .filter(isAlbumSegment)
            .map((name) => (parent ? `${parent}/${name}` : name));
        }),
      );
      level = found.flat();
      albums.push(...level);
    }
    return albums.sort(compareAlbums);
  }

  private async fetchImages(album: string): Promise<string[]> {
    const prefix = albumPrefix(this.cfg, album);
    const { keys } = await this.listAll(prefix);
    return keys
      .map((k) => k.slice(prefix.length))
      .filter((n) => isSafeName(n) && isImageFile(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }

  getBuffer = async (key: string): Promise<Buffer | null> => {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      if (!res.Body) return null;
      return Buffer.from(await res.Body.transformToByteArray());
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  };

  readText = async (key: string): Promise<string | null> => {
    const buf = await this.getBuffer(key);
    return buf ? buf.toString('utf8') : null;
  };

  put = async (key: string, body: Buffer, contentType: string): Promise<void> => {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: body, ContentType: contentType }),
    );
  };

  presignGet = (key: string, expiresIn = 600, downloadName?: string): Promise<string> =>
    getSignedUrl(
      this.s3,
      new GetObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        ResponseContentDisposition: downloadName ? contentDisposition(downloadName) : undefined,
      }),
      { expiresIn },
    );

  listObjects = async (prefix: string): Promise<ObjectInfo[]> => {
    const out: ObjectInfo[] = [];
    let token: string | undefined;
    do {
      const res: ListObjectsV2CommandOutput = await this.s3.send(
        new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: prefix, ContinuationToken: token }),
      );
      for (const o of res.Contents ?? []) {
        if (o.Key) out.push({ key: o.Key, size: o.Size ?? 0, storageClass: o.StorageClass ?? 'STANDARD' });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
    return out;
  };

  exists = async (key: string): Promise<boolean> => {
    try {
      await this.s3.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  };

  // S3 rejects an in-place copy that changes nothing, so callers must skip objects already in GLACIER_IR; objects > 5 GB cannot be copied this way.
  archiveInPlace = async (key: string): Promise<void> => {
    const source = `${this.cfg.bucket}/${key}`.split('/').map(encodeURIComponent).join('/');
    await this.s3.send(
      new CopyObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        CopySource: source,
        StorageClass: 'GLACIER_IR',
        MetadataDirective: 'COPY',
      }),
    );
  };

  uploadFile = async (
    key: string,
    body: Buffer,
    contentType: string,
    storageClass?: 'GLACIER_IR',
    opts: { ifNoneMatch?: '*' } = {},
  ): Promise<'ok' | 'conflict'> => {
    try {
      // lib-storage passes params to both PutObject and CompleteMultipartUpload, so the condition covers both paths.
      await new Upload({
        client: this.s3,
        queueSize: 4,
        partSize: 8 * 1024 * 1024,
        params: {
          Bucket: this.cfg.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          StorageClass: storageClass,
          IfNoneMatch: opts.ifNoneMatch,
        },
      }).done();
      return 'ok';
    } catch (err) {
      if (opts.ifNoneMatch && isPreconditionConflict(err)) return 'conflict';
      throw err;
    }
  };

  readTextWithEtag = async (key: string): Promise<{ text: string; etag: string } | null> => {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      if (!res.Body) return null;
      return { text: await res.Body.transformToString('utf8'), etag: res.ETag ?? '' };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  };

  /** Conditional GET: `'unchanged'` when the object still has `etag` (304), null when missing. */
  readTextIfChanged = async (
    key: string,
    etag: string,
  ): Promise<{ text: string; etag: string } | 'unchanged' | null> => {
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key, IfNoneMatch: etag }));
      if (!res.Body) return null;
      return { text: await res.Body.transformToString('utf8'), etag: res.ETag ?? '' };
    } catch (err) {
      if (isNotModified(err)) return 'unchanged';
      if (isNotFound(err)) return null;
      throw err;
    }
  };

  putConditional = async (
    key: string,
    body: string,
    contentType: string,
    cond: { ifMatch: string } | { ifNoneMatch: '*' },
  ): Promise<'ok' | 'conflict'> =>
    (await this.putConditionalEtag(key, body, contentType, cond)) === 'conflict' ? 'conflict' : 'ok';

  /** Like putConditional, but returns the new object's ETag ('' if S3 omitted it). */
  putConditionalEtag = async (
    key: string,
    body: string,
    contentType: string,
    cond: { ifMatch: string } | { ifNoneMatch: '*' },
  ): Promise<{ etag: string } | 'conflict'> => {
    try {
      const res = await this.s3.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ...('ifMatch' in cond ? { IfMatch: cond.ifMatch } : { IfNoneMatch: cond.ifNoneMatch }),
        }),
      );
      return { etag: res?.ETag ?? '' };
    } catch (err) {
      if (isPreconditionConflict(err)) return 'conflict';
      throw err;
    }
  };

  createAlbumMarker = async (album: string): Promise<void> => {
    await this.s3.send(
      new PutObjectCommand({ Bucket: this.cfg.bucket, Key: albumPrefix(this.cfg, album), Body: '' }),
    );
  };

  deleteKeys = async (keys: string[]): Promise<void> => {
    for (let i = 0; i < keys.length; i += 1000) {
      const res = await this.s3.send(
        new DeleteObjectsCommand({
          Bucket: this.cfg.bucket,
          Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
        }),
      );
      if (res.Errors?.length) {
        throw new Error(`Failed to delete ${res.Errors.length} object(s): ${res.Errors[0]?.Key ?? ''}`);
      }
    }
  };

  deletePrefix = async (prefix: string): Promise<number> => {
    if (!prefix || !prefix.endsWith('/')) throw new Error(`Refusing to delete prefix: ${JSON.stringify(prefix)}`);
    const { keys } = await this.listAll(prefix, false);
    await this.deleteKeys(keys);
    return keys.length;
  };

  presignUpload = async (
    key: string,
    contentType: string,
  ): Promise<{ url: string; fields: Record<string, string> }> => {
    const { url, fields } = await createPresignedPost(this.s3, {
      Bucket: this.cfg.bucket,
      Key: key,
      Conditions: [
        ['content-length-range', 1, 31457280],
        ['eq', '$Content-Type', contentType],
      ],
      Fields: { 'Content-Type': contentType },
      Expires: 600,
    });
    return { url, fields };
  };
}
