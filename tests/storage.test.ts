import { describe, it, expect, beforeEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  NoSuchKey,
} from '@aws-sdk/client-s3';
import { Storage } from '../src/storage.js';
import type { Config } from '../src/config.js';

const cfg: Config = {
  awsRegion: 'us-east-1',
  bucket: 'my-bucket',
  rootPrefix: '',
  accessFileKey: '_config/access.yaml',
  cfTeamDomain: '',
  cfAccessAud: '',
  adminEmails: [],
  port: 3000,
};

const s3 = new S3Client({
  region: 'us-east-1',
  credentials: { accessKeyId: 'AKIATEST', secretAccessKey: 'secret' },
});
const mock = mockClient(s3);

beforeEach(() => mock.reset());

const st = () => new Storage(s3, cfg);

describe('Storage', () => {
  it('listAlbums paginates, filters and sorts', async () => {
    mock.on(ListObjectsV2Command).resolves({});
    mock
      .on(ListObjectsV2Command, { Prefix: '' })
      .resolvesOnce({
        CommonPrefixes: [{ Prefix: 'wedding/' }, { Prefix: '_thumbs/' }, { Prefix: '_config/' }],
        IsTruncated: true,
        NextContinuationToken: 't1',
      })
      .resolvesOnce({
        CommonPrefixes: [{ Prefix: '.x/' }, { Prefix: 'dalat/' }],
        IsTruncated: false,
      });
    const st = new Storage(s3, cfg);
    expect(await st.listAlbums()).toEqual(['dalat', 'wedding']);
    const calls = mock.commandCalls(ListObjectsV2Command);
    expect(calls[0].args[0].input).toMatchObject({ Bucket: 'my-bucket', Prefix: '', Delimiter: '/' });
    expect(calls[1].args[0].input.ContinuationToken).toBe('t1');
    // Each album is then listed for sub-albums; reserved folders are never walked.
    expect(calls.map((c) => c.args[0].input.Prefix).slice(2).sort()).toEqual(['dalat/', 'wedding/']);
  });

  it('listAlbums walks sub-albums to any depth, parents before children', async () => {
    mock.on(ListObjectsV2Command).resolves({});
    mock.on(ListObjectsV2Command, { Prefix: 'p/' }).resolves({ CommonPrefixes: [{ Prefix: 'p/B/' }, { Prefix: 'p/A/' }, { Prefix: 'p/_thumbs/' }] });
    mock.on(ListObjectsV2Command, { Prefix: 'p/A/' }).resolves({ CommonPrefixes: [{ Prefix: 'p/A/2024/' }, { Prefix: 'p/A/_x/' }, { Prefix: 'p/A/' }] });
    mock.on(ListObjectsV2Command, { Prefix: 'p/A/2024/' }).resolves({ CommonPrefixes: [{ Prefix: 'p/A/2024/Đà Lạt/' }] });
    const st = new Storage(s3, { ...cfg, rootPrefix: 'p/' });
    expect(await st.listAlbums()).toEqual(['A', 'A/2024', 'A/2024/Đà Lạt', 'B']);
  });

  it('listImages paginates, keeps only images, natural sort', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({ Key: `al/p${i}.jpg` }));
    const page2 = [
      ...Array.from({ length: 497 }, (_, i) => ({ Key: `al/q${i}.png` })),
      { Key: 'al/v.mp4' },
      { Key: 'al/IMG_10.jpg' },
      { Key: 'al/IMG_9.jpg' },
    ];
    mock
      .on(ListObjectsV2Command)
      .resolvesOnce({
        Contents: page1,
        CommonPrefixes: [{ Prefix: 'al/sub/' }],
        IsTruncated: true,
        NextContinuationToken: 't',
      })
      .resolvesOnce({ Contents: page2, IsTruncated: false });
    const st = new Storage(s3, cfg);
    const out = await st.listImages('al');
    expect(out.length).toBe(1000 + 497 + 2);
    expect(out).not.toContain('v.mp4');
    expect(out).not.toContain('sub/');
    expect(out.indexOf('IMG_9.jpg')).toBeLessThan(out.indexOf('IMG_10.jpg'));
    expect(mock.commandCalls(ListObjectsV2Command)[0].args[0].input).toMatchObject({
      Prefix: 'al/',
      Delimiter: '/',
    });
  });

  it('listImages drops unsafe names', async () => {
    mock.on(ListObjectsV2Command).resolves({
      Contents: [{ Key: 'al/ok.jpg' }, { Key: 'al/back\\slash.jpg' }, { Key: 'al/ctl\u0001.jpg' }],
    });
    const st = new Storage(s3, cfg);
    expect(await st.listImages('al')).toEqual(['ok.jpg']);
  });

  it('listImages is cached within TTL', async () => {
    mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'al/a.jpg' }] });
    const st = new Storage(s3, cfg);
    await st.listImages('al');
    await st.listImages('al');
    expect(mock.commandCalls(ListObjectsV2Command)).toHaveLength(1);
  });

  it('getBuffer returns bytes, null on NoSuchKey, propagates other errors', async () => {
    mock
      .on(GetObjectCommand, { Key: 'ok' })
      .resolves({ Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } as never });
    mock.on(GetObjectCommand, { Key: 'missing' }).rejects(new NoSuchKey({ message: 'x', $metadata: {} }));
    mock.on(GetObjectCommand, { Key: 'nf' }).rejects(Object.assign(new Error('nf'), { $metadata: { httpStatusCode: 404 } }));
    mock.on(GetObjectCommand, { Key: 'boom' }).rejects(Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 500 } }));
    const st = new Storage(s3, cfg);
    expect(await st.getBuffer('ok')).toEqual(Buffer.from([1, 2, 3]));
    expect(await st.getBuffer('missing')).toBeNull();
    expect(await st.getBuffer('nf')).toBeNull();
    await expect(st.getBuffer('boom')).rejects.toThrow('boom');
  });

  it('readText works detached and returns null when missing', async () => {
    mock
      .on(GetObjectCommand, { Key: 'a.txt' })
      .resolves({ Body: { transformToByteArray: async () => new TextEncoder().encode('héllo') } as never });
    mock.on(GetObjectCommand, { Key: 'nope' }).rejects(new NoSuchKey({ message: 'x', $metadata: {} }));
    const { readText } = new Storage(s3, cfg);
    expect(await readText('a.txt')).toBe('héllo');
    expect(await readText('nope')).toBeNull();
  });

  it('put sends PutObject', async () => {
    mock.on(PutObjectCommand).resolves({});
    await new Storage(s3, cfg).put('k', Buffer.from('x'), 'image/webp');
    expect(mock.commandCalls(PutObjectCommand)[0].args[0].input).toMatchObject({
      Bucket: 'my-bucket',
      Key: 'k',
      ContentType: 'image/webp',
    });
  });

  it('presignGet returns signed URL with 600s expiry', async () => {
    const url = await new Storage(s3, cfg).presignGet('al/a b.jpg');
    expect(url).toContain('my-bucket');
    expect(url).toContain('al/a%20b.jpg');
    expect(url).toContain('X-Amz-Expires=600');
  });
});

describe('Storage admin methods', () => {
  const st = () => new Storage(s3, cfg);

  it('invalidateImages forces a re-list; listImagesFresh always lists', async () => {
    mock.on(ListObjectsV2Command).resolves({ Contents: [{ Key: 'al/a.jpg' }] });
    const storage = st();
    await storage.listImages('al');
    await storage.listImages('al');
    expect(mock.commandCalls(ListObjectsV2Command)).toHaveLength(1);
    storage.invalidateImages('al');
    await storage.listImages('al');
    expect(mock.commandCalls(ListObjectsV2Command)).toHaveLength(2);
    expect(await storage.listImagesFresh('al')).toEqual(['a.jpg']);
    expect(mock.commandCalls(ListObjectsV2Command)).toHaveLength(3);
  });

  it('invalidateAlbums forces a re-list', async () => {
    mock.on(ListObjectsV2Command).resolves({});
    mock.on(ListObjectsV2Command, { Prefix: '' }).resolves({ CommonPrefixes: [{ Prefix: 'al/' }] });
    const storage = st();
    await storage.listAlbums();
    storage.invalidateAlbums();
    await storage.listAlbums();
    expect(mock.commandCalls(ListObjectsV2Command)).toHaveLength(4);
  });

  it('readTextWithEtag returns text and etag, null on NoSuchKey', async () => {
    mock.on(GetObjectCommand).resolvesOnce({
      Body: { transformToString: async () => 'hi', transformToByteArray: async () => new Uint8Array() } as never,
      ETag: '"abc"',
    });
    expect(await st().readTextWithEtag('k')).toEqual({ text: 'hi', etag: '"abc"' });
    mock.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'x', $metadata: {} }));
    expect(await st().readTextWithEtag('k')).toBeNull();
  });

  it('readTextIfChanged sends IfNoneMatch; 304 → unchanged, 404 → null, else text + etag', async () => {
    mock.on(GetObjectCommand).rejectsOnce(
      Object.assign(new Error('Not Modified'), { name: 'NotModified', $metadata: { httpStatusCode: 304 } }),
    );
    expect(await st().readTextIfChanged('k', '"abc"')).toBe('unchanged');
    expect(mock.commandCalls(GetObjectCommand)[0]!.args[0].input).toMatchObject({ Key: 'k', IfNoneMatch: '"abc"' });
    mock.on(GetObjectCommand).resolves({
      Body: { transformToString: async () => 'new', transformToByteArray: async () => new Uint8Array() } as never,
      ETag: '"def"',
    });
    expect(await st().readTextIfChanged('k', '"abc"')).toEqual({ text: 'new', etag: '"def"' });
    mock.on(GetObjectCommand).rejects(new NoSuchKey({ message: 'x', $metadata: {} }));
    expect(await st().readTextIfChanged('k', '"abc"')).toBeNull();
    mock.on(GetObjectCommand).rejects(Object.assign(new Error('x'), { $metadata: { httpStatusCode: 500 } }));
    await expect(st().readTextIfChanged('k', '"abc"')).rejects.toThrow();
  });

  it('putConditional sends conditions and maps conflicts', async () => {
    mock.on(PutObjectCommand).resolves({});
    expect(await st().putConditional('k', 'b', 'text/yaml', { ifMatch: '"abc"' })).toBe('ok');
    expect(mock.commandCalls(PutObjectCommand)[0]!.args[0].input.IfMatch).toBe('"abc"');
    await st().putConditional('k', 'b', 'text/yaml', { ifNoneMatch: '*' });
    expect(mock.commandCalls(PutObjectCommand)[1]!.args[0].input.IfNoneMatch).toBe('*');
    for (const code of [412, 409]) {
      mock.on(PutObjectCommand).rejects(Object.assign(new Error('x'), { $metadata: { httpStatusCode: code } }));
      expect(await st().putConditional('k', 'b', 't', { ifMatch: 'e' })).toBe('conflict');
    }
    mock.on(PutObjectCommand).rejects(Object.assign(new Error('x'), { $metadata: { httpStatusCode: 500 } }));
    await expect(st().putConditional('k', 'b', 't', { ifMatch: 'e' })).rejects.toThrow();
  });

  it('putConditionalEtag returns the new ETag and maps conflicts', async () => {
    mock.on(PutObjectCommand).resolves({ ETag: '"new"' });
    expect(await st().putConditionalEtag('k', 'b', 'application/json', { ifMatch: '"old"' })).toEqual({ etag: '"new"' });
    expect(mock.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({ Key: 'k', IfMatch: '"old"' });
    mock.on(PutObjectCommand).resolves({});
    expect(await st().putConditionalEtag('k', 'b', 't', { ifNoneMatch: '*' })).toEqual({ etag: '' });
    mock.on(PutObjectCommand).rejects(Object.assign(new Error('x'), { $metadata: { httpStatusCode: 412 } }));
    expect(await st().putConditionalEtag('k', 'b', 't', { ifMatch: 'e' })).toBe('conflict');
  });

  it('createAlbumMarker puts an empty object at the album prefix', async () => {
    mock.on(PutObjectCommand).resolves({});
    await new Storage(s3, { ...cfg, rootPrefix: 'p/' }).createAlbumMarker('Đà Lạt #1');
    const input = mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(input.Key).toBe('p/Đà Lạt #1/');
    expect(input.Body).toBe('');
  });

  it('deletePrefix lists without delimiter and deletes in batches of 1000', async () => {
    const keys = Array.from({ length: 2500 }, (_, i) => ({ Key: `p/al/${i}.jpg` }));
    mock
      .on(ListObjectsV2Command)
      .resolvesOnce({ Contents: keys.slice(0, 1000), IsTruncated: true, NextContinuationToken: 'a' })
      .resolvesOnce({ Contents: keys.slice(1000, 2000), IsTruncated: true, NextContinuationToken: 'b' })
      .resolvesOnce({ Contents: keys.slice(2000) });
    mock.on(DeleteObjectsCommand).resolves({});
    expect(await st().deletePrefix('p/al/')).toBe(2500);
    for (const c of mock.commandCalls(ListObjectsV2Command)) expect(c.args[0].input.Delimiter).toBeUndefined();
    const sizes = mock.commandCalls(DeleteObjectsCommand).map((c) => c.args[0].input.Delete!.Objects!.length);
    expect(sizes).toEqual([1000, 1000, 500]);
  });

  it.each([[''], ['p/al']])('deletePrefix refuses prefix %j without touching S3', async (prefix) => {
    await expect(st().deletePrefix(prefix)).rejects.toThrow();
    expect(mock.commandCalls(ListObjectsV2Command)).toHaveLength(0);
    expect(mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });

  it('deleteKeys throws when the response lists Errors', async () => {
    mock.on(DeleteObjectsCommand).resolves({ Errors: [{ Key: 'x' }] });
    await expect(st().deleteKeys(['x'])).rejects.toThrow();
  });

  it('presignUpload returns a POST policy with size and type conditions', async () => {
    const r = await st().presignUpload('p/al/a.jpg', 'image/jpeg');
    expect(r.url).toContain('my-bucket');
    expect(r.fields.key).toBe('p/al/a.jpg');
    expect(r.fields['Content-Type']).toBe('image/jpeg');
    const policy = JSON.parse(Buffer.from(r.fields.Policy!, 'base64').toString('utf8'));
    expect(policy.conditions).toContainEqual(['content-length-range', 1, 31457280]);
  });
  it('listObjects paginates and maps storage classes', async () => {
    mock
      .on(ListObjectsV2Command)
      .resolvesOnce({
        Contents: [{ Key: 'al/a.jpg', Size: 5 }],
        IsTruncated: true,
        NextContinuationToken: 't1',
      })
      .resolvesOnce({ Contents: [{ Key: 'al/b.jpg', Size: 7, StorageClass: 'GLACIER_IR' }] });
    expect(await st().listObjects('al/')).toEqual([
      { key: 'al/a.jpg', size: 5, storageClass: 'STANDARD' },
      { key: 'al/b.jpg', size: 7, storageClass: 'GLACIER_IR' },
    ]);
    const calls = mock.commandCalls(ListObjectsV2Command);
    expect(calls[0]!.args[0].input.Delimiter).toBeUndefined();
    expect(calls[1]!.args[0].input.ContinuationToken).toBe('t1');
  });

  it('exists is true on success, false on 404, rethrows other errors', async () => {
    mock
      .on(HeadObjectCommand)
      .resolvesOnce({})
      .rejectsOnce({ $metadata: { httpStatusCode: 404 }, name: 'NotFound' })
      .rejectsOnce({ $metadata: { httpStatusCode: 500 }, name: 'InternalError' });
    expect(await st().exists('k')).toBe(true);
    expect(await st().exists('k')).toBe(false);
    await expect(st().exists('k')).rejects.toMatchObject({ name: 'InternalError' });
  });

  it('archiveInPlace copies the object onto itself as GLACIER_IR', async () => {
    mock.on(CopyObjectCommand).resolves({});
    await st().archiveInPlace('al/ảnh 1.jpg');
    expect(mock.commandCalls(CopyObjectCommand)[0]!.args[0].input).toMatchObject({
      Bucket: 'my-bucket',
      Key: 'al/ảnh 1.jpg',
      CopySource: 'my-bucket/al/%E1%BA%A3nh%201.jpg',
      StorageClass: 'GLACIER_IR',
      MetadataDirective: 'COPY',
    });
  });

  it('uploadFile puts a small body with the storage class and content type', async () => {
    mock.on(PutObjectCommand).resolves({});
    await st().uploadFile('al/a.jpg', Buffer.alloc(10), 'image/jpeg', 'GLACIER_IR');
    expect(mock.commandCalls(PutObjectCommand)[0]!.args[0].input).toMatchObject({
      Key: 'al/a.jpg',
      ContentType: 'image/jpeg',
      StorageClass: 'GLACIER_IR',
    });
  });

  it('uploadFile with ifNoneMatch sends IfNoneMatch and maps a 412 to conflict', async () => {
    mock.on(PutObjectCommand).resolves({});
    expect(await st().uploadFile('al/a.jpg', Buffer.alloc(10), 'image/jpeg', 'GLACIER_IR', { ifNoneMatch: '*' })).toBe(
      'ok',
    );
    expect(mock.commandCalls(PutObjectCommand)[0]!.args[0].input.IfNoneMatch).toBe('*');
    for (const code of [412, 409]) {
      mock.on(PutObjectCommand).rejects(Object.assign(new Error('x'), { $metadata: { httpStatusCode: code } }));
      expect(
        await st().uploadFile('al/a.jpg', Buffer.alloc(10), 'image/jpeg', 'GLACIER_IR', { ifNoneMatch: '*' }),
      ).toBe('conflict');
    }
    mock.on(PutObjectCommand).rejects(Object.assign(new Error('x'), { $metadata: { httpStatusCode: 500 } }));
    await expect(st().uploadFile('al/a.jpg', Buffer.alloc(10), 'image/jpeg')).rejects.toThrow();
  });

  it('uploadFile without options sends no IfNoneMatch', async () => {
    mock.on(PutObjectCommand).resolves({});
    expect(await st().uploadFile('al/a.jpg', Buffer.alloc(10), 'image/jpeg')).toBe('ok');
    expect(mock.commandCalls(PutObjectCommand)[0]!.args[0].input.IfNoneMatch).toBeUndefined();
  });

  it('uploadFile with ifNoneMatch puts the condition on the multipart completion', async () => {
    mock.on(CreateMultipartUploadCommand).resolves({ UploadId: 'u1' });
    mock.on(UploadPartCommand).resolves({ ETag: '"e"' });
    mock.on(CompleteMultipartUploadCommand).resolves({});
    const big = Buffer.alloc(9 * 1024 * 1024);
    expect(await st().uploadFile('al/big.jpg', big, 'image/jpeg', 'GLACIER_IR', { ifNoneMatch: '*' })).toBe('ok');
    expect(mock.commandCalls(CompleteMultipartUploadCommand)[0]!.args[0].input.IfNoneMatch).toBe('*');
  });

  it('presignGet sets an attachment Content-Disposition when downloadName is given', async () => {
    const url = await st().presignGet('al/ảnh 50%.jpg', 600, 'ảnh 50%.jpg');
    const cd = new URL(url).searchParams.get('response-content-disposition');
    expect(cd).toBe(`attachment; filename="_nh 50%.jpg"; filename*=UTF-8''%E1%BA%A3nh%2050%25.jpg`);
  });

  it('presignGet percent-encodes RFC 5987 reserved characters in filename*', async () => {
    const url = await st().presignGet('al/k.jpg', 600, "Kahn's (1).jpg");
    const cd = new URL(url).searchParams.get('response-content-disposition');
    expect(cd).toBe(`attachment; filename="Kahn's (1).jpg"; filename*=UTF-8''Kahn%27s%20%281%29.jpg`);
  });
});
