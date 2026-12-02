import type { ReactNode } from "react";

/**
 * Inline **bold** and *italic*. Everything else stays literal text: this builds
 * React nodes, never HTML, so nothing in a note can inject markup.
 */
function inline(text: string): ReactNode[] {
  return text.split(/\*\*([^*]+)\*\*/g).flatMap((p, j) =>
    j % 2 === 1
      ? [<strong key={`b${j}`}>{p}</strong>]
      : p
          .split(/\*(?=\S)([^*]+?)(?<=\S)\*/g)
          .map((q, k) => (k % 2 === 1 ? <em key={`i${j}-${k}`}>{q}</em> : q))
  );
}

/**
 * Minimal safe renderer for the markdown subset in Snipd exports: headings at
 * any level (notes written with Snipd's chat use `#` and `##` inside a snip),
 * bullets, quote lines, bold and italic.
 */
export default function Md({ text, className }: { text: string; className?: string }) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  return (
    <div className={className}>
      {lines.map((line, i) => {
        const heading = line.match(/^(#{1,6})\s+(.*)$/);
        if (heading) {
          // The heading's own weight carries the emphasis; drop bold markers.
          const size = heading[1].length <= 2 ? "text-base" : "text-sm";
          return (
            <div key={i} className={`mb-1 mt-3 ${size} font-semibold`}>
              {inline(heading[2].replace(/\*\*/g, ""))}
            </div>
          );
        }
        const quote = line.match(/^\s*>\s?(.*)$/);
        if (quote) {
          if (quote[1].trim() === "") return null;
          return (
            <blockquote key={i} className="muted mb-1 border-l-2 border-current pl-3 italic">
              {inline(quote[1])}
            </blockquote>
          );
        }
        const isBullet = /^\s*[-*]\s+/.test(line);
        const rendered = inline(line.replace(/^\s*[-*]\s+/, ""));
        return isBullet ? (
          <div key={i} className="flex gap-2">
            <span className="muted">•</span>
            <span>{rendered}</span>
          </div>
        ) : (
          <p key={i} className="mb-2">
            {rendered}
          </p>
        );
      })}
    </div>
  );
}
