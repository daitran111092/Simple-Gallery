import { describe, it, expect, vi } from 'vitest';
import { Captioner, CaptionError, type ParseFn } from '../src/ai/captioner.js';

const img = Buffer.from('fake-jpeg');
const ok = (parsed_output: { caption: string; tags: string[] } | null, stop_reason: string | null = 'end_turn'): ParseFn =>
  vi.fn(async () => ({ stop_reason, parsed_output }));

describe('Captioner', () => {
  it('sends image + album hint and normalizes tags', async () => {
    const parse = ok({ caption: ' Bé cười ', tags: [' Bé ', 'bé', 'Biển', ''] });
    const res = await new Captioner(parse, 'claude-haiku-5-5').caption(img, 'Month1 (2022-08)');
    expect(res).toEqual({ caption: 'Bé cười', tags: ['bé', 'biển'] });
    const req = (parse as ReturnType<typeof vi.fn>).mock.calls[0]![0] as any;
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.max_tokens).toBe(4000);
    expect(req.output_config.effort).toBe('low');
    expect(req.output_config.format).toBeDefined();
    expect(req.messages).toHaveLength(1);
    expect(req.messages[0].role).toBe('user');
    const [imageBlock, textBlock] = req.messages[0].content;
    expect(imageBlock).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: img.toString('base64') },
    });
    expect(textBlock.type).toBe('text');
    expect(textBlock.text).toContain('Month1 (2022-08)');
  });
  it('throws CaptionError on refusal', async () => {
    await expect(new Captioner(ok({ caption: 'x', tags: [] }, 'refusal'), 'm').caption(img, 'a')).rejects.toBeInstanceOf(CaptionError);
  });
  it('throws CaptionError on null output', async () => {
    await expect(new Captioner(ok(null), 'm').caption(img, 'a')).rejects.toBeInstanceOf(CaptionError);
  });
  it('throws CaptionError on empty caption', async () => {
    await expect(new Captioner(ok({ caption: '  ', tags: ['a'] }), 'm').caption(img, 'a')).rejects.toBeInstanceOf(CaptionError);
  });
});
