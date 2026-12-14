import { describe, it, expect } from 'vitest';
import { loadConfig } from '../src/config.js';

const base = { S3_BUCKET: 'b', CF_TEAM_DOMAIN: 't.cloudflareaccess.com', CF_ACCESS_AUD: 'aud' };

describe('loadConfig', () => {
  it('normalizes root prefix', () => {
    expect(loadConfig({ ...base, S3_ROOT_PREFIX: 'photos' }).rootPrefix).toBe('photos/');
    expect(loadConfig({ ...base, S3_ROOT_PREFIX: 'photos/' }).rootPrefix).toBe('photos/');
    expect(loadConfig({ ...base, S3_ROOT_PREFIX: '' }).rootPrefix).toBe('');
    expect(loadConfig(base).rootPrefix).toBe('');
  });
  it('normalizes CF_TEAM_DOMAIN to a bare host', () => {
    for (const v of [
      't.cloudflareaccess.com',
      'https://t.cloudflareaccess.com',
      'http://t.cloudflareaccess.com/',
      ' https://t.cloudflareaccess.com// ',
    ]) {
      expect(loadConfig({ ...base, CF_TEAM_DOMAIN: v }).cfTeamDomain, v).toBe('t.cloudflareaccess.com');
    }
  });
  it('parses admin emails lower-cased and trimmed', () => {
    expect(loadConfig({ ...base, ADMIN_EMAILS: ' A@x.com, b@y.com ' }).adminEmails).toEqual(['a@x.com', 'b@y.com']);
    expect(loadConfig(base).adminEmails).toEqual([]);
  });
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c.accessFileKey).toBe('_config/access.yaml');
    expect(c.port).toBe(3000);
    expect(c.bucket).toBe('b');
  });
  it('reads overrides', () => {
    const c = loadConfig({ ...base, PORT: '8080', ACCESS_FILE_KEY: 'x.yaml', AWS_REGION: 'us-east-1' });
    expect(c.port).toBe(8080);
    expect(c.accessFileKey).toBe('x.yaml');
    expect(c.awsRegion).toBe('us-east-1');
  });
  it('throws when DEV_USER_EMAIL set in production', () => {
    expect(() => loadConfig({ ...base, DEV_USER_EMAIL: 'a@x.com', NODE_ENV: 'production' })).toThrow();
  });
  it('lower-cases DEV_USER_EMAIL', () => {
    expect(loadConfig({ S3_BUCKET: 'b', DEV_USER_EMAIL: 'A@X.com' }).devUserEmail).toBe('a@x.com');
  });
  it('throws when CF settings missing and no dev user', () => {
    expect(() => loadConfig({ S3_BUCKET: 'b' })).toThrow();
    expect(() => loadConfig({ S3_BUCKET: 'b', CF_TEAM_DOMAIN: 't' })).toThrow();
    expect(() => loadConfig({ S3_BUCKET: 'b', CF_ACCESS_AUD: 'a' })).toThrow();
  });
  it('allows missing CF settings with dev user', () => {
    expect(() => loadConfig({ S3_BUCKET: 'b', DEV_USER_EMAIL: 'a@x.com' })).not.toThrow();
  });
  it('throws when S3_BUCKET missing', () => {
    expect(() => loadConfig({ CF_TEAM_DOMAIN: 't', CF_ACCESS_AUD: 'a' })).toThrow();
  });
  it('normalizes PUBLIC_ORIGIN', () => {
    expect(loadConfig({ ...base, PUBLIC_ORIGIN: ' https://g.example.com/ ' }).publicOrigin).toBe('https://g.example.com');
  });
  it('defaults publicOrigin to localhost with dev user, else undefined', () => {
    expect(loadConfig({ S3_BUCKET: 'b', DEV_USER_EMAIL: 'a@x.com', PORT: '4000' }).publicOrigin).toBe('http://localhost:4000');
    expect(loadConfig(base).publicOrigin).toBeUndefined();
  });
  it('sets ai config only when both keys are non-empty', () => {
    expect(loadConfig({ ...base, ANTHROPIC_API_KEY: 'a', VOYAGE_API_KEY: 'v' }).ai).toEqual({
      anthropicApiKey: 'a',
      voyageApiKey: 'v',
      captionModel: 'claude-haiku-5-5',
    });
    expect(loadConfig({ ...base, ANTHROPIC_API_KEY: 'a', VOYAGE_API_KEY: 'v', AI_CAPTION_MODEL: 'claude-sonnet-5-5' }).ai?.captionModel).toBe('claude-sonnet-5-5');
    expect(loadConfig({ ...base, ANTHROPIC_API_KEY: 'a' }).ai).toBeUndefined();
    expect(loadConfig({ ...base, VOYAGE_API_KEY: 'v' }).ai).toBeUndefined();
    expect(loadConfig({ ...base, ANTHROPIC_API_KEY: '  ', VOYAGE_API_KEY: 'v' }).ai).toBeUndefined();
  });
  it('turns moderation on only when MODERATION_ENABLED is true and ai is set', () => {
    const ai = { ANTHROPIC_API_KEY: 'a', VOYAGE_API_KEY: 'v' };
    expect(loadConfig({ ...base, ...ai, MODERATION_ENABLED: ' True ' }).moderation).toBe(true);
    expect(loadConfig({ ...base, MODERATION_ENABLED: 'true' }).moderation).toBe(false);
    expect(loadConfig({ ...base, ...ai, MODERATION_ENABLED: '1' }).moderation).toBe(false);
    expect(loadConfig({ ...base, ...ai }).moderation).toBe(false);
  });

  it('sets faces config only when FACES_ENABLED is true and ai is set', () => {
    const ai = { ANTHROPIC_API_KEY: 'a', VOYAGE_API_KEY: 'v' };
    expect(loadConfig({ ...base, ...ai, FACES_ENABLED: 'true' }).faces).toEqual({ collection: 'gallery-faces' });
    expect(loadConfig({ ...base, ...ai, FACES_ENABLED: ' TRUE ' }).faces).toEqual({ collection: 'gallery-faces' });
    expect(loadConfig({ ...base, ...ai, FACES_ENABLED: 'true', FACES_COLLECTION: 'x' }).faces).toEqual({ collection: 'x' });
    expect(loadConfig({ ...base, FACES_ENABLED: 'true' }).faces).toBeUndefined();
    expect(loadConfig({ ...base, ...ai, FACES_ENABLED: '1' }).faces).toBeUndefined();
    expect(loadConfig({ ...base, ...ai }).faces).toBeUndefined();
  });
});
