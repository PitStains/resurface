import type { RequestOptions } from "./api.ts";
import { mirrorManifest } from "./manifest.ts";
import { keywordSearch, tagFacets, keywordAvailable, type SearchFilters } from "./searchDb.ts";
import { tagSlice, type TagBundle } from "./tagPages.ts";

/**
 * The read-only static mirror's data layer (docs/static-mirror-plan.md §4.6).
 *
 * In the static build there is no server: `request()` in api.ts routes here, and
 * this answers every path the in-scope pages call from the precomputed JSON and
 * content bundles the exporter wrote (packages/core/src/mirror.ts). It returns a
 * real Response so `api`, `postJson` and `del` keep working unchanged.
 *
 * Phase A is browse; Phase B adds search (keyword via the slim DB, meaning and
 * smart via vectors + the self-hosted model). Anything a hidden write affordance
 * might still fire (a stray bookmark toggle) is answered with a benign no-op so
 * nothing throws.
 */

/**
 * One fetch per data file, cached — a page reload is cheap, a re-render free.
 * `file` is root-relative (e.g. "data/meta.json"); a missing file resolves null.
 */
const cache = new Map<string, Promise<unknown>>();
function loadJson<T>(file: string): Promise<T | null> {
  let hit = cache.get(file) as Promise<T | null> | undefined;
  if (!hit) {
    hit = fetch(`/${file}`)
      .then((r) => (r.ok ? (r.json() as Promise<T>) : null))
      .catch(() => null);
    cache.set(file, hit);
  }
  return hit as Promise<T | null>;
}

/** FNV-1a over the id — must match shardOf() in packages/core/src/mirror.ts. */
function shardOf(id: string, n: number): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return String(h % n);
}

async function fromShard<T>(dir: string, id: string): Promise<T | null> {
  const { shardCount } = await mirrorManifest();
  const bundle = await loadJson<Record<string, T>>(`data/${dir}/${shardOf(id, shardCount)}.json`);
  return bundle?.[id] ?? null;
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const notFound = () => json({ error: "not found in the mirror" }, 404);

function num(v: string | null, dflt: number): number {
  const n = Number(v);
  return v === null || v === "" || !Number.isFinite(n) ? dflt : n;
}

/** Snip previews stored under `{ snips, total }`; slice to the requested page. */
function page(bundle: { snips: unknown[]; total: number } | null, limit: number) {
  if (!bundle) return { snips: [], total: 0 };
  return { snips: bundle.snips.slice(0, limit), total: bundle.total };
}

export async function staticRequest(path: string, opts: RequestOptions = {}): Promise<Response> {
  const method = (opts.method ?? "GET").toUpperCase();
  const url = new URL(path, window.location.origin);
  const p = url.pathname;
  const q = url.searchParams;

  // Writes have no meaning in a read-only mirror. The UI hides them, but if one
  // ever fires it gets a harmless success instead of a network error.
  if (method !== "GET") return json({ ok: true });

  // --- search (Phase B) ----------------------------------------------------
  if (p === "/api/search") return json(await runSearch(q));

  // --- app shell -----------------------------------------------------------
  if (p === "/api/meta") return json((await loadJson("data/meta.json")) ?? {});
  if (p === "/api/changelog") return json((await loadJson("data/changelog.json")) ?? []);
  if (p === "/api/bookmarks")
    return json((await loadJson("data/bookmarks.json")) ?? { show: [], episode: [], snip: [] });

  // --- dashboard stats -----------------------------------------------------
  const period = q.get("period") ?? "month";
  if (p === "/api/stats/overview") return json((await loadJson(`data/overview-${period}.json`)) ?? null);
  if (p === "/api/stats/shows") return json((await loadJson(`data/shows-stats-${period}.json`)) ?? []);
  if (p === "/api/stats/activity") {
    const bucket = q.get("bucket") === "week" ? "week" : "day";
    return json((await loadJson(`data/activity-${period}-${bucket}.json`)) ?? []);
  }
  if (p === "/api/stats/calendar")
    return json((await loadJson(`data/calendar-${num(q.get("year"), 0)}.json`)) ?? []);
  if (p === "/api/stats/tags") {
    const tags = (await loadJson<unknown[]>(`data/toptags-${period}.json`)) ?? [];
    return json(tags.slice(0, num(q.get("limit"), 12)));
  }
  if (p === "/api/stats/wrapped") {
    const year = num(q.get("year"), new Date().getFullYear());
    const month = q.get("month");
    if (month) {
      const mm = String(num(month, 1)).padStart(2, "0");
      const byMonth = await loadJson(`data/wrapped-${year}-${mm}.json`);
      if (byMonth) return json(byMonth);
    }
    return json((await loadJson(`data/wrapped-${year}.json`)) ?? notFoundWrapped(year));
  }

  // --- library -------------------------------------------------------------
  if (p === "/api/shows") return json((await loadJson("data/shows.json")) ?? []);
  if (p === "/api/history") return json((await loadJson("data/history.json")) ?? []);
  let m = p.match(/^\/api\/shows\/([^/]+)$/);
  if (m) {
    const shows = await loadJson<Record<string, unknown>>("data/show-detail.json");
    const show = shows?.[decodeURIComponent(m[1])];
    return show ? json(show) : notFound();
  }
  m = p.match(/^\/api\/episodes\/([^/]+)$/);
  if (m) {
    const ep = await fromShard("episodes", decodeURIComponent(m[1]));
    return ep ? json(ep) : notFound();
  }
  if (p === "/api/recent") {
    const recent = (await loadJson<unknown[]>("data/recent.json")) ?? [];
    return json(recent.slice(0, num(q.get("limit"), 8)));
  }

  // --- snips (read-in-place + map hover) -----------------------------------
  m = p.match(/^\/api\/snips\/([^/]+)\/full$/);
  if (m) {
    const snip = await fromShard(`snips`, decodeURIComponent(m[1]));
    return snip ? json(snip) : notFound();
  }
  m = p.match(/^\/api\/snips\/([^/]+)\/hydrate$/);
  if (m) {
    const snip = await fromShard("snips", decodeURIComponent(m[1]));
    return json(snip ? [snip] : []);
  }
  // Similar snips: vector neighbours (no model needed), loaded lazily so browse
  // never pays for the vectors. Per-snip categories aren't in the mirror.
  m = p.match(/^\/api\/snips\/([^/]+)\/related$/);
  if (m) {
    const { vectors } = await mirrorManifest();
    if (!vectors) return json([]);
    const { related } = await import("./webRelated.ts");
    return json(await related(decodeURIComponent(m[1]), num(q.get("k"), 6)));
  }
  if (/^\/api\/snips\/[^/]+\/categories$/.test(p)) return json([]);

  // --- categories ----------------------------------------------------------
  if (p === "/api/categories") return json((await loadJson("data/categories.json")) ?? []);
  if (p === "/api/categories/status")
    return json((await loadJson("data/categories-status.json")) ?? { categories: 0, assigned: 0, uncategorized: 0 });
  m = p.match(/^\/api\/categories\/([^/]+)\/snips$/);
  if (m) {
    const bundle = await fromShard<{ snips: unknown[]; total: number }>("category-snips", m[1]);
    return json(page(bundle, num(q.get("limit"), 25)));
  }

  // --- topics + map --------------------------------------------------------
  if (p === "/api/topics") return json((await loadJson("data/topics.json")) ?? []);
  if (p === "/api/topics/status")
    return json((await loadJson("data/topics-status.json")) ?? idleTopicsStatus());
  m = p.match(/^\/api\/topics\/([^/]+)\/snips$/);
  if (m) {
    const bundle = await fromShard<{ snips: unknown[]; total: number }>("topic-snips", m[1]);
    return json(page(bundle, num(q.get("limit"), 25)));
  }
  if (p === "/api/map") return json((await loadJson("data/map.json")) ?? []);

  // --- tags ----------------------------------------------------------------
  if (p === "/api/tags")
    return json((await loadJson(q.get("retired") === "1" ? "data/tags-all.json" : "data/tags.json")) ?? []);
  m = p.match(/^\/api\/tags\/([^/]+)\/snips$/);
  if (m) {
    const key = decodeURIComponent(m[1]).toLowerCase();
    const bundle = await fromShard<TagBundle<{ lastSnipDate: string | null }>>("tag-snips", key);
    if (!bundle) return json({ snips: [], total: 0 });
    // Stored newest-first; a big tag's later pages are separate files, fetched
    // only once "Show more" (or oldest-first) reaches them.
    const order = q.get("order") === "asc" ? "asc" : "desc";
    return json(await tagSlice(bundle, order, num(q.get("limit"), 50), (f) => loadJson(f)));
  }

  // --- mentions ------------------------------------------------------------
  if (p === "/api/books") return json((await loadJson("data/books.json")) ?? []);
  m = p.match(/^\/api\/books\/([^/]+)\/episodes$/);
  if (m) {
    const eps = await loadJson<Record<string, unknown[]>>("data/book-episodes.json");
    return json(eps?.[decodeURIComponent(m[1])] ?? []);
  }
  if (p === "/api/people") return json((await loadJson("data/people.json")) ?? []);
  m = p.match(/^\/api\/people\/([^/]+)\/episodes$/);
  if (m) {
    const eps = await loadJson<Record<string, unknown[]>>("data/person-episodes.json");
    return json(eps?.[decodeURIComponent(m[1])] ?? []);
  }

  // --- starred -------------------------------------------------------------
  if (p === "/api/favorites/timeline" || p === "/api/bookmarks/timeline") {
    const file = p === "/api/favorites/timeline" ? "data/favorites-timeline.json" : "data/bookmarks-timeline.json";
    let entries = ((await loadJson<{ type: string }[]>(file)) ?? []).slice();
    const type = q.get("type");
    if (type) entries = entries.filter((e) => e.type === type);
    if (q.get("order") === "asc") entries = entries.reverse();
    return json(entries);
  }

  // --- maintenance status endpoints (panels are hidden, but stay safe) -----
  if (p === "/api/embeddings/status") return json((await loadJson("data/embeddings-status.json")) ?? {});
  // Saved searches are a write feature; the mirror has none.
  if (p === "/api/saved-searches") return json([]);

  return notFound();
}

/** Parse the search filter query params, mirroring the server's filtersFrom. */
function filtersFromQuery(q: URLSearchParams): SearchFilters {
  const kind = q.get("kind");
  return {
    show: q.get("show") || undefined,
    from: q.get("from") || undefined,
    to: q.get("to") || undefined,
    starredOnly: q.get("starred") === "1" || q.get("favorites") === "1",
    hasQuote: q.get("hasQuote") === "1",
    tags: (q.get("tags") ?? "").split(",").map((t) => t.trim()).filter(Boolean),
    tagMode: q.get("tagMode") === "all" ? "all" : "any",
    kind: kind === "auto" || kind === "manual" ? kind : undefined,
    sort: (q.get("sort") as SearchFilters["sort"]) ?? "relevance",
    limit: Math.min(500, Math.max(1, num(q.get("limit"), 25))),
    offset: Math.max(0, num(q.get("offset"), 0)),
  };
}

/**
 * Run a search against the mirror. Keyword always works from the slim DB; the
 * meaning and smart modes need the vectors + model, and fall back to keyword
 * when those are absent — exactly as the server falls back to keyword while its
 * index is unbuilt. The result shape matches /api/search.
 */
async function runSearch(q: URLSearchParams) {
  const query = q.get("q") ?? "";
  const filters = filtersFromQuery(q);
  const mode = q.get("mode") ?? "keyword";
  const empty = { hits: [], total: 0, tookMs: 0, query, facets: [], mode: "keyword", keywordTotal: 0, indexed: 0, indexTotal: 0 };
  if (!(await keywordAvailable())) return empty;

  const status = await loadJson<{ embedded: number; total: number }>("data/embeddings-status.json");
  const indexed = status?.embedded ?? 0;
  const indexTotal = status?.total ?? 0;
  const facets = q.get("facets") === "0" ? [] : await tagFacets(query, filters);

  // Meaning/smart pull in the vectors and the model, so the module is imported
  // lazily — only the first such query pays for it. Any failure falls back to
  // keyword, matching the server.
  if (mode !== "keyword" && indexed > 0 && query.trim()) {
    try {
      const semantic = await import("./semantic.ts");
      const result =
        mode === "semantic"
          ? await semantic.meaningSearch(query, filters, filters.limit ?? 25)
          : await semantic.smartSearch(query, filters);
      return { ...result, facets, mode, indexed, indexTotal };
    } catch (err) {
      console.error("[mirror] meaning search failed, falling back to keyword:", err);
    }
  }
  const keyword = await keywordSearch(query, filters);
  return { ...keyword, keywordTotal: keyword.total, facets, mode: "keyword", indexed, indexTotal };
}

/** An empty Wrapped for a year the exporter never wrote (belt and braces). */
function notFoundWrapped(year: number) {
  return {
    year,
    month: null,
    episodes: 0,
    snips: 0,
    shows: 0,
    estimatedSec: 0,
    snipSec: 0,
    activeDays: 0,
    quotes: 0,
    favorites: 0,
    topShows: [],
    totalShows: 0,
    favoriteShows: [],
    biggestMonths: [],
    longestEpisodes: [],
    mostSnippedEpisodes: [],
    densestEpisodes: [],
    densityLeaders: [],
    newShows: [],
    oneAndDone: [],
    busiestDays: [],
    longestStreak: 0,
    months: [],
    weekdays: [],
    durationBuckets: [],
    topTags: [],
    books: 0,
    guests: 0,
    previous: null,
  };
}

function idleTopicsStatus() {
  return {
    clusters: 0,
    placed: 0,
    vectors: 0,
    job: { running: false, phase: null, done: 0, total: 0, finishedAt: null, error: null },
  };
}
