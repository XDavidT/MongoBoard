import { useMemo } from "react";
import { ResultDoc, TreeNode } from "../api";
import { Chevron } from "./Icons";
import { Highlight } from "./Highlight";

const BADGE: Record<string, string> = {
  ObjectId: "id", String: "Aa", Int32: "#", Int64: "#L", Double: "#.#", Decimal128: "#D",
  Boolean: "T/F", Date: "dt", Object: "{ }", Array: "[ ]", Document: "{ }", Null: "∅",
  Binary: "01", UUID: "uid", Regex: "/./", Timestamp: "ts", Undefined: "?", MinKey: "min", MaxKey: "max",
  JavaScript: "js", Symbol: "sym", DBPointer: "ptr",
};

interface Row {
  path: string;
  /** Field names from the document root, e.g. ["stops", "0", "zip"]. */
  keyPath: string[];
  depth: number;
  node: TreeNode;
  docIndex: number;
}

interface Props {
  docs: ResultDoc[];
  expanded: Set<string>;
  onToggle: (path: string) => void;
  selectedDoc: number | null;
  onSelectDoc: (index: number) => void;
  onOpenDoc: (index: number) => void;
  /** Find-in-results: text to highlight and the match that is "current". */
  find?: { query: string; current: TreeHit | null };
  onRowContextMenu?: (e: React.MouseEvent, docIndex: number, field: FieldInfo | null) => void;
}

/** The field a context menu was opened on (null = the document row itself). */
export interface FieldInfo {
  path: string;
  value: string;
  typeName: string;
  scalar: boolean;
}

export interface TreeHit {
  path: string;
  part: "key" | "value";
  occ: number;
}

/** Key / Value / Type tree. Every row belongs to one document; clicking any row selects that document. */
export function TreeView({ docs, expanded, onToggle, selectedDoc, onSelectDoc, onOpenDoc, find, onRowContextMenu }: Props) {
  const q = find?.query ?? "";
  const cur = find?.current ?? null;
  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (node: TreeNode, path: string, depth: number, docIndex: number, keyPath: string[]) => {
      out.push({ path, keyPath, depth, node, docIndex });
      if (node.children && expanded.has(path)) {
        node.children.forEach((child, i) =>
          walk(child, `${path}/${i}`, depth + 1, docIndex, [...keyPath, child.key.replace(/^\[(\d+)\]$/, "$1")]),
        );
      }
    };
    docs.forEach((d, i) => walk(d.tree, `d${i}`, 0, i, []));
    return out;
  }, [docs, expanded]);

  return (
    <div className="tree" role="treegrid" aria-label="Documents" aria-multiselectable={false}>
      <div className="grid-head" role="row">
        <span role="columnheader">Key</span>
        <span role="columnheader">Value</span>
        <span role="columnheader">Type</span>
      </div>
      {rows.map(({ path, keyPath, depth, node, docIndex }) => {
        const isOpen = expanded.has(path);
        const hasKids = !!node.children && node.children.length > 0;
        return (
          <div
            key={path}
            role="row"
            aria-level={depth + 1}
            aria-expanded={hasKids ? isOpen : undefined}
            aria-selected={docIndex === selectedDoc}
            className={`grid-row ${docIndex === selectedDoc ? "selected" : ""}`}
            onClick={() => onSelectDoc(docIndex)}
            onContextMenu={(e) => {
              e.preventDefault();
              onSelectDoc(docIndex);
              onRowContextMenu?.(
                e,
                docIndex,
                depth === 0 ? null : { path: keyPath.join("."), value: node.value, typeName: node.typeName, scalar: !node.children },
              );
            }}
            onDoubleClick={() => (depth === 0 ? onOpenDoc(docIndex) : hasKids && onToggle(path))}
          >
            <span role="gridcell" className="cell tree-key" style={{ paddingLeft: 8 + depth * 20 }}>
              {hasKids ? (
                <button
                  className={`chev ${isOpen ? "open" : ""}`}
                  aria-label={`${isOpen ? "Collapse" : "Expand"} ${node.key}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggle(path);
                  }}
                >
                  <Chevron />
                </button>
              ) : (
                <span className="chev-spacer" />
              )}
              <span className="badge" aria-hidden="true">{BADGE[node.typeName] ?? "·"}</span>
              <span className={`label ${depth === 0 ? "doc" : ""}`}>
                <Highlight text={node.key} query={q} currentIndex={cur && cur.path === path && cur.part === "key" ? cur.occ : undefined} />
              </span>
            </span>
            <span role="gridcell" className={`cell v ${node.typeName} selectable`} title={node.value}>
              <Highlight text={node.value} query={q} currentIndex={cur && cur.path === path && cur.part === "value" ? cur.occ : undefined} />
            </span>
            <span role="gridcell" className="cell type-cell">{node.typeName}</span>
          </div>
        );
      })}
    </div>
  );
}
