/** Renders `text` with case-insensitive matches of `query` wrapped in <mark>. */
export function Highlight({ text, query, currentIndex }: { text: string; query: string; currentIndex?: number }) {
  if (!query) return <>{text}</>;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let pos = 0;
  let n = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) {
    if (i > pos) parts.push(text.slice(pos, i));
    const current = currentIndex === n;
    parts.push(
      <mark key={i} className={current ? "find-hit current" : "find-hit"} data-current={current || undefined}>
        {text.slice(i, i + q.length)}
      </mark>,
    );
    pos = i + q.length;
    n++;
  }
  if (pos < text.length) parts.push(text.slice(pos));
  return <>{parts}</>;
}

/** Number of case-insensitive matches of `query` in `text`. */
export function countMatches(text: string, query: string): number {
  if (!query) return 0;
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  let n = 0;
  for (let i = lower.indexOf(q); i !== -1; i = lower.indexOf(q, i + q.length)) n++;
  return n;
}
