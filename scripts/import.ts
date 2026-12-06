// Bulk-import camera JPGs from a local folder into an album (originals straight to GLACIER_IR,
// views and thumbnails rendered locally). Safe to re-run: existing originals are never overwritten.
// Usage: node --env-file=.env --import tsx scripts/import.ts <dir> <album>
//   (or `npm run import -- <dir> <album>`; needs S3_BUCKET, optional S3_ROOT_PREFIX/AWS_REGION, plus AWS credentials)
import { S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from '../src/config.js';
import { importFolder } from '../src/importer.js';
import { Storage } from '../src/storage.js';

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

let summary;
try {
  summary = await importFolder({ dir, album, storage, cfg });
} catch (err) {
  // Invalid album name, unreadable folder or a failed listing: nothing was imported.
  console.error(`import: ${(err as Error).message}`);
  process.exit(2);
}
if (summary.conflicts.length > 0 || summary.failed.length > 0) process.exitCode = 1;
