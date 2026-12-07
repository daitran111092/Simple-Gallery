const ENDPOINT = 'https://api.voyageai.com/v1/embeddings';

/** Non-retryable API failure, or retries exhausted. */
export class EmbedError extends Error {}

type Opts = {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  model?: string;
  batchSize?: number;
  maxAttempts?: number;
};

export class Embedder {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly model: string;
  private readonly batchSize: number;
  private readonly maxAttempts: number;

  constructor(
    private readonly apiKey: string,
    opts: Opts = {},
  ) {
    this.fetchFn = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.model = opts.model ?? 'voyage-4';
    this.batchSize = opts.batchSize ?? 100;
    this.maxAttempts = opts.maxAttempts ?? 5;
  }

  async embed(texts: string[], inputType: 'document' | 'query'): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      out.push(...(await this.embedBatch(texts.slice(i, i + this.batchSize), inputType)));
    }
    return out;
  }

  private async embedBatch(input: string[], inputType: string): Promise<Float32Array[]> {
    let lastError = 'unknown error';
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify({ input, model: this.model, input_type: inputType }),
          signal: AbortSignal.timeout(15000),
        });
      } catch (err) {
        lastError = `network error: ${err instanceof Error ? err.message : String(err)}`;
        await this.backoff(attempt, null);
        continue;
      }
      if (res.ok) return await parseVectors(res, input.length);
      const text = await res.text().catch(() => '');
      lastError = `HTTP ${res.status}: ${detail(text)}`;
      if (res.status !== 429 && res.status < 500) throw new EmbedError(`Voyage ${lastError}`);
      await this.backoff(attempt, res.headers.get('Retry-After'));
    }
    throw new EmbedError(`Voyage failed after ${this.maxAttempts} attempts: ${lastError}`);
  }

  private async backoff(attempt: number, retryAfter: string | null): Promise<void> {
    if (attempt >= this.maxAttempts - 1) return; // no sleep before giving up
    const secs = retryAfter === null ? NaN : Number(retryAfter);
    await this.sleep(Math.min(30000, Number.isFinite(secs) && secs >= 0 ? secs * 1000 : 1000 * 2 ** attempt));
  }
}

async function parseVectors(res: Response, expected: number): Promise<Float32Array[]> {
  const invalid = () => new EmbedError('Voyage returned an invalid response');
  let data: unknown;
  try {
    data = ((await res.json()) as { data?: unknown } | null)?.data;
  } catch {
    throw invalid();
  }
  if (!Array.isArray(data) || data.length !== expected) throw invalid();
  try {
    return (data as { embedding: number[]; index: number }[])
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((d) => {
        if (!Array.isArray(d.embedding)) throw invalid();
        return Float32Array.from(d.embedding);
      });
  } catch (err) {
    throw err instanceof EmbedError ? err : invalid();
  }
}

function detail(text: string): string {
  try {
    const d = (JSON.parse(text) as { detail?: unknown }).detail;
    if (typeof d === 'string') return d;
  } catch {
    /* not JSON */
  }
  return text.slice(0, 200);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
