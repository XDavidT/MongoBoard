import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { api, errorText, FindRequest, FindResult, Lookup, ProfileView, ResultDoc, TreeNode } from "../api";
import { TreeView, type FieldInfo, type TreeHit } from "./TreeView";
import { ContextMenu, copyText, type MenuItem } from "./ContextMenu";
import { editorIsOpen } from "./CodeEditor";
import { Highlight, countMatches } from "./Highlight";
import { DocPanel, PanelMode } from "./DocPanel";
import { Close, Link, Plus, Search } from "./Icons";
import { TableView, type TableHit } from "./TableView";
import { cellValue, tableColumns } from "./table";
import { LookupBar, emptyLookup } from "./LookupBar";
import { QueryInput } from "./QueryInput";
import { mergeFields, pagePaths, type QueryKind } from "./complete";
import { sampledFields } from "./fieldCache";

type ViewMode = "tree" | "table" | "json";
const NEW_DOC = "{\n  \n}";
const VIEW_KEY = "mongoboard.resultView";
const VIEW_LABEL: Record<ViewMode, string> = { tree: "Tree", table: "Table", json: "JSON" };

/** New tabs open in the view used last. README screenshots can pick one with VITE_DEMO_RESULT_VIEW. */
function initialView(): ViewMode {
  const demo = import.meta.env.VITE_DEMO === "1" ? import.meta.env.VITE_DEMO_RESULT_VIEW : undefined;
  const saved = demo ?? localStorage.getItem(VIEW_KEY);
  return saved === "table" || saved === "json" ? saved : "tree";
}

/** README screenshots: VITE_DEMO_LOOKUP=drivers:driver.id:_id:driver opens the tab with a lookup. */
function initialLookups(): Lookup[] {
  const spec = import.meta.env.VITE_DEMO === "1" ? import.meta.env.VITE_DEMO_LOOKUP : undefined;
  if (!spec) return [];
  const [from, localField, foreignField, as, first] = String(spec).split(":");
  return [{ from, localField, foreignField: foreignField || "_id", as: as ?? "", firstOnly: first === "first" }];
}

interface Props {
  profile: ProfileView;
  db: string;
  collection: string;
  /** Only the visible tab reacts to menu shortcuts. */
  active: boolean;
}

/** One collection tab: query bar, results (tree / JSON) and the document panel. */
export function CollectionView({ profile, db, collection, active }: Props) {
  const id = profile.id;
  const [filter, setFilter] = useState("{}");
  const [projection, setProjection] = useState("");
  const [sort, setSort] = useState("");
  const [limit, setLimit] = useState(50);
  const [skip, setSkip] = useState(0);
  const [lookups, setLookups] = useState<Lookup[]>(initialLookups);
  const [collections, setCollections] = useState<string[]>([]);
  const [localFields, setLocalFields] = useState<string[]>([]);
  const [foreignFields, setForeignFields] = useState<Record<string, string[]>>({});
  /** Field names for query autocomplete: sampled from the collection, loaded on first use. */
  const [sampled, setSampled] = useState<string[] | null>(null);
  const wantFields = useRef(false);

  const [result, setResult] = useState<FindResult | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [total, setTotal] = useState<number | null>(null);

  const [viewMode, setViewModeState] = useState<ViewMode>(initialView);
  const setViewMode = (m: ViewMode) => {
    setViewModeState(m);
    localStorage.setItem(VIEW_KEY, m);
  };
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [openColumns, setOpenColumns] = useState<Set<string>>(new Set());
  const [selectedDoc, setSelectedDoc] = useState<number | null>(null);
  const [panel, setPanel] = useState<PanelMode | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Find in results (⌘F)
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [hit, setHit] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const resultsBox = useRef<HTMLDivElement>(null);
  const q = findOpen ? findQuery : "";

  const columns = useMemo(() => (result ? tableColumns(result.docs, openColumns) : []), [result, openColumns]);
  const queryFields = useMemo(
    () => (sampled === null ? null : mergeFields(sampled, result && !lookups.length ? pagePaths(result.docs) : [])),
    [sampled, result, lookups.length],
  );
  const loadQueryFields = useCallback(() => {
    if (wantFields.current) return;
    wantFields.current = true;
    sampledFields(id, db, collection).then(setSampled, () => setSampled([]));
  }, [id, db, collection]);

  /** Fields written by lookups → the collection they come from (table headers mark them). */
  const joined = useMemo(
    () => new Map(lookups.filter((l) => l.from.trim()).map((l) => [(l.as.trim() || l.from.trim()).split(".")[0], l.from.trim()])),
    [lookups],
  );

  type Match = { doc: number; tree?: TreeHit; occ?: number; cell?: TableHit };
  const matches = useMemo<Match[]>(() => {
    if (!q || !result) return [];
    const out: Match[] = [];
    if (viewMode === "table") {
      result.docs.forEach((d, i) => {
        for (const c of columns) {
          const n = countMatches(cellValue(d.tree, c)?.value ?? "", q);
          for (let k = 0; k < n; k++) out.push({ doc: i, cell: { doc: i, col: c.id, occ: k } });
        }
      });
    } else if (viewMode === "json") {
      result.docs.forEach((d, i) => {
        const n = countMatches(d.shell, q);
        for (let k = 0; k < n; k++) out.push({ doc: i, occ: k });
      });
    } else {
      const walk = (node: TreeNode, path: string, doc: number) => {
        for (const part of ["key", "value"] as const) {
          const n = countMatches(node[part], q);
          for (let k = 0; k < n; k++) out.push({ doc, tree: { path, part, occ: k } });
        }
        node.children?.forEach((c, i) => walk(c, `${path}/${i}`, doc));
      };
      result.docs.forEach((d, i) => walk(d.tree, `d${i}`, i));
    }
    return out;
  }, [q, result, viewMode, columns]);
  const current = matches.length ? matches[Math.min(hit, matches.length - 1)] : null;

  useEffect(() => setHit(0), [findQuery, viewMode]);

  // Reveal the current match: expand its parents, select its document, scroll to it.
  useEffect(() => {
    if (!current) return;
    setSelectedDoc(current.doc);
    if (current.tree) {
      const segs = current.tree.path.split("/");
      setExpanded((e) => {
        const next = new Set(e);
        for (let i = 1; i < segs.length; i++) next.add(segs.slice(0, i).join("/"));
        return next;
      });
    }
    requestAnimationFrame(() =>
      resultsBox.current?.querySelector("[data-current]")?.scrollIntoView({ block: "center", inline: "nearest" }),
    );
  }, [current]);

  const openFind = () => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInput.current?.focus();
      findInput.current?.select();
    });
  };
  const step = (dir: 1 | -1) => {
    if (!findOpen) return openFind();
    if (matches.length) setHit((h) => (h + dir + matches.length) % matches.length);
  };

  const [menu, setMenu] = useState<{ x: number; y: number; doc: number; field: FieldInfo | null } | null>(null);

  const writable = !profile.readOnly;
  const confirmWrites = profile.tag === "production" && profile.confirmProdWrites;
  const selected = selectedDoc !== null && result ? (result.docs[selectedDoc] ?? null) : null;

  const runQuery = useCallback(
    async (nextSkip: number, keepSelection = false) => {
      setLoading(true);
      setQueryError(null);
      try {
        const r = await api.find(id, { db, collection, filter, projection, sort, skip: nextSkip, limit, lookups });
        setResult(r);
        setSkip(nextSkip);
        if (!keepSelection) {
          setSelectedDoc(r.docs.length ? 0 : null);
          setExpanded(r.docs.length ? new Set(["d0"]) : new Set());
        } else {
          setSelectedDoc((s) => (s !== null && s < r.docs.length ? s : r.docs.length ? 0 : null));
        }
        api.countDocuments(id, db, collection, filter).then(setTotal, () => setTotal(null));
      } catch (e) {
        setQueryError(errorText(e));
      } finally {
        setLoading(false);
      }
    },
    [id, db, collection, filter, projection, sort, limit, lookups],
  );

  // Lookup autocomplete: this database's collections and this collection's fields, loaded once.
  const wantsLookupData = lookups.length > 0;
  useEffect(() => {
    if (!wantsLookupData || collections.length) return;
    api.listCollections(id, db).then((cs) => setCollections(cs.map((c) => c.name)), () => {});
    api.sampleFields(id, db, collection).then(setLocalFields, () => {});
  }, [wantsLookupData, collections.length, id, db, collection]);
  // Fields of each joined collection, once it names one that exists.
  const fromNames = lookups.map((l) => l.from.trim()).join("\u0000");
  useEffect(() => {
    for (const from of fromNames.split("\u0000")) {
      if (!from || foreignFields[from] || !collections.includes(from)) continue;
      setForeignFields((f) => ({ ...f, [from]: [] }));
      api.sampleFields(id, db, from).then((fields) => setForeignFields((f) => ({ ...f, [from]: fields })), () => {});
    }
  }, [fromNames, collections, foreignFields, id, db]);

  const request = (): FindRequest => ({ db, collection, filter, projection, sort, skip, limit, lookups });

  /**
   * A result with a projection or lookups is not the stored document. Edit and Duplicate
   * load the stored one by _id first, so saving never drops fields or writes joined data.
   */
  async function storedDoc(d: ResultDoc): Promise<ResultDoc | null> {
    if (!projection.trim() && !lookups.length) return d;
    if (!d.id) return null;
    const r = await api.find(id, { db, collection, filter: `{ _id: ${d.id} }`, projection: "", sort: "", skip: 0, limit: 1 });
    return r.docs[0] ?? null;
  }
  async function openEdit(d: ResultDoc | null, kind: "edit" | "duplicate") {
    if (!writable || !d) return;
    try {
      const full = await storedDoc(d);
      if (!full) {
        setQueryError("That document is no longer in the collection.");
        return;
      }
      if (kind === "edit" && full.id) setPanel({ kind: "edit", docId: full.id, text: full.shell, label: full.id });
      if (kind === "duplicate") setPanel({ kind: "duplicate", text: full.shellWithoutId });
    } catch (e) {
      setQueryError(errorText(e));
    }
  }

  // First load when the tab opens.
  const loaded = useRef(false);
  useEffect(() => {
    if (!loaded.current) {
      loaded.current = true;
      runQuery(0);
    }
  }, [runQuery]);

  function flash(message: string) {
    setToast(message);
    window.setTimeout(() => setToast((t) => (t === message ? null : t)), 4000);
  }

  async function submitPanel(text: string): Promise<string> {
    if (!panel) return "";
    let message = "";
    if (panel.kind === "add" || panel.kind === "duplicate") {
      const newId = await api.insertDocument(id, db, collection, text);
      message = `Document inserted · _id ${newId}`;
    } else if (panel.kind === "edit") {
      const modified = await api.replaceDocument(id, db, collection, panel.docId, text);
      message = modified ? "Document updated" : "No changes — document is identical";
    } else if (panel.kind === "delete") {
      await api.deleteDocument(id, db, collection, panel.docId);
      message = "Document deleted";
    }
    setPanel(null);
    flash(message);
    await runQuery(skip, panel.kind === "edit");
    return message;
  }

  const startAdd = () => writable && setPanel({ kind: "add", text: NEW_DOC });
  const startEdit = () => selected?.id && openEdit(selected, "edit");
  const startDuplicate = () => openEdit(selected, "duplicate");
  const startDelete = () => writable && selected?.id && setPanel({ kind: "delete", docId: selected.id, label: selected.id });

  async function copy(text: string, what: string) {
    try {
      await copyText(text);
      flash(`Copied ${what}`);
    } catch (e) {
      setQueryError(errorText(e));
    }
  }

  function menuItems(docIndex: number, field: FieldInfo | null): MenuItem[] {
    const d = result?.docs[docIndex];
    if (!d) return [];
    const items: MenuItem[] = [
      { label: "Copy document as JSON", onSelect: async () => copy(await api.toExtendedJson(d.shell), "document as JSON") },
      { label: "Copy document (shell syntax)", onSelect: () => copy(d.shell, "document") },
    ];
    if (field) {
      items.push("separator");
      if (field.scalar) items.push({ label: "Copy value", onSelect: () => copy(field.value, "value") });
      items.push({ label: `Copy field path (${field.path})`, onSelect: () => copy(field.path, "field path") });
    }
    if (d.id) items.push({ label: "Copy _id", onSelect: () => copy(d.id!, "_id") });
    items.push(
      "separator",
      { label: "Edit document…", disabled: !writable || !d.id, onSelect: () => openEdit(d, "edit") },
      { label: "Duplicate document…", disabled: !writable, onSelect: () => openEdit(d, "duplicate") },
      { label: "Delete document…", danger: true, disabled: !writable || !d.id, onSelect: () => setPanel({ kind: "delete", docId: d.id!, label: d.id! }) },
    );
    return items;
  }

  // Menu bar shortcuts, for the visible tab only.
  const handlers = useRef({ runQuery, startAdd, startEdit, skip, openFind, step });
  handlers.current = { runQuery, startAdd, startEdit, skip, openFind, step };
  useEffect(() => {
    if (!active) return;
    const un = listen<string>("menu", (e) => {
      const h = handlers.current;
      if (e.payload === "run-query") h.runQuery(0);
      if (e.payload === "refresh") h.runQuery(h.skip, true);
      if (e.payload === "add-document") h.startAdd();
      if (e.payload === "edit-document") h.startEdit();
      // While the document editor is open, ⌘F/⌘G belong to its own search.
      if (!editorIsOpen()) {
        if (e.payload === "find") h.openFind();
        if (e.payload === "find-next") h.step(1);
        if (e.payload === "find-prev") h.step(-1);
      }
    });
    return () => {
      un.then((f) => f());
    };
  }, [active]);

  const queryInput = (label: string, kind: QueryKind, value: string, set: (v: string) => void, flex: string, placeholder = "") => (
    <QueryInput
      label={label}
      kind={kind}
      value={value}
      onChange={set}
      onRun={() => runQuery(0)}
      fields={queryFields}
      onWantFields={loadQueryFields}
      flex={flex}
      placeholder={placeholder}
    />
  );

  const from = result && result.docs.length ? result.skip + 1 : 0;
  const to = result ? result.skip + result.docs.length : 0;

  return (
    <div className="col" style={{ flex: 1, minHeight: 0 }}>
      <div className="col" style={{ padding: "12px 16px", gap: 8, borderBottom: "1px solid var(--border)" }}>
        <div className="row">
          {queryInput("FILTER", "filter", filter, setFilter, "1 1 420px", '{ status: "active" }')}
          <button className="btn primary" style={{ height: 32 }} onClick={() => runQuery(0)} disabled={loading}>
            {loading ? "Running…" : "Run ⌘↵"}
          </button>
        </div>
        <div className="row">
          {queryInput("PROJECT", "project", projection, setProjection, "2 1 220px", "{ name: 1 }")}
          {queryInput("SORT", "sort", sort, setSort, "1 1 160px", "{ _id: -1 }")}
          <label className="row input" style={{ flex: "0 0 130px", height: 32, gap: 8 }}>
            <span style={{ fontSize: 10.5, fontWeight: 700, color: "var(--muted)" }}>LIMIT</span>
            <select
              aria-label="Limit"
              value={limit}
              onChange={(e) => setLimit(Number(e.target.value))}
              style={{ flex: 1, border: 0, background: "transparent", outline: "none" }}
            >
              {[20, 50, 100, 200, 500, 1000].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            className="btn"
            style={{ height: 32, flex: "none" }}
            title="Join documents from another collection ($lookup)"
            onClick={() => setLookups((ls) => [...ls, emptyLookup()])}
          >
            <Link size={12} /> Lookup
          </button>
        </div>
        {lookups.length > 0 && (
          <LookupBar
            lookups={lookups}
            onChange={setLookups}
            collections={collections}
            localFields={localFields}
            foreignFields={foreignFields}
            onRun={() => runQuery(0)}
            onCopyPipeline={async () => {
              try {
                await copy(await api.findPipeline(request()), "aggregation pipeline");
              } catch (e) {
                setQueryError(errorText(e));
              }
            }}
          />
        )}
      </div>

      <div className="toolbar" style={{ padding: "8px 16px" }}>
        <div
          role="group"
          aria-label="Result view"
          className="row"
          style={{ padding: 2, gap: 0, borderRadius: 7, background: "var(--hover)", border: "1px solid var(--border)" }}
        >
          {(["tree", "table", "json"] as ViewMode[]).map((m) => (
            <button
              key={m}
              aria-pressed={viewMode === m}
              onClick={() => setViewMode(m)}
              className={`seg ${viewMode === m ? "on" : ""}`}
            >
              {VIEW_LABEL[m]}
            </button>
          ))}
        </div>
        <button
          className="btn ghost icon-btn"
          aria-label="Previous page"
          disabled={!result || result.skip === 0 || loading}
          onClick={() => runQuery(Math.max(0, skip - limit))}
        >
          ‹
        </button>
        <span className="muted" style={{ fontSize: 12 }}>
          {result ? `${from}–${to}${total !== null ? ` of ${total.toLocaleString()}` : ""}` : ""}
        </span>
        <button
          className="btn ghost icon-btn"
          aria-label="Next page"
          disabled={!result || !result.hasMore || loading}
          onClick={() => runQuery(skip + limit)}
        >
          ›
        </button>
        {result && <span className="muted" style={{ fontSize: 12 }}>· {result.elapsedMs} ms</span>}
        <span className="spacer" />
        <div role="toolbar" aria-label="Document actions" className="row" style={{ gap: 6 }}>
          <button className="btn primary" onClick={startAdd} disabled={!writable} title={writable ? "" : "Read-only connection"}>
            <Plus /> Add document
          </button>
          <button className="btn" onClick={startEdit} disabled={!writable || !selected?.id}>
            Edit
          </button>
          <button className="btn" onClick={startDuplicate} disabled={!writable || !selected}>
            Duplicate
          </button>
          <button className="btn danger" onClick={startDelete} disabled={!writable || !selected?.id}>
            Delete
          </button>
        </div>
      </div>

      {findOpen && (
        <div className="row find-bar" role="search">
          <label className="row input" style={{ flex: "0 1 360px", height: 28, gap: 8, color: "var(--muted)" }}>
            <Search />
            <input
              ref={findInput}
              aria-label="Find in results"
              placeholder={viewMode === "json" ? "Find in JSON" : viewMode === "table" ? "Find in table values" : "Find in keys and values"}
              value={findQuery}
              spellCheck={false}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  step(e.shiftKey ? -1 : 1);
                }
                if (e.key === "Escape") setFindOpen(false);
              }}
              style={{ flex: 1, minWidth: 0, border: 0, background: "transparent", outline: "none", fontSize: 12, color: "var(--text)" }}
            />
          </label>
          <span className="muted" style={{ fontSize: 12, minWidth: 70 }} aria-live="polite">
            {findQuery ? (matches.length ? `${Math.min(hit, matches.length - 1) + 1} of ${matches.length}` : "No matches") : ""}
          </span>
          <button className="btn ghost icon-btn" aria-label="Previous match (⇧⌘G)" disabled={!matches.length} onClick={() => step(-1)}>‹</button>
          <button className="btn ghost icon-btn" aria-label="Next match (⌘G)" disabled={!matches.length} onClick={() => step(1)}>›</button>
          <span className="muted" style={{ fontSize: 11 }}>Searches the documents on this page</span>
          <span className="spacer" />
          <button className="btn ghost icon-btn" aria-label="Close find" onClick={() => setFindOpen(false)}>
            <Close size={12} />
          </button>
        </div>
      )}

      <div className="row" style={{ flex: 1, minHeight: 0, alignItems: "stretch", gap: 0 }}>
        <div className="col" style={{ flex: 1, minWidth: 0 }}>
          <div ref={resultsBox} style={{ flex: 1, overflow: "auto" }}>
            {queryError && (
              <div className="banner error selectable" style={{ margin: 16 }}>
                {queryError}
              </div>
            )}
            {result && result.docs.length === 0 && !queryError && <div className="empty">No documents match this filter.</div>}
            {result && result.docs.length > 0 && viewMode === "tree" && (
              <TreeView
                docs={result.docs}
                expanded={expanded}
                onToggle={(path) =>
                  setExpanded((s) => {
                    const next = new Set(s);
                    if (next.has(path)) next.delete(path);
                    else next.add(path);
                    return next;
                  })
                }
                selectedDoc={selectedDoc}
                onSelectDoc={setSelectedDoc}
                find={q ? { query: q, current: current?.tree ?? null } : undefined}
                onRowContextMenu={(e, doc, field) => setMenu({ x: e.clientX, y: e.clientY, doc, field })}
                onOpenDoc={(i) => {
                  setSelectedDoc(i);
                  if (result.docs[i].id) openEdit(result.docs[i], "edit");
                }}
              />
            )}
            {result && result.docs.length > 0 && viewMode === "table" && (
              <TableView
                docs={result.docs}
                columns={columns}
                onToggleColumn={(col) =>
                  setOpenColumns((s) => {
                    const next = new Set(s);
                    if (next.has(col)) next.delete(col);
                    else next.add(col);
                    return next;
                  })
                }
                joined={joined}
                selectedDoc={selectedDoc}
                onSelectDoc={setSelectedDoc}
                onOpenDoc={(i) => {
                  setSelectedDoc(i);
                  if (result.docs[i].id) openEdit(result.docs[i], "edit");
                }}
                find={q ? { query: q, current: current?.cell ?? null } : undefined}
                onCellContextMenu={(e, doc, field) => setMenu({ x: e.clientX, y: e.clientY, doc, field })}
              />
            )}
            {result && result.docs.length > 0 && viewMode === "json" && (
              <div className="col" style={{ padding: 12, gap: 8 }}>
                {result.docs.map((d, i) => (
                  <pre
                    key={i}
                    onClick={() => setSelectedDoc(i)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setSelectedDoc(i);
                      setMenu({ x: e.clientX, y: e.clientY, doc: i, field: null });
                    }}
                    className="mono selectable json-doc"
                    style={{ borderColor: i === selectedDoc ? "var(--accent)" : "var(--border)" }}
                  >
                    <Highlight text={d.shell} query={q} currentIndex={current && current.doc === i ? current.occ : undefined} />
                  </pre>
                ))}
              </div>
            )}
          </div>
          <div className="statusbar">
            <span>{selected ? "1 document selected" : "No document selected"}</span>
            {toast && (
              <span role="status" style={{ color: "var(--accent-strong)" }}>
                {toast}
              </span>
            )}
            <span className="spacer" />
            {lookups.length > 0 && <span>{lookups.length === 1 ? "1 lookup" : `${lookups.length} lookups`} · aggregation</span>}
            {!writable && <span>Read-only connection</span>}
          </div>
        </div>
        {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.doc, menu.field)} onClose={() => setMenu(null)} />}
        {panel && (
          <DocPanel
            key={JSON.stringify(panel)}
            mode={panel}
            confirmWrites={confirmWrites}
            namespace={`${db}.${collection}`}
            onClose={() => setPanel(null)}
            onSubmit={submitPanel}
            initialSearch={q}
          />
        )}
      </div>
    </div>
  );
}
