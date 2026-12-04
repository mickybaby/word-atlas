use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use futures::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, postgres::PgPoolOptions};

use crate::{config::configured, content::MEDIA, database::hash, media::ObjectStore};

#[derive(sqlx::FromRow, Serialize, Deserialize)]
struct Pending {
    id: String,
    kind: String,
    bundled: String,
}

pub async fn run(root: PathBuf) -> Result<()> {
    let url = configured("ATLAS_DATABASE_URL").context("Set ATLAS_DATABASE_URL and ATLAS_S3_*.")?;
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await?;
    let storage = ObjectStore::from_env()?;
    storage
        .ensure_bucket()
        .await
        .map_err(|e| anyhow::anyhow!("{}", e.reason()))?;
    let (mut confirmed, total): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE a.value ? 'key'),count(*) FROM word_atlas.entries e
         CROSS JOIN LATERAL jsonb_each(e.assets) a WHERE a.value ? 'bundled'",
    )
    .fetch_one(&pool)
    .await?;
    let mut cursor = String::new();
    let mut failed = 0;
    println!("RustFS 迁移开始，已迁移 {confirmed} / {total} 项");
    let atlas = root.join("public/atlas");
    loop {
        let rows: Vec<Pending> = sqlx::query_as(
            "SELECT e.id,a.key kind,a.value->>'bundled' bundled FROM word_atlas.entries e
             CROSS JOIN LATERAL jsonb_each(e.assets) a WHERE a.value ? 'bundled' AND NOT a.value ? 'key'
             AND e.id IN (SELECT id FROM word_atlas.entries WHERE id>$1
               AND EXISTS(SELECT 1 FROM jsonb_each(assets) t WHERE t.value ? 'bundled' AND NOT t.value ? 'key')
               ORDER BY id LIMIT 90) ORDER BY e.id,a.key",
        ).bind(&cursor).fetch_all(&pool).await?;
        let Some(last) = rows.last() else {
            break;
        };
        cursor = last.id.clone();
        let mut copied = stream::iter(rows)
            .map(|row| async {
                let result = copy(&storage, &atlas, &row).await;
                (row, result)
            })
            .buffer_unordered(36);
        let mut batch = Vec::new();
        while let Some((row, result)) = copied.next().await {
            match result {
                Ok(asset) => batch
                    .push(json!({"id":row.id,"kind":row.kind,"bundled":row.bundled,"asset":asset})),
                Err(error) => {
                    failed += 1;
                    if failed <= 10 {
                        eprintln!("RustFS media migration: {} {}: {error}", row.id, row.kind);
                    }
                }
            }
        }
        confirmed += finish_batch(&pool, batch).await?;
        println!("RustFS 已迁移 {confirmed} / {total} 项，失败 {failed} 项");
    }
    ensure!(failed == 0, "RustFS 媒体迁移有 {failed} 项失败。");
    Ok(())
}

async fn finish_batch(pool: &PgPool, batch: Vec<Value>) -> Result<i64> {
    if batch.is_empty() {
        return Ok(0);
    }
    let mut db = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(851842)")
        .execute(&mut *db)
        .await?;
    let count = sqlx::query_scalar(
        "WITH incoming AS (
           SELECT t.id, t.kind, t.bundled, t.asset FROM jsonb_to_recordset($1) AS t(id text,kind text,bundled text,asset jsonb)
         ), changes AS (
           SELECT e.id,jsonb_object_agg(t.kind,t.asset) AS assets,count(*) AS count
           FROM incoming t JOIN word_atlas.entries e ON e.id=t.id
           WHERE e.assets->t.kind->>'bundled'=t.bundled AND NOT (e.assets->t.kind) ? 'key' GROUP BY e.id
         ), updated AS (
           UPDATE word_atlas.entries e SET assets=e.assets||c.assets FROM changes c WHERE e.id=c.id RETURNING c.count
         ) SELECT COALESCE(sum(count),0)::bigint FROM updated",
    ).bind(json!(batch)).fetch_one(&mut *db).await?;
    db.commit().await?;
    Ok(count)
}
async fn copy(storage: &ObjectStore, atlas: &Path, row: &Pending) -> Result<Value> {
    let kind = &row.kind;
    let id = &row.bundled;
    ensure!(
        !id.is_empty()
            && id != "."
            && id != ".."
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && MEDIA.contains(&kind.as_str()),
        "invalid bundled asset"
    );
    let (path, mime) = if kind == "img" {
        (format!("img/{id}.webp"), "image/webp")
    } else {
        (format!("audio/{kind}/{id}.mp3"), "audio/mpeg")
    };
    let path = atlas.join(path);
    let bytes = tokio::fs::read(&path)
        .await
        .with_context(|| format!("read {}", path.display()))?;
    let prefix = format!("bundled/{id}/{kind}");
    let key = format!("{prefix}/{}", hash(&bytes));
    storage
        .put(&key, mime, &bytes)
        .await
        .map_err(|e| anyhow::anyhow!("{}", e.reason()))?;
    let mut asset = json!({"key":key,"mime":mime,"bundled":id});
    if kind == "img" {
        match tokio::fs::read(atlas.join(format!("thumb/{id}.webp"))).await {
            Ok(bytes) => {
                let thumb = format!("{prefix}/thumb/{}", hash(&bytes));
                storage
                    .put(&thumb, mime, &bytes)
                    .await
                    .map_err(|e| anyhow::anyhow!("{}", e.reason()))?;
                asset["thumb"] = json!(thumb);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(asset)
}
