import { embedQuery } from "./embed.ts";
import { loadVectors, nearest, type Neighbor } from "./vectors.ts";
import {
  keywordSearch,
  hydrateHits,
  applyFilters,
  type SearchFilters,
  type CoreSearchResult,
} from "./searchDb.ts";

/**
 * Meaning and smart search in the browser (Phase B2), ported verbatim from
 * packages/core/src/related.ts so the fused order matches the server:
 *  - Meaning: embed the query with the self-hosted model, scan the vectors, then
 *    restrict to the non-text filters with the same SQL the server runs.
 *  - Smart: reciprocal-rank fusion (k=60) of the keyword and meaning rankings
 *    with the ⭐/🔖 favorite boost.
 *
 * This module pulls in the model + ONNX runtime, so staticApi imports it lazily —
 * only the first meaning/smart query pays for it; keyword-only sessions never do.
 */

export type SearchWithKeywordTotal = CoreSearchResult & { keywordTotal: number };

/** related.ts semanticSearch. */
export async function meaningSearch(q: string, filters: SearchFilters = {}, limit = 25): Promise<SearchWithKeywordTotal> {
  const t0 = performance.now();
  const lim = filters.limit ?? limit;
  const vs = await loadVectors();
  if (!q.trim() || !vs) return { hits: [], total: 0, tookMs: 0, query: q, keywordTotal: 0 };
  const vec = await embedQuery(q);
  const pool = Math.max(lim * 4, 100);
  const neighbors = nearest(vs, vec, pool);
  const allowed = await applyFilters(
    neighbors.map((n) => n.id),
    filters
  );
  const matching = neighbors.filter((n) => allowed.has(n.id));
  const hits = await hydrateHits(matching.slice(0, lim).map((n) => n.id));
  const keywordTotal = (await keywordSearch(q, { ...filters, limit: 1, offset: 0 })).total;
  return {
    hits,
    total: matching.length,
    keywordTotal,
    tookMs: Math.round((performance.now() - t0) * 10) / 10,
    query: q,
  };
}

/** Reciprocal-rank-fusion constant; 60 is the value from the original paper. */
const RRF_K = 60;

/** related.ts hybridSearch. */
export async function smartSearch(q: string, filters: SearchFilters = {}): Promise<SearchWithKeywordTotal> {
  const t0 = performance.now();
  const limit = filters.limit ?? 25;
  const offset = filters.offset ?? 0;
  const pool = Math.max(100, (limit + offset) * 4);

  const keyword = await keywordSearch(q, { ...filters, limit: pool, offset: 0, sort: "relevance" });
  let semantic: Neighbor[] = [];
  const vs = await loadVectors();
  if (q.trim() && vs) {
    const vec = await embedQuery(q);
    const neighbors = nearest(vs, vec, pool);
    const allowed = await applyFilters(
      neighbors.map((n) => n.id),
      filters
    );
    semantic = neighbors.filter((n) => allowed.has(n.id));
  }

  const scores = new Map<string, number>();
  keyword.hits.forEach((h, i) => scores.set(h.id, (scores.get(h.id) ?? 0) + 1 / (RRF_K + i + 1)));
  semantic.forEach((n, i) => scores.set(n.id, (scores.get(n.id) ?? 0) + 1 / (RRF_K + i + 1)));

  const starred = new Map(keyword.hits.map((h) => [h.id, h.favorited || h.bookmarkSnip]));
  const ranked = [...scores.entries()]
    .map(([id, score]) => ({ id, score: score * (starred.get(id) ? 1.15 : 1) }))
    .sort((a, b) => b.score - a.score);

  const page = ranked.slice(offset, offset + limit).map((r) => r.id);
  return {
    hits: await hydrateHits(page),
    total: ranked.length,
    keywordTotal: keyword.total,
    tookMs: Math.round((performance.now() - t0) * 10) / 10,
    query: q,
  };
}
