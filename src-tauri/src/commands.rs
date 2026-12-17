//! Tauri commands: the API the React frontend calls with `invoke(...)`.

use crate::connect::{self, Connecting};
use crate::error::{AppError, AppResult};
use crate::mongo::{
    self, CollectionInfo, DatabaseInfo, FindRequest, FindResult, ServerInfo, Sessions,
};
use crate::profiles::{split_credentials, AuthKind, Profile, ProfileStore};
use crate::secrets;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use uuid::Uuid;

pub const PROFILES_CHANGED: &str = "profiles-changed";
pub const CONNECTIONS_CHANGED: &str = "connections-changed";

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------- profiles

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileView {
    #[serde(flatten)]
    pub profile: Profile,
    pub has_password: bool,
}

/// No Keychain access here: listing connections must never trigger a macOS password prompt.
fn view(p: Profile) -> ProfileView {
    let has_password = p.auth == AuthKind::Password && p.password_saved.unwrap_or(true);
    ProfileView {
        profile: p,
        has_password,
    }
}

#[tauri::command]
pub fn list_profiles(store: State<'_, ProfileStore>) -> Vec<ProfileView> {
    let mut list = store.list();
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    list.into_iter().map(view).collect()
}

#[tauri::command]
pub fn get_profile(store: State<'_, ProfileStore>, id: Uuid) -> AppResult<ProfileView> {
    store.get(id).map(view).ok_or(AppError::UnknownProfile)
}

/// What the connection editor submits.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInput {
    #[serde(flatten)]
    pub profile: Profile,
    /// `None` keeps the stored password; `Some("")` clears it.
    pub password: Option<String>,
}

/// Normalise editor input: move credentials embedded in the URI into the profile/keychain fields.
fn normalise(mut input: ProfileInput) -> (Profile, Option<String>) {
    let split = split_credentials(&input.profile.uri);
    input.profile.uri = split.uri;
    if split.username.is_some() || split.password.is_some() {
        if input.profile.auth == AuthKind::None {
            input.profile.auth = AuthKind::Password;
        }
        if input.profile.username.as_deref().unwrap_or("").is_empty() {
            input.profile.username = split.username;
        }
        if input.password.as_deref().unwrap_or("").is_empty() && split.password.is_some() {
            input.password = split.password;
        }
    }
    input.profile.name = input.profile.name.trim().to_string();
    if input.profile.name.is_empty() {
        input.profile.name = "Untitled connection".into();
    }
    (input.profile, input.password)
}

#[tauri::command]
pub fn save_profile(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    input: ProfileInput,
) -> AppResult<ProfileView> {
    let (mut profile, password) = normalise(input);
    if profile.uri.trim().is_empty() {
        return Err(AppError::msg("Connection string is required"));
    }
    let previously_saved = store.get(profile.id).and_then(|p| p.password_saved);
    match (&profile.auth, password) {
        (AuthKind::Password, Some(p)) if p.is_empty() => {
            secrets::delete_password(profile.id)?;
            profile.password_saved = Some(false);
        }
        (AuthKind::Password, Some(p)) => {
            secrets::set_password(profile.id, &p)?;
            profile.password_saved = Some(true);
        }
        (AuthKind::Password, None) => profile.password_saved = previously_saved,
        // No password needed any more: remove a stale one (only if there may be one).
        _ => {
            if previously_saved != Some(false) {
                let _ = secrets::delete_password(profile.id);
            }
            profile.password_saved = Some(false);
        }
    }
    store.upsert(profile.clone())?;
    let _ = app.emit(PROFILES_CHANGED, ());
    Ok(view(profile))
}

#[tauri::command]
pub fn duplicate_profile(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    id: Uuid,
) -> AppResult<ProfileView> {
    let mut copy = store.get(id).ok_or(AppError::UnknownProfile)?;
    copy.id = Uuid::new_v4();
    copy.name = format!("{} copy", copy.name);
    copy.last_used = None;
    let source_saved = copy.password_saved;
    copy.password_saved = Some(false);
    // Only touch the Keychain when the source connection may have a password.
    if copy.auth == AuthKind::Password && source_saved != Some(false) {
        if let Some(pw) = secrets::get_password(id)? {
            secrets::set_password(copy.id, &pw)?;
            copy.password_saved = Some(true);
        }
    }
    store.upsert(copy.clone())?;
    let _ = app.emit(PROFILES_CHANGED, ());
    Ok(view(copy))
}

#[tauri::command]
pub async fn delete_profile(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
) -> AppResult<()> {
    sessions.remove(id).await;
    secrets::delete_password(id)?;
    store.remove(id)?;
    let _ = app.emit(CONNECTIONS_CHANGED, ());
    let _ = app.emit(PROFILES_CHANGED, ());
    Ok(())
}

/// "Test" button: connect with the unsaved form values.
#[tauri::command]
pub async fn test_connection(input: ProfileInput) -> AppResult<ServerInfo> {
    let id = input.profile.id;
    let (profile, password) = normalise(input);
    let password = match password {
        Some(p) if !p.is_empty() => Some(p),
        _ => secrets::get_password(id).ok().flatten(),
    };
    let client = mongo::build_client(&profile, password).await?;
    let info = mongo::server_info(&client).await;
    client.shutdown().await;
    info
}

// ---------------------------------------------------------------- windows

fn focus_or_build(
    app: &AppHandle,
    label: &str,
    url: String,
    title: &str,
    size: (f64, f64),
    min: (f64, f64),
) -> AppResult<()> {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.set_focus();
        return Ok(());
    }
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(size.0, size.1)
        .min_inner_size(min.0, min.1)
        .center();
    // Dialog-style windows stay above the main window.
    if let Some(main) = app.get_webview_window("main") {
        builder = builder
            .parent(&main)
            .map_err(|e| AppError::msg(e.to_string()))?;
    }
    builder.build().map_err(|e| AppError::msg(e.to_string()))?;
    Ok(())
}

fn focus_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        let _ = main.set_focus();
    }
}

#[tauri::command]
pub async fn open_connection_manager(app: AppHandle) -> AppResult<()> {
    focus_or_build(
        &app,
        "manager",
        "index.html?view=manager".into(),
        "Connection Manager",
        (1000.0, 640.0),
        (760.0, 420.0),
    )
}

/// Open the editor for an existing profile, or for a new one when `id` is None.
#[tauri::command]
pub async fn open_connection_editor(app: AppHandle, id: Option<Uuid>) -> AppResult<()> {
    let (label, url, title) = match id {
        Some(id) => (
            format!("editor-{}", id.simple()),
            format!("index.html?view=editor&id={id}"),
            "Edit connection",
        ),
        None => {
            let new_id = Uuid::new_v4();
            (
                format!("editor-{}", new_id.simple()),
                format!("index.html?view=editor&new={new_id}"),
                "New connection",
            )
        }
    };
    focus_or_build(&app, &label, url, title, (760.0, 720.0), (620.0, 560.0))
}

/// Connect a saved profile, retrying network errors (see `connect.rs`).
async fn connect_profile(
    app: &AppHandle,
    store: &ProfileStore,
    sessions: &Sessions,
    connecting: &Connecting,
    profile: &Profile,
) -> AppResult<ServerInfo> {
    // Read the Keychain once, not on every try: each read can show a macOS prompt.
    let password = if profile.auth == AuthKind::Password {
        secrets::get_password(profile.id)?
    } else {
        None
    };
    let (client, info) = connect::with_retry(
        connecting,
        profile.id,
        connect::RETRY_DELAY,
        |progress| {
            let _ = app.emit(connect::CONNECT_PROGRESS, progress);
        },
        || {
            let password = password.clone();
            async move {
                let client = mongo::build_client(profile, password).await?;
                match mongo::server_info(&client).await {
                    Ok(info) => Ok((client, info)),
                    Err(e) => {
                        client.shutdown().await;
                        Err(e)
                    }
                }
            }
        },
    )
    .await?;
    sessions.insert(profile.id, client, info.clone()).await;
    store.touch(profile.id, now_millis());
    Ok(info)
}

/// Connect a saved profile and add it to the main window's sidebar.
#[tauri::command]
pub async fn open_connection(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    connecting: State<'_, Connecting>,
    id: Uuid,
) -> AppResult<ServerInfo> {
    let profile = store.get(id).ok_or(AppError::UnknownProfile)?;
    let info = match sessions.list().await.into_iter().find(|(i, _)| *i == id) {
        Some((_, info)) => info,
        None => connect_profile(&app, &store, &sessions, &connecting, &profile).await?,
    };
    let _ = app.emit(CONNECTIONS_CHANGED, ());
    let _ = app.emit(PROFILES_CHANGED, ());
    focus_main(&app);
    Ok(info)
}

/// The X button while connecting: stop retrying `id`.
#[tauri::command]
pub fn cancel_connect(connecting: State<'_, Connecting>, id: Uuid) {
    connecting.cancel(id);
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenConnection {
    pub profile: ProfileView,
    pub server: ServerInfo,
}

#[tauri::command]
pub async fn list_open_connections(
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
) -> AppResult<Vec<OpenConnection>> {
    Ok(sessions
        .list()
        .await
        .into_iter()
        .filter_map(|(id, server)| {
            store.get(id).map(|p| OpenConnection {
                profile: view(p),
                server,
            })
        })
        .collect())
}

#[tauri::command]
pub async fn close_connection(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    id: Uuid,
) -> AppResult<()> {
    sessions.remove(id).await;
    let _ = app.emit(CONNECTIONS_CHANGED, ());
    Ok(())
}

// ---------------------------------------------------------------- browsing

/// Reconnect an open connection, e.g. after a network drop.
#[tauri::command]
pub async fn reconnect(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    connecting: State<'_, Connecting>,
    id: Uuid,
) -> AppResult<ServerInfo> {
    let profile = store.get(id).ok_or(AppError::UnknownProfile)?;
    let info = connect_profile(&app, &store, &sessions, &connecting, &profile).await?;
    let _ = app.emit(CONNECTIONS_CHANGED, ());
    Ok(info)
}

#[tauri::command]
pub async fn list_databases(
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
) -> AppResult<Vec<DatabaseInfo>> {
    let profile = store.get(id).ok_or(AppError::UnknownProfile)?;
    let client = sessions.get(id).await?;
    mongo::list_databases(&client, profile.default_database.as_deref()).await
}

#[tauri::command]
pub async fn list_collections(
    sessions: State<'_, Sessions>,
    id: Uuid,
    db: String,
) -> AppResult<Vec<CollectionInfo>> {
    mongo::list_collections(&sessions.get(id).await?, &db).await
}

#[tauri::command]
pub async fn find(
    sessions: State<'_, Sessions>,
    id: Uuid,
    request: FindRequest,
) -> AppResult<FindResult> {
    mongo::find(&sessions.get(id).await?, request).await
}

/// The aggregation a find with lookups runs, as shell text ("Copy as aggregation").
#[tauri::command]
pub fn find_pipeline(request: FindRequest) -> AppResult<String> {
    mongo::pipeline_text(&request)
}

/// Field paths from a collection's first documents, for lookup autocomplete.
#[tauri::command]
pub async fn sample_fields(
    sessions: State<'_, Sessions>,
    id: Uuid,
    db: String,
    collection: String,
) -> AppResult<Vec<String>> {
    mongo::sample_fields(&sessions.get(id).await?, &db, &collection).await
}

#[tauri::command]
pub async fn count_documents(
    sessions: State<'_, Sessions>,
    id: Uuid,
    db: String,
    collection: String,
    filter: String,
) -> AppResult<u64> {
    mongo::count(&sessions.get(id).await?, &db, &collection, &filter).await
}

/// Split a pasted connection string into editor fields (no network access).
#[tauri::command]
pub fn parse_connection_string(uri: String) -> crate::profiles::ParsedUri {
    crate::profiles::parse_connection_string(&uri)
}

/// Convert a document in shell syntax to standard JSON (relaxed Extended JSON), for "Copy as JSON".
#[tauri::command]
pub fn to_extended_json(text: String) -> AppResult<String> {
    let doc = crate::shell_json::parse_document(&text)?;
    let value = bson::Bson::Document(doc).into_relaxed_extjson();
    serde_json::to_string_pretty(&value).map_err(|e| AppError::msg(e.to_string()))
}

/// Parse + reformat shell JSON without touching the database (editor "Format"/validation).
#[tauri::command]
pub fn format_document(text: String) -> AppResult<String> {
    Ok(crate::shell_json::to_shell(
        &crate::shell_json::parse_document(&text)?,
    ))
}

// ---------------------------------------------------------------- writes

fn writable(store: &ProfileStore, id: Uuid) -> AppResult<()> {
    let profile = store.get(id).ok_or(AppError::UnknownProfile)?;
    if profile.writes_allowed() {
        Ok(())
    } else {
        Err(AppError::ReadOnly)
    }
}

#[tauri::command]
pub async fn insert_document(
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
    db: String,
    collection: String,
    text: String,
) -> AppResult<String> {
    writable(&store, id)?;
    mongo::insert(&sessions.get(id).await?, &db, &collection, &text).await
}

#[tauri::command]
pub async fn replace_document(
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
    db: String,
    collection: String,
    doc_id: String,
    text: String,
) -> AppResult<u64> {
    writable(&store, id)?;
    mongo::replace(&sessions.get(id).await?, &db, &collection, &doc_id, &text).await
}

#[tauri::command]
pub async fn delete_document(
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
    db: String,
    collection: String,
    doc_id: String,
) -> AppResult<u64> {
    writable(&store, id)?;
    mongo::delete(&sessions.get(id).await?, &db, &collection, &doc_id).await
}

#[tauri::command]
pub async fn drop_database(
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
    db: String,
) -> AppResult<()> {
    writable(&store, id)?;
    mongo::drop_database(&sessions.get(id).await?, &db).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_as_standard_json() {
        let json = to_extended_json(
            r#"{ _id: ObjectId("6735a1f0c2e4b81a9d0f3e21"), n: 5, big: NumberLong(7), when: ISODate("2026-11-19T14:30:00Z"), tags: ["a"] }"#.into(),
        )
        .unwrap();
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["_id"]["$oid"], "6735a1f0c2e4b81a9d0f3e21");
        assert_eq!(v["n"], 5);
        assert_eq!(v["big"], 7);
        assert_eq!(v["when"]["$date"], "2026-11-19T14:30:00Z");
        assert_eq!(v["tags"][0], "a");
    }
}

// ---------------------------------------------------------------- export / import

pub const JOB_PROGRESS: &str = "job-progress";

fn url_component(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Open the export or import wizard for a connection, database or collection.
#[tauri::command]
pub async fn open_transfer_wizard(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    mode: String,
    id: Uuid,
    db: Option<String>,
    collection: Option<String>,
) -> AppResult<()> {
    let profile = store.get(id).ok_or(AppError::UnknownProfile)?;
    let (title, mode) = match mode.as_str() {
        "export" => ("Export", "export"),
        "import" => {
            writable(&store, id)?;
            ("Import", "import")
        }
        _ => return Err(AppError::msg("Unknown wizard")),
    };
    let mut url = format!("index.html?view=transfer&mode={mode}&id={id}");
    let mut place = profile.name.clone();
    if let Some(db) = &db {
        url.push_str(&format!("&db={}", url_component(db)));
        place = db.clone();
    }
    if let Some(c) = &collection {
        url.push_str(&format!("&collection={}", url_component(c)));
        place = format!("{}.{c}", db.as_deref().unwrap_or(""));
    }
    let label = format!("transfer-{}", Uuid::new_v4().simple());
    focus_or_build(
        &app,
        &label,
        url,
        &format!("{title} {place}"),
        (760.0, 600.0),
        (640.0, 500.0),
    )
}

fn new_job(
    app: &AppHandle,
    kind: crate::transfer::JobKind,
    id: Uuid,
    title: String,
) -> std::sync::Arc<crate::transfer::Job> {
    let handle = app.clone();
    let job = crate::transfer::Job::new(
        kind,
        id,
        title,
        Box::new(move |info| {
            let _ = handle.emit(JOB_PROGRESS, info);
        }),
    );
    app.state::<crate::transfer::Jobs>().add(job.clone());
    let _ = app.emit(JOB_PROGRESS, job.snapshot());
    job
}

/// Start an export in the background; returns at once with the job.
#[tauri::command]
pub async fn start_export(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
    title: String,
    options: crate::transfer::ExportOptions,
) -> AppResult<crate::transfer::JobInfo> {
    store.get(id).ok_or(AppError::UnknownProfile)?;
    crate::transfer::check_destination(&options)?;
    let client = sessions.get(id).await?;
    let job = new_job(&app, crate::transfer::JobKind::Export, id, title);
    let info = job.snapshot();
    tauri::async_runtime::spawn(crate::transfer::run_export(client, options, job));
    focus_main(&app);
    Ok(info)
}

/// Start an import in the background. Refused on read-only connections.
#[tauri::command]
pub async fn start_import(
    app: AppHandle,
    store: State<'_, ProfileStore>,
    sessions: State<'_, Sessions>,
    id: Uuid,
    title: String,
    options: crate::transfer::ImportOptions,
) -> AppResult<crate::transfer::JobInfo> {
    writable(&store, id)?;
    crate::transfer::check_import(&options)?;
    let client = sessions.get(id).await?;
    let job = new_job(&app, crate::transfer::JobKind::Import, id, title);
    let info = job.snapshot();
    tauri::async_runtime::spawn(crate::transfer::run_import(client, options, job));
    focus_main(&app);
    Ok(info)
}

#[tauri::command]
pub fn list_jobs(jobs: State<'_, crate::transfer::Jobs>) -> Vec<crate::transfer::JobInfo> {
    jobs.list()
}

#[tauri::command]
pub fn cancel_job(jobs: State<'_, crate::transfer::Jobs>, job_id: Uuid) {
    if let Some(job) = jobs.get(job_id) {
        job.cancel();
    }
}

#[tauri::command]
pub fn dismiss_job(jobs: State<'_, crate::transfer::Jobs>, job_id: Uuid) {
    jobs.remove_finished(job_id);
}

/// List the collections in a backup file or folder chosen for import.
#[tauri::command]
pub async fn scan_import_source(path: String) -> AppResult<crate::transfer::ScanResult> {
    tauri::async_runtime::spawn_blocking(move || crate::transfer::scan(&path))
        .await
        .map_err(|e| AppError::msg(e.to_string()))?
}

/// Which import targets already exist, and how many documents they hold.
#[tauri::command]
pub async fn import_preview(
    sessions: State<'_, Sessions>,
    id: Uuid,
    targets: Vec<crate::transfer::TargetRef>,
) -> AppResult<Vec<crate::transfer::TargetState>> {
    crate::transfer::preview_targets(&sessions.get(id).await?, targets).await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathStatus {
    pub exists: bool,
    pub is_dir: bool,
    pub empty_dir: bool,
    pub parent_exists: bool,
}

/// For the export destination step: warn before anything would be overwritten.
#[tauri::command]
pub fn path_status(path: String) -> PathStatus {
    let p = std::path::Path::new(&path);
    let empty_dir = p.is_dir()
        && std::fs::read_dir(p)
            .map(|mut d| d.next().is_none())
            .unwrap_or(false);
    PathStatus {
        exists: p.exists(),
        is_dir: p.is_dir(),
        empty_dir,
        parent_exists: p.parent().map(|d| d.is_dir()).unwrap_or(false),
    }
}

/// The user's Downloads folder, the default place for exports.
#[tauri::command]
pub fn default_export_folder(app: AppHandle) -> String {
    app.path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Show a finished export in Finder.
#[tauri::command]
pub fn reveal_path(path: String) -> AppResult<()> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Err(AppError::msg(format!("{path} no longer exists")));
    }
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg("-R").arg(p).spawn();
    #[cfg(not(target_os = "macos"))]
    let result = std::process::Command::new("xdg-open")
        .arg(p.parent().unwrap_or(p))
        .spawn();
    result.map(|_| ()).map_err(|e| AppError::msg(e.to_string()))
}
