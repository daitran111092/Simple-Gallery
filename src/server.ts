import { serve } from '@hono/node-server';
import pLimit from 'p-limit';
import { S3Client } from '@aws-sdk/client-s3';
import { RekognitionClient } from '@aws-sdk/client-rekognition';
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
import { Analyzer, type AnalyzerDeps } from './ai/analyzer.js';
import { Searcher } from './ai/searcher.js';
import { FaceStore } from './faces/face-store.js';
import { FaceRecognizer } from './faces/recognizer.js';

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
const processor = new Processor(storage, cfg, imageLimit, (a, f) => analyzer?.enqueue(a, [f]));
if (cfg.ai) {
  const embedder = new Embedder(cfg.ai.voyageApiKey);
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
      // Not fatal: the gallery serves without faces until the next restart.
      console.error(`faces off: Rekognition collection ${cfg.faces.collection} unavailable:`, err);
    }
  }
  analyzer = new Analyzer({ captioner: createCaptioner(cfg.ai), embedder, index, storage, processor, cfg, faces });
  searcher = new Searcher({ embedder, index });
  ai = { analyzer, index };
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
  admin: { storage, policies, editor: policyEditor, processor, ai },
});

serve({ fetch: app.fetch, port: cfg.port }, (info) => {
  console.log(`gallery listening on :${info.port}${cfg.devUserEmail ? ` (DEV_USER_EMAIL=${cfg.devUserEmail})` : ''}`);
});
