import {
  S3Client,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Config } from './config.js';
import { albumPrefix, isAlbumName, isImageFile, isSafeName } from './keys.js';
import { memo, memoBy } from './cache.js';

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}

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

  private async fetchAlbums(): Promise<string[]> {
    const root = this.cfg.rootPrefix;
    const { prefixes } = await this.listAll(root);
    return prefixes
      .map((p) => p.slice(root.length).replace(/\/$/, ''))
      .filter(isAlbumName)
      .sort((a, b) => a.localeCompare(b));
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

  presignGet = (key: string, expiresIn = 600): Promise<string> =>
    getSignedUrl(this.s3, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }), { expiresIn });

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

  putConditional = async (
    key: string,
    body: string,
    contentType: string,
    cond: { ifMatch: string } | { ifNoneMatch: '*' },
  ): Promise<'ok' | 'conflict'> => {
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ...('ifMatch' in cond ? { IfMatch: cond.ifMatch } : { IfNoneMatch: cond.ifNoneMatch }),
        }),
      );
      return 'ok';
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      const status = e?.$metadata?.httpStatusCode;
      if (
        status === 412 ||
        status === 409 ||
        e?.name === 'PreconditionFailed' ||
        e?.name === 'ConditionalRequestConflict'
      ) {
        return 'conflict';
      }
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
