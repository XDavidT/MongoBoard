import type { TreeNode } from "../api";

/**
 * Field-name autocomplete for the FILTER / PROJECT / SORT boxes.
 * Pure text logic, kept out of React so it is easy to test.
 */

export type QueryKind = "filter" | "project" | "sort";

/** Where the cursor is typing a key, and what to replace when a suggestion is picked. */
export interface KeyContext {
  /** Start and end of the text a suggestion replaces (includes the quotes of a quoted key). */
  from: number;
  to: number;
  /** What has been typed so far, without quotes. */
  prefix: string;
  /** The key is inside quotes; keep that quote character. */
  quote: '"' | "'" | null;
  /** "doc": a document level (fields, $and, $or…). "field": inside `field: { … }` ($gt, $in…). */
  level: "doc" | "field";
  /** No `{` yet: the pick is wrapped in `{ … }`. */
  wrap: boolean;
}

export interface Suggestion {
  label: string;
  kind: "field" | "operator";
  /** Text inserted for the pick; `|` marks where the cursor goes. */
  insert: string;
  /** Short note shown on the right. */
  detail?: string;
}

const IDENT = /[A-Za-z0-9_.$-]/;
const BARE_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** The key being typed at `cursor`, or null when the cursor is on a value. */
export function keyContext(text: string, cursor: number): KeyContext | null {
  // Walk up to the cursor once, tracking strings and the open { / [ brackets.
  const stack: { ch: string; afterColon: boolean }[] = [];
  let quote: string | null = null;
  let quoteStart = -1;
  let lastSignificant = "";
  for (let i = 0; i < cursor; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) {
        quote = null;
        lastSignificant = c;
      }
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      quoteStart = i;
      continue;
    }
    if (c === "/" && (lastSignificant === ":" || lastSignificant === "," || lastSignificant === "[")) {
      // Regex literal: skip to its closing slash.
      let j = i + 1;
      while (j < cursor && text[j] !== "/") j += text[j] === "\\" ? 2 : 1;
      if (j >= cursor) return null;
      i = j;
      lastSignificant = "/";
      continue;
    }
    if (c === "{" || c === "[") stack.push({ ch: c, afterColon: lastSignificant === ":" });
    else if (c === "}" || c === "]") stack.pop();
    if (!/\s/.test(c)) lastSignificant = c;
  }

  const top = stack[stack.length - 1];
  const level: "doc" | "field" = top?.ch === "{" && top.afterColon ? "field" : "doc";
  const before = (i: number) => {
    let j = i - 1;
    while (j >= 0 && /\s/.test(text[j])) j--;
    return j >= 0 ? text[j] : "";
  };
  const keyPlace = (start: number) => {
    const p = before(start);
    if (p === "{" || p === ",") return top?.ch === "{";
    // Nothing typed but the key: no braces yet.
    return p === "" && stack.length === 0;
  };

  if (quote) {
    if (!keyPlace(quoteStart)) return null;
    let to = cursor;
    while (to < text.length && text[to] !== quote && IDENT.test(text[to])) to++;
    if (text[to] === quote) to++;
    return {
      from: quoteStart,
      to,
      prefix: text.slice(quoteStart + 1, cursor),
      quote: quote as '"' | "'",
      level,
      wrap: stack.length === 0,
    };
  }

  let from = cursor;
  while (from > 0 && IDENT.test(text[from - 1])) from--;
  if (!keyPlace(from)) return null;
  let to = cursor;
  while (to < text.length && IDENT.test(text[to])) to++;
  return { from, to, prefix: text.slice(from, cursor), quote: null, level, wrap: stack.length === 0 };
}

const TOP_OPERATORS: Suggestion[] = [
  { label: "$and", kind: "operator", insert: "$and: [{ | }]", detail: "all must match" },
  { label: "$or", kind: "operator", insert: "$or: [{ | }]", detail: "any may match" },
  { label: "$nor", kind: "operator", insert: "$nor: [{ | }]", detail: "none may match" },
  { label: "$expr", kind: "operator", insert: "$expr: { | }", detail: "aggregation expression" },
  { label: "$text", kind: "operator", insert: '$text: { $search: "|" }', detail: "text index search" },
];

const FIELD_OPERATORS: Suggestion[] = [
  { label: "$eq", kind: "operator", insert: "$eq: |", detail: "equal" },
  { label: "$ne", kind: "operator", insert: "$ne: |", detail: "not equal" },
  { label: "$gt", kind: "operator", insert: "$gt: |", detail: "greater than" },
  { label: "$gte", kind: "operator", insert: "$gte: |", detail: "greater or equal" },
  { label: "$lt", kind: "operator", insert: "$lt: |", detail: "less than" },
  { label: "$lte", kind: "operator", insert: "$lte: |", detail: "less or equal" },
  { label: "$in", kind: "operator", insert: "$in: [|]", detail: "one of" },
  { label: "$nin", kind: "operator", insert: "$nin: [|]", detail: "none of" },
  { label: "$exists", kind: "operator", insert: "$exists: true|", detail: "field is present" },
  { label: "$regex", kind: "operator", insert: "$regex: /|/i", detail: "pattern" },
  { label: "$type", kind: "operator", insert: '$type: "|"', detail: "BSON type" },
  { label: "$size", kind: "operator", insert: "$size: |", detail: "array length" },
  { label: "$all", kind: "operator", insert: "$all: [|]", detail: "array has all" },
  { label: "$elemMatch", kind: "operator", insert: "$elemMatch: { | }", detail: "array element" },
  { label: "$not", kind: "operator", insert: "$not: { | }", detail: "negate" },
];

const MAX_SUGGESTIONS = 12;

/** Suggestions for a key context: matching fields (root fields first), and operators in a filter. */
export function suggest(fields: string[], ctx: KeyContext, kind: QueryKind): Suggestion[] {
  const prefix = ctx.prefix.toLowerCase();
  const asField = (f: string): Suggestion => ({ label: f, kind: "field", insert: `${f}: |` });

  const operators = kind !== "filter" || ctx.quote ? [] : ctx.level === "field" ? FIELD_OPERATORS : TOP_OPERATORS;
  const ops = operators.filter((o) => o.label.toLowerCase().startsWith(prefix || "$"));
  // Typing "$…" is always an operator; inside `field: { }` an empty prefix starts with operators too.
  if (prefix.startsWith("$")) return ops.slice(0, MAX_SUGGESTIONS);

  const ranked: { f: string; score: number; i: number }[] = [];
  fields.forEach((f, i) => {
    const lower = f.toLowerCase();
    const nested = f.includes(".");
    let score = -1;
    if (lower.startsWith(prefix)) score = nested ? 1 : 0;
    else if (prefix && lower.split(".").some((s) => s.startsWith(prefix))) score = 2;
    else if (prefix && lower.includes(prefix)) score = 3;
    if (score >= 0) ranked.push({ f, score, i });
  });
  ranked.sort((a, b) => a.score - b.score || a.i - b.i);
  const fieldItems = ranked.map((r) => asField(r.f));
  const items = ctx.level === "field" && !prefix ? [...ops, ...fieldItems] : fieldItems;
  return items.slice(0, MAX_SUGGESTIONS);
}

/** Text after picking a suggestion, and where the cursor goes. */
export function applySuggestion(text: string, ctx: KeyContext, s: Suggestion): { text: string; cursor: number } {
  let key = s.label;
  let insert = s.insert;
  if (s.kind === "field") {
    const q = ctx.quote ?? '"';
    if (ctx.quote || !BARE_KEY.test(s.label)) key = `${q}${s.label}${q}`;
    insert = `${key}: |`;
  }
  let before = text.slice(0, ctx.from);
  let after = text.slice(ctx.to);

  // A colon already typed after the key is reused, not doubled.
  const colon = after.match(/^\s*:\s?/);
  if (colon) {
    insert = `${key}: |`;
    after = after.slice(colon[0].length);
  }

  if (ctx.wrap && !before.trim()) {
    before = "{ ";
    if (!after.trim()) after = " }";
  } else {
    if (/[{,]$/.test(before)) before += " ";
    if (/^[}\]]/.test(after)) after = ` ${after}`;
  }
  const cut = insert.indexOf("|");
  const head = insert.slice(0, cut);
  const tail = insert.slice(cut + 1);
  return { text: before + head + tail + after, cursor: before.length + head.length };
}

/** Field paths of the documents on the current page (array indexes skipped), in order of appearance. */
export function pagePaths(docs: { tree: TreeNode }[], max = 500): string[] {
  const seen = new Set<string>();
  const walk = (node: TreeNode, prefix: string, depth: number) => {
    for (const child of node.children ?? []) {
      if (seen.size >= max) return;
      if (node.typeName === "Array") {
        if (child.typeName === "Object" && depth < 5) walk(child, prefix, depth + 1);
        continue;
      }
      const path = prefix ? `${prefix}.${child.key}` : child.key;
      seen.add(path);
      if (child.children && depth < 4) walk(child, path, depth + 1);
    }
  };
  for (const d of docs) walk(d.tree, "", 0);
  return [...seen];
}

/** Sampled fields first, then any the current page adds. */
export function mergeFields(sampled: string[], page: string[]): string[] {
  const out = [...sampled];
  const seen = new Set(sampled);
  for (const f of page) if (!seen.has(f)) {
    seen.add(f);
    out.push(f);
  }
  return out;
}
