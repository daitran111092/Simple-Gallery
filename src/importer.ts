import { readdir, readFile as fsReadFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import pLimit from 'p-limit';
import type { Config } from './config.js';
import type { Storage } from './storage.js';
import { albumPrefix, isSafeName, isValidNewAlbumName, originalKey, thumbKey, thumbsPrefix, viewKey, viewsPrefix } from './keys.js';
import { isJpeg, makeThumb, makeView } from './renditions.js';

export interface ImportSummary {
  uploaded: number;
  archived: number;
  viewsOrThumbs: number;
  skipped: number;
  conflicts: string[];
  failed: string[];
  /** Files analyzed during this import: their missing steps (caption + embedding, faces) ran and succeeded. */
  analyzed: number;
  /** Files whose analysis failed or threw; never affects the import itself. */
  analysisFailed: string[];
}

/** AI analysis hook (Analyzer + AiIndex + FaceStore), run on the local file once its storage steps succeeded. */
export interface ImportAnalyze {
  /** True when nothing is left to analyze for the photo (Analyzer.isComplete). */
  has(album: string, file: string): Promise<boolean>;
  /** `force`: the original is new this run, so analysis recorded under its name is stale and redone. */
  run(album: string, file: string, image: Buffer, opts: { force: boolean }): Promise<'ok' | 'failed'>;
  flush(): Promise<void>;
  /**
   * Removes face records (and Rekognition faces) left under this name by an earlier photo; called before
   * analysis of an original uploaded this run, so the new photo gets fresh faces. Failures are logged only.
   */
  clearStale?(album: string, file: string): Promise<void>;
}

/** The AI index is rewritten whole on each flush (~16 MB at 3000 photos), so flush only this often. */
const FLUSH_EVERY = 100;

export type ImportStorage = Pick<
  Storage,
  'listAlbums' | 'listObjects' | 'uploadFile' | 'archiveInPlace' | 'put' | 'createAlbumMarker'
>;

async function listFiles(dir: string, log: (line: string) => void): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const e of entries) {
    if (e.isFile()) out.push(e.name);
    else if (isJpeg(e.name)) log(`${e.name}: skipped (not a regular file)`);
  }
  return out;
}

async function fileSizeOf(p: string): Promise<number> {
  return (await stat(p)).size;
}

/**
 * Imports the JPGs directly inside `dir` into `album`. Never overwrites an existing original:
 * missing originals are uploaded straight to GLACIER_IR, same-size STANDARD originals are archived
 * in place, different-size ones are reported as conflicts and left alone. Missing views/thumbs are
 * rendered from the local file. The local file is only read when an upload, rendition or analysis needs it.
 * With `analyze`, every file whose storage steps succeeded (including ones already up to date) and that
 * still has an analysis step missing (caption or faces) is analyzed from the local file (an original uploaded
 * by this run is always analyzed, its caption redone to replace any stale record under its name); analysis
 * problems never fail the import.
 */
export async function importFolder(opts: {
  dir: string;
  album: string;
  storage: ImportStorage;
  cfg: Config;
  readFile?: (p: string) => Promise<Buffer>;
  listDir?: (dir: string) => Promise<string[]>;
  /** Local file size, compared with the stored original without reading the file. */
  fileSize?: (p: string) => Promise<number>;
  concurrency?: number;
  analyze?: ImportAnalyze;
  log?: (line: string) => void;
}): Promise<ImportSummary> {
  const { dir, album, storage, cfg, analyze } = opts;
  const readFile = opts.readFile ?? ((p: string) => fsReadFile(p));
  const fileSize = opts.fileSize ?? fileSizeOf;
  const log = opts.log ?? ((line: string) => console.log(line));
  const listDir = opts.listDir ?? ((d: string) => listFiles(d, log));

  if (!isValidNewAlbumName(album)) throw new Error(`Invalid album name: ${JSON.stringify(album)}`);

  const summary: ImportSummary = { uploaded: 0, archived: 0, viewsOrThumbs: 0, skipped: 0, conflicts: [], failed: [], analyzed: 0, analysisFailed: [] };

  const names = (await listDir(dir)).filter(isJpeg).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const files: string[] = [];
  for (const name of names) {
    if (!isSafeName(name) || originalKey(cfg, album, name).includes('${')) {
      summary.failed.push(name);
      log(`${name}: invalid name, skipped`);
    } else {
      files.push(name);
    }
  }

  if (!(await storage.listAlbums()).includes(album)) {
    await storage.createAlbumMarker(album);
    log(`created album ${album}`);
  }

  const [originals, views, thumbs] = await Promise.all([
    storage.listObjects(albumPrefix(cfg, album)),
    storage.listObjects(viewsPrefix(cfg, album)),
    storage.listObjects(thumbsPrefix(cfg, album)),
  ]);
  const originalByKey = new Map(originals.map((o) => [o.key, o]));
  const viewKeys = new Set(views.map((o) => o.key));
  const thumbKeys = new Set(thumbs.map((o) => o.key));

  const limit = pLimit(opts.concurrency ?? 3);

  async function importOne(name: string): Promise<void> {
    const path = join(dir, name);
    let buf: Buffer | undefined;
    const local = async () => (buf ??= await readFile(path));
    let acted = false;

    const oKey = originalKey(cfg, album, name);
    const vKey = viewKey(cfg, album, name);
    const tKey = thumbKey(cfg, album, name);
    const existing = originalByKey.get(oKey);
    let view: Buffer | undefined;
    let thumb: Buffer | undefined;
    if (!existing) {
      // Render before uploading: a file that does not decode (truncated, corrupt) throws here and is
      // reported as failed without leaving an original in GLACIER_IR that has no view or thumbnail.
      if (!viewKeys.has(vKey)) view = await makeView(await local());
      if (!thumbKeys.has(tKey)) thumb = await makeThumb(await local());
      // If-None-Match: an original that appeared after the up-front listing (e.g. a web upload) is never overwritten.
      if ((await storage.uploadFile(oKey, await local(), 'image/jpeg', 'GLACIER_IR', { ifNoneMatch: '*' })) === 'conflict') {
        summary.conflicts.push(name);
        log(`${name}: CONFLICT, an original appeared in storage during the import; left untouched`);
        return;
      }
      summary.uploaded++;
      acted = true;
      log(`${name}: uploaded original (GLACIER_IR)`);
    } else {
      const size = buf ? buf.length : await fileSize(path);
      if (size !== existing.size) {
        summary.conflicts.push(name);
        log(`${name}: CONFLICT, stored original is ${existing.size} bytes, local is ${size} bytes; left untouched`);
        return;
      }
      if (existing.storageClass === 'STANDARD') {
        await storage.archiveInPlace(oKey);
        summary.archived++;
        acted = true;
        log(`${name}: archived original to GLACIER_IR`);
      }
    }

    if (!viewKeys.has(vKey)) {
      await storage.put(vKey, view ?? (await makeView(await local())), 'image/jpeg');
      summary.viewsOrThumbs++;
      acted = true;
      log(`${name}: created view`);
    }
    if (!thumbKeys.has(tKey)) {
      await storage.put(tKey, thumb ?? (await makeThumb(await local())), 'image/webp');
      summary.viewsOrThumbs++;
      acted = true;
      log(`${name}: created thumbnail`);
    }

    if (!acted) {
      summary.skipped++;
      log(`${name}: up to date`);
    }

    // A freshly uploaded original replaces whatever the index recorded under this name (e.g. a deleted
    // photo's caption), so analyze it regardless of has() and force the caption; the upsert overwrites the old record.
    if (analyze) await analyzeOne(name, local, !existing);
  }

  let analysesSinceFlush = 0;

  /** Returns whether the flush succeeded; failed ops stay queued, so the next flush retries them. */
  async function flushIndex(): Promise<boolean> {
    analysesSinceFlush = 0;
    try {
      await analyze!.flush();
      return true;
    } catch (err) {
      log(`AI index flush FAILED: ${(err as Error).message}`);
      return false;
    }
  }

  /** Never throws: an analysis problem is reported in analysisFailed, the import result stands. */
  async function analyzeOne(name: string, local: () => Promise<Buffer>, isNew: boolean): Promise<void> {
    if (isNew && analyze!.clearStale) {
      try {
        await analyze!.clearStale(album, name);
      } catch (err) {
        log(`${name}: stale face cleanup FAILED: ${(err as Error).message}`);
      }
    }
    try {
      if (!isNew && (await analyze!.has(album, name))) return;
      const result = await analyze!.run(album, name, await local(), { force: isNew });
      if (result === 'ok') {
        summary.analyzed++;
        log(`${name}: analyzed`);
      } else {
        summary.analysisFailed.push(name);
        log(`${name}: analysis failed`);
      }
    } catch (err) {
      summary.analysisFailed.push(name);
      log(`${name}: analysis FAILED: ${(err as Error).message}`);
      return;
    }
    if (++analysesSinceFlush >= FLUSH_EVERY) await flushIndex();
  }

  await Promise.all(
    files.map((name) =>
      limit(async () => {
        try {
          await importOne(name);
        } catch (err) {
          summary.failed.push(name);
          log(`${name}: FAILED: ${(err as Error).message}`);
        }
      }),
    ),
  );
  const saved = analyze ? await flushIndex() : true;

  log(
    `done: ${summary.uploaded} uploaded, ${summary.archived} archived, ${summary.viewsOrThumbs} views/thumbs, ` +
      `${summary.skipped} skipped, ${summary.conflicts.length} conflicts, ${summary.failed.length} failed` +
      (analyze
        ? `, ${summary.analyzed} analyzed${saved ? '' : ' (NOT saved: index flush failed)'}, ` +
          `${summary.analysisFailed.length} analysis failed`
        : ''),
  );
  if (summary.conflicts.length) log(`conflicts: ${summary.conflicts.join(', ')}`);
  if (summary.failed.length) log(`failed: ${summary.failed.join(', ')}`);
  if (summary.analysisFailed.length) log(`analysis failed: ${summary.analysisFailed.join(', ')}`);
  return summary;
}
