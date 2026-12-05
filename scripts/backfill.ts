// Pre-generate thumbnails for all (or one) album.
// Usage: node --env-file=.env --import tsx scripts/backfill.ts [album]
//   (or `railway run npm run thumbs -- [album]`)
// The environment needs the same variables as the server (S3_BUCKET, CF_TEAM_DOMAIN,
// CF_ACCESS_AUD or DEV_USER_EMAIL, ...) since it uses loadConfig, plus AWS credentials.
import { S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from '../src/config.js';
import { Storage } from '../src/storage.js';
import { Thumbnailer } from '../src/thumbs.js';
import { thumbKey } from '../src/keys.js';

const cfg = loadConfig(process.env);
const storage = new Storage(new S3Client({ region: cfg.awsRegion }), cfg);
const thumbs = new Thumbnailer(storage, cfg);

const only = process.argv[2];
const albums = only ? [only] : await storage.listAlbums();

for (const album of albums) {
  const files = await storage.listImages(album);
  let generated = 0;
  let existing = 0;
  let failed = 0;
  await Promise.all(
    files.map(async (file) => {
      try {
        const had = await storage.getBuffer(thumbKey(cfg, album, file));
        const res = had ? had : await thumbs.getOrCreate(album, file);
        if (had) existing++;
        else if (res) generated++;
        else failed++;
      } catch (err) {
        failed++;
        console.warn(`${album}/${file}: ${(err as Error).message}`);
      }
    }),
  );
  console.log(`${album}: ${generated} generated, ${existing} existing, ${failed} failed`);
}
