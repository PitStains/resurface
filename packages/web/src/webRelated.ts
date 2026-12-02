import { loadVectors, nearest, vectorFor } from "./vectors.ts";
import { hydrateHits, siblingIds } from "./searchDb.ts";
import type { RelatedSnip } from "./api.ts";

/**
 * "Similar snips" in the browser (Phase B2), ported from core relatedSnips. Uses
 * the snip's own stored vector — no query embedding, so this needs the vectors
 * but not the model. Same-episode siblings are excluded, as on the server.
 *
 * Loaded lazily by staticApi (only when a reader opens a "Similar snips" panel),
 * so it never weighs on browse or keyword sessions.
 */
export async function related(snipId: string, k = 6): Promise<RelatedSnip[]> {
  const vs = await loadVectors();
  if (!vs) return [];
  const vec = vectorFor(vs, snipId);
  if (!vec) return [];
  const exclude = new Set(await siblingIds(snipId));
  const neighbors = nearest(vs, vec, k, exclude);
  const hits = await hydrateHits(neighbors.map((n) => n.id));
  const scores = new Map(neighbors.map((n) => [n.id, n.score]));
  return hits.map((h) => ({ ...h, score: +(scores.get(h.id) ?? 0).toFixed(3) }));
}
