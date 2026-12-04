mod profile;
mod queue;
mod store;

use std::sync::LazyLock;

use axum::{
    extract::Request,
    http::{Method, StatusCode},
    response::Response,
};
use regex::Regex;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    account::User,
    config::configured,
    content::{
        MAX_ASSET, MEDIA, STAGES, array, bit, example, mime, normalize, publishable, same_content,
        text, trimmed, valid_word, word_key,
    },
    http::{ApiError, AppState, api_json, header_str, json_body, raw_body},
    media::{RangeMode, payload},
};

use self::store::{Data, Item, Session, Task};
pub(crate) use queue::{recover, worker};

fn absent() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "找不到这条词条。")
}
fn route_not_found() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "找不到这个请求。")
}
fn response(value: Value, status: StatusCode) -> Response {
    let mut response = api_json(value);
    *response.status_mut() = status;
    response
}

enum AssetSource {
    Item(String),
    Bundled(String),
}
async fn source(
    state: &AppState,
    db: &mut Session,
    item: &Item,
    kind: &str,
) -> Result<Option<AssetSource>, ApiError> {
    if db.has_asset(&item.id, kind).await? {
        return Ok(Some(AssetSource::Item(item.id.clone())));
    }
    if let Some(saved) = saved_source(db, item).await?
        && same_content(&item.value.entry, &saved.value.entry, kind)
        && db.has_asset(&saved.id, kind).await?
    {
        return Ok(Some(AssetSource::Item(saved.id)));
    }
    if let Some(id) = &item.value.public_id
        && let Some(entry) = state.bundled.get(id)
        && entry["m"].as_u64().unwrap_or(0) & bit(kind) != 0
        && same_content(&item.value.entry, entry, kind)
    {
        return Ok(Some(AssetSource::Bundled(id.clone())));
    }
    Ok(None)
}
async fn saved_source(db: &mut Session, item: &Item) -> Result<Option<Item>, ApiError> {
    match &item.value.target {
        Some(id) => db.item(&item.owner, "saved", id).await,
        None => Ok(None),
    }
}
async fn present(state: &AppState, db: &mut Session, item: &Item) -> Result<Value, ApiError> {
    let mut entry = item.value.entry.clone();
    let mut media = serde_json::Map::new();
    let mut mask = 0;
    for kind in MEDIA {
        let Some(asset) = source(state, db, item, kind).await? else {
            continue;
        };
        mask |= bit(kind);
        let url = match asset {
            AssetSource::Item(id) => format!(
                "{}/media/{id}/{kind}?v={}",
                state.config.prefix, item.revision
            ),
            AssetSource::Bundled(_) if state.config.managed() => format!(
                "{}/media/{}/{kind}?v={}",
                state.config.prefix, item.id, item.revision
            ),
            AssetSource::Bundled(id) if kind == "img" => {
                format!("{}atlas/img/{id}.webp", state.config.mount)
            }
            AssetSource::Bundled(id) => {
                format!("{}atlas/audio/{kind}/{id}.mp3", state.config.mount)
            }
        };
        media.insert(kind.into(), json!(url));
    }
    entry["m"] = json!(mask);
    entry["media"] = json!(media);
    let mut result = json!({"id":item.id,"entry":entry,"tasks":item.value.tasks,
        "hint":item.value.hint,"revision":item.revision});
    if let Some(target) = &item.value.target {
        result["target"] = json!(target);
    }
    Ok(result)
}
async fn change_entry(db: &mut Session, item: &mut Item, next: Value) -> Result<(), ApiError> {
    for kind in MEDIA {
        if same_content(&item.value.entry, &next, kind) {
            continue;
        }
        db.delete_asset(&item.id, kind).await?;
        if !item.value.status(kind, "queued") {
            item.value.tasks.remove(kind);
        }
        if kind == "img" {
            item.value.scene = Some(String::new());
        }
    }
    item.value.entry = next;
    Ok(())
}
fn editable(item: Option<Item>, revision: Option<i32>) -> Result<Item, ApiError> {
    let item = item.ok_or_else(absent)?;
    if item.value.active() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "这条词条正在生成，请稍候。",
        ));
    }
    if Some(item.revision) != revision {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "草稿已更新，请刷新后再试。",
        ));
    }
    Ok(item)
}
pub(crate) fn revision(value: &Value) -> Option<i32> {
    value
        .as_f64()
        .filter(|v| v.fract() == 0.0 && (f64::from(i32::MIN)..=f64::from(i32::MAX)).contains(v))
        .map(|v| v as i32)
}
pub(crate) fn header_revision(req: &Request) -> Option<i32> {
    header_str(req.headers(), "x-atlas-revision")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .and_then(|v| revision(&json!(v)))
}
fn selection(value: &Value, stages: &[&'static str]) -> Vec<&'static str> {
    stages
        .iter()
        .copied()
        .filter(|kind| array(value).iter().any(|v| v == kind))
        .collect()
}
async fn mark_queued(
    state: &AppState,
    db: &mut Session,
    item: &mut Item,
    kinds: &[&str],
) -> Result<(), ApiError> {
    if kinds.is_empty() {
        return Ok(());
    }
    let flags = state.providers.flags();
    if kinds.iter().any(|&k| flags[k] != true) {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "所选生成服务尚未配置。",
        ));
    }
    let limit =
        configured("ATLAS_DAILY_GENERATIONS").map_or(300.0, |s| s.parse().unwrap_or(f64::NAN));
    db.charge(&item.owner, kinds.len() as i32, limit).await?;
    for kind in kinds {
        item.value.tasks.insert((*kind).into(), Task::new("queued"));
    }
    db.save(item).await
}
fn make_item(
    state: &AppState,
    owner: &str,
    word: &str,
    key: String,
    row: &Value,
) -> Result<Item, ApiError> {
    let public_id = state.bundled.matching(&key).map(str::to_owned);
    let mut entry = public_id
        .as_deref()
        .and_then(|id| state.bundled.get(id))
        .cloned()
        .unwrap_or_else(|| json!({}));
    let id = Uuid::new_v4().to_string();
    let level = trimmed(&row["cefr"], 300);
    let topic = trimmed(&row["topic"], 300);
    if (!level.is_empty() && !state.bundled.levels.contains(&level))
        || (!topic.is_empty() && !state.bundled.topics.contains(&topic))
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "有单词使用了未知的难度或主题。",
        ));
    }
    if !level.is_empty() {
        entry["cefr"] = json!(level);
    }
    if !topic.is_empty() {
        entry["topic"] = json!(topic);
    }
    let entry = normalize(
        &entry,
        &id,
        word,
        &state.bundled.levels,
        &state.bundled.topics,
    );
    let value = Data {
        entry,
        public_id,
        target: None,
        scene: None,
        hint: trimmed(&row["hint"], 160),
        level: Some(level),
        topic: Some(topic),
        tasks: Default::default(),
    };
    Ok(Item {
        id,
        owner: owner.into(),
        word_key: key,
        revision: 1,
        value,
    })
}
async fn import(state: &AppState, req: Request, owner: &str) -> Result<Response, ApiError> {
    if state.config.managed() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "请通过公共图鉴收藏词条，导入由管理员处理。",
        ));
    }
    let input = json_body(req, 128_000).await?;
    let rows = array(&input["rows"]);
    if !(1..=50).contains(&rows.len()) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "每批可添加 1–50 个单词。",
        ));
    }
    let requested = selection(
        &input["generate"],
        &["text", "img", "uk", "us", "ex", "ex2"],
    );
    let mut db = Session::begin(&state.db, true).await?;
    let mut created = 0;
    let mut skipped = 0;
    for row in rows {
        let word = trimmed(&row["word"], 81);
        if !valid_word(&word) {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "请检查单词格式，每个词或短语最多 80 个字符。",
            ));
        }
        let key = word_key(&word);
        if db.by_word(owner, "saved", &key).await?.is_some()
            || db.by_word(owner, "draft", &key).await?.is_some()
        {
            skipped += 1;
            continue;
        }
        let mut item = make_item(state, owner, &word, key, row)?;
        db.insert(&item, "draft").await?;
        let public = item
            .value
            .public_id
            .as_deref()
            .and_then(|id| state.bundled.get(id));
        let kinds = requested
            .iter()
            .copied()
            .filter(|kind| {
                public.is_none()
                    || !item.value.hint.is_empty()
                    || (*kind != "text"
                        && public.and_then(|v| v["m"].as_u64()).unwrap_or(0) & bit(kind) == 0)
            })
            .collect::<Vec<_>>();
        mark_queued(state, &mut db, &mut item, &kinds).await?;
        created += 1;
    }
    db.commit().await?;
    state.personal_wake.notify_waiters();
    Ok(response(
        json!({"created":created,"skipped":skipped}),
        StatusCode::CREATED,
    ))
}
async fn confirm(state: &AppState, req: Request, owner: &str) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let drafts = array(&input["drafts"]);
    if !(1..=50).contains(&drafts.len()) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请选择 1–50 条草稿。",
        ));
    }
    let mut db = Session::begin(&state.db, true).await?;
    let mut ids = Vec::new();
    for draft in drafts {
        let item = editable(
            db.item(owner, "draft", &trimmed(&draft["id"], 300)).await?,
            revision(&draft["revision"]),
        )?;
        let entry = &item.value.entry;
        if !publishable(entry) {
            return Err(ApiError::message(
                StatusCode::BAD_REQUEST,
                format!(
                    "{} 需要有释义，所填例句须同时有英文和译文。",
                    text(&entry["w"])
                ),
            ));
        }
        let existing = saved_source(&mut db, &item).await?;
        let id = existing
            .as_ref()
            .map(|v| v.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        let mut value = item.value.clone();
        value.target = None;
        value.tasks.clear();
        value.entry["id"] = json!(id);
        value.entry["ex"] = json!(
            array(&entry["ex"])
                .iter()
                .filter(|e| !text(&e["en"]).is_empty())
                .collect::<Vec<_>>()
        );
        if let Some(mut old) = existing {
            for kind in MEDIA {
                if !same_content(entry, &old.value.entry, kind) {
                    db.delete_asset(&id, kind).await?;
                }
            }
            old.value = value;
            db.save(&mut old).await?;
        } else {
            let saved = Item {
                id: id.clone(),
                owner: owner.into(),
                word_key: item.word_key.clone(),
                revision: 1,
                value,
            };
            db.insert(&saved, "saved").await?;
        }
        db.copy_assets(&id, &item.id).await?;
        db.delete(&item).await?;
        ids.push(id);
    }
    db.commit().await?;
    Ok(api_json(json!({"ids":ids})))
}
async fn edit(state: &AppState, owner: &str, id: &str) -> Result<Response, ApiError> {
    let mut db = Session::begin(&state.db, true).await?;
    let saved = db.item(owner, "saved", id).await?.ok_or_else(absent)?;
    if let Some(draft) = db.by_word(owner, "draft", &saved.word_key).await? {
        db.commit().await?;
        return Ok(api_json(json!({"id":draft.id})));
    }
    let mut draft = saved;
    draft.value.target = Some(draft.id);
    draft.id = Uuid::new_v4().to_string();
    draft.revision = 1;
    draft.value.entry["id"] = json!(draft.id);
    draft.value.tasks.clear();
    db.insert(&draft, "draft").await?;
    db.commit().await?;
    Ok(response(json!({"id":draft.id}), StatusCode::CREATED))
}
async fn edit_draft(
    state: &AppState,
    req: Request,
    owner: &str,
    id: &str,
    action: &str,
) -> Result<Response, ApiError> {
    let method = req.method().clone();
    if method == Method::PUT && MEDIA.contains(&action) {
        let rev = header_revision(&req);
        let bytes = raw_body(req, MAX_ASSET).await?;
        let mut db = Session::begin(&state.db, true).await?;
        let mut item = editable(db.item(owner, "draft", id).await?, rev)?;
        let mime = mime(action, &bytes).ok_or_else(|| {
            ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "请上传 PNG、JPEG、WebP 图片或 MP3 音频。",
            )
        })?;
        if matches!(action, "ex" | "ex2") && example(&item.value.entry, action).is_empty() {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "请先保存对应词条或例句。",
            ));
        }
        db.put_asset(&state.storage, id, action, mime, &bytes)
            .await?;
        item.value.tasks.insert(action.into(), Task::new("ready"));
        db.save(&mut item).await?;
        let result = present(state, &mut db, &item).await?;
        db.commit().await?;
        return Ok(api_json(result));
    }
    if !matches!(
        (&method, action),
        (&Method::PATCH | &Method::DELETE, "") | (&Method::POST, "generate")
    ) {
        return Err(route_not_found());
    }
    if action == "generate" && state.config.managed() {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "素材生成由管理员处理。",
        ));
    }
    let input = json_body(req, 128_000).await?;
    let mut db = Session::begin(&state.db, true).await?;
    let mut item = editable(
        db.item(owner, "draft", id).await?,
        revision(&input["revision"]),
    )?;
    let result = match method {
        Method::PATCH => {
            let next = normalize(
                &input["entry"],
                id,
                text(&item.value.entry["w"]),
                &state.bundled.levels,
                &state.bundled.topics,
            );
            item.value.hint = trimmed(&input["hint"], 160);
            item.value.level = Some(text(&next["cefr"]).into());
            item.value.topic = Some(text(&next["topic"]).into());
            change_entry(&mut db, &mut item, next).await?;
            db.save(&mut item).await?;
            present(state, &mut db, &item).await?
        }
        Method::DELETE => {
            db.delete(&item).await?;
            json!({})
        }
        _ => {
            let kinds = selection(&input["kinds"], &STAGES);
            if kinds.is_empty() {
                return Err(ApiError::new(
                    StatusCode::BAD_REQUEST,
                    "请选择要重新生成的内容。",
                ));
            }
            if item.value.status("text", "failed")
                && !array(&item.value.entry["senses"]).is_empty()
                && !kinds.contains(&"text")
            {
                item.value.tasks.remove("text");
            }
            mark_queued(state, &mut db, &mut item, &kinds).await?;
            present(state, &mut db, &item).await?
        }
    };
    db.commit().await?;
    if action == "generate" {
        state.personal_wake.notify_waiters();
    }
    Ok(api_json(result))
}
async fn media(
    state: &AppState,
    req: Request,
    owner: &str,
    id: &str,
    kind: &str,
) -> Result<Response, ApiError> {
    let mut db = Session::begin(&state.db, false).await?;
    let asset = db.get_asset(owner, id, kind).await?;
    let fallback = if asset.is_none() && state.config.managed() {
        let item = match db.item(owner, "draft", id).await? {
            Some(item) => Some(item),
            None => db.item(owner, "saved", id).await?,
        };
        match item {
            Some(item) => source(state, &mut db, &item, kind).await?,
            None => None,
        }
    } else {
        None
    };
    db.commit().await?;
    let missing = || ApiError::new(StatusCode::NOT_FOUND, "找不到这项素材。");
    let (mime, bytes) = if let Some((mime, key)) = asset {
        (mime, state.storage.get(&key).await?)
    } else if let Some(AssetSource::Bundled(id)) = fallback {
        let mime = if kind == "img" {
            "image/webp"
        } else {
            "audio/mpeg"
        };
        (
            mime.into(),
            state
                .storage
                .original(&id, kind)
                .await?
                .ok_or_else(missing)?,
        )
    } else {
        return Err(missing());
    };
    Ok(payload(
        req.method(),
        req.headers(),
        bytes,
        &mime,
        RangeMode::Personal,
    ))
}
pub(crate) async fn handle(
    state: &AppState,
    route: &str,
    req: Request,
    user: User,
) -> Result<Response, ApiError> {
    let owner = &user.id;
    match (route, req.method()) {
        ("/profile", &Method::POST) => return profile::update(state, req, user).await,
        ("/import", &Method::POST) => return import(state, req, owner).await,
        ("/confirm", &Method::POST) => return confirm(state, req, owner).await,
        ("/saved" | "/drafts", &Method::GET) => {
            let saved = route == "/saved";
            let mut db = Session::begin(&state.db, false).await?;
            let mut entries = Vec::new();
            for item in db
                .list(owner, if saved { "saved" } else { "draft" })
                .await?
            {
                entries.push(present(state, &mut db, &item).await?);
            }
            db.commit().await?;
            return Ok(api_json(
                json!({"owner":owner,(if saved {"entries"} else {"drafts"}):entries}),
            ));
        }
        _ => {}
    }
    static PATH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^/(saved|drafts|media|avatar)/([a-f0-9-]+)(?:/([a-z0-9]+))?$").unwrap()
    });
    let matched = PATH.captures(route).ok_or_else(route_not_found)?;
    let action = matched.get(3).map_or("", |m| m.as_str());
    let id = &matched[2];
    match (&matched[1], req.method()) {
        ("saved", &Method::POST) if action == "edit" => edit(state, owner, id).await,
        ("drafts", _) => edit_draft(state, req, owner, id, action).await,
        ("media", &Method::GET | &Method::HEAD) if MEDIA.contains(&action) => {
            media(state, req, owner, id, action).await
        }
        ("avatar", &Method::GET | &Method::HEAD)
            if action.len() == 24
                && action
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) =>
        {
            profile::avatar(state, req, owner, id, action).await
        }
        _ => Err(route_not_found()),
    }
}
