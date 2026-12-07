// Caption + embed photos already in S3 that the AI search index does not know yet (all albums or one), and
// with FACES_ENABLED=true recognize faces of photos the face store does not know yet.
// Usage: node --env-file=.env --import tsx scripts/ai-index.ts [album] [--retry-failed] [--force]
//   (or `npm run ai-index -- [album] [--retry-failed] [--force]`; needs S3_BUCKET, ANTHROPIC_API_KEY,
//   VOYAGE_API_KEY, optional S3_ROOT_PREFIX/AWS_REGION/AI_CAPTION_MODEL, plus AWS credentials)
// JPGs are analyzed from their 2560px view (generated from the original if missing), other formats
// from the original. Safe to re-run: analyzed or already-failed steps are skipped, unless
// --retry-failed (redo steps that failed) or --force (redo every caption; faces already recognized are kept).
// Exit codes: 0 ok, 1 some analyses or the final flush failed, 2 bad usage / config / listing error.
import { S3Client } from '@aws-sdk/client-s3';
import { RekognitionClient } from '@aws-sdk/client-rekognition';
import pLimit from 'p-limit';
import { loadConfig } from '../src/config.js';
import { Processor } from '../src/processor.js';
import { Storage } from '../src/storage.js';
import { Analyzer, parseAiIndexArgs, type AnalyzerDeps } from '../src/ai/analyzer.js';
import { createCaptioner } from '../src/ai/captioner.js';
import { Embedder } from '../src/ai/embedder.js';
import { AiIndex } from '../src/ai/index-store.js';
import { FaceStore } from '../src/faces/face-store.js';
import { FaceRecognizer } from '../src/faces/recognizer.js';

let args: ReturnType<typeof parseAiIndexArgs>;
try {
  args = parseAiIndexArgs(process.argv.slice(2));
} catch (err) {
  console.error(`${(err as Error).message}\nusage: ai-index [album] [--retry-failed] [--force]`);
  process.exit(2);
}

// Same as scripts/import.ts: only storage + AI fields are used, so satisfy loadConfig's Cloudflare
// Access check with a dev user and drop NODE_ENV (a dev user is refused when NODE_ENV=production).
const cfg = loadConfig({
  ...process.env,
  NODE_ENV: undefined,
  DEV_USER_EMAIL: process.env.DEV_USER_EMAIL || 'ai-index@localhost',
});
if (!cfg.ai) {
  console.error('analysis off (ANTHROPIC_API_KEY / VOYAGE_API_KEY not set)');
  process.exit(2);
}

/** Photos analyzed at once (the Analyzer's default concurrency). */
const CONCURRENCY = 2;
/** The index is rewritten whole on each flush, so flush only this often. */
const FLUSH_EVERY = 100;

const storage = new Storage(new S3Client({ region: cfg.awsRegion }), cfg);
// At most 2 originals decoded at once when a missing view has to be generated.
const processor = new Processor(storage, cfg, pLimit(2));
const index = new AiIndex(storage, cfg, { captionModel: cfg.ai.captionModel });
let faces: AnalyzerDeps['faces'];
if (cfg.faces) {
  const store = new FaceStore(storage, cfg);
  const rek = new RekognitionClient({ region: cfg.awsRegion, maxAttempts: 10, retryMode: 'adaptive' });
  const recognizer = new FaceRecognizer({ rek, store, storage, cfg });
  try {
    await recognizer.ensureCollection();
    faces = { recognizer, store };
    console.log(`faces on (collection ${cfg.faces.collection})`);
  } catch (err) {
    console.error(`faces off: Rekognition collection ${cfg.faces.collection} unavailable: ${(err as Error).message}`);
  }
} else {
  console.log('faces off');
}
const analyzer = new Analyzer({
  captioner: createCaptioner(cfg.ai),
  embedder: new Embedder(cfg.ai.voyageApiKey),
  index,
  storage,
  processor,
  cfg,
  concurrency: CONCURRENCY,
  faces,
});

const limit = pLimit(CONCURRENCY);
let ok = 0;
let skipped = 0;
const failed: string[] = [];
let sinceFlush = 0;

/** Flushes the index and the face store, both even if one fails; throws the first error. */
async function flush(): Promise<void> {
  sinceFlush = 0;
  const [i, s] = await Promise.allSettled([index.flush(), faces?.store.flush()]);
  if (i.status === 'rejected') throw i.reason;
  if (s.status === 'rejected') throw s.reason;
}

/** Mid-run flush; on failure the ops stay queued and the next flush retries them. */
async function flushQuietly(): Promise<void> {
  try {
    await flush();
  } catch (err) {
    console.error(`AI index / face store flush failed (will retry): ${(err as Error).message}`);
  }
}

async function analyzeAll(): Promise<void> {
  const albums = args.album ? [args.album] : await storage.listAlbums();
  for (const album of albums) {
    const files = await analyzer.missing(album, await storage.listImages(album), {
      retryFailed: args.retryFailed,
      force: args.force,
    });
    console.log(`${album}: ${files.length} to analyze`);
    await Promise.all(
      files.map((file) =>
        limit(async () => {
          const id = `${album}/${file}`;
          let result: 'ok' | 'failed' | 'skipped';
          try {
            result = await analyzer.analyzeStored(album, file, { retryFailed: args.retryFailed, force: args.force });
          } catch (err) {
            result = 'failed';
            console.error(`${id}: ERROR: ${(err as Error).message}`);
          }
          console.log(`${id}: ${result}`);
          if (result === 'ok') ok++;
          else if (result === 'skipped') skipped++;
          else failed.push(id);
          if (result !== 'skipped' && ++sinceFlush >= FLUSH_EVERY) await flushQuietly();
        }),
      ),
    );
  }
}

let listingFailed = false;
try {
  await analyzeAll();
} catch (err) {
  // A listing error (S3 or an unreadable index) stops the run; analyses already paid for are still flushed below.
  listingFailed = true;
  console.error(`ERROR: ${(err as Error).message}`);
} finally {
  try {
    await flush();
  } catch (err) {
    console.error(`AI index / face store flush FAILED (analyses NOT saved): ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
console.log(`done: ${ok} analyzed, ${skipped} skipped, ${failed.length} failed`);
if (failed.length) console.log(`failed: ${failed.join(', ')}`);
if (failed.length > 0) process.exitCode = 1;
if (listingFailed) process.exitCode = 2;
