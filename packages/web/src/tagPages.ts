/**
 * A tag's precomputed snip list as the mirror exporter writes it, newest first
 * (packages/core/src/mirror.ts, "tags"). A small tag carries its whole list in
 * `snips`. A big one carries only its first page there, its full length in
 * `count`, and the files holding the remaining pages, in order, in `pages`;
 * every page but the last holds exactly `snips.length` entries.
 */
export interface TagBundle<T> {
  snips: T[];
  total: number;
  count?: number;
  pages?: string[];
}

/** The fields the live query orders by: episode date, then position in the episode. */
interface Ordered {
  lastSnipDate?: string | null;
}

/**
 * The first `limit` snips of a tag, newest or oldest first, loading only the
 * page files that hold them. Matches the live query (core tagSnips): it orders
 * by episode date, newest or oldest first, and always by position within the
 * episode, so oldest-first is NOT the plain reverse of the stored list. Each run
 * of equal dates keeps its stored order; only the runs are reversed.
 */
export async function tagSlice<T extends Ordered>(
  bundle: TagBundle<T>,
  order: "asc" | "desc",
  limit: number,
  load: (file: string) => Promise<T[] | null>
): Promise<{ snips: T[]; total: number }> {
  const n = bundle.count ?? bundle.snips.length;
  const want = Math.max(0, Math.min(Math.floor(limit), n));
  if (want === 0) return { snips: [], total: bundle.total };
  const size = bundle.snips.length;
  const page = (i: number): Promise<T[]> =>
    i === 0 ? Promise.resolve(bundle.snips) : load(bundle.pages?.[i - 1] ?? "").then((p) => p ?? []);

  if (order === "desc") {
    const last = Math.floor((want - 1) / size);
    const loaded = await Promise.all(Array.from({ length: last + 1 }, (_, i) => page(i)));
    return { snips: loaded.flat().slice(0, want), total: bundle.total };
  }

  // Oldest first: the tail of the stored list, plus the whole date run the cut
  // falls in (its earliest-positioned snips may sit before the cut).
  const lo = n - want;
  let first = Math.floor(lo / size);
  const loaded = await Promise.all(
    Array.from({ length: Math.floor((n - 1) / size) - first + 1 }, (_, k) => page(first + k))
  );
  let window = loaded.flat();
  const dateAt = (i: number) => window[i - first * size]?.lastSnipDate ?? null;
  const cutDate = dateAt(lo);
  while (first > 0 && dateAt(first * size) === cutDate) {
    window = [...(await page(first - 1)), ...window];
    first--;
  }
  let start = lo;
  while (start > first * size && dateAt(start - 1) === cutDate) start--;

  // Reverse the order of the date runs, keeping each run's internal order.
  const runs: T[][] = [];
  for (const s of window.slice(start - first * size)) {
    const run = runs[runs.length - 1];
    if (run && (run[0].lastSnipDate ?? null) === (s.lastSnipDate ?? null)) run.push(s);
    else runs.push([s]);
  }
  return { snips: runs.reverse().flat().slice(0, want), total: bundle.total };
}
