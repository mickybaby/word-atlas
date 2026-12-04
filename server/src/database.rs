use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, postgres::PgPoolOptions};
use std::{
    sync::atomic::{AtomicI64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use crate::{Config, http::ApiError};

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub(crate) fn hash(value: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(value))
}

pub(crate) async fn connect(config: &Config) -> anyhow::Result<PgPool> {
    Ok(PgPoolOptions::new()
        .max_connections(5)
        .connect(&config.database_url)
        .await?)
}

#[derive(Default)]
pub(crate) struct RateLimits {
    next_sweep: AtomicI64,
    last_media_denial: AtomicI64,
}

impl RateLimits {
    pub(crate) fn record_media_denial(&self, pool: &PgPool, ip: &str) {
        let minute = now() / 60_000;
        if self.last_media_denial.fetch_max(minute, Ordering::Relaxed) >= minute {
            return;
        }
        let pool = pool.clone();
        let subject = hash(ip);
        tokio::spawn(async move {
            if let Err(error) = sqlx::query(
                "INSERT INTO word_atlas_personal.rate_events(scope,subject,minute)
                 VALUES ('media:cross-site',$1,floor(extract(epoch FROM statement_timestamp())/60)::bigint)
                 ON CONFLICT DO NOTHING",
            ).bind(subject).execute(&pool).await {
                tracing::warn!(%error, "media denial audit failed");
            }
        });
    }

    pub(crate) async fn check(
        &self,
        pool: &PgPool,
        limits: &[(&str, &str, i32)],
    ) -> Result<(), ApiError> {
        let millis = now();
        let rules = Value::Array(limits.iter().map(|(scope, key, ceiling)|
                    json!({"scope": scope, "subject": hash(key), "ceiling": ceiling})).collect());
        let (exceeded, retry): (bool, i32) = sqlx::query_as(
                    r#"WITH clock AS (SELECT floor(extract(epoch FROM statement_timestamp())/60)::bigint AS minute),
                    rules AS (SELECT * FROM jsonb_to_recordset($1) AS r(scope text,subject text,ceiling int)),
                    counted AS (
                      INSERT INTO word_atlas_personal.rate_windows(scope,subject,minute,hits)
                      SELECT r.scope,r.subject,c.minute,1 FROM rules r CROSS JOIN clock c ORDER BY r.scope,r.subject
                      ON CONFLICT(scope,subject,minute) DO UPDATE SET hits=LEAST(rate_windows.hits::bigint+1,2147483647)::int
                      RETURNING scope,subject,minute,hits
                    ), exceeded AS (
                      SELECT c.* FROM counted c JOIN rules r USING(scope,subject) WHERE c.hits>r.ceiling
                    ), reported AS (
                      INSERT INTO word_atlas_personal.rate_events(scope,subject,minute)
                      SELECT x.scope,x.subject,x.minute FROM exceeded x JOIN rules r USING(scope,subject)
                      WHERE x.hits=r.ceiling+1 ON CONFLICT DO NOTHING
                    )
                    SELECT EXISTS(SELECT 1 FROM exceeded),
                      GREATEST(1,ceil((minute+1)*60-extract(epoch FROM statement_timestamp())))::int
                    FROM clock"#,
                ).bind(rules).fetch_one(pool).await?;
        if self
            .next_sweep
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |next| {
                (millis >= next).then_some(millis + 3_600_000)
            })
            .is_ok()
        {
            let pool = pool.clone();
            tokio::spawn(async move {
                if let Err(error) = sqlx::raw_sql(
                            "DELETE FROM word_atlas_personal.rate_windows WHERE minute<floor(extract(epoch FROM now())/60)-1440;
                             DELETE FROM word_atlas_personal.rate_events WHERE minute<floor(extract(epoch FROM now())/60)-43200;",
                        ).execute(&pool).await {
                            tracing::warn!(%error, "rate limit cleanup failed");
                        }
            });
        }
        if exceeded {
            Err(ApiError::rate_limited(retry))
        } else {
            Ok(())
        }
    }
}
