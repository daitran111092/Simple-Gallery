// Bulk-import camera JPGs from a local folder into an album (originals straight to GLACIER_IR,
// views and thumbnails rendered locally). Safe to re-run: existing originals are never overwritten.
// With ANTHROPIC_API_KEY and VOYAGE_API_KEY set, each photo is also captioned + embedded for AI search
// (from the local file), and with FACES_ENABLED=true its faces recognized (Rekognition);
// analysis failures are listed but never fail the import.
// Usage: node --env-file=.env --import tsx scripts/import.ts <dir> <album>   (album may be a path: "Trip/Day 1")
//   (or `npm run import -- <dir> <album>`, which reads .env too; needs S3_BUCKET, optional S3_ROOT_PREFIX/AWS_REGION, plus AWS credentials)
import { S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from '../src/config.js';
import { importFolder, type ImportAnalyze } from '../src/importer.js';
import { Storage } from '../src/storage.js';
import { Analyzer } from '../src/ai/analyzer.js';
import { createCaptioner } from '../src/ai/captioner.js';
import { Embedder } from '../src/ai/embedder.js';
import { AiIndex } from '../src/ai/index-store.js';
import { createModerator } from '../src/ai/moderator.js';
import { clearFacesOf, createFaces, flushAll } from '../src/faces/setup.js';

// --no-analyze (or `npm run import:no-ai`): upload only; analyze later from the admin page or `npm run ai-index`.
const args = process.argv.slice(2);
const noAnalyze = args.includes('--no-analyze');
const [dir, album] = args.filter((a) => a !== '--no-analyze');
if (!dir || !album) {
  console.error('Usage: npm run import -- <dir> <album> [--no-analyze]');
  process.exit(2);
}

// Only the storage fields (bucket, root prefix, region) are used here. loadConfig also insists on
// Cloudflare Access settings, which a laptop has no reason to hold, so satisfy it with a dev user
// and drop NODE_ENV (a dev user is refused when NODE_ENV=production).
const cfg = loadConfig({
  ...process.env,
  NODE_ENV: undefined,
  DEV_USER_EMAIL: process.env.DEV_USER_EMAIL || 'import@localhost',
});
const storage = new Storage(new S3Client({ region: cfg.awsRegion }), cfg);

let analyze: ImportAnalyze | undefined;
if (noAnalyze) {
  console.log('analysis skipped (--no-analyze)');
} else if (cfg.ai) {
  const index = new AiIndex(storage, cfg, { captionModel: cfg.ai.captionModel });
  const faces = await createFaces(storage, cfg);
  const analyzer = new Analyzer({
    captioner: createCaptioner(cfg.ai),
    embedder: new Embedder(cfg.ai.voyageApiKey),
    index,
    storage,
    // Only analyzeBuffer is used here (on the local file), so views are never fetched or generated.
    processor: { ensureView: async () => false },
    cfg,
    faces,
    moderator: createModerator(cfg),
  });
  analyze = {
    has: (a, f) => analyzer.isComplete(a, f),
    run: (a, f, image, opts) => analyzer.analyzeBuffer(a, f, image, opts),
    flush: () => flushAll(index, faces),
    clearStale: faces && (async (a, f) => clearFacesOf(faces, a, f)),
  };
} else {
  console.log('analysis off (ANTHROPIC_API_KEY / VOYAGE_API_KEY not set)');
}

let summary;
try {
  summary = await importFolder({ dir, album, storage, cfg, analyze });
} catch (err) {
  // Invalid album name, unreadable folder or a failed listing: nothing was imported.
  console.error(`import: ${(err as Error).message}`);
  process.exit(2);
}
if (summary.conflicts.length > 0 || summary.failed.length > 0) process.exitCode = 1;
