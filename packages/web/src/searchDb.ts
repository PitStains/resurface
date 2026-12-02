import { createDbWorker } from "sql.js-httpvfs";
import workerUrl from "sql.js-httpvfs/dist/sqlite.worker.js?url";
import wasmUrl from "sql.js-httpvfs/dist/sql-wasm.wasm?url";
import { mirrorManifest, type MirrorDbInfo } from "./manifest.ts";
import type { SearchHit, TagCount } from "./api.ts";

/** Core search result (the facets are added by the router, as on the server). */
export interface CoreSearchResult {
  hits: SearchHit[];
  total: number;
  tookMs: number;
  query: string;
}

/**
 * Keyword search in the browser (Phase B1), over the slim export DB. sql.js-httpvfs
 * runs SQLite-WASM (FTS5 compiled in) and fetches only the DB pages a query
 * touches via HTTP range requests, so the 300+ MiB database never downloads whole.
 *
 * The SQL below is ported VERBATIM from packages/core/src/search.ts — the same
 * MATCH expression, the same `bm25(snips_fts, 4.0, 2.0, 2.0, 1.0)` weights, the
 * same star boost and the same snippet() call — so keyword results and their
 * ranking are identical to the live app. Keep the two in lockstep.
 */

// ---- SQL/text helpers, mirrored from core (search.ts + tags.ts) --------------

export interface SearchFilters {
  show?: string;
  from?: string;
  to?: string;
  starredOnly?: boolean;
  hasQuote?: boolean;
  tags?: string[];
  tagMode?: "any" | "all";
  kind?: "auto" | "manual";
  sort?: "relevance" | "newest" | "oldest";
  limit?: number;
  offset?: number;
}

/** tags.ts normalizeTagKey: trim, drop leading #, collapse whitespace, lowercase. */
function normalizeTagKey(raw: string): string {
  return raw.replace(/^\s*#+/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** tags.ts parseTags: safe parse of the raw tags_json column. */
function parseTags(json: string | null): string[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

/** search.ts buildMatchQuery. */
function buildMatchQuery(q: string): string | null {
  const endsWithSpace = /\s$/.test(q);
  const tokens = q
    .split(/\s+/)
    .map((t) => t.replace(/["*^]/g, "").trim())
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens
    .map((t, i) => (i === tokens.length - 1 && !endsWithSpace ? `"${t}" *` : `"${t}"`))
    .join(" ");
}

/** search.ts extractTagTerms. */
function extractTagTerms(q: string): { text: string; tags: string[] } {
  const tags: string[] = [];
  const text = q.replace(/(?:^|\s)tag:(?:"([^"]*)"|'([^']*)'|(\S+))/gi, (_m, dq, sq, bare) => {
    const key = normalizeTagKey(dq ?? sq ?? bare ?? "");
    if (key) tags.push(key);
    return " ";
  });
  return { text, tags };
}

/** search.ts BOOST_SQL. */
const BOOST_SQL = `
  MIN(2.0,
    (CASE WHEN s.favorited = 1 OR fs.entity_id IS NOT NULL THEN 1.5 ELSE 1.0 END) *
    (CASE WHEN fe.entity_id IS NOT NULL THEN 1.25 ELSE 1.0 END) *
    (CASE WHEN fsh.entity_id IS NOT NULL THEN 1.1 ELSE 1.0 END))`;

/** search.ts tagWhere. */
function tagWhere(tags: string[], mode: "any" | "all" | undefined, params: (string | number)[]): string {
  const keys = [...new Set(tags.map(normalizeTagKey).filter(Boolean))];
  if (keys.length === 0) return "";
  const inList = keys.map(() => "?").join(", ");
  params.push(...keys);
  if (mode === "all") {
    params.push(keys.length);
    return `(SELECT COUNT(DISTINCT t.key) FROM snip_tags st JOIN tags t ON t.id = st.tag_id
             WHERE st.snip_id = s.id AND t.key IN (${inList})) = ?`;
  }
  return `EXISTS (SELECT 1 FROM snip_tags st JOIN tags t ON t.id = st.tag_id
           WHERE st.snip_id = s.id AND t.key IN (${inList}))`;
}

/** search.ts buildQuery. */
function buildQuery(q: string, filters: SearchFilters) {
  const { text, tags: inlineTags } = extractTagTerms(q);
  const tags = [...(filters.tags ?? []), ...inlineTags];
  const match = buildMatchQuery(text);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (match) {
    where.push("snips_fts MATCH ?");
    params.push(match);
  }
  if (filters.show) {
    where.push("sh.id = ?");
    params.push(filters.show);
  }
  if (filters.from) {
    where.push("e.last_snip_date >= ?");
    params.push(filters.from);
  }
  if (filters.to) {
    where.push("e.last_snip_date <= ?");
    params.push(filters.to);
  }
  if (filters.hasQuote) where.push("s.quote_text IS NOT NULL");
  if (filters.kind) {
    where.push("s.kind = ?");
    params.push(filters.kind);
  }
  if (filters.starredOnly)
    where.push(
      "(s.favorited = 1 OR fs.entity_id IS NOT NULL OR fe.entity_id IS NOT NULL OR fsh.entity_id IS NOT NULL)"
    );
  const tagClause = tagWhere(tags, filters.tagMode, params);
  if (tagClause) where.push(tagClause);

  const joins = `
    FROM ${match ? "snips_fts JOIN snips s ON s.rowid = snips_fts.rowid" : "snips s"}
    JOIN episodes e ON e.id = s.episode_id
    JOIN shows sh ON sh.id = e.show_id
    LEFT JOIN bookmarks fs ON fs.entity_type = 'snip' AND fs.entity_id = s.id
    LEFT JOIN bookmarks fe ON fe.entity_type = 'episode' AND fe.entity_id = e.id
    LEFT JOIN bookmarks fsh ON fsh.entity_type = 'show' AND fsh.entity_id = sh.id
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`;
  return { joins, params, match, tags, hasFilter: where.length > 0 };
}

// ---- the sql.js-httpvfs worker ----------------------------------------------

type Rows = Record<string, unknown>[];
interface DbHandle {
  exec: (sql: string, params?: (string | number)[]) => Promise<{ columns: string[]; values: unknown[][] }[]>;
}

let workerPromise: Promise<DbHandle | null> | null = null;

/** Wire up the range-VFS worker from the manifest's chunk metadata (once). */
function getDb(): Promise<DbHandle | null> {
  return (workerPromise ??= (async () => {
    const { db } = await mirrorManifest();
    if (!db) return null;
    const info: MirrorDbInfo = db;
    // "full" mode: one database file, range-served by the site's R2-backed
    // worker at info.url. (Cloudflare Pages static assets can't range-serve, so
    // the DB is NOT a Pages file — it lives in R2, in parts the worker stitches.)
    const worker = await createDbWorker(
      [
        {
          from: "inline",
          config: {
            serverMode: "full",
            url: info.url,
            requestChunkSize: info.requestChunkSize,
          },
        },
      ],
      workerUrl,
      wasmUrl
    );
    return worker.db as unknown as DbHandle;
  })());
}

/** Run a query and map the single result set to row objects. */
async function rows(sql: string, params: (string | number)[]): Promise<Rows> {
  const db = await getDb();
  if (!db) return [];
  const res = await db.exec(sql, params);
  if (res.length === 0) return [];
  const { columns, values } = res[0];
  return values.map((row) => {
    const o: Record<string, unknown> = {};
    columns.forEach((c, i) => (o[c] = row[i]));
    return o;
  });
}

/** True when the slim keyword DB is present in this mirror. */
export async function keywordAvailable(): Promise<boolean> {
  return (await mirrorManifest()).db !== null;
}

function toHit(r: Record<string, unknown>): SearchHit {
  const { tagsJson, ...rest } = r as Record<string, unknown> & { tagsJson: string | null };
  return {
    ...(rest as unknown as Omit<SearchHit, "favorited" | "bookmarkSnip" | "bookmarkEpisode" | "bookmarkShow" | "missingFromVault" | "tags">),
    favorited: !!r.favorited,
    bookmarkSnip: !!r.bookmarkSnip,
    bookmarkEpisode: !!r.bookmarkEpisode,
    bookmarkShow: !!r.bookmarkShow,
    missingFromVault: !!r.missingFromVault,
    tags: parseTags(tagsJson),
  };
}

/** Keyword search — the exact SQL of core searchSnips, run in the browser. */
export async function keywordSearch(q: string, filters: SearchFilters = {}): Promise<CoreSearchResult> {
  const t0 = performance.now();
  const { joins, params, match, hasFilter } = buildQuery(q, filters);
  if (!hasFilter) return { hits: [], total: 0, tookMs: 0, query: q };

  const order =
    filters.sort === "newest" || (!match && filters.sort !== "oldest")
      ? "ORDER BY e.last_snip_date DESC, s.start_sec ASC"
      : filters.sort === "oldest"
        ? "ORDER BY e.last_snip_date ASC, s.start_sec ASC"
        : `ORDER BY bm25(snips_fts, 4.0, 2.0, 2.0, 1.0) * ${BOOST_SQL} ASC`;

  const totalRows = await rows(`SELECT COUNT(*) c ${joins}`, params);
  const total = Number(totalRows[0]?.c ?? 0);

  const hitRows = await rows(
    `SELECT s.id, s.title, s.quote_text AS quoteText, s.quote_attribution AS quoteAttribution,
            s.summary_md AS summaryMd, s.start_sec AS startSec, s.end_sec AS endSec,
            s.share_url AS shareUrl, s.tags_json AS tagsJson,
            ${match ? "snippet(snips_fts, 3, '<mark>', '</mark>', ' … ', 14)" : "NULL"} AS transcriptSnippet,
            e.id AS episodeId, e.title AS episodeTitle, e.last_snip_date AS lastSnipDate,
            sh.id AS showId, sh.title AS showTitle,
            s.favorited AS favorited,
            (fs.entity_id IS NOT NULL) AS bookmarkSnip,
            (fe.entity_id IS NOT NULL) AS bookmarkEpisode,
            (fsh.entity_id IS NOT NULL) AS bookmarkShow,
            s.archived AS missingFromVault
     ${joins} ${order} LIMIT ? OFFSET ?`,
    [...params, filters.limit ?? 25, filters.offset ?? 0]
  );

  return {
    hits: hitRows.map(toHit),
    total,
    tookMs: Math.round((performance.now() - t0) * 10) / 10,
    query: q,
  };
}

/** Tag facet counts for the current result set (core tagFacets, ported). */
export async function tagFacets(q: string, filters: SearchFilters = {}, limit = 20): Promise<TagCount[]> {
  const { joins, params, hasFilter } = buildQuery(q, { ...filters, tags: [], tagMode: undefined });
  if (!hasFilter) return [];
  const facetRows = await rows(
    `SELECT t.key, t.label, COUNT(*) AS count
     FROM snip_tags st JOIN tags t ON t.id = st.tag_id
     WHERE st.snip_id IN (SELECT s.id ${joins})
     GROUP BY t.id ORDER BY count DESC, t.label COLLATE NOCASE LIMIT ?`,
    [...params, limit]
  );
  return facetRows.map((r) => ({ key: String(r.key), label: String(r.label), count: Number(r.count) }));
}

/** Ids of the other snips in the same episode (excluded from related results). */
export async function siblingIds(snipId: string): Promise<string[]> {
  const r = await rows(
    "SELECT id FROM snips WHERE episode_id = (SELECT episode_id FROM snips WHERE id = ?)",
    [snipId]
  );
  return r.map((x) => String(x.id));
}

/** Load full SearchHit rows for a set of ids, preserving order (for semantic/smart). */
export async function hydrateHits(ids: string[]): Promise<SearchHit[]> {
  if (ids.length === 0) return [];
  const inList = ids.map(() => "?").join(",");
  const hitRows = await rows(
    `SELECT s.id, s.title, s.quote_text AS quoteText, s.quote_attribution AS quoteAttribution,
            s.summary_md AS summaryMd, s.start_sec AS startSec, s.end_sec AS endSec,
            s.share_url AS shareUrl, s.tags_json AS tagsJson, NULL AS transcriptSnippet,
            e.id AS episodeId, e.title AS episodeTitle, e.last_snip_date AS lastSnipDate,
            sh.id AS showId, sh.title AS showTitle, s.favorited AS favorited,
            (fs.entity_id IS NOT NULL) AS bookmarkSnip,
            (fe.entity_id IS NOT NULL) AS bookmarkEpisode,
            (fsh.entity_id IS NOT NULL) AS bookmarkShow,
            s.archived AS missingFromVault
     FROM snips s
     JOIN episodes e ON e.id = s.episode_id
     JOIN shows sh ON sh.id = e.show_id
     LEFT JOIN bookmarks fs ON fs.entity_type = 'snip' AND fs.entity_id = s.id
     LEFT JOIN bookmarks fe ON fe.entity_type = 'episode' AND fe.entity_id = e.id
     LEFT JOIN bookmarks fsh ON fsh.entity_type = 'show' AND fsh.entity_id = sh.id
     WHERE s.id IN (${inList})`,
    ids
  );
  const byId = new Map(hitRows.map((r) => [String(r.id), toHit(r)]));
  return ids.map((id) => byId.get(id)).filter((h): h is SearchHit => !!h);
}

/** Restrict candidate ids to those matching the non-text filters (core applyFilters). */
export async function applyFilters(ids: string[], filters: SearchFilters): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const where: string[] = [`s.id IN (${ids.map(() => "?").join(",")})`];
  const params: (string | number)[] = [...ids];
  if (filters.show) {
    where.push("e.show_id = ?");
    params.push(filters.show);
  }
  if (filters.from) {
    where.push("e.last_snip_date >= ?");
    params.push(filters.from);
  }
  if (filters.to) {
    where.push("e.last_snip_date <= ?");
    params.push(filters.to);
  }
  if (filters.hasQuote) where.push("s.quote_text IS NOT NULL");
  if (filters.kind) {
    where.push("s.kind = ?");
    params.push(filters.kind);
  }
  if (filters.starredOnly)
    where.push(
      `(s.favorited = 1 OR EXISTS (SELECT 1 FROM bookmarks b WHERE b.entity_type = 'snip' AND b.entity_id = s.id))`
    );
  const tags = (filters.tags ?? []).filter(Boolean);
  if (tags.length > 0) {
    const keys = [...new Set(tags.map(normalizeTagKey).filter(Boolean))];
    const inList = keys.map(() => "?").join(",");
    params.push(...keys);
    if (filters.tagMode === "all") {
      params.push(keys.length);
      where.push(
        `(SELECT COUNT(DISTINCT t.key) FROM snip_tags st JOIN tags t ON t.id = st.tag_id
          WHERE st.snip_id = s.id AND t.key IN (${inList})) = ?`
      );
    } else {
      where.push(
        `EXISTS (SELECT 1 FROM snip_tags st JOIN tags t ON t.id = st.tag_id
          WHERE st.snip_id = s.id AND t.key IN (${inList}))`
      );
    }
  }
  const idRows = await rows(
    `SELECT s.id FROM snips s JOIN episodes e ON e.id = s.episode_id WHERE ${where.join(" AND ")}`,
    params
  );
  return new Set(idRows.map((r) => String(r.id)));
}
