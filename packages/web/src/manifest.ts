/**
 * The mirror manifest, fetched once and shared by the static data layer and the
 * search modules. Carries the shard modulus (Phase A content bundles) and the
 * search-layer wiring (Phase B: the slim-DB chunking and vector metadata).
 */

/** How the browser reaches the R2-backed keyword DB (range-served by the site's worker). */
export interface MirrorDbInfo {
  serverMode: "full";
  url: string;
  parts: string[];
  partBytes: number;
  databaseLengthBytes: number;
  requestChunkSize: number;
}
export interface MirrorVectorsInfo {
  count: number;
  dim: number;
  scale: number;
  /** Row-ordered part files under data/vectors/; joined they match ids.json. */
  files: string[];
}
export interface MirrorManifest {
  shardCount: number;
  model: string;
  db: MirrorDbInfo | null;
  vectors: MirrorVectorsInfo | null;
  modelBundled: boolean;
}

let manifestPromise: Promise<MirrorManifest> | null = null;

export function mirrorManifest(): Promise<MirrorManifest> {
  const fallback: MirrorManifest = {
    shardCount: 256,
    model: "Xenova/all-MiniLM-L6-v2",
    db: null,
    vectors: null,
    modelBundled: false,
  };
  return (manifestPromise ??= fetch("/manifest.json")
    .then((r) => (r.ok ? r.json() : fallback))
    .then((m) => ({ ...fallback, ...m }))
    .catch(() => fallback));
}
