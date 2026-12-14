export interface Config {
  awsRegion: string;
  bucket: string;
  rootPrefix: string;
  accessFileKey: string;
  cfTeamDomain: string;
  cfAccessAud: string;
  adminEmails: string[];
  devUserEmail?: string;
  publicOrigin?: string;
  port: number;
  ai?: { anthropicApiKey: string; voyageApiKey: string; captionModel: string };
  /** Face recognition (Rekognition); only with `ai`. */
  faces?: { collection: string };
  /** Sensitivity scoring (Rekognition DetectModerationLabels); only with `ai`. */
  moderation?: boolean;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const bucket = env.S3_BUCKET?.trim();
  if (!bucket) throw new Error('S3_BUCKET is required');

  const devUserEmail = env.DEV_USER_EMAIL?.trim().toLowerCase() || undefined;
  if (devUserEmail && env.NODE_ENV === 'production') {
    throw new Error('DEV_USER_EMAIL must not be set when NODE_ENV=production');
  }

  // Accept a pasted URL ("https://team.cloudflareaccess.com/") but keep only the host.
  const cfTeamDomain = (env.CF_TEAM_DOMAIN?.trim() ?? '').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const cfAccessAud = env.CF_ACCESS_AUD?.trim() ?? '';
  if (!devUserEmail && (!cfTeamDomain || !cfAccessAud)) {
    throw new Error('CF_TEAM_DOMAIN and CF_ACCESS_AUD are required');
  }

  let rootPrefix = env.S3_ROOT_PREFIX?.trim() ?? '';
  if (rootPrefix && !rootPrefix.endsWith('/')) rootPrefix += '/';

  const port = env.PORT?.trim() ? Number(env.PORT) : 3000;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT is invalid');

  const publicOrigin =
    (env.PUBLIC_ORIGIN?.trim() ?? '').replace(/\/+$/, '') || (devUserEmail ? `http://localhost:${port}` : undefined);

  const anthropicApiKey = env.ANTHROPIC_API_KEY?.trim();
  const voyageApiKey = env.VOYAGE_API_KEY?.trim();
  const ai =
    anthropicApiKey && voyageApiKey
      ? { anthropicApiKey, voyageApiKey, captionModel: env.AI_CAPTION_MODEL?.trim() || 'claude-haiku-5-5' }
      : undefined;

  const faces =
    ai && env.FACES_ENABLED?.trim().toLowerCase() === 'true'
      ? { collection: env.FACES_COLLECTION?.trim() || 'gallery-faces' }
      : undefined;

  const moderation = !!ai && env.MODERATION_ENABLED?.trim().toLowerCase() === 'true';

  return {
    awsRegion: env.AWS_REGION?.trim() || 'us-east-1',
    bucket,
    rootPrefix,
    accessFileKey: env.ACCESS_FILE_KEY?.trim() || '_config/access.yaml',
    cfTeamDomain,
    cfAccessAud,
    adminEmails: (env.ADMIN_EMAILS ?? '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
    devUserEmail,
    publicOrigin,
    port,
    ai,
    faces,
    moderation,
  };
}
