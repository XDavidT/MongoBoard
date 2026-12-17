// Column logic for the table view. Pure functions so they can be unit tested.
import type { ResultDoc, TreeNode } from "../api";

export interface Column {
  /** Stable id: JSON of the field path (keys may contain dots). */
  id: string;
  /** Field names from the document root, e.g. ["driver", "id"]. */
  path: string[];
  /** Dotted path as people type it in a filter. */
  label: string;
  /** Some document has a non-empty object here, so the column can open into sub-columns. */
  expandable: boolean;
  expanded: boolean;
  /** The column of an opened object that keeps values which aren't objects. */
  rest?: boolean;
  /** First sub-column of an opened object with no "(other)" column: the id of that object, so it can be closed here. */
  closes?: string;
}

export const colId = (path: string[]) => JSON.stringify(path);

/** Most columns shown at once; wide collections are cut here. */
export const MAX_COLUMNS = 300;

/** The node at `path` under a document's tree, or undefined when the field is missing. */
export function cellNode(doc: TreeNode, path: string[]): TreeNode | undefined {
  let node: TreeNode | undefined = doc;
  for (const key of path) {
    if (!node?.children || node.typeName === "Array") return undefined;
    node = node.children.find((c) => c.key === key);
  }
  return node;
}

const isObject = (n: TreeNode | undefined) => !!n && n.typeName === "Object";

/**
 * Columns for a page of documents: every top-level field in first-seen order, `_id` first.
 * Object fields listed in `expanded` open into one column per sub-field. If some documents
 * hold something other than an object there, the opened field keeps a column for those values.
 */
export function tableColumns(docs: ResultDoc[], expanded: Set<string>): Column[] {
  const out: Column[] = [];
  const build = (parents: TreeNode[], path: string[]) => {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const p of parents) {
      for (const c of p.children ?? []) {
        if (!seen.has(c.key)) {
          seen.add(c.key);
          keys.push(c.key);
        }
      }
    }
    if (path.length === 0 && seen.has("_id")) {
      keys.splice(keys.indexOf("_id"), 1);
      keys.unshift("_id");
    }
    for (const key of keys) {
      if (out.length >= MAX_COLUMNS) return;
      const sub = [...path, key];
      const id = colId(sub);
      const nodes = parents.map((p) => p.children?.find((c) => c.key === key));
      const objects = nodes.filter((n): n is TreeNode => !!n && isObject(n) && (n.children?.length ?? 0) > 0);
      const expandable = objects.length > 0;
      const open = expandable && expanded.has(id);
      if (!open) {
        out.push({ id, path: sub, label: sub.join("."), expandable, expanded: false });
        continue;
      }
      const others = nodes.some((n) => n && !isObject(n));
      if (others) out.push({ id, path: sub, label: sub.join("."), expandable, expanded: true, rest: true });
      const first = out.length;
      build(objects, sub);
      if (!others && out[first] && !out[first].closes) out[first].closes = id;
    }
  };
  build(
    docs.map((d) => d.tree),
    [],
  );
  return out;
}

/** The value a cell shows. Opened objects keep only their non-object values in the "rest" column. */
export function cellValue(doc: TreeNode, col: Column): TreeNode | undefined {
  const node = cellNode(doc, col.path);
  if (col.rest && isObject(node)) return undefined;
  return node;
}

/** Default width in pixels from the values on the page. */
export function defaultWidth(docs: ResultDoc[], col: Column): number {
  if (col.path.length === 1 && col.path[0] === "_id") return 230;
  // The header shows the whole dotted path, plus a chevron for each control in front of it.
  const controls = (col.expandable ? 1 : 0) + (col.closes ? 1 : 0);
  let longest = col.label.length + (col.rest ? 8 : 0) + controls * 3 + 1;
  for (const d of docs.slice(0, 100)) {
    const n = cellValue(d.tree, col);
    if (n) longest = Math.max(longest, n.value.length);
  }
  return Math.round(Math.min(320, Math.max(90, longest * 7.4 + 28)));
}
