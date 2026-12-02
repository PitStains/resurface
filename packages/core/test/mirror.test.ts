import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db.ts";
import { importVault } from "../src/import.ts";
import { exportMirror, exportVectors, R2_DIR, shardOf, SHARD_COUNT, type MirrorManifest } from "../src/mirror.ts";
import { EMBED_MODEL, EMBED_DIM } from "../src/embeddings.ts";
import { listTags, tagSnips } from "../src/tags.ts";
import { tagSlice, type TagBundle } from "../../web/src/tagPages.ts";

const FIXTURES = join(import.meta.dirname, "fixtures", "vault", "Data");

/** Cloudflare Pages deployment caps: 20,000 files, 25 MiB per file. */
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Tables whose contents cannot be rebuilt from the vault â€” must never ship. */
const WRITE_ONLY_MARKERS = ["review_state", "review_log", "saved_search", "due_date", "times_shown"];

let db: DatabaseSync;
let out: string;
let manifest: MirrorManifest;

/** Every file under a directory, recursively, as paths relative to it. */
function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, base));
    else out.push(full.slice(base.length + 1).replace(/\\/g, "/"));
  }
  return out;
}

const read = (rel: string) => JSON.parse(readFileSync(join(out, rel), "utf8"));

beforeAll(() => {
  db = openDb(":memory:");
  importVault(db, FIXTURES);
  out = mkdtempSync(join(tmpdir(), "resurface-export-test-"));
  // Two DB pages per part, so even the tiny fixture DB spans several R2 parts;
  // two snips per tag page, so the fixture's bigger tags get paged.
  const result = exportMirror(db, out, {
    version: "9.9.9",
    today: "2026-07-01",
    dbPartBytes: 65536,
    tagPageSize: 2,
  });
  manifest = result.manifest;
});

afterAll(() => {
  db.close();
  rmSync(out, { recursive: true, force: true });
});

describe("manifest", () => {
  it("stamps version, model, shard count and real counts", () => {
    expect(manifest.version).toBe("9.9.9");
    expect(manifest.shardCount).toBe(SHARD_COUNT);
    expect(manifest.model).toMatch(/MiniLM/);
    const snips = (db.prepare("SELECT COUNT(*) c FROM snips").get() as { c: number }).c;
    expect(manifest.counts.snips).toBe(snips);
    expect(manifest.counts.shows).toBeGreaterThan(0);
    expect(manifest.counts.episodes).toBeGreaterThan(0);
  });

  it("is written to the mirror root next to _redirects", () => {
    expect(existsSync(join(out, "manifest.json"))).toBe(true);
    expect(existsSync(join(out, "_redirects"))).toBe(true);
  });

  it("reports no vectors on a fixture that was never embedded", () => {
    expect(manifest.vectorsBuilt).toBe(false);
  });
});

describe("precomputed JSON shapes", () => {
  it("overview per period", () => {
    const o = read("data/overview-month.json");
    expect(o.period).toBe("month");
    expect(typeof o.episodes).toBe("number");
    expect(typeof o.snipSec).toBe("number");
    expect(o.streak).toHaveProperty("current");
  });

  it("wrapped for the data's year", () => {
    const w = read("data/wrapped-2026.json");
    expect(w.year).toBe(2026);
    expect(Array.isArray(w.topShows)).toBe(true);
    expect(Array.isArray(w.months)).toBe(true);
    // A month variant exists so the picker never lands on a missing file.
    expect(existsSync(join(out, "data/wrapped-2026-03.json"))).toBe(true);
  });

  it("show list, tags, books, people, categories, topics, map", () => {
    const shows = read("data/shows.json");
    expect(Array.isArray(shows)).toBe(true);
    // Listen history ships whole: one entry per listened episode, like the live
    // API (7: the fixture's broken-YAML episode has no snips).
    const history = read("data/history.json") as { title: string; showTitle: string }[];
    expect(history.length).toBe(7);
    expect(history[0]).toMatchObject({ title: expect.any(String), showTitle: expect.any(String) });
    // The browse list holds shows that have snips; a show with none is excluded,
    // so this is at most the raw table count in the manifest.
    expect(shows.length).toBeGreaterThan(0);
    expect(shows.length).toBeLessThanOrEqual(manifest.counts.shows);
    expect(Array.isArray(read("data/tags.json"))).toBe(true);
    expect(Array.isArray(read("data/books.json"))).toBe(true);
    expect(Array.isArray(read("data/people.json"))).toBe(true);
    expect(Array.isArray(read("data/categories.json"))).toBe(true);
    expect(Array.isArray(read("data/topics.json"))).toBe(true);
    expect(Array.isArray(read("data/map.json"))).toBe(true);
  });

  it("starred timelines carry the read-only Snipd favorites", () => {
    const favs = read("data/favorites-timeline.json");
    expect(Array.isArray(favs)).toBe(true);
    for (const e of favs) expect(e.kind).toBe("favorite");
    // The fixture has at least one â­ favorite.
    expect(favs.length).toBeGreaterThan(0);
  });
});

describe("content bundles", () => {
  it("shards episodes by episode id, never one file per snip", () => {
    const [{ id }] = db.prepare("SELECT id FROM episodes LIMIT 1").all() as unknown as { id: string }[];
    const shard = shardOf(id);
    const bundle = read(`data/episodes/${shard}.json`);
    expect(bundle[id]).toBeTruthy();
    expect(Array.isArray(bundle[id].snips)).toBe(true);
    // Every episode file name is a shard bucket, not an episode/snip id.
    for (const f of walk(join(out, "data", "episodes"))) expect(f).toMatch(/^\d+\.json$/);
  });

  it("shards snips into buckets that match the client hash, with full transcripts", () => {
    const rows = db.prepare("SELECT id FROM snips").all() as unknown as { id: string }[];
    for (const { id } of rows) {
      const shard = shardOf(id);
      const bundle = read(`data/snips/${shard}.json`);
      expect(bundle[id]).toBeTruthy();
      expect(bundle[id]).toHaveProperty("transcriptMd");
      expect(bundle[id]).toHaveProperty("showTitle");
    }
    for (const f of walk(join(out, "data", "snips"))) expect(f).toMatch(/^\d+\.json$/);
  });

  it("pages big tags so no tag file grows with the library, and the client reassembles them exactly", async () => {
    const tags = listTags(db, { includeRetired: true });
    let paged = 0;
    for (const t of tags) {
      const bundle = read(`data/tag-snips/${shardOf(t.key)}.json`)[t.key] as TagBundle<{ id: string; lastSnipDate: string | null }>;
      expect(bundle).toBeTruthy();
      expect(bundle.snips.length).toBeLessThanOrEqual(2);
      if (bundle.pages) paged++;
      for (const f of bundle.pages ?? []) expect(f).toMatch(/^data\/tag-pages\/\d+-\d+\.json$/);
      const load = async (f: string) => read(f) as { id: string; lastSnipDate: string | null }[];
      // Every order and every limit the page can ask for, against the live query.
      for (const order of ["desc", "asc"] as const) {
        const live = tagSnips(db, t.key, { order, limit: 1000 });
        for (let limit = 1; limit <= live.snips.length + 1; limit++) {
          const got = await tagSlice(bundle, order, limit, load);
          expect(got.total).toBe(live.total);
          expect(got.snips.map((s) => s.id)).toEqual(live.snips.slice(0, limit).map((s) => s.id));
        }
      }
    }
    expect(paged).toBeGreaterThan(0);
  });

  it("uses far fewer files than the shard modulus allows", () => {
    const snipShards = walk(join(out, "data", "snips")).length;
    expect(snipShards).toBeLessThanOrEqual(SHARD_COUNT);
  });
});

describe("keyword search DB (B1)", () => {
  /** The whole DB, reassembled from its R2 parts. */
  function dbBytes(): Buffer {
    return Buffer.concat(manifest.db!.parts.map((p) => readFileSync(join(out, R2_DIR, p))));
  }

  /** Open the reassembled DB read-only. */
  let dbCopy: string | null = null;
  function openDbFile(): DatabaseSync {
    if (!dbCopy) {
      dbCopy = join(mkdtempSync(join(tmpdir(), "resurface-slim-")), "mirror.sqlite3");
      writeFileSync(dbCopy, dbBytes());
    }
    return new DatabaseSync(dbCopy, { readOnly: true });
  }
  afterAll(() => {
    if (dbCopy) rmSync(join(dbCopy, ".."), { recursive: true, force: true });
  });

  it("splits the DB into R2 parts (wrangler caps an object at 300 MiB) plus the advanced-mode worker", () => {
    expect(manifest.db).not.toBeNull();
    const info = manifest.db!;
    expect(info.serverMode).toBe("full");
    // Versioned per build, so no browser-cached range outlives a republish.
    expect(info.url).toMatch(/^\/mirrordb\?b=\d{8}T\d{6}Z$/);
    expect(info.parts.length).toBeGreaterThan(1);
    expect(walk(join(out, R2_DIR)).sort()).toEqual([...info.parts].sort()); // nothing else is uploaded
    info.parts.forEach((p, i) => {
      expect(p).toMatch(/^mirror-\d{8}T\d{6}Z\.\d{3}$/);
      const size = statSync(join(out, R2_DIR, p)).size;
      if (i < info.parts.length - 1) expect(size).toBe(info.partBytes);
      else expect(size).toBeLessThanOrEqual(info.partBytes);
    });
    expect(dbBytes().length).toBe(info.databaseLengthBytes);
    expect(existsSync(join(out, "mirror.sqlite3"))).toBe(false); // the old single-file layout is gone

    // A single _worker.js (advanced mode) is the whole-site entry point.
    const w = readFileSync(join(out, "_worker.js"), "utf8");
    expect(w).toContain("env.MIRROR_DB");
    expect(w).toContain("env.ASSETS.fetch"); // delegates non-DB paths to static
    expect(w).toContain('"/mirrordb"'); // the DB route
    expect(w).toContain('"/ping"'); // diagnostic route
    for (const p of info.parts) expect(w).toContain(`"${p}"`); // reads exactly the parts built with it
    // The stale functions/-mode artifacts must not linger.
    expect(existsSync(join(out, "functions"))).toBe(false);
    expect(existsSync(join(out, "_routes.json"))).toBe(false);
  });

  it("the worker serves byte-exact ranges, including ones that cross a part boundary", async () => {
    const whole = dbBytes();
    const size = whole.length;
    const bucket = {
      async get(key: string, opts?: { range?: { offset: number; length: number } }) {
        const path = join(out, R2_DIR, key);
        if (!existsSync(path)) return null;
        const buf = readFileSync(path);
        const { offset, length } = opts?.range ?? { offset: 0, length: buf.length };
        return { body: new Blob([buf.subarray(offset, offset + length)]).stream() };
      },
      async head(key: string) {
        const path = join(out, R2_DIR, key);
        return existsSync(path) ? { size: statSync(path).size } : null;
      },
    };
    const assets = { fetch: async () => new Response("static", { status: 200 }) };
    const src = readFileSync(join(out, "_worker.js"), "utf8");
    const worker = (await import(`data:text/javascript,${encodeURIComponent(src)}`)).default as {
      fetch: (r: Request, env: unknown) => Promise<Response>;
    };
    const env = { MIRROR_DB: bucket, ASSETS: assets };
    const get = (range?: string, method = "GET") =>
      worker.fetch(
        new Request(`https://mirror.test${manifest.db!.url}`, { method, headers: range ? { range } : {} }),
        env
      );

    const boundary = manifest.db!.partBytes;
    const cases: [string, number, number][] = [
      ["bytes=0-32767", 0, 32768], // the header page
      [`bytes=${boundary - 100}-${boundary + 99}`, boundary - 100, 200], // straddles part 0|1
      [`bytes=${boundary - 10}-${boundary * 2 + 9}`, boundary - 10, boundary + 20], // spans three parts
      [`bytes=${size - 50}-`, size - 50, 50], // open-ended tail
      ["bytes=-70", size - 70, 70], // suffix range
    ];
    for (const [range, offset, length] of cases) {
      const res = await get(range);
      expect(res.status, range).toBe(206);
      expect(res.headers.get("content-range")).toBe(`bytes ${offset}-${offset + length - 1}/${size}`);
      const got = Buffer.from(await res.arrayBuffer());
      expect(got.equals(whole.subarray(offset, offset + length)), range).toBe(true);
    }

    const full = await get();
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer()).equals(whole)).toBe(true);
    expect((await get(undefined, "HEAD")).headers.get("content-length")).toBe(String(size));
    expect((await get(`bytes=${size}-`)).status).toBe(416);

    // The diagnostic lists every part and its size.
    const ping = await (await worker.fetch(new Request("https://mirror.test/mirrordb/ping"), env)).json();
    expect(ping.expectedBytes).toBe(size);
    expect(Object.keys(ping.parts)).toEqual(manifest.db!.parts);

    // A part missing from R2 is a clear 404, not a corrupt page.
    const missing = { ...env, MIRROR_DB: { ...bucket, get: async () => null } };
    const res = await worker.fetch(new Request(`https://mirror.test${manifest.db!.url}`, { headers: { range: "bytes=0-99" } }), missing);
    expect(res.status).toBe(404);
  });

  it("runs the same FTS5 bm25 search the server does", () => {
    const sdb = openDbFile();
    try {
      const total = (
        sdb.prepare("SELECT COUNT(*) c FROM snips_fts WHERE snips_fts MATCH ?").get("habits") as { c: number }
      ).c;
      expect(total).toBeGreaterThan(0);
      const rows = sdb
        .prepare(
          `SELECT s.title FROM snips_fts JOIN snips s ON s.rowid = snips_fts.rowid
           WHERE snips_fts MATCH ? ORDER BY bm25(snips_fts, 4.0, 2.0, 2.0, 1.0) LIMIT 5`
        )
        .all("habits") as { title: string }[];
      expect(rows.length).toBeGreaterThan(0);
    } finally {
      sdb.close();
    }
  });

  it("carries the read tables but no write-only tables and no stored transcript", () => {
    const sdb = openDbFile();
    try {
      const tables = (sdb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
        (r) => r.name
      );
      expect(tables).toContain("snips");
      expect(tables).toContain("tags");
      for (const forbidden of ["review_state", "review_log", "saved_searches"]) expect(tables).not.toContain(forbidden);
      // The transcript is indexed for search but not stored as a snip column.
      const cols = (sdb.prepare("PRAGMA table_info(snips)").all() as { name: string }[]).map((r) => r.name);
      expect(cols).not.toContain("transcript_md");
      expect(cols).toContain("summary_md");
    } finally {
      sdb.close();
    }
  });
});

describe("vector quantization (B2)", () => {
  /** A deterministic unit vector, so the round-trip is reproducible. */
  function unitVector(seed: number): Float32Array {
    const v = new Float32Array(EMBED_DIM);
    let a = seed >>> 0;
    let norm = 0;
    for (let i = 0; i < EMBED_DIM; i++) {
      a = (a * 1664525 + 1013904223) >>> 0;
      v[i] = a / 0xffffffff - 0.5;
      norm += v[i] * v[i];
    }
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < EMBED_DIM; i++) v[i] /= norm;
    return v;
  }

  it("int8 round-trips a unit vector with cosine ~ 1.0 (meaning-search parity)", () => {
    const ids = (db.prepare("SELECT id FROM snips LIMIT 5").all() as { id: string }[]).map((r) => r.id);
    const originals = new Map<string, Float32Array>();
    const ins = db.prepare(
      "INSERT OR REPLACE INTO snip_vectors (snip_id, model, dim, vec, text_hash) VALUES (?, ?, ?, ?, ?)"
    );
    ids.forEach((id, i) => {
      const v = unitVector(i + 1);
      originals.set(id, v);
      ins.run(id, EMBED_MODEL, EMBED_DIM, new Uint8Array(v.buffer.slice(0)), "hash");
    });

    const dir = mkdtempSync(join(tmpdir(), "resurface-vec-"));
    try {
      // Two rows per part, so five vectors span three part files.
      const info = exportVectors(db, dir, { partBytes: 2 * EMBED_DIM + 1 })!;
      expect(info.count).toBe(ids.length);
      expect(info.dim).toBe(EMBED_DIM);
      expect(info.files).toEqual(["vectors-000.bin", "vectors-001.bin", "vectors-002.bin"]);
      expect(walk(join(dir, "data", "vectors")).sort()).toEqual(["ids.json", ...info.files]);

      // Joined in order, exactly as the browser does.
      const bytes = Buffer.concat(info.files.map((f) => readFileSync(join(dir, "data", "vectors", f))));
      expect(bytes.length).toBe(ids.length * EMBED_DIM);
      const outIds = JSON.parse(readFileSync(join(dir, "data", "vectors", "ids.json"), "utf8")) as string[];
      outIds.forEach((id, row) => {
        const orig = originals.get(id)!;
        // Dequantise exactly as the browser does, then measure direction.
        let dot = 0;
        let nq = 0;
        for (let d = 0; d < EMBED_DIM; d++) {
          const b = bytes[row * EMBED_DIM + d];
          const deq = (b < 128 ? b : b - 256) * info.scale;
          dot += orig[d] * deq;
          nq += deq * deq;
        }
        const cosine = dot / (Math.sqrt(nq) || 1); // |orig| == 1
        // int8 over a 384-d unit vector preserves direction to ~1.0; if the
        // quantisation scheme drifts, meaning search would rank differently.
        expect(cosine).toBeGreaterThan(0.998);
      });
    } finally {
      db.exec("DELETE FROM snip_vectors");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("privacy and Cloudflare limits", () => {
  const all = () => walk(out);

  it("stays under the file-count cap", () => {
    expect(all().length).toBeLessThan(MAX_FILES);
  });

  it("keeps every DEPLOYED file under the 25 MiB per-file cap", () => {
    // The DB parts under r2/ are uploaded to R2, not deployed to Pages, so they
    // are exempt from the per-file cap (the only files allowed to be large).
    for (const f of all()) {
      if (f.startsWith(`${R2_DIR}/`)) continue;
      expect(statSync(join(out, f)).size).toBeLessThanOrEqual(MAX_FILE_BYTES);
    }
  });

  it("leaks no write-only (review / saved-search) table content", () => {
    // No file is named for those areas...
    for (const f of all()) expect(f).not.toMatch(/review|saved.?search/i);
    // ...and no payload carries their column names either.
    for (const f of all()) {
      const text = readFileSync(join(out, f), "utf8");
      for (const marker of WRITE_ONLY_MARKERS) expect(text).not.toContain(marker);
    }
  });
});
