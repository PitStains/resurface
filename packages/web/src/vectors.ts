import { mirrorManifest } from "./manifest.ts";

/**
 * The int8-quantised snip vectors, dequantised once into a Float32Array for the
 * in-browser nearest-neighbour scan (Phase B2). Row order matches ids.json, and
 * the scan is the same brute force the app uses — a few tens of ms at ~40k.
 */

export interface VectorSet {
  ids: string[];
  data: Float32Array;
  dim: number;
}

export interface Neighbor {
  id: string;
  score: number;
}

let loaded: Promise<VectorSet | null> | null = null;

/** Fetch and dequantise the vectors once; null when the mirror has none. */
export function loadVectors(): Promise<VectorSet | null> {
  return (loaded ??= (async () => {
    const { vectors } = await mirrorManifest();
    if (!vectors) return null;
    // The rows are split across part files (Pages caps a file at 25 MiB); fetch
    // them in parallel and lay them end to end, in order.
    const [idsRes, ...partRes] = await Promise.all([
      fetch("/data/vectors/ids.json"),
      ...vectors.files.map((f) => fetch(`/data/vectors/${f}`)),
    ]);
    if (!idsRes.ok || partRes.some((r) => !r.ok)) return null;
    const parts = await Promise.all(partRes.map(async (r) => new Uint8Array(await r.arrayBuffer())));
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      bytes.set(p, at);
      at += p.length;
    }
    const ids = (await idsRes.json()) as string[];
    const { dim, scale } = vectors;
    if (bytes.length !== ids.length * dim) return null;
    const data = new Float32Array(ids.length * dim);
    for (let i = 0; i < data.length; i++) {
      // Stored as a signed int8 in an unsigned byte; recover the sign, then
      // dequantise. The unit-norm vectors quantise cleanly, so the tiny norm
      // drift this introduces does not affect ranking.
      const b = bytes[i];
      data[i] = (b < 128 ? b : b - 256) * scale;
    }
    return { ids, data, dim };
  })());
}

export async function vectorsAvailable(): Promise<boolean> {
  return (await loadVectors()) !== null;
}

/** Index of a snip id in the vector set, or -1. */
function indexOf(vs: VectorSet, id: string): number {
  return vs.ids.indexOf(id);
}

/** The stored vector for a snip, or null. */
export function vectorFor(vs: VectorSet, id: string): Float32Array | null {
  const i = indexOf(vs, id);
  return i < 0 ? null : vs.data.subarray(i * vs.dim, (i + 1) * vs.dim);
}

/** Top-k nearest snips to a query vector — the exact brute force of core nearest(). */
export function nearest(vs: VectorSet, vec: Float32Array, k: number, exclude: Set<string> = new Set()): Neighbor[] {
  const best: Neighbor[] = [];
  let worst = -Infinity;
  for (let i = 0; i < vs.ids.length; i++) {
    if (exclude.has(vs.ids[i])) continue;
    let sum = 0;
    const off = i * vs.dim;
    for (let d = 0; d < vs.dim; d++) sum += vec[d] * vs.data[off + d];
    if (best.length < k || sum > worst) {
      best.push({ id: vs.ids[i], score: sum });
      best.sort((a, b) => b.score - a.score);
      if (best.length > k) best.pop();
      worst = best[best.length - 1].score;
    }
  }
  return best;
}
