# Phase 7a — Read-only static mirror (Cloudflare Pages)

A private, read-only copy of Resurface that stays reachable **when the PC is off**, built
locally after each sync and published to Cloudflare Pages behind Cloudflare Access.

This is the "Phase 7 · Remote access (optional)" line in [PLAN.md](../PLAN.md), narrowed to the
read-only case. It changes nothing about how Resurface works today; it adds an export step and a
build of the web app that talks to static files instead of the server.

## 1. Goal and non-goals

**Goal.** From a phone or laptop, log in through Cloudflare Access and browse the whole library —
stats, Wrapped, the map, browse, search (all three modes), and extractive Ask — with the home PC
asleep or off.

**Non-goals (deliberately out of scope for a read-only mirror):**

- Any write: bookmarking, creating/editing/assigning categories, "stop showing", review /
  spaced-repetition progress, saved searches, auto/manual corrections, settings, sync.
- LLM (Ollama) prose answers in Ask — needs the local model. The mirror does **extractive Ask only**.
- Backups/restore, NotebookLM export — maintenance actions that belong on the PC.
- Live freshness. The mirror reflects the **last publish**; the UI states "as of <timestamp>".

Write features are **hidden** in the mirror build, not shown as dead buttons.

## 2. Privacy model (the part that must be right)

The mirror contains your real snips. The whole point is to put a copy online — so the discipline is
about *where* it goes and *who* can read it.

1. **Personal data never enters git.** The export writes to a build directory under `DATA_DIR`
   (`%LOCALAPPDATA%\Resurface\mirror\`), which is outside the repo. Belt and suspenders: `*.db` and
   `/data/` are already gitignored; the publish script refuses to run if its output dir resolves
   inside the git work tree.
2. **Publish is a direct upload, not a git push.** `wrangler pages deploy` uploads the built folder
   straight to Cloudflare. The Pages project is **not** connected to the GitHub repo, so there is no
   path by which snips reach a commit.
3. **Access gates everything.** A Cloudflare Access application sits in front of the Pages project;
   the policy allows exactly one identity (your email via One-Time-PIN, or a Google/GitHub login).
   A `*.pages.dev` URL is otherwise world-reachable, so Access is mandatory, not optional.
4. **Honest trust boundary.** This is the one place the "nothing leaves your machine" promise is
   relaxed, and the docs must say so plainly: your snips are hosted on Cloudflare (encrypted in
   transit and at rest by Cloudflare, readable by Cloudflare as the host) and protected by your
   Access login. If that is ever not acceptable, the fallback is Path 1 (a private always-on box),
   not this. `SECURITY.md` gets a new section describing exactly this.

## 3. What the mirror includes

| Area | In the mirror | How it is served with no server |
| --- | --- | --- |
| Dashboard / stats / heatmap | ✅ | Precomputed JSON + same SQL over the export DB |
| Wrapped (per year) | ✅ | Precomputed JSON |
| Map | ✅ | Points file (id,x,y,c,f) + topics JSON — already precomputed |
| Browse shows / episodes / snips | ✅ | Export DB for lists; lazy content bundles for transcripts |
| Search — Keyword | ✅ | Same FTS5 SQL run in WASM SQLite |
| Search — Meaning | ✅ | Browser query-embed + vector scan |
| Search — Smart (RRF) | ✅ | RRF(k=60) + favorite boost ported to the browser |
| Tags / People / Books / Categories | ✅ (read-only) | Export DB |
| Starred (favorites + bookmarks) | ✅ (snapshot, read-only) | Export DB |
| Ask | ✅ extractive only | Reuses the client search + passage extraction |
| Review, saved searches, sync, settings, backups, NotebookLM export | ❌ hidden | — |

## 4. Architecture

Two new pieces of code plus a publish script. Nothing in `packages/core` or the server changes; the
exporter reads the existing DB, and the static web build swaps its data layer.

### 4.1 Exporter — `resurface export:mirror`

A new CLI command (wired in [cli.ts](../packages/cli/src/cli.ts) next to `import`/`doctor`). Reads the
live DB read-only and writes `%LOCALAPPDATA%\Resurface\mirror\`:

```
mirror/
  index.html, assets/*            # the static-mode web build
  manifest.json                   # build time, counts, schema version, model id
  db/mirror.sqlite.<NNN>          # slim export DB, split into <=10 MiB chunks
  db/config.json                  # sql.js-httpvfs chunk manifest
  vectors/vectors.bin             # int8-quantised, snip order matches an ids file
  vectors/ids.json, scales.json   # row order + dequant scale(s)
  models/all-MiniLM-L6-v2/*       # self-hosted ONNX (q8) + tokenizer
  data/overview.json, wrapped-<year>.json, topics.json, map.json, ...
  data/episodes/<shard>.json      # transcripts + full notes, lazy-loaded
```

### 4.2 Export DB (slim, queried in the browser)

The faithful way to keep search identical is to run the **existing SQL** against a copy of the DB in
the browser. To keep it small and fast:

- Include only read tables: `snips`, `episodes`, `shows`, `tags`, `snip_tags`, `bookmarks`,
  `categories` (+ join tables), and the `snips_fts` virtual table.
- **Exclude** write-only state: review/spaced-repetition tables, `saved_searches`.
- **Drop heavy display text** (`transcript_md`, long `summary_md`) from stored columns — they move to
  the lazy content bundles (§4.5). The FTS index still tokenizes the transcript so recall is
  unchanged; only the stored copy for display is deferred.
- Query in the browser with **sql.js-httpvfs** (SQLite compiled to WASM + an HTTP-range VFS): the
  page downloads only the DB pages a query touches, not the whole file. Cloudflare Pages serves
  static assets with range support.
- **Cloudflare Pages caps files at 25 MiB and 20,000 per deployment.** The httpvfs tooling splits the
  DB into fixed-size chunks for exactly this reason; we target 10 MiB chunks. Content bundles are
  sharded by episode, never one file per snip.

Requires the sql.js WASM build to include FTS5. The stock `sql.js` distribution ships FTS5; if a
pinned build does not, we compile once with `-DSQLITE_ENABLE_FTS5` and vendor the `.wasm`.

### 4.3 Vectors

`snip_vectors` holds normalized float32 (cosine == dot product, per
[embeddings.ts:190](../packages/core/src/embeddings.ts)). Export in the same row order as `ids.json`,
**int8-quantised** (unit vectors quantise cleanly): ~32k × 384 bytes ≈ 12 MiB, one file, under the
25 MiB cap. The browser dequantises once into a `Float32Array` and reuses the exact `nearest()` /
`cosine()` brute-force scan from core — a few tens of milliseconds at 32k, no index needed.

### 4.4 Model, self-hosted

transformers.js normally fetches the model from the HuggingFace CDN. Instead the exporter copies the
already-cached model out of `%LOCALAPPDATA%\Resurface\models` into `mirror/models/`, and the web
build sets `env.allowRemoteModels = false` and `env.localModelPath = "/models/"`. Result: no external
calls, everything self-contained behind Access, ~23 MiB fetched by the browser on the first semantic
query and cached thereafter. Load it lazily — only when the user first switches to Meaning/Smart —
so browse-only sessions never pay for it.

### 4.5 Content bundles (lazy transcripts)

Full note + transcript per snip live in `data/episodes/<shard>.json`, fetched only when a snip is
expanded (read-in-place) or an episode page opens. Keeps the initial load light and the export DB
small, and respects the file-count cap by bundling per episode.

### 4.6 Web "static mode"

A Vite build flag (`VITE_TARGET=static`) selects a static data layer in place of the server API. The
app already fetches same-origin relative paths through one chokepoint (`request()` in
[api.ts:464](../packages/web/src/api.ts)), so the swap is contained:

- **`staticApi.ts`** implements the same function signatures the pages already call, backed by:
  - fetch of the precomputed `data/*.json` for stats/Wrapped/map/topics/lists;
  - sql.js-httpvfs for search, facets, browse and detail queries (reusing the SQL from
    `search.ts` and friends);
  - transformers.js + `vectors.bin` for Meaning, and an RRF(k=60)+boost combiner (ported from the
    server's hybrid path) for Smart.
- A `staticMode` flag hides every write affordance (bookmark stars become read-only, Review / Sync /
  Settings / Saved-searches / NotebookLM nav items are removed) and swaps Ask to extractive-only.
- A small "Mirror · as of <date>" banner reads `manifest.json`.
- Optional: a service worker so revisits are instant and partially offline.

### 4.7 Publish pipeline

`publish-mirror.ps1` (maintainer tool, same spirit as `publish-release.ps1`, ASCII-only, guarded):

1. Refuse if the DB is missing or the tree it would write to is inside the repo.
2. `resurface export:mirror` → build the static web with `VITE_TARGET=static` into `mirror/`.
3. `npx wrangler pages deploy mirror --project-name <your project>` (Direct Upload; no git link).
4. Print the deployment URL.

A `Publish Mirror.bat` wraps it for double-click use; optionally a Windows Scheduled Task runs it
after each sync so the mirror trails the library automatically.

**One-time Cloudflare setup (done once, by hand, in your account — not automatable):**

1. `npx wrangler login`.
2. Create a Pages project with a name of your own (first `wrangler pages deploy` creates it).
3. In the Zero Trust dashboard: add an **Access application** over the project's `*.pages.dev`
   hostname, policy = Allow, include = your email (One-Time-PIN) or Google/GitHub.
4. Confirm an incognito window is blocked until you authenticate.

## 5. Search parity, exactly

- **Keyword:** identical, because it is the same SQL and the same `bm25(snips_fts, 4.0, 2.0, 2.0,
  1.0)` weights and `BOOST_SQL` multiplier run over the same FTS table.
- **Meaning:** the browser embeds the query with the same model and options (`dtype: "q8"`, `pooling:
  "mean"`, `normalize: true`) and scans the same vectors. Guarded by a **parity test**: embed a
  handful of fixture snips in the browser build and assert cosine ≈ 1.0 against their exported
  vectors. If it drifts, the pooling/normalization config is wrong and the test fails loudly.
- **Smart:** RRF(k=60) over the keyword and meaning rankings with the favorite boost, ported verbatim
  from the server so the fused order matches. Each mode reports what its count means, as today.

## 6. Size budget (≈33k snips)

| Asset | Size | When fetched |
| --- | --- | --- |
| App JS/CSS | ~1–2 MiB | load |
| Precomputed JSON (overview, map, topics, Wrapped) | a few MiB | per page |
| `vectors.bin` (int8) | ~12 MiB | first Meaning/Smart query |
| Model (q8 ONNX + tokenizer) | ~23 MiB | first Meaning/Smart query, then cached |
| Export DB chunks | fetched by range | only pages a query touches |
| Content bundles | per episode | only when a snip/episode is opened |

Browse-only sessions stay light; search costs a one-time ~35 MiB the browser caches.

## 7. Phasing

Each phase is independently shippable and independently verifiable behind Access.

- **A — Skeleton + read-only browse.** Exporter emits precomputed JSON + export DB + content bundles
  + manifest; static-mode web for Dashboard, Wrapped, Map, browse, Tags/People/Books/Categories,
  Starred; write UI hidden; publish script + Access. *Acceptance: power the PC off, log in, browse.*
- **B1 — Keyword search.** sql.js-httpvfs over the export DB; facets and filters via the existing SQL.
- **B2 — Meaning + Smart.** Vectors, self-hosted model, browser embed, RRF combiner; parity test.
- **C — Ask + polish.** Extractive Ask over client search; read-in-place transcripts; "as of" banner;
  optional service worker; docs (README "Remote mirror" section, INSTALL steps, SECURITY boundary).

## 8. Testing and acceptance

- Exporter unit tests run against the **synthetic fixture vault** (never the real library): assert
  JSON shapes, that no excluded (write) table is present, file count under 20k, chunk sizes under 25
  MiB, and vector count == snip-with-vector count.
- **Vector parity test** (§5).
- **No-write guard:** grep the static bundle for mutation calls (`POST /api/...`, `DELETE`) and fail
  the build if any survive into static mode.
- **Privacy guards:** publish script refuses when the output dir is inside the repo; a test asserts
  `git status` stays clean after an export.
- Manual acceptance: publish, pull the plug on the PC, exercise every included page from a phone.

## 9. Dependencies and cost

- **Cloudflare Pages** — free. **Cloudflare Access** — free (<=50 users). **`*.pages.dev`** — free;
  no custom domain needed.
- **Wrangler** — free/OSS, maintainer-side (like `publish-release.ps1`).
- New app deps: **sql.js-httpvfs** (MIT) and reuse of the existing **`@huggingface/transformers`**
  (already a dependency) in the web build. No paid service, no API key. Free-only intact.
- The one honest cost is the trust boundary in §2.4, not money.

## 10. Risks and open questions

- **sql.js FTS5 in the shipped WASM** — verify the pinned build includes it; vendor a custom `.wasm`
  if not (§4.2).
- **DB size after slimming** — if the FTS index over transcripts pushes chunk count high, consider
  indexing transcript at reduced weight or truncating transcript tokens (the live app already
  truncates transcript to 600 chars for *embedding*; the FTS index is separate and can follow suit).
- **Mobile memory** — range-VFS avoids loading the whole DB, but confirm on a real phone.
- **Mutable snapshot staleness** — bookmarks/categories shown are as-of last publish; acceptable for
  read-only, documented in the banner.
- **Model licensing for redistribution** — all-MiniLM-L6-v2 is Apache-2.0; self-hosting the weights
  behind your private Access app is fine.

## 11. File-by-file change list

- `packages/core/src/mirror.ts` — new: build the slim export DB, precomputed JSON, quantised vectors,
  content bundles, manifest. Pure functions over an open DB, unit-testable.
- `packages/cli/src/cli.ts` — new `export:mirror` command.
- `packages/web/src/staticApi.ts` — new: static data layer (JSON + sql.js-httpvfs + transformers.js
  + RRF combiner).
- `packages/web/src/api.ts` — factor the entry points so `VITE_TARGET=static` binds to `staticApi`.
- `packages/web/src/*` — `staticMode` flag to hide write UI; extractive-only Ask; "as of" banner.
- `packages/web/vite.config.*` — `VITE_TARGET` define + a `build:mirror` script.
- `publish-mirror.ps1`, `Publish Mirror.bat` — new maintainer publish tooling.
- `packages/core/test/mirror.test.ts`, `packages/web/…parity/no-write tests` — new.
- `README.md` (Remote mirror section), `INSTALL.md` (setup steps), `SECURITY.md` (§2.4 boundary),
  `PLAN.md` (link Phase 7 to this doc).

## 12. As built

### Phase A — skeleton + read-only browse (2026-08-27)

- **Exporter** `packages/core/src/mirror.ts` — `exportMirror(db, outDir, opts)`, pure over an open DB,
  opened read-only by the CLI (`openDb(dbPath, { migrate: false })` — no writer lock, no DDL, the same
  attach the query worker uses, so it can run while the app is live). CLI command `export:mirror`
  (`--db`, `--out`, default out `%LOCALAPPDATA%\Resurface\mirror`). Writes `manifest.json`, `_redirects`
  (SPA fallback), and under `data/`: precomputed JSON (`meta`, `changelog`, `bookmarks`, per-period
  `overview-`/`shows-stats-`/`activity-<p>-<bucket>`/`toptags-`, `calendar-<year>`, `recent`,
  `wrapped-<year>[-<mm>]`, `shows`, `show-detail`, `tags`/`tags-all`, `books`, `people`,
  `book-episodes`, `person-episodes`, `categories`(+`-status`), `topics`(+`-status`), `map`,
  `favorites-timeline`, `bookmarks-timeline`, `embeddings-status`) plus **content bundles sharded by a
  FNV-1a hash of the id mod `SHARD_COUNT` (256)**: `data/episodes/<shard>.json` (full EpisodeDetail),
  `data/snips/<shard>.json` (SnipDetail incl. transcript — serves `/full` and `/hydrate`), and
  `data/{tag,topic,category}-snips/<shard>.json`. Never one file per snip. The client recomputes the
  same shard; the modulus travels in the manifest.
- **Static web** — Vite `define` sets `__STATIC_MODE__` from `VITE_TARGET=static` (`vite.config.ts`,
  declared in `packages/web/src/env.d.ts`). `packages/web/src/api.ts` exports `staticMode` and, at the
  one `request()` chokepoint, routes to `packages/web/src/staticApi.ts` (`staticRequest`) which answers
  every path from the JSON/bundles and returns a real `Response`, so `api`/`postJson`/`del` are
  unchanged. `staticMode` hides all writes: bookmark stars become inert badges (`favorites.tsx`),
  Sync/Review/Ask/digest/saved-searches/exports/dashboard maintenance panels/category+topic build
  buttons all gone; a `MirrorBanner` reads `manifest.buildTime`. Manifest loader lives in
  `packages/web/src/manifest.ts` (shared, breaks an import cycle).
- **Publish** `publish-mirror.ps1` (+ `Publish Mirror.bat`), ASCII, guarded: refuses if the DB is
  missing or the output resolves inside the git work tree; runs the exporter; builds with
  `VITE_TARGET=static`; copies `dist/*` in; refuses if file count >= 20000; **only `-Deploy` uploads**
  (`wrangler pages deploy`, Direct Upload — never git). One-time Access setup documented in INSTALL.md.
- 16 exporter tests. **Deployed by the owner and confirmed working** behind Access with the PC server
  off.

### Phase B1 — keyword search (2026-08-27)

- **The plan's assumption in §10 was WRONG: stock `sql.js` (1.14.2) has NO FTS5** (`no such module:
  fts5` — verified empirically). `sql.js-httpvfs` (0.8.12) bundles its own SQLite-WASM that **does**
  include FTS5/bm25/snippet, so no custom `.wasm` had to be vendored. That WASM is what we use.
- **Slim DB** built in `mirror.ts:buildSlimDb` by `ATTACH`ing a fresh file to the open source
  connection and `INSERT ... SELECT` (bulk, in-process; ~30 s for the whole export on the real 40k
  library, ~230 MiB). Holds `shows/episodes/snips/tags/snip_tags/bookmarks` + a standalone `snips_fts`
  FTS5(title, quote_text, summary_md, transcript_md). **`snips.rowid` is carried across from the source
  so `s.rowid = snips_fts.rowid` still aligns**; `transcript_md` is dropped from the `snips` row
  (indexed for search, not stored). No write-only tables. `optimize` + `VACUUM slim`. Written as ONE
  file `mirror.sqlite3` at the mirror root.
- **CRITICAL DEPLOY FINDING (fixed 2026-08-27): Cloudflare Pages static assets do NOT support HTTP
  range requests** — they return `200` (whole file) with no `Accept-Ranges`, so sql.js-httpvfs's range
  reads got wrong bytes and SQLite failed with `vtable constructor failed: snips_fts`. (Confirmed
  Cloudflare Pages limitation; my local preview server *did* range-serve, which masked it. The original
  chunked/`data/db/*` approach was abandoned.) **Fix: serve the DB from Cloudflare R2** (which does
  support ranges) **via a Pages Function** written into the mirror at `functions/mirrordb.js`. The
  Function reads the `MIRROR_DB` R2 binding and translates the browser's `Range` header into an R2
  ranged `get`, on the same Access-gated hostname. sql.js-httpvfs uses **`serverMode: "full"`** pointed
  at **`/mirrordb`**; manifest carries `db: { serverMode, url, objectKey, databaseLengthBytes,
  requestChunkSize }`. The publish step uploads `mirror.sqlite3` to R2 (`wrangler r2 object put`) and
  **removes it before `pages deploy`** (Pages caps files at 25 MiB). One-time setup adds: create an R2
  bucket and bind it as `MIRROR_DB` in the Pages project (INSTALL.md §5).
- **ROUTING (took two iterations, 2026-08-27): use `_worker.js` advanced mode.** The
  `functions/`-directory approach never invoked on the real deploy — the request to the DB route kept
  returning `index.html` (the SPA `_redirects` `/*` fallback), whether named `functions/db/[[path]].js`
  (brackets are globs wrangler drops on Windows; `.sqlite3` reads as a missing static asset) OR the
  clean `functions/mirrordb.js` + `_routes.json`. So the exporter now writes a **single `_worker.js` at
  the deploy root** (Cloudflare Pages *advanced mode*), the one entry point for every request that
  nothing can shadow. It serves **`/mirrordb`** (R2 range), answers **`/mirrordb/ping`** (a JSON probe:
  `{worker, MIRROR_DB, dbObject}` — open in a browser to see if the worker deployed, the binding exists,
  and the DB object is present), and delegates everything else to `env.ASSETS.fetch` (static + SPA
  fallback). No `functions/`, no `_routes.json`. Worker logic (HEAD/Content-Length, normal/clamped/
  suffix ranges, 416, 500-on-missing-binding, ping, ASSETS delegation) verified byte-exact by a mock-R2
  harness (16/16). **The live `_worker.js` deploy is what the owner is confirming now.**
- `packages/web/src/searchDb.ts` wires the worker (`sql.js-httpvfs/dist/{sqlite.worker.js,sql-wasm.wasm}`
  via `?url` imports — declared in `env.d.ts`) and **ports the search SQL verbatim from
  `packages/core/src/search.ts`** (same MATCH, `bm25(snips_fts, 4.0, 2.0, 2.0, 1.0)`, star boost,
  `snippet()`, tag facets). Also exports `hydrateHits`, `applyFilters`, `siblingIds` for B2.
- Verified in browser against a range-serving endpoint (the R2 Function's behaviour): keyword "baptism"
  → 921 hits ~415 ms, smart blends keyword + meaning, live facets. Tests open the single DB file and run
  an FTS5 bm25 query + assert no write-only tables / no stored transcript, and that the R2 Function was
  written. **The R2 Function itself is only exercised in production** (needs wrangler + R2) — it mirrors
  the preview server's range behaviour the client was verified against.

### Phase B2 — meaning + smart (2026-08-27)

- **Vectors** `mirror.ts:exportVectors` — int8-quantised (`scale = 1/127`; unit vectors quantise
  cleanly), row order matches `data/vectors/ids.json`, one `data/vectors/vectors.bin` (~15 MiB at 40k,
  under the file cap). `packages/web/src/vectors.ts` dequantises once and runs the exact brute-force
  `nearest()` from core.
- **Model** `mirror.ts:bundleModel` copies `%LOCALAPPDATA%\Resurface\models\Xenova\all-MiniLM-L6-v2\*`
  into `<mirror>/models/`. `packages/web/src/embed.ts` runs it with transformers.js, **same options as
  the server** (dtype q8, mean pooling, normalize). Gotchas: in the browser `env.allowLocalModels`
  defaults to **false**, so it must be set true alongside `allowRemoteModels = false`;
  `numThreads = 1` because Cloudflare Pages sets no COOP/COEP, so SharedArrayBuffer (wasm threads) is
  unavailable. **The ONNX-runtime wasm needs no manual copy** — onnxruntime-web references it via
  `new URL(import.meta.url)`, so Vite emits it into `assets/` and ort auto-locates it (an earlier
  `?url` import failed: onnxruntime-web hides its dist behind package `exports`).
- `packages/web/src/semantic.ts` ports `semanticSearch` and the `RRF(k=60)` + ⭐/🔖 boost
  `hybridSearch` verbatim; `packages/web/src/webRelated.ts` ports `relatedSnips` (uses a snip's stored
  vector, no model — same-episode siblings excluded). staticApi **lazily `import()`s** these so
  browse/keyword sessions never pull transformers.js — it code-splits into a `semantic-*.js` chunk
  (~231 KiB gz). `embeddings-status.json` reports `embedded > 0` only when BOTH vectors and model are
  present, so the UI offers meaning/smart only when they are (else keyword, like the live app before
  its index is built).
- Verified in browser: smart (RRF blend), meaning-only (natural-language query, model cached ~274 ms),
  and "Similar snips" (cosine neighbours). Vector-parity test asserts int8 round-trip cosine > 0.998.

### Sizes, deps, status

- Real export (40,615 snips): ~680 Pages files + `mirror.sqlite3` (~230 MiB, → R2, NOT a Pages file).
  Largest deployed file 21.9 MiB (model onnx) — within Cloudflare's 20,000-file / 25-MiB-per-file caps.
  Keyword search fetches only the DB pages a query touches (R2 range gets, via the Function); first
  meaning search downloads ~58 MiB once (model ~22 + ort wasm ~21 + vectors ~15), then cached;
  browse/keyword otherwise stay light (~200 KiB gz).
- New web deps: `sql.js-httpvfs` (+ its `comlink`), and `@huggingface/transformers` declared directly
  in `packages/web/package.json`. `214` tests pass, typecheck clean, both server and static builds work.
- **Deviations from the plan text:** stock-sql.js-FTS5 assumption wrong (see B1); **Cloudflare Pages
  can't range-serve, so the keyword DB is served from R2 via a Pages Function, not from Pages chunks**
  (see B1 — this changed the exporter output, manifest.db shape, publish flow, and adds a one-time R2
  setup); no `build:mirror` npm script (the publish script sets `VITE_TARGET` itself); the ort wasm
  self-hosts via Vite rather than a manual copy.
- **Status 2026-08-31:** Phase A + B1 + B2 all **deployed and working in production**. B1/B2's first
  deploy returned nothing (Pages no-range limit) and was reworked to serve the DB from **R2 via a
  `_worker.js` (advanced mode)** — the live path (`/mirrordb/ping` → `worker:"ok"`) is confirmed on the
  real deploy, so the R2 Function + one-time R2 setup are now exercised in production.
- **Two post-launch fixes (2026-08-31):**
  1. **Performance — DB page size 4096 → 32768.** Each DB page is range-read from R2 as one network
     round-trip, so a full-text query (hundreds of pages) crawled on Cloudflare while being instant on
     localhost. `buildSlimDb` now rewrites the built file with `PRAGMA page_size = 32768; VACUUM;` on a
     **standalone** connection (a schema-qualified pragma on the ATTACHed DB does not stick), and
     `requestChunkSize` matches. Verified correct locally; **a re-deploy carrying the 32768-page DB may
     still be pending** — if production search is still slow, run `.\publish-mirror.ps1 -Deploy` and
     confirm `/mirrordb/ping`.
  2. **Publish no longer clobbers the local app.** `publish-mirror.ps1` used to build the static web
     into `packages/web/dist` — the same folder the live app serves — so after publishing, `Start
     Resurface.bat` (which rebuilds `dist` only when missing) kept serving the read-only build. The
     script now builds the static bundle into a **temp dir** (`%TEMP%\resurface-static-dist`) and copies
     from there, leaving `dist` untouched. One-line manual cure if ever stuck read-only: `npm run build:web`.
- **DB split into R2 parts (2026-10-30).** The keyword DB reached 314 MiB (57,667 snips) and `wrangler r2
  object put` refuses objects over 300 MiB. `buildSlimDb` now builds under `r2/` in the mirror folder and
  splits the file into **128 MiB parts** named for the build (`mirror-<yyyymmddThhmmssZ>.000`, `.001`, ...;
  manifest `db: { url, parts, partBytes, databaseLengthBytes, requestChunkSize }`). The generated
  `_worker.js` bakes in those keys and sizes and stitches a range that crosses a part boundary (streamed
  part after part; `FixedLengthStream` in Workers), so the browser still sees one file in sql.js-httpvfs
  "full" mode. The DB URL carries `?b=<build id>`, so an immutable-cached range can never outlive a
  republish. `publish-mirror.ps1` uploads each part (retrying each), deploys Pages, and only then deletes
  the previous build's parts, tracked by object name in `%LOCALAPPDATA%\Resurface\mirror-r2-keys.txt`
  (the first run deletes the old single `mirror.sqlite3` object instead). A failed upload leaves the live
  site on its old parts. Tested by running the generated worker against a mock R2 bucket over many small
  parts, byte-exact across 1, 2 and 3 parts; the real DB splits into 128 + 128 + 58 MiB.
- **Big tags paged, vectors split (2026-12-02).** The next publish hit Pages' 25 MiB per-file cap:
  `data/tag-snips/171.json` was 27.7 MiB because the biggest tag's whole snip list (each preview carries
  its summary, ~10 KiB) sat in its shard. A tag over **200** snips now keeps only its first page in the
  shard, with `count` and a `pages` list of `data/tag-pages/<tag index>-<n>.json` files (named by
  position, since tag keys are free text). `web/src/tagPages.ts` `tagSlice` fetches only the pages a
  request reaches. Oldest-first is not the plain reverse of the stored list: the live query orders by
  episode date then position in the episode, so the slicer reverses the date runs and keeps each run's
  order, pulling in the whole run the cut falls in. The old mirror reversed everything, which listed
  snips within an episode backwards; that is fixed too. `vectors.bin` (24.2 MiB, nearly at the cap) is
  now `vectors-NNN.bin` parts of whole rows, at most 16 MiB each (`manifest.vectors.files`), joined by
  the client. `publish-mirror.ps1` now refuses any non-`r2\` file over 25 MiB **before** uploading anything.
  Tested: every tag × both orders × every limit matches core `tagSnips`; vectors round-trip across 3 parts.
  Real data (66,216 snips): largest Pages file 16 MiB, 691 files.
- **Committed** as `48ab2f7` (2026-11-02) on the private `resurface-dev` remote: the mirror feature,
  R2 parts, parser v4, History tab. The tag paging / vector split above came after it.

### Still to do — Phase C (next)

Extractive **Ask** in the mirror (reuse the client hybrid search + passage extraction; LLM/Ollama stays
off — extractive only); an optional **service worker** for instant revisits and partial offline; and the
**README "Remote mirror" section** (INSTALL and SECURITY are already done). Read-in-place transcripts and
the "as of" banner shipped in Phase A already.
