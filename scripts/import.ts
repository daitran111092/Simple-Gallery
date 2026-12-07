// Bulk-import camera JPGs from a local folder into an album (originals straight to GLACIER_IR,
// views and thumbnails rendered locally). Safe to re-run: existing originals are never overwritten.
// With ANTHROPIC_API_KEY and VOYAGE_API_KEY set, each photo is also captioned + embedded for AI search
// (from the local file), and with FACES_ENABLED=true its faces recognized (Rekognition);
// analysis failures are listed but never fail the import.
// Usage: node --env-file=.env --import tsx scripts/import.ts <dir> <album>
//   (or `npm run import -- <dir> <album>`; needs S3_BUCKET, optional S3_ROOT_PREFIX/AWS_REGION, plus AWS credentials)
import { S3Client } from '@aws-sdk/client-s3';
import { RekognitionClient } from '@aws-sdk/client-rekognition';
import { loadConfig } from '../src/config.js';
import { importFolder, type ImportAnalyze } from '../src/importer.js';
import { Storage } from '../src/storage.js';
import { Analyzer, type AnalyzerDeps } from '../src/ai/analyzer.js';
import { createCaptioner } from '../src/ai/captioner.js';
import { Embedder } from '../src/ai/embedder.js';
import { AiIndex } from '../src/ai/index-store.js';
import { FaceStore } from '../src/faces/face-store.js';
import { FaceRecognizer } from '../src/faces/recognizer.js';

const [dir, album] = process.argv.slice(2);
if (!dir || !album) {
  console.error('Usage: npm run import -- <dir> <album>');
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
if (cfg.ai) {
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
    // Only analyzeBuffer is used here (on the local file), so views are never fetched or generated.
    processor: { ensureView: async () => false },
    cfg,
    faces,
  });
  analyze = {
    has: (a, f) => analyzer.isComplete(a, f),
    run: (a, f, image, opts) => analyzer.analyzeBuffer(a, f, image, opts),
    // Both files are flushed even if one fails; the first error is reported.
    flush: async () => {
      const [i, s] = await Promise.allSettled([index.flush(), faces?.store.flush()]);
      if (i.status === 'rejected') throw i.reason;
      if (s.status === 'rejected') throw s.reason;
    },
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
