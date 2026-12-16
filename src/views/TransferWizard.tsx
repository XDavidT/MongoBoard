import { useEffect, useMemo, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  api,
  CollectionInfo,
  errorText,
  ExportOptions,
  formatBytes,
  ImportMode,
  ImportOptions,
  JobKind,
  PathStatus,
  ProfileView,
  ScanResult,
  TAG_LABEL,
  TargetState,
  TransferFormat,
} from "../api";
import { Chevron, Collection, Database } from "../components/Icons";

/** README screenshots: VITE_DEMO_STEP opens the wizard on a later step. */
const DEMO_STEP = import.meta.env.VITE_DEMO === "1" ? Number(import.meta.env.VITE_DEMO_STEP ?? 0) : 0;

/** Databases MongoBoard never exports from a whole connection, and never imports into. */
const SKIPPED = ["local", "config"];
const fmt = (n: number) => n.toLocaleString("en-US");

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Safe file-name part. */
const slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "export";

function joinPath(folder: string, name: string): string {
  if (!folder) return name;
  const sep = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
  return folder.endsWith(sep) ? folder + name : folder + sep + name;
}

function splitPath(path: string): [string, string] {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i < 0 ? ["", path] : [path.slice(0, i) || "/", path.slice(i + 1)];
}

interface Scope {
  mode: JobKind;
  id: string;
  db: string | null;
  collection: string | null;
}

export function TransferWizard({ mode, id, db, collection }: Scope) {
  const [profile, setProfile] = useState<ProfileView | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);

  useEffect(() => {
    api.getProfile(id).then(setProfile, (e) => setFatal(errorText(e)));
  }, [id]);

  if (fatal) return <div className="empty selectable">{fatal}</div>;
  if (!profile) return <div className="empty">Loading…</div>;
  if (mode === "import" && profile.readOnly)
    return <div className="empty">{profile.name} is a read-only connection, so MongoBoard won't import into it. You can turn this off in the connection's Safety settings.</div>;
  const scope = { mode, id, db, collection };
  return mode === "export" ? <ExportWizard scope={scope} profile={profile} /> : <ImportWizard scope={scope} profile={profile} />;
}

// ---------------------------------------------------------------- shared layout

function Shell({
  title,
  sub,
  steps,
  step,
  error,
  children,
  canNext,
  busy,
  onBack,
  onNext,
  finishLabel,
  finishDanger,
}: {
  title: string;
  sub: string;
  steps: string[];
  step: number;
  error: string | null;
  children: ReactNode;
  canNext: boolean;
  busy: boolean;
  onBack: () => void;
  onNext: () => void;
  finishLabel: string;
  finishDanger?: boolean;
}) {
  const last = step === steps.length - 1;
  return (
    <form
      className="col wizard"
      onSubmit={(e) => {
        e.preventDefault();
        if (canNext && !busy) onNext();
      }}
      onKeyDown={(e) => e.key === "Escape" && getCurrentWindow().close()}
    >
      <div className="wizard-body">
        <nav className="wizard-steps" aria-label="Steps">
          <h1>{title}</h1>
          <p className="sub">{sub}</p>
          {steps.map((s, i) => (
            <div key={s} className={`wizard-step ${i === step ? "on" : i < step ? "done" : ""}`} aria-current={i === step ? "step" : undefined}>
              <span className="num">{i < step ? "✓" : i + 1}</span>
              {s}
            </div>
          ))}
        </nav>
        <div className="wizard-page">
          {children}
          {error && <div className="banner error selectable">{error}</div>}
        </div>
      </div>
      <div className="statusbar" style={{ padding: "12px 20px" }}>
        <button type="button" className="btn lg" onClick={() => getCurrentWindow().close()} disabled={busy && last}>
          Cancel
        </button>
        <span className="spacer" />
        <button type="button" className="btn lg" onClick={onBack} disabled={step === 0 || busy}>
          Back
        </button>
        <button type="submit" className={`btn lg ${last && finishDanger ? "danger-solid" : "primary"}`} disabled={!canNext || busy}>
          {last ? (busy ? "Starting…" : finishLabel) : "Next"}
        </button>
      </div>
    </form>
  );
}

function ConnLine({ profile }: { profile: ProfileView }) {
  return (
    <span className="row" style={{ gap: 6, display: "inline-flex" }}>
      <span className={`dot ${profile.tag}`} />
      {profile.name}
      {profile.tag !== "none" && <span className={`tag ${profile.tag}`}>{TAG_LABEL[profile.tag]}</span>}
    </span>
  );
}

function Choice({ on, onPick, title, children, name }: { on: boolean; onPick: () => void; title: string; children?: ReactNode; name: string }) {
  return (
    <label className={`choice ${on ? "on" : ""}`}>
      <input type="radio" name={name} checked={on} onChange={onPick} />
      <span className="col">
        <strong>{title}</strong>
        {children && <small>{children}</small>}
      </span>
    </label>
  );
}

// ---------------------------------------------------------------- export

type Sel = Record<string, "all" | string[]>;

function ExportWizard({ scope, profile }: { scope: Scope; profile: ProfileView }) {
  const steps = ["What to export", "Format", "Where to save", "Review"];
  const [step, setStep] = useState(DEMO_STEP);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // What
  const [dbs, setDbs] = useState<string[] | null>(scope.db ? [scope.db] : null);
  const [cols, setCols] = useState<Record<string, CollectionInfo[] | "loading">>({});
  const [sel, setSel] = useState<Sel>(() => (scope.db ? { [scope.db]: scope.collection ? [scope.collection] : "all" } : {}));
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(scope.db && !scope.collection ? [scope.db] : []));
  const [filter, setFilter] = useState("");
  const [count, setCount] = useState<number | null>(null);

  // Format
  const [format, setFormat] = useState<TransferFormat>(scope.collection ? "json" : "bson");
  const [gzip, setGzip] = useState(!scope.collection);
  const [jsonMode, setJsonMode] = useState<"canonical" | "relaxed">("relaxed");
  const [jsonArray, setJsonArray] = useState(false);
  const [includeIndexes, setIncludeIndexes] = useState(true);

  // Where
  const [singleFile, setSingleFile] = useState(!!scope.collection);
  const [folder, setFolder] = useState("");
  const [name, setName] = useState(() =>
    slug([profile.name, scope.db, scope.collection].filter(Boolean).join("-")) + "-" + stamp(),
  );
  const [status, setStatus] = useState<PathStatus | null>(null);

  const loadCols = (db: string) => {
    if (cols[db]) return;
    setCols((c) => ({ ...c, [db]: "loading" }));
    api.listCollections(scope.id, db).then(
      (list) => setCols((c) => ({ ...c, [db]: list })),
      (e) => {
        setError(errorText(e));
        setCols((c) => {
          const next = { ...c };
          delete next[db];
          return next;
        });
      },
    );
  };

  useEffect(() => {
    api.defaultExportFolder().then(setFolder, () => undefined);
    if (scope.db) {
      loadCols(scope.db);
      return;
    }
    api.listDatabases(scope.id).then(
      (list) => {
        const names = list.map((d) => d.name).filter((n) => !SKIPPED.includes(n));
        setDbs(names);
        setSel(Object.fromEntries(names.filter((n) => n !== "admin").map((n) => [n, "all" as const])));
      },
      (e) => setError(errorText(e)),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** The one collection selected, when exactly one is (filter and single-file need it). */
  const only = useMemo(() => {
    const entries = Object.entries(sel);
    if (entries.length !== 1) return null;
    const [db, c] = entries[0];
    if (c === "all") {
      const list = cols[db];
      return Array.isArray(list) && list.length === 1 ? { db, collection: list[0].name } : null;
    }
    return c.length === 1 ? { db, collection: c[0] } : null;
  }, [sel, cols]);
  const onlyIsView = only ? (cols[only.db] as CollectionInfo[] | undefined)?.find?.((c) => c.name === only.collection)?.kind === "view" : false;
  const canSingle = !!only && format === "json" && !onlyIsView;
  const useSingle = canSingle && singleFile;
  const ext = `${format === "bson" ? "bson" : "json"}${gzip ? ".gz" : ""}`;
  const fileName = useSingle ? (name.replace(/\.(json|bson)(\.gz)?$/i, "") + "." + ext) : name;
  const dest = joinPath(folder, fileName);
  const nothing = Object.keys(sel).length === 0 || Object.values(sel).every((v) => v !== "all" && v.length === 0);

  useEffect(() => {
    if (!only || onlyIsView) {
      setCount(null);
      return;
    }
    const t = setTimeout(() => {
      api.countDocuments(scope.id, only.db, only.collection, filter).then(setCount, () => setCount(null));
    }, 300);
    return () => clearTimeout(t);
  }, [only?.db, only?.collection, filter, onlyIsView, scope.id]);

  useEffect(() => {
    if (step !== 2 || !folder || !fileName) return;
    const t = setTimeout(() => api.pathStatus(dest).then(setStatus, () => setStatus(null)), 150);
    return () => clearTimeout(t);
  }, [step, dest, folder, fileName]);

  const destProblem = (() => {
    if (!folder.trim()) return "Choose a folder.";
    if (!name.trim()) return "Enter a name.";
    if (!status) return null;
    if (!status.parentExists) return `The folder ${folder} doesn't exist.`;
    if (!useSingle && status.exists && !(status.isDir && status.emptyDir)) return `${fileName} already exists in that folder. Choose another name so nothing is overwritten.`;
    if (useSingle && status.isDir) return `${fileName} is a folder.`;
    return null;
  })();

  function toggleDb(db: string, on: boolean) {
    setSel((s) => {
      const next = { ...s };
      if (on) next[db] = "all";
      else delete next[db];
      return next;
    });
  }

  function toggleCol(db: string, coll: string, on: boolean) {
    setSel((s) => {
      const list = cols[db];
      const all = Array.isArray(list) ? list.map((c) => c.name) : [];
      const current = s[db] === "all" ? all : (s[db] ?? []);
      const nextList = on ? [...new Set([...current, coll])] : current.filter((c) => c !== coll);
      const next = { ...s };
      if (nextList.length === 0) delete next[db];
      else next[db] = nextList.length === all.length && all.length > 0 ? "all" : nextList;
      return next;
    });
  }

  async function choose() {
    try {
      if (useSingle) {
        const picked = await saveDialog({ defaultPath: dest, filters: [{ name: "JSON", extensions: gzip ? ["gz"] : ["json"] }] });
        if (picked) {
          const [f, n] = splitPath(picked);
          setFolder(f);
          setName(n);
        }
      } else {
        const picked = await openDialog({ directory: true, defaultPath: folder || undefined, title: "Choose where to save the export" });
        if (typeof picked === "string") setFolder(picked);
      }
    } catch (e) {
      setError(errorText(e));
    }
  }

  const what = only
    ? `${only.db}.${only.collection}`
    : Object.keys(sel).length === 1
      ? Object.keys(sel)[0]
      : scope.db ?? profile.name;

  async function start() {
    setBusy(true);
    setError(null);
    const options: ExportOptions = {
      items: Object.entries(sel).map(([db, c]) => ({ db, collections: c === "all" ? null : c })),
      format,
      gzip,
      jsonMode,
      jsonArray,
      includeIndexes: format === "bson" || includeIndexes,
      filter: only ? filter : "",
      singleFile: useSingle,
      dest,
    };
    try {
      await api.startExport(scope.id, `Export ${what}`, options);
      await getCurrentWindow().close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const canNext = [!nothing && !(filter.trim() && !only), true, !destProblem && !!status, true][step];
  const selCount = Object.entries(sel).map(([db, c]) => (c === "all" ? `${db} (all collections)` : c.length === 1 ? `${db}.${c[0]}` : `${db} (${c.length} collections)`));

  return (
    <Shell
      title="Export"
      sub={`From ${profile.name}`}
      steps={steps}
      step={step}
      error={error}
      canNext={canNext}
      busy={busy}
      onBack={() => setStep((s) => s - 1)}
      onNext={() => (step === steps.length - 1 ? start() : setStep((s) => s + 1))}
      finishLabel="Start export"
    >
      {step === 0 && (
        <>
          <h2>What do you want to export?</h2>
          {scope.collection ? (
            <p>
              The collection <strong className="mono">{scope.db}.{scope.collection}</strong>
              {count !== null && <> · {fmt(count)} {count === 1 ? "document" : "documents"}{filter.trim() ? " match" : ""}</>}
            </p>
          ) : (
            <p>Tick the databases and collections to include. System databases (local, config) are left out.</p>
          )}
          {!scope.collection && (
            <div className="pick-list" role="tree">
              {dbs === null && <div className="pick-row muted">Loading…</div>}
              {dbs?.length === 0 && <div className="pick-row muted">No databases.</div>}
              {dbs?.map((db) => {
                const s = sel[db];
                const list = cols[db];
                const open = expanded.has(db);
                const partial = Array.isArray(s);
                return (
                  <div key={db} role="treeitem" aria-expanded={open}>
                    <div className="pick-row">
                      <button
                        type="button"
                        className="chev-btn"
                        aria-label={open ? `Collapse ${db}` : `Expand ${db}`}
                        onClick={() => {
                          setExpanded((e) => {
                            const n = new Set(e);
                            if (n.has(db)) n.delete(db);
                            else n.add(db);
                            return n;
                          });
                          loadCols(db);
                        }}
                      >
                        <span className={`chev ${open ? "open" : ""}`}><Chevron /></span>
                      </button>
                      <input
                        type="checkbox"
                        aria-label={`Export database ${db}`}
                        checked={!!s}
                        ref={(el) => {
                          if (el) el.indeterminate = partial;
                        }}
                        onChange={(e) => toggleDb(db, partial ? true : e.target.checked)}
                      />
                      <Database />
                      <span className="ellipsis" style={{ flex: 1 }}>{db}</span>
                      {partial && <span className="muted" style={{ fontSize: 11 }}>{(s as string[]).length} selected</span>}
                    </div>
                    {open && list === "loading" && <div className="pick-row muted" style={{ paddingLeft: 58 }}>Loading…</div>}
                    {open &&
                      Array.isArray(list) &&
                      list.map((c) => (
                        <label key={c.name} className="pick-row" style={{ paddingLeft: 58 }}>
                          <input
                            type="checkbox"
                            checked={s === "all" || (Array.isArray(s) && s.includes(c.name))}
                            onChange={(e) => toggleCol(db, c.name, e.target.checked)}
                          />
                          <Collection size={13} />
                          <span className="ellipsis" style={{ flex: 1 }}>{c.name}</span>
                          {c.kind !== "collection" && <span className="muted" style={{ fontSize: 11 }}>{c.kind}</span>}
                        </label>
                      ))}
                    {open && Array.isArray(list) && list.length === 0 && <div className="pick-row muted" style={{ paddingLeft: 58 }}>No collections</div>}
                  </div>
                );
              })}
            </div>
          )}
          {only && !onlyIsView && (
            <label className="field">
              Filter (optional, only matching documents are exported)
              <input className="input mono" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder='{ status: "active" }' spellCheck={false} autoComplete="off" />
              {!scope.collection && count !== null && <span className="muted" style={{ fontWeight: 400 }}>{fmt(count)} documents</span>}
            </label>
          )}
          {onlyIsView && <div className="banner warn">This is a view. MongoBoard saves its definition, so you can recreate it on import.</div>}
        </>
      )}

      {step === 1 && (
        <>
          <h2>Which format?</h2>
          <div className="col" style={{ gap: 10 }} role="radiogroup" aria-label="Format">
            <Choice name="format" on={format === "bson"} onPick={() => setFormat("bson")} title="BSON dump (same layout as mongodump)">
              Keeps every MongoDB data type exactly, with indexes and collection options. Best for backups. Restore it with MongoBoard or mongorestore.
            </Choice>
            <Choice name="format" on={format === "json"} onPick={() => setFormat("json")} title="JSON (Extended JSON)">
              Readable text that other tools can open. Works with mongoimport, scripts and spreadsheets.
            </Choice>
          </div>
          {format === "json" && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 14 }}>
              <label className="field">
                Types
                <select className="select" value={jsonMode} onChange={(e) => setJsonMode(e.target.value as "canonical" | "relaxed")}>
                  <option value="relaxed">Relaxed (easier to read)</option>
                  <option value="canonical">Canonical (exact types)</option>
                </select>
              </label>
              <label className="field">
                Layout
                <select className="select" value={jsonArray ? "array" : "lines"} onChange={(e) => setJsonArray(e.target.value === "array")}>
                  <option value="lines">One per line (mongoexport)</option>
                  <option value="array">A JSON array</option>
                </select>
              </label>
            </div>
          )}
          <div className="col" style={{ gap: 10 }}>
            <label className="check">
              <input type="checkbox" checked={gzip} onChange={(e) => setGzip(e.target.checked)} />
              Compress with gzip (.gz), usually 5 to 10 times smaller
            </label>
            {format === "json" && (
              <label className="check">
                <input type="checkbox" checked={includeIndexes} onChange={(e) => setIncludeIndexes(e.target.checked)} />
                Also save indexes and collection options (a .metadata.json file next to each collection)
              </label>
            )}
          </div>
        </>
      )}

      {step === 2 && (
        <>
          <h2>Where should it be saved?</h2>
          {canSingle && (
            <div className="col" style={{ gap: 10 }} role="radiogroup" aria-label="Save as">
              <Choice name="single" on={singleFile} onPick={() => setSingleFile(true)} title="A single file">
                {fileName}
              </Choice>
              <Choice name="single" on={!singleFile} onPick={() => setSingleFile(false)} title="A folder">
                Same layout as a database export, so it can include the indexes file.
              </Choice>
            </div>
          )}
          <label className="field">
            Folder
            <span className="row">
              <input className="input mono" style={{ flex: 1 }} value={folder} onChange={(e) => setFolder(e.target.value)} spellCheck={false} />
              <button type="button" className="btn" onClick={choose}>
                Choose…
              </button>
            </span>
          </label>
          <label className="field">
            {useSingle ? "File name" : "New folder name"}
            <span className="row">
              <input className="input mono" style={{ flex: 1 }} value={useSingle ? name.replace(/\.(json|bson)(\.gz)?$/i, "") : name} onChange={(e) => setName(e.target.value)} spellCheck={false} />
              {useSingle && <span className="muted mono">.{ext}</span>}
            </span>
          </label>
          <p className="muted selectable mono" style={{ fontSize: 12 }}>{dest}</p>
          {destProblem && status && <div className="banner error">{destProblem}</div>}
          {!destProblem && useSingle && status?.exists && <div className="banner warn">A file with this name already exists and will be replaced.</div>}
        </>
      )}

      {step === 3 && (
        <>
          <h2>Ready to export</h2>
          <dl className="review">
            <dt>Connection</dt>
            <dd><ConnLine profile={profile} /></dd>
            <dt>What</dt>
            <dd className="mono">{selCount.map((s) => <div key={s}>{s}</div>)}</dd>
            {only && filter.trim() && (
              <>
                <dt>Filter</dt>
                <dd className="mono">{filter}{count !== null && <span className="muted"> · {fmt(count)} documents</span>}</dd>
              </>
            )}
            <dt>Format</dt>
            <dd>
              {format === "bson" ? "BSON dump (mongodump layout)" : `Extended JSON, ${jsonMode}, ${jsonArray ? "array" : "one document per line"}`}
              {gzip ? ", gzip" : ""}
              {format === "json" && includeIndexes && !useSingle ? ", with indexes" : ""}
            </dd>
            <dt>Save to</dt>
            <dd className="mono selectable">{dest}</dd>
          </dl>
          <p>The export runs in the background. You can keep working, and the main window shows its progress.</p>
        </>
      )}
    </Shell>
  );
}

// ---------------------------------------------------------------- import

interface Row {
  key: string;
  label: string;
  bytes: number;
  kind: string;
  on: boolean;
  db: string;
  collection: string;
  dataFile?: string | null;
  metadataFile?: string | null;
  format: TransferFormat;
}

function nameProblem(db: string, collection: string): string | null {
  if (!db.trim()) return "needs a database";
  if (!collection.trim()) return "needs a collection name";
  if (SKIPPED.includes(db)) return `MongoBoard doesn't import into "${db}"`;
  if (/[/\\. "$]/.test(db)) return `"${db}" can't be a database name`;
  if (collection.startsWith("system.") || collection.includes("$")) return `"${collection}" can't be a collection name`;
  return null;
}

function ImportWizard({ scope, profile }: { scope: Scope; profile: ProfileView }) {
  const steps = ["Choose the backup", "Where to import", "How to import", "Review"];
  const [step, setStep] = useState(DEMO_STEP);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState("");
  const [scan, setScan] = useState<ScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [mode, setMode] = useState<ImportMode>("insert");
  const [restoreIndexes, setRestoreIndexes] = useState(true);
  const [preview, setPreview] = useState<TargetState[] | null>(null);
  const [confirmDrop, setConfirmDrop] = useState(false);
  const [confirmProd, setConfirmProd] = useState(false);
  const prod = profile.tag === "production";

  useEffect(() => {
    if (DEMO_STEP) {
      setPath("/Users/david/Downloads/qa-deliveries-20261216-0930");
      runScan("/Users/david/Downloads/qa-deliveries-20261216-0930");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function runScan(p: string) {
    if (!p.trim()) return;
    setScanning(true);
    setError(null);
    setScan(null);
    try {
      const result = await api.scanImportSource(p.trim());
      setScan(result);
      const single = result.items.length === 1;
      setRows(
        result.items.map((it, i) => {
          const db = scope.db ?? it.db ?? "";
          const collection = scope.collection && (single || it.collection === scope.collection) ? scope.collection : it.collection;
          const on = scope.collection ? (single ? true : it.collection === scope.collection || (i === 0 && !result.items.some((x) => x.collection === scope.collection))) : true;
          return {
            key: `${it.db ?? ""}/${it.collection}/${i}`,
            label: it.db && result.isDir ? `${it.db}.${it.collection}` : it.collection,
            bytes: it.bytes,
            kind: it.kind,
            on,
            db,
            collection,
            dataFile: it.dataFile,
            metadataFile: it.metadataFile,
            format: it.format,
          };
        }),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setScanning(false);
    }
  }

  async function choose(directory: boolean) {
    try {
      const picked = await openDialog({
        directory,
        multiple: false,
        title: directory ? "Choose a backup folder" : "Choose a backup file",
        filters: directory ? undefined : [{ name: "Backup files", extensions: ["json", "jsonl", "ndjson", "bson", "gz"] }],
      });
      if (typeof picked === "string") {
        setPath(picked);
        runScan(picked);
      }
    } catch (e) {
      setError(errorText(e));
    }
  }

  const chosen = rows.filter((r) => r.on);
  const problems = chosen.map((r) => ({ r, p: nameProblem(r.db, r.collection) })).filter((x) => x.p);
  const targets = chosen.map((r) => `${r.db}.${r.collection}`);
  const duplicate = targets.find((t, i) => targets.indexOf(t) !== i);

  useEffect(() => {
    if (step !== 3) return;
    setPreview(null);
    setConfirmDrop(false);
    setConfirmProd(false);
    if (chosen.length === 0) return;
    api.importPreview(scope.id, chosen.map((r) => ({ db: r.db, collection: r.collection }))).then(setPreview, (e) => setError(errorText(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, rows.length]);

  const existing = preview?.filter((t) => t.exists) ?? [];
  const willDrop = mode === "drop" && existing.length > 0;
  const needProd = prod && profile.confirmProdWrites;

  async function start() {
    setBusy(true);
    setError(null);
    const options: ImportOptions = {
      items: chosen.map((r) => ({ dataFile: r.dataFile, metadataFile: r.metadataFile, format: r.format, db: r.db.trim(), collection: r.collection.trim() })),
      mode,
      restoreIndexes,
    };
    const dbsTouched = [...new Set(chosen.map((r) => r.db))];
    const into = chosen.length === 1 ? `${chosen[0].db}.${chosen[0].collection}` : dbsTouched.length === 1 ? dbsTouched[0] : profile.name;
    try {
      await api.startImport(scope.id, `Import into ${into}`, options);
      await getCurrentWindow().close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const canNext = [
    !!scan && chosen.length > 0 && !scanning,
    problems.length === 0 && !duplicate,
    true,
    !!preview && (!willDrop || confirmDrop) && (!needProd || confirmProd),
  ][step];

  const place = scope.collection ? `${scope.db}.${scope.collection}` : scope.db ?? profile.name;

  return (
    <Shell
      title="Import"
      sub={`Into ${place}`}
      steps={steps}
      step={step}
      error={error}
      canNext={canNext}
      busy={busy}
      onBack={() => setStep((s) => s - 1)}
      onNext={() => (step === steps.length - 1 ? start() : setStep((s) => s + 1))}
      finishLabel={willDrop ? "Drop and import" : "Start import"}
      finishDanger={willDrop}
    >
      {step === 0 && (
        <>
          <h2>Which backup do you want to import?</h2>
          <p>
            Choose a folder exported by MongoBoard or mongodump, or a single <span className="mono">.json</span>, <span className="mono">.bson</span> or{" "}
            <span className="mono">.gz</span> file (mongoexport files work too).
          </p>
          <div className="row">
            <button type="button" className="btn lg" onClick={() => choose(true)}>Choose folder…</button>
            <button type="button" className="btn lg" onClick={() => choose(false)}>Choose file…</button>
          </div>
          <label className="field">
            Or paste a path
            <span className="row">
              <input
                className="input mono"
                style={{ flex: 1 }}
                value={path}
                onChange={(e) => setPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    runScan(path);
                  }
                }}
                spellCheck={false}
                placeholder="/Users/you/Downloads/backup"
              />
              <button type="button" className="btn" onClick={() => runScan(path)} disabled={!path.trim() || scanning}>
                {scanning ? "Reading…" : "Read"}
              </button>
            </span>
          </label>
          {scan && (
            <>
              <p className="muted">Found {scan.items.length === 1 ? "1 collection" : `${scan.items.length} collections`}. Untick any you don't want.</p>
              <div className="pick-list">
                {rows.map((r) => (
                  <label key={r.key} className="pick-row">
                    <input type="checkbox" checked={r.on} onChange={(e) => setRows((rs) => rs.map((x) => (x.key === r.key ? { ...x, on: e.target.checked } : x)))} />
                    <Collection size={13} />
                    <span className="ellipsis mono" style={{ flex: 1, fontSize: 12 }}>{r.label}</span>
                    <span className="muted" style={{ fontSize: 11 }}>{r.kind === "view" ? "view" : formatBytes(r.bytes)}</span>
                  </label>
                ))}
              </div>
              {scan.notes.length > 0 && <p className="muted" style={{ fontSize: 12 }}>{scan.notes.join(". ")}.</p>}
            </>
          )}
        </>
      )}

      {step === 1 && (
        <>
          <h2>Where should each collection go?</h2>
          <p>
            Into <ConnLine profile={profile} />. Change a database or collection name to import under another name. Missing databases and collections are created.
          </p>
          <div className="pick-list" style={{ maxHeight: 340 }}>
            {chosen.map((r) => {
              const p = nameProblem(r.db, r.collection);
              const set = (patch: Partial<Row>) => setRows((rs) => rs.map((x) => (x.key === r.key ? { ...x, ...patch } : x)));
              return (
                <div key={r.key} className="pick-row" style={{ flexWrap: "wrap", padding: "6px 10px" }}>
                  <span className="ellipsis mono muted" style={{ width: "34%", fontSize: 12 }} title={r.label}>{r.label}</span>
                  <span className="muted">→</span>
                  <input className="input mono" style={{ width: "27%" }} aria-label={`Database for ${r.label}`} value={r.db} onChange={(e) => set({ db: e.target.value })} placeholder="database" spellCheck={false} />
                  <span className="muted">.</span>
                  <input className="input mono" style={{ flex: 1, minWidth: 90 }} aria-label={`Collection for ${r.label}`} value={r.collection} onChange={(e) => set({ collection: e.target.value })} placeholder="collection" spellCheck={false} />
                  {p && <span style={{ width: "100%", color: "var(--danger-text)", fontSize: 11.5, paddingLeft: 4 }}>{p}</span>}
                </div>
              );
            })}
          </div>
          {duplicate && <div className="banner error">Two collections would go into {duplicate}. Give one of them another name.</div>}
        </>
      )}

      {step === 2 && (
        <>
          <h2>What if a collection already has data?</h2>
          <div className="col" style={{ gap: 10 }} role="radiogroup" aria-label="Import mode">
            <Choice name="mode" on={mode === "insert"} onPick={() => setMode("insert")} title="Add documents, keep what's there">
              Documents whose _id already exists are skipped, so nothing is changed or lost.
            </Choice>
            <Choice name="mode" on={mode === "upsert"} onPick={() => setMode("upsert")} title="Add documents and replace matching ones">
              Documents whose _id already exists are replaced with the version from the backup.
            </Choice>
            <Choice name="mode" on={mode === "drop"} onPick={() => setMode("drop")} title="Replace each collection completely">
              Each existing collection is dropped first, with its documents and indexes, then imported from the backup. This can't be undone.
            </Choice>
          </div>
          <label className="check">
            <input type="checkbox" checked={restoreIndexes} onChange={(e) => setRestoreIndexes(e.target.checked)} />
            Rebuild indexes saved in the backup
          </label>
        </>
      )}

      {step === 3 && (
        <>
          <h2>Ready to import</h2>
          {!preview && <p className="muted">Checking the target collections…</p>}
          {preview && (
            <div className="pick-list" style={{ maxHeight: 220 }}>
              {preview.map((t) => (
                <div key={`${t.db}.${t.collection}`} className="pick-row">
                  <span className="ellipsis mono" style={{ flex: 1, fontSize: 12 }}>{t.db}.{t.collection}</span>
                  {t.exists ? (
                    <span className={mode === "drop" ? "tag production" : "tag qa"}>
                      {mode === "drop" ? "Drop · " : "Exists · "}
                      {fmt(t.documents)} docs
                    </span>
                  ) : (
                    <span className="tag dev">New</span>
                  )}
                </div>
              ))}
            </div>
          )}
          {preview && existing.length > 0 && mode === "insert" && (
            <div className="banner ok">{existing.length === 1 ? "1 collection already exists" : `${existing.length} collections already exist`}. Documents with an _id that's already there are skipped.</div>
          )}
          {preview && existing.length > 0 && mode === "upsert" && (
            <div className="banner warn">
              {existing.length === 1 ? "1 collection already exists" : `${existing.length} collections already exist`}. Documents with the same _id will be replaced by the backup's version.
            </div>
          )}
          {willDrop && (
            <div className="banner error col" style={{ gap: 8 }}>
              <span>
                {existing.length === 1 ? "1 existing collection" : `${existing.length} existing collections`} ({fmt(existing.reduce((n, t) => n + t.documents, 0))} documents) will be dropped and replaced. This can't be undone.
              </span>
              <label className="check" style={{ color: "inherit" }}>
                <input type="checkbox" checked={confirmDrop} onChange={(e) => setConfirmDrop(e.target.checked)} />
                Drop {existing.length === 1 ? "it" : "them"} and import
              </label>
            </div>
          )}
          {prod && (
            <div className="banner error col" style={{ gap: 8 }}>
              <span>⚠️ {profile.name} is a <strong>Production</strong> connection.</span>
              {needProd && (
                <label className="check" style={{ color: "inherit" }}>
                  <input type="checkbox" checked={confirmProd} onChange={(e) => setConfirmProd(e.target.checked)} />
                  Import into Production
                </label>
              )}
            </div>
          )}
          <dl className="review">
            <dt>From</dt>
            <dd className="mono selectable">{scan?.path}</dd>
            <dt>Into</dt>
            <dd><ConnLine profile={profile} /></dd>
            <dt>Mode</dt>
            <dd>{mode === "insert" ? "Add, skip existing _id" : mode === "upsert" ? "Add and replace matching _id" : "Drop and replace"}{restoreIndexes ? ", rebuild indexes" : ""}</dd>
          </dl>
          <p>The import runs in the background. You can keep working, and the main window shows its progress.</p>
        </>
      )}
    </Shell>
  );
}
