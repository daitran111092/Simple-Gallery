import { cosine, type Embedder } from './embedder.js';
import type { AiIndex } from './index-store.js';

export type SearchHit = { album: string; file: string; caption: string; score: number };

export class Searcher {
  constructor(private deps: { embedder: Pick<Embedder, 'embed'>; index: Pick<AiIndex, 'entries'> }) {}

  /** Only keys in `candidates` ("album/file") are ranked, by cosine similarity to the query. */
  async search(query: string, candidates: ReadonlySet<string>, limit = 60): Promise<SearchHit[]> {
    const text = query.trim();
    if (!text) return [];
    const [qvec] = await this.deps.embedder.embed([text], 'query');
    if (!qvec) return [];
    const entries = await this.deps.index.entries();
    const hits: SearchHit[] = [];
    for (const key of candidates) {
      const entry = entries.get(key);
      if (!entry) continue;
      const slash = key.indexOf('/');
      hits.push({
        album: key.slice(0, slash),
        file: key.slice(slash + 1),
        caption: entry.caption,
        score: cosine(qvec, entry.embedding),
      });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
