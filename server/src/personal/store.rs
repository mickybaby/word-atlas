use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};

use crate::{database::now, http::ApiError, media::ObjectStore};

pub(super) struct Session(Transaction<'static, Postgres>);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Task {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
impl Task {
    pub fn new(state: &str) -> Self {
        Self {
            state: state.into(),
            error: None,
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Data {
    pub entry: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub public_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scene: Option<String>,
    #[serde(default)]
    pub hint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub topic: Option<String>,
    #[serde(default)]
    pub tasks: std::collections::BTreeMap<String, Task>,
}

impl Data {
    pub fn active(&self) -> bool {
        self.tasks
            .values()
            .any(|task| matches!(task.state.as_str(), "queued" | "running"))
    }
    pub fn status(&self, kind: &str, state: &str) -> bool {
        self.tasks.get(kind).is_some_and(|task| task.state == state)
    }
}
#[derive(sqlx::FromRow)]
struct Row {
    id: String,
    owner: String,
    word_key: String,
    revision: i32,
    data: String,
}
pub(super) struct Item {
    pub id: String,
    pub owner: String,
    pub word_key: String,
    pub revision: i32,
    pub value: Data,
}
impl TryFrom<Row> for Item {
    type Error = ApiError;
    fn try_from(row: Row) -> Result<Self, ApiError> {
        let value = serde_json::from_str(&row.data).map_err(|error| {
            tracing::error!(%error, id = %row.id, "invalid saved personal entry");
            ApiError::unavailable()
        })?;
        Ok(Self {
            id: row.id,
            owner: row.owner,
            word_key: row.word_key,
            revision: row.revision,
            value,
        })
    }
}
const COLUMNS: &str = "id,owner,word_key,revision,data";

impl Session {
    pub async fn begin(pool: &PgPool, write: bool) -> Result<Self, ApiError> {
        let mut tx = pool.begin().await?;
        sqlx::query("SET LOCAL search_path TO word_atlas_personal, pg_catalog")
            .execute(&mut *tx)
            .await?;
        if write {
            sqlx::query("SELECT pg_advisory_xact_lock(851843)")
                .execute(&mut *tx)
                .await?;
        }
        Ok(Self(tx))
    }
    pub fn connection(&mut self) -> &mut PgConnection {
        &mut self.0
    }
    pub async fn commit(self) -> Result<(), ApiError> {
        self.0.commit().await?;
        Ok(())
    }
    pub async fn item(
        &mut self,
        owner: &str,
        stage: &str,
        id: &str,
    ) -> Result<Option<Item>, ApiError> {
        let query = format!("SELECT {COLUMNS} FROM items WHERE owner=$1 AND stage=$2 AND id=$3");
        let row: Option<Row> = sqlx::query_as(&query)
            .bind(owner)
            .bind(stage)
            .bind(id)
            .fetch_optional(self.connection())
            .await?;
        row.map(Item::try_from).transpose()
    }
    pub async fn by_word(
        &mut self,
        owner: &str,
        stage: &str,
        key: &str,
    ) -> Result<Option<Item>, ApiError> {
        let query =
            format!("SELECT {COLUMNS} FROM items WHERE owner=$1 AND stage=$2 AND word_key=$3");
        let row: Option<Row> = sqlx::query_as(&query)
            .bind(owner)
            .bind(stage)
            .bind(key)
            .fetch_optional(self.connection())
            .await?;
        row.map(Item::try_from).transpose()
    }
    pub async fn list(&mut self, owner: &str, stage: &str) -> Result<Vec<Item>, ApiError> {
        let query = format!(
            "SELECT {COLUMNS} FROM items WHERE owner=$1 AND stage=$2 ORDER BY updated DESC"
        );
        let rows: Vec<Row> = sqlx::query_as(&query)
            .bind(owner)
            .bind(stage)
            .fetch_all(self.connection())
            .await?;
        rows.into_iter().map(Item::try_from).collect()
    }
    pub async fn running(&mut self) -> Result<Vec<Item>, ApiError> {
        let predicate =
            "jsonb_each((items.data::jsonb)->'tasks') WHERE value->>'state' = 'running'";
        let query = format!(
            "SELECT {COLUMNS} FROM items WHERE stage='draft' AND EXISTS(SELECT 1 FROM {predicate})"
        );
        let rows: Vec<Row> = sqlx::query_as(&query).fetch_all(self.connection()).await?;
        rows.into_iter().map(Item::try_from).collect()
    }
    pub async fn next_job(&mut self) -> Result<Option<Item>, ApiError> {
        let from = "jsonb_each((items.data::jsonb)->'tasks')";
        let state = "value->>'state'";
        let query = format!("SELECT {COLUMNS} FROM items WHERE stage='draft' AND EXISTS(SELECT 1 FROM {from} WHERE {state}='queued')
            AND NOT EXISTS(SELECT 1 FROM {from} WHERE {state}='running') ORDER BY updated LIMIT 1");
        let row: Option<Row> = sqlx::query_as(&query)
            .fetch_optional(self.connection())
            .await?;
        row.map(Item::try_from).transpose()
    }
    pub async fn save(&mut self, item: &mut Item) -> Result<(), ApiError> {
        let next = item
            .revision
            .checked_add(1)
            .ok_or_else(ApiError::unavailable)?;
        let data = serde_json::to_string(&item.value).map_err(|_| ApiError::unavailable())?;
        let changes = sqlx::query("UPDATE items SET data=$1,updated=$2,revision=$3 WHERE id=$4 AND owner=$5 AND revision=$6")
            .bind(&data).bind(now()).bind(next).bind(&item.id).bind(&item.owner).bind(item.revision)
            .execute(self.connection()).await?.rows_affected();
        if changes == 0 {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "草稿已更新，请刷新后再试。",
            ));
        }
        item.revision = next;
        Ok(())
    }
    pub async fn insert(&mut self, item: &Item, stage: &str) -> Result<(), ApiError> {
        let data = serde_json::to_string(&item.value).map_err(|_| ApiError::unavailable())?;
        sqlx::query(
            "INSERT INTO items(id,owner,stage,word_key,updated,data) VALUES($1,$2,$3,$4,$5,$6)",
        )
        .bind(&item.id)
        .bind(&item.owner)
        .bind(stage)
        .bind(&item.word_key)
        .bind(now())
        .bind(&data)
        .execute(self.connection())
        .await?;
        Ok(())
    }
    pub async fn delete(&mut self, item: &Item) -> Result<(), ApiError> {
        sqlx::query("DELETE FROM items WHERE id=$1 AND owner=$2")
            .bind(&item.id)
            .bind(&item.owner)
            .execute(self.connection())
            .await?;
        Ok(())
    }
    pub async fn has_asset(&mut self, id: &str, kind: &str) -> Result<bool, ApiError> {
        Ok(
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM assets WHERE item=$1 AND kind=$2)")
                .bind(id)
                .bind(kind)
                .fetch_one(self.connection())
                .await?,
        )
    }
    pub async fn get_asset(
        &mut self,
        owner: &str,
        id: &str,
        kind: &str,
    ) -> Result<Option<(String, String)>, ApiError> {
        let query = "SELECT mime,bytes FROM assets JOIN items ON items.id=assets.item WHERE items.owner=$1 AND assets.item=$2 AND assets.kind=$3";
        Ok(sqlx::query_as(query)
            .bind(owner)
            .bind(id)
            .bind(kind)
            .fetch_optional(self.connection())
            .await?)
    }
    pub async fn put_asset(
        &mut self,
        storage: &ObjectStore,
        id: &str,
        kind: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<(), ApiError> {
        let query = "INSERT INTO assets(item,kind,mime,bytes) VALUES($1,$2,$3,$4)
          ON CONFLICT(item,kind) DO UPDATE SET mime=excluded.mime,bytes=excluded.bytes";
        let key = storage
            .put_personal(&format!("item/{id}/{kind}"), mime, bytes)
            .await?;
        sqlx::query(query)
            .bind(id)
            .bind(kind)
            .bind(mime)
            .bind(key)
            .execute(self.connection())
            .await?;
        Ok(())
    }
    pub async fn delete_asset(&mut self, id: &str, kind: &str) -> Result<(), ApiError> {
        sqlx::query("DELETE FROM assets WHERE item=$1 AND kind=$2")
            .bind(id)
            .bind(kind)
            .execute(self.connection())
            .await?;
        Ok(())
    }
    pub async fn copy_assets(&mut self, to: &str, from: &str) -> Result<(), ApiError> {
        sqlx::query("INSERT INTO assets(item,kind,mime,bytes) SELECT $1,kind,mime,bytes FROM assets WHERE item=$2
            ON CONFLICT(item,kind) DO UPDATE SET mime=excluded.mime,bytes=excluded.bytes")
            .bind(to).bind(from).execute(self.connection()).await?;
        Ok(())
    }
    pub async fn charge(&mut self, owner: &str, count: i32, limit: f64) -> Result<(), ApiError> {
        let day = (now() / 86_400_000) as i32;
        let total: i64 =
            sqlx::query_scalar("SELECT COALESCE(SUM(count),0) FROM usage WHERE day=$1")
                .bind(day)
                .fetch_one(self.connection())
                .await?;
        if (total + i64::from(count)) as f64 > limit {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "今天的生成额度已用完，请明天再试。",
            ));
        }
        sqlx::query("DELETE FROM usage WHERE day<$1")
            .bind(day - 7)
            .execute(self.connection())
            .await?;
        sqlx::query("INSERT INTO usage VALUES($1,$2,$3) ON CONFLICT(owner,day) DO UPDATE SET count=usage.count+excluded.count")
            .bind(owner).bind(day).bind(count).execute(self.connection()).await?;
        Ok(())
    }
}
