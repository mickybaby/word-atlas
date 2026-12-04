use std::collections::{HashMap, HashSet};

use axum::{extract::Request, http::StatusCode, response::Response};
use csv::{ReaderBuilder, StringRecord, Trim};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    content::{normalize, text, trimmed, valid_word, word_key},
    http::{ApiError, AppState, api_json, raw_body},
};

use super::{all_topics, insert, reply, transaction};

async fn rows(
    state: &AppState,
    db: &mut PgConnection,
    input: &Value,
) -> Result<Vec<Value>, ApiError> {
    let csv = text(&input["csv"]);
    if csv.trim().is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "请上传 CSV 文件。"));
    }
    let invalid_count = || ApiError::new(StatusCode::BAD_REQUEST, "每批可导入 1–500 行词条。");
    let error = |err: csv::Error| {
        ApiError::message(
            StatusCode::BAD_REQUEST,
            format!(
                "无法读取 CSV，请检查第 {} 行。",
                err.position().map_or(1, |p| p.line())
            ),
        )
    };
    let mut reader = ReaderBuilder::new()
        .flexible(true)
        .trim(Trim::All)
        .from_reader(csv.as_bytes());
    let header = reader.headers().map_err(error)?.clone();
    let columns: Vec<_> = header.iter().map(str::to_lowercase).collect();
    let word_alias = ["word", "单词"];
    let col = |names: &[&str]| columns.iter().position(|v| names.contains(&v.as_str()));
    let word_col = col(&word_alias);
    if columns
        .iter()
        .filter(|v| word_alias.contains(&v.as_str()))
        .count()
        != 1
    {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "CSV 需要一列 word 或「单词」。",
        ));
    }
    let level_col = col(&["cefr", "难度"]);
    let topic_col = col(&["topic", "主题"]);
    let hint_col = col(&["hint", "提示", "义项提示"]);
    let mut parsed = Vec::new();
    for record in reader.records() {
        if parsed.len() == 500 {
            return Err(invalid_count());
        }
        parsed.push(record.map_err(error)?);
    }
    if parsed.is_empty() {
        return Err(invalid_count());
    }
    let field = |record: &StringRecord, col: Option<usize>| {
        record
            .get(col.unwrap_or(usize::MAX))
            .unwrap_or_default()
            .to_owned()
    };
    let keys = parsed
        .iter()
        .map(|record| word_key(&field(record, word_col)))
        .collect::<Vec<_>>();
    let topics = all_topics(db).await?;
    let enabled = topics.iter().filter(|t| t.enabled).collect::<Vec<_>>();
    let default = enabled
        .iter()
        .find(|t| t.id == "thinking")
        .or_else(|| enabled.first());
    let existing: HashMap<String, String> = sqlx::query_as::<_, (String, String)>(
        "SELECT word_key,id FROM word_atlas.entries WHERE word_key=ANY($1)",
    )
    .bind(&keys)
    .fetch_all(db)
    .await?
    .into_iter()
    .collect();
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    for (record, key) in parsed.into_iter().zip(keys) {
        let line = record.position().map_or(1, |p| p.line());
        let word = field(&record, word_col);
        let level = field(&record, level_col).to_uppercase();
        let topic = field(&record, topic_col);
        let hint = trimmed(&json!(field(&record, hint_col)), 160);
        let matched = enabled.iter().find(|t| t.id == topic || t.name == topic);
        let mut result =
            json!({"line":line,"word":word,"cefr":level,"topic":topic,"hint":hint,"status":"new"});
        let (status, message) = if !valid_word(&word) {
            ("invalid", "单词或短语格式有误。")
        } else if let Some(id) = existing.get(&key) {
            result["entryId"] = json!(id);
            ("duplicate", "词库中已存在。")
        } else if record.len() != header.len() {
            ("invalid", "字段数量与表头不一致。")
        } else if !level.is_empty() && !state.bundled.levels.contains(&level) {
            ("invalid", "难度应为 A1–C2。")
        } else if !topic.is_empty() && matched.is_none() {
            ("invalid", "主题不存在或未启用。")
        } else if seen.contains(&key) {
            ("duplicate", "此文件中重复。")
        } else if let Some(topic) = matched.or(default) {
            result["topicId"] = json!(topic.id);
            seen.insert(key);
            ("new", "")
        } else {
            ("invalid", "请先启用一个主题。")
        };
        result["status"] = json!(status);
        if !message.is_empty() {
            result["message"] = json!(message);
        }
        rows.push(result);
    }
    Ok(rows)
}

pub(super) async fn submit(
    state: &AppState,
    pool: &PgPool,
    req: Request,
    author: &str,
    preview: bool,
) -> Result<Response, ApiError> {
    let bytes = raw_body(req, 500_000).await?;
    let input: Value = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .filter(|v| v.is_object() || v.is_array())
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "无法读取导入请求。"))?;
    if preview {
        return Ok(api_json(
            json!({"rows":rows(state,&mut *pool.acquire().await?,&input).await?}),
        ));
    }
    let mut tx = transaction(pool).await?;
    let mut rows = rows(state, &mut tx, &input).await?;
    let mut created = 0;
    for row in rows.iter_mut().filter(|r| r["status"] == "new") {
        let id = Uuid::new_v4().to_string();
        let topic = text(&row["topicId"]);
        let value = json!({"cefr":row["cefr"],"topic":topic});
        let mut entry = normalize(
            &value,
            &id,
            text(&row["word"]),
            &state.bundled.levels,
            &[topic.to_owned()],
        );
        entry["hint"] = row["hint"].clone();
        insert(&mut tx, &id, &entry).await?;
        row["entryId"] = json!(id);
        created += 1;
    }
    let id = Uuid::new_v4().to_string();
    let filename = trimmed(&input["filename"], 180);
    let filename = if filename.is_empty() {
        "词条.csv"
    } else {
        &filename
    };
    sqlx::query("INSERT INTO word_atlas.imports(id,filename,author,result) VALUES($1,$2,$3,$4)")
        .bind(&id)
        .bind(filename)
        .bind(author)
        .bind(json!(rows))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(reply(
        json!({"id":id,"rows":rows,"created":created}),
        StatusCode::CREATED,
    ))
}

pub(super) async fn list(pool: &PgPool) -> Result<Response, ApiError> {
    let rows: Vec<Value> = sqlx::query_scalar(r#"SELECT jsonb_build_object('id',id,'filename',filename,'author',author,
        'created_at',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'created',(SELECT count(*)::int FROM jsonb_array_elements(result) x WHERE x->>'status'='new'),
        'duplicates',(SELECT count(*)::int FROM jsonb_array_elements(result) x WHERE x->>'status'='duplicate'),
        'invalid',(SELECT count(*)::int FROM jsonb_array_elements(result) x WHERE x->>'status'='invalid'))
        FROM word_atlas.imports ORDER BY created_at DESC LIMIT 100"#).fetch_all(pool).await?;
    Ok(api_json(json!({"imports":rows})))
}
pub(super) async fn get(pool: &PgPool, id: &str) -> Result<Response, ApiError> {
    let row: Value = sqlx::query_scalar(r#"SELECT to_jsonb(i)||jsonb_build_object('created_at',
        to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) FROM word_atlas.imports i WHERE id=$1"#)
        .bind(id).fetch_optional(pool).await?.ok_or_else(||ApiError::new(StatusCode::NOT_FOUND,"找不到导入批次。"))?;
    Ok(api_json(row))
}
