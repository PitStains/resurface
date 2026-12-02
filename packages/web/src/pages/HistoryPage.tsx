import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api, type HistoryEntry } from "../api.ts";
import { fmtDate } from "../format.ts";

function monthLabel(date: string | null): string {
  if (!date) return "Undated";
  return new Date(date.slice(0, 7) + "-15T12:00:00").toLocaleDateString(undefined, {
    year: "numeric",
    month: "long",
  });
}

/**
 * Every episode listened to, in date order, as podcast › episode. Snipd exports
 * no play history, so an episode is dated by the day it was last snipped.
 */
export default function HistoryPage() {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [order, setOrder] = useState<"desc" | "asc">("desc");

  useEffect(() => {
    const load = () => api<HistoryEntry[]>("/api/history").then(setEntries);
    load();
    window.addEventListener("resurface:synced", load);
    return () => window.removeEventListener("resurface:synced", load);
  }, []);

  // The server sends oldest first with undated episodes last; newest first
  // reverses the dated part and keeps the undated ones at the end either way.
  const months = useMemo(() => {
    if (!entries) return [];
    const dated = entries.filter((e) => e.date);
    const list = [...(order === "desc" ? dated.reverse() : dated), ...entries.filter((e) => !e.date)];
    const groups: { label: string; rows: HistoryEntry[] }[] = [];
    for (const e of list) {
      const label = monthLabel(e.date);
      if (groups.at(-1)?.label !== label) groups.push({ label, rows: [] });
      groups.at(-1)!.rows.push(e);
    }
    return groups;
  }, [entries, order]);

  const dated = entries?.filter((e) => e.date) ?? [];

  return (
    <div className="mx-auto max-w-3xl">
      <div className="mb-1 flex flex-wrap items-center gap-3">
        <h1 className="text-lg font-semibold">Listen history</h1>
        <button
          className="card ml-auto px-2 py-1 text-sm"
          onClick={() => setOrder(order === "desc" ? "asc" : "desc")}
        >
          {order === "desc" ? "Newest first ↓" : "Oldest first ↑"}
        </button>
      </div>
      <p className="muted mb-4 text-xs">
        {entries === null
          ? "Loading…"
          : `${entries.length.toLocaleString()} episodes` +
            (dated.length > 0 ? ` · ${fmtDate(dated[0].date)} – ${fmtDate(dated.at(-1)!.date)}` : "") +
            " · dated by the day you last snipped each one (Snipd exports no play history)"}
      </p>

      {entries?.length === 0 && (
        <p className="muted mt-8 text-center text-sm">No episodes yet. Sync your vault to fill this in.</p>
      )}

      {months.map((m) => (
        <section key={m.label} className="mb-6">
          <h2 className="mb-2 border-b hairline pb-1 text-sm font-semibold">
            {m.label} <span className="muted font-normal">· {m.rows.length.toLocaleString()}</span>
          </h2>
          <ol className="space-y-1 text-sm">
            {m.rows.map((e, i) => (
              <li key={e.id} className="flex gap-3">
                {/* The date shows once per day; the rest of that day's rows align under it. */}
                <span className="muted w-24 shrink-0 text-xs leading-5 tabular-nums">
                  {i === 0 || m.rows[i - 1].date !== e.date ? (e.date ? fmtDate(e.date) : "") : ""}
                </span>
                <span className="min-w-0">
                  <Link to={`/shows/${e.showId}`} className="muted hover:underline">
                    {e.showTitle}
                  </Link>
                  <span className="muted"> › </span>
                  <Link to={`/episodes/${e.id}`} className="hover:underline">
                    {e.title}
                  </Link>
                </span>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
