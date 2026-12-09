import { describe, it, expect, vi } from 'vitest';
import { Searcher } from '../src/ai/searcher.js';

const entry = (v: number[], caption = 'c') => ({
  caption,
  tags: [],
  embedding: new Float32Array(v),
  analyzedAt: '2026-01-01T00:00:00Z',
});

function make(entries: Record<string, ReturnType<typeof entry>>, qvec = [1, 0]) {
  const embed = vi.fn(async () => [new Float32Array(qvec)]);
  const searcher = new Searcher({
    embedder: { embed },
    index: { entries: async () => new Map(Object.entries(entries)) },
  });
  return { searcher, embed };
}

describe('Searcher', () => {
  it('ranks by cosine descending and embeds the query once as query', async () => {
    const { searcher, embed } = make({
      'a/low.jpg': entry([0, 1], 'low'),
      'a/high.jpg': entry([1, 0], 'high'),
      'b/mid.jpg': entry([1, 1], 'mid'),
    });
    const hits = await searcher.search('dogs', new Set(['a/low.jpg', 'a/high.jpg', 'b/mid.jpg']));
    expect(hits.map((h) => `${h.album}/${h.file}`)).toEqual(['a/high.jpg', 'b/mid.jpg', 'a/low.jpg']);
    expect(hits[0]).toMatchObject({ album: 'a', file: 'high.jpg', caption: 'high' });
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed).toHaveBeenCalledWith(['dogs'], 'query');
  });

  it('splits sub-album keys at the last slash', async () => {
    const { searcher } = make({ 'A/2024/x.jpg': entry([1, 0]) });
    expect(await searcher.search('x', new Set(['A/2024/x.jpg']))).toMatchObject([{ album: 'A/2024', file: 'x.jpg' }]);
  });

  it('never returns entries outside candidates, even when they score highest', async () => {
    const { searcher } = make({
      'a/best.jpg': entry([1, 0]),
      'a/ok.jpg': entry([1, 1]),
    });
    const hits = await searcher.search('x', new Set(['a/ok.jpg', 'a/unindexed.jpg']));
    expect(hits.map((h) => h.file)).toEqual(['ok.jpg']);
  });

  it('respects limit', async () => {
    const { searcher } = make({
      'a/1.jpg': entry([1, 0]),
      'a/2.jpg': entry([1, 1]),
      'a/3.jpg': entry([0, 1]),
    });
    const all = new Set(['a/1.jpg', 'a/2.jpg', 'a/3.jpg']);
    expect(await searcher.search('x', all, 2)).toHaveLength(2);
  });

  it('returns [] for whitespace-only query without calling the embedder', async () => {
    const { searcher, embed } = make({ 'a/1.jpg': entry([1, 0]) });
    expect(await searcher.search('   \n', new Set(['a/1.jpg']))).toEqual([]);
    expect(embed).not.toHaveBeenCalled();
  });
});
