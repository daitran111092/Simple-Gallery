import { describe, it, expect, vi } from 'vitest';
import { DetectModerationLabelsCommand } from '@aws-sdk/client-rekognition';
import { Moderator, scoreLabels } from '../src/ai/moderator.js';

describe('scoreLabels', () => {
  it('is safe with no labels or only unrelated categories', () => {
    expect(scoreLabels([])).toEqual({ level: 0, score: 0, labels: [] });
    expect(scoreLabels([{ Name: 'Violence', Confidence: 99 }, { Name: 'Alcohol', ParentName: 'Drugs & Tobacco', Confidence: 80 }])).toMatchObject({
      level: 0,
      score: 0,
    });
  });

  it('takes the highest level and, within it, the highest confidence', () => {
    const r = scoreLabels([
      { Name: 'Swimwear or Underwear', Confidence: 97.26 },
      { Name: 'Female Swimwear or Underwear', ParentName: 'Swimwear or Underwear', Confidence: 95 },
      { Name: 'Implied Nudity', ParentName: 'Non-Explicit Nudity', Confidence: 61 },
      { Name: 'Non-Explicit Nudity of Intimate parts and Kissing', Confidence: 70.04 },
    ]);
    expect(r.level).toBe(2);
    expect(r.score).toBe(70);
    expect(r.labels).toEqual([
      { name: 'Swimwear or Underwear', confidence: 97.3 },
      { name: 'Female Swimwear or Underwear', confidence: 95 },
      { name: 'Implied Nudity', confidence: 61 },
      { name: 'Non-Explicit Nudity of Intimate parts and Kissing', confidence: 70 },
    ]);
  });

  it('counts an unknown child at its parent level, ignoring case', () => {
    expect(scoreLabels([{ Name: 'Something New', ParentName: 'EXPLICIT NUDITY', Confidence: 88 }])).toMatchObject({ level: 3, score: 88 });
    expect(scoreLabels([{ Name: 'Revealing Clothes', ParentName: 'Suggestive', Confidence: 55 }])).toMatchObject({ level: 1, score: 55 });
  });
});

describe('Moderator', () => {
  it('sends the image with a minimum confidence and scores the reply', async () => {
    const send = vi.fn(async () => ({ ModerationLabels: [{ Name: 'Suggestive', Confidence: 90 }] }));
    const r = await new Moderator({ send } as never).moderate(Buffer.from('img'));
    expect(r).toMatchObject({ level: 1, score: 90 });
    const cmd = send.mock.calls[0]![0] as unknown as DetectModerationLabelsCommand;
    expect(cmd).toBeInstanceOf(DetectModerationLabelsCommand);
    expect(cmd.input).toEqual({ Image: { Bytes: Buffer.from('img') }, MinConfidence: 50 });
  });
});
