import { useEffect, useState } from "react";
import { staticMode } from "../api.ts";

/**
 * "Mirror · as of <date>" — the honest banner on the read-only static build.
 * It reflects the last publish, not live data, so it says so plainly, once, at
 * the top of every page. Renders nothing in the normal server build.
 */
export default function MirrorBanner() {
  const [asOf, setAsOf] = useState<string | null>(null);

  useEffect(() => {
    if (!staticMode) return;
    fetch("/manifest.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((m) => setAsOf(m?.buildTime ?? null))
      .catch(() => {});
  }, []);

  if (!staticMode) return null;

  const when = asOf
    ? new Date(asOf).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : null;

  return (
    <div
      className="border-b px-4 py-2 text-sm"
      style={{ background: "var(--series-1-soft)" }}
    >
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-2 gap-y-1">
        <strong>Mirror</strong>
        <span className="muted">
          read-only snapshot{when ? ` · as of ${when}` : ""}. Bookmarking, review, search and sync live on
          the home app.
        </span>
      </div>
    </div>
  );
}
