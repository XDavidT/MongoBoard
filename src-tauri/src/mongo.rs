//! Talking to MongoDB through the official Rust driver.

use crate::error::{AppError, AppResult};
use crate::profiles::{AuthKind, Profile};
use crate::shell_json;
use crate::tree::{document_node, TreeNode};
use bson::{doc, Bson, Document};
use futures_util::TryStreamExt;
use mongodb::options::{AuthMechanism, ClientOptions, Credential};
use mongodb::Client;
use serde::Serialize;
use std::str::FromStr;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use uuid::Uuid;

const QUERY_TIMEOUT: Duration = Duration::from_secs(60);

/// Open connections, in the order they were opened (the sidebar order).
#[derive(Default)]
pub struct Sessions {
    open: Mutex<Vec<(Uuid, Client, ServerInfo)>>,
}

impl Sessions {
    pub async fn insert(&self, id: Uuid, client: Client, info: ServerInfo) {
        let mut open = self.open.lock().await;
        if let Some(slot) = open.iter_mut().find(|(i, _, _)| *i == id) {
            let old = std::mem::replace(&mut slot.1, client);
            slot.2 = info;
            tokio::spawn(async move { old.shutdown().await });
        } else {
            open.push((id, client, info));
        }
    }

    pub async fn get(&self, id: Uuid) -> AppResult<Client> {
        self.open
            .lock()
            .await
            .iter()
            .find(|(i, _, _)| *i == id)
            .map(|(_, c, _)| c.clone())
            .ok_or(AppError::NotConnected)
    }

    pub async fn list(&self) -> Vec<(Uuid, ServerInfo)> {
        self.open
            .lock()
            .await
            .iter()
            .map(|(i, _, info)| (*i, info.clone()))
            .collect()
    }

    pub async fn remove(&self, id: Uuid) {
        let removed = {
            let mut open = self.open.lock().await;
            open.iter()
                .position(|(i, _, _)| *i == id)
                .map(|pos| open.remove(pos))
        };
        if let Some((_, client, _)) = removed {
            client.shutdown().await;
        }
    }
}

/// Build a driver client for a profile. `password` comes from the keychain or the editor form.
pub async fn build_client(profile: &Profile, password: Option<String>) -> AppResult<Client> {
    let mut options = ClientOptions::parse(&profile.uri).await?;
    options.app_name = Some("MongoBoard".into());
    options.server_selection_timeout = Some(Duration::from_secs(15));
    options.connect_timeout = Some(Duration::from_secs(10));

    match profile.auth {
        AuthKind::None => {}
        AuthKind::Password => {
            let username = profile
                .username
                .clone()
                .filter(|u| !u.is_empty())
                .ok_or_else(|| AppError::msg("Username is required"))?;
            let mut credential = options.credential.clone().unwrap_or_default();
            credential.username = Some(username);
            credential.password = password;
            if let Some(source) = profile.auth_source.clone().filter(|s| !s.is_empty()) {
                credential.source = Some(source);
            }
            if let Some(mech) = profile.auth_mechanism.clone().filter(|s| !s.is_empty()) {
                credential.mechanism =
                    Some(AuthMechanism::from_str(&mech).map_err(|e| AppError::msg(e.to_string()))?);
            }
            options.credential = Some(credential);
        }
        AuthKind::Aws => {
            options.credential = Some(aws_credential(profile.aws_profile.as_deref()).await?);
        }
    }

    Ok(Client::with_options(options)?)
}

async fn aws_credential(aws_profile: Option<&str>) -> AppResult<Credential> {
    let mut credential = Credential::default();
    credential.mechanism = Some(AuthMechanism::MongoDbAws);
    credential.source = Some("$external".into());

    // With no named profile the driver resolves AWS credentials itself (env, ~/.aws, SSO, ECS/EC2 role).
    let Some(name) = aws_profile.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(credential);
    };

    use aws_credential_types::provider::ProvideCredentials;
    let config = aws_config::defaults(aws_config::BehaviorVersion::latest())
        .profile_name(name)
        .load()
        .await;
    let provider = config
        .credentials_provider()
        .ok_or_else(|| AppError::msg(format!("AWS profile \"{name}\" has no credentials")))?;
    let creds = provider
        .provide_credentials()
        .await
        .map_err(|e| AppError::msg(format!("AWS profile \"{name}\": {e}")))?;
    credential.username = Some(creds.access_key_id().to_string());
    credential.password = Some(creds.secret_access_key().to_string());
    if let Some(token) = creds.session_token() {
        credential.mechanism_properties = Some(doc! { "AWS_SESSION_TOKEN": token });
    }
    Ok(credential)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub version: String,
    pub topology: String,
    pub latency_ms: u128,
}

pub async fn server_info(client: &Client) -> AppResult<ServerInfo> {
    let started = Instant::now();
    let admin = client.database("admin");
    let hello = admin.run_command(doc! { "hello": 1 }).await?;
    let latency_ms = started.elapsed().as_millis();
    let build = admin.run_command(doc! { "buildInfo": 1 }).await?;
    let version = build.get_str("version").unwrap_or("unknown").to_string();
    let topology = if hello.get_str("msg").ok() == Some("isdbgrid") {
        "Sharded cluster (mongos)".to_string()
    } else if let Ok(set) = hello.get_str("setName") {
        let members = hello.get_array("hosts").map(|h| h.len()).unwrap_or(0);
        format!(
            "Replica set {set} · {members} node{}",
            if members == 1 { "" } else { "s" }
        )
    } else {
        "Standalone".to_string()
    };
    Ok(ServerInfo {
        version,
        topology,
        latency_ms,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseInfo {
    pub name: String,
    pub size_on_disk: u64,
}

pub async fn list_databases(
    client: &Client,
    fallback: Option<&str>,
) -> AppResult<Vec<DatabaseInfo>> {
    match client.list_databases().await {
        Ok(specs) => {
            let mut dbs: Vec<DatabaseInfo> = specs
                .into_iter()
                .map(|s| DatabaseInfo {
                    name: s.name,
                    size_on_disk: s.size_on_disk,
                })
                .collect();
            dbs.sort_by(|a, b| a.name.cmp(&b.name));
            Ok(dbs)
        }
        // Users without listDatabases rights can still browse their default database.
        Err(e) => match fallback.filter(|f| !f.is_empty()) {
            Some(db) => Ok(vec![DatabaseInfo {
                name: db.to_string(),
                size_on_disk: 0,
            }]),
            None => Err(e.into()),
        },
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionInfo {
    pub name: String,
    /// "collection", "view" or "timeseries"
    pub kind: String,
}

pub async fn list_collections(client: &Client, db: &str) -> AppResult<Vec<CollectionInfo>> {
    let specs: Vec<_> = client
        .database(db)
        .list_collections()
        .await?
        .try_collect()
        .await?;
    let mut out: Vec<CollectionInfo> = specs
        .into_iter()
        .map(|s| CollectionInfo {
            name: s.name,
            kind: match s.collection_type {
                mongodb::results::CollectionType::View => "view",
                mongodb::results::CollectionType::Timeseries => "timeseries",
                _ => "collection",
            }
            .to_string(),
        })
        .collect();
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(out)
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindRequest {
    pub db: String,
    pub collection: String,
    #[serde(default)]
    pub filter: String,
    #[serde(default)]
    pub projection: String,
    #[serde(default)]
    pub sort: String,
    #[serde(default)]
    pub skip: u64,
    pub limit: i64,
    /// Joins to other collections. When present the query runs as an aggregation.
    #[serde(default)]
    pub lookups: Vec<Lookup>,
}

/// One `$lookup` from the query bar: join `from` where `foreignField` equals this document's `localField`.
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lookup {
    pub from: String,
    pub local_field: String,
    pub foreign_field: String,
    /// Field the matches are written to; defaults to `from`.
    #[serde(default, rename = "as")]
    pub as_field: String,
    /// Keep only the first match, as an object instead of an array.
    #[serde(default)]
    pub first_only: bool,
}

fn check_field(what: &str, value: &str) -> AppResult<()> {
    if value.is_empty() {
        return Err(AppError::msg(format!("Lookup: {what} is empty")));
    }
    if value.starts_with('$')
        || value.contains('\0')
        || value.starts_with('.')
        || value.ends_with('.')
        || value.contains("..")
    {
        return Err(AppError::msg(format!(
            "Lookup: \"{value}\" is not a valid {what}"
        )));
    }
    Ok(())
}

/// The aggregation a find with lookups runs: match, sort, skip, limit, then the joins, then the projection.
/// Joining after the limit keeps it to one page of documents.
pub fn lookup_pipeline(req: &FindRequest, limit: i64) -> AppResult<Vec<Document>> {
    let filter = shell_json::parse_document(&req.filter)?;
    let projection = shell_json::parse_document(&req.projection)?;
    let sort = shell_json::parse_document(&req.sort)?;
    let mut stages = Vec::new();
    if !filter.is_empty() {
        stages.push(doc! { "$match": filter });
    }
    if !sort.is_empty() {
        stages.push(doc! { "$sort": sort });
    }
    // Int32 when it fits, so the copied pipeline reads `$limit: 50`, not `NumberLong(50)`.
    let int = |n: i64| match i32::try_from(n) {
        Ok(small) => Bson::Int32(small),
        Err(_) => Bson::Int64(n),
    };
    if req.skip > 0 {
        stages.push(doc! { "$skip": int(req.skip as i64) });
    }
    stages.push(doc! { "$limit": int(limit) });
    let mut seen: Vec<String> = Vec::new();
    for l in &req.lookups {
        let from = l.from.trim();
        if from.is_empty() {
            return Err(AppError::msg("Lookup: choose a collection to join"));
        }
        if from.contains('$') || from.contains('\0') {
            return Err(AppError::msg(format!(
                "Lookup: \"{from}\" is not a valid collection name"
            )));
        }
        let local = l.local_field.trim();
        let foreign = l.foreign_field.trim();
        let as_field = match l.as_field.trim() {
            "" => from,
            a => a,
        };
        check_field("local field", local)?;
        check_field("foreign field", foreign)?;
        check_field("\"as\" field", as_field)?;
        if as_field == "_id" || as_field.starts_with("_id.") {
            return Err(AppError::msg("Lookup: \"as\" can't be _id"));
        }
        if seen.iter().any(|s| s == as_field) {
            return Err(AppError::msg(format!(
                "Lookup: two joins write to \"{as_field}\""
            )));
        }
        seen.push(as_field.to_string());
        stages.push(doc! { "$lookup": { "from": from, "localField": local, "foreignField": foreign, "as": as_field } });
        if l.first_only {
            stages.push(doc! { "$addFields": { as_field: { "$arrayElemAt": [format!("${as_field}"), 0] } } });
        }
    }
    if !projection.is_empty() {
        stages.push(doc! { "$project": projection });
    }
    Ok(stages)
}

/// Shell text of the pipeline for one page, for "Copy as aggregation".
pub fn pipeline_text(req: &FindRequest) -> AppResult<String> {
    let stages = lookup_pipeline(req, req.limit.clamp(1, 10_000))?;
    let body: Vec<String> = stages
        .iter()
        .map(|s| shell_json::to_shell(s).replace('\n', "\n  "))
        .collect();
    Ok(format!("[\n  {}\n]", body.join(",\n  ")))
}

/// Dotted field paths seen in up to `docs`, in first-seen order (for autocomplete).
/// Arrays of documents contribute their elements' fields under the array's path,
/// which is how `$lookup` and queries address them.
pub fn field_paths(docs: &[Document]) -> Vec<String> {
    fn walk(prefix: &str, d: &Document, depth: usize, out: &mut Vec<String>) {
        for (k, v) in d {
            let path = if prefix.is_empty() {
                k.clone()
            } else {
                format!("{prefix}.{k}")
            };
            if !out.contains(&path) {
                out.push(path.clone());
            }
            if depth >= 4 {
                continue;
            }
            match v {
                Bson::Document(inner) => walk(&path, inner, depth + 1, out),
                Bson::Array(items) => {
                    for item in items.iter().take(5) {
                        if let Bson::Document(inner) = item {
                            walk(&path, inner, depth + 1, out);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    let mut out = Vec::new();
    for d in docs {
        walk("", d, 0, &mut out);
        if out.len() > 500 {
            break;
        }
    }
    out.truncate(500);
    out
}

/// Field paths from a random sample of a collection (autocomplete for lookups and the query boxes).
/// Falls back to the first documents where `$sample` isn't allowed.
pub async fn sample_fields(client: &Client, db: &str, collection: &str) -> AppResult<Vec<String>> {
    let coll = client.database(db).collection::<Document>(collection);
    let sampled: Result<Vec<Document>, mongodb::error::Error> = async {
        coll.aggregate(vec![doc! { "$sample": { "size": 100 } }])
            .max_time(QUERY_TIMEOUT)
            .await?
            .try_collect()
            .await
    }
    .await;
    let docs = match sampled {
        Ok(docs) => docs,
        Err(_) => {
            coll.find(doc! {})
                .limit(50)
                .max_time(QUERY_TIMEOUT)
                .await?
                .try_collect()
                .await?
        }
    };
    Ok(sorted_paths(field_paths(&docs)))
}

/// `_id` first, then root fields in the order first seen, each followed by its nested paths.
pub fn sorted_paths(paths: Vec<String>) -> Vec<String> {
    let root = |p: &str| p.split('.').next().unwrap_or("").to_string();
    let mut roots: Vec<String> = Vec::new();
    for p in &paths {
        let r = root(p);
        if !roots.contains(&r) {
            roots.push(r);
        }
    }
    if let Some(i) = roots.iter().position(|r| r == "_id") {
        let id = roots.remove(i);
        roots.insert(0, id);
    }
    let mut out = Vec::with_capacity(paths.len());
    for r in roots {
        out.extend(paths.iter().filter(|p| root(p) == r).cloned());
    }
    out
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultDoc {
    /// `_id` as a shell literal, used to address this document for edit/delete.
    pub id: Option<String>,
    /// Whole document as editable shell JSON.
    pub shell: String,
    /// Same, without `_id` — the starting point for "Duplicate".
    pub shell_without_id: String,
    pub tree: TreeNode,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindResult {
    pub docs: Vec<ResultDoc>,
    pub elapsed_ms: u128,
    pub skip: u64,
    /// True when another page probably exists.
    pub has_more: bool,
}

pub fn to_result_docs(docs: Vec<Document>, offset: usize) -> Vec<ResultDoc> {
    docs.iter()
        .enumerate()
        .map(|(i, d)| ResultDoc {
            id: d.get("_id").map(shell_json::to_shell_inline),
            shell: shell_json::to_shell(d),
            shell_without_id: {
                let mut copy = d.clone();
                copy.remove("_id");
                shell_json::to_shell(&copy)
            },
            tree: document_node(offset + i, d),
        })
        .collect()
}

pub async fn find(client: &Client, req: FindRequest) -> AppResult<FindResult> {
    if !req.lookups.is_empty() {
        return find_with_lookups(client, req).await;
    }
    let filter = shell_json::parse_document(&req.filter)?;
    let projection = shell_json::parse_document(&req.projection)?;
    let sort = shell_json::parse_document(&req.sort)?;
    let limit = req.limit.clamp(1, 10_000);
    let coll = client
        .database(&req.db)
        .collection::<Document>(&req.collection);

    let started = Instant::now();
    let mut action = coll
        .find(filter)
        .skip(req.skip)
        .limit(limit + 1)
        .max_time(QUERY_TIMEOUT);
    if !projection.is_empty() {
        action = action.projection(projection);
    }
    if !sort.is_empty() {
        action = action.sort(sort);
    }
    let mut docs: Vec<Document> = action.await?.try_collect().await?;
    let elapsed_ms = started.elapsed().as_millis();
    let has_more = docs.len() as i64 > limit;
    docs.truncate(limit as usize);
    Ok(FindResult {
        docs: to_result_docs(docs, req.skip as usize),
        elapsed_ms,
        skip: req.skip,
        has_more,
    })
}

async fn find_with_lookups(client: &Client, req: FindRequest) -> AppResult<FindResult> {
    let limit = req.limit.clamp(1, 10_000);
    let pipeline = lookup_pipeline(&req, limit + 1)?;
    let coll = client
        .database(&req.db)
        .collection::<Document>(&req.collection);
    let started = Instant::now();
    let mut docs: Vec<Document> = coll
        .aggregate(pipeline)
        .max_time(QUERY_TIMEOUT)
        .await?
        .try_collect()
        .await?;
    let elapsed_ms = started.elapsed().as_millis();
    let has_more = docs.len() as i64 > limit;
    docs.truncate(limit as usize);
    Ok(FindResult {
        docs: to_result_docs(docs, req.skip as usize),
        elapsed_ms,
        skip: req.skip,
        has_more,
    })
}

pub async fn count(client: &Client, db: &str, collection: &str, filter: &str) -> AppResult<u64> {
    let filter = shell_json::parse_document(filter)?;
    let coll = client.database(db).collection::<Document>(collection);
    Ok(coll.count_documents(filter).max_time(QUERY_TIMEOUT).await?)
}

fn id_filter(id_shell: &str) -> AppResult<Document> {
    let id = shell_json::parse_value(id_shell)?;
    Ok(doc! { "_id": id })
}

/// Insert one document; returns the new `_id` as a shell literal.
pub async fn insert(client: &Client, db: &str, collection: &str, text: &str) -> AppResult<String> {
    let doc = shell_json::parse_document(text)?;
    let coll = client.database(db).collection::<Document>(collection);
    let result = coll.insert_one(doc).await?;
    Ok(shell_json::to_shell_inline(&result.inserted_id))
}

/// Replace the document whose `_id` is `id_shell` with `text`.
pub async fn replace(
    client: &Client,
    db: &str,
    collection: &str,
    id_shell: &str,
    text: &str,
) -> AppResult<u64> {
    let filter = id_filter(id_shell)?;
    let mut doc = shell_json::parse_document(text)?;
    match doc.get("_id") {
        None => {
            doc.insert("_id", filter.get("_id").cloned().unwrap_or(Bson::Null));
        }
        Some(new_id) if Some(new_id) != filter.get("_id") => {
            return Err(AppError::msg(
                "_id can't be changed. Use Duplicate to save a copy with a new _id.",
            ));
        }
        _ => {}
    }
    let coll = client.database(db).collection::<Document>(collection);
    let result = coll.replace_one(filter, doc).await?;
    if result.matched_count == 0 {
        return Err(AppError::msg(
            "The document no longer exists (it may have been deleted)",
        ));
    }
    Ok(result.modified_count)
}

pub async fn delete(client: &Client, db: &str, collection: &str, id_shell: &str) -> AppResult<u64> {
    let filter = id_filter(id_shell)?;
    let coll = client.database(db).collection::<Document>(collection);
    Ok(coll.delete_one(filter).await?.deleted_count)
}

/// System databases that MongoBoard never drops.
pub const PROTECTED_DATABASES: [&str; 3] = ["admin", "local", "config"];

pub async fn drop_database(client: &Client, db: &str) -> AppResult<()> {
    if PROTECTED_DATABASES.contains(&db) {
        return Err(AppError::msg(format!(
            "\"{db}\" is a system database and can't be dropped from MongoBoard"
        )));
    }
    client.database(db).drop().await?;
    Ok(())
}

/// End-to-end tests against a real server. Run with:
/// `MONGODB_URI=mongodb://localhost:27017 cargo test -- --include-ignored`
#[cfg(test)]
mod integration {
    use super::*;
    use crate::profiles::EnvTag;

    fn local_profile(uri: String) -> Profile {
        Profile {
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
        }
    }

    #[tokio::test]
    #[ignore = "needs MONGODB_URI"]
    async fn crud_round_trip() {
        let uri = std::env::var("MONGODB_URI").expect("set MONGODB_URI");
        let client = build_client(&local_profile(uri), None).await.unwrap();
        let info = server_info(&client).await.unwrap();
        assert!(!info.version.is_empty());

        let db = format!("mongoboard_it_{}", Uuid::new_v4().simple());
        let coll = "orders";

        let id = insert(&client, &db, coll, r#"{ orderNo: "A-1", status: "new", stops: [ { zip: "M5V" } ], eta: ISODate("2026-11-19T14:30:00Z"), n: NumberLong(5) }"#)
            .await
            .unwrap();
        assert!(id.starts_with("ObjectId(\""));
        insert(&client, &db, coll, r#"{ orderNo: "A-2", status: "done" }"#)
            .await
            .unwrap();

        let dbs = list_databases(&client, None).await.unwrap();
        assert!(dbs.iter().any(|d| d.name == db));
        let cols = list_collections(&client, &db).await.unwrap();
        assert_eq!(cols.len(), 1);

        let page = find(
            &client,
            FindRequest {
                db: db.clone(),
                collection: coll.into(),
                filter: "{ status: 'new' }".into(),
                projection: String::new(),
                sort: "{ orderNo: 1 }".into(),
                skip: 0,
                limit: 50,
                lookups: vec![],
            },
        )
        .await
        .unwrap();
        assert_eq!(page.docs.len(), 1);
        assert!(!page.has_more);
        let doc = &page.docs[0];
        assert_eq!(doc.id.as_deref(), Some(id.as_str()));
        assert!(doc.shell.contains("n: NumberLong(5)"), "{}", doc.shell);
        assert_eq!(count(&client, &db, coll, "{}").await.unwrap(), 2);

        // Paging: limit 1 over 2 docs reports has_more.
        let first = find(
            &client,
            FindRequest {
                db: db.clone(),
                collection: coll.into(),
                filter: String::new(),
                projection: String::new(),
                sort: "{ orderNo: 1 }".into(),
                skip: 0,
                limit: 1,
                lookups: vec![],
            },
        )
        .await
        .unwrap();
        assert!(first.has_more);

        // Edit: change status, keep types.
        let edited = doc
            .shell
            .replace("status: \"new\"", "status: \"out_for_delivery\"");
        assert_eq!(replace(&client, &db, coll, &id, &edited).await.unwrap(), 1);
        let again = find(
            &client,
            FindRequest {
                db: db.clone(),
                collection: coll.into(),
                filter: format!("{{ _id: {id} }}"),
                projection: String::new(),
                sort: String::new(),
                skip: 0,
                limit: 5,
                lookups: vec![],
            },
        )
        .await
        .unwrap();
        assert!(again.docs[0].shell.contains("out_for_delivery"));
        assert!(again.docs[0].shell.contains("n: NumberLong(5)"));

        // Changing _id is refused.
        let bad = edited.replace(&id, "ObjectId(\"000000000000000000000000\")");
        assert!(replace(&client, &db, coll, &id, &bad).await.is_err());

        // Duplicate = insert the copy without _id.
        insert(&client, &db, coll, &again.docs[0].shell_without_id)
            .await
            .unwrap();
        assert_eq!(
            count(&client, &db, coll, "{ orderNo: 'A-1' }")
                .await
                .unwrap(),
            2
        );

        // Delete one.
        assert_eq!(delete(&client, &db, coll, &id).await.unwrap(), 1);
        assert_eq!(count(&client, &db, coll, "{}").await.unwrap(), 2);

        // Drop database: system databases are refused, ours goes away.
        assert!(drop_database(&client, "admin").await.is_err());
        drop_database(&client, &db).await.unwrap();
        let after = list_databases(&client, None).await.unwrap();
        assert!(!after.iter().any(|d| d.name == db));
    }

    #[tokio::test]
    #[ignore = "needs MONGODB_URI"]
    async fn lookups_join_one_page() {
        let uri = std::env::var("MONGODB_URI").expect("set MONGODB_URI");
        let client = build_client(&local_profile(uri), None).await.unwrap();
        let db = format!("mongoboard_lk_{}", Uuid::new_v4().simple());
        for i in 1..=3 {
            insert(
                &client,
                &db,
                "drivers",
                &format!(
                    "{{ _id: \"d{i}\", name: \"Driver {i}\", vehicle: {{ plate: \"P-{i}\" }} }}"
                ),
            )
            .await
            .unwrap();
        }
        for (no, driver) in [
            ("A-1", "d1"),
            ("A-2", "d2"),
            ("A-3", "nobody"),
            ("A-4", "d1"),
        ] {
            insert(&client, &db, "orders", &format!("{{ orderNo: \"{no}\", driverId: \"{driver}\", stops: [ {{ zip: \"M5V\" }} ] }}"))
                .await
                .unwrap();
        }
        let base = || FindRequest {
            db: db.clone(),
            collection: "orders".into(),
            filter: "{ orderNo: { $ne: 'A-4' } }".into(),
            projection: String::new(),
            sort: "{ orderNo: 1 }".into(),
            skip: 0,
            limit: 2,
            lookups: vec![Lookup {
                from: "drivers".into(),
                local_field: "driverId".into(),
                foreign_field: "_id".into(),
                as_field: "driver".into(),
                first_only: false,
            }],
        };

        // Array form, paging and has_more work like find.
        let page = find(&client, base()).await.unwrap();
        assert_eq!(page.docs.len(), 2);
        assert!(page.has_more);
        assert!(
            page.docs[0].shell.contains("driver: ["),
            "{}",
            page.docs[0].shell
        );
        assert!(page.docs[0].shell.contains("Driver 1"));
        assert!(page.docs[1].shell.contains("Driver 2"));

        // First match only: an object, and missing when nothing matches. Projection runs after the join.
        let mut req = base();
        req.skip = 2;
        req.lookups[0].first_only = true;
        req.projection = "{ orderNo: 1, 'driver.name': 1 }".into();
        let last = find(&client, req).await.unwrap();
        assert_eq!(last.docs.len(), 1);
        assert!(
            !last.docs[0].shell.contains("driver"),
            "{}",
            last.docs[0].shell
        );
        let mut req = base();
        req.lookups[0].first_only = true;
        req.projection = "{ orderNo: 1, 'driver.name': 1 }".into();
        let first = find(&client, req).await.unwrap();
        assert!(
            first.docs[0].shell.contains("driver: {"),
            "{}",
            first.docs[0].shell
        );
        assert!(!first.docs[0].shell.contains("plate"));
        assert!(!first.docs[0].shell.contains("driverId"));

        // Two joins, the second on a nested array path; count ignores the joins.
        let mut req = base();
        req.limit = 10;
        req.lookups.push(Lookup {
            from: "drivers".into(),
            local_field: "stops.zip".into(),
            foreign_field: "vehicle.plate".into(),
            as_field: "byZip".into(),
            first_only: false,
        });
        let both = find(&client, req).await.unwrap();
        assert_eq!(both.docs.len(), 3);
        assert!(
            both.docs[0].shell.contains("byZip: []"),
            "{}",
            both.docs[0].shell
        );
        assert_eq!(
            count(&client, &db, "orders", "{ orderNo: { $ne: 'A-4' } }")
                .await
                .unwrap(),
            3
        );

        let fields = sample_fields(&client, &db, "drivers").await.unwrap();
        assert_eq!(fields, ["_id", "name", "vehicle", "vehicle.plate"]);

        drop_database(&client, &db).await.unwrap();
    }
}

#[cfg(test)]
mod lookup_tests {
    use super::*;

    fn req(lookups: Vec<Lookup>) -> FindRequest {
        FindRequest {
            db: "d".into(),
            collection: "orders".into(),
            filter: "{ status: 'new' }".into(),
            projection: "{ orderNo: 1, driver: 1 }".into(),
            sort: "{ _id: -1 }".into(),
            skip: 40,
            limit: 20,
            lookups,
        }
    }

    fn lk(from: &str, local: &str, foreign: &str, as_field: &str, first_only: bool) -> Lookup {
        Lookup {
            from: from.into(),
            local_field: local.into(),
            foreign_field: foreign.into(),
            as_field: as_field.into(),
            first_only,
        }
    }

    #[test]
    fn pipeline_order() {
        let p = lookup_pipeline(
            &req(vec![lk("drivers", "driverId", "_id", "driver", true)]),
            21,
        )
        .unwrap();
        let ops: Vec<&str> = p
            .iter()
            .map(|s| s.keys().next().unwrap().as_str())
            .collect();
        assert_eq!(
            ops,
            [
                "$match",
                "$sort",
                "$skip",
                "$limit",
                "$lookup",
                "$addFields",
                "$project"
            ]
        );
        assert_eq!(p[3], doc! { "$limit": 21i32 });
        assert_eq!(p[2], doc! { "$skip": 40i32 });
        assert_eq!(
            p[4],
            doc! { "$lookup": { "from": "drivers", "localField": "driverId", "foreignField": "_id", "as": "driver" } }
        );
        assert_eq!(
            p[5],
            doc! { "$addFields": { "driver": { "$arrayElemAt": ["$driver", 0] } } }
        );
    }

    #[test]
    fn as_defaults_to_collection_and_empty_parts_are_skipped() {
        let mut r = req(vec![lk(" drivers ", " driverId ", "_id", "", false)]);
        r.filter = "{}".into();
        r.sort.clear();
        r.projection.clear();
        r.skip = 0;
        let p = lookup_pipeline(&r, 5).unwrap();
        assert_eq!(p.len(), 2);
        assert_eq!(
            p[1].get_document("$lookup").unwrap().get_str("as").unwrap(),
            "drivers"
        );
    }

    #[test]
    fn rejects_bad_lookups() {
        for bad in [
            lk("", "a", "b", "", false),
            lk("x$y", "a", "b", "", false),
            lk("drivers", "", "_id", "", false),
            lk("drivers", "$driverId", "_id", "", false),
            lk("drivers", "a..b", "_id", "", false),
            lk("drivers", "driverId", "_id", "_id", false),
            lk("drivers", "driverId", "_id", "_id.x", false),
        ] {
            assert!(
                lookup_pipeline(&req(vec![bad.clone()]), 5).is_err(),
                "{bad:?}"
            );
        }
        let dup = vec![
            lk("drivers", "a", "_id", "x", false),
            lk("tenants", "b", "_id", "x", false),
        ];
        assert!(lookup_pipeline(&req(dup), 5).is_err());
    }

    #[test]
    fn pipeline_text_round_trips() {
        let r = req(vec![lk("drivers", "driverId", "_id", "driver", false)]);
        let text = pipeline_text(&r).unwrap();
        assert!(text.starts_with("[\n  {"), "{text}");
        assert!(text.contains("$limit: 20"), "{text}");
        let parsed = shell_json::parse_pipeline(&text).unwrap();
        assert_eq!(parsed, lookup_pipeline(&r, 20).unwrap());
    }

    #[test]
    fn field_paths_cover_nested_and_arrays() {
        let docs = vec![
            doc! { "_id": 1, "driver": { "id": "d1", "name": "x" }, "stops": [ { "zip": "M5V" }, { "zip": "M4C", "eta": 1 } ] },
            doc! { "_id": 2, "tenant": "t1", "tags": ["a", "b"] },
        ];
        assert_eq!(
            field_paths(&docs),
            [
                "_id",
                "driver",
                "driver.id",
                "driver.name",
                "stops",
                "stops.zip",
                "stops.eta",
                "tenant",
                "tags"
            ]
        );
    }

    #[test]
    fn sorted_paths_put_id_first_and_keep_nested_with_their_root() {
        let paths = ["email", "address", "_id", "name", "address.city"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            sorted_paths(paths),
            ["_id", "email", "address", "address.city", "name"]
        );
    }
}
