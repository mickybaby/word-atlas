use anyhow::Result;
use serde_json::{Value, json};
use sqlx::PgPool;

use crate::{
    Config, bootstrap,
    content::{Bundled, MEDIA, array, bit, text, word_key},
};

pub(crate) async fn initialize(config: &Config, pool: &PgPool, bundled: &Bundled) -> Result<()> {
    let mut txn = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(851843)")
        .execute(&mut *txn)
        .await?;
    sqlx::raw_sql(include_str!("../migrations/personal-postgres.sql"))
        .execute(&mut *txn)
        .await?;
    txn.commit().await?;
    bootstrap::initialize(pool, config.production, config.personal_only).await?;
    if config.managed() {
        seed(pool, bundled).await?;
    }
    Ok(())
}

pub(crate) async fn seed(pool: &PgPool, bundled: &Bundled) -> Result<()> {
    let mut db = pool.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(851842)")
        .execute(&mut *db)
        .await?;
    sqlx::raw_sql(include_str!("../migrations/catalog.sql"))
        .execute(&mut *db)
        .await?;
    let seeded: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM word_atlas.settings WHERE key='seed-v1')")
            .fetch_one(&mut *db)
            .await?;
    if !seeded {
        let topics = array(&bundled.index["topics"])
            .iter()
            .enumerate()
            .map(|(i, v)| json!({"id":v[0],"name":v[1],"position":(i+1)*10}))
            .collect::<Vec<_>>();
        sqlx::query(
            "INSERT INTO word_atlas.topics(id,name,position) SELECT * FROM jsonb_to_recordset($1)
            AS t(id text,name text,position integer) ON CONFLICT DO NOTHING",
        )
        .bind(json!(topics))
        .execute(&mut *db)
        .await?;
        let mut seen = std::collections::HashSet::new();
        for chunk in bundled.ordered_entries.chunks(250) {
            let rows = chunk.iter().filter_map(|id| bundled.get(id).map(|row| (id,row))).map(|(id,entry)| {
                let key = word_key(text(&entry["w"]));
                let word_key = if seen.insert(key.clone()) { key } else { format!("{key}:{id}") };
                let mask = entry["m"].as_u64().unwrap_or(0);
                let assets = MEDIA.iter().filter(|&&kind| mask & bit(kind) != 0)
                    .map(|&kind| (kind.to_owned(), json!({"bundled":id}))).collect::<serde_json::Map<String,Value>>();
                json!({"id":id,"word_key":word_key,"entry":entry,"topic":entry["topic"],"assets":assets})
            }).collect::<Vec<_>>();
            sqlx::query("INSERT INTO word_atlas.entries(id,word_key,entry,topic,stage,assets)
                SELECT id,word_key,entry,topic,'published',assets FROM jsonb_to_recordset($1)
                AS e(id text,word_key text,entry jsonb,topic text,assets jsonb) ON CONFLICT DO NOTHING")
                .bind(json!(rows)).execute(&mut *db).await?;
        }
        sqlx::query("INSERT INTO word_atlas.settings VALUES('seed-v1')")
            .execute(&mut *db)
            .await?;
    }
    db.commit().await?;
    Ok(())
}
