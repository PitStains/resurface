import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join } from "node:path";
import { EMBED_MODEL, embedStatus } from "./embeddings.ts";
import {
  getActivity,
  getCalendar,
  getOverview,
  getShowStats,
  getWrapped,
  periodRange,
  type Period,
} from "./stats.ts";
import { getEpisode, getRecent, getShow, listenHistory, listShows } from "./library.ts";
import { hydrateSnips } from "./related.ts";
import { listBookmarks, snipdFavoritesTimeline, bookmarksTimeline } from "./favorites.ts";
import { listTags, tagSnips, topTags, parseTags } from "./tags.ts";
import { listBooks, bookEpisodes, listPeople, personEpisodes } from "./mentions.ts";
import { listCategories, categoriesStatus, categorySnips } from "./categories.ts";
import { listTopics, mapPoints, topicsStatus, topicSnips } from "./clusters.ts";

/**
 * Read-only static mirror exporter (docs/static-mirror-plan.md §4).
 *
 * Pure over an open, read-only database: it never writes to the vault or the
 * live DB, only reads it and emits a folder the static web build (VITE_TARGET=
 * static) serves with no server behind it.
 *
 * - Phase A: precomputed JSON + per-episode/per-snip content bundles for browse,
 *   stats, Wrapped, the map, and read-in-place transcripts.
 * - Phase B1: a slim SQLite export (read tables + the FTS5 index, no heavy stored
 *   text) stored in R2 as a few large parts, range-served by the site's worker and
 *   queried in the browser with sql.js-httpvfs so keyword search runs the *same*
 *   SQL as the server.
 * - Phase B2: int8-quantised snip vectors + the self-hosted embedding model, for
 *   in-browser meaning and smart search.
 */

/**
 * How many buckets the big by-id collections (episodes, snips) are sharded into.
 * Cloudflare Pages caps a deployment at 20,000 files and 25 MiB each, so content
 * is NEVER one file per snip; a fixed bucket count keeps the file count bounded
 * whatever the library size. The client recomputes the same bucket from the id,
 * so the modulus travels in the manifest and both sides must agree on the hash.
 */
export const SHARD_COUNT = 256;

/** FNV-1a over the id, mod n. Must match the copy in packages/web/src/staticApi.ts. */
export function shardOf(id: string, n: number = SHARD_COUNT): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return String(h % n);
}

/** Cap on how many snips a topic/category/tag preview file carries. */
const PREVIEW_CAP = 50;

/**
 * How the browser reaches the keyword-search DB. It is one SQLite database served
 * by the site's worker, which reads byte ranges out of R2 — because Cloudflare
 * Pages static assets do NOT support HTTP range requests (they return 200, no
 * Accept-Ranges), which sql.js-httpvfs needs. R2 does, so the DB lives there and
 * the worker (same Access-gated hostname) range-serves it. See `_worker.js`
 * written below and INSTALL.md for the one-time R2 setup.
 *
 * In R2 the DB is stored as several part objects, because wrangler refuses to
 * upload one object over 300 MiB. The worker stitches them back together, so the
 * browser still sees one file.
 */
export interface MirrorDbInfo {
  /** sql.js-httpvfs serverMode: one file, range-served (the parts are invisible to it). */
  serverMode: "full";
  /** Same-origin route the worker serves the DB from, versioned per build so no cached range outlives it. */
  url: string;
  /** R2 object keys of the parts, in byte order; each is a file under `r2/` in the build. */
  parts: string[];
  /** Bytes in every part but the last. */
  partBytes: number;
  /** Total bytes of the database (informational; the client also learns it live). */
  databaseLengthBytes: number;
  /** Range-request granularity == the database page size. */
  requestChunkSize: number;
}

/** How the quantised vectors were written, for the browser's nearest-neighbour scan. */
export interface MirrorVectorsInfo {
  count: number;
  dim: number;
  /** Dequantisation: float ~= int8 * scale. */
  scale: number;
  /**
   * The int8 rows, split across files under data/vectors/ (each under Pages' 25
   * MiB cap), in row order; concatenated they line up with ids.json.
   */
  files: string[];
}

export interface MirrorManifest {
  version: string;
  buildTime: string;
  schemaVersion: string;
  migrations: number;
  model: string;
  shardCount: number;
  vectorsBuilt: boolean;
  /** Present once the Phase B1 slim DB is built. */
  db: MirrorDbInfo | null;
  /** Present once Phase B2 vectors are exported. */
  vectors: MirrorVectorsInfo | null;
  /** Whether the self-hosted embedding model was copied in (needed for meaning). */
  modelBundled: boolean;
  counts: {
    shows: number;
    episodes: number;
    snips: number;
    favorites: number;
    bookmarks: number;
    tags: number;
    books: number;
    people: number;
    categories: number;
    topics: number;
  };
  years: number[];
}

export interface ExportOptions {
  /** App version stamped into the manifest and served as /api/meta. */
  version?: string;
  /** Path to CHANGELOG.json, copied so "What's new" works offline. */
  changelogPath?: string;
  /** Build date the dashboard's "past week/month/year" windows are relative to. */
  today?: string;
  /**
   * The transformers.js model cache (%LOCALAPPDATA%\Resurface\models). When set
   * and present, the embedding model is copied in so meaning search self-hosts
   * with no external calls. Omitted (or missing) leaves the model out; meaning
   * search then stays disabled in the mirror.
   */
  modelDir?: string;
  /** Size of each R2 part of the search DB (tests shrink it to force several parts). */
  dbPartBytes?: number;
  /** Snips per tag page file (tests shrink it to force paging). */
  tagPageSize?: number;
  /** Size of each vectors part file (tests shrink it to force several parts). */
  vectorPartBytes?: number;
}

/**
 * Snips per page of a large tag's list. A tag's whole list used to sit in its
 * shard file, and the biggest tag alone outgrew Pages' 25 MiB per-file cap
 * (27.7 MiB at 57.7k snips). The first page stays in the shard; the rest go to
 * their own files, which the client fetches only when "Show more" reaches them.
 * A preview carries the snip's summary, so 200 of them is about 2 MiB (1,000
 * was ~10 MiB, too much to fetch just to open a tag on a phone).
 */
const TAG_PAGE_SIZE = 200;
/**
 * Vector part size. One vectors.bin reached 24.2 MiB at 57.7k snips, just under
 * the 25 MiB cap; parts keep it under however large the library grows. Parts hold
 * whole rows, so each part is a multiple of the vector dimension.
 */
const VECTOR_PART_BYTES = 16 * 1024 * 1024;

/**
 * Range-request granularity for sql.js-httpvfs; equals the DB page size. Set
 * large (32 KiB) on purpose: the DB is range-read from R2 over the network via a
 * Pages Function, so each page fetch is a full round-trip. Bigger pages mean a
 * full-text query touches far fewer pages and makes far fewer round-trips, which
 * dominates query time over the network (locally, page size barely matters).
 */
const REQUEST_CHUNK_SIZE = 32768;
/** Build folder holding the DB parts bound for R2; the publish step uploads it and never deploys it to Pages. */
export const R2_DIR = "r2";
/**
 * Size of each R2 part of the DB. wrangler uploads at most 300 MiB per object;
 * 128 MiB stays well under that and is a whole number of DB pages.
 */
const DB_PART_BYTES = 128 * 1024 * 1024;
/** Same-origin route the DB is range-served from, and a browser-openable probe. */
const DB_URL = "/mirrordb";

/**
 * A single Cloudflare Pages **advanced-mode** worker (`_worker.js` at the deploy
 * root) — the one entry point for every request, so nothing (static assets, the
 * SPA `_redirects`, auto-routing) can shadow it. It range-serves the search DB
 * out of the `MIRROR_DB` R2 binding (Cloudflare Pages static files can't answer
 * range requests), stitching a range that crosses a part boundary from both
 * parts, and delegates everything else to the static asset server. Protected by
 * the same Access app as the site. It is written per build: the part keys and
 * sizes are baked in, so it always reads the parts uploaded with it.
 *
 * `${DB_URL}/ping` is a diagnostic: open it in a browser to see whether the
 * worker is deployed, the R2 binding exists, and every DB part is present.
 */
function workerSource(info: MirrorDbInfo): string {
  return `// Auto-generated by resurface export:mirror.
const PARTS = ${JSON.stringify(info.parts)};
const PART_BYTES = ${info.partBytes};
const SIZE = ${info.databaseLengthBytes};
const DB_PATH = "${DB_URL}";

/** The R2 reads that cover bytes [offset, offset + length) of the whole DB. */
function reads(offset, length) {
  const out = [];
  for (let pos = offset, end = offset + length; pos < end; ) {
    const i = Math.floor(pos / PART_BYTES);
    const within = pos - i * PART_BYTES;
    const n = Math.min(end - pos, PART_BYTES - within);
    out.push({ key: PARTS[i], offset: within, length: n });
    pos += n;
  }
  return out;
}

/** A body for the range, streamed part after part; null if the first part is missing. */
async function body(bucket, offset, length) {
  const rs = reads(offset, length);
  const get = (r) => bucket.get(r.key, { range: { offset: r.offset, length: r.length } });
  const first = await get(rs[0]);
  if (!first) return null;
  if (rs.length === 1) return first.body;
  const { readable, writable } =
    typeof FixedLengthStream === "function" ? new FixedLengthStream(length) : new TransformStream();
  (async () => {
    let obj = first;
    for (let i = 0; ; i++) {
      const last = i === rs.length - 1;
      await obj.body.pipeTo(writable, { preventClose: !last });
      if (last) break;
      obj = await get(rs[i + 1]);
      if (!obj) throw new Error("db part '" + rs[i + 1].key + "' not found in R2");
    }
  })().catch((e) => writable.abort(e).catch(() => {}));
  return readable;
}

async function serveDb(request, env) {
  const bucket = env.MIRROR_DB;
  if (!bucket) return new Response("R2 binding MIRROR_DB is not configured", { status: 500 });
  const size = SIZE;
  const common = {
    "Accept-Ranges": "bytes",
    "Content-Type": "application/octet-stream",
    "Cache-Control": "public, max-age=31536000, immutable",
  };
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers: { ...common, "Content-Length": String(size) } });
  }
  const range = request.headers.get("range");
  const m = range && /^bytes=(\\d*)-(\\d*)$/.exec(range);
  let offset = 0, length = size;
  if (m) {
    if (m[1] === "" && m[2] !== "") {
      length = Math.min(parseInt(m[2], 10), size);
      offset = size - length;
    } else {
      offset = m[1] === "" ? 0 : parseInt(m[1], 10);
      const last = m[2] === "" ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
      length = last - offset + 1;
    }
    if (!(offset >= 0) || offset >= size || length <= 0) {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
    }
  }
  const b = await body(bucket, offset, length);
  if (!b) return new Response("db part not found in R2 -- re-run the publish", { status: 404 });
  const headers = { ...common, "Content-Length": String(length) };
  if (m) headers["Content-Range"] = "bytes " + offset + "-" + (offset + length - 1) + "/" + size;
  return new Response(b, { status: m ? 206 : 200, headers });
}

async function ping(env) {
  const hasBinding = !!env.MIRROR_DB;
  const parts = {};
  try {
    if (hasBinding) {
      for (const key of PARTS) { const h = await env.MIRROR_DB.head(key); parts[key] = h ? h.size : "MISSING"; }
    }
  } catch (e) { parts.error = "ERROR: " + (e && e.message); }
  return new Response(JSON.stringify({ worker: "ok", MIRROR_DB: hasBinding, expectedBytes: SIZE, parts }, null, 2), {
    headers: { "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === DB_PATH + "/ping") return ping(env);
    if (url.pathname === DB_PATH) return serveDb(request, env);
    // Everything else: static assets + the SPA fallback.
    const res = await env.ASSETS.fetch(request);
    if (res.status === 404 && request.method === "GET") {
      return env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
    }
    return res;
  },
};
`;
}

export interface ExportResult {
  outDir: string;
  files: number;
  bytes: number;
  manifest: MirrorManifest;
}

const PERIODS: Period[] = ["week", "month", "year", "all"];
const BUCKETS = ["day", "week"] as const;

/** A snip with everything a reader or a map hover needs, incl. the full transcript. */
interface MirrorSnip {
  id: string;
  title: string | null;
  quoteText: string | null;
  quoteAttribution: string | null;
  summaryMd: string | null;
  transcriptSnippet: null;
  transcriptMd: string | null;
  kind: string;
  durationSec: number | null;
  startSec: number | null;
  endSec: number | null;
  shareUrl: string | null;
  episodeId: string;
  episodeTitle: string;
  lastSnipDate: string | null;
  showId: string;
  showTitle: string;
  favorited: boolean;
  bookmarkSnip: boolean;
  bookmarkEpisode: boolean;
  bookmarkShow: boolean;
  missingFromVault: boolean;
  tags: string[];
}

/**
 * Every snip in one pass, shaped as both the read-in-place `/full` payload and
 * (as a superset of SearchHit) the map's `/hydrate` payload. One scan instead of
 * tens of thousands of re-prepared per-snip queries.
 */
function allSnips(db: DatabaseSync): MirrorSnip[] {
  const rows = db
    .prepare(
      `SELECT s.id, s.title, s.quote_text AS quoteText, s.quote_attribution AS quoteAttribution,
              s.summary_md AS summaryMd, s.start_sec AS startSec, s.end_sec AS endSec,
              s.share_url AS shareUrl, s.tags_json AS tagsJson,
              s.transcript_md AS transcriptMd, s.kind, s.duration_sec AS durationSec,
              e.id AS episodeId, e.title AS episodeTitle, e.last_snip_date AS lastSnipDate,
              sh.id AS showId, sh.title AS showTitle, s.favorited,
              (fs.entity_id IS NOT NULL) AS bookmarkSnip,
              (fe.entity_id IS NOT NULL) AS bookmarkEpisode,
              (fsh.entity_id IS NOT NULL) AS bookmarkShow,
              s.archived AS missingFromVault
       FROM snips s
       JOIN episodes e ON e.id = s.episode_id
       JOIN shows sh ON sh.id = e.show_id
       LEFT JOIN bookmarks fs ON fs.entity_type = 'snip' AND fs.entity_id = s.id
       LEFT JOIN bookmarks fe ON fe.entity_type = 'episode' AND fe.entity_id = e.id
       LEFT JOIN bookmarks fsh ON fsh.entity_type = 'show' AND fsh.entity_id = sh.id`
    )
    .all() as unknown as (Omit<
    MirrorSnip,
    "favorited" | "bookmarkSnip" | "bookmarkEpisode" | "bookmarkShow" | "missingFromVault" | "tags" | "transcriptSnippet"
  > & {
    favorited: number;
    bookmarkSnip: number;
    bookmarkEpisode: number;
    bookmarkShow: number;
    missingFromVault: number;
    tagsJson: string | null;
  })[];
  return rows.map(({ tagsJson, ...r }) => ({
    ...r,
    transcriptSnippet: null,
    favorited: !!r.favorited,
    bookmarkSnip: !!r.bookmarkSnip,
    bookmarkEpisode: !!r.bookmarkEpisode,
    bookmarkShow: !!r.bookmarkShow,
    missingFromVault: !!r.missingFromVault,
    tags: parseTags(tagsJson),
  }));
}

/** Local calendar date (YYYY-MM-DD) — the vault's date-only fields are local. */
function localToday(): string {
  return new Date().toLocaleDateString("sv-SE");
}

/** Distinct years present in the data, by episode snip date. */
function dataYears(db: DatabaseSync): number[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT substr(last_snip_date, 1, 4) AS y FROM episodes
       WHERE last_snip_date IS NOT NULL AND last_snip_date <> ''`
    )
    .all() as unknown as { y: string }[];
  return rows.map((r) => Number(r.y)).filter((y) => Number.isFinite(y));
}

/**
 * Build the slim keyword-search database and split it into chunk files.
 *
 * The browser runs the *same* search SQL as the server (bm25, snippet, the star
 * boost) over this, so it holds the read tables and the FTS5 index — but not the
 * heavy stored text. The transcript is dropped from `snips` (it lives in the
 * content bundles); the FTS index still tokenizes it, so recall is unchanged.
 * Write-only state (review, saved searches) never comes near it.
 *
 * Built by ATTACHing a fresh file to the open source connection and copying with
 * INSERT ... SELECT (bulk, in-process) — reads main, writes only the new file.
 * The rowid is carried across so `snips.rowid = snips_fts.rowid` still aligns.
 */
export function buildSlimDb(
  db: DatabaseSync,
  outDir: string,
  opts: { buildId?: string; partBytes?: number } = {}
): MirrorDbInfo | null {
  const snipCount = (db.prepare("SELECT COUNT(*) c FROM snips").get() as { c: number }).c;
  if (snipCount === 0) return null;
  const buildId = opts.buildId ?? compactStamp(new Date().toISOString());
  const partBytes = opts.partBytes ?? DB_PART_BYTES;

  // Built as one file under r2/, then split into parts there. None of it is
  // deployed to Pages (Pages caps files at 25 MiB and can't range-serve anyway):
  // the publish step uploads the parts to R2 and removes r2/ before `pages deploy`.
  // Also drop the single mirror.sqlite3 earlier builds left at the root.
  rmSync(join(outDir, "mirror.sqlite3"), { force: true });
  const r2Dir = join(outDir, R2_DIR);
  rmSync(r2Dir, { recursive: true, force: true });
  mkdirSync(r2Dir, { recursive: true });
  const buildPath = join(r2Dir, "build.sqlite3");

  db.exec(`ATTACH DATABASE '${buildPath.replace(/'/g, "''")}' AS slim`);
  try {
    db.exec(`
      CREATE TABLE slim.shows (id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE slim.episodes (id TEXT PRIMARY KEY, show_id TEXT, title TEXT, last_snip_date TEXT);
      CREATE TABLE slim.snips (
        id TEXT PRIMARY KEY, episode_id TEXT, title TEXT, share_url TEXT,
        start_sec INTEGER, end_sec INTEGER, summary_md TEXT, quote_text TEXT,
        quote_attribution TEXT, favorited INTEGER, tags_json TEXT, kind TEXT, archived INTEGER
      );
      CREATE INDEX slim.idx_snips_episode ON snips(episode_id);
      CREATE VIRTUAL TABLE slim.snips_fts USING fts5(title, quote_text, summary_md, transcript_md);
      CREATE TABLE slim.tags (id INTEGER PRIMARY KEY, key TEXT, label TEXT);
      CREATE TABLE slim.snip_tags (snip_id TEXT, tag_id INTEGER);
      CREATE INDEX slim.idx_snip_tags_tag ON snip_tags(tag_id);
      CREATE INDEX slim.idx_snip_tags_snip ON snip_tags(snip_id);
      CREATE TABLE slim.bookmarks (entity_type TEXT, entity_id TEXT);
      CREATE INDEX slim.idx_bookmarks ON bookmarks(entity_type, entity_id);
    `);
    db.exec("BEGIN");
    db.exec(`INSERT INTO slim.shows SELECT id, title FROM main.shows`);
    db.exec(`INSERT INTO slim.episodes SELECT id, show_id, title, last_snip_date FROM main.episodes`);
    // Carry rowid so the FTS join stays aligned; drop transcript_md from the row.
    db.exec(
      `INSERT INTO slim.snips (rowid, id, episode_id, title, share_url, start_sec, end_sec, summary_md,
                               quote_text, quote_attribution, favorited, tags_json, kind, archived)
       SELECT rowid, id, episode_id, title, share_url, start_sec, end_sec, summary_md,
              quote_text, quote_attribution, favorited, tags_json, kind, archived
       FROM main.snips`
    );
    db.exec(
      `INSERT INTO slim.snips_fts (rowid, title, quote_text, summary_md, transcript_md)
       SELECT rowid, title, quote_text, summary_md, transcript_md FROM main.snips`
    );
    db.exec(`INSERT INTO slim.tags SELECT id, key, label FROM main.tags`);
    db.exec(`INSERT INTO slim.snip_tags SELECT snip_id, tag_id FROM main.snip_tags`);
    db.exec(`INSERT INTO slim.bookmarks SELECT entity_type, entity_id FROM main.bookmarks`);
    db.exec("COMMIT");
    db.exec(`INSERT INTO slim.snips_fts (snips_fts) VALUES ('optimize')`);
  } finally {
    db.exec("DETACH DATABASE slim");
  }
  // Rewrite the finished file at the larger page size on its own connection —
  // a schema-qualified `PRAGMA page_size` on the attached DB does not stick, but
  // `PRAGMA page_size` + VACUUM on the main connection does. This also compacts.
  const slim = new DatabaseSync(buildPath);
  try {
    slim.exec(`PRAGMA page_size = ${REQUEST_CHUNK_SIZE};`);
    slim.exec("VACUUM;");
  } finally {
    slim.close();
  }
  rmSync(`${buildPath}-wal`, { force: true });
  rmSync(`${buildPath}-shm`, { force: true });

  // Keys carry the build id, so a new upload never overwrites the parts the
  // live site is still reading; the publish step deletes the old ones after the
  // new site is up.
  const databaseLengthBytes = statSync(buildPath).size;
  const parts = splitFile(buildPath, partBytes, (i) => join(r2Dir, `mirror-${buildId}.${String(i).padStart(3, "0")}`));
  rmSync(buildPath, { force: true });

  const info: MirrorDbInfo = {
    serverMode: "full",
    url: `${DB_URL}?b=${buildId}`,
    parts,
    partBytes,
    databaseLengthBytes,
    requestChunkSize: REQUEST_CHUNK_SIZE,
  };

  // The advanced-mode worker that range-serves this DB from R2 and delegates
  // everything else to static assets. A single _worker.js is the one entry point
  // for the whole site, so no auto-routing / _redirects precedence can shadow it.
  // Clear any stale functions/-mode artifacts from an earlier build shape.
  rmSync(join(outDir, "functions"), { recursive: true, force: true });
  rmSync(join(outDir, "_routes.json"), { force: true });
  writeFileSync(join(outDir, "_worker.js"), workerSource(info));

  return info;
}

/** "2026-10-30T20:43:43.992Z" -> "20261030T204343Z": a key- and URL-safe build id. */
function compactStamp(iso: string): string {
  return iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/** Split a file into consecutive parts of `partBytes` (the last may be shorter); returns their base names. */
function splitFile(path: string, partBytes: number, partPath: (i: number) => string): string[] {
  const names: string[] = [];
  const buf = Buffer.allocUnsafe(Math.min(partBytes, 8 * 1024 * 1024));
  const src = openSync(path, "r");
  try {
    for (let i = 0, eof = false; !eof; i++) {
      let written = 0;
      let dst: number | null = null;
      try {
        while (written < partBytes) {
          const n = readSync(src, buf, 0, Math.min(buf.length, partBytes - written), null);
          if (n === 0) {
            eof = true;
            break;
          }
          dst ??= openSync(partPath(i), "w");
          writeSync(dst, buf, 0, n);
          written += n;
        }
      } finally {
        if (dst !== null) closeSync(dst);
      }
      if (written > 0) names.push(basename(partPath(i)));
    }
  } finally {
    closeSync(src);
  }
  return names;
}

/**
 * Export snip vectors int8-quantised for the browser's nearest-neighbour scan.
 *
 * The stored vectors are already unit-normalised float32 (cosine == dot product),
 * so every component is in [-1, 1] and quantises cleanly at scale 1/127. The rows
 * are written to `vectors-NNN.bin` parts of whole rows; concatenated, their row
 * order matches `ids.json`. The browser joins them, dequantises once into a
 * Float32Array and reuses the same brute-force scan the app uses.
 */
export function exportVectors(
  db: DatabaseSync,
  outDir: string,
  opts: { partBytes?: number } = {}
): MirrorVectorsInfo | null {
  const rows = db
    .prepare("SELECT snip_id, dim, vec FROM snip_vectors WHERE model = ? ORDER BY rowid")
    .all(EMBED_MODEL) as unknown as { snip_id: string; dim: number; vec: Uint8Array }[];
  if (rows.length === 0) return null;
  const dim = rows[0].dim;
  const scale = 1 / 127;
  const ids: string[] = [];
  const out = Buffer.allocUnsafe(rows.length * dim);
  rows.forEach((r, i) => {
    ids.push(r.snip_id);
    const copy = new Uint8Array(r.vec.byteLength);
    copy.set(r.vec);
    const f = new Float32Array(copy.buffer);
    for (let d = 0; d < dim; d++) {
      // Round-to-nearest, clamped into int8 range, stored as a signed byte.
      const q = Math.max(-127, Math.min(127, Math.round(f[d] / scale)));
      out[i * dim + d] = q & 0xff;
    }
  });
  const vecDir = join(outDir, "data", "vectors");
  rmSync(vecDir, { recursive: true, force: true });
  mkdirSync(vecDir, { recursive: true });
  const rowsPerPart = Math.max(1, Math.floor((opts.partBytes ?? VECTOR_PART_BYTES) / dim));
  const files: string[] = [];
  for (let row = 0; row < rows.length; row += rowsPerPart) {
    const name = `vectors-${String(files.length).padStart(3, "0")}.bin`;
    writeFileSync(join(vecDir, name), out.subarray(row * dim, Math.min(rows.length, row + rowsPerPart) * dim));
    files.push(name);
  }
  writeFileSync(join(vecDir, "ids.json"), JSON.stringify(ids));
  return { count: rows.length, dim, scale, files };
}

/**
 * Copy the self-hosted embedding model out of the transformers.js cache so the
 * browser loads it from the mirror instead of the Hugging Face CDN — no external
 * calls, everything behind Access. Returns false when the cache is absent.
 */
export function bundleModel(modelDir: string | undefined, outDir: string): boolean {
  if (!modelDir || !existsSync(modelDir)) return false;
  const dest = join(outDir, "models");
  rmSync(dest, { recursive: true, force: true });
  cpSync(modelDir, dest, { recursive: true });
  return true;
}

/**
 * Build the whole mirror data folder under `outDir`. Clears and rewrites only
 * `outDir/data`, `outDir/models`, the manifest and `_redirects` — the web build's
 * index.html and assets/ (copied in beside it by the publish script) are left
 * untouched.
 */
export function exportMirror(db: DatabaseSync, outDir: string, opts: ExportOptions = {}): ExportResult {
  const version = opts.version ?? "0.0.0";
  const today = opts.today ?? localToday();
  const buildTime = new Date().toISOString();

  const dataDir = join(outDir, "data");
  mkdirSync(outDir, { recursive: true });
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(join(outDir, "models"), { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });

  let files = 0;
  let bytes = 0;
  const write = (rel: string, obj: unknown) => {
    const full = join(dataDir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    const text = JSON.stringify(obj);
    writeFileSync(full, text);
    files++;
    bytes += Buffer.byteLength(text);
  };
  // Split a keyed collection across shard files so a page pulls only the bucket
  // it needs, not the whole collection. The client recomputes the same bucket.
  const writeSharded = (dir: string, entries: [string, unknown][]) => {
    const shards: Record<string, Record<string, unknown>> = {};
    for (const [id, val] of entries) (shards[shardOf(id)] ??= {})[id] = val;
    for (const [shard, bundle] of Object.entries(shards)) write(`${dir}/${shard}.json`, bundle);
  };

  // --- counts + manifest scaffolding -----------------------------------------
  const one = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
  const counts = {
    shows: one("SELECT COUNT(*) c FROM shows"),
    episodes: one("SELECT COUNT(*) c FROM episodes"),
    snips: one("SELECT COUNT(*) c FROM snips"),
    favorites: one("SELECT COUNT(*) c FROM snips WHERE favorited = 1"),
    bookmarks: one("SELECT COUNT(*) c FROM bookmarks"),
    tags: one("SELECT COUNT(*) c FROM tags"),
    books: one("SELECT COUNT(*) c FROM books"),
    people: one("SELECT COUNT(*) c FROM guests"),
    categories: one("SELECT COUNT(*) c FROM categories"),
    topics: one("SELECT COUNT(*) c FROM clusters"),
  };
  const migrations = db.prepare("SELECT name FROM schema_migrations ORDER BY name").all() as unknown as {
    name: string;
  }[];
  const embed = embedStatus(db);

  // --- app shell -------------------------------------------------------------
  // Header totals exactly as the live server reports them (/api/meta): shows are
  // all rows, episodes and snips exclude the soft-archived (missing-from-vault).
  const totals = db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM shows) AS shows,
              (SELECT COUNT(*) FROM episodes WHERE archived = 0) AS episodes,
              (SELECT COUNT(*) FROM snips WHERE archived = 0) AS snips`
    )
    .get();
  write("meta.json", {
    version,
    vaultPath: "(read-only mirror)",
    dbPath: null,
    totals,
    lastSync: null,
    syncing: false,
    asOf: buildTime,
  });
  let changelog: unknown = [];
  if (opts.changelogPath && existsSync(opts.changelogPath)) {
    try {
      changelog = JSON.parse(readFileSync(opts.changelogPath, "utf8"));
    } catch {
      changelog = [];
    }
  }
  write("changelog.json", changelog);
  write("bookmarks.json", listBookmarks(db));

  // --- dashboard stats (one file per period / bucket) ------------------------
  for (const p of PERIODS) {
    write(`overview-${p}.json`, getOverview(db, p, today));
    write(`shows-stats-${p}.json`, getShowStats(db, p, today));
    write(`toptags-${p}.json`, topTags(db, { ...periodRange(p, today), limit: 12 }));
    for (const b of BUCKETS) write(`activity-${p}-${b}.json`, getActivity(db, p, b, today));
  }
  write("recent.json", getRecent(db, PREVIEW_CAP));

  // Calendar: every year in the data, plus the build year and the two around it
  // so a viewer whose clock is on a later year still gets an answer, not a 404.
  const buildYear = Number(today.slice(0, 4));
  const years = [...new Set([...dataYears(db), buildYear - 1, buildYear, buildYear + 1])].sort((a, b) => a - b);
  for (const y of years) write(`calendar-${y}.json`, getCalendar(db, y));

  // --- Wrapped (per year, and every month of the picker's years) -------------
  // The page's year picker offers this year and the two before it, and any
  // month; precompute all of them so no selection lands on a missing file.
  const wrappedYears = [...new Set([...dataYears(db), buildYear, buildYear - 1, buildYear - 2])];
  for (const y of wrappedYears) {
    write(`wrapped-${y}.json`, getWrapped(db, y));
    for (let m = 1; m <= 12; m++) write(`wrapped-${y}-${String(m).padStart(2, "0")}.json`, getWrapped(db, y, m));
  }

  // --- library: show list + per-show detail bundle ---------------------------
  write("shows.json", listShows(db));
  write("history.json", listenHistory(db));
  const showDetail: Record<string, unknown> = {};
  for (const s of db.prepare("SELECT id FROM shows").all() as unknown as { id: string }[]) {
    const detail = getShow(db, s.id);
    if (detail) showDetail[s.id] = detail;
  }
  write("show-detail.json", showDetail);

  // --- episode content bundles, sharded by episode ---------------------------
  const episodeShards: Record<string, Record<string, unknown>> = {};
  for (const e of db.prepare("SELECT id FROM episodes").all() as unknown as { id: string }[]) {
    const detail = getEpisode(db, e.id);
    if (!detail) continue;
    const shard = shardOf(e.id);
    (episodeShards[shard] ??= {})[e.id] = detail;
  }
  for (const [shard, bundle] of Object.entries(episodeShards)) write(`episodes/${shard}.json`, bundle);

  // --- snip content bundles, sharded by snip (full note + transcript) --------
  const snipShards: Record<string, Record<string, MirrorSnip>> = {};
  for (const s of allSnips(db)) (snipShards[shardOf(s.id)] ??= {})[s.id] = s;
  for (const [shard, bundle] of Object.entries(snipShards)) write(`snips/${shard}.json`, bundle);

  // --- tags ------------------------------------------------------------------
  write("tags.json", listTags(db, { includeRetired: false }));
  const allTags = listTags(db, { includeRetired: true });
  write("tags-all.json", allTags);
  // Per-tag snip lists, sharded by tag key: the top tag can span most of the
  // library, so bundling every tag into one file made opening any tag a large
  // download. TagPage's "Show more" walks up to the true total, so all of a
  // tag's snips are precomputed (they carry no transcript). A big tag keeps only
  // its first page in the shard and lists its other pages' files, newest first:
  // the biggest tag alone outgrew Pages' 25 MiB per-file cap.
  const tagPage = Math.max(1, opts.tagPageSize ?? TAG_PAGE_SIZE);
  writeSharded(
    "tag-snips",
    allTags.map((t, tagIndex) => {
      const { snips, total } = tagSnips(db, t.key, { order: "desc", limit: Math.max(1, t.snips) });
      if (snips.length <= tagPage) return [t.key, { snips, total }];
      const pages: string[] = [];
      for (let i = tagPage; i < snips.length; i += tagPage) {
        // Named by the tag's position, not its key: keys are free text.
        const rel = `tag-pages/${tagIndex}-${pages.length + 1}.json`;
        write(rel, snips.slice(i, i + tagPage));
        pages.push(`data/${rel}`);
      }
      return [t.key, { snips: snips.slice(0, tagPage), total, count: snips.length, pages }];
    })
  );

  // --- mentions (books + people, with their episode lists) -------------------
  write("books.json", listBooks(db));
  const bookEps: Record<string, unknown> = {};
  for (const b of db.prepare("SELECT id FROM books").all() as unknown as { id: string }[])
    bookEps[b.id] = bookEpisodes(db, b.id);
  write("book-episodes.json", bookEps);
  write("people.json", listPeople(db));
  const personEps: Record<string, unknown> = {};
  for (const p of db.prepare("SELECT id FROM guests").all() as unknown as { id: string }[])
    personEps[p.id] = personEpisodes(db, p.id);
  write("person-episodes.json", personEps);

  // --- categories ------------------------------------------------------------
  write("categories.json", listCategories(db));
  write("categories-status.json", { ...categoriesStatus(db), llm: null });
  writeSharded(
    "category-snips",
    (db.prepare("SELECT id FROM categories").all() as unknown as { id: number }[]).map((c) => {
      const { ids, total } = categorySnips(db, c.id, { limit: PREVIEW_CAP });
      return [String(c.id), { snips: hydrateSnips(db, ids), total: Math.min(total, PREVIEW_CAP) }];
    })
  );

  // --- topics + map ----------------------------------------------------------
  write("topics.json", listTopics(db));
  write("topics-status.json", staticJob(topicsStatus(db)));
  write("map.json", mapPoints(db));
  writeSharded(
    "topic-snips",
    (db.prepare("SELECT id FROM clusters").all() as unknown as { id: number }[]).map((t) => {
      const { ids, total } = topicSnips(db, t.id, { limit: PREVIEW_CAP });
      return [String(t.id), { snips: hydrateSnips(db, ids), total: Math.min(total, PREVIEW_CAP) }];
    })
  );

  // --- starred timelines (both tabs; router reverses/filters as needed) ------
  write("favorites-timeline.json", snipdFavoritesTimeline(db, { order: "desc" }));
  write("bookmarks-timeline.json", bookmarksTimeline(db, { order: "desc" }));

  // --- search layer (B1 keyword DB, B2 vectors + model) ----------------------
  const dbInfo = buildSlimDb(db, outDir, { buildId: compactStamp(buildTime), partBytes: opts.dbPartBytes });
  const vectorsInfo = exportVectors(db, outDir, { partBytes: opts.vectorPartBytes });
  const modelBundled = bundleModel(opts.modelDir, outDir);

  // Meaning/smart search is only offered when BOTH the vectors and the model are
  // present; otherwise the mirror reports an empty index so the UI stays keyword
  // only, exactly as the live app does before its index is built.
  const meaningReady = !!vectorsInfo && modelBundled;
  write("embeddings-status.json", {
    embedded: meaningReady ? vectorsInfo.count : 0,
    total: embed.total,
    pending: 0,
    model: EMBED_MODEL,
    job: staticEmbedJob(),
  });
  // Count the search-layer files/bytes we wrote outside the JSON `write` helper.
  const countTree = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) countTree(full);
      else {
        files++;
        bytes += statSync(full).size;
      }
    }
  };
  countTree(join(dataDir, "db"));
  countTree(join(dataDir, "vectors"));
  countTree(join(outDir, "models"));

  const manifest: MirrorManifest = {
    version,
    buildTime,
    schemaVersion: migrations[migrations.length - 1]?.name ?? "none",
    migrations: migrations.length,
    model: EMBED_MODEL,
    shardCount: SHARD_COUNT,
    vectorsBuilt: !!vectorsInfo,
    db: dbInfo,
    vectors: vectorsInfo,
    modelBundled,
    counts,
    years,
  };
  const manifestText = JSON.stringify(manifest, null, 2);
  writeFileSync(join(outDir, "manifest.json"), manifestText);
  files++;
  bytes += Buffer.byteLength(manifestText);

  // Cloudflare Pages SPA fallback: unknown client routes serve index.html, but
  // real files (data/*.json, assets/*) still win because they exist.
  const redirects = "/*    /index.html   200\n";
  writeFileSync(join(outDir, "_redirects"), redirects);
  files++;
  bytes += Buffer.byteLength(redirects);

  return { outDir, files, bytes, manifest };
}

/** A finished, idle job block so the static topics page never shows "building". */
function staticJob<T extends object>(status: T): T & {
  job: { running: false; phase: null; done: 0; total: 0; finishedAt: null; error: null };
} {
  return { ...status, job: { running: false, phase: null, done: 0, total: 0, finishedAt: null, error: null } };
}

function staticEmbedJob() {
  return { running: false, done: 0, total: 0, startedAt: null, finishedAt: null, error: null };
}
