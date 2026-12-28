//! Plume — moteur de collaboration temps réel.
//!
//! Le document est un CRDT (bibliothèque Rust `yrs`, la version native de Yjs).
//! Chaque salle garde son propre document en mémoire, persisté en binaire sur
//! disque. Le protocole WebSocket est binaire : 1 octet de type + charge utile.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    body::{Body, Bytes},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path as AxPath, Query, Request, State,
    },
    http::{header, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tower_http::{
    compression::CompressionLayer,
    services::{ServeDir, ServeFile},
    trace::TraceLayer,
};
use yrs::{
    block::ClientID,
    sync::awareness::{Awareness, AwarenessUpdate, AwarenessUpdateEntry},
    types::GetString,
    updates::{decoder::Decode, encoder::Encode},
    Doc, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update, WriteTxn,
};

/// Message serveur/client : état complet du document (update Yjs v1).
const TAG_STATE: u8 = 0x00;
/// Message serveur/client : mise à jour incrémentale (update Yjs v1).
const TAG_UPDATE: u8 = 0x01;
/// Message serveur/client : mise à jour de présence / curseurs (awareness).
const TAG_AWARENESS: u8 = 0x02;

const MAX_SNAPSHOTS: usize = 80;
const AUTOSAVE_INTERVAL: Duration = Duration::from_secs(2);
const AUTOSNAPSHOT_INTERVAL: Duration = Duration::from_secs(5 * 60);

type PeerId = u64;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn doc_options() -> Options {
    // Indispensable : le client JS (CodeMirror/Yjs) compte en unités UTF-16.
    Options {
        offset_kind: OffsetKind::Utf16,
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// Métadonnées
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Default)]
struct SnapshotMeta {
    id: String,
    label: String,
    at: i64,
    chars: usize,
    words: usize,
}

#[derive(Serialize, Deserialize, Clone)]
struct RoomMeta {
    id: String,
    title: String,
    created_at: i64,
    updated_at: i64,
    chars: usize,
    words: usize,
    #[serde(default)]
    history: Vec<SnapshotMeta>,
}

impl RoomMeta {
    fn new(id: &str, title: &str) -> Self {
        let now = now_ms();
        RoomMeta {
            id: id.to_string(),
            title: title.to_string(),
            created_at: now,
            updated_at: now,
            chars: 0,
            words: 0,
            history: Vec::new(),
        }
    }
}

#[derive(Serialize)]
struct OnlineUser {
    name: String,
    color: String,
}

// ---------------------------------------------------------------------------
// Droits d'accès
// ---------------------------------------------------------------------------

/// Rôle d'une connexion : édition (clé valide) ou lecture seule.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Edit,
    View,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Role::Edit => "edit",
            Role::View => "view",
        }
    }
}

/// Secret d'édition d'une salle. Stocké à part de `meta.json`, car les
/// métadonnées sont envoyées à tous les clients (y compris en lecture seule).
#[derive(Serialize, Deserialize, Clone)]
struct Access {
    edit_key: String,
}

fn new_edit_key() -> String {
    uuid::Uuid::new_v4().simple().to_string().chars().take(20).collect()
}

fn access_path(data: &Path, id: &str) -> PathBuf {
    room_dir(data, id).join("access.json")
}

/// Charge la clé d'édition ; en crée une pour les salles antérieures.
fn load_access(data: &Path, id: &str) -> Access {
    let path = access_path(data, id);
    if let Some(access) = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Access>(&bytes).ok())
    {
        if access.edit_key.len() >= 12 {
            return access;
        }
    }
    let access = Access {
        edit_key: new_edit_key(),
    };
    match save_access(data, id, &access) {
        Ok(()) => tracing::info!("clé d'édition créée pour la salle {id}"),
        Err(err) => tracing::warn!("écriture de la clé d'édition impossible pour {id}: {err}"),
    }
    access
}

/// Écrit la clé d'édition ; crée le dossier de la salle si besoin.
fn save_access(data: &Path, id: &str, access: &Access) -> std::io::Result<()> {
    let bytes = serde_json::to_vec_pretty(access)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::create_dir_all(room_dir(data, id))?;
    write_atomic(&access_path(data, id), &bytes)
}

/// Clé d'édition envoyée par un client HTTP (`x-plume-key`).
fn header_key(headers: &HeaderMap) -> Option<&str> {
    headers.get("x-plume-key").and_then(|v| v.to_str().ok())
}

/// Clés connues du navigateur, pour afficher le bon rôle dans la liste.
fn header_keys(headers: &HeaderMap) -> HashMap<String, String> {
    headers
        .get("x-plume-keys")
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| serde_json::from_str::<HashMap<String, String>>(raw).ok())
        .unwrap_or_default()
}

fn forbidden() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({ "error": "Lecture seule : clé d'édition invalide" })),
    )
        .into_response()
}

// ---------------------------------------------------------------------------
// Salle
// ---------------------------------------------------------------------------

struct Peer {
    tx: tokio::sync::mpsc::UnboundedSender<Message>,
    name: String,
    color: String,
    /// Clients Yjs (awareness) annoncés par cette connexion.
    clients: HashMap<u64, u32>,
    last_seen: Instant,
}

struct Room {
    id: String,
    doc: Doc,
    awareness: Mutex<Awareness>,
    peers: Mutex<HashMap<PeerId, Peer>>,
    meta: Mutex<RoomMeta>,
    access: Access,
    dirty: AtomicBool,
}

impl Room {
    fn new(id: String, doc: Doc, meta: RoomMeta, access: Access) -> Arc<Self> {
        let awareness = Awareness::new(doc.clone());
        Arc::new(Room {
            id,
            doc,
            awareness: Mutex::new(awareness),
            peers: Mutex::new(HashMap::new()),
            meta: Mutex::new(meta),
            access,
            dirty: AtomicBool::new(false),
        })
    }

    /// Rôle déduit côté serveur : seule la clé d'édition donne le droit d'écrire.
    fn role_for(&self, key: Option<&str>) -> Role {
        match key {
            Some(k) if !k.is_empty() && k == self.access.edit_key => Role::Edit,
            _ => Role::View,
        }
    }

    fn text(&self) -> String {
        let txn = self.doc.transact();
        txn.get_text("content")
            .map(|t| t.get_string(&txn))
            .unwrap_or_default()
    }

    fn full_state(&self) -> Vec<u8> {
        let txn = self.doc.transact();
        txn.encode_state_as_update_v1(&StateVector::default())
    }

    fn broadcast(&self, except: Option<PeerId>, msg: Message) {
        let peers = self.peers.lock().unwrap();
        for (id, peer) in peers.iter() {
            if Some(*id) != except {
                let _ = peer.tx.send(msg.clone());
            }
        }
    }

    fn broadcast_binary(&self, except: Option<PeerId>, tag: u8, payload: &[u8]) {
        self.broadcast(except, binary_msg(tag, payload));
    }

    fn send_meta(&self) {
        let meta = self.meta.lock().unwrap().clone();
        self.broadcast(None, json_msg(json!({ "type": "meta", "room": meta })));
    }

    fn mark_dirty(&self) {
        self.dirty.store(true, Ordering::SeqCst);
        self.meta.lock().unwrap().updated_at = now_ms();
    }

    fn online_users(&self) -> Vec<OnlineUser> {
        let peers = self.peers.lock().unwrap();
        let mut seen = HashSet::new();
        let mut users = Vec::new();
        for peer in peers.values() {
            if !peer.clients.is_empty() && seen.insert(peer.name.clone()) {
                users.push(OnlineUser {
                    name: peer.name.clone(),
                    color: peer.color.clone(),
                });
            }
        }
        users
    }
}

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

struct App {
    data: PathBuf,
    rooms: Mutex<HashMap<String, Arc<Room>>>,
    http: reqwest::Client,
    /// Serveur llama-server démarré par Plume pour un modèle .gguf (un seul à la fois).
    ai_child: Mutex<Option<ManagedAi>>,
    /// Sérialise les démarrages de llama-server.
    ai_launch_lock: tokio::sync::Mutex<()>,
    /// Dernières lignes de sortie d'erreur du llama-server géré.
    ai_log: Mutex<VecDeque<String>>,
}

fn room_dir(data: &Path, id: &str) -> PathBuf {
    data.join("rooms").join(id)
}

fn valid_room_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(tmp, path)
}

fn persist_room(data: &Path, room: &Room) -> std::io::Result<()> {
    let dir = room_dir(data, &room.id);
    std::fs::create_dir_all(dir.join("snapshots"))?;
    let (bytes, text) = {
        let txn = room.doc.transact();
        // État complet : un encodage relatif au vecteur courant serait vide et viderait la salle au redémarrage.
        let bytes = txn.encode_state_as_update_v1(&StateVector::default());
        let text = txn
            .get_text("content")
            .map(|t| t.get_string(&txn))
            .unwrap_or_default();
        (bytes, text)
    };
    write_atomic(&dir.join("state.yrs"), &bytes)?;
    let meta = {
        let mut meta = room.meta.lock().unwrap();
        meta.chars = text.chars().count();
        meta.words = text.split_whitespace().count();
        meta.clone()
    };
    let json = serde_json::to_vec_pretty(&meta).unwrap_or_default();
    write_atomic(&dir.join("meta.json"), &json)?;
    Ok(())
}

fn create_snapshot(app: &App, room: &Room, label: &str) -> Result<SnapshotMeta, String> {
    let text = room.text();
    let meta_snapshot = SnapshotMeta {
        id: format!("s{}", now_ms()),
        label: if label.trim().is_empty() {
            "Version manuelle".to_string()
        } else {
            label.trim().chars().take(80).collect()
        },
        at: now_ms(),
        chars: text.chars().count(),
        words: text.split_whitespace().count(),
    };
    let dir = room_dir(&app.data, &room.id).join("snapshots");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    write_atomic(&dir.join(format!("{}.txt", meta_snapshot.id)), text.as_bytes())
        .map_err(|e| e.to_string())?;
    let dropped: Vec<SnapshotMeta> = {
        let mut meta = room.meta.lock().unwrap();
        meta.history.push(meta_snapshot.clone());
        let overflow = meta.history.len().saturating_sub(MAX_SNAPSHOTS);
        meta.history.drain(0..overflow).collect()
    };
    for old in dropped {
        let _ = std::fs::remove_file(dir.join(format!("{}.txt", old.id)));
    }
    let _ = persist_room(&app.data, room);
    room.send_meta();
    Ok(meta_snapshot)
}

fn replace_document_text(app: &App, room: &Room, text: &str) -> Result<(), String> {
    {
        let mut txn = room.doc.transact_mut();
        let shared = txn.get_or_insert_text("content");
        let len = shared.len(&txn);
        shared.remove_range(&mut txn, 0, len);
        shared.insert(&mut txn, 0, text);
    }
    room.mark_dirty();
    let full = room.full_state();
    room.broadcast_binary(None, TAG_STATE, &full);
    let _ = persist_room(&app.data, room);
    Ok(())
}

fn apply_client_update(room: &Room, bytes: &[u8]) -> Result<(), String> {
    let update = Update::decode_v1(bytes).map_err(|e| format!("update invalide: {e}"))?;
    {
        let mut txn = room.doc.transact_mut();
        txn.apply_update(update)
            .map_err(|e| format!("update refusé: {e}"))?;
    }
    room.mark_dirty();
    Ok(())
}

fn apply_client_awareness(room: &Room, peer_id: PeerId, bytes: &[u8]) -> Result<(), String> {
    let update = AwarenessUpdate::decode_v1(bytes).map_err(|e| format!("awareness invalide: {e}"))?;
    {
        let mut peers = room.peers.lock().unwrap();
        if let Some(peer) = peers.get_mut(&peer_id) {
            peer.last_seen = Instant::now();
            for (client_id, entry) in update.clients.iter() {
                if entry.json.as_ref() == "null" {
                    peer.clients.remove(&client_id.get());
                    continue;
                }
                peer.clients.insert(client_id.get(), entry.clock);
                if let Ok(value) = serde_json::from_str::<Value>(&entry.json) {
                    if let Some(user) = value.get("user") {
                        if let Some(name) = user.get("name").and_then(|v| v.as_str()) {
                            if !name.trim().is_empty() {
                                peer.name = name.chars().take(40).collect();
                            }
                        }
                        if let Some(color) = user.get("color").and_then(|v| v.as_str()) {
                            peer.color = color.chars().take(24).collect();
                        }
                    }
                }
            }
        }
    }
    let mut awareness = room.awareness.lock().unwrap();
    awareness
        .apply_update(update)
        .map_err(|e| format!("awareness refusé: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Persistance au démarrage
// ---------------------------------------------------------------------------

fn load_rooms(app: &App) {
    let root = app.data.join("rooms");
    let Ok(entries) = std::fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let Some(id) = entry.file_name().to_str().map(|s| s.to_string()) else {
            continue;
        };
        if !valid_room_id(&id) {
            continue;
        }
        let dir = entry.path();
        let meta: RoomMeta = std::fs::read(dir.join("meta.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_else(|| RoomMeta::new(&id, "Sans titre"));
        let doc = Doc::with_options(doc_options());
        if let Ok(bytes) = std::fs::read(dir.join("state.yrs")) {
            if let Ok(update) = Update::decode_v1(&bytes) {
                let mut txn = doc.transact_mut();
                let _ = txn.apply_update(update);
            }
        }
        let access = load_access(&app.data, &id);
        let room = Room::new(id.clone(), doc, meta, access);
        app.rooms.lock().unwrap().insert(id, room);
    }
}

// ---------------------------------------------------------------------------
// Extraction des handlers
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct CreateRoomReq {
    #[serde(default)]
    title: Option<String>,
}

#[derive(Deserialize)]
struct RenameReq {
    title: String,
}

#[derive(Deserialize)]
struct SnapshotReq {
    #[serde(default)]
    label: Option<String>,
}

#[derive(Deserialize)]
struct WsQuery {
    room: String,
    #[serde(default)]
    key: Option<String>,
}

fn new_room_id() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    raw.chars().take(8).collect()
}

fn binary_msg(tag: u8, payload: &[u8]) -> Message {
    let mut buf = Vec::with_capacity(payload.len() + 1);
    buf.push(tag);
    buf.extend_from_slice(payload);
    Message::Binary(buf.into())
}

fn json_msg(value: Value) -> Message {
    Message::Text(value.to_string().into())
}

fn room_json(room: &Room, role: Role) -> Value {
    let meta = room.meta.lock().unwrap().clone();
    let users = room.online_users();
    let excerpt = if room.peers.lock().unwrap().is_empty() {
        String::new()
    } else {
        room.text().lines().next().unwrap_or("").chars().take(120).collect()
    };
    json!({
        "room": meta,
        "role": role.as_str(),
        "online": users,
        "peers": room.peers.lock().unwrap().len(),
        "excerpt": excerpt,
    })
}

// ---------------------------------------------------------------------------
// Handlers HTTP
// ---------------------------------------------------------------------------

async fn api_health() -> impl IntoResponse {
    Json(json!({ "ok": true, "engine": "rust+yrs", "time": now_ms() }))
}

/// Serveur public : la liste des salles ne montre que celles dont le navigateur
/// connaît la clé d'édition. Les autres restent accessibles par leur lien.
fn unlisted_rooms() -> bool {
    std::env::var("PLUME_UNLISTED_ROOMS")
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false)
}

async fn api_rooms(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let keys = header_keys(&headers);
    let unlisted = unlisted_rooms();
    let rooms: Vec<Value> = {
        let map = app.rooms.lock().unwrap();
        let mut list: Vec<Value> = map
            .values()
            .filter_map(|room| {
                let key = keys.get(&room.id).map(|k| k.as_str());
                if unlisted && !matches!(room.role_for(key), Role::Edit) {
                    return None;
                }
                Some(room_json(room, room.role_for(key)))
            })
            .collect();
        list.sort_by_key(|v| {
            -v.get("room")
                .and_then(|r| r.get("updated_at"))
                .and_then(|t| t.as_i64())
                .unwrap_or(0)
        });
        list
    };
    Json(json!({ "rooms": rooms })).into_response()
}

async fn api_create_room(
    State(app): State<Arc<App>>,
    Json(req): Json<CreateRoomReq>,
) -> Response {
    let id = new_room_id();
    let title = req
        .title
        .map(|t| t.trim().chars().take(80).collect::<String>())
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| "Sans titre".to_string());
    let doc = Doc::with_options(doc_options());
    let edit_key = new_edit_key();
    let access = Access {
        edit_key: edit_key.clone(),
    };
    if let Err(err) = save_access(&app.data, &id, &access) {
        tracing::warn!("écriture de la clé d'édition impossible pour {id}: {err}");
    }
    let room = Room::new(id.clone(), doc, RoomMeta::new(&id, &title), access);
    app.rooms
        .lock()
        .unwrap()
        .insert(id.clone(), room.clone());
    let _ = create_snapshot(&app, &room, "Création");
    let _ = persist_room(&app.data, &room);
    // La clé d'édition n'est renvoyée qu'au créateur, une seule fois.
    let mut body = room_json(&room, Role::Edit);
    body["key"] = json!(edit_key);
    (StatusCode::CREATED, Json(body)).into_response()
}

async fn api_room(
    State(app): State<Arc<App>>,
    AxPath(id): AxPath<String>,
    headers: HeaderMap,
) -> Response {
    match app.rooms.lock().unwrap().get(&id).cloned() {
        Some(room) => {
            let role = room.role_for(header_key(&headers));
            Json(room_json(&room, role)).into_response()
        }
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response(),
    }
}

async fn api_rename_room(
    State(app): State<Arc<App>>,
    AxPath(id): AxPath<String>,
    headers: HeaderMap,
    Json(req): Json<RenameReq>,
) -> Response {
    let Some(room) = app.rooms.lock().unwrap().get(&id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response();
    };
    if room.role_for(header_key(&headers)) != Role::Edit {
        return forbidden();
    }
    {
        let mut meta = room.meta.lock().unwrap();
        let title = req.title.trim().chars().take(80).collect::<String>();
        meta.title = if title.is_empty() { "Sans titre".to_string() } else { title };
    }
    let _ = persist_room(&app.data, &room);
    room.send_meta();
    let role = room.role_for(header_key(&headers));
    Json(room_json(&room, role)).into_response()
}

async fn api_export(State(app): State<Arc<App>>, AxPath(id): AxPath<String>) -> Response {
    let Some(room) = app.rooms.lock().unwrap().get(&id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response();
    };
    let text = room.text();
    let title = room.meta.lock().unwrap().title.clone();
    let filename: String = title
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let body = format!("<!-- {} · Plume -->\n\n{}", title, text);
    (
        [
            (header::CONTENT_TYPE, "text/markdown; charset=utf-8".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{}.md\"", filename.trim_matches('-')),
            ),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
        body,
    )
        .into_response()
}

async fn api_history(State(app): State<Arc<App>>, AxPath(id): AxPath<String>) -> Response {
    let Some(room) = app.rooms.lock().unwrap().get(&id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response();
    };
    let meta = room.meta.lock().unwrap().clone();
    Json(json!({ "history": meta.history, "room": meta })).into_response()
}

async fn api_create_snapshot(
    State(app): State<Arc<App>>,
    AxPath(id): AxPath<String>,
    headers: HeaderMap,
    Json(req): Json<SnapshotReq>,
) -> Response {
    let Some(room) = app.rooms.lock().unwrap().get(&id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response();
    };
    if room.role_for(header_key(&headers)) != Role::Edit {
        return forbidden();
    }
    match create_snapshot(&app, &room, req.label.as_deref().unwrap_or("Version manuelle")) {
        Ok(snap) => Json(json!({ "snapshot": snap })).into_response(),
        Err(err) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": err }))).into_response(),
    }
}

async fn api_snapshot(
    State(app): State<Arc<App>>,
    AxPath((id, sid)): AxPath<(String, String)>,
) -> Response {
    let Some(room) = app.rooms.lock().unwrap().get(&id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response();
    };
    if !valid_room_id(&sid) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Identifiant invalide" }))).into_response();
    }
    let path = room_dir(&app.data, &id).join("snapshots").join(format!("{sid}.txt"));
    let Ok(text) = std::fs::read_to_string(&path) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Version introuvable" }))).into_response();
    };
    let snapshot = room
        .meta
        .lock()
        .unwrap()
        .history
        .iter()
        .find(|s| s.id == sid)
        .cloned();
    Json(json!({ "snapshot": snapshot, "text": text })).into_response()
}

async fn api_restore(
    State(app): State<Arc<App>>,
    AxPath((id, sid)): AxPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let Some(room) = app.rooms.lock().unwrap().get(&id).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response();
    };
    if room.role_for(header_key(&headers)) != Role::Edit {
        return forbidden();
    }
    if !valid_room_id(&sid) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Identifiant invalide" }))).into_response();
    }
    let path = room_dir(&app.data, &id).join("snapshots").join(format!("{sid}.txt"));
    let Ok(text) = std::fs::read_to_string(&path) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Version introuvable" }))).into_response();
    };
    // Une version de sécurité est prise avant d'écraser le contenu courant.
    let _ = create_snapshot(&app, &room, "Avant restauration");
    if let Err(err) = replace_document_text(&app, &room, &text) {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": err }))).into_response();
    }
    Json(json!({ "ok": true })).into_response()
}

// ---------------------------------------------------------------------------
// Assistant local (llama.cpp, API compatible OpenAI)
// ---------------------------------------------------------------------------

const DEFAULT_AI_ENDPOINT: &str = "http://127.0.0.1:8080";
const AI_MAX_INPUT_CHARS: usize = 80_000;
const AI_DISABLED_MESSAGE: &str = "Assistant IA désactivé sur ce serveur.";
const AI_FORBIDDEN_MESSAGE: &str = "Adresse de serveur IA non autorisée sur ce serveur.";

/// Liste blanche optionnelle des serveurs IA (déploiement public), lue une fois au démarrage.
/// Absente : comportement local habituel, toute adresse http(s) du client est acceptée.
/// Présente : seules les adresses listées sont sondées et jointes.
/// Vide, « off », « none » ou « disabled » : assistant IA coupé.
fn ai_allowed_endpoints() -> Option<Vec<String>> {
    static ALLOWED: std::sync::OnceLock<Option<Vec<String>>> = std::sync::OnceLock::new();
    ALLOWED
        .get_or_init(|| {
            std::env::var("AI_ALLOWED_ENDPOINTS").ok().map(|raw| {
                let value = raw.trim();
                if value.is_empty()
                    || value.eq_ignore_ascii_case("off")
                    || value.eq_ignore_ascii_case("none")
                    || value.eq_ignore_ascii_case("disabled")
                {
                    return Vec::new();
                }
                let mut list: Vec<String> = Vec::new();
                for part in value.split(',') {
                    if let Ok(endpoint) = normalize_ai_endpoint(part) {
                        if !list.contains(&endpoint) {
                            list.push(endpoint);
                        }
                    }
                }
                list
            })
        })
        .clone()
}

fn ai_remote_disabled() -> bool {
    matches!(ai_allowed_endpoints(), Some(list) if list.is_empty())
}

fn default_ai_endpoint() -> String {
    let default = std::env::var("LLAMA_URL")
        .ok()
        .and_then(|raw| normalize_ai_endpoint(&raw).ok())
        .unwrap_or_else(|| DEFAULT_AI_ENDPOINT.to_string());
    // Déploiement public : le serveur par défaut doit être dans la liste blanche.
    match ai_allowed_endpoints() {
        Some(list) if !list.is_empty() && !list.contains(&default) => list[0].clone(),
        _ => default,
    }
}

fn default_ai_model() -> String {
    std::env::var("LLAMA_MODEL")
        .map(|m| m.trim().to_string())
        .unwrap_or_default()
}

/// Nettoie l'adresse fournie par le client : http(s) uniquement, sans `/chat/completions`
/// ni `/v1` final. Les adresses déjà versionnées (`…/v1beta/openai`) sont gardées telles quelles.
fn normalize_ai_endpoint(raw: &str) -> Result<String, String> {
    let mut value = raw.trim().trim_end_matches('/').to_string();
    if value.is_empty() {
        return Err("Adresse vide".to_string());
    }
    if !(value.starts_with("http://") || value.starts_with("https://")) {
        return Err("L’adresse doit commencer par http:// ou https://".to_string());
    }
    if value.len() > 300 {
        return Err("Adresse trop longue".to_string());
    }
    if value.to_ascii_lowercase().ends_with("/chat/completions") {
        value.truncate(value.len() - "/chat/completions".len());
        value = value.trim_end_matches('/').to_string();
    }
    if value.to_ascii_lowercase().ends_with("/v1") {
        value.truncate(value.len() - 3);
        value = value.trim_end_matches('/').to_string();
    }
    Ok(value)
}

/// Vrai si l’adresse vise la machine locale (llama.cpp, Ollama, LM Studio…),
/// par opposition à un fournisseur en ligne (Freebuff, OpenAI, OpenRouter…).
fn ai_is_local(endpoint: &str) -> bool {
    let rest = endpoint
        .strip_prefix("http://")
        .or_else(|| endpoint.strip_prefix("https://"))
        .unwrap_or(endpoint);
    let authority = rest.split('/').next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    let host = match host.strip_prefix('[') {
        Some(bracketed) => bracketed.split(']').next().unwrap_or(""),
        None => host.split(':').next().unwrap_or(""),
    };
    let host = host.to_ascii_lowercase();
    host == "localhost"
        || host == "::1"
        || host == "0.0.0.0"
        || host.starts_with("127.")
        || host.ends_with(".localhost")
}

/// URL d’un point d’entrée OpenAI (`/models`, `/chat/completions`) sur l’adresse
/// du serveur. Un `/v1` final a été retiré à la normalisation et remis ici, sauf
/// pour une adresse déjà versionnée par le fournisseur (Gemini :
/// `…/v1beta/openai`) ; une adresse en `/openai` (Groq) reçoit `/v1`.
fn ai_upstream_url(endpoint: &str, path: &str) -> String {
    let base = endpoint.trim_end_matches('/');
    let lower = base.to_ascii_lowercase();
    if lower.ends_with("/v1") || lower.ends_with("/v1beta/openai") {
        format!("{base}{path}")
    } else {
        format!("{base}/v1{path}")
    }
}

/// Clé API d’un fournisseur en ligne, envoyée par le client dans l’en-tête
/// `x-plume-ai-key`. Jamais journalisée, jamais stockée côté serveur.
fn ai_key_from_headers(headers: &HeaderMap) -> Result<Option<String>, String> {
    let Some(value) = headers.get("x-plume-ai-key") else {
        return Ok(None);
    };
    let key = value
        .to_str()
        .map_err(|_| "Clé API invalide".to_string())?
        .trim();
    if key.is_empty() {
        return Ok(None);
    }
    if key.chars().count() > 400 {
        return Err("Clé API trop longue (400 caractères au plus)".to_string());
    }
    Ok(Some(key.to_string()))
}

fn ai_with_key(req: reqwest::RequestBuilder, key: Option<&str>) -> reqwest::RequestBuilder {
    match key {
        Some(key) => req.bearer_auth(key),
        None => req,
    }
}

fn resolve_ai_endpoint(app: &App, input: Option<&str>) -> Result<String, String> {
    let allowed = ai_allowed_endpoints();
    if matches!(&allowed, Some(list) if list.is_empty()) {
        return Err(AI_DISABLED_MESSAGE.to_string());
    }
    let endpoint = match input.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => normalize_ai_endpoint(raw)?,
        None => default_ai_endpoint(),
    };
    // Le serveur llama-server lancé par Plume lui-même est toujours autorisé.
    let managed = app
        .ai_child
        .lock()
        .unwrap()
        .as_ref()
        .map(|server| server.endpoint.clone());
    match allowed {
        Some(list) if !list.contains(&endpoint) && managed.as_deref() != Some(endpoint.as_str()) => {
            Err(AI_FORBIDDEN_MESSAGE.to_string())
        }
        _ => Ok(endpoint),
    }
}

fn ai_error_text(err: &reqwest::Error, endpoint: &str) -> String {
    let local = ai_is_local(endpoint);
    if err.is_connect() {
        if local {
            "Connexion refusée : démarrez llama.cpp (llama-server) ou vérifiez l’adresse.".to_string()
        } else {
            "Connexion au serveur IA impossible : vérifiez l’adresse et la connexion Internet.".to_string()
        }
    } else if err.is_timeout() {
        if local {
            "Le serveur local n’a pas répondu à temps.".to_string()
        } else {
            "Le serveur IA n’a pas répondu à temps.".to_string()
        }
    } else {
        format!("Serveur IA injoignable : {err}")
    }
}

/// Message d’erreur lisible pour une réponse HTTP en échec du serveur IA.
fn ai_upstream_error(status: StatusCode, detail: &str, has_key: bool) -> String {
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        if has_key {
            format!(
                "Clé API refusée (HTTP {}). Vérifiez la clé dans Réglages → Connexion.",
                status.as_u16()
            )
        } else {
            format!(
                "Ce serveur IA demande une clé API (HTTP {}). Ajoutez-la dans Réglages → Connexion.",
                status.as_u16()
            )
        }
    } else if detail.is_empty() {
        format!("Le serveur IA a refusé la requête : HTTP {}", status.as_u16())
    } else {
        format!("Le serveur IA a refusé la requête : {detail}")
    }
}

/// Message d’erreur d’un corps JSON de fournisseur (`error.message` ou `error`).
fn ai_error_detail(value: &Value) -> String {
    value
        .get("error")
        .and_then(|e| e.get("message").or(Some(e)))
        .and_then(Value::as_str)
        .or_else(|| value.get("message").and_then(Value::as_str))
        .map(|s| s.chars().take(200).collect::<String>())
        .unwrap_or_default()
}

fn ai_http_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

#[derive(Deserialize, Default)]
struct AiEndpointReq {
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Deserialize, Serialize, Clone)]
struct AiMessage {
    role: String,
    content: String,
}

#[derive(Deserialize)]
struct AiChatReq {
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    model: Option<String>,
    messages: Vec<AiMessage>,
    #[serde(default)]
    temperature: Option<f32>,
    #[serde(default)]
    max_tokens: Option<u32>,
    /// Réponse au fil de l'eau (SSE) au lieu d'un JSON unique.
    #[serde(default)]
    stream: bool,
}

/// Extrait les identifiants de modèles d'une réponse JSON : format OpenAI
/// (`data[].id`), Ollama (`models[].name`) ou llama.cpp (`models[].name`).
fn ai_push_model(out: &mut Vec<String>, raw: &str) {
    let id = raw.trim();
    if !id.is_empty() && !out.iter().any(|m| m == id) {
        out.push(id.to_string());
    }
}

fn ai_models_from_value(value: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for key in ["data", "models"] {
        if let Some(items) = value.get(key).and_then(Value::as_array) {
            for item in items {
                let id = item
                    .as_str()
                    .or_else(|| item.get("id").and_then(Value::as_str))
                    .or_else(|| item.get("name").and_then(Value::as_str))
                    .or_else(|| item.get("model").and_then(Value::as_str));
                if let Some(id) = id {
                    ai_push_model(&mut out, id);
                }
            }
        }
    }
    if out.is_empty() {
        if let Some(id) = value.get("model").and_then(Value::as_str) {
            ai_push_model(&mut out, id);
        }
    }
    out
}

async fn ai_get_ok_json(
    http: &reqwest::Client,
    url: &str,
    key: Option<&str>,
    timeout: Duration,
) -> Result<Value, ()> {
    let res = ai_with_key(http.get(url), key)
        .timeout(timeout)
        .send()
        .await
        .map_err(|_| ())?;
    if !res.status().is_success() {
        return Err(());
    }
    res.json::<Value>().await.map_err(|_| ())
}

/// Liste les modèles d'un serveur : API OpenAI (`/v1/models`) d'abord, puis,
/// pour un serveur local seulement, Ollama (`/api/tags`) et llama.cpp (`/props`).
async fn ai_fetch_models(
    http: &reqwest::Client,
    endpoint: &str,
    key: Option<&str>,
    timeout: Duration,
) -> Result<Vec<String>, String> {
    let res = ai_with_key(http.get(ai_upstream_url(endpoint, "/models")), key)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| ai_error_text(&e, endpoint))?;
    let mut first_error: Option<String> = None;
    if res.status().is_success() {
        match res.json::<Value>().await {
            Ok(value) => {
                let models = ai_models_from_value(&value);
                if !models.is_empty() {
                    return Ok(models);
                }
            }
            Err(err) => first_error = Some(format!("Réponse /v1/models illisible : {err}")),
        }
    } else {
        let status = res.status();
        let value: Value = res.json().await.unwrap_or(Value::Null);
        first_error = Some(ai_upstream_error(status, &ai_error_detail(&value), key.is_some()));
    }
    if !ai_is_local(endpoint) {
        return match first_error {
            Some(err) => Err(err),
            None => Ok(Vec::new()),
        };
    }
    let fallback = timeout.min(Duration::from_millis(800));
    if let Ok(tags) = ai_get_ok_json(http, &format!("{endpoint}/api/tags"), key, fallback).await {
        let models = ai_models_from_value(&tags);
        if !models.is_empty() {
            return Ok(models);
        }
    }
    if let Ok(props) = ai_get_ok_json(http, &format!("{endpoint}/props"), key, fallback).await {
        let mut models: Vec<String> = Vec::new();
        for key_name in ["model_path", "model_alias"] {
            if let Some(path) = props
                .get(key_name)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|p| !p.is_empty())
            {
                if !models.iter().any(|m| m == path) {
                    models.push(path.to_string());
                }
            }
        }
        if !models.is_empty() {
            return Ok(models);
        }
    }
    match first_error {
        Some(err) => Err(err),
        None => Ok(Vec::new()),
    }
}

/// Retire un éventuel bloc de raisonnement `...` des modèles thinking.
fn strip_reasoning(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("<think>") {
        out.push_str(&rest[..start]);
        match rest[start..].find("</think>") {
            Some(end) => rest = &rest[start + end + "</think>".len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// Appel de génération vers un serveur compatible OpenAI (llama.cpp ou en ligne).
/// Renvoie (contenu, usage).
async fn ai_complete(
    http: &reqwest::Client,
    endpoint: &str,
    key: Option<&str>,
    model: &str,
    messages: &[AiMessage],
    temperature: f32,
    max_tokens: u32,
    timeout: Duration,
) -> Result<(String, Value), String> {
    let local = ai_is_local(endpoint);
    let mut body = json!({
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": false,
        "cache_prompt": true,
    });
    // `cache_prompt` est propre à llama.cpp : les fournisseurs en ligne stricts
    // peuvent refuser un champ inconnu.
    if !local {
        if let Some(obj) = body.as_object_mut() {
            obj.remove("cache_prompt");
        }
    }
    let res = ai_with_key(
        http.post(ai_upstream_url(endpoint, "/chat/completions")),
        key,
    )
    .timeout(timeout)
    .json(&body)
    .send()
    .await
    .map_err(|e| ai_error_text(&e, endpoint))?;
    let status = res.status();
    // Lire le corps en texte : un amont en panne renvoie souvent du HTML ou du texte brut.
    let text = res
        .text()
        .await
        .map_err(|e| format!("Réponse du serveur IA illisible : {e}"))?;
    if !status.is_success() {
        let detail = serde_json::from_str::<Value>(&text)
            .map(|value| ai_error_detail(&value))
            .unwrap_or_default();
        return Err(ai_upstream_error(status, &detail, key.is_some()));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Réponse du serveur IA illisible : {e}"))?;
    let choice = value
        .get("choices")
        .and_then(|c| c.get(0))
        .cloned()
        .unwrap_or(Value::Null);
    let raw = choice
        .pointer("/message/content")
        .and_then(|c| c.as_str())
        .or_else(|| choice.get("text").and_then(|c| c.as_str()))
        .unwrap_or("");
    let content = strip_reasoning(raw);
    Ok((content, value.get("usage").cloned().unwrap_or(Value::Null)))
}

async fn api_ai_status(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<AiEndpointReq>,
) -> Response {
    if ai_remote_disabled() {
        return Json(json!({
            "available": false,
            "endpoint": "",
            "model": "",
            "models": [],
            "latency_ms": 0,
            "error": AI_DISABLED_MESSAGE,
            "default_endpoint": "",
            "default_model": "",
        }))
        .into_response();
    }
    let endpoint = match resolve_ai_endpoint(&app, query.endpoint.as_deref()) {
        Ok(e) => e,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    let key = match ai_key_from_headers(&headers) {
        Ok(key) => key,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    let started = Instant::now();
    let local = ai_is_local(&endpoint);
    let short = if local {
        Duration::from_millis(2500)
    } else {
        Duration::from_secs(8)
    };
    // `/health` n’existe que sur llama.cpp : inutile d’interroger un fournisseur en ligne.
    let health_ok = if local {
        match ai_with_key(app.http.get(format!("{endpoint}/health")), key.as_deref())
            .timeout(short)
            .send()
            .await
        {
            Ok(res) => res.status().is_success(),
            Err(_) => false,
        }
    } else {
        false
    };
    let models = match ai_fetch_models(&app.http, &endpoint, key.as_deref(), short).await {
        Ok(list) => list,
        Err(err) => {
            return Json(json!({
                "available": false,
                "endpoint": endpoint,
                "model": "",
                "models": [],
                "latency_ms": started.elapsed().as_millis() as u64,
                "error": err,
                "default_endpoint": default_ai_endpoint(),
                "default_model": default_ai_model(),
            }))
            .into_response();
        }
    };
    let wanted = query
        .model
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(default_ai_model);
    let selected = if !wanted.is_empty() && (models.is_empty() || models.iter().any(|m| m == &wanted)) {
        wanted
    } else {
        models.first().cloned().unwrap_or_default()
    };
    let available = health_ok || !models.is_empty();
    let error = if !available {
        Some("Le serveur répond mais aucun modèle n’est chargé.".to_string())
    } else if models.is_empty() {
        Some("Aucun modèle disponible sur ce serveur.".to_string())
    } else {
        None
    };
    Json(json!({
        "available": available,
        "endpoint": endpoint,
        "model": selected,
        "models": models,
        "latency_ms": started.elapsed().as_millis() as u64,
        "error": error,
        "default_endpoint": default_ai_endpoint(),
        "default_model": default_ai_model(),
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
struct AiDiscoverReq {
    #[serde(default)]
    endpoint: Option<String>,
}

/// Ports locaux usuels des serveurs compatibles OpenAI (LM Studio, Ollama, vLLM,
/// KoboldCpp, Jan, GPT4All, text-generation-webui, 2e llama.cpp).
const AI_LOCAL_PORTS: &[&str] = &[
    "http://127.0.0.1:8081",
    "http://127.0.0.1:1234",
    "http://127.0.0.1:11434",
    "http://127.0.0.1:8000",
    "http://127.0.0.1:5001",
    "http://127.0.0.1:1337",
    "http://127.0.0.1:4891",
    "http://127.0.0.1:5000",
];

/// Adresses sondées par la détection automatique : serveur par défaut, adresse
/// personnalisée, puis ports locaux usuels (ou la liste de `LLAMA_CANDIDATES`).
fn ai_candidates(custom: Option<&str>) -> Vec<String> {
    // Liste blanche active : on ne sonde que les adresses autorisées.
    if let Some(list) = ai_allowed_endpoints() {
        return list;
    }
    let mut list: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        if let Ok(endpoint) = normalize_ai_endpoint(raw) {
            if !list.contains(&endpoint) {
                list.push(endpoint);
            }
        }
    };
    push(&default_ai_endpoint());
    if let Some(endpoint) = custom {
        push(endpoint);
    }
    match std::env::var("LLAMA_CANDIDATES") {
        Ok(raw) if !raw.trim().is_empty() => {
            for part in raw.split(',') {
                push(part);
            }
        }
        _ => {
            for endpoint in AI_LOCAL_PORTS {
                push(endpoint);
            }
        }
    }
    list
}

/// Détection automatique : sonde les adresses locales en parallèle et renvoie
/// les serveurs qui exposent au moins un modèle.
async fn api_ai_discover(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<AiDiscoverReq>,
) -> Response {
    if ai_remote_disabled() {
        return Json(json!({
            "servers": [],
            "scanned": 0,
            "ai_disabled": true,
            "default_endpoint": "",
            "default_model": "",
            "folder_enabled": false,
            "models_dir": "",
            "can_launch": false,
            "managed_endpoint": "",
        }))
        .into_response();
    }
    let custom = query
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(raw) = custom {
        if let Err(err) = normalize_ai_endpoint(raw) {
            return ai_http_error(StatusCode::BAD_REQUEST, err);
        }
    }
    // Liste blanche active : ai_candidates ignore l'adresse personnalisée non autorisée
    // et ne sonde que les adresses autorisées ; la découverte reste utilisable.
    let mut candidates = ai_candidates(custom);
    // Le llama-server lancé par Plume (modèle .gguf d'un dossier) est sondé aussi.
    if let Some(endpoint) = app
        .ai_child
        .lock()
        .unwrap()
        .as_ref()
        .map(|server| server.endpoint.clone())
    {
        if !candidates.contains(&endpoint) {
            candidates.push(endpoint);
        }
    }
    let key = match ai_key_from_headers(&headers) {
        Ok(key) => key,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    let scanned = candidates.len();
    let probes = candidates.into_iter().map(|endpoint| {
        let http = app.http.clone();
        let key = key.clone();
        async move {
            let started = Instant::now();
            let timeout = if ai_is_local(&endpoint) {
                Duration::from_millis(1500)
            } else {
                Duration::from_secs(5)
            };
            match ai_fetch_models(&http, &endpoint, key.as_deref(), timeout).await {
                Ok(models) if !models.is_empty() => Some(json!({
                    "endpoint": endpoint,
                    "models": models,
                    "latency_ms": started.elapsed().as_millis() as u64,
                })),
                _ => None,
            }
        }
    });
    let servers: Vec<Value> = futures_util::future::join_all(probes)
        .await
        .into_iter()
        .flatten()
        .collect();
    Json(json!({
        "servers": servers,
        "scanned": scanned,
        "ai_disabled": false,
        "default_endpoint": default_ai_endpoint(),
        "default_model": default_ai_model(),
        "folder_enabled": ai_folder_enabled(),
        "models_dir": ai_default_models_dir()
            .map(|dir| dir.to_string_lossy().to_string())
            .unwrap_or_default(),
        "can_launch": ai_can_launch(),
        "managed_endpoint": ai_managed_endpoint(&app),
    }))
    .into_response()
}

// ---------------------------------------------------------------------------
// Modèles .gguf d'un dossier et serveur llama-server géré
// ---------------------------------------------------------------------------

const AI_FOLDER_DISABLED_MESSAGE: &str = "Analyse de dossier désactivée sur ce serveur.";
const AI_LAUNCH_DISABLED_MESSAGE: &str = "Démarrage de modèle désactivé sur ce serveur.";
const AI_SCAN_MAX_DEPTH: usize = 7;
const AI_SCAN_MAX_MODELS: usize = 300;
const AI_SCAN_MAX_ENTRIES: usize = 20000;

/// Serveur llama-server démarré par Plume pour un modèle .gguf choisi.
struct ManagedAi {
    child: std::process::Child,
    endpoint: String,
}

/// Arrête le llama-server géré quand Plume le remplace ou s'arrête.
impl Drop for ManagedAi {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Tue l'enfant si le démarrage échoue ou si la requête est interrompue avant la fin.
struct ChildGuard(Option<std::process::Child>);

impl ChildGuard {
    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        match self.0.as_mut() {
            Some(child) => child.try_wait(),
            None => Ok(None),
        }
    }

    fn take_stderr(&mut self) -> Option<std::process::ChildStderr> {
        self.0.as_mut().and_then(|child| child.stderr.take())
    }

    fn disarm(mut self) -> Option<std::process::Child> {
        self.0.take()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Dossiers personnels candidats, par priorité : HOME, USERPROFILE, HOMEDRIVE+HOMEPATH.
/// Sous Windows, HOME peut venir de Git Bash (`/c/Users/nom`) et ne pas désigner un
/// dossier valable pour le binaire natif : les candidats suivants restent essayés.
fn home_dirs() -> Vec<PathBuf> {
    let mut homes: Vec<PathBuf> = Vec::new();
    for var in ["HOME", "USERPROFILE"] {
        if let Ok(home) = std::env::var(var) {
            let home = home.trim();
            if !home.is_empty() {
                homes.push(PathBuf::from(home));
            }
        }
    }
    match (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        (Ok(drive), Ok(path)) if !drive.trim().is_empty() && !path.trim().is_empty() => {
            homes.push(PathBuf::from(format!("{}{}", drive.trim(), path.trim())));
        }
        _ => {}
    }
    homes
}

fn expand_home(raw: &str) -> PathBuf {
    let rest = if raw == "~" {
        Some("")
    } else {
        raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\"))
    };
    if let Some(rest) = rest {
        if let Some(home) = home_dirs().into_iter().find(|home| home.is_dir()) {
            return if rest.is_empty() { home } else { home.join(rest) };
        }
    }
    PathBuf::from(raw)
}

/// `canonicalize` renvoie `\\?\C:\...` sous Windows : on retire ce préfixe pour
/// garder des chemins lisibles (affichage, client, llama-server).
fn clean_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    let Some(rest) = text.strip_prefix(r"\\?\") else {
        return path;
    };
    match rest.strip_prefix("UNC\\") {
        Some(unc) => PathBuf::from(format!(r"\\{unc}")),
        None => PathBuf::from(rest.to_string()),
    }
}

fn canonical_clean(path: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(path).ok().map(clean_path)
}

/// Dossier de modèles .gguf imposé par le serveur (variable AI_MODELS_DIR).
fn ai_models_dir_env() -> Option<PathBuf> {
    std::env::var("AI_MODELS_DIR")
        .ok()
        .map(|raw| raw.trim().to_string())
        .filter(|raw| !raw.is_empty())
        .map(|raw| expand_home(&raw))
}

/// Dossiers de modèles .gguf trouvés sans configuration, en mode local seulement.
/// Les modèles du cache Hugging Face sont rangés dans
/// `<hub>/models--<auteur>--<dépôt>/snapshots/<commit>/<nom>.gguf` ; sous Windows,
/// `<hub>` vaut `C:\Users\<nom>\.cache\huggingface\hub` par défaut.
fn ai_default_model_dirs() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    for var in ["HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"] {
        if let Ok(raw) = std::env::var(var) {
            let raw = raw.trim();
            if !raw.is_empty() {
                candidates.push(expand_home(raw));
            }
        }
    }
    if let Ok(raw) = std::env::var("HF_HOME") {
        let raw = raw.trim();
        if !raw.is_empty() {
            candidates.push(expand_home(raw).join("hub"));
        }
    }
    if let Ok(raw) = std::env::var("XDG_CACHE_HOME") {
        let raw = raw.trim();
        if !raw.is_empty() {
            candidates.push(expand_home(raw).join("huggingface").join("hub"));
        }
    }
    for home in home_dirs() {
        candidates.push(home.join(".cache").join("huggingface").join("hub"));
    }
    if let Ok(raw) = std::env::var("LOCALAPPDATA") {
        let raw = raw.trim();
        if !raw.is_empty() {
            candidates.push(PathBuf::from(raw).join("huggingface").join("hub"));
        }
    }
    let mut dirs: Vec<PathBuf> = Vec::new();
    for candidate in candidates {
        let Some(real) = canonical_clean(&candidate) else {
            continue;
        };
        if real.is_dir() && !dirs.contains(&real) {
            dirs.push(real);
        }
    }
    dirs
}

/// Dossier .gguf proposé au client : AI_MODELS_DIR, sinon en mode local le premier
/// dossier de modèles trouvé (le cache Hugging Face en général).
fn ai_default_models_dir() -> Option<PathBuf> {
    if let Some(dir) = ai_models_dir_env() {
        return Some(dir);
    }
    if ai_allowed_endpoints().is_some() {
        return None;
    }
    ai_default_model_dirs().into_iter().next()
}

/// Racine autorisée pour lire les .gguf quand une liste blanche est active.
fn ai_models_root() -> Option<PathBuf> {
    canonical_clean(&ai_models_dir_env()?)
}

/// Analyse de dossier : libre en local ; limitée à AI_MODELS_DIR avec liste blanche.
fn ai_folder_enabled() -> bool {
    if ai_remote_disabled() {
        return false;
    }
    ai_allowed_endpoints().is_none() || ai_models_root().is_some()
}

/// Fichier `llama-server` (ou `llama-server.exe`) directement dans un dossier.
fn llama_server_in(dir: &Path) -> Option<PathBuf> {
    ["llama-server", "llama-server.exe"]
        .into_iter()
        .map(|name| dir.join(name))
        .find(|path| path.is_file())
}

/// Dossier d’une installation de llama.cpp : `llama.cpp`, `llamacpp`,
/// archive `llama-b4185-bin-win-…` extraite, paquet WinGet `ggml.llamacpp_…`…
fn is_llama_dir(path: &Path) -> bool {
    if !path.is_dir() {
        return false;
    }
    let Some(name) = path.file_name() else {
        return false;
    };
    let lower = name.to_string_lossy().to_ascii_lowercase();
    lower.starts_with("llama") || lower.contains("llamacpp") || lower.starts_with("ggml")
}

/// Cherche `llama-server` dans un dossier d’installation de llama.cpp : le dossier
/// lui-même, `build/bin/Release` (build CMake), puis ses sous-dossiers `llama*`
/// (archive `llama-b####-bin-…` extraite sous le dossier).
fn llama_server_in_install(root: &Path) -> Option<PathBuf> {
    fn direct(dir: &Path) -> Option<PathBuf> {
        llama_server_in(dir)
            .or_else(|| llama_server_in(&dir.join("build").join("bin").join("Release")))
    }
    if let Some(bin) = direct(root) {
        return Some(bin);
    }
    let mut subdirs: Vec<PathBuf> = std::fs::read_dir(root)
        .ok()?
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| is_llama_dir(path))
        .collect();
    subdirs.sort();
    subdirs.into_iter().find_map(|dir| direct(&dir))
}

/// Dossiers d’installation courants de llama.cpp, hors `PATH` : à côté du binaire
/// Plume, dossiers personnels, `C:\llama.cpp`, `C:\tools\llama.cpp`, Program Files,
/// `%LOCALAPPDATA%` (WinGet, `Programs`), Scoop, Chocolatey. Sous Windows,
/// `llama-server.exe` y est trouvé sans définir `LLAMA_SERVER_BIN`.
fn ai_launch_install_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push = |dir: PathBuf| {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    };
    if let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
    {
        push(exe_dir);
    }
    // Dossiers personnels : llama.cpp, archives GitHub Releases, build CMake,
    // Scoop, dossier Téléchargements (seuls les sous-dossiers `llama*` sont visités).
    for home in home_dirs() {
        push(home.clone());
        for rel in [
            &["llama.cpp"][..],
            &["llamacpp"][..],
            &["llama-cpp"][..],
            &["tools", "llama.cpp"][..],
            &["tools", "llamacpp"][..],
            &["Downloads"][..],
            &["scoop", "shims"][..],
            &["scoop", "apps", "llama.cpp", "current"][..],
        ] {
            push(rel.iter().fold(home.clone(), |path, part| path.join(part)));
        }
    }
    if let Ok(raw) = std::env::var("SCOOP") {
        let raw = raw.trim();
        if !raw.is_empty() {
            let base = expand_home(raw);
            push(base.join("shims"));
            push(base.join("apps").join("llama.cpp").join("current"));
        }
    }
    if cfg!(windows) {
        // Racines des disques fixes usuels (C: à H:).
        for letter in 'C'..='H' {
            for rel in [
                &["llama.cpp"][..],
                &["llamacpp"][..],
                &["llama-cpp"][..],
                &["tools", "llama.cpp"][..],
                &["tools", "llamacpp"][..],
            ] {
                let root = PathBuf::from(format!("{letter}:\\"));
                push(rel.iter().fold(root, |path, part| path.join(part)));
            }
        }
    }
    for var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Ok(raw) = std::env::var(var) {
            let raw = raw.trim();
            if !raw.is_empty() {
                let base = PathBuf::from(raw);
                for rel in ["llama.cpp", "llamacpp", "llama-cpp"] {
                    push(base.join(rel));
                }
            }
        }
    }
    if let Ok(raw) = std::env::var("LOCALAPPDATA") {
        let raw = raw.trim();
        if !raw.is_empty() {
            let base = PathBuf::from(raw);
            push(base.join("llama.cpp"));
            push(base.join("llamacpp"));
            push(base.join("Programs").join("llama.cpp"));
            push(base.join("Programs").join("llamacpp"));
            // Liens WinGet (shims) et paquets extraits
            // (`Packages\ggml.llamacpp_…\llama-b####-bin-…\llama-server.exe`).
            push(base.join("Microsoft").join("WinGet").join("Links"));
            let packages = base.join("Microsoft").join("WinGet").join("Packages");
            if let Ok(entries) = std::fs::read_dir(&packages) {
                let mut pkgs: Vec<PathBuf> = entries
                    .filter_map(|entry| entry.ok())
                    .map(|entry| entry.path())
                    .filter(|path| is_llama_dir(path))
                    .collect();
                pkgs.sort();
                for pkg in pkgs {
                    push(pkg);
                }
            }
        }
    }
    if let Ok(raw) = std::env::var("ProgramData") {
        let raw = raw.trim();
        if !raw.is_empty() {
            let base = PathBuf::from(raw);
            push(base.join("chocolatey").join("bin"));
            push(base.join("chocolatey").join("lib").join("llamacpp").join("tools"));
            push(base.join("chocolatey").join("lib").join("llama.cpp").join("tools"));
        }
    }
    dirs
}

/// Binaire llama-server : `LLAMA_SERVER_BIN` (fichier ou dossier), sinon recherché
/// dans le `PATH`, puis dans les dossiers d’installation courants de llama.cpp
/// (`ai_launch_install_dirs`).
fn ai_launch_bin() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("LLAMA_SERVER_BIN") {
        let raw = raw.trim().trim_matches('"');
        if !raw.is_empty() {
            let path = expand_home(raw);
            if path.is_file() {
                return Some(path);
            }
            if let Some(bin) = llama_server_in_install(&path) {
                return Some(bin);
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            if let Some(bin) = llama_server_in(&dir) {
                return Some(bin);
            }
        }
    }
    ai_launch_install_dirs()
        .into_iter()
        .find_map(|dir| llama_server_in_install(&dir))
}

/// Avec une liste blanche (serveur public), démarrer ou arrêter un modèle demande
/// l'accord explicite AI_ALLOW_MODEL_LAUNCH (1, true, yes, on).
fn ai_launch_enabled() -> bool {
    if ai_remote_disabled() {
        return false;
    }
    if ai_allowed_endpoints().is_none() {
        return true;
    }
    std::env::var("AI_ALLOW_MODEL_LAUNCH")
        .map(|raw| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn ai_can_launch() -> bool {
    ai_launch_enabled()
        && ai_launch_bin().is_some()
        && (ai_allowed_endpoints().is_none() || ai_models_root().is_some())
}

fn ai_log_tail(app: &App) -> String {
    let log = app.ai_log.lock().unwrap();
    let tail = log
        .iter()
        .rev()
        .take(3)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join(" ");
    if tail.is_empty() {
        String::new()
    } else {
        format!(" {}", tail.chars().take(400).collect::<String>())
    }
}

fn stop_managed_ai(app: &App) {
    let old = app.ai_child.lock().unwrap().take();
    if let Some(server) = old {
        let endpoint = server.endpoint.clone();
        drop(server); // Drop tue le processus et l'attend.
        tracing::info!("llama-server géré arrêté ({endpoint})");
    }
}

fn ai_managed_endpoint(app: &App) -> String {
    app.ai_child
        .lock()
        .unwrap()
        .as_ref()
        .map(|server| server.endpoint.clone())
        .unwrap_or_default()
}

#[derive(Serialize)]
struct GgufModel {
    name: String,
    path: String,
    size: u64,
}

/// Parties 00002, 00003… d'un modèle .gguf découpé : seule la première partie est proposée.
fn is_secondary_gguf_shard(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(stem) = lower.strip_suffix(".gguf") else {
        return false;
    };
    let parts: Vec<&str> = stem.rsplitn(4, '-').collect();
    parts.len() == 4
        && parts[1] == "of"
        && !parts[0].is_empty()
        && parts[0].chars().all(|c| c.is_ascii_digit())
        && parts[2].len() == 5
        && parts[2].chars().all(|c| c.is_ascii_digit())
        && parts[2] != "00001"
}

/// Analyse un dossier de modèles .gguf : sous-dossiers compris (7 niveaux),
/// 300 modèles et 20 000 entrées au plus. Les liens de dossier ne sont pas suivis.
/// Un lien de fichier `.gguf` (cache Hugging Face : `snapshots/<commit>/x.gguf` vers
/// `blobs/<sha>`) garde son nom et son chemin `.gguf` ; taille et doublons sont
/// calculés sur sa cible. `boundary` (liste blanche) écarte toute cible hors racine.
fn scan_gguf_dir(root: &Path, boundary: Option<&Path>) -> (Vec<GgufModel>, bool) {
    // (modèle, trouvé via un lien symbolique, chemin réel de la cible)
    let mut found: Vec<(GgufModel, bool, String)> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(clean_path(root.to_path_buf()), 0)];
    let mut seen = 0usize;
    let mut truncated = false;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        // Dépôt du cache Hugging Face : `blobs/` (volumineux, sans nom de modèle) et
        // `refs/` ne servent pas à la liste ; les instantanés `.gguf` suffisent.
        let hf_repo = dir.join("snapshots").is_dir();
        for entry in entries.flatten() {
            if seen >= AI_SCAN_MAX_ENTRIES || found.len() >= AI_SCAN_MAX_MODELS {
                truncated = true;
                break;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if name.starts_with('.') {
                // Seul `.cache` est visité : le cache Hugging Face y est rangé
                // (`~/.cache/huggingface/hub`) si on analyse le dossier personnel.
                if name != ".cache" || !file_type.is_dir() {
                    continue;
                }
            }
            if hf_repo && (name == "blobs" || name == "refs") && file_type.is_dir() {
                continue;
            }
            seen += 1;
            if file_type.is_dir() {
                if depth < AI_SCAN_MAX_DEPTH {
                    stack.push((dir.join(&name), depth + 1));
                } else {
                    truncated = true;
                }
                continue;
            }
            let is_symlink = file_type.is_symlink();
            // Un lien de dossier n'est pas suivi (pas de boucle).
            let meta = if is_symlink {
                match std::fs::metadata(entry.path()) {
                    Ok(meta) if meta.is_file() => meta,
                    _ => continue,
                }
            } else if file_type.is_file() {
                match entry.metadata() {
                    Ok(meta) => meta,
                    Err(_) => continue,
                }
            } else {
                continue;
            };
            if !name.to_ascii_lowercase().ends_with(".gguf") || is_secondary_gguf_shard(&name) {
                continue;
            }
            let path = dir.join(&name);
            let real = canonical_clean(&path).unwrap_or_else(|| path.clone());
            if let Some(boundary) = boundary {
                if !real.starts_with(boundary) {
                    continue;
                }
            }
            let real_str = real.to_string_lossy().to_string();
            let path_str = path.to_string_lossy().to_string();
            // Un même fichier n'est listé qu'une fois ; le vrai fichier garde la
            // priorité sur un lien symbolique, quel que soit l'ordre de lecture.
            if let Some(existing) = found.iter_mut().find(|(_, _, real)| *real == real_str) {
                if existing.1 && !is_symlink {
                    *existing = (
                        GgufModel {
                            name,
                            path: path_str,
                            size: meta.len(),
                        },
                        false,
                        real_str,
                    );
                }
                continue;
            }
            found.push((
                GgufModel {
                    name,
                    path: path_str,
                    size: meta.len(),
                },
                is_symlink,
                real_str,
            ));
        }
        if seen >= AI_SCAN_MAX_ENTRIES || found.len() >= AI_SCAN_MAX_MODELS {
            truncated = true;
            break;
        }
    }
    let mut models: Vec<GgufModel> = found.into_iter().map(|(model, _, _)| model).collect();
    models.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.path.cmp(&b.path))
    });
    (models, truncated)
}

#[derive(Deserialize, Default)]
struct AiFolderReq {
    #[serde(default)]
    folder: Option<String>,
}

async fn api_ai_folder(Query(query): Query<AiFolderReq>) -> Response {
    if ai_remote_disabled() {
        return ai_http_error(StatusCode::BAD_REQUEST, AI_DISABLED_MESSAGE);
    }
    let restricted = ai_allowed_endpoints().is_some();
    let requested = query
        .folder
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if requested.as_ref().is_some_and(|folder| folder.len() > 500) {
        return ai_http_error(StatusCode::BAD_REQUEST, "Chemin trop long.");
    }
    // Dossiers à analyser : celui demandé, sinon AI_MODELS_DIR (les deux modes),
    // sinon en mode local les dossiers de modèles détectés (cache Hugging Face…).
    let dirs: Vec<PathBuf> = match requested {
        Some(folder) => vec![expand_home(&folder)],
        None => match ai_models_dir_env() {
            Some(dir) => vec![dir],
            None if restricted => {
                return ai_http_error(StatusCode::FORBIDDEN, AI_FOLDER_DISABLED_MESSAGE)
            }
            None => {
                let defaults = ai_default_model_dirs();
                if defaults.is_empty() {
                    return ai_http_error(
                        StatusCode::BAD_REQUEST,
                        "Indiquez un dossier contenant des modèles .gguf.",
                    );
                }
                defaults
            }
        },
    };
    let restricted_root = if restricted {
        let Some(root) = ai_models_root() else {
            return ai_http_error(StatusCode::FORBIDDEN, AI_FOLDER_DISABLED_MESSAGE);
        };
        Some(root)
    } else {
        None
    };
    let mut roots: Vec<PathBuf> = Vec::new();
    for dir in dirs {
        let shown = dir.to_string_lossy().to_string();
        if shown.len() > 500 {
            return ai_http_error(StatusCode::BAD_REQUEST, "Chemin trop long.");
        }
        let Some(canonical) = canonical_clean(&dir) else {
            return ai_http_error(StatusCode::BAD_REQUEST, format!("Dossier introuvable : {shown}"));
        };
        if !canonical.is_dir() {
            return ai_http_error(StatusCode::BAD_REQUEST, "Ce chemin n’est pas un dossier.");
        }
        if let Some(root) = &restricted_root {
            if !canonical.starts_with(root) {
                return ai_http_error(
                    StatusCode::FORBIDDEN,
                    format!(
                        "Dossier non autorisé sur ce serveur (limité à {}).",
                        root.display()
                    ),
                );
            }
        }
        if !roots.contains(&canonical) {
            roots.push(canonical);
        }
    }
    // Le parcours du disque peut être long : hors du fil d'exécution asynchrone.
    let scan_roots = roots.clone();
    let boundary = restricted_root.clone();
    let scanned = tokio::task::spawn_blocking(move || {
        let mut models: Vec<GgufModel> = Vec::new();
        let mut truncated = false;
        for root in &scan_roots {
            let (mut found, cut) = scan_gguf_dir(root, boundary.as_deref());
            models.append(&mut found);
            truncated = truncated || cut;
        }
        (models, truncated)
    })
    .await;
    let (mut models, mut truncated) = match scanned {
        Ok(result) => result,
        Err(_) => {
            return ai_http_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Analyse du dossier impossible.",
            )
        }
    };
    // Un lien symbolique ne doit pas faire apparaître un modèle hors de la racine autorisée.
    if let Some(root) = &restricted_root {
        models.retain(|model| Path::new(&model.path).starts_with(root));
    }
    models.sort_by(|a, b| {
        a.name
            .to_ascii_lowercase()
            .cmp(&b.name.to_ascii_lowercase())
            .then_with(|| a.path.cmp(&b.path))
    });
    if models.len() > AI_SCAN_MAX_MODELS {
        models.truncate(AI_SCAN_MAX_MODELS);
        truncated = true;
    }
    let folders: Vec<String> = roots
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    Json(json!({
        "folder": folders.join(" · "),
        "folders": folders,
        "models": models,
        "truncated": truncated,
        "can_launch": ai_can_launch(),
    }))
    .into_response()
}

#[derive(Deserialize)]
struct AiLaunchReq {
    model: String,
}

fn ai_launch_model_path(raw: &str) -> Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("Modèle manquant.".to_string());
    }
    if raw.len() > 600 {
        return Err("Chemin trop long.".to_string());
    }
    let selected = clean_path(expand_home(raw));
    if ai_allowed_endpoints().is_some() {
        let Some(root) = ai_models_root() else {
            return Err("Démarrage de modèle désactivé sur ce serveur.".to_string());
        };
        // Même message pour un fichier absent ou hors racine : aucun indice sur le disque.
        let inside = canonical_clean(&selected).is_some_and(|real| real.starts_with(&root));
        if !inside {
            return Err("Modèle introuvable ou hors du dossier autorisé sur ce serveur.".to_string());
        }
    }
    let meta = std::fs::metadata(&selected).map_err(|_| "Fichier modèle introuvable.".to_string())?;
    if !meta.is_file() {
        return Err("Ce chemin n’est pas un fichier.".to_string());
    }
    // Le nom `.gguf` est celui du chemin choisi : dans le cache Hugging Face, le
    // fichier est un lien `snapshots/<commit>/modele.gguf` vers `blobs/<sha>`.
    let name = selected
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !name.ends_with(".gguf") {
        return Err("Le fichier choisi n’est pas un modèle .gguf.".to_string());
    }
    let absolute = if selected.is_absolute() {
        selected
    } else {
        std::env::current_dir()
            .map(|dir| dir.join(&selected))
            .unwrap_or(selected)
    };
    Ok(clean_path(absolute))
}

fn ai_free_port(preferred: u16) -> Option<u16> {
    let mut ports = vec![preferred];
    for port in 8080..=8099u16 {
        if port != preferred {
            ports.push(port);
        }
    }
    ports
        .into_iter()
        .find(|port| std::net::TcpListener::bind(("127.0.0.1", *port)).is_ok())
}

async fn api_ai_launch(State(app): State<Arc<App>>, Json(req): Json<AiLaunchReq>) -> Response {
    if ai_remote_disabled() {
        return ai_http_error(StatusCode::BAD_REQUEST, AI_DISABLED_MESSAGE);
    }
    // Autorisation vérifiée avant toute lecture de fichier (pas d’indice sur le disque).
    if !ai_launch_enabled() {
        return ai_http_error(StatusCode::FORBIDDEN, AI_LAUNCH_DISABLED_MESSAGE);
    }
    let model = match ai_launch_model_path(&req.model) {
        Ok(path) => path,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    let _guard = app.ai_launch_lock.lock().await;
    let Some(bin) = ai_launch_bin() else {
        return ai_http_error(
            StatusCode::BAD_REQUEST,
            "llama-server introuvable : installez llama.cpp, ajoutez-le au PATH ou définissez LLAMA_SERVER_BIN.",
        );
    };
    app.ai_log.lock().unwrap().clear();
    // Le nouveau serveur démarre sur un port libre ; l'ancien n'est arrêté qu'une
    // fois le nouveau prêt : un échec ne coupe pas le modèle en cours.
    let Some(port) = ai_free_port(8080) else {
        return ai_http_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Aucun port libre pour démarrer llama-server (8080 à 8099).",
        );
    };
    let mut cmd = Command::new(&bin);
    cmd.arg("-m")
        .arg(&model)
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg(port.to_string())
        .arg("-c")
        .arg("4096")
        .arg("-np")
        .arg("1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // Bibliothèques partagées livrées à côté du binaire (builds llama.cpp récents).
    if let Some(dir) = bin.parent().filter(|dir| !dir.as_os_str().is_empty()) {
        let old = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
        let joined = if old.is_empty() {
            dir.to_string_lossy().to_string()
        } else {
            format!("{}:{old}", dir.display())
        };
        cmd.env("LD_LIBRARY_PATH", joined);
    }
    if let Ok(extra) = std::env::var("LLAMA_SERVER_ARGS") {
        for arg in extra.split_whitespace() {
            cmd.arg(arg);
        }
    }
    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(err) => {
            return ai_http_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Démarrage de llama-server impossible : {err}"),
            )
        }
    };
    let pid = child.id();
    let mut guard = ChildGuard(Some(child));
    if let Some(stderr) = guard.take_stderr() {
        let owner = app.clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            for line in std::io::BufReader::new(stderr).lines().map_while(Result::ok) {
                let mut log = owner.ai_log.lock().unwrap();
                if log.len() >= 60 {
                    log.pop_front();
                }
                log.push_back(line);
            }
        });
    }
    let endpoint = format!("http://127.0.0.1:{port}");
    tracing::info!(
        "démarrage de llama-server (pid {pid}) pour {} sur {endpoint}",
        model.display()
    );
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(Some(status)) = guard.try_wait() {
            let detail = ai_log_tail(&app);
            return ai_http_error(
                StatusCode::BAD_GATEWAY,
                format!(
                    "llama-server s’est arrêté au démarrage (code {}).{detail}",
                    status
                        .code()
                        .map(|c| c.to_string())
                        .unwrap_or_else(|| "inconnu".to_string())
                ),
            );
        }
        let ready = app
            .http
            .get(format!("{endpoint}/health"))
            .timeout(Duration::from_millis(800))
            .send()
            .await
            .map(|res| res.status().is_success())
            .unwrap_or(false);
        // Le port peut répondre alors que le processus lancé vient de s'arrêter.
        if ready && matches!(guard.try_wait(), Ok(None)) {
            break;
        }
        if Instant::now() >= deadline {
            return ai_http_error(
                StatusCode::GATEWAY_TIMEOUT,
                "llama-server n’a pas fini de charger le modèle à temps (60 s).",
            );
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let models = ai_fetch_models(&app.http, &endpoint, None, Duration::from_secs(3))
        .await
        .unwrap_or_default();
    let model_str = model.to_string_lossy().to_string();
    let selected = models
        .iter()
        .find(|m| Path::new(m.as_str()) == model.as_path())
        .cloned()
        .or_else(|| models.first().cloned())
        .unwrap_or_else(|| model_str.clone());
    let listed = if models.is_empty() {
        vec![model_str]
    } else {
        models
    };
    let Some(child) = guard.disarm() else {
        return ai_http_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Démarrage de llama-server impossible.",
        );
    };
    // Remplace l'ancien serveur géré : Drop l'arrête et l'attend.
    let old = app.ai_child.lock().unwrap().replace(ManagedAi {
        child,
        endpoint: endpoint.clone(),
    });
    if let Some(server) = old {
        let old_endpoint = server.endpoint.clone();
        drop(server);
        tracing::info!("llama-server géré remplacé : {old_endpoint} arrêté");
    }
    tracing::info!("llama-server prêt sur {endpoint} · modèle {selected}");
    Json(json!({
        "ok": true,
        "endpoint": endpoint,
        "model": selected,
        "models": listed,
        "port": port,
        "pid": pid,
    }))
    .into_response()
}

async fn api_ai_stop(State(app): State<Arc<App>>) -> Response {
    if ai_remote_disabled() {
        return ai_http_error(StatusCode::BAD_REQUEST, AI_DISABLED_MESSAGE);
    }
    if !ai_launch_enabled() {
        return ai_http_error(StatusCode::FORBIDDEN, "Arrêt de modèle désactivé sur ce serveur.");
    }
    let _guard = app.ai_launch_lock.lock().await;
    stop_managed_ai(&app);
    Json(json!({ "ok": true })).into_response()
}

async fn api_ai_chat(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(req): Json<AiChatReq>,
) -> Response {
    let endpoint = match resolve_ai_endpoint(&app, req.endpoint.as_deref()) {
        Ok(e) => e,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    let key = match ai_key_from_headers(&headers) {
        Ok(key) => key,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    if req.messages.is_empty() || req.messages.len() > 40 {
        return ai_http_error(StatusCode::BAD_REQUEST, "Messages invalides");
    }
    let mut total = 0usize;
    for message in &req.messages {
        if !matches!(message.role.as_str(), "system" | "user" | "assistant") {
            return ai_http_error(StatusCode::BAD_REQUEST, "Rôle de message invalide");
        }
        total += message.content.chars().count();
    }
    if total > AI_MAX_INPUT_CHARS {
        return ai_http_error(StatusCode::BAD_REQUEST, "Texte trop long pour le serveur IA");
    }
    let endpoint_model = match req.model.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => m.to_string(),
        None => {
            let from_env = default_ai_model();
            if !from_env.is_empty() {
                from_env
            } else {
                match ai_fetch_models(&app.http, &endpoint, key.as_deref(), Duration::from_secs(8)).await {
                    Ok(models) => match models.first() {
                        Some(first) => first.clone(),
                        None => {
                            return ai_http_error(
                                StatusCode::BAD_GATEWAY,
                                "Aucun modèle disponible sur ce serveur.",
                            )
                        }
                    },
                    Err(err) => return ai_http_error(StatusCode::BAD_GATEWAY, err),
                }
            }
        }
    };
    let temperature = req.temperature.unwrap_or(0.2).clamp(0.0, 2.0);
    let max_tokens = req.max_tokens.unwrap_or(384).clamp(1, 2048);
    if req.stream {
        return ai_chat_stream(
            app.http.clone(),
            endpoint,
            key,
            endpoint_model,
            req.messages,
            temperature,
            max_tokens,
        )
        .await;
    }
    let started = Instant::now();
    match ai_complete(
        &app.http,
        &endpoint,
        key.as_deref(),
        &endpoint_model,
        &req.messages,
        temperature,
        max_tokens,
        Duration::from_secs(120),
    )
    .await
    {
        Ok((content, usage)) => {
            if content.is_empty() {
                return ai_http_error(
                    StatusCode::BAD_GATEWAY,
                    "Le serveur IA a renvoyé une réponse vide.",
                );
            }
            Json(json!({
                "content": content,
                "raw": content,
                "model": endpoint_model,
                "latency_ms": started.elapsed().as_millis() as u64,
                "usage": usage,
                "endpoint": endpoint,
            }))
            .into_response()
        }
        Err(err) => ai_http_error(StatusCode::BAD_GATEWAY, err),
    }
}

/// Filtre incrémental : retire les blocs de raisonnement `...` des modèles thinking.
struct ThinkFilter {
    thinking: bool,
    buf: String,
}

impl ThinkFilter {
    fn new() -> Self {
        Self { thinking: false, buf: String::new() }
    }

    /// Ajoute un morceau de texte et renvoie la partie à afficher tout de suite.
    fn feed(&mut self, input: &str) -> String {
        self.buf.push_str(input);
        let mut out = String::new();
        loop {
            if self.thinking {
                match self.buf.find("</think>") {
                    Some(pos) => {
                        self.buf.drain(..pos + "</think>".len());
                        self.thinking = false;
                    }
                    None => {
                        let keep = partial_tag_suffix(&self.buf, "</think>");
                        let drain = self.buf.len() - keep;
                        self.buf.drain(..drain);
                        break;
                    }
                }
            } else {
                match self.buf.find(" thinking") {
                    Some(pos) => {
                        out.push_str(&self.buf[..pos]);
                        self.buf.drain(..pos + " thinking".len());
                        self.thinking = true;
                    }
                    None => {
                        let keep = partial_tag_suffix(&self.buf, " thinking");
                        let emit = self.buf.len() - keep;
                        out.push_str(&self.buf[..emit]);
                        self.buf.drain(..emit);
                        break;
                    }
                }
            }
        }
        out
    }

    /// Fin du flux : renvoie le texte retenu (vide si le modèle pensait encore).
    fn finish(&mut self) -> String {
        if self.thinking {
            self.buf.clear();
            return String::new();
        }
        std::mem::take(&mut self.buf)
    }
}

/// Longueur du suffixe de `text` qui pourrait être le début de la balise `tag`.
fn partial_tag_suffix(text: &str, tag: &str) -> usize {
    let max = (tag.len() - 1).min(text.len());
    for len in (1..=max).rev() {
        if text.is_char_boundary(text.len() - len) && text[text.len() - len..] == tag[..len] {
            return len;
        }
    }
    0
}

fn sse_payload(payload: Value) -> Result<Bytes, std::io::Error> {
    Ok(Bytes::from(format!("data: {payload}\n\n")))
}

/// Relaie la génération de llama.cpp en flux SSE : un événement `delta` par morceau,
/// puis un événement `done` avec le texte complet, le modèle et la durée.
async fn ai_chat_stream(
    http: reqwest::Client,
    endpoint: String,
    key: Option<String>,
    model: String,
    messages: Vec<AiMessage>,
    temperature: f32,
    max_tokens: u32,
) -> Response {
    let local = ai_is_local(&endpoint);
    let mut body = json!({
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": true,
        "cache_prompt": true,
    });
    if !local {
        if let Some(obj) = body.as_object_mut() {
            obj.remove("cache_prompt");
        }
    }
    let started = Instant::now();
    let upstream = match ai_with_key(
        http.post(ai_upstream_url(&endpoint, "/chat/completions")),
        key.as_deref(),
    )
    .timeout(Duration::from_secs(120))
    .json(&body)
    .send()
    .await
    {
        Ok(res) => res,
        Err(err) => {
            return ai_http_error(StatusCode::BAD_GATEWAY, ai_error_text(&err, &endpoint))
        }
    };
    let status = upstream.status();
    if !status.is_success() {
        let value: Value = upstream.json().await.unwrap_or(Value::Null);
        return ai_http_error(
            StatusCode::BAD_GATEWAY,
            ai_upstream_error(status, &ai_error_detail(&value), key.is_some()),
        );
    }

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(64);
    tokio::spawn(async move {
        let _ = &endpoint;
        let mut upstream = upstream;
        let mut raw: Vec<u8> = Vec::new();
        let mut filter = ThinkFilter::new();
        let mut content = String::new();
        let mut usage = Value::Null;

        'read: loop {
            while let Some(pos) = raw.iter().position(|&b| b == b'\n') {
                let line_bytes: Vec<u8> = raw.drain(..=pos).collect();
                let line = String::from_utf8_lossy(&line_bytes[..line_bytes.len() - 1]);
                let line = line.trim_end_matches('\r');
                let Some(data) = line.strip_prefix("data:").map(str::trim) else {
                    continue;
                };
                if data.is_empty() {
                    continue;
                }
                if data == "[DONE]" {
                    break 'read;
                }
                let Ok(value) = serde_json::from_str::<Value>(data) else {
                    continue;
                };
                if let Some(err) = value.get("error") {
                    let message = err
                        .get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("Erreur du serveur IA")
                        .to_string();
                    let _ = tx.send(sse_payload(json!({ "error": message }))).await;
                    return;
                }
                if let Some(found) = value.get("usage").filter(|u| !u.is_null()) {
                    usage = found.clone();
                }
                let delta = value
                    .pointer("/choices/0/delta/content")
                    .and_then(|c| c.as_str())
                    .unwrap_or("");
                let emitted = filter.feed(delta);
                if !emitted.is_empty() {
                    content.push_str(&emitted);
                    if tx.send(sse_payload(json!({ "delta": emitted }))).await.is_err() {
                        return;
                    }
                }
            }
            match upstream.chunk().await {
                Ok(Some(bytes)) => raw.extend_from_slice(&bytes),
                Ok(None) => break,
                Err(err) => {
                    let _ = tx
                        .send(sse_payload(json!({ "error": ai_error_text(&err, &endpoint) })))
                        .await;
                    return;
                }
            }
        }

        let tail = filter.finish();
        if !tail.is_empty() {
            content.push_str(&tail);
            if tx.send(sse_payload(json!({ "delta": tail }))).await.is_err() {
                return;
            }
        }
        let payload = json!({
            "done": true,
            "content": content,
            "raw": content,
            "model": model,
            "latency_ms": started.elapsed().as_millis() as u64,
            "usage": usage,
            "endpoint": endpoint,
        });
        let _ = tx.send(sse_payload(payload)).await;
    });

    let body_stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache, no-transform")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body_stream))
        .unwrap_or_else(|_| ai_http_error(StatusCode::INTERNAL_SERVER_ERROR, "Flux indisponible"))
}

async fn api_ai_test(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(req): Json<AiEndpointReq>,
) -> Response {
    let endpoint = match resolve_ai_endpoint(&app, req.endpoint.as_deref()) {
        Ok(e) => e,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    let key = match ai_key_from_headers(&headers) {
        Ok(key) => key,
        Err(err) => return ai_http_error(StatusCode::BAD_REQUEST, err),
    };
    let started = Instant::now();
    let mut checks: Vec<Value> = Vec::new();
    let mut finish = |checks: Vec<Value>, ok: bool, model: String| {
        Json(json!({
            "ok": ok,
            "endpoint": endpoint,
            "model": model,
            "checks": checks,
            "latency_ms": started.elapsed().as_millis() as u64,
            "default_endpoint": default_ai_endpoint(),
        }))
        .into_response()
    };

    // 1. Accès au serveur : /health sur llama.cpp, liste des modèles pour un
    // fournisseur en ligne (Freebuff, OpenAI, OpenRouter…).
    let t = Instant::now();
    let mut prefetched: Option<Result<Vec<String>, String>> = None;
    let (health_ok, health_detail) = if ai_is_local(&endpoint) {
        match ai_with_key(app.http.get(format!("{endpoint}/health")), key.as_deref())
            .timeout(Duration::from_millis(2500))
            .send()
            .await
        {
            Ok(res) if res.status().is_success() => (true, "Serveur prêt".to_string()),
            Ok(res)
                if res.status() == StatusCode::NOT_FOUND
                    || res.status() == StatusCode::METHOD_NOT_ALLOWED =>
            {
                (true, "Route /health absente (compatible)".to_string())
            }
            Ok(res) if res.status() == StatusCode::UNAUTHORIZED || res.status() == StatusCode::FORBIDDEN => {
                let status = res.status();
                let value: Value = res.json().await.unwrap_or(Value::Null);
                (false, ai_upstream_error(status, &ai_error_detail(&value), key.is_some()))
            }
            Ok(res) => (
                false,
                format!("Le serveur a répondu HTTP {}", res.status().as_u16()),
            ),
            Err(err) => (false, ai_error_text(&err, &endpoint)),
        }
    } else {
        let fetched = ai_fetch_models(&app.http, &endpoint, key.as_deref(), Duration::from_secs(8)).await;
        let result = match &fetched {
            Ok(models) if !models.is_empty() => (
                true,
                format!(
                    "Serveur en ligne prêt : {} modèle(s) en {} ms",
                    models.len(),
                    t.elapsed().as_millis()
                ),
            ),
            Ok(_) => (false, "Aucun modèle disponible sur ce serveur.".to_string()),
            Err(err) => (false, err.clone()),
        };
        prefetched = Some(fetched);
        result
    };
    checks.push(json!({
        "name": "Serveur IA",
        "ok": health_ok,
        "detail": health_detail,
        "ms": t.elapsed().as_millis() as u64,
    }));
    if !health_ok {
        return finish(checks, false, String::new());
    }

    // 2. Modèles disponibles.
    let t = Instant::now();
    let models = match prefetched {
        Some(Ok(list)) => list,
        Some(Err(err)) => {
            checks.push(json!({
                "name": "Modèles disponibles",
                "ok": false,
                "detail": err,
                "ms": t.elapsed().as_millis() as u64,
            }));
            return finish(checks, false, String::new());
        }
        None => match ai_fetch_models(&app.http, &endpoint, key.as_deref(), Duration::from_secs(4)).await {
            Ok(list) => list,
            Err(err) => {
                checks.push(json!({
                    "name": "Modèles disponibles",
                    "ok": false,
                    "detail": err,
                    "ms": t.elapsed().as_millis() as u64,
                }));
                return finish(checks, false, String::new());
            }
        },
    };
    let wanted = req
        .model
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .unwrap_or_else(default_ai_model);
    let selected = if !wanted.is_empty() && models.iter().any(|m| m == &wanted) {
        wanted
    } else {
        models.first().cloned().unwrap_or_default()
    };
    let models_ok = !models.is_empty();
    checks.push(json!({
        "name": "Modèles disponibles",
        "ok": models_ok,
        "detail": if models_ok {
            format!("{} modèle(s) · {}", models.len(), selected)
        } else {
            "Aucun modèle disponible sur ce serveur.".to_string()
        },
        "ms": t.elapsed().as_millis() as u64,
    }));
    if !models_ok {
        return finish(checks, false, selected);
    }

    // 3. Génération réelle : une réponse très courte, pour vérifier le modèle.
    let t = Instant::now();
    let probe = vec![AiMessage {
        role: "user".to_string(),
        content: "Réponds uniquement par le mot OK.".to_string(),
    }];
    let (gen_ok, gen_detail) = match ai_complete(
        &app.http,
        &endpoint,
        key.as_deref(),
        &selected,
        &probe,
        0.0,
        16,
        Duration::from_secs(45),
    )
    .await
    {
        Ok((content, _)) if !content.is_empty() => (
            true,
            format!("Réponse « {} » en {} ms", content.chars().take(24).collect::<String>(), t.elapsed().as_millis()),
        ),
        Ok(_) => (false, "Réponse vide du modèle.".to_string()),
        Err(err) => (false, err),
    };
    checks.push(json!({
        "name": "Génération",
        "ok": gen_ok,
        "detail": gen_detail,
        "ms": t.elapsed().as_millis() as u64,
    }));
    finish(checks, gen_ok, selected)
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(app): State<Arc<App>>,
    Query(query): Query<WsQuery>,
) -> Response {
    if !valid_room_id(&query.room) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "Salle invalide" }))).into_response();
    }
    let Some(room) = app.rooms.lock().unwrap().get(&query.room).cloned() else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "Salle introuvable" }))).into_response();
    };
    // Le rôle est décidé ici, sur le serveur. Le client ne peut pas le changer.
    let role = room.role_for(query.key.as_deref());
    ws.on_upgrade(move |socket| handle_socket(socket, app, room, role))
}

async fn handle_socket(mut socket: WebSocket, app: Arc<App>, room: Arc<Room>, role: Role) {
    static NEXT_PEER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let peer_id = NEXT_PEER.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Message>();

    room.peers.lock().unwrap().insert(
        peer_id,
        Peer {
            tx: tx.clone(),
            name: "Invité".to_string(),
            color: "#7c5cff".to_string(),
            clients: HashMap::new(),
            last_seen: Instant::now(),
        },
    );

    let meta = room.meta.lock().unwrap().clone();
    let count = room.peers.lock().unwrap().len();
    let _ = tx.send(json_msg(json!({
        "type": "hello",
        "peer": peer_id,
        "room": meta,
        "peers": count,
        "role": role.as_str(),
        "serverTime": now_ms(),
    })));
    let _ = tx.send(binary_msg(TAG_STATE, &room.full_state()));
    if let Ok(awareness) = room.awareness.lock() {
        if let Ok(update) = awareness.update() {
            if !update.clients.is_empty() {
                let _ = tx.send(binary_msg(TAG_AWARENESS, &update.encode_v1()));
            }
        }
    }

    let mut keepalive = tokio::time::interval(Duration::from_secs(25));
    keepalive.tick().await;

    loop {
        tokio::select! {
            _ = keepalive.tick() => {
                if socket.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
                // Battement visible côté JS : permet au client de détecter un socket mort.
                if tx.send(json_msg(json!({ "type": "beat", "time": now_ms() }))).is_err() {
                    break;
                }
            }
            outgoing = rx.recv() => {
                match outgoing {
                    Some(msg) => {
                        if socket.send(msg).await.is_err() { break; }
                    }
                    None => break,
                }
            }
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Binary(data))) => {
                        if data.is_empty() { continue; }
                        let tag = data[0];
                        let payload = &data[1..];
                        // Un client en lecture seule ne peut jamais modifier le document,
                        // même s'il fabrique ses propres messages.
                        if role == Role::View && (tag == TAG_STATE || tag == TAG_UPDATE) {
                            tracing::debug!("écriture refusée (lecture seule) dans {}", room.id);
                            continue;
                        }
                        match tag {
                            TAG_STATE => {
                                // Le client envoie son état complet : fusion hors-ligne.
                                if apply_client_update(&room, payload).is_err() { continue; }
                                let full = room.full_state();
                                let _ = tx.send(binary_msg(TAG_STATE, &full));
                                room.broadcast_binary(Some(peer_id), TAG_STATE, &full);
                            }
                            TAG_UPDATE => {
                                if apply_client_update(&room, payload).is_err() { continue; }
                                room.broadcast_binary(Some(peer_id), TAG_UPDATE, payload);
                            }
                            TAG_AWARENESS => {
                                if apply_client_awareness(&room, peer_id, payload).is_err() { continue; }
                                room.broadcast_binary(Some(peer_id), TAG_AWARENESS, payload);
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(value) = serde_json::from_str::<Value>(&text) {
                            if value.get("type").and_then(|v| v.as_str()) == Some("ping") {
                                let _ = tx.send(json_msg(json!({ "type": "pong", "time": now_ms() })));
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }

    // Déconnexion : retire la présence du pair et prévient les autres.
    let removed: HashMap<u64, u32> = {
        let mut peers = room.peers.lock().unwrap();
        peers
            .remove(&peer_id)
            .map(|peer| peer.clients)
            .unwrap_or_default()
    };
    if !removed.is_empty() {
        let mut clients = HashMap::new();
        for (client_id, clock) in removed {
            clients.insert(
                ClientID::new(client_id),
                AwarenessUpdateEntry {
                    clock: clock.saturating_add(1),
                    json: "null".into(),
                },
            );
        }
        let update = AwarenessUpdate { clients };
        let bytes = update.encode_v1();
        if let Ok(mut awareness) = room.awareness.lock() {
            let _ = awareness.apply_update(update);
        }
        room.broadcast_binary(None, TAG_AWARENESS, &bytes);
    }
    if room.peers.lock().unwrap().is_empty() {
        let data = app.data.clone();
        let room = room.clone();
        let _ = tokio::task::spawn_blocking(move || persist_room(&data, &room)).await;
    }
}

// ---------------------------------------------------------------------------
// Tâches de fond
// ---------------------------------------------------------------------------

fn spawn_background(app: Arc<App>) {
    let autosave_app = app.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(AUTOSAVE_INTERVAL);
        loop {
            tick.tick().await;
            let rooms: Vec<Arc<Room>> = autosave_app.rooms.lock().unwrap().values().cloned().collect();
            for room in rooms {
                if room.dirty.swap(false, Ordering::SeqCst) {
                    let data = autosave_app.data.clone();
                    let r = room.clone();
                    let ok = tokio::task::spawn_blocking(move || persist_room(&data, &r))
                        .await
                        .map(|res| res.is_ok())
                        .unwrap_or(false);
                    if !ok {
                        room.dirty.store(true, Ordering::SeqCst);
                    }
                }
            }
        }
    });

    let snapshot_app = app.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(AUTOSNAPSHOT_INTERVAL);
        tick.tick().await;
        loop {
            tick.tick().await;
            let rooms: Vec<Arc<Room>> = snapshot_app.rooms.lock().unwrap().values().cloned().collect();
            for room in rooms {
                if room.peers.lock().unwrap().is_empty() {
                    continue;
                }
                let (updated_at, last_snapshot) = {
                    let meta = room.meta.lock().unwrap();
                    (meta.updated_at, meta.history.last().map(|s| s.at).unwrap_or(0))
                };
                if updated_at > last_snapshot + 30_000 {
                    let _ = create_snapshot(&snapshot_app, &room, "Auto");
                }
            }
        }
    });
}

/// En-têtes des fichiers statiques : les fichiers hachés de Vite restent un an,
/// l'index HTML n'est jamais mis en cache.
async fn static_headers(req: Request, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let mut res = next.run(req).await;
    let is_html = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.starts_with("text/html"))
        .unwrap_or(false);
    let cache = if path.starts_with("/assets/") && !is_html && res.status() == StatusCode::OK {
        Some("public, max-age=31536000, immutable")
    } else if is_html || path == "/manifest.webmanifest" {
        Some("no-cache")
    } else if path == "/icon.svg" {
        Some("public, max-age=86400")
    } else {
        None
    };
    let headers = res.headers_mut();
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    if let Some(value) = cache {
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(value));
    }
    res
}

// ---------------------------------------------------------------------------
// Point d'entrée
// ---------------------------------------------------------------------------

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,tower_http=warn".into()),
        )
        .init();

    let data_dir = PathBuf::from(std::env::var("DATA_DIR").unwrap_or_else(|_| "data".into()));
    std::fs::create_dir_all(data_dir.join("rooms"))?;
    let web_dir = PathBuf::from(std::env::var("WEB_DIR").unwrap_or_else(|_| "web/dist".into()));
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(3000);

    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(120))
        .no_proxy()
        .build()?;

    let app = Arc::new(App {
        data: data_dir,
        rooms: Mutex::new(HashMap::new()),
        http,
        ai_child: Mutex::new(None),
        ai_launch_lock: tokio::sync::Mutex::new(()),
        ai_log: Mutex::new(VecDeque::new()),
    });
    load_rooms(&app);
    let count = app.rooms.lock().unwrap().len();
    tracing::info!("{count} salle(s) chargée(s)");

    spawn_background(app.clone());
    // Arrêt demandé (Ctrl+C, SIGTERM) : tue le llama-server géré puis quitte.
    {
        let owner = app.clone();
        tokio::spawn(async move {
            shutdown_signal().await;
            stop_managed_ai(&owner);
            std::process::exit(0);
        });
    }

    let index = web_dir.join("index.html");
    let static_files = ServeDir::new(&web_dir).not_found_service(ServeFile::new(index));

    let router = Router::new()
        .route("/api/health", get(api_health))
        .route("/api/rooms", get(api_rooms).post(api_create_room))
        .route("/api/rooms/{id}", get(api_room).patch(api_rename_room))
        .route("/api/rooms/{id}/export", get(api_export))
        .route("/api/rooms/{id}/history", get(api_history).post(api_create_snapshot))
        .route("/api/rooms/{id}/history/{sid}", get(api_snapshot))
        .route("/api/rooms/{id}/history/{sid}/restore", post(api_restore))
        .route("/api/ai/status", get(api_ai_status))
        .route("/api/ai/discover", get(api_ai_discover))
        .route("/api/ai/chat", post(api_ai_chat))
        .route("/api/ai/test", post(api_ai_test))
        .route("/api/ai/folder", get(api_ai_folder))
        .route("/api/ai/launch", post(api_ai_launch))
        .route("/api/ai/stop", post(api_ai_stop))
        .route("/ws", get(ws_handler))
        .fallback_service(static_files)
        .layer(middleware::from_fn(static_headers))
        .layer(CompressionLayer::new())
        .layer(TraceLayer::new_for_http())
        .with_state(app);

    if ai_remote_disabled() {
        tracing::info!("Assistant IA désactivé (AI_ALLOWED_ENDPOINTS vide ou off)");
    } else if let Some(list) = ai_allowed_endpoints() {
        tracing::info!("Assistant IA limité à : {}", list.join(", "));
    } else {
        tracing::info!("IA locale : {}", default_ai_endpoint());
    }
    if unlisted_rooms() {
        tracing::info!("Liste des salles limitée aux salles connues du navigateur (PLUME_UNLISTED_ROOMS)");
    }
    if ai_folder_enabled() {
        let defaults = if ai_allowed_endpoints().is_none() {
            ai_default_model_dirs()
        } else {
            Vec::new()
        };
        let dir = ai_models_root()
            .map(|p| p.display().to_string())
            .or_else(|| ai_models_dir_env().map(|p| p.display().to_string()))
            .or_else(|| {
                (!defaults.is_empty()).then(|| {
                    defaults
                        .iter()
                        .map(|p| p.display().to_string())
                        .collect::<Vec<_>>()
                        .join(" · ")
                })
            })
            .unwrap_or_else(|| "tout dossier (mode local)".to_string());
        match (ai_launch_bin(), ai_can_launch()) {
            (Some(bin), true) => {
                tracing::info!("Modèles .gguf : {dir} · llama-server {}", bin.display())
            }
            (Some(_), false) => tracing::info!(
                "Modèles .gguf : {dir} · démarrage désactivé (définissez AI_ALLOW_MODEL_LAUNCH=1 pour l’autoriser avec AI_ALLOWED_ENDPOINTS)"
            ),
            (None, _) => {
                tracing::info!("Modèles .gguf : {dir} · llama-server introuvable (pas de démarrage)")
            }
        }
    } else if !ai_remote_disabled() {
        if let Some(dir) = ai_models_dir_env() {
            tracing::info!(
                "Modèles .gguf : AI_MODELS_DIR={} introuvable pour l’instant",
                dir.display()
            );
        } else {
            tracing::info!(
                "Analyse de dossier .gguf désactivée (définissez AI_MODELS_DIR pour l’autoriser avec AI_ALLOWED_ENDPOINTS)"
            );
        }
    }
    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!("Plume écoute sur http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, router).await?;
    Ok(())
}

/// Attend Ctrl+C ou SIGTERM (arrêt demandé par le système).
async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}
