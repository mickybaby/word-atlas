mod imports;
mod queue;

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use axum::{
    extract::Request,
    http::{Method, StatusCode},
    response::Response,
};
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::{
    account::User,
    content::{
        MAX_ASSET, MEDIA, array, bit, example, mime, normalize, publishable, same_content, text,
        trimmed, valid_word, word_key,
    },
    database::hash,
    http::{ApiError, AppState, api_json, json_body, raw_body},
    media::{RangeMode, payload},
    personal::{header_revision, revision},
};

pub(crate) use queue::worker;
const STATES: [&str; 3] = ["published", "draft", "withdrawn"];
const FIELDS: &str = r#"id, entry, topic, stage, assets, revision, to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at"#;

#[derive(sqlx::FromRow)]
struct Entry {
    id: String,
    entry: Value,
    topic: String,
    stage: String,
    assets: Value,
    revision: i32,
    updated_at: String,
}
#[derive(sqlx::FromRow, Serialize)]
struct Topic {
    id: String,
    name: String,
    position: i32,
    enabled: bool,
    published: i32,
    drafts: i32,
}
async fn all_topics(conn: &mut PgConnection) -> Result<Vec<Topic>, ApiError> {
    Ok(sqlx::query_as(
        "SELECT t.*,count(e.id) FILTER (WHERE e.stage='published')::int AS published,
        count(e.id) FILTER (WHERE e.stage='draft')::int AS drafts FROM word_atlas.topics t
        LEFT JOIN word_atlas.entries e ON e.topic=t.id GROUP BY t.id ORDER BY t.position,t.name",
    )
    .fetch_all(conn)
    .await?)
}
fn enabled(topics: &[Topic], current: Option<&str>) -> Vec<String> {
    topics
        .iter()
        .filter(|t| t.enabled || current == Some(t.id.as_str()))
        .map(|t| t.id.clone())
        .collect()
}
fn missing() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "找不到词条。")
}
fn unknown() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "找不到这个请求。")
}
fn conflict() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, "词条已更新，请刷新后重试。")
}
fn sql_error(error: sqlx::Error) -> ApiError {
    if error
        .as_database_error()
        .is_some_and(|e| e.is_unique_violation())
    {
        ApiError::new(StatusCode::CONFLICT, "同名词条或主题已存在。")
    } else {
        error.into()
    }
}
fn reply(value: Value, status: StatusCode) -> Response {
    let mut result = api_json(value);
    *result.status_mut() = status;
    result
}
async fn transaction(pool: &PgPool) -> Result<Transaction<'static, Postgres>, ApiError> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(851842)")
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}
async fn get(conn: &mut PgConnection, id: &str) -> Result<Entry, ApiError> {
    sqlx::query_as(&format!(
        "SELECT {FIELDS} FROM word_atlas.entries WHERE id=$1"
    ))
    .bind(id)
    .fetch_optional(conn)
    .await?
    .ok_or_else(missing)
}
fn check_revision(row: &Entry, revision: Option<i32>) -> Result<(), ApiError> {
    if Some(row.revision) != revision {
        Err(conflict())
    } else {
        Ok(())
    }
}
fn check_publishable(entry: &Value) -> Result<(), ApiError> {
    if !publishable(entry) {
        Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "发布前请填写释义，并为使用的例句填写英文和译文。",
        ))
    } else {
        Ok(())
    }
}
async fn no_jobs(conn: &mut PgConnection, id: &str, message: &'static str) -> Result<(), ApiError> {
    if sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM word_atlas.jobs WHERE entry_id=$1 AND state IN ('queued','running'))")
        .bind(id).fetch_one(conn).await? {
        Err(ApiError::new(StatusCode::CONFLICT,message))
    } else { Ok(()) }
}
const COMPONENT: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');
fn url(state: &AppState, id: &str, kind: &str, asset: &Value, thumb: bool) -> Option<String> {
    let key = asset["key"].as_str().filter(|s| !s.is_empty())?;
    let version = key
        .rsplitn(3, '/')
        .take(2)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("-");
    let id = utf8_percent_encode(id, COMPONENT);
    let version = utf8_percent_encode(&version, COMPONENT);
    let thumb = if kind == "img" && thumb && !text(&asset["thumb"]).is_empty() {
        "&size=thumb"
    } else {
        ""
    };
    Some(format!(
        "{}/catalog/media/{id}/{kind}?v={version}{thumb}",
        state.config.prefix
    ))
}
fn output(state: &AppState, row: &Entry) -> Value {
    let mut media = serde_json::Map::new();
    let mut m = 0;
    for kind in MEDIA {
        if let Some(path) = url(state, &row.id, kind, &row.assets[kind], false) {
            media.insert(kind.into(), json!(path));
            m |= bit(kind);
        }
    }
    let mut entry = row.entry.clone();
    entry["topic"] = json!(row.topic);
    entry["m"] = json!(m);
    entry["media"] = json!(media);
    json!({"id":row.id,"stage":row.stage,"revision":row.revision,"updatedAt":row.updated_at,"entry":entry})
}
fn retained(row: &Entry, entry: &Value) -> Value {
    let kept = row
        .assets
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, _)| same_content(&row.entry, entry, k))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect::<serde_json::Map<String, Value>>();
    Value::Object(kept)
}
fn entry_fields(
    state: &AppState,
    input: &Value,
    id: &str,
    current: Option<&str>,
    topics: &[Topic],
) -> Result<Value, ApiError> {
    let word = trimmed(&input["w"], 81);
    if !valid_word(&word) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请输入有效的英文单词或短语，最多 80 个字符。",
        ));
    }
    if !state
        .bundled
        .levels
        .iter()
        .any(|s| s == text(&input["cefr"]))
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请选择 A1–C2 难度。",
        ));
    }
    let allowed = enabled(topics, current);
    if !allowed.iter().any(|s| s == text(&input["topic"])) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请选择已启用的主题。",
        ));
    }
    Ok(normalize(input, id, &word, &state.bundled.levels, &allowed))
}
async fn update(
    conn: &mut PgConnection,
    id: &str,
    entry: &Value,
    assets: &Value,
    stage: Option<&str>,
) -> Result<Entry, ApiError> {
    let word = text(&entry["w"]);
    sqlx::query_as(&format!("UPDATE word_atlas.entries SET entry=$2, word_key=CASE WHEN entry->>'w'=$3 THEN word_key ELSE $6 END,
        topic=$4,assets=$5, stage=COALESCE($7,stage),revision=revision+1,updated_at=now() WHERE id=$1 RETURNING {FIELDS}"))
        .bind(id).bind(entry).bind(word).bind(text(&entry["topic"])).bind(assets).bind(word_key(word)).bind(stage)
        .fetch_one(conn).await.map_err(sql_error)
}
async fn put_asset(
    state: &AppState,
    id: &str,
    kind: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<Value, ApiError> {
    let key = format!("catalog/{id}/{kind}/{}", hash(bytes));
    state.storage.put(&key, mime, bytes).await?;
    Ok(json!({"key":key,"mime":mime}))
}
fn query_map(req: &Request) -> HashMap<String, String> {
    let mut query = HashMap::new();
    for (key, value) in
        url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
    {
        query
            .entry(key.into_owned())
            .or_insert_with(|| value.into_owned());
    }
    query
}
fn get_query<'a>(query: &'a HashMap<String, String>, key: &str) -> &'a str {
    query.get(key).map_or("", String::as_str)
}
fn query_trim(query: &HashMap<String, String>, key: &str, max: usize) -> String {
    trimmed(&json!(get_query(query, key)), max)
}

pub(crate) async fn handle(
    state: &AppState,
    route: &str,
    req: Request,
    user: User,
) -> Result<Response, ApiError> {
    let pool = &state.db;
    if route.starts_with("/catalog/") {
        return public(state, pool, req, route, &user).await;
    }
    if !route.starts_with("/admin/") {
        return Err(unknown());
    }
    if user.role != "admin" {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "需要管理员权限。"));
    }
    let query = query_map(&req);
    match (route, req.method()) {
        ("/admin/topics", &Method::GET) => Ok(api_json(json!({
            "topics":all_topics(&mut *pool.acquire().await?).await?, "levels":state.bundled.levels,"capabilities":state.providers.flags()}))),
        ("/admin/topics", &Method::POST) => topic_edit(pool, req, None).await,
        ("/admin/recommend", &Method::POST) => recommend(state, pool, req).await,
        ("/admin/entries/batch", &Method::POST) => batch(pool, req).await,
        ("/admin/entries", &Method::GET) => list(state, pool, &query).await,
        ("/admin/entries", &Method::POST) => create(state, pool, req).await,
        ("/admin/imports", &Method::GET) => imports::list(pool).await,
        ("/admin/imports" | "/admin/imports/preview", &Method::POST) => {
            imports::submit(state, pool, req, &user.name, route.ends_with("/preview")).await
        }
        ("/admin/jobs", &Method::GET) => queue::list(pool, &query).await,
        _ => {
            static DETAIL: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(
                    r"^/admin/(entries|topics|imports|jobs)/([a-z0-9_.-]+)(?:/([a-z0-9-]+))?$",
                )
                .unwrap()
            });
            let parts = DETAIL.captures(route).ok_or_else(unknown)?;
            let id = &parts[2];
            let action = parts.get(3).map_or("", |m| m.as_str());
            match (&parts[1], req.method(), action) {
                ("topics", &Method::PATCH, "") => topic_edit(pool, req, Some(id)).await,
                ("topics", &Method::POST, "migrate") => migrate_topic(pool, req, id).await,
                ("entries", &Method::GET, "") => Ok(api_json(output(
                    state,
                    &get(&mut *pool.acquire().await?, id).await?,
                ))),
                ("entries", &Method::PATCH, "") => edit(state, pool, req, id).await,
                ("entries", &Method::POST, "publish" | "withdraw" | "generate") => {
                    action_entry(state, pool, req, id, action).await
                }
                ("entries", &Method::PUT, kind) if MEDIA.contains(&kind) => {
                    upload(state, pool, req, id, kind).await
                }
                ("imports", &Method::GET, "") => imports::get(pool, id).await,
                ("jobs", &Method::POST, "retry") => queue::retry(state, pool, id).await,
                _ => Err(unknown()),
            }
        }
    }
}

async fn public(
    state: &AppState,
    pool: &PgPool,
    req: Request,
    route: &str,
    user: &User,
) -> Result<Response, ApiError> {
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return Err(ApiError::new(
            StatusCode::METHOD_NOT_ALLOWED,
            "不支持此操作。",
        ));
    }
    if route == "/catalog/index" {
        let topics = all_topics(&mut *pool.acquire().await?).await?;
        let mut rows: Vec<Entry> = sqlx::query_as(&format!(
            "SELECT {FIELDS} FROM word_atlas.entries WHERE stage='published' ORDER BY word_key,id"
        ))
        .fetch_all(pool)
        .await?;
        rows.sort_by_key(|row| {
            state
                .bundled
                .order
                .get(&row.id)
                .copied()
                .unwrap_or(usize::MAX)
        });
        let indexes: HashMap<_, _> = topics
            .iter()
            .enumerate()
            .map(|(i, t)| (t.id.as_str(), i))
            .collect();
        let mut words = Vec::new();
        let mut media = Vec::new();
        let mut examples = 0;
        let mut illustrated = 0;
        for row in rows {
            let sense = &row.entry["senses"][0];
            let hint = [text(&sense["pos"]), text(&sense["zh"])]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            let ipa = row.entry["uk"]
                .as_str()
                .filter(|v| !v.is_empty())
                .unwrap_or(text(&row.entry["us"]));
            let level = state
                .bundled
                .levels
                .iter()
                .position(|v| v == text(&row.entry["cefr"]))
                .unwrap_or(0);
            let topic = indexes.get(row.topic.as_str());
            let mut urls = vec![json!(row.id)];
            let mut m = 0;
            for kind in MEDIA {
                let path = url(state, &row.id, kind, &row.assets[kind], true);
                if path.is_some() {
                    m |= bit(kind);
                }
                urls.push(json!(path));
            }
            if m != 0 {
                media.push(urls);
            }
            if m & bit("img") != 0 {
                illustrated += 1;
            }
            examples += array(&row.entry["ex"]).len();
            words.push(json!([row.id, row.entry["w"], hint, ipa, level, topic, m]));
        }
        return Ok(api_json(
            json!({"id":state.bundled.index["id"],"name":state.bundled.index["name"],
            "count":words.len(),"topics":topics.iter().map(|t|json!([t.id,t.name])).collect::<Vec<_>>(),
            "cefr":state.bundled.levels,"words":words,"media":media,"examples":examples,"illustrated":illustrated}),
        ));
    }
    static ROUTE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^/catalog/(entry|media)/([a-z0-9_.-]+)(?:/(img|uk|us|ex|ex2))?$").unwrap()
    });
    let parts = ROUTE.captures(route).ok_or_else(missing)?;
    let row = get(&mut *pool.acquire().await?, &parts[2]).await?;
    if row.stage != "published" && user.role != "admin" {
        return Err(missing());
    }
    let kind = parts.get(3).map_or("", |m| m.as_str());
    if &parts[1] == "entry" && kind.is_empty() {
        return Ok(api_json(output(state, &row)["entry"].clone()));
    }
    let asset = &row.assets[kind];
    if &parts[1] != "media" || text(&asset["key"]).is_empty() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "找不到素材。"));
    }
    let thumb = kind == "img"
        && get_query(&query_map(&req), "size") == "thumb"
        && !text(&asset["thumb"]).is_empty();
    let bytes = state
        .storage
        .get(text(&asset[if thumb { "thumb" } else { "key" }]))
        .await?;
    let mime = asset["mime"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(if kind == "img" {
            "image/webp"
        } else {
            "audio/mpeg"
        });
    Ok(payload(
        req.method(),
        req.headers(),
        bytes,
        mime,
        RangeMode::Catalog,
    ))
}

async fn topic_edit(pool: &PgPool, req: Request, id: Option<&str>) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let name = trimmed(&input["name"], 81);
    let valid_pos = revision(&input["position"]).filter(|v| (-1_000_000..=1_000_000).contains(v));
    let enable = input["enabled"].as_bool();
    let mut tx = transaction(pool).await?;
    let result: Value = if let Some(id) = id {
        let invalid = || ApiError::new(StatusCode::BAD_REQUEST, "请检查主题名称、排序和状态。");
        if name.is_empty() || name.encode_utf16().count() > 80 {
            return Err(invalid());
        }
        let result = sqlx::query_scalar("UPDATE word_atlas.topics AS t SET name=$2,position=$3,enabled=$4 WHERE id=$1 RETURNING to_jsonb(t)")
            .bind(id).bind(name).bind(valid_pos.ok_or_else(invalid)?).bind(enable.ok_or_else(invalid)?)
            .fetch_optional(&mut *tx).await.map_err(sql_error)?.ok_or_else(||ApiError::new(StatusCode::NOT_FOUND,"找不到主题。"))?;
        let some: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM word_atlas.topics WHERE enabled)")
                .fetch_one(&mut *tx)
                .await?;
        if !some {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "请至少保留一个已启用主题。",
            ));
        }
        result
    } else {
        if name.is_empty()
            || name.encode_utf16().count() > 80
            || (!input["position"].is_null() && valid_pos.is_none())
        {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "请输入主题名称和有效排序。",
            ));
        }
        let pos = if let Some(pos) = valid_pos {
            pos
        } else {
            sqlx::query_scalar("SELECT COALESCE(max(position),0)+10 FROM word_atlas.topics")
                .fetch_one(&mut *tx)
                .await?
        };
        sqlx::query_scalar(
            "INSERT INTO word_atlas.topics AS t VALUES($1,$2,$3,$4) RETURNING to_jsonb(t)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(name)
        .bind(pos)
        .bind(enable != Some(false))
        .fetch_one(&mut *tx)
        .await
        .map_err(sql_error)?
    };
    tx.commit().await?;
    Ok(reply(
        result,
        if id.is_some() {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
    ))
}
async fn migrate_topic(pool: &PgPool, req: Request, id: &str) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let target = text(&input["target"]);
    let mut tx = transaction(pool).await?;
    let choices = all_topics(&mut tx).await?;
    if !choices.iter().any(|t| t.id == id)
        || id == target
        || !choices.iter().any(|t| t.id == target && t.enabled)
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请选择另一个已启用的目标主题。",
        ));
    }
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM word_atlas.jobs j JOIN word_atlas.entries e ON e.id=j.entry_id
        WHERE e.topic=$1 AND j.state IN ('queued','running'))",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    if active {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "该主题还有生成任务，请稍后迁移。",
        ));
    }
    let migrated = sqlx::query("UPDATE word_atlas.entries SET topic=$2,entry=jsonb_set(entry,'{topic}',to_jsonb($2::text)),
        revision=revision+1,updated_at=now() WHERE topic=$1").bind(id).bind(target).execute(&mut *tx).await?.rows_affected();
    tx.commit().await?;
    Ok(api_json(json!({"migrated":migrated})))
}
async fn recommend(state: &AppState, pool: &PgPool, req: Request) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let word = trimmed(&input["word"], 81);
    if !valid_word(&word) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请输入有效的英文单词或短语。",
        ));
    }
    if state.providers.flags()["text"] != true {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "文本生成服务尚未配置。",
        ));
    }
    let choices = all_topics(&mut *pool.acquire().await?).await?;
    let topics = choices
        .iter()
        .filter(|t| t.enabled)
        .map(|t| json!({"id":t.id,"name":t.name}))
        .collect::<Vec<_>>();
    let matched = state
        .providers
        .recommend(&word, &trimmed(&input["hint"], 160), json!(topics))
        .await
        .map_err(|err| {
            tracing::warn!(message = err, "topic recommendation failed");
            ApiError::unavailable()
        })?;
    if !choices.iter().any(|t| t.enabled && t.id == text(&matched)) {
        return Err(ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "AI 暂未匹配到已有主题，请手动选择或创建主题。",
        ));
    }
    Ok(api_json(json!({"topic":matched})))
}
fn next_stage(action: &str, entry: &Entry) -> Result<&'static str, ApiError> {
    if action == "publish" {
        check_publishable(&entry.entry)?;
        Ok("published")
    } else if entry.stage == "published" {
        Ok("withdrawn")
    } else {
        Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "只有已发布词条可以下架。",
        ))
    }
}
async fn batch(pool: &PgPool, req: Request) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let items = array(&input["items"]);
    let action = text(&input["action"]);
    if !matches!(action, "publish" | "withdraw")
        || !(1..=20).contains(&items.len())
        || items
            .iter()
            .map(|v| text(&v["id"]))
            .collect::<HashSet<_>>()
            .len()
            != items.len()
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请选择 1–20 条词条。",
        ));
    }
    let mut tx = transaction(pool).await?;
    for item in items {
        let row = get(&mut tx, text(&item["id"])).await?;
        check_revision(&row, revision(&item["revision"]))?;
        no_jobs(&mut tx, &row.id, "有词条正在生成，请稍后再操作。").await?;
        update(
            &mut tx,
            &row.id,
            &row.entry,
            &row.assets,
            Some(next_stage(action, &row)?),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(api_json(json!({"updated":items.len()})))
}
async fn list(
    state: &AppState,
    pool: &PgPool,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let stage = match get_query(query, "stage") {
        "" => "published",
        v => v,
    };
    if !STATES.contains(&stage) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "词条状态有误。"));
    }
    let page = get_query(query, "page")
        .parse::<f64>()
        .unwrap_or(1.0)
        .floor()
        .clamp(1.0, 100000.0) as i64;
    let page = page.max(1);
    let q = query_trim(query, "q", 80)
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let topic = get_query(query, "topic");
    let level = get_query(query, "level");
    let media = get_query(query, "media");
    let filter = "FROM word_atlas.entries WHERE stage=$1 AND (word_key ILIKE '%' || $2 || '%' OR (entry->'senses')::text ILIKE '%' || $2 || '%')
        AND ($3='' OR topic=$3) AND ($4='' OR entry->>'cefr'=$4)
        AND ($5='' OR ($5='missing-image' AND NOT jsonb_exists(assets,'img'))
          OR ($5='missing-audio' AND NOT jsonb_exists_all(assets,ARRAY['uk','us','ex','ex2'])))";
    let rows: Vec<Entry> = sqlx::query_as(&format!(
        "SELECT {FIELDS} {filter} ORDER BY word_atlas.entries.updated_at DESC,word_key,id LIMIT 20 OFFSET $6"
    ))
    .bind(stage)
    .bind(&q)
    .bind(topic)
    .bind(level)
    .bind(media)
    .bind((page - 1) * 20)
    .fetch_all(pool)
    .await?;
    let total: i32 = sqlx::query_scalar(&format!("SELECT count(*)::int {filter}"))
        .bind(stage)
        .bind(q)
        .bind(topic)
        .bind(level)
        .bind(media)
        .fetch_one(pool)
        .await?;
    Ok(api_json(
        json!({"items":rows.iter().map(|row|output(state,row)).collect::<Vec<_>>(),"total":total,"page":page}),
    ))
}
async fn create(state: &AppState, pool: &PgPool, req: Request) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let id = Uuid::new_v4().to_string();
    let mut tx = transaction(pool).await?;
    let mut entry = entry_fields(
        state,
        &input["entry"],
        &id,
        None,
        &all_topics(&mut tx).await?,
    )?;
    entry["hint"] = json!(trimmed(&input["hint"], 160));
    let row = insert(&mut tx, &id, &entry).await?;
    tx.commit().await?;
    Ok(reply(output(state, &row), StatusCode::CREATED))
}
async fn insert(conn: &mut PgConnection, id: &str, entry: &Value) -> Result<Entry, ApiError> {
    sqlx::query_as(&format!(
        "INSERT INTO word_atlas.entries(id,word_key,entry,topic,stage)
        VALUES($1,$2,$3,$4,'draft') RETURNING {FIELDS}"
    ))
    .bind(id)
    .bind(word_key(text(&entry["w"])))
    .bind(entry)
    .bind(text(&entry["topic"]))
    .fetch_one(conn)
    .await
    .map_err(sql_error)
}
async fn edit(
    state: &AppState,
    pool: &PgPool,
    req: Request,
    id: &str,
) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let mut tx = transaction(pool).await?;
    let existing = get(&mut tx, id).await?;
    check_revision(&existing, revision(&input["revision"]))?;
    no_jobs(&mut tx, id, "词条正在生成，请稍后再保存。").await?;
    let mut entry = entry_fields(
        state,
        &input["entry"],
        id,
        Some(&existing.topic),
        &all_topics(&mut tx).await?,
    )?;
    entry["hint"] = json!(trimmed(&input["hint"], 160));
    if !same_content(&existing.entry, &entry, "img") {
        entry["scene"] = json!("");
    } else if let Some(scene) = existing.entry.get("scene") {
        entry["scene"] = scene.clone();
    }
    if existing.stage == "published" {
        check_publishable(&entry)?;
    }
    let row = update(&mut tx, id, &entry, &retained(&existing, &entry), None).await?;
    tx.commit().await?;
    Ok(api_json(output(state, &row)))
}
async fn action_entry(
    state: &AppState,
    pool: &PgPool,
    req: Request,
    id: &str,
    action: &str,
) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let mut tx = transaction(pool).await?;
    let row = get(&mut tx, id).await?;
    check_revision(&row, revision(&input["revision"]))?;
    if action == "generate" {
        queue::enqueue(state, &mut tx, id, &input["kinds"]).await?;
        tx.commit().await?;
        return Ok(api_json(json!({"queued":true})));
    }
    no_jobs(&mut tx, id, "词条正在生成，请稍后再操作。").await?;
    let saved = update(
        &mut tx,
        id,
        &row.entry,
        &row.assets,
        Some(next_stage(action, &row)?),
    )
    .await?;
    tx.commit().await?;
    Ok(api_json(output(state, &saved)))
}
async fn upload(
    state: &AppState,
    pool: &PgPool,
    req: Request,
    id: &str,
    kind: &str,
) -> Result<Response, ApiError> {
    let rev = header_revision(&req);
    let bytes = raw_body(req, MAX_ASSET).await?;
    let mime = mime(kind, &bytes).ok_or_else(|| {
        ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "请上传 PNG、JPEG、WebP 或 MP3 文件。",
        )
    })?;
    let row = get(&mut *pool.acquire().await?, id).await?;
    check_revision(&row, rev)?;
    if example(&row.entry, kind).is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "请先保存对应例句。"));
    }
    let asset = put_asset(state, id, kind, mime, &bytes).await?;
    let mut tx = transaction(pool).await?;
    let mut row = get(&mut tx, id).await?;
    check_revision(&row, rev)?;
    no_jobs(&mut tx, id, "词条正在生成，请稍后上传。").await?;
    row.assets[kind] = asset;
    let row = update(&mut tx, id, &row.entry, &row.assets, None).await?;
    tx.commit().await?;
    Ok(api_json(output(state, &row)))
}
