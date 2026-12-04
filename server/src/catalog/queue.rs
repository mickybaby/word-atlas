use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use axum::{http::StatusCode, response::Response};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::{
    Entry, Topic, all_topics, check_publishable, check_revision, enabled, get, get_query,
    put_asset, query_trim, retained, transaction, update,
};
use crate::{
    content::{MAX_ASSET, STAGES, array, example, mime, normalize, text, trimmed},
    http::{ApiError, AppState, api_json},
};

pub(super) async fn enqueue(
    state: &AppState,
    db: &mut PgConnection,
    id: &str,
    kinds: &Value,
) -> Result<(), ApiError> {
    let list = array(kinds);
    if list.is_empty() || list.iter().any(|v| !STAGES.contains(&text(v))) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请选择要生成的内容。",
        ));
    }
    let flags = state.providers.flags();
    if list.iter().any(|v| flags[text(v)] != true) {
        return Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "所选生成服务尚未配置。",
        ));
    }
    let mut seen = HashSet::new();
    for value in list {
        let kind = text(value);
        if seen.insert(kind) {
            sqlx::query("INSERT INTO word_atlas.jobs(id,entry_id,kind) VALUES($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(Uuid::new_v4().to_string()).bind(id).bind(kind).execute(&mut *db).await?;
        }
    }
    Ok(())
}
pub(super) async fn retry(state: &AppState, pool: &PgPool, id: &str) -> Result<Response, ApiError> {
    let mut tx = transaction(pool).await?;
    let (entry, kind): (String, String) =
        sqlx::query_as("SELECT entry_id,kind FROM word_atlas.jobs WHERE id=$1 AND state='failed'")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "找不到可重试的生成任务。"))?;
    enqueue(state, &mut tx, &entry, &json!([kind])).await?;
    tx.commit().await?;
    Ok(api_json(json!({"queued":true})))
}
pub(super) async fn list(
    pool: &PgPool,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let rows: Vec<Value> = sqlx::query_scalar(
        r#"SELECT to_jsonb(j) || jsonb_build_object('word',e.entry->>'w',
        'started_at',to_char(j.started_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'created_at',to_char(j.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'finished_at',to_char(j.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        FROM word_atlas.jobs j JOIN word_atlas.entries e ON e.id=j.entry_id
        WHERE ($1='' OR j.state=$1) AND ($2='' OR j.kind=$2)
        AND ($3='' OR strpos(lower(e.entry->>'w'),lower($3))>0 OR strpos(j.id,$3)>0)
        ORDER BY j.created_at DESC LIMIT 100"#,
    )
    .bind(get_query(query, "state"))
    .bind(get_query(query, "kind"))
    .bind(query_trim(query, "q", 80))
    .fetch_all(pool)
    .await?;
    Ok(api_json(json!({"jobs":rows})))
}
struct Work {
    id: String,
    kind: String,
    entry: Entry,
    topics: Vec<Topic>,
}
async fn claim(pool: &PgPool) -> Result<Option<Work>, ApiError> {
    let mut tx = transaction(pool).await?;
    sqlx::query("UPDATE word_atlas.jobs SET state='failed',error='生成工作已中断，请重试。',finished_at=now()
        WHERE state='running' AND started_at<now()-interval '10 minutes'").execute(&mut *tx).await?;
    let job:Option<(String,String,String)>=sqlx::query_as("SELECT j.id,j.entry_id,j.kind FROM word_atlas.jobs j WHERE j.state='queued'
        AND NOT EXISTS(SELECT 1 FROM word_atlas.jobs active WHERE active.entry_id=j.entry_id AND active.state='running')
        ORDER BY j.created_at,j.id LIMIT 1").fetch_optional(&mut *tx).await?;
    let result = if let Some((id, entry, kind)) = job {
        sqlx::query("UPDATE word_atlas.jobs SET state='running',started_at=now() WHERE id=$1")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        Some(Work {
            id,
            kind,
            entry: get(&mut tx, &entry).await?,
            topics: all_topics(&mut tx).await?,
        })
    } else {
        None
    };
    tx.commit().await?;
    Ok(result)
}
async fn generate(state: &AppState, work: &Work) -> Result<(Value, Value), String> {
    let kind = work.kind.as_str();
    let row = &work.entry;
    if state.providers.flags()[kind] != true {
        return Err("所选生成服务尚未配置。".into());
    }
    if matches!(kind, "text" | "examples") {
        let sense = if kind == "examples" {
            Some(
                array(&row.entry["senses"])
                    .first()
                    .ok_or("请先填写释义。")?,
            )
        } else {
            None
        };
        let topics = enabled(&work.topics, Some(&row.topic));
        let result = state
            .providers
            .entry(
                text(&row.entry["w"]),
                text(&row.entry["hint"]),
                None,
                None,
                sense,
                &topics,
            )
            .await?;
        let mut changed = row.entry.clone();
        if kind == "examples" {
            changed["ex"] = result["ex"].clone();
        } else {
            if let Some(values) = result.as_object() {
                for (key, value) in values {
                    changed[key] = value.clone();
                }
            }
            changed["topic"] = if topics.contains(&text(&result["topic"]).to_owned()) {
                result["topic"].clone()
            } else {
                json!(row.topic)
            };
        }
        let mut next = normalize(
            &changed,
            &row.id,
            text(&row.entry["w"]),
            &state.bundled.levels,
            &topics,
        );
        next["scene"] = json!(trimmed(
            result
                .get("scene")
                .filter(|v| !v.is_null())
                .unwrap_or(&row.entry["scene"]),
            400
        ));
        if let Some(hint) = row.entry.get("hint") {
            next["hint"] = hint.clone();
        }
        check_publishable(&next).map_err(|err| err.reason().to_owned())?;
        let assets = retained(row, &next);
        return Ok((next, assets));
    }
    if array(&row.entry["senses"]).is_empty() || example(&row.entry, kind).is_empty() {
        return Err("请先填写释义及对应例句。".into());
    }
    let bytes = state
        .providers
        .media(kind, &row.entry, text(&row.entry["scene"]))
        .await?;
    let mime = mime(kind, &bytes)
        .filter(|_| bytes.len() <= MAX_ASSET)
        .ok_or("生成素材的格式或大小有误。")?;
    let mut assets = row.assets.clone();
    assets[kind] = put_asset(state, &row.id, kind, mime, &bytes)
        .await
        .map_err(|err| {
            if err.status() == StatusCode::SERVICE_UNAVAILABLE {
                err.reason().to_owned()
            } else {
                "无法写入 RustFS，请检查连接后重试。".into()
            }
        })?;
    Ok((row.entry.clone(), assets))
}
async fn finish(pool: &PgPool, work: &Work, entry: Value, assets: Value) -> Result<(), ApiError> {
    let mut tx = transaction(pool).await?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM word_atlas.jobs WHERE id=$1 AND state='running')",
    )
    .bind(&work.id)
    .fetch_one(&mut *tx)
    .await?;
    if active {
        let current = get(&mut tx, &work.entry.id).await?;
        check_revision(&current, Some(work.entry.revision))?;
        update(&mut tx, &work.entry.id, &entry, &assets, None).await?;
        sqlx::query("UPDATE word_atlas.jobs SET state='ready',finished_at=now() WHERE id=$1")
            .bind(&work.id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(())
}
pub(crate) async fn worker(state: Arc<AppState>) {
    let pool = &state.db;
    let mut interval = tokio::time::interval(Duration::from_millis(1600));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        interval.tick().await;
        let work = match claim(pool).await {
            Ok(Some(work)) => work,
            Ok(None) => continue,
            Err(err) => {
                tracing::error!(message = err.reason(), "catalog generation claim failed");
                continue;
            }
        };
        let result = match generate(&state, &work).await {
            Ok((entry, assets)) => finish(pool, &work, entry, assets)
                .await
                .map_err(|err| err.reason().to_owned()),
            Err(err) => Err(err),
        };
        if let Err(err)=result
            && let Err(error)=sqlx::query("UPDATE word_atlas.jobs SET state='failed',error=$2,finished_at=now() WHERE id=$1 AND state='running'")
                .bind(&work.id).bind(trimmed(&json!(err),300)).execute(pool).await {
            tracing::error!(%error,"catalog generation failure could not be saved");
        }
    }
}
