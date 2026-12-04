use std::{collections::HashMap, sync::LazyLock};

use axum::{
    extract::Request,
    http::{Method, StatusCode},
    response::Response,
};
use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::{
    account,
    http::{ApiError, AppState, api_json, check_mutation, json_body},
};

const PROGRESS_COLUMNS: &str = "revision,progress,mutation_id,recent_mutations";
const PROGRESS_TABLE: &str = "word_atlas_personal.learning_progress";

#[derive(sqlx::FromRow, Serialize)]
struct Progress {
    revision: i32,
    progress: Value,
    mutation_id: Option<String>,
    recent_mutations: Vec<String>,
}

fn invalid_method() -> ApiError {
    ApiError::new(StatusCode::METHOD_NOT_ALLOWED, "不支持此操作。")
}

async fn read_progress(
    pool: &PgPool,
    owner: &str,
    dataset: &str,
) -> Result<Option<Progress>, ApiError> {
    Ok(sqlx::query_as(&format!(
        "SELECT {PROGRESS_COLUMNS} FROM {PROGRESS_TABLE} WHERE owner=$1 AND dataset=$2"
    ))
    .bind(owner)
    .bind(dataset)
    .fetch_optional(pool)
    .await?)
}

async fn progress(
    pool: &PgPool,
    req: Request,
    owner: &str,
    dataset: &str,
) -> Result<Response, ApiError> {
    if req.method() == Method::GET {
        let value = read_progress(pool, owner, dataset)
            .await?
            .unwrap_or(Progress {
                revision: 0,
                progress: Value::Null,
                mutation_id: None,
                recent_mutations: vec![],
            });
        return Ok(api_json(json!(value)));
    }
    if req.method() != Method::PUT {
        return Err(invalid_method());
    }
    let input = json_body(req, 6 * 1024 * 1024).await?;
    let value = &input["progress"];
    let mutation = input["mutationId"].as_str().unwrap_or_default();
    static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f-]{36}$").unwrap());
    if !ID.is_match(mutation)
        || value["version"].as_f64() != Some(2.0)
        || value["datasetId"].as_str() != Some(dataset)
        || !["cards", "days"].iter().all(|key| value[key].is_object())
        || !["bookmarks", "mistakes", "typing"]
            .iter()
            .all(|key| value[key].is_array())
        || !value
            .get("session")
            .is_some_and(|session| session.is_null() || session.is_object())
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "学习记录格式有误。"));
    }
    let revision = input["revision"]
        .as_f64()
        .filter(|&n| (0.0..i32::MAX as f64).contains(&n) && n.fract() == 0.0)
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "学习记录格式有误。"))?
        as i32;
    let row: Option<Progress> = if revision == 0 {
        sqlx::query_as(&format!(
            "INSERT INTO {PROGRESS_TABLE}(owner,dataset,progress,mutation_id,recent_mutations)
             VALUES ($1,$2,$3,$4,ARRAY[$4]::text[]) ON CONFLICT DO NOTHING RETURNING {PROGRESS_COLUMNS}",
        )).bind(owner).bind(dataset).bind(value).bind(mutation).fetch_optional(pool).await?
    } else {
        sqlx::query_as(&format!(
            "UPDATE {PROGRESS_TABLE} SET progress=$3,mutation_id=$4,revision=revision+1,updated_at=now(),
             recent_mutations=recent_mutations[GREATEST(cardinality(recent_mutations)-62,1):] || $4::text
             WHERE owner=$1 AND dataset=$2 AND revision=$5 RETURNING {PROGRESS_COLUMNS}",
        )).bind(owner).bind(dataset).bind(value).bind(mutation).bind(revision).fetch_optional(pool).await?
    };
    if let Some(row) = row {
        return Ok(api_json(json!(row)));
    }
    if let Some(row) = read_progress(pool, owner, dataset).await?
        && (row.mutation_id.as_deref() == Some(mutation)
            || row.recent_mutations.iter().any(|id| id == mutation))
    {
        return Ok(api_json(json!(row)));
    }
    Err(ApiError::new(
        StatusCode::CONFLICT,
        "学习记录已在其他设备更新，正在合并。",
    ))
}

fn valid_preference(key: &str, value: &Value) -> bool {
    let one_of = |options: &[&str]| value.as_str().is_some_and(|text| options.contains(&text));
    let number = |min: f64, max: f64, integer: bool| {
        value
            .as_f64()
            .is_some_and(|n| (min..=max).contains(&n) && (!integer || n.fract() == 0.0))
    };
    match key {
        "accent" => one_of(&["uk", "us"]),
        "autoplay" | "sfx" | "spell" | "onboarded" | "splash" | "galaxyHelloSeen" => {
            value.is_boolean()
        }
        "dailyNew" => number(0.0, 100.0, true),
        "retention" => number(0.7, 0.97, false),
        "theme" => one_of(&["system", "light", "dark"]),
        "startLevel" => number(0.0, 5.0, true),
        "dataset" => one_of(&["open", "personal"]),
        "ambience" => one_of(&[
            "off", "stars", "rain", "sea", "forest", "fire", "voyage", "cafe",
        ]),
        "ambienceVolume" => number(0.0, 1.0, false),
        "atlasView" => one_of(&["grid", "list", "galaxy"]),
        "splashSeenDay" => {
            static DATE: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"^(?:[0-9]{4}-[0-9]{2}-[0-9]{2})?$").unwrap());
            value.as_str().is_some_and(|date| DATE.is_match(date))
        }
        _ => false,
    }
}

async fn preferences(pool: &PgPool, req: Request, owner: &str) -> Result<Response, ApiError> {
    if req.method() == Method::GET {
        let value: Option<Value> = sqlx::query_scalar(
            "SELECT preferences FROM word_atlas_personal.user_preferences WHERE owner=$1",
        )
        .bind(owner)
        .fetch_optional(pool)
        .await?;
        return Ok(api_json(
            json!({"preferences": value.unwrap_or_else(|| json!({}))}),
        ));
    }
    if req.method() != Method::PATCH {
        return Err(invalid_method());
    }
    let patch = json_body(req, 4096).await?;
    if !patch.as_object().is_some_and(|fields| {
        !fields.is_empty()
            && fields
                .iter()
                .all(|(key, value)| valid_preference(key, value))
    }) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "偏好设置格式有误。"));
    }
    let value: Value = sqlx::query_scalar(
        "INSERT INTO word_atlas_personal.user_preferences(owner,preferences) VALUES($1,$2)
         ON CONFLICT(owner) DO UPDATE SET preferences=user_preferences.preferences || excluded.preferences,updated_at=now()
         RETURNING preferences",
    ).bind(owner).bind(patch).fetch_one(pool).await?;
    Ok(api_json(json!({"preferences":value})))
}

pub(crate) async fn handle(
    state: &AppState,
    is_progress: bool,
    req: Request,
) -> Result<Response, ApiError> {
    check_mutation(&state.config, &req)?;
    let user = account::require(account::current(state, req.headers()).await?)?;
    account::require_password_changed(&user)?;
    let pool = &state.db;
    let group = match (is_progress, req.method()) {
        (true, &Method::PUT) => Some("progress:account"),
        (false, &Method::PATCH) => Some("preferences:account"),
        _ => None,
    };
    if let Some(group) = group {
        state
            .limits
            .check(&state.db, &[(group, &user.id, 180)])
            .await?;
    }
    let mut query = HashMap::new();
    for (key, value) in
        url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
    {
        query
            .entry(key.into_owned())
            .or_insert_with(|| value.into_owned());
    }
    let dataset = query.get("dataset").map_or("", String::as_str);
    if is_progress
        && dataset != state.config.catalog_id
        && dataset != format!("account-{}", user.id)
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "无效的学习词库。"));
    }
    if query.get("owner") != Some(&user.id) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "账号已切换，请重新打开页面。",
        ));
    }
    if is_progress {
        progress(pool, req, &user.id, dataset).await
    } else {
        preferences(pool, req, &user.id).await
    }
}
