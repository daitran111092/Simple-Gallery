import { serve } from '@hono/node-server';
import pLimit from 'p-limit';
import { S3Client } from '@aws-sdk/client-s3';
import { loadConfig } from './config.js';
import { Storage } from './storage.js';
import { PolicyStore } from './access.js';
import { PolicyEditor } from './policy-editor.js';
import { Thumbnailer } from './thumbs.js';
import { Processor } from './processor.js';
import { createVerifier } from './auth.js';
import { accessKey } from './keys.js';
import { createApp } from './app.js';

const cfg = loadConfig(process.env);
const storage = new Storage(new S3Client({ region: cfg.awsRegion }), cfg);
const policies = new PolicyStore((k) => storage.readTextWithEtag(k), accessKey(cfg));
const policyEditor = new PolicyEditor(
  policies,
  (...a) => storage.putConditional(...a),
  accessKey(cfg),
  cfg.adminEmails,
);
// One limiter for all image work: at most 2 originals decoded at once (24 MP ≈ 250 MB each).
const imageLimit = pLimit(2);
const thumbnailer = new Thumbnailer(storage, cfg, imageLimit);
const processor = new Processor(storage, cfg, imageLimit);
const verify = createVerifier({ teamDomain: cfg.cfTeamDomain, aud: cfg.cfAccessAud });

const app = createApp({
  cfg,
  storage,
  policies,
  thumbnailer,
  processor,
  verify,
  admin: { storage, policies, editor: policyEditor, processor },
});

serve({ fetch: app.fetch, port: cfg.port }, (info) => {
  console.log(`gallery listening on :${info.port}${cfg.devUserEmail ? ` (DEV_USER_EMAIL=${cfg.devUserEmail})` : ''}`);
});
