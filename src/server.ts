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
import type { AdminDeps } from './admin/routes.js';
import { createCaptioner } from './ai/captioner.js';
import { Embedder } from './ai/embedder.js';
import { AiIndex } from './ai/index-store.js';
import { Analyzer } from './ai/analyzer.js';
import { Searcher } from './ai/searcher.js';
import { createModerator } from './ai/moderator.js';
import { createFaces } from './faces/setup.js';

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
// Declared before the Processor so its onProcessed hook can reach the Analyzer built after it.
let analyzer: Analyzer | undefined;
let searcher: Searcher | undefined;
let ai: AdminDeps['ai'];
let moderation: AiIndex | undefined;
// Set once the background face setup succeeds; the app and admin routes read it per request.
let faces: Awaited<ReturnType<typeof createFaces>>;
const processor = new Processor(storage, cfg, imageLimit, (a, f) => analyzer?.enqueue(a, [f]));
if (cfg.ai) {
  const embedder = new Embedder(cfg.ai.voyageApiKey);
  const index = new AiIndex(storage, cfg, { captionModel: cfg.ai.captionModel });
  analyzer = new Analyzer({
    captioner: createCaptioner(cfg.ai),
    embedder,
    index,
    storage,
    processor,
    cfg,
    moderator: createModerator(cfg),
  });
  searcher = new Searcher({ embedder, index });
  ai = { analyzer, index };
  if (cfg.moderation) moderation = index;
  console.log(`moderation ${cfg.moderation ? 'on' : 'off'}`);
}
const verify = createVerifier({ teamDomain: cfg.cfTeamDomain, aud: cfg.cfAccessAud });

const app = createApp({
  cfg,
  storage,
  policies,
  thumbnailer,
  processor,
  verify,
  search: searcher,
  faces: () => faces,
  moderation,
  admin: { storage, policies, editor: policyEditor, processor, ai, faces: () => faces },
});

serve({ fetch: app.fetch, port: cfg.port }, (info) => {
  console.log(`gallery listening on :${info.port}${cfg.devUserEmail ? ` (DEV_USER_EMAIL=${cfg.devUserEmail})` : ''}`);
});

// Serving never waits on Rekognition: faces attach when ready (or stay off for this process, logged).
// Photos analyzed before then keep their face step pending for Analyze now / ai-index.
if (analyzer) {
  const a = analyzer;
  createFaces(storage, cfg)
    .then((created) => {
      if (created) {
        faces = created;
        a.setFaces(created);
      }
    })
    .catch((err) => console.error('faces off: setup failed:', err));
}
