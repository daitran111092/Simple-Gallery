import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import type { Config } from '../config.js';

const CaptionSchema = z.object({
  caption: z.string(),
  tags: z.array(z.string()),
});

export type CaptionResult = { caption: string; tags: string[] };

/** Refusal, or empty/unparseable model output. */
export class CaptionError extends Error {}

export type ParseFn = (params: object) => Promise<{ stop_reason: string | null; parsed_output: CaptionResult | null }>;

const prompt = (albumHint: string) => `Đây là một ảnh trong album gia đình "${albumHint}".
Viết bằng tiếng Việt có dấu:
- caption: 1–2 câu mô tả cụ thể những gì người ta hay dùng để tìm lại ảnh: có bao nhiêu người, độ tuổi ước chừng (em bé, trẻ nhỏ, người lớn, người già), họ đang làm gì, ở đâu (trong nhà, bãi biển, công viên…), thời điểm trong ngày, sự kiện nếu nhận ra (sinh nhật, đám cưới, Tết…), đồ vật hoặc con vật nổi bật, màu sắc chủ đạo. Không đoán tên người.
- tags: 5–12 từ khóa ngắn, chữ thường.`;

export class Captioner {
  constructor(
    private readonly parse: ParseFn,
    private readonly model: string,
  ) {}

  async caption(image: Buffer, albumHint: string): Promise<CaptionResult> {
    const res = await this.parse({
      model: this.model,
      max_tokens: 4000,
      output_config: { effort: 'low', format: zodOutputFormat(CaptionSchema) },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image.toString('base64') } },
            { type: 'text', text: prompt(albumHint) },
          ],
        },
      ],
    });
    if (res.stop_reason === 'refusal') throw new CaptionError('model refused to caption image');
    const out = res.parsed_output;
    const caption = out?.caption.trim();
    if (!out || !caption) throw new CaptionError('empty or unparseable caption');
    const tags = [...new Set(out.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
    return { caption, tags };
  }
}

export function createCaptioner(cfg: NonNullable<Config['ai']>): Captioner {
  const client = new Anthropic({ apiKey: cfg.anthropicApiKey });
  return new Captioner((params) => client.messages.parse(params as never) as never, cfg.captionModel);
}
