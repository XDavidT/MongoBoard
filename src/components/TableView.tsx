import { useEffect, useRef, useState } from "react";
import type { ResultDoc, TreeNode } from "../api";
import { Chevron, Link } from "./Icons";
import { Highlight } from "./Highlight";
import type { FieldInfo } from "./TreeView";
import { cellValue, defaultWidth, type Column } from "./table";

export interface TableHit {
  doc: number;
  col: string;
  occ: number;
}

interface Props {
  docs: ResultDoc[];
  columns: Column[];
  onToggleColumn: (id: string) => void;
  /** Top-level fields filled by a lookup: their headers get a join mark. */
  joined: Map<string, string>;
  selectedDoc: number | null;
  onSelectDoc: (index: number) => void;
  onOpenDoc: (index: number) => void;
  find?: { query: string; current: TableHit | null };
  onCellContextMenu?: (e: React.MouseEvent, docIndex: number, field: FieldInfo | null) => void;
}

/** One row per document, one column per field. Objects open into sub-columns; arrays and objects open in a popover. */
export function TableView({ docs, columns, onToggleColumn, joined, selectedDoc, onSelectDoc, onOpenDoc, find, onCellContextMenu }: Props) {
  const q = find?.query ?? "";
  const cur = find?.current ?? null;
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [pop, setPop] = useState<{ node: TreeNode; label: string; x: number; y: number } | null>(null);
  const box = useRef<HTMLTableElement>(null);

  const width = (c: Column) => widths[c.id] ?? defaultWidth(docs, c);

  function startResize(e: React.MouseEvent, c: Column) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = width(c);
    const move = (ev: MouseEvent) => setWidths((w) => ({ ...w, [c.id]: Math.max(60, Math.round(startW + ev.clientX - startX)) }));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (!docs.length) return;
    const at = selectedDoc ?? -1;
    if (e.key === "ArrowDown") onSelectDoc(Math.min(docs.length - 1, at + 1));
    else if (e.key === "ArrowUp") onSelectDoc(Math.max(0, at - 1));
    else if (e.key === "Enter" && selectedDoc !== null) onOpenDoc(selectedDoc);
    else return;
    e.preventDefault();
    requestAnimationFrame(() => box.current?.querySelector("tr[aria-selected=true]")?.scrollIntoView({ block: "nearest" }));
  }

  const total = 52 + columns.reduce((n, c) => n + width(c), 0);

  return (
    <>
      <table
        ref={box}
        className="table-view"
        role="grid"
        aria-label="Documents"
        aria-rowcount={docs.length}
        tabIndex={0}
        onKeyDown={onKeyDown}
        style={{ width: total }}
      >
        <colgroup>
          <col style={{ width: 52 }} />
          {columns.map((c) => (
            <col key={c.id} style={{ width: width(c) }} />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th className="row-no" scope="col">#</th>
            {columns.map((c) => {
              const name = c.path[c.path.length - 1];
              const parent = c.rest ? c.path.join(".") : c.path.slice(0, -1).join(".");
              return (
                <th key={c.id} scope="col" title={c.label} aria-sort="none">
                  <span className="th-inner">
                    {c.closes && (
                      <button
                        className="chev open"
                        aria-label={`Close ${(JSON.parse(c.closes) as string[]).join(".")} back into one column`}
                        title={`Close ${(JSON.parse(c.closes) as string[]).join(".")}`}
                        onClick={() => onToggleColumn(c.closes!)}
                      >
                        <Chevron />
                      </button>
                    )}
                    {c.expandable && (
                      <button
                        className={`chev ${c.expanded ? "open" : ""}`}
                        aria-label={`${c.expanded ? "Close" : "Open"} ${c.label} into columns`}
                        onClick={() => onToggleColumn(c.id)}
                      >
                        <Chevron />
                      </button>
                    )}
                    {joined.has(c.path[0]) && (
                      <span className="join-mark" title={`Joined from ${joined.get(c.path[0])}`}>
                        <Link size={12} />
                      </span>
                    )}
                    <span className="th-label">
                      {c.rest ? (
                        <>
                          {parent} <span className="muted">(other)</span>
                        </>
                      ) : (
                        <>
                          {parent && <span className="muted">{parent}.</span>}
                          {name}
                        </>
                      )}
                    </span>
                  </span>
                  <span className="col-resize" role="separator" aria-label={`Resize ${c.label}`} onMouseDown={(e) => startResize(e, c)} />
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {docs.map((d, i) => (
            <tr
              key={i}
              aria-selected={i === selectedDoc}
              className={i === selectedDoc ? "selected" : ""}
              onClick={() => onSelectDoc(i)}
              onDoubleClick={() => onOpenDoc(i)}
              onContextMenu={(e) => {
                e.preventDefault();
                onSelectDoc(i);
                onCellContextMenu?.(e, i, null);
              }}
            >
              <td className="row-no">{d.tree.key.match(/^\((\d+)\)/)?.[1] ?? i + 1}</td>
              {columns.map((c) => {
                const n = cellValue(d.tree, c);
                const nested = !!n?.children;
                const here = cur && cur.doc === i && cur.col === c.id ? cur.occ : undefined;
                return (
                  <td
                    key={c.id}
                    className={n ? `v ${n.typeName} selectable` : "missing"}
                    title={n && !nested ? n.value : undefined}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onSelectDoc(i);
                      onCellContextMenu?.(
                        e,
                        i,
                        n ? { path: c.label, value: n.value, typeName: n.typeName, scalar: !nested } : null,
                      );
                    }}
                  >
                    {n && nested ? (
                      <button
                        className="cell-open"
                        onClick={(e) => {
                          onSelectDoc(i);
                          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                          setPop({ node: n, label: c.label, x: r.left, y: r.bottom + 4 });
                        }}
                      >
                        <Highlight text={n.value} query={q} currentIndex={here} />
                      </button>
                    ) : n ? (
                      <Highlight text={n.value} query={q} currentIndex={here} />
                    ) : null}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {pop && <ValuePopover {...pop} onClose={() => setPop(null)} />}
    </>
  );
}

/** A nested value opened from a table cell, as a small tree. */
function ValuePopover({ node, label, x, y, onClose }: { node: TreeNode; label: string; x: number; y: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<Set<string>>(() => new Set(["r"]));
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);

  const left = Math.max(8, Math.min(x, window.innerWidth - 440));
  const top = Math.min(y, window.innerHeight - 200);
  const rows: { path: string; depth: number; n: TreeNode }[] = [];
  const walk = (n: TreeNode, path: string, depth: number) => {
    n.children?.forEach((c, i) => {
      const p = `${path}/${i}`;
      rows.push({ path: p, depth, n: c });
      if (c.children && open.has(p)) walk(c, p, depth + 1);
    });
  };
  walk(node, "r", 0);

  return (
    <div ref={ref} className="value-popover" role="dialog" aria-label={label} style={{ left, top }}>
      <div className="row" style={{ padding: "8px 10px", borderBottom: "1px solid var(--border)", gap: 8 }}>
        <span className="mono" style={{ fontWeight: 600, fontSize: 12 }}>{label}</span>
        <span className="muted" style={{ fontSize: 12 }}>{node.value}</span>
      </div>
      <div style={{ overflow: "auto", maxHeight: 340, padding: "4px 0" }}>
        {rows.map(({ path, depth, n }) => (
          <div key={path} className="pop-row" style={{ paddingLeft: 8 + depth * 16 }}>
            {n.children && n.children.length ? (
              <button
                className={`chev ${open.has(path) ? "open" : ""}`}
                aria-label={`${open.has(path) ? "Collapse" : "Expand"} ${n.key}`}
                onClick={() =>
                  setOpen((s) => {
                    const next = new Set(s);
                    if (next.has(path)) next.delete(path);
                    else next.add(path);
                    return next;
                  })
                }
              >
                <Chevron />
              </button>
            ) : (
              <span className="chev-spacer" />
            )}
            <span className="mono pop-key">{n.key}</span>
            <span className={`v ${n.typeName} selectable pop-val`}>{n.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
