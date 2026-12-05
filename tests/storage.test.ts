import { describe, it, expect, beforeEach } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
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

describe('Storage', () => {
  it('listAlbums paginates, filters and sorts', async () => {
    mock
      .on(ListObjectsV2Command)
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
