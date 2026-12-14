import { describe, it, expect, vi, afterEach } from 'vitest';
import sharp from 'sharp';
import { Analyzer, parseAiIndexArgs } from '../src/ai/analyzer.js';
import { CaptionError } from '../src/ai/captioner.js';
import { AiIndex, type IndexStorage } from '../src/ai/index-store.js';
import type { Config } from '../src/config.js';
import { FaceStore, type FaceRecord } from '../src/faces/face-store.js';
import { fakeDocStorage } from './helpers/fake-doc-storage.js';

const cfg = { rootPrefix: '' } as Config;

const jpeg = () => sharp({ create: { width: 60, height: 40, channels: 3, background: 'red' } }).jpeg().toBuffer();
const png = () => sharp({ create: { width: 60, height: 40, channels: 3, background: 'blue' } }).png().toBuffer();

/** In-memory index file storage (unconditional writes are enough here). */
function fakeIndexStorage() {
  let text: string | undefined;
  let n = 0;
  const storage = {
    readTextWithEtag: vi.fn(async () => (text === undefined ? null : { text, etag: `e${n}` })),
    readTextIfChanged: vi.fn(async (_k: string, etag: string) =>
      text === undefined ? null : etag === `e${n}` ? ('unchanged' as const) : { text, etag: `e${n}` },
    ),
    putConditionalEtag: vi.fn(async (_k: string, body: string) => {
      text = body;
      return { etag: `e${++n}` };
    }),
  } satisfies IndexStorage;
  return storage;
}

/** A 1024-dim vector (voyage-4) whose first values are `head`, the rest 0. */
const vec = (head: number[]) => {
  const v = new Float32Array(1024);
  v.set(head);
  return v;
};

async function setup(files: Record<string, Buffer> = {}, concurrency?: number) {
  const index = new AiIndex(fakeIndexStorage(), cfg);
  const captioner = { caption: vi.fn(async (_img: Buffer, hint: string) => ({ caption: `ảnh ${hint}`, tags: ['a', 'b'] })) };
  const embedder = {
    embed: vi.fn(async (texts: string[], _t: 'document' | 'query') => texts.map(() => vec([1, 2, 3]))),
  };
  const storage = { getBuffer: vi.fn(async (k: string) => files[k] ?? null) };
  const processor = { ensureView: vi.fn(async (_a: string, _f: string) => true) };
  const analyzer = new Analyzer({ captioner, embedder, index, storage, processor, cfg, concurrency });
  return { index, captioner, embedder, storage, processor, analyzer };
}

const rekError = (name: string) => Object.assign(new Error(`${name} happened`), { name });

/** setup() plus a face step: a real FaceStore and a fake recognizer that records like FaceRecognizer does. */
async function setupFaces(files: Record<string, Buffer> = {}, concurrency?: number) {
  const index = new AiIndex(fakeIndexStorage(), cfg);
  const captioner = { caption: vi.fn(async (_img: Buffer, hint: string) => ({ caption: `ảnh ${hint}`, tags: ['a'] })) };
  const embedder = {
    embed: vi.fn(async (texts: string[], _t: 'document' | 'query') => texts.map(() => vec([1]))),
  };
  const storage = { getBuffer: vi.fn(async (k: string) => files[k] ?? null) };
  const processor = { ensureView: vi.fn(async (_a: string, _f: string) => true) };
  const store = new FaceStore(fakeDocStorage('_ai/faces.json').storage, cfg);
  const faces: FaceRecord[] = [{ faceId: 'f1', personId: 'p1', confidence: 99, box: { l: 0, t: 0, w: 0.1, h: 0.1 } }];
  const recognizer = {
    recognize: vi.fn(async (album: string, file: string, _image: Buffer) => {
      store.recordPhoto(album, file, faces);
      return faces;
    }),
  };
  const analyzer = new Analyzer({
    captioner,
    embedder,
    index,
    storage,
    processor,
    cfg,
    concurrency,
    faces: { recognizer, store },
  });
  return { index, captioner, embedder, storage, processor, store, recognizer, analyzer };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Analyzer.analyzeStored', () => {
  it('JPG: ensures the view and analyzes it, never reading the original', async () => {
    const s = await setup({ '_views/al/a.jpg': await jpeg(), 'al/a.jpg': await jpeg() });
    expect(await s.analyzer.analyzeStored('al', 'a.jpg')).toBe('ok');
    expect(s.processor.ensureView).toHaveBeenCalledWith('al', 'a.jpg');
    expect(s.storage.getBuffer).toHaveBeenCalledWith('_views/al/a.jpg');
    expect(s.storage.getBuffer).not.toHaveBeenCalledWith('al/a.jpg');
    expect(s.captioner.caption).toHaveBeenCalledWith(expect.any(Buffer), 'al');
    expect(s.embedder.embed).toHaveBeenCalledWith(['ảnh al\na, b'], 'document');
    const e = (await s.index.entries()).get('al/a.jpg');
    expect(e?.caption).toBe('ảnh al');
    expect(e?.tags).toEqual(['a', 'b']);
    expect([...e!.embedding.slice(0, 4)]).toEqual([1, 2, 3, 0]);
    expect(e!.embedding.length).toBe(1024);
  });

  it('other formats: reads the original', async () => {
    const s = await setup({ 'al/b.png': await png() });
    expect(await s.analyzer.analyzeStored('al', 'b.png')).toBe('ok');
    expect(s.processor.ensureView).not.toHaveBeenCalled();
    expect(s.storage.getBuffer).toHaveBeenCalledWith('al/b.png');
    expect(await s.index.has('al', 'b.png')).toBe(true);
  });

  it('ensureView false → skipped, nothing recorded', async () => {
    const s = await setup({ 'al/a.jpg': await jpeg() });
    s.processor.ensureView.mockResolvedValue(false);
    expect(await s.analyzer.analyzeStored('al', 'a.jpg')).toBe('skipped');
    expect(s.storage.getBuffer).not.toHaveBeenCalled();
    expect(s.captioner.caption).not.toHaveBeenCalled();
    expect(await s.index.has('al', 'a.jpg')).toBe(false);
  });

  it('CaptionError → failed and recorded; a later enqueue does not caption it again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await setup({ '_views/al/a.jpg': await jpeg() });
    s.captioner.caption.mockRejectedValue(new CaptionError('model refused to caption image'));
    expect(await s.analyzer.analyzeStored('al', 'a.jpg')).toBe('failed');
    expect(await s.index.has('al', 'a.jpg')).toBe(true);
    expect((await s.index.entries()).has('al/a.jpg')).toBe(false);
    expect(s.embedder.embed).not.toHaveBeenCalled();

    const flush = vi.spyOn(s.index, 'flush');
    expect(s.analyzer.enqueue('al', ['a.jpg'])).toBe(1);
    await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
  });
});

describe('Analyzer.analyzeBuffer', () => {
  it('non-image bytes → failed with the decode error recorded', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await setup();
    expect(await s.analyzer.analyzeBuffer('al', 'x.jpg', Buffer.from('not an image'))).toBe('failed');
    expect(s.captioner.caption).not.toHaveBeenCalled();
    expect(await s.index.has('al', 'x.jpg')).toBe(true);
  });

  it('rethrows non-caption errors without recording', async () => {
    const s = await setup();
    s.embedder.embed.mockRejectedValue(new Error('voyage down'));
    await expect(s.analyzer.analyzeBuffer('al', 'a.jpg', await jpeg())).rejects.toThrow('voyage down');
    expect(await s.index.has('al', 'a.jpg')).toBe(false);
  });
});

describe('Analyzer.enqueue', () => {
  it('dedupes, skips non-images, flushes once when the queue drains', async () => {
    const s = await setup({ '_views/al/a.jpg': await jpeg() });
    const flush = vi.spyOn(s.index, 'flush');
    expect(s.analyzer.enqueue('al', ['a.jpg', 'a.jpg', 'x.txt'])).toBe(1);
    await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(flush).toHaveBeenCalledTimes(1);
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
    expect(await s.index.has('al', 'a.jpg')).toBe(true);
  });

  it('dedupes against files already queued by an earlier call', async () => {
    const s = await setup({ '_views/al/a.jpg': await jpeg() });
    const flush = vi.spyOn(s.index, 'flush');
    expect(s.analyzer.enqueue('al', ['a.jpg'])).toBe(1);
    expect(s.analyzer.enqueue('al', ['a.jpg'])).toBe(0);
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
  });

  it('logs a throwing embedder, records nothing for that file and keeps going', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Concurrency 1 so a.jpg reaches the embedder first and takes the one-time rejection.
    const s = await setup({ '_views/al/a.jpg': await jpeg(), '_views/al/b.jpg': await jpeg() }, 1);
    s.embedder.embed.mockRejectedValueOnce(new Error('voyage down'));
    const flush = vi.spyOn(s.index, 'flush');
    expect(s.analyzer.enqueue('al', ['a.jpg', 'b.jpg'])).toBe(2);
    await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]![0])).toContain('al/a.jpg');
    expect(await s.index.has('al', 'a.jpg')).toBe(false);
    expect(await s.index.has('al', 'b.jpg')).toBe(true);
  });

  it('a failing flush is logged, not thrown', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setup({ '_views/al/a.jpg': await jpeg() });
    const flush = vi.spyOn(s.index, 'flush').mockRejectedValue(new Error('s3 down'));
    s.analyzer.enqueue('al', ['a.jpg']);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('ignores unsafe names', async () => {
    const s = await setup();
    expect(s.analyzer.enqueue('../x', ['a.jpg'])).toBe(0);
    expect(s.analyzer.enqueue('al', ['a/b.jpg'])).toBe(0);
  });
});

describe('Analyzer.missing', () => {
  it('returns image files with neither an entry nor a failure', async () => {
    const s = await setup();
    s.index.upsert('al', 'a.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    s.index.markFailed('al', 'b.jpg', 'refused');
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg', 'c.png'])).toEqual(['c.png']);
  });

  it('skips non-image files', async () => {
    const s = await setup();
    expect(await s.analyzer.missing('al', ['notes.txt', 'd.webp'])).toEqual(['d.webp']);
  });

  it('retryFailed: also returns photos whose record is a failure, not analyzed ones', async () => {
    const s = await setup();
    s.index.upsert('al', 'a.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    s.index.markFailed('al', 'b.jpg', 'refused');
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg', 'c.png', 'n.txt'], { retryFailed: true })).toEqual([
      'b.jpg',
      'c.png',
    ]);
  });

  it('force: returns every image file, analyzed and failed alike', async () => {
    const s = await setup();
    s.index.upsert('al', 'a.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    s.index.markFailed('al', 'b.jpg', 'refused');
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg', 'c.png', 'n.txt'], { force: true })).toEqual([
      'a.jpg',
      'b.jpg',
      'c.png',
    ]);
  });
});

describe('Analyzer face step', () => {
  const view = () =>
    sharp({ create: { width: 2560, height: 1707, channels: 3, background: 'green' } }).jpeg().toBuffer();

  it('analyzeStored: recognizes a 1920px image made from the view, never the original; flushes the store on drain', async () => {
    const s = await setupFaces({ '_views/al/a.jpg': await view(), 'al/a.jpg': await jpeg() });
    expect(await s.analyzer.analyzeStored('al', 'a.jpg')).toBe('ok');
    expect(s.storage.getBuffer).not.toHaveBeenCalledWith('al/a.jpg');
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(1);
    const [album, file, image] = s.recognizer.recognize.mock.calls[0]!;
    expect([album, file]).toEqual(['al', 'a.jpg']);
    const meta = await sharp(image).metadata();
    expect([meta.format, meta.width]).toEqual(['jpeg', 1920]);
    expect(await s.store.status('al', 'a.jpg')).toBe('done');
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);

    const indexFlush = vi.spyOn(s.index, 'flush');
    const storeFlush = vi.spyOn(s.store, 'flush');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    s.analyzer.enqueue('al', ['b.jpg']); // missing view → skipped, still drains
    await vi.waitFor(() => expect(storeFlush).toHaveBeenCalledTimes(1));
    expect(indexFlush).toHaveBeenCalledTimes(1);
  });

  it('caption done, faces missing → only the face step runs; both done → nothing runs', async () => {
    const s = await setupFaces({ '_views/al/a.jpg': await view() });
    s.index.upsert('al', 'a.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    expect(await s.analyzer.missing('al', ['a.jpg'])).toEqual(['a.jpg']);
    expect(await s.analyzer.isComplete('al', 'a.jpg')).toBe(false);
    expect(await s.analyzer.analyzeStored('al', 'a.jpg')).toBe('ok');
    expect(s.captioner.caption).not.toHaveBeenCalled();
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(1);
    expect(await s.analyzer.missing('al', ['a.jpg'])).toEqual([]);
    expect(await s.analyzer.isComplete('al', 'a.jpg')).toBe(true);

    s.storage.getBuffer.mockClear();
    expect(await s.analyzer.analyzeStored('al', 'a.jpg')).toBe('skipped');
    expect(await s.analyzer.analyzeBuffer('al', 'a.jpg', await jpeg())).toBe('ok');
    expect(s.storage.getBuffer).not.toHaveBeenCalled();
    expect(s.captioner.caption).not.toHaveBeenCalled();
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(1);
  });

  it('faces done, caption missing → only the caption step runs', async () => {
    const s = await setupFaces();
    s.store.recordPhoto('al', 'a.jpg', []);
    expect(await s.analyzer.missing('al', ['a.jpg'])).toEqual(['a.jpg']);
    expect(await s.analyzer.analyzeBuffer('al', 'a.jpg', await jpeg())).toBe('ok');
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
    expect(s.recognizer.recognize).not.toHaveBeenCalled();
  });

  it('a throttling error is not recorded and propagates; the queue keeps going', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = await setupFaces({ '_views/al/a.jpg': await jpeg(), '_views/al/b.jpg': await jpeg() }, 1);
    s.recognizer.recognize.mockRejectedValueOnce(rekError('ThrottlingException'));
    await expect(s.analyzer.analyzeBuffer('al', 'a.jpg', await jpeg())).rejects.toThrow('ThrottlingException');
    expect(await s.store.status('al', 'a.jpg')).toBeUndefined();

    s.recognizer.recognize.mockRejectedValueOnce(rekError('ThrottlingException'));
    const storeFlush = vi.spyOn(s.store, 'flush');
    expect(s.analyzer.enqueue('al', ['a.jpg', 'b.jpg'])).toBe(2);
    await vi.waitFor(() => expect(storeFlush).toHaveBeenCalledTimes(1));
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]![0])).toContain('al/a.jpg');
    expect(await s.store.status('al', 'a.jpg')).toBeUndefined();
    expect(await s.store.status('al', 'b.jpg')).toBe('done');
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'])).toEqual(['a.jpg']);
  });

  it.each(['InvalidImageFormatException', 'ImageTooLargeException', 'InvalidParameterException'])(
    '%s → markFailed, result failed',
    async (name) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const s = await setupFaces();
      s.recognizer.recognize.mockRejectedValueOnce(rekError(name));
      expect(await s.analyzer.analyzeBuffer('al', 'a.jpg', await jpeg())).toBe('failed');
      expect(await s.store.status('al', 'a.jpg')).toBe('failed');
      expect(await s.index.status('al', 'a.jpg')).toBe('entry');
    },
  );

  it('retryFailed re-includes a face failure; force alone does not, and never re-includes done faces', async () => {
    const s = await setupFaces();
    s.index.upsert('al', 'a.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    s.index.upsert('al', 'b.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    s.store.markFailed('al', 'a.jpg', 'InvalidImageFormatException');
    s.store.recordPhoto('al', 'b.jpg', []);
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'])).toEqual([]);
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'], { retryFailed: true })).toEqual(['a.jpg']);
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'], { force: true })).toEqual(['a.jpg', 'b.jpg']);

    // force re-captions but leaves a done (or failed, without retryFailed) face step alone
    expect(await s.analyzer.analyzeBuffer('al', 'b.jpg', await jpeg(), { force: true })).toBe('ok');
    expect(await s.analyzer.analyzeBuffer('al', 'a.jpg', await jpeg(), { force: true })).toBe('ok');
    expect(s.captioner.caption).toHaveBeenCalledTimes(2);
    expect(s.recognizer.recognize).not.toHaveBeenCalled();

    expect(await s.analyzer.analyzeBuffer('al', 'a.jpg', await jpeg(), { retryFailed: true })).toBe('ok');
    expect(s.captioner.caption).toHaveBeenCalledTimes(2);
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(1);
    expect(await s.store.status('al', 'a.jpg')).toBe('done');
  });
});

describe('Analyzer with an unreadable face store', () => {
  async function broken(files: Record<string, Buffer> = {}) {
    const s = await setupFaces(files);
    vi.spyOn(s.store, 'status').mockRejectedValue(new Error('faces.json unreadable'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    return { ...s, err };
  }

  it('analyzeStored still captions, skips the face step, logs once', async () => {
    const s = await broken({ '_views/al/a.jpg': await jpeg() });
    expect(await s.analyzer.analyzeStored('al', 'a.jpg')).toBe('ok');
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
    expect(await s.index.status('al', 'a.jpg')).toBe('entry');
    expect(s.recognizer.recognize).not.toHaveBeenCalled();
    expect(s.err).toHaveBeenCalledTimes(1);
  });

  it('missing and isComplete reflect captions only and do not throw; missing logs once per call', async () => {
    const s = await broken({ '_views/al/a.jpg': await jpeg() });
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg', 'c.jpg'])).toEqual(['a.jpg', 'b.jpg', 'c.jpg']);
    expect(s.err).toHaveBeenCalledTimes(1);
    expect(await s.analyzer.isComplete('al', 'a.jpg')).toBe(false);
    await s.analyzer.analyzeStored('al', 'a.jpg');
    expect(await s.analyzer.isComplete('al', 'a.jpg')).toBe(true);
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'])).toEqual(['b.jpg']);
  });
});

describe('Analyzer.setFaces', () => {
  it('caption only until faces are attached, both steps after', async () => {
    const s = await setupFaces();
    const later = new Analyzer({
      captioner: s.captioner,
      embedder: s.embedder,
      index: s.index,
      storage: s.storage,
      processor: s.processor,
      cfg,
    });
    expect(await later.analyzeBuffer('al', 'a.jpg', await jpeg())).toBe('ok');
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
    expect(await later.isComplete('al', 'a.jpg')).toBe(true);

    later.setFaces({ recognizer: s.recognizer, store: s.store });
    expect(await later.missing('al', ['a.jpg'])).toEqual(['a.jpg']);
    expect(await later.analyzeBuffer('al', 'a.jpg', await jpeg())).toBe('ok');
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(1);

    expect(await later.analyzeBuffer('al', 'b.jpg', await jpeg())).toBe('ok');
    expect(s.captioner.caption).toHaveBeenCalledTimes(2);
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(2);
    const storeFlush = vi.spyOn(s.store, 'flush');
    later.enqueue('al', ['a.jpg']); // nothing missing → skipped; the drain flushes the attached store
    await vi.waitFor(() => expect(storeFlush).toHaveBeenCalledTimes(1));
  });
});

describe('parseAiIndexArgs', () => {
  it('no args → all albums, no flags', () => {
    expect(parseAiIndexArgs([])).toEqual({ album: undefined, retryFailed: false, force: false });
  });

  it('flags before or after the album', () => {
    expect(parseAiIndexArgs(['Trip', '--retry-failed'])).toEqual({ album: 'Trip', retryFailed: true, force: false });
    expect(parseAiIndexArgs(['--force', 'Trip'])).toEqual({ album: 'Trip', retryFailed: false, force: true });
    expect(parseAiIndexArgs(['--retry-failed', '--force'])).toEqual({ album: undefined, retryFailed: true, force: true });
  });

  it('rejects unknown flags and more than one album', () => {
    expect(() => parseAiIndexArgs(['--forse'])).toThrow(/--forse/);
    expect(() => parseAiIndexArgs(['a', 'b'])).toThrow(/one album/);
  });
});

describe('Analyzer moderation step', () => {
  afterEach(() => vi.restoreAllMocks());

  async function setupModeration(files: Record<string, Buffer> = {}) {
    const base = await setup(files);
    const moderator = { moderate: vi.fn(async (_img: Buffer) => ({ level: 1 as const, score: 90, labels: [{ name: 'Suggestive', confidence: 90 }] })) };
    const analyzer = new Analyzer({ ...base, cfg, moderator });
    return { ...base, moderator, analyzer };
  }

  it('scores a 1920px JPEG made from the view and records it', async () => {
    const big = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: 'red' } }).jpeg().toBuffer();
    const { analyzer, moderator, index } = await setupModeration({ '_views/al/x.jpg': big });
    expect(await analyzer.analyzeStored('al', 'x.jpg')).toBe('ok');
    const input = moderator.moderate.mock.calls[0]![0];
    expect((await sharp(input).metadata()).width).toBe(1920);
    expect((await index.moderations()).get('al/x.jpg')).toMatchObject({ level: 1, score: 90 });
  });

  it('caption done, moderation missing → only moderation runs; both done → nothing runs', async () => {
    const img = await jpeg();
    const { analyzer, moderator, captioner, index } = await setupModeration({ '_views/al/x.jpg': img });
    index.upsert('al', 'x.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    expect(await analyzer.missing('al', ['x.jpg'])).toEqual(['x.jpg']);
    expect(await analyzer.isComplete('al', 'x.jpg')).toBe(false);
    expect(await analyzer.analyzeStored('al', 'x.jpg')).toBe('ok');
    expect(captioner.caption).not.toHaveBeenCalled();
    expect(moderator.moderate).toHaveBeenCalledTimes(1);
    expect(await analyzer.isComplete('al', 'x.jpg')).toBe(true);
    expect(await analyzer.analyzeStored('al', 'x.jpg')).toBe('skipped');
  });

  it.each(['InvalidImageFormatException', 'ImageTooLargeException'])('%s is recorded as a moderation failure', async (name) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { analyzer, moderator, index } = await setupModeration();
    moderator.moderate.mockRejectedValueOnce(rekError(name));
    expect(await analyzer.analyzeBuffer('al', 'x.jpg', await jpeg())).toBe('failed');
    expect(await index.moderationStatus('al', 'x.jpg')).toBe('failed');
    expect(await index.status('al', 'x.jpg')).toBe('entry');
    // retryFailed redoes it.
    expect(await analyzer.missing('al', ['x.jpg'])).toEqual([]);
    expect(await analyzer.missing('al', ['x.jpg'], { retryFailed: true })).toEqual(['x.jpg']);
  });

  it('a throttling error is not recorded and propagates', async () => {
    const { analyzer, moderator, index } = await setupModeration();
    moderator.moderate.mockRejectedValueOnce(rekError('ThrottlingException'));
    await expect(analyzer.analyzeBuffer('al', 'x.jpg', await jpeg())).rejects.toThrow('ThrottlingException');
    expect(await index.moderationStatus('al', 'x.jpg')).toBeUndefined();
  });

  it('force re-scores a scored photo (a re-imported original is a new photo)', async () => {
    const { analyzer, moderator } = await setupModeration();
    await analyzer.analyzeBuffer('al', 'x.jpg', await jpeg());
    await analyzer.analyzeBuffer('al', 'x.jpg', await jpeg(), { force: true });
    expect(moderator.moderate).toHaveBeenCalledTimes(2);
  });

  it('without a moderator the step never counts as missing', async () => {
    const { analyzer, index } = await setup();
    index.upsert('al', 'x.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    expect(await analyzer.isComplete('al', 'x.jpg')).toBe(true);
  });
});

describe('Analyzer step selection (only)', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Caption, faces and moderation all on. */
  async function setupAll(files: Record<string, Buffer> = {}, concurrency?: number) {
    const base = await setupFaces(files, concurrency);
    const moderator = { moderate: vi.fn(async (_img: Buffer) => ({ level: 0 as const, score: 0, labels: [] })) };
    const analyzer = new Analyzer({ ...base, cfg, concurrency, moderator, faces: { recognizer: base.recognizer, store: base.store } });
    return { ...base, moderator, analyzer };
  }

  it('enabledSteps lists the steps that are on', async () => {
    expect((await setup()).analyzer.enabledSteps()).toEqual(['caption']);
    expect((await setupFaces()).analyzer.enabledSteps()).toEqual(['caption', 'faces']);
    expect((await setupAll()).analyzer.enabledSteps()).toEqual(['caption', 'faces', 'moderation']);
  });

  it('missing with only counts just that step', async () => {
    const s = await setupAll();
    s.index.upsert('al', 'a.jpg', { caption: 'c', tags: [], embedding: vec([1]) }); // a: faces + moderation missing
    s.store.recordPhoto('al', 'b.jpg', []); // b: caption + moderation missing
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'], { only: 'caption' })).toEqual(['b.jpg']);
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'], { only: 'faces' })).toEqual(['a.jpg']);
    expect(await s.analyzer.missing('al', ['a.jpg', 'b.jpg'], { only: 'moderation' })).toEqual(['a.jpg', 'b.jpg']);
  });

  it('missingCounts gives the photos missing any step and each step', async () => {
    const s = await setupAll();
    s.index.upsert('al', 'a.jpg', { caption: 'c', tags: [], embedding: vec([1]) });
    s.store.recordPhoto('al', 'b.jpg', []);
    expect(await s.analyzer.missingCounts('al', ['a.jpg', 'b.jpg', 'c.jpg', 'n.txt'])).toEqual({
      any: 3, caption: 2, faces: 2, moderation: 3,
    });
  });

  it('analyzeStored with only runs just that step', async () => {
    const s = await setupAll({ '_views/al/a.jpg': await jpeg() });
    expect(await s.analyzer.analyzeStored('al', 'a.jpg', { only: 'moderation' })).toBe('ok');
    expect(s.moderator.moderate).toHaveBeenCalledTimes(1);
    expect(s.captioner.caption).not.toHaveBeenCalled();
    expect(s.recognizer.recognize).not.toHaveBeenCalled();
    expect(await s.analyzer.analyzeStored('al', 'a.jpg', { only: 'moderation' })).toBe('skipped');
  });

  it('enqueue with only runs just that step; the same request again is deduped', async () => {
    const s = await setupAll({ '_views/al/a.jpg': await jpeg() });
    const flush = vi.spyOn(s.index, 'flush');
    expect(s.analyzer.enqueue('al', ['a.jpg'], 'faces')).toBe(1);
    expect(s.analyzer.enqueue('al', ['a.jpg'], 'faces')).toBe(0);
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(1);
    expect(s.captioner.caption).not.toHaveBeenCalled();
    expect(s.moderator.moderate).not.toHaveBeenCalled();
  });

  it('a photo still waiting in the queue takes on the steps of a later request', async () => {
    // concurrency 1: b.jpg waits behind a.jpg, so the second request reaches it before it starts.
    const s = await setupAll({ '_views/al/a.jpg': await jpeg(), '_views/al/b.jpg': await jpeg() }, 1);
    const flush = vi.spyOn(s.index, 'flush');
    expect(s.analyzer.enqueue('al', ['a.jpg', 'b.jpg'], 'moderation')).toBe(2);
    expect(s.analyzer.enqueue('al', ['b.jpg'], 'caption')).toBe(1);
    expect(s.analyzer.enqueue('al', ['b.jpg'])).toBe(1); // all steps: widens it again
    expect(s.analyzer.enqueue('al', ['b.jpg'], 'faces')).toBe(0); // already covered
    await vi.waitFor(() => expect(flush).toHaveBeenCalled());
    expect(s.moderator.moderate).toHaveBeenCalledTimes(2);
    expect(s.captioner.caption).toHaveBeenCalledTimes(1);
    expect(s.recognizer.recognize).toHaveBeenCalledTimes(1);
    expect(await s.analyzer.isComplete('al', 'b.jpg')).toBe(true);
    expect(await s.analyzer.isComplete('al', 'a.jpg')).toBe(false);
  });
});
