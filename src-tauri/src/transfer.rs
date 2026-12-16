//! Export (backup) and import (restore) of collections, databases and whole connections.
//!
//! Two on-disk formats, both written and read here in pure Rust (no mongodump/mongorestore needed):
//! - **BSON dump**: the exact `mongodump` folder layout, `<folder>/<db>/<collection>.bson` plus
//!   `<collection>.metadata.json` (options + indexes). Every BSON type survives. `mongorestore --dir`
//!   (with `--gzip` when compressed) restores it too.
//! - **JSON**: Extended JSON, one file per collection, one document per line (what `mongoexport`
//!   writes and `mongoimport` reads) or a JSON array. Canonical mode keeps every type; relaxed mode
//!   is easier to read.
//!
//! Either can be gzip-compressed (`.gz`). Jobs run in the background and report progress through
//! [`Job`]; the main window shows them as a progress bar.

use crate::error::{AppError, AppResult};
use crate::shell_json;
use bson::{doc, Bson, Document, RawDocumentBuf};
use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};
use futures_util::TryStreamExt;
use mongodb::{Client, Collection, Database};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use uuid::Uuid;

/// Databases that are never exported from a whole connection and never imported into.
pub const SKIPPED_DATABASES: [&str; 2] = ["local", "config"];
const BATCH_DOCS: usize = 1000;
const BATCH_BYTES: usize = 4 * 1024 * 1024;
const EMIT_EVERY: Duration = Duration::from_millis(150);

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------- jobs

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum JobKind {
    Export,
    Import,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum JobState {
    Running,
    Done,
    Failed,
    Cancelled,
}

/// What the main window shows for a background job.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobInfo {
    pub id: Uuid,
    pub kind: JobKind,
    pub conn_id: Uuid,
    /// e.g. "Export qa › deliveries"
    pub title: String,
    pub state: JobState,
    pub done_docs: u64,
    /// Export: documents expected (an estimate without a filter). Import: unknown (0).
    pub total_docs: u64,
    pub done_bytes: u64,
    /// Import: size of the files being read. Export: 0.
    pub total_bytes: u64,
    /// Namespace being worked on right now.
    pub current: String,
    pub message: Option<String>,
    /// Export: where the backup was written.
    pub path: Option<String>,
    pub warnings: Vec<String>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
}

type Emit = Box<dyn Fn(&JobInfo) + Send + Sync>;

/// A running (or finished) job: its progress plus a cancel flag.
pub struct Job {
    cancel: Arc<AtomicBool>,
    info: Mutex<JobInfo>,
    last_emit: Mutex<Instant>,
    emit: Emit,
}

impl Job {
    pub fn new(kind: JobKind, conn_id: Uuid, title: String, emit: Emit) -> Arc<Job> {
        Arc::new(Job {
            cancel: Arc::new(AtomicBool::new(false)),
            info: Mutex::new(JobInfo {
                id: Uuid::new_v4(),
                kind,
                conn_id,
                title,
                state: JobState::Running,
                done_docs: 0,
                total_docs: 0,
                done_bytes: 0,
                total_bytes: 0,
                current: String::new(),
                message: None,
                path: None,
                warnings: Vec::new(),
                started_at: now_millis(),
                finished_at: None,
            }),
            last_emit: Mutex::new(Instant::now() - EMIT_EVERY),
            emit,
        })
    }

    pub fn snapshot(&self) -> JobInfo {
        self.info.lock().unwrap().clone()
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }

    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::SeqCst)
    }

    /// Change the progress; tells the UI at most every 150 ms.
    fn update(&self, f: impl FnOnce(&mut JobInfo)) {
        let snap = {
            let mut info = self.info.lock().unwrap();
            f(&mut info);
            info.clone()
        };
        let mut last = self.last_emit.lock().unwrap();
        if last.elapsed() >= EMIT_EVERY {
            *last = Instant::now();
            drop(last);
            (self.emit)(&snap);
        }
    }

    fn warn(&self, w: String) {
        self.update(|i| i.warnings.push(w));
    }

    /// Final state; always tells the UI.
    fn finish(&self, state: JobState, message: String) {
        let snap = {
            let mut info = self.info.lock().unwrap();
            info.state = state;
            info.message = Some(message);
            info.finished_at = Some(now_millis());
            info.current.clear();
            info.clone()
        };
        (self.emit)(&snap);
    }
}

/// All jobs of this app session, newest last.
#[derive(Default)]
pub struct Jobs {
    jobs: Mutex<Vec<Arc<Job>>>,
}

impl Jobs {
    pub fn add(&self, job: Arc<Job>) {
        self.jobs.lock().unwrap().push(job);
    }
    pub fn list(&self) -> Vec<JobInfo> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .map(|j| j.snapshot())
            .collect()
    }
    pub fn get(&self, id: Uuid) -> Option<Arc<Job>> {
        self.jobs
            .lock()
            .unwrap()
            .iter()
            .find(|j| j.snapshot().id == id)
            .cloned()
    }
    /// Forget a finished job (the UI's dismiss button).
    pub fn remove_finished(&self, id: Uuid) {
        self.jobs
            .lock()
            .unwrap()
            .retain(|j| !(j.snapshot().id == id && j.snapshot().state != JobState::Running));
    }
}

fn plural(n: u64, word: &str) -> String {
    let num = group_digits(n);
    if n == 1 {
        format!("{num} {word}")
    } else {
        format!("{num} {word}s")
    }
}

fn group_digits(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::new();
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

// ---------------------------------------------------------------- file names

/// Characters that can't (or shouldn't) appear in file names are %-escaped, like mongodump does.
pub fn escape_name(name: &str) -> String {
    let mut out = String::new();
    for (i, c) in name.chars().enumerate() {
        match c {
            '%' | '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => {
                out.push_str(&format!("%{:02X}", c as u32))
            }
            '.' if i == 0 => out.push_str("%2E"),
            c if (c as u32) < 0x20 => out.push_str(&format!("%{:02X}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

pub fn unescape_name(name: &str) -> String {
    let bytes = name.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(b) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(b);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------------------------------------------------------------- writers

enum Out {
    Plain(BufWriter<File>),
    Gz(GzEncoder<BufWriter<File>>),
}

impl Out {
    fn create(path: &Path, gzip: bool) -> io::Result<Out> {
        let file = BufWriter::with_capacity(1 << 20, File::create(path)?);
        Ok(if gzip {
            Out::Gz(GzEncoder::new(file, Compression::default()))
        } else {
            Out::Plain(file)
        })
    }
    fn finish(self) -> io::Result<()> {
        match self {
            Out::Plain(mut w) => w.flush(),
            Out::Gz(w) => w.finish()?.flush(),
        }
    }
}

impl Write for Out {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Out::Plain(w) => w.write(buf),
            Out::Gz(w) => w.write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            Out::Plain(w) => w.flush(),
            Out::Gz(w) => w.flush(),
        }
    }
}

// ---------------------------------------------------------------- export

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Bson,
    Json,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum JsonMode {
    #[default]
    Canonical,
    Relaxed,
}

/// One database to export: all of its collections, or only the listed ones.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSelection {
    pub db: String,
    #[serde(default)]
    pub collections: Option<Vec<String>>,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    pub items: Vec<ExportSelection>,
    pub format: Format,
    #[serde(default)]
    pub gzip: bool,
    #[serde(default)]
    pub json_mode: JsonMode,
    #[serde(default)]
    pub json_array: bool,
    /// Write `<collection>.metadata.json` (options + indexes). Always on for BSON dumps.
    #[serde(default = "yes")]
    pub include_indexes: bool,
    /// Shell-syntax filter; only allowed when exporting one collection.
    #[serde(default)]
    pub filter: String,
    /// JSON export of one collection into a single file (`dest` is that file).
    #[serde(default)]
    pub single_file: bool,
    /// The folder to create, or the file to write when `single_file`.
    pub dest: String,
}

struct Ns {
    db: String,
    coll: String,
    view: bool,
}

/// File extension of a data file.
fn data_ext(format: Format, gzip: bool) -> &'static str {
    match (format, gzip) {
        (Format::Bson, false) => "bson",
        (Format::Bson, true) => "bson.gz",
        (Format::Json, false) => "json",
        (Format::Json, true) => "json.gz",
    }
}

/// Check a destination before starting: a folder must not exist yet (or be empty).
pub fn check_destination(opts: &ExportOptions) -> AppResult<()> {
    let dest = Path::new(&opts.dest);
    if opts.dest.trim().is_empty() || !dest.is_absolute() {
        return Err(AppError::msg("Choose where to save the export"));
    }
    let parent = dest
        .parent()
        .ok_or_else(|| AppError::msg("Choose where to save the export"))?;
    if !parent.is_dir() {
        return Err(AppError::msg(format!(
            "The folder {} doesn't exist",
            parent.display()
        )));
    }
    if opts.single_file {
        if dest.is_dir() {
            return Err(AppError::msg(format!("{} is a folder", dest.display())));
        }
    } else if dest.exists() {
        let empty = dest.is_dir() && fs::read_dir(dest)?.next().is_none();
        if !empty {
            return Err(AppError::msg(format!(
                "{} already exists. Choose another name so nothing is overwritten.",
                dest.display()
            )));
        }
    }
    Ok(())
}

async fn resolve_namespaces(client: &Client, items: &[ExportSelection]) -> AppResult<Vec<Ns>> {
    let mut out = Vec::new();
    for item in items {
        let all = crate::mongo::list_collections(client, &item.db).await?;
        let wanted: Option<&Vec<String>> = item.collections.as_ref();
        for c in all {
            if c.name.starts_with("system.") {
                continue;
            }
            if let Some(w) = wanted {
                if !w.contains(&c.name) {
                    continue;
                }
            }
            out.push(Ns {
                db: item.db.clone(),
                coll: c.name,
                view: c.kind == "view",
            });
        }
        if let Some(w) = wanted {
            for name in w {
                if !out.iter().any(|n| &n.db == &item.db && &n.coll == name) {
                    return Err(AppError::msg(format!(
                        "Collection {}.{} wasn't found",
                        item.db, name
                    )));
                }
            }
        }
    }
    Ok(out)
}

/// `{ options, indexes, uuid, collectionName, type }`, the same as mongodump's metadata file.
async fn collection_metadata(db: &Database, coll: &str) -> AppResult<Document> {
    let listed = db
        .run_command(doc! { "listCollections": 1, "filter": { "name": coll } })
        .await?;
    let spec = listed
        .get_document("cursor")
        .ok()
        .and_then(|c| c.get_array("firstBatch").ok())
        .and_then(|b| b.first())
        .and_then(|b| b.as_document())
        .cloned()
        .unwrap_or_default();
    let options = spec.get_document("options").cloned().unwrap_or_default();
    let kind = spec.get_str("type").unwrap_or("collection").to_string();
    let mut meta = doc! { "options": options };
    if kind != "view" {
        let indexes = match db.run_command(doc! { "listIndexes": coll }).await {
            Ok(r) => r
                .get_document("cursor")
                .ok()
                .and_then(|c| c.get_array("firstBatch").ok())
                .cloned()
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        meta.insert("indexes", indexes);
    } else {
        meta.insert("indexes", Bson::Array(Vec::new()));
    }
    if let Ok(Bson::Binary(b)) = spec
        .get_document("info")
        .map(|i| i.get("uuid").cloned().unwrap_or(Bson::Null))
    {
        let hex: String = b.bytes.iter().map(|x| format!("{x:02x}")).collect();
        meta.insert("uuid", hex);
    }
    meta.insert("collectionName", coll);
    meta.insert("type", kind);
    Ok(meta)
}

fn write_json_value(out: &mut Out, doc: Document, mode: JsonMode) -> io::Result<()> {
    let value = match mode {
        JsonMode::Canonical => Bson::Document(doc).into_canonical_extjson(),
        JsonMode::Relaxed => Bson::Document(doc).into_relaxed_extjson(),
    };
    serde_json::to_writer(&mut *out, &value).map_err(io::Error::from)
}

/// Export; returns the summary line. Partial output is removed on failure or cancel.
pub async fn run_export(client: Client, opts: ExportOptions, job: Arc<Job>) {
    // Refuse before touching anything: an existing folder is never written into or removed.
    if let Err(e) = check_destination(&opts) {
        job.finish(JobState::Failed, e.to_string());
        return;
    }
    let dest = PathBuf::from(&opts.dest);
    let existed = dest.exists();
    let result = export_inner(&client, &opts, &job).await;
    match result {
        Ok(summary) => {
            job.update(|i| i.path = Some(opts.dest.clone()));
            job.finish(JobState::Done, summary);
        }
        Err(e) => {
            let e = match e {
                AppError::Io(io) => AppError::msg(format!("Could not write the backup: {io}")),
                other => other,
            };
            // Remove what was written: a half-finished backup is worse than none.
            let wrote = if opts.single_file {
                dest.is_file()
            } else {
                fs::read_dir(&dest)
                    .map(|mut d| d.next().is_some())
                    .unwrap_or(false)
            };
            if opts.single_file {
                let _ = fs::remove_file(&dest);
            } else if dest.is_dir() {
                let _ = fs::remove_dir_all(&dest);
                if existed {
                    // It was an empty folder the user chose: leave it as it was.
                    let _ = fs::create_dir(&dest);
                }
            }
            let removed = if wrote {
                " The partial files were removed."
            } else {
                ""
            };
            if job.cancelled() {
                job.finish(JobState::Cancelled, format!("Export cancelled.{removed}"));
            } else {
                job.finish(JobState::Failed, format!("{e}{removed}"));
            }
        }
    }
}

async fn export_inner(client: &Client, opts: &ExportOptions, job: &Job) -> AppResult<String> {
    check_destination(opts)?;
    let filter = shell_json::parse_document(&opts.filter)?;
    let namespaces = resolve_namespaces(client, &opts.items).await?;
    if namespaces.is_empty() {
        return Err(AppError::msg(
            "There's nothing to export: no collections found",
        ));
    }
    let data_ns: Vec<&Ns> = namespaces.iter().filter(|n| !n.view).collect();
    if !filter.is_empty() && data_ns.len() != 1 {
        return Err(AppError::msg(
            "A filter works only when exporting one collection",
        ));
    }
    if opts.single_file && (namespaces.len() != 1 || opts.format != Format::Json) {
        return Err(AppError::msg("A single file holds one collection as JSON"));
    }
    if opts.single_file && namespaces[0].view {
        return Err(AppError::msg(
            "A view has no documents of its own to export",
        ));
    }

    // Totals for the progress bar.
    let mut total = 0u64;
    for ns in &data_ns {
        let coll = client.database(&ns.db).collection::<Document>(&ns.coll);
        let n = if filter.is_empty() {
            coll.estimated_document_count().await.unwrap_or(0)
        } else {
            coll.count_documents(filter.clone()).await?
        };
        total += n;
    }
    job.update(|i| i.total_docs = total);

    let dest = PathBuf::from(&opts.dest);
    if !opts.single_file {
        fs::create_dir_all(&dest)?;
    }
    let mut written = 0u64;
    let mut collections = 0u64;
    let mut views = 0u64;
    for ns in &namespaces {
        if job.cancelled() {
            return Err(AppError::msg("Cancelled"));
        }
        let label = format!("{}.{}", ns.db, ns.coll);
        job.update(|i| i.current = label.clone());
        let db = client.database(&ns.db);
        let folder = if opts.single_file {
            dest.parent().unwrap().to_path_buf()
        } else {
            let f = dest.join(escape_name(&ns.db));
            fs::create_dir_all(&f)?;
            f
        };
        let base = escape_name(&ns.coll);

        if opts.format == Format::Bson || opts.include_indexes || ns.view {
            if opts.format == Format::Bson || opts.include_indexes {
                let meta = collection_metadata(&db, &ns.coll).await?;
                let name = if opts.gzip {
                    format!("{base}.metadata.json.gz")
                } else {
                    format!("{base}.metadata.json")
                };
                let path = if opts.single_file {
                    let stem = dest
                        .file_name()
                        .map(|f| f.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let stem = stem
                        .trim_end_matches(".gz")
                        .trim_end_matches(".json")
                        .to_string();
                    folder.join(format!("{stem}.metadata.json"))
                } else {
                    folder.join(name)
                };
                let mut out = Out::create(&path, opts.gzip && !opts.single_file)?;
                let value = Bson::Document(meta).into_canonical_extjson();
                serde_json::to_writer(&mut out, &value).map_err(io::Error::from)?;
                out.finish()?;
            }
        }
        if ns.view {
            views += 1;
            continue;
        }

        let path = if opts.single_file {
            dest.clone()
        } else {
            folder.join(format!("{base}.{}", data_ext(opts.format, opts.gzip)))
        };
        let mut out = Out::create(&path, opts.gzip)?;
        if opts.format == Format::Json && opts.json_array {
            out.write_all(b"[")?;
        }
        let coll = db.collection::<RawDocumentBuf>(&ns.coll);
        let mut cursor = coll.find(filter.clone()).batch_size(1000).await?;
        let mut first = true;
        let mut since_update = 0u64;
        while let Some(raw) = cursor.try_next().await? {
            match opts.format {
                Format::Bson => out.write_all(raw.as_bytes())?,
                Format::Json => {
                    if opts.json_array {
                        out.write_all(if first { b"\n" } else { b",\n" })?;
                    }
                    let doc: Document = raw
                        .to_document()
                        .map_err(|e| AppError::msg(format!("{label}: {e}")))?;
                    write_json_value(&mut out, doc, opts.json_mode)?;
                    if !opts.json_array {
                        out.write_all(b"\n")?;
                    }
                }
            }
            first = false;
            written += 1;
            since_update += 1;
            if since_update >= 200 {
                since_update = 0;
                if job.cancelled() {
                    return Err(AppError::msg("Cancelled"));
                }
                job.update(|i| i.done_docs = written);
            }
        }
        if opts.format == Format::Json && opts.json_array {
            out.write_all(if first { b"]\n" } else { b"\n]\n" })?;
        }
        out.finish()?;
        collections += 1;
        job.update(|i| i.done_docs = written);
    }
    let mut summary = format!(
        "Exported {} from {}",
        plural(written, "document"),
        plural(collections, "collection")
    );
    if views > 0 {
        summary.push_str(&format!(" and {}", plural(views, "view")));
    }
    summary.push('.');
    Ok(summary)
}

// ---------------------------------------------------------------- import: scanning

/// A collection found in a backup file or folder.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundItem {
    pub data_file: Option<String>,
    pub metadata_file: Option<String>,
    pub format: Format,
    pub gzip: bool,
    /// Database name from the folder layout (`<folder>/<db>/<collection>.bson`).
    pub db: Option<String>,
    pub collection: String,
    pub bytes: u64,
    /// "collection", "view" or "timeseries", from the metadata file when there is one.
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub path: String,
    pub is_dir: bool,
    pub items: Vec<FoundItem>,
    pub notes: Vec<String>,
}

/// Split a file name into (collection, format, gzip, is_metadata).
fn classify(name: &str) -> Option<(String, Format, bool, bool)> {
    let (stem, gzip) = match name.strip_suffix(".gz") {
        Some(s) => (s, true),
        None => (name, false),
    };
    if let Some(c) = stem.strip_suffix(".metadata.json") {
        return Some((c.to_string(), Format::Json, gzip, true));
    }
    for (ext, format) in [
        (".bson", Format::Bson),
        (".json", Format::Json),
        (".jsonl", Format::Json),
        (".ndjson", Format::Json),
    ] {
        if let Some(c) = stem.strip_suffix(ext) {
            if c.is_empty() {
                return None;
            }
            return Some((c.to_string(), format, gzip, false));
        }
    }
    None
}

fn metadata_kind(path: &Path) -> String {
    read_metadata(path)
        .ok()
        .and_then(|m| m.get_str("type").ok().map(str::to_string))
        .unwrap_or_else(|| "collection".into())
}

/// Read a `.metadata.json(.gz)` file.
fn read_metadata(path: &Path) -> AppResult<Document> {
    let mut text = String::new();
    open_maybe_gz(path, None)?.read_to_string(&mut text)?;
    let value: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| AppError::msg(format!("{}: {e}", path.display())))?;
    match Bson::try_from(value) {
        Ok(Bson::Document(d)) => Ok(d),
        _ => Err(AppError::msg(format!(
            "{} isn't a metadata file",
            path.display()
        ))),
    }
}

fn scan_folder(dir: &Path, db: &str, items: &mut Vec<FoundItem>, notes: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut data: HashMap<String, FoundItem> = HashMap::new();
    let mut metas: HashMap<String, PathBuf> = HashMap::new();
    let mut names: Vec<_> = entries.flatten().collect();
    names.sort_by_key(|e| e.file_name());
    for entry in names {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        // mongodump's description of the dump itself, not a collection.
        if name == "prelude.json" || name == "prelude.json.gz" {
            continue;
        }
        let Some((coll, format, gzip, is_meta)) = classify(&name) else {
            continue;
        };
        let coll = unescape_name(&coll);
        if is_meta {
            metas.insert(coll, path);
            continue;
        }
        if coll.starts_with("system.") {
            notes.push(format!("Skipped {db}.{coll} (system collection)"));
            continue;
        }
        if coll == "oplog" && format == Format::Bson && dir.join("prelude.json").exists() {
            continue;
        }
        let bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        data.insert(
            coll.clone(),
            FoundItem {
                data_file: Some(path.to_string_lossy().to_string()),
                metadata_file: None,
                format,
                gzip,
                db: Some(db.to_string()),
                collection: coll,
                bytes,
                kind: "collection".into(),
            },
        );
    }
    for (coll, meta) in metas {
        if coll.starts_with("system.") {
            continue;
        }
        let kind = metadata_kind(&meta);
        match data.get_mut(&coll) {
            Some(item) => {
                item.metadata_file = Some(meta.to_string_lossy().to_string());
                item.kind = kind;
            }
            None if kind == "view" => {
                data.insert(
                    coll.clone(),
                    FoundItem {
                        data_file: None,
                        metadata_file: Some(meta.to_string_lossy().to_string()),
                        format: Format::Json,
                        gzip: false,
                        db: Some(db.to_string()),
                        collection: coll,
                        bytes: 0,
                        kind,
                    },
                );
            }
            None => {}
        }
    }
    let mut found: Vec<FoundItem> = data.into_values().collect();
    found.sort_by(|a, b| a.collection.cmp(&b.collection));
    items.extend(found);
}

/// Look at a file or folder chosen for import and list the collections in it.
pub fn scan(path: &str) -> AppResult<ScanResult> {
    let p = Path::new(path);
    let mut items = Vec::new();
    let mut notes = Vec::new();
    if p.is_file() {
        let name = p
            .file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or_default();
        let (coll, format, gzip, is_meta) = classify(&name).ok_or_else(|| {
            AppError::msg(
                "MongoBoard can import .bson, .json, .jsonl and .ndjson files (optionally .gz)",
            )
        })?;
        if is_meta {
            return Err(AppError::msg(
                "That's a metadata file. Choose the .bson or .json file next to it, or the whole folder.",
            ));
        }
        let dir = p.parent().unwrap_or(Path::new("/"));
        let meta = ["metadata.json", "metadata.json.gz"]
            .iter()
            .map(|ext| dir.join(format!("{coll}.{ext}")))
            .find(|m| m.is_file());
        let kind = meta
            .as_deref()
            .map(metadata_kind)
            .unwrap_or("collection".into());
        items.push(FoundItem {
            data_file: Some(path.to_string()),
            metadata_file: meta.map(|m| m.to_string_lossy().to_string()),
            format,
            gzip,
            db: dir.file_name().map(|f| unescape_name(&f.to_string_lossy())),
            collection: unescape_name(&coll),
            bytes: p.metadata().map(|m| m.len()).unwrap_or(0),
            kind,
        });
        return Ok(ScanResult {
            path: path.into(),
            is_dir: false,
            items,
            notes,
        });
    }
    if !p.is_dir() {
        return Err(AppError::msg(format!("{path} wasn't found")));
    }
    let own_name = p
        .file_name()
        .map(|f| unescape_name(&f.to_string_lossy()))
        .unwrap_or_default();
    scan_folder(p, &own_name, &mut items, &mut notes);
    let mut subdirs: Vec<_> = fs::read_dir(p)?
        .flatten()
        .filter(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.'))
        .collect();
    subdirs.sort_by_key(|e| e.file_name());
    for sub in subdirs {
        let db = unescape_name(&sub.file_name().to_string_lossy());
        if SKIPPED_DATABASES.contains(&db.as_str()) {
            notes.push(format!("Skipped the {db} database"));
            continue;
        }
        scan_folder(&sub.path(), &db, &mut items, &mut notes);
    }
    if items.is_empty() {
        return Err(AppError::msg(
            "No backup files were found there. Choose a folder made by MongoBoard or mongodump, or a .json/.bson file.",
        ));
    }
    Ok(ScanResult {
        path: path.into(),
        is_dir: true,
        items,
        notes,
    })
}

// ---------------------------------------------------------------- import: reading

/// Counts bytes read from the file (before decompression), for the progress bar.
struct Counting<R> {
    inner: R,
    count: Arc<AtomicU64>,
}

impl<R: Read> Read for Counting<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.count.fetch_add(n as u64, Ordering::Relaxed);
        Ok(n)
    }
}

/// Open a file, decompressing it when it starts with the gzip magic bytes.
fn open_maybe_gz(path: &Path, count: Option<Arc<AtomicU64>>) -> AppResult<Box<dyn BufRead + Send>> {
    let file = File::open(path)
        .map_err(|e| AppError::msg(format!("Can't open {}: {e}", path.display())))?;
    let counting = Counting {
        inner: file,
        count: count.unwrap_or_default(),
    };
    let mut reader = BufReader::with_capacity(1 << 20, counting);
    let gz = reader.fill_buf()?.starts_with(&[0x1f, 0x8b]);
    Ok(if gz {
        Box::new(BufReader::with_capacity(
            1 << 20,
            MultiGzDecoder::new(reader),
        ))
    } else {
        Box::new(reader)
    })
}

type BatchResult = AppResult<Vec<Document>>;

/// Parse a data file and send documents in batches. Runs on a blocking thread.
fn read_data_file(
    path: &Path,
    format: Format,
    count: Arc<AtomicU64>,
    cancel: Arc<AtomicBool>,
    tx: tokio::sync::mpsc::Sender<BatchResult>,
) {
    let result = (|| -> AppResult<()> {
        let mut reader = open_maybe_gz(path, Some(count))?;
        let mut batch: Vec<Document> = Vec::new();
        let mut batch_bytes = 0usize;
        let n = std::cell::Cell::new(0u64);
        let name = path
            .file_name()
            .map(|f| f.to_string_lossy().to_string())
            .unwrap_or_default();
        let mut push = |doc: Document, size: usize| -> AppResult<()> {
            n.set(n.get() + 1);
            batch.push(doc);
            batch_bytes += size;
            if batch.len() >= BATCH_DOCS || batch_bytes >= BATCH_BYTES {
                if cancel.load(Ordering::SeqCst) {
                    return Err(AppError::msg("Cancelled"));
                }
                batch_bytes = 0;
                tx.blocking_send(Ok(std::mem::take(&mut batch)))
                    .map_err(|_| AppError::msg("Cancelled"))?;
            }
            Ok(())
        };
        match format {
            Format::Bson => loop {
                let mut len = [0u8; 4];
                match reader.read_exact(&mut len) {
                    Ok(()) => {}
                    Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => break,
                    Err(e) => return Err(e.into()),
                }
                let size = i32::from_le_bytes(len);
                if !(5..=48 * 1024 * 1024).contains(&size) {
                    return Err(AppError::msg(format!(
                        "{name} isn't a valid BSON file (bad document length after {} documents)",
                        n.get()
                    )));
                }
                let mut buf = vec![0u8; size as usize];
                buf[..4].copy_from_slice(&len);
                reader.read_exact(&mut buf[4..]).map_err(|e| {
                    AppError::msg(format!(
                        "{name}: file ends in the middle of a document ({e})"
                    ))
                })?;
                let doc = Document::from_reader(&mut buf.as_slice()).map_err(|e| {
                    AppError::msg(format!("{name}: document {} is invalid: {e}", n.get() + 1))
                })?;
                push(doc, size as usize)?;
            },
            Format::Json => {
                let mut on_value = |v: serde_json::Value| -> AppResult<()> {
                    let size = 64; // rough; JSON batches are capped by count
                    match Bson::try_from(v) {
                        Ok(Bson::Document(d)) => push(d, size),
                        Ok(_) => Err(AppError::msg(format!(
                            "{name}: item {} is not a document",
                            n.get() + 1
                        ))),
                        Err(e) => Err(AppError::msg(format!("{name}: item {}: {e}", n.get() + 1))),
                    }
                };
                // Skip leading whitespace (and a UTF-8 BOM) to see whether it's an array.
                let first = loop {
                    let buf = reader.fill_buf()?;
                    if buf.is_empty() {
                        break None;
                    }
                    let skip = buf
                        .iter()
                        .take_while(|b| b.is_ascii_whitespace() || [0xEF, 0xBB, 0xBF].contains(*b))
                        .count();
                    if skip < buf.len() {
                        let c = buf[skip];
                        reader.consume(skip);
                        break Some(c);
                    }
                    let l = buf.len();
                    reader.consume(l);
                };
                match first {
                    None => {}
                    Some(b'[') => {
                        let mut de = serde_json::Deserializer::from_reader(reader);
                        let mut failure: Option<AppError> = None;
                        let res = serde::Deserializer::deserialize_seq(
                            &mut de,
                            EachVisitor(&mut |v| match on_value(v) {
                                Ok(()) => Ok(()),
                                Err(e) => {
                                    let msg = e.to_string();
                                    failure = Some(e);
                                    Err(msg)
                                }
                            }),
                        );
                        if let Some(e) = failure {
                            return Err(e);
                        }
                        res.map_err(|e| AppError::msg(format!("{name}: {e}")))?;
                    }
                    Some(_) => {
                        let stream = serde_json::Deserializer::from_reader(reader)
                            .into_iter::<serde_json::Value>();
                        for v in stream {
                            let v = v.map_err(|e| AppError::msg(format!("{name}: {e}")))?;
                            on_value(v)?;
                        }
                    }
                }
            }
        }
        if !batch.is_empty() {
            tx.blocking_send(Ok(std::mem::take(&mut batch)))
                .map_err(|_| AppError::msg("Cancelled"))?;
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = tx.blocking_send(Err(e));
    }
}

/// Calls a function for each element of a JSON array without loading the whole array.
struct EachVisitor<'a>(&'a mut dyn FnMut(serde_json::Value) -> Result<(), String>);

impl<'de> serde::de::Visitor<'de> for EachVisitor<'_> {
    type Value = ();
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("a JSON array of documents")
    }
    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while let Some(v) = seq.next_element::<serde_json::Value>()? {
            (self.0)(v).map_err(serde::de::Error::custom)?;
        }
        Ok(())
    }
}

// ---------------------------------------------------------------- import: writing

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ImportMode {
    /// Add documents; ones whose `_id` already exists are skipped.
    Insert,
    /// Add documents; ones whose `_id` already exists are replaced.
    Upsert,
    /// Drop each target collection first.
    Drop,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportItem {
    pub data_file: Option<String>,
    pub metadata_file: Option<String>,
    pub format: Format,
    /// Target database and collection.
    pub db: String,
    pub collection: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportOptions {
    pub items: Vec<ImportItem>,
    pub mode: ImportMode,
    #[serde(default = "yes")]
    pub restore_indexes: bool,
}

/// Refuse targets that MongoBoard never writes into.
pub fn check_import(opts: &ImportOptions) -> AppResult<()> {
    if opts.items.is_empty() {
        return Err(AppError::msg("Choose at least one collection to import"));
    }
    for item in &opts.items {
        if item.db.trim().is_empty() || item.collection.trim().is_empty() {
            return Err(AppError::msg(
                "Every collection needs a database and a name",
            ));
        }
        if SKIPPED_DATABASES.contains(&item.db.as_str()) {
            return Err(AppError::msg(format!(
                "MongoBoard doesn't import into the \"{}\" database",
                item.db
            )));
        }
        if item.collection.starts_with("system.") || item.collection.contains('$') {
            return Err(AppError::msg(format!(
                "\"{}\" can't be used as a collection name",
                item.collection
            )));
        }
        if item.db.contains(['/', '\\', '.', ' ', '"', '$']) {
            return Err(AppError::msg(format!(
                "\"{}\" can't be used as a database name",
                item.db
            )));
        }
    }
    Ok(())
}

#[derive(Default)]
struct Tally {
    inserted: u64,
    replaced: u64,
    skipped: u64,
}

async fn collection_exists(db: &Database, name: &str) -> AppResult<bool> {
    Ok(!db
        .list_collection_names()
        .filter(doc! { "name": name })
        .await?
        .is_empty())
}

async fn insert_batch(
    coll: &Collection<Document>,
    docs: Vec<Document>,
    tally: &mut Tally,
) -> AppResult<()> {
    let n = docs.len() as u64;
    match coll.insert_many(docs).ordered(false).await {
        Ok(_) => tally.inserted += n,
        Err(e) => {
            if let mongodb::error::ErrorKind::InsertMany(failure) = e.kind.as_ref() {
                if failure.write_concern_error.is_none() {
                    let errors = failure.write_errors.as_deref().unwrap_or_default();
                    if let Some(other) = errors.iter().find(|w| w.code != 11000) {
                        return Err(AppError::msg(other.message.clone()));
                    }
                    let dups = errors.len() as u64;
                    tally.skipped += dups;
                    tally.inserted += n - dups;
                    return Ok(());
                }
            }
            return Err(e.into());
        }
    }
    Ok(())
}

async fn upsert_batch(
    db: &Database,
    coll: &Collection<Document>,
    docs: Vec<Document>,
    tally: &mut Tally,
) -> AppResult<()> {
    let (with_id, without_id): (Vec<_>, Vec<_>) =
        docs.into_iter().partition(|d| d.contains_key("_id"));
    if !without_id.is_empty() {
        insert_batch(coll, without_id, tally).await?;
    }
    // One `update` command per chunk (≈ 8 MB) of replacements.
    let mut chunk: Vec<Bson> = Vec::new();
    let mut size = 0usize;
    let mut chunks: Vec<Vec<Bson>> = Vec::new();
    for d in with_id {
        let s = bson::to_vec(&d).map(|v| v.len()).unwrap_or(0);
        if !chunk.is_empty() && size + s > 8 * 1024 * 1024 {
            chunks.push(std::mem::take(&mut chunk));
            size = 0;
        }
        size += s;
        let id = d.get("_id").cloned().unwrap_or(Bson::Null);
        chunk.push(Bson::Document(
            doc! { "q": { "_id": id }, "u": d, "upsert": true },
        ));
    }
    if !chunk.is_empty() {
        chunks.push(chunk);
    }
    for updates in chunks {
        let count = updates.len() as u64;
        let reply = db
            .run_command(doc! { "update": coll.name(), "updates": updates, "ordered": false })
            .await?;
        if let Ok(errors) = reply.get_array("writeErrors") {
            if let Some(first) = errors.first().and_then(|e| e.as_document()) {
                return Err(AppError::msg(
                    first.get_str("errmsg").unwrap_or("Write error").to_string(),
                ));
            }
        }
        let upserted = reply
            .get_array("upserted")
            .map(|a| a.len() as u64)
            .unwrap_or(0);
        tally.inserted += upserted;
        tally.replaced += count.saturating_sub(upserted);
    }
    Ok(())
}

/// Create a collection or view with the options from a metadata file.
async fn create_with_options(db: &Database, name: &str, options: &Document) -> AppResult<()> {
    let mut cmd = doc! { "create": name };
    for (k, v) in options {
        cmd.insert(k.clone(), v.clone());
    }
    db.run_command(cmd).await?;
    Ok(())
}

async fn restore_indexes(db: &Database, name: &str, meta: &Document) -> AppResult<u64> {
    let mut specs = Vec::new();
    for idx in meta.get_array("indexes").cloned().unwrap_or_default() {
        let Bson::Document(mut spec) = idx else {
            continue;
        };
        if spec.get_str("name") == Ok("_id_") {
            continue;
        }
        spec.remove("v");
        spec.remove("ns");
        specs.push(Bson::Document(spec));
    }
    if specs.is_empty() {
        return Ok(0);
    }
    let n = specs.len() as u64;
    db.run_command(doc! { "createIndexes": name, "indexes": specs })
        .await?;
    Ok(n)
}

pub async fn run_import(client: Client, opts: ImportOptions, job: Arc<Job>) {
    match import_inner(&client, &opts, &job).await {
        Ok(summary) => job.finish(JobState::Done, summary),
        Err(e) => {
            let e = match e {
                AppError::Io(io) => AppError::msg(format!("Could not read the backup: {io}")),
                other => other,
            };
            let done = job.snapshot().done_docs;
            let kept = if done > 0 {
                format!(
                    " The {} imported before that stay in the database.",
                    plural(done, "document")
                )
            } else {
                String::new()
            };
            if job.cancelled() {
                job.finish(JobState::Cancelled, format!("Import cancelled.{kept}"));
            } else {
                job.finish(JobState::Failed, format!("{e}{kept}"));
            }
        }
    }
}

async fn import_inner(client: &Client, opts: &ImportOptions, job: &Job) -> AppResult<String> {
    check_import(opts)?;
    let total: u64 = opts
        .items
        .iter()
        .filter_map(|i| i.data_file.as_ref())
        .map(|f| fs::metadata(f).map(|m| m.len()).unwrap_or(0))
        .sum();
    job.update(|i| i.total_bytes = total);
    let mut tally = Tally::default();
    let mut bytes_before = 0u64;
    let mut collections = 0u64;
    let mut indexes = 0u64;
    let mut views = 0u64;
    for item in &opts.items {
        if job.cancelled() {
            return Err(AppError::msg("Cancelled"));
        }
        let label = format!("{}.{}", item.db, item.collection);
        job.update(|i| i.current = label.clone());
        let db = client.database(&item.db);
        let meta = match &item.metadata_file {
            Some(m) => match read_metadata(Path::new(m)) {
                Ok(d) => Some(d),
                Err(e) => {
                    job.warn(format!("{label}: metadata ignored ({e})"));
                    None
                }
            },
            None => None,
        };
        let options = meta
            .as_ref()
            .and_then(|m| m.get_document("options").ok().cloned())
            .unwrap_or_default();
        let is_view = meta.as_ref().and_then(|m| m.get_str("type").ok()) == Some("view");

        let mut exists = collection_exists(&db, &item.collection).await?;
        if exists && opts.mode == ImportMode::Drop {
            db.collection::<Document>(&item.collection).drop().await?;
            exists = false;
        }
        if is_view {
            if exists {
                job.warn(format!("{label}: a view or collection with this name already exists, so the view wasn't created"));
            } else {
                create_with_options(&db, &item.collection, &options).await?;
                views += 1;
            }
            continue;
        }
        if !exists && !options.is_empty() {
            if let Err(e) = create_with_options(&db, &item.collection, &options).await {
                job.warn(format!("{label}: created without its saved options ({e})"));
            }
        }

        if let Some(file) = &item.data_file {
            let coll = db.collection::<Document>(&item.collection);
            let counter = Arc::new(AtomicU64::new(0));
            let (tx, mut rx) = tokio::sync::mpsc::channel::<BatchResult>(4);
            let reader = {
                let path = PathBuf::from(file);
                let format = item.format;
                let counter = counter.clone();
                let cancel = job.cancel.clone();
                tokio::task::spawn_blocking(move || {
                    read_data_file(&path, format, counter, cancel, tx)
                })
            };
            let result: AppResult<()> = async {
                while let Some(batch) = rx.recv().await {
                    let docs = batch?;
                    if job.cancelled() {
                        return Err(AppError::msg("Cancelled"));
                    }
                    match opts.mode {
                        ImportMode::Upsert => upsert_batch(&db, &coll, docs, &mut tally).await?,
                        _ => insert_batch(&coll, docs, &mut tally).await?,
                    }
                    let done = tally.inserted + tally.replaced + tally.skipped;
                    let read = counter.load(Ordering::Relaxed);
                    job.update(|i| {
                        i.done_docs = done;
                        i.done_bytes = bytes_before + read;
                    });
                }
                Ok(())
            }
            .await;
            drop(rx); // stops the reader if we bailed out early
            let _ = reader.await;
            result.map_err(|e| AppError::msg(format!("{label}: {e}")))?;
            bytes_before += fs::metadata(file).map(|m| m.len()).unwrap_or(0);
            job.update(|i| i.done_bytes = bytes_before);
        }
        collections += 1;

        if opts.restore_indexes {
            if let Some(m) = &meta {
                match restore_indexes(&db, &item.collection, m).await {
                    Ok(n) => indexes += n,
                    Err(e) => job.warn(format!("{label}: indexes not restored ({e})")),
                }
            }
        }
    }
    let mut summary = format!(
        "Imported {} into {}",
        plural(tally.inserted + tally.replaced, "document"),
        plural(collections, "collection")
    );
    if views > 0 {
        summary.push_str(&format!(" and {}", plural(views, "view")));
    }
    let mut extra = Vec::new();
    if tally.replaced > 0 {
        extra.push(format!("{} replaced", group_digits(tally.replaced)));
    }
    if tally.skipped > 0 {
        extra.push(format!(
            "{} skipped because their _id already existed",
            group_digits(tally.skipped)
        ));
    }
    if indexes > 0 {
        extra.push(format!("{} rebuilt", plural(indexes, "index")).replace("indexs", "indexes"));
    }
    if !extra.is_empty() {
        summary.push_str(&format!(" ({})", extra.join(", ")));
    }
    summary.push('.');
    Ok(summary)
}

// ---------------------------------------------------------------- import preview

#[derive(Debug, Clone, Deserialize)]
pub struct TargetRef {
    pub db: String,
    pub collection: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetState {
    pub db: String,
    pub collection: String,
    pub exists: bool,
    /// Estimated document count when it exists.
    pub documents: u64,
}

/// For the wizard's review step: which targets already exist and how big they are.
pub async fn preview_targets(
    client: &Client,
    targets: Vec<TargetRef>,
) -> AppResult<Vec<TargetState>> {
    let mut names: HashMap<String, Vec<String>> = HashMap::new();
    let mut out = Vec::new();
    for t in targets {
        if !names.contains_key(&t.db) {
            let list = client
                .database(&t.db)
                .list_collection_names()
                .await
                .unwrap_or_default();
            names.insert(t.db.clone(), list);
        }
        let exists = names[&t.db].contains(&t.collection);
        let documents = if exists {
            client
                .database(&t.db)
                .collection::<Document>(&t.collection)
                .estimated_document_count()
                .await
                .unwrap_or(0)
        } else {
            0
        };
        out.push(TargetState {
            db: t.db,
            collection: t.collection,
            exists,
            documents,
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("mongoboard-test-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn names_escape_and_round_trip() {
        for name in ["orders", "a/b", "we:ird*name?", ".hidden", "100%", "x.y.z"] {
            let e = escape_name(name);
            assert!(
                !e.contains('/') && !e.contains(':') && !e.starts_with('.'),
                "{e}"
            );
            assert_eq!(unescape_name(&e), name);
        }
        assert_eq!(escape_name("orders"), "orders");
        assert_eq!(escape_name("x.y"), "x.y");
    }

    #[test]
    fn classifies_backup_files() {
        assert_eq!(classify("orders.bson").unwrap().1, Format::Bson);
        let (c, f, gz, meta) = classify("orders.json.gz").unwrap();
        assert_eq!(
            (c.as_str(), f, gz, meta),
            ("orders", Format::Json, true, false)
        );
        assert!(classify("orders.metadata.json").unwrap().3);
        assert!(classify("orders.metadata.json.gz").unwrap().3);
        assert_eq!(classify("events.ndjson").unwrap().0, "events");
        assert!(classify("notes.txt").is_none());
        assert!(classify("prelude.json").is_some()); // filtered later only if it has no data
    }

    fn read_all(path: &Path, format: Format) -> AppResult<Vec<Document>> {
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let p = path.to_path_buf();
        let t = std::thread::spawn(move || {
            read_data_file(&p, format, Arc::default(), Arc::default(), tx)
        });
        let mut docs = Vec::new();
        while let Some(b) = rx.blocking_recv() {
            docs.extend(b?);
        }
        t.join().unwrap();
        Ok(docs)
    }

    #[test]
    fn reads_json_lines_arrays_and_gzip() {
        let dir = tmp();
        let lines = dir.join("a.json");
        fs::write(
            &lines,
            "{\"_id\":{\"$oid\":\"6735a1f0c2e4b81a9d0f3e21\"},\"n\":{\"$numberLong\":\"5\"}}\n{\"_id\":2,\"when\":{\"$date\":\"2026-11-19T14:30:00Z\"}}\n",
        )
        .unwrap();
        let docs = read_all(&lines, Format::Json).unwrap();
        assert_eq!(docs.len(), 2);
        assert!(matches!(docs[0].get("_id"), Some(Bson::ObjectId(_))));
        assert_eq!(docs[0].get("n"), Some(&Bson::Int64(5)));
        assert!(matches!(docs[1].get("when"), Some(Bson::DateTime(_))));

        let array = dir.join("b.json");
        fs::write(&array, "\u{feff}  [ {\"a\": 1}, {\"a\": 2},\n {\"a\": 3} ]").unwrap();
        assert_eq!(read_all(&array, Format::Json).unwrap().len(), 3);

        let gz = dir.join("c.json.gz");
        let mut out = Out::create(&gz, true).unwrap();
        for i in 0..2500 {
            writeln!(out, "{{\"i\": {i}}}").unwrap();
        }
        out.finish().unwrap();
        let docs = read_all(&gz, Format::Json).unwrap();
        assert_eq!(docs.len(), 2500);
        assert_eq!(docs[2499].get_i32("i").unwrap(), 2499);

        let bad = dir.join("d.json");
        fs::write(&bad, "[1, 2]").unwrap();
        assert!(read_all(&bad, Format::Json)
            .unwrap_err()
            .to_string()
            .contains("not a document"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_bson_and_rejects_garbage() {
        let dir = tmp();
        let path = dir.join("x.bson");
        let mut bytes = Vec::new();
        for i in 0..3 {
            doc! { "_id": i, "s": "x" }.to_writer(&mut bytes).unwrap();
        }
        fs::write(&path, &bytes).unwrap();
        assert_eq!(read_all(&path, Format::Bson).unwrap().len(), 3);
        fs::write(&path, &bytes[..bytes.len() - 3]).unwrap();
        assert!(read_all(&path, Format::Bson).is_err());
        fs::write(&path, b"hello world").unwrap();
        assert!(read_all(&path, Format::Bson).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn scans_dump_folders() {
        let dir = tmp();
        let dump = dir.join("backup");
        fs::create_dir_all(dump.join("shop")).unwrap();
        fs::create_dir_all(dump.join("admin")).unwrap();
        fs::create_dir_all(dump.join("config")).unwrap();
        fs::write(dump.join("shop/orders.bson"), b"").unwrap();
        fs::write(
            dump.join("shop/orders.metadata.json"),
            r#"{"options":{},"indexes":[],"collectionName":"orders","type":"collection"}"#,
        )
        .unwrap();
        fs::write(
            dump.join("shop/late.metadata.json"),
            r#"{"options":{"viewOn":"orders","pipeline":[]},"indexes":[],"collectionName":"late","type":"view"}"#,
        )
        .unwrap();
        fs::write(dump.join("shop/a%2Fb.json.gz"), b"").unwrap();
        fs::write(dump.join("admin/system.users.bson"), b"").unwrap();
        fs::write(dump.join("config/x.bson"), b"").unwrap();
        fs::write(dump.join("readme.txt"), b"").unwrap();
        fs::write(dump.join("shop/prelude.json"), b"{}").unwrap();

        let r = scan(dump.to_str().unwrap()).unwrap();
        let names: Vec<_> = r
            .items
            .iter()
            .map(|i| {
                format!(
                    "{}.{}:{}",
                    i.db.as_deref().unwrap_or("-"),
                    i.collection,
                    i.kind
                )
            })
            .collect();
        assert_eq!(
            names,
            [
                "shop.a/b:collection",
                "shop.late:view",
                "shop.orders:collection"
            ]
        );
        assert!(r.items[2].metadata_file.is_some());
        assert!(r.notes.iter().any(|n| n.contains("system.users")));
        assert!(r.notes.iter().any(|n| n.contains("config")));

        // Choosing the database folder itself works too.
        let r = scan(dump.join("shop").to_str().unwrap()).unwrap();
        assert_eq!(r.items.len(), 3);
        assert_eq!(r.items[0].db.as_deref(), Some("shop"));

        // A single file picks up its metadata.
        let r = scan(dump.join("shop/orders.bson").to_str().unwrap()).unwrap();
        assert_eq!(r.items.len(), 1);
        assert!(r.items[0].metadata_file.is_some());

        assert!(scan(dump.join("readme.txt").to_str().unwrap()).is_err());
        assert!(scan(dump.join("admin").to_str().unwrap()).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refuses_bad_import_targets() {
        let item = |db: &str, c: &str| ImportItem {
            data_file: None,
            metadata_file: None,
            format: Format::Json,
            db: db.into(),
            collection: c.into(),
        };
        let opts = |i| ImportOptions {
            items: vec![i],
            mode: ImportMode::Insert,
            restore_indexes: true,
        };
        assert!(check_import(&opts(item("shop", "orders"))).is_ok());
        assert!(check_import(&opts(item("local", "orders"))).is_err());
        assert!(check_import(&opts(item("shop", "system.users"))).is_err());
        assert!(check_import(&opts(item("a.b", "orders"))).is_err());
        assert!(check_import(&opts(item("shop", ""))).is_err());
    }

    #[test]
    fn destination_must_be_new() {
        let dir = tmp();
        let mut o = ExportOptions {
            items: vec![],
            format: Format::Bson,
            gzip: false,
            json_mode: JsonMode::Canonical,
            json_array: false,
            include_indexes: true,
            filter: String::new(),
            single_file: false,
            dest: dir.join("new").to_string_lossy().into(),
        };
        assert!(check_destination(&o).is_ok());
        fs::create_dir_all(dir.join("new")).unwrap();
        assert!(check_destination(&o).is_ok()); // empty folder is fine
        fs::write(dir.join("new/x"), b"").unwrap();
        assert!(check_destination(&o).is_err());
        o.dest = "relative/path".into();
        assert!(check_destination(&o).is_err());
        o.dest = dir.join("missing/new").to_string_lossy().into();
        assert!(check_destination(&o).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn digits_are_grouped() {
        assert_eq!(group_digits(0), "0");
        assert_eq!(group_digits(1234), "1,234");
        assert_eq!(group_digits(1234567), "1,234,567");
        assert_eq!(plural(1, "document"), "1 document");
        assert_eq!(plural(2000, "document"), "2,000 documents");
    }
}

/// Export → import round trips against a real server. Run with:
/// `MONGODB_URI=mongodb://localhost:27017 cargo test -- --include-ignored`
#[cfg(test)]
mod integration {
    use super::*;
    use crate::profiles::{AuthKind, EnvTag, Profile};

    async fn client() -> Client {
        let uri = std::env::var("MONGODB_URI").expect("set MONGODB_URI");
        let p = Profile {
            id: Uuid::new_v4(),
            name: "it".into(),
            uri,
            auth: AuthKind::None,
            username: None,
            auth_source: None,
            auth_mechanism: None,
            aws_profile: None,
            tag: EnvTag::Local,
            read_only: false,
            confirm_prod_writes: true,
            default_database: None,
            last_used: None,
            password_saved: None,
        };
        crate::mongo::build_client(&p, None).await.unwrap()
    }

    fn job(kind: JobKind) -> Arc<Job> {
        Job::new(kind, Uuid::nil(), "test".into(), Box::new(|_| {}))
    }

    async fn seed(client: &Client, db: &str) {
        let d = client.database(db);
        let orders = d.collection::<Document>("orders");
        let docs: Vec<Document> = (0..3000)
            .map(|i| {
                doc! {
                    "_id": i,
                    "orderNo": format!("A-{i}"),
                    "big": i as i64 * 10_000_000_000,
                    "price": 1.5,
                    "when": bson::DateTime::from_millis(1_700_000_000_000 + i as i64),
                    "dec": bson::Decimal128::from_bytes([1; 16]),
                    "tags": ["a", "b"],
                    "nested": { "zip": "M5V", "n": i },
                }
            })
            .collect();
        orders.insert_many(docs).await.unwrap();
        d.run_command(doc! { "createIndexes": "orders", "indexes": [ { "key": { "orderNo": 1 }, "name": "orderNo_1", "unique": true } ] })
            .await
            .unwrap();
        d.collection::<Document>("drivers")
            .insert_many(vec![doc! { "name": "Ana" }, doc! { "name": "Ben" }])
            .await
            .unwrap();
        d.run_command(doc! { "create": "late", "viewOn": "orders", "pipeline": [ { "$match": { "price": { "$gt": 1 } } } ] })
            .await
            .unwrap();
    }

    fn options(db: &str, dest: &Path, format: Format, gzip: bool) -> ExportOptions {
        ExportOptions {
            items: vec![ExportSelection {
                db: db.into(),
                collections: None,
            }],
            format,
            gzip,
            json_mode: JsonMode::Canonical,
            json_array: false,
            include_indexes: true,
            filter: String::new(),
            single_file: false,
            dest: dest.to_string_lossy().into(),
        }
    }

    fn items_into(scan: &ScanResult, db: &str) -> Vec<ImportItem> {
        scan.items
            .iter()
            .map(|i| ImportItem {
                data_file: i.data_file.clone(),
                metadata_file: i.metadata_file.clone(),
                format: i.format,
                db: db.into(),
                collection: i.collection.clone(),
            })
            .collect()
    }

    #[tokio::test]
    #[ignore = "needs MONGODB_URI"]
    async fn export_import_round_trips() {
        let client = client().await;
        let src = format!("mb_src_{}", Uuid::new_v4().simple());
        seed(&client, &src).await;
        let original: Vec<Document> = client
            .database(&src)
            .collection::<Document>("orders")
            .find(doc! {})
            .sort(doc! { "_id": 1 })
            .await
            .unwrap()
            .try_collect()
            .await
            .unwrap();
        let tmp = std::env::temp_dir().join(format!("mb-it-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&tmp).unwrap();

        for (format, gzip, mode) in [
            (Format::Bson, false, JsonMode::Canonical),
            (Format::Bson, true, JsonMode::Canonical),
            (Format::Json, false, JsonMode::Canonical),
            (Format::Json, true, JsonMode::Relaxed),
        ] {
            let dest = tmp.join(format!("{format:?}-{gzip}-{mode:?}"));
            let mut o = options(&src, &dest, format, gzip);
            o.json_mode = mode;
            let j = job(JobKind::Export);
            run_export(client.clone(), o, j.clone()).await;
            let info = j.snapshot();
            assert_eq!(info.state, JobState::Done, "{:?}", info.message);
            assert_eq!(info.done_docs, 3002);
            assert_eq!(info.total_docs, 3002);

            let scanned = scan(dest.to_str().unwrap()).unwrap();
            assert_eq!(scanned.items.len(), 3, "{:?}", scanned.items);
            let target = format!("mb_dst_{}", Uuid::new_v4().simple());
            let j = job(JobKind::Import);
            run_import(
                client.clone(),
                ImportOptions {
                    items: items_into(&scanned, &target),
                    mode: ImportMode::Insert,
                    restore_indexes: true,
                },
                j.clone(),
            )
            .await;
            let info = j.snapshot();
            assert_eq!(info.state, JobState::Done, "{:?}", info.message);
            assert_eq!(info.done_docs, 3002);
            assert!(info.warnings.is_empty(), "{:?}", info.warnings);

            let d = client.database(&target);
            let copy: Vec<Document> = d
                .collection::<Document>("orders")
                .find(doc! {})
                .sort(doc! { "_id": 1 })
                .await
                .unwrap()
                .try_collect()
                .await
                .unwrap();
            if mode == JsonMode::Canonical {
                assert_eq!(copy, original, "{format:?} gzip={gzip}");
            } else {
                // Relaxed JSON turns small Int64 into Int32 and keeps the rest.
                assert_eq!(copy.len(), original.len());
                assert_eq!(copy[5].get_str("orderNo").unwrap(), "A-5");
            }
            let idx = d
                .run_command(doc! { "listIndexes": "orders" })
                .await
                .unwrap();
            let names: Vec<String> = idx
                .get_document("cursor")
                .unwrap()
                .get_array("firstBatch")
                .unwrap()
                .iter()
                .map(|i| {
                    i.as_document()
                        .unwrap()
                        .get_str("name")
                        .unwrap()
                        .to_string()
                })
                .collect();
            assert!(names.contains(&"orderNo_1".to_string()), "{names:?}");
            let views = d
                .list_collection_names()
                .filter(doc! { "type": "view" })
                .await
                .unwrap();
            assert_eq!(views, vec!["late".to_string()]);
            assert_eq!(
                d.collection::<Document>("late")
                    .count_documents(doc! {})
                    .await
                    .unwrap(),
                3000
            );

            // Importing again: insert skips every duplicate, upsert replaces, drop starts over.
            for (mode, inserted_or_replaced) in [
                (ImportMode::Insert, 0), // every _id is already there
                (ImportMode::Upsert, 3002),
                (ImportMode::Drop, 3002),
            ] {
                let j = job(JobKind::Import);
                run_import(
                    client.clone(),
                    ImportOptions {
                        items: items_into(&scanned, &target),
                        mode,
                        restore_indexes: false,
                    },
                    j.clone(),
                )
                .await;
                let info = j.snapshot();
                assert_eq!(info.state, JobState::Done, "{mode:?}: {:?}", info.message);
                let msg = info.message.unwrap();
                assert!(
                    msg.starts_with(&format!(
                        "Imported {}",
                        plural(inserted_or_replaced, "document")
                    )),
                    "{mode:?}: {msg}"
                );
            }
            assert_eq!(
                d.collection::<Document>("orders")
                    .count_documents(doc! {})
                    .await
                    .unwrap(),
                3000
            );
            d.drop().await.unwrap();
        }

        // One collection, filtered, into a single JSON array file.
        let file = tmp.join("orders.json");
        let o = ExportOptions {
            items: vec![ExportSelection {
                db: src.clone(),
                collections: Some(vec!["orders".into()]),
            }],
            format: Format::Json,
            gzip: false,
            json_mode: JsonMode::Relaxed,
            json_array: true,
            include_indexes: false,
            filter: "{ _id: { $lt: 10 } }".into(),
            single_file: true,
            dest: file.to_string_lossy().into(),
        };
        let j = job(JobKind::Export);
        run_export(client.clone(), o, j.clone()).await;
        assert_eq!(
            j.snapshot().state,
            JobState::Done,
            "{:?}",
            j.snapshot().message
        );
        let text = fs::read_to_string(&file).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(parsed.as_array().unwrap().len(), 10);
        assert_eq!(parsed[3]["orderNo"], "A-3");

        // Cancelling removes the partial folder.
        let dest = tmp.join("cancelled");
        let j = job(JobKind::Export);
        j.cancel();
        run_export(
            client.clone(),
            options(&src, &dest, Format::Bson, false),
            j.clone(),
        )
        .await;
        assert_eq!(j.snapshot().state, JobState::Cancelled);
        assert!(!dest.exists());

        // Existing, non-empty destination is refused and left alone.
        let busy = tmp.join("busy");
        fs::create_dir_all(&busy).unwrap();
        fs::write(busy.join("keep.txt"), b"x").unwrap();
        let j = job(JobKind::Export);
        run_export(
            client.clone(),
            options(&src, &busy, Format::Bson, false),
            j.clone(),
        )
        .await;
        assert_eq!(j.snapshot().state, JobState::Failed);
        assert!(busy.join("keep.txt").exists());

        client.database(&src).drop().await.unwrap();
        fs::remove_dir_all(&tmp).unwrap();
    }
}

/// Compatibility with the MongoDB Database Tools. Driven by a script that runs
/// mongodump / mongorestore around it (MB_INTEROP_STEP=export, then import).
#[cfg(test)]
mod interop {
    use super::*;

    #[tokio::test]
    #[ignore = "needs MONGODB_URI and MB_INTEROP_STEP"]
    async fn database_tools_interop() {
        // CI runs every ignored test; this one only runs inside the interop script.
        let Ok(dir) = std::env::var("MB_INTEROP_DIR") else {
            eprintln!("skipped: MB_INTEROP_DIR is not set");
            return;
        };
        let dir = PathBuf::from(dir);
        let client = integration_client().await;
        match std::env::var("MB_INTEROP_STEP").as_deref() {
            // Export a database for mongorestore to read.
            Ok("export") => {
                for gzip in [false, true] {
                    let dest = dir.join(if gzip { "ours-gz" } else { "ours" });
                    let j = Job::new(JobKind::Export, Uuid::nil(), "t".into(), Box::new(|_| {}));
                    let o = ExportOptions {
                        items: vec![ExportSelection {
                            db: "interop_src".into(),
                            collections: None,
                        }],
                        format: Format::Bson,
                        gzip,
                        json_mode: JsonMode::Canonical,
                        json_array: false,
                        include_indexes: true,
                        filter: String::new(),
                        single_file: false,
                        dest: dest.to_string_lossy().into(),
                    };
                    run_export(client.clone(), o, j.clone()).await;
                    assert_eq!(
                        j.snapshot().state,
                        JobState::Done,
                        "{:?}",
                        j.snapshot().message
                    );
                }
            }
            // Import what mongodump / mongoexport wrote.
            Ok("import") => {
                for (sub, target) in [
                    ("theirs", "interop_dump"),
                    ("theirs-gz", "interop_dump_gz"),
                    ("theirs.json", "interop_json"),
                ] {
                    let scanned = scan(dir.join(sub).to_str().unwrap()).unwrap();
                    let items = scanned
                        .items
                        .iter()
                        .map(|i| ImportItem {
                            data_file: i.data_file.clone(),
                            metadata_file: i.metadata_file.clone(),
                            format: i.format,
                            db: target.into(),
                            collection: i.collection.clone(),
                        })
                        .collect();
                    let j = Job::new(JobKind::Import, Uuid::nil(), "t".into(), Box::new(|_| {}));
                    run_import(
                        client.clone(),
                        ImportOptions {
                            items,
                            mode: ImportMode::Drop,
                            restore_indexes: true,
                        },
                        j.clone(),
                    )
                    .await;
                    let info = j.snapshot();
                    assert_eq!(info.state, JobState::Done, "{sub}: {:?}", info.message);
                    assert!(info.warnings.is_empty(), "{sub}: {:?}", info.warnings);
                    println!("{sub}: {}", info.message.unwrap());
                }
            }
            other => panic!("unknown MB_INTEROP_STEP {other:?}"),
        }
    }

    async fn integration_client() -> Client {
        let uri = std::env::var("MONGODB_URI").expect("set MONGODB_URI");
        let mut p: crate::profiles::Profile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(), "name": "it", "uri": uri
        }))
        .unwrap();
        p.read_only = false;
        crate::mongo::build_client(&p, None).await.unwrap()
    }
}
