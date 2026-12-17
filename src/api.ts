// Typed wrappers around the Rust commands in src-tauri/src/commands.rs.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";

// VITE_DEMO=1 swaps the Rust backend for sample data (README screenshots).
const invoke: typeof tauriInvoke =
  import.meta.env.VITE_DEMO === "1"
    ? (cmd, args) =>
        cmd.startsWith("open_connection_") || cmd === "open_transfer_wizard" || cmd === "parse_connection_string" || cmd === "to_extended_json" || cmd === "find_pipeline"
          ? tauriInvoke(cmd, args) // window management and pure parsing stay real in demo mode
          : import("./demo").then((m) => m.demoInvoke(cmd, args as Record<string, unknown>))
    : tauriInvoke;

export type EnvTag = "production" | "qa" | "dev" | "local" | "none";
export type AuthKind = "none" | "password" | "aws";

export interface Profile {
  id: string;
  name: string;
  uri: string;
  auth: AuthKind;
  username?: string | null;
  authSource?: string | null;
  authMechanism?: string | null;
  awsProfile?: string | null;
  tag: EnvTag;
  readOnly: boolean;
  confirmProdWrites: boolean;
  defaultDatabase?: string | null;
  lastUsed?: number | null;
  passwordSaved?: boolean | null;
}

export interface ProfileView extends Profile {
  hasPassword: boolean;
}

export interface ParsedUri {
  uri: string;
  name?: string | null;
  username?: string | null;
  password?: string | null;
  auth?: AuthKind | null;
  authSource?: string | null;
  authMechanism?: string | null;
  awsProfile?: string | null;
  defaultDatabase?: string | null;
  tag?: EnvTag | null;
  notes: string[];
}

export interface ServerInfo {
  version: string;
  topology: string;
  latencyMs: number;
}

export interface OpenConnection {
  profile: ProfileView;
  server: ServerInfo;
}

export interface DatabaseInfo {
  name: string;
  sizeOnDisk: number;
}

export interface CollectionInfo {
  name: string;
  kind: "collection" | "view" | "timeseries";
}

export interface TreeNode {
  key: string;
  typeName: string;
  value: string;
  children?: TreeNode[];
}

export interface ResultDoc {
  id: string | null;
  shell: string;
  shellWithoutId: string;
  tree: TreeNode;
}

export interface FindResult {
  docs: ResultDoc[];
  elapsedMs: number;
  skip: number;
  hasMore: boolean;
}

export interface FindRequest {
  db: string;
  collection: string;
  filter: string;
  projection: string;
  sort: string;
  skip: number;
  limit: number;
  /** Joins to other collections; the query then runs as an aggregation. */
  lookups?: Lookup[];
}

/** One `$lookup`: documents of `from` whose `foreignField` equals this document's `localField`, written to `as`. */
export interface Lookup {
  from: string;
  localField: string;
  foreignField: string;
  /** Defaults to `from` when empty. */
  as: string;
  /** Keep only the first match, as an object. */
  firstOnly: boolean;
}

export type TransferFormat = "bson" | "json";
export type JobKind = "export" | "import";
export type JobState = "running" | "done" | "failed" | "cancelled";
export type ImportMode = "insert" | "upsert" | "drop";

export interface ExportSelection {
  db: string;
  /** All collections when omitted. */
  collections?: string[] | null;
}

export interface ExportOptions {
  items: ExportSelection[];
  format: TransferFormat;
  gzip: boolean;
  jsonMode: "canonical" | "relaxed";
  jsonArray: boolean;
  includeIndexes: boolean;
  filter: string;
  singleFile: boolean;
  dest: string;
}

export interface JobInfo {
  id: string;
  kind: JobKind;
  connId: string;
  title: string;
  state: JobState;
  doneDocs: number;
  totalDocs: number;
  doneBytes: number;
  totalBytes: number;
  current: string;
  message?: string | null;
  path?: string | null;
  warnings: string[];
  startedAt: number;
  finishedAt?: number | null;
}

export interface FoundItem {
  dataFile?: string | null;
  metadataFile?: string | null;
  format: TransferFormat;
  gzip: boolean;
  db?: string | null;
  collection: string;
  bytes: number;
  kind: string;
}

export interface ScanResult {
  path: string;
  isDir: boolean;
  items: FoundItem[];
  notes: string[];
}

export interface ImportItem {
  dataFile?: string | null;
  metadataFile?: string | null;
  format: TransferFormat;
  db: string;
  collection: string;
}

export interface ImportOptions {
  items: ImportItem[];
  mode: ImportMode;
  restoreIndexes: boolean;
}

export interface TargetState {
  db: string;
  collection: string;
  exists: boolean;
  documents: number;
}

export interface PathStatus {
  exists: boolean;
  isDir: boolean;
  emptyDir: boolean;
  parentExists: boolean;
}

/** `connect-progress` event: sent before each connection try, and with `done` when it ends. */
export interface ConnectProgress {
  id: string;
  attempt: number;
  maxAttempts: number;
  lastError?: string | null;
  done: boolean;
}

/** Errors from Rust arrive as plain strings. */
export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export const api = {
  listProfiles: () => invoke<ProfileView[]>("list_profiles"),
  getProfile: (id: string) => invoke<ProfileView>("get_profile", { id }),
  saveProfile: (profile: Profile, password: string | null) =>
    invoke<ProfileView>("save_profile", { input: { ...profile, password } }),
  duplicateProfile: (id: string) => invoke<ProfileView>("duplicate_profile", { id }),
  deleteProfile: (id: string) => invoke<void>("delete_profile", { id }),
  parseConnectionString: (uri: string) => invoke<ParsedUri>("parse_connection_string", { uri }),
  testConnection: (profile: Profile, password: string | null) =>
    invoke<ServerInfo>("test_connection", { input: { ...profile, password } }),

  openConnectionManager: () => invoke<void>("open_connection_manager"),
  openConnectionEditor: (id: string | null) => invoke<void>("open_connection_editor", { id }),
  openConnection: (id: string) => invoke<ServerInfo>("open_connection", { id }),
  cancelConnect: (id: string) => invoke<void>("cancel_connect", { id }),
  listOpenConnections: () => invoke<OpenConnection[]>("list_open_connections"),
  closeConnection: (id: string) => invoke<void>("close_connection", { id }),
  reconnect: (id: string) => invoke<ServerInfo>("reconnect", { id }),
  listDatabases: (id: string) => invoke<DatabaseInfo[]>("list_databases", { id }),
  listCollections: (id: string, db: string) => invoke<CollectionInfo[]>("list_collections", { id, db }),
  find: (id: string, request: FindRequest) => invoke<FindResult>("find", { id, request }),
  findPipeline: (request: FindRequest) => invoke<string>("find_pipeline", { request }),
  sampleFields: (id: string, db: string, collection: string) => invoke<string[]>("sample_fields", { id, db, collection }),
  countDocuments: (id: string, db: string, collection: string, filter: string) =>
    invoke<number>("count_documents", { id, db, collection, filter }),
  formatDocument: (text: string) => invoke<string>("format_document", { text }),
  toExtendedJson: (text: string) => invoke<string>("to_extended_json", { text }),

  insertDocument: (id: string, db: string, collection: string, text: string) =>
    invoke<string>("insert_document", { id, db, collection, text }),
  replaceDocument: (id: string, db: string, collection: string, docId: string, text: string) =>
    invoke<number>("replace_document", { id, db, collection, docId, text }),
  dropDatabase: (id: string, db: string) => invoke<void>("drop_database", { id, db }),
  deleteDocument: (id: string, db: string, collection: string, docId: string) =>
    invoke<number>("delete_document", { id, db, collection, docId }),

  openTransferWizard: (mode: JobKind, id: string, db?: string | null, collection?: string | null) =>
    invoke<void>("open_transfer_wizard", { mode, id, db: db ?? null, collection: collection ?? null }),
  startExport: (id: string, title: string, options: ExportOptions) =>
    invoke<JobInfo>("start_export", { id, title, options }),
  startImport: (id: string, title: string, options: ImportOptions) =>
    invoke<JobInfo>("start_import", { id, title, options }),
  listJobs: () => invoke<JobInfo[]>("list_jobs"),
  cancelJob: (jobId: string) => invoke<void>("cancel_job", { jobId }),
  dismissJob: (jobId: string) => invoke<void>("dismiss_job", { jobId }),
  scanImportSource: (path: string) => invoke<ScanResult>("scan_import_source", { path }),
  importPreview: (id: string, targets: { db: string; collection: string }[]) =>
    invoke<TargetState[]>("import_preview", { id, targets }),
  pathStatus: (path: string) => invoke<PathStatus>("path_status", { path }),
  defaultExportFolder: () => invoke<string>("default_export_folder"),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
};

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** System databases the backend refuses to drop. */
export const PROTECTED_DATABASES = ["admin", "local", "config"];

export const TAG_LABEL: Record<EnvTag, string> = {
  production: "PROD",
  qa: "QA",
  dev: "DEV",
  local: "LOCAL",
  none: "—",
};

export function newProfile(id: string): Profile {
  return {
    id,
    name: "",
    uri: "mongodb://localhost:27017",
    auth: "none",
    username: "",
    authSource: "",
    authMechanism: "",
    awsProfile: "",
    tag: "none",
    readOnly: false,
    confirmProdWrites: true,
    defaultDatabase: "",
    lastUsed: null,
  };
}

export function relativeTime(ms?: number | null): string {
  if (!ms) return "Never";
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60000);
  if (min < 1) return "Just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return "Yesterday";
  if (d < 30) return `${d} days ago`;
  return new Date(ms).toLocaleDateString();
}
