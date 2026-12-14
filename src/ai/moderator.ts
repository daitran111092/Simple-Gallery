import { RekognitionClient, DetectModerationLabelsCommand } from '@aws-sdk/client-rekognition';
import type { Config } from '../config.js';
import type { Moderation, ModerationLabel, ModerationLevel } from './index-store.js';

const MIN_CONFIDENCE = 50;

/**
 * Rekognition label names (any taxonomy level, v6 and v7 taxonomies) and the level they mean.
 * Other categories (violence, drugs, …) leave a photo safe: this is a "how suggestive" scale only.
 */
const LEVEL_NAMES: [ModerationLevel, string[]][] = [
  [1, ['Suggestive', 'Swimwear or Underwear', 'Female Swimwear or Underwear', 'Male Swimwear or Underwear',
    'Revealing Clothes', 'Barechested Male', 'Sexual Situations']],
  [2, ['Non-Explicit Nudity of Intimate parts and Kissing', 'Non-Explicit Nudity', 'Nudity', 'Implied Nudity',
    'Partially Exposed Buttocks', 'Partially Exposed Female Breast', 'Obstructed Intimate Parts',
    'Obstructed Female Nipple', 'Obstructed Male Genitalia', 'Kissing on the Lips', 'Graphic Male Nudity',
    'Graphic Female Nudity']],
  [3, ['Explicit', 'Explicit Nudity', 'Explicit Sexual Activity', 'Sexual Activity', 'Exposed Buttocks or Anus',
    'Exposed Female Genitalia', 'Exposed Male Genitalia', 'Exposed Female Nipple', 'Exposed Male Nipple',
    'Sex Toys', 'Adult Toys']],
];

/** Lower-cased: Rekognition has changed the casing of some names between versions. */
const LEVELS: ReadonlyMap<string, ModerationLevel> = new Map(
  LEVEL_NAMES.flatMap(([level, names]) => names.map((n) => [n.toLowerCase(), level] as const)),
);

const levelOf = (name: string | undefined): ModerationLevel => (name ? (LEVELS.get(name.toLowerCase()) ?? 0) : 0);

/** Level and score of Rekognition labels: a label counts at its own level or its parent's, whichever is higher. */
export function scoreLabels(labels: { Name?: string; ParentName?: string; Confidence?: number }[]): Omit<Moderation, 'at'> {
  let level: ModerationLevel = 0;
  let score = 0;
  const out: ModerationLabel[] = [];
  for (const l of labels) {
    if (!l.Name) continue;
    const confidence = Math.round((l.Confidence ?? 0) * 10) / 10;
    out.push({ name: l.Name, confidence });
    const lv = Math.max(levelOf(l.Name), levelOf(l.ParentName)) as ModerationLevel;
    if (lv > level) {
      level = lv;
      score = confidence;
    } else if (lv === level && lv > 0) {
      score = Math.max(score, confidence);
    }
  }
  return { level, score, labels: out };
}

/** Rekognition DetectModerationLabels → how suggestive a photo is. */
export class Moderator {
  constructor(private readonly rek: Pick<RekognitionClient, 'send'>) {}

  /** `image`: a JPEG of at most 5 MB (makeFaceInput output). */
  async moderate(image: Buffer): Promise<Omit<Moderation, 'at'>> {
    const res = await this.rek.send(
      new DetectModerationLabelsCommand({ Image: { Bytes: image }, MinConfidence: MIN_CONFIDENCE }),
    );
    return scoreLabels(res.ModerationLabels ?? []);
  }
}

/** A Moderator when `cfg.moderation` is on, else undefined. */
export function createModerator(cfg: Config): Moderator | undefined {
  if (!cfg.moderation) return undefined;
  return new Moderator(new RekognitionClient({ region: cfg.awsRegion, maxAttempts: 10, retryMode: 'adaptive' }));
}
