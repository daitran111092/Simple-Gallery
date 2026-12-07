// Caption + embed photos already in S3 that the AI search index does not know yet (all albums or one).
// Usage: node --env-file=.env --import tsx scripts/ai-index.ts [album]
//   (or `npm run ai-index -- [album]`; needs S3_BUCKET, ANTHROPIC_API_KEY, VOYAGE_API_KEY, optional
//   S3_ROOT_PREFIX/AWS_REGION/AI_CAPTION_MODEL, plus AWS credentials)
// JPGs are analyzed from their 2560px view (generated from the original if missing), other formats
// from the original. Safe to re-run: analyzed or already-failed photos are skipped.
import { S3Client } from '@aws-sdk/client-s3';
import pLimit from 'p-limit';
import { loadConfig } from '../src/config.js';
import { Processor } from '../src/processor.js';
import { Storage } from '../src/storage.js';
import { Analyzer } from '../src/ai/analyzer.js';
import { createCaptioner } from '../src/ai/captioner.js';
import { Embedder } from '../src/ai/embedder.js';
import { AiIndex } from '../src/ai/index-store.js';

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
const analyzer = new Analyzer({
  captioner: createCaptioner(cfg.ai),
  embedder: new Embedder(cfg.ai.voyageApiKey),
  index,
  storage,
  processor,
  cfg,
  concurrency: CONCURRENCY,
});

const only = process.argv[2];
const albums = only ? [only] : await storage.listAlbums();
const limit = pLimit(CONCURRENCY);
let ok = 0;
let skipped = 0;
const failed: string[] = [];
let sinceFlush = 0;

async function flush(): Promise<void> {
  sinceFlush = 0;
  await index.flush();
}

/** Mid-run flush; on failure the ops stay queued and the next flush retries them. */
async function flushQuietly(): Promise<void> {
  try {
    await flush();
  } catch (err) {
    console.error(`AI index flush failed (will retry): ${(err as Error).message}`);
  }
}

for (const album of albums) {
  const files = await analyzer.missing(album, await storage.listImages(album));
  console.log(`${album}: ${files.length} to analyze`);
  await Promise.all(
    files.map((file) =>
      limit(async () => {
        const id = `${album}/${file}`;
        let result: 'ok' | 'failed' | 'skipped';
        try {
          result = await analyzer.analyzeStored(album, file);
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

try {
  await flush();
} catch (err) {
  console.error(`AI index flush FAILED: ${(err as Error).message}`);
  process.exitCode = 1;
}
console.log(`done: ${ok} analyzed, ${skipped} skipped, ${failed.length} failed`);
if (failed.length) console.log(`failed: ${failed.join(', ')}`);
if (failed.length > 0) process.exitCode = 1;
