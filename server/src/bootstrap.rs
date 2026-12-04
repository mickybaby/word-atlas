use anyhow::{Context, Result, bail, ensure};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::account::{lock_access, password_hash, verify};
use crate::account_policy::{production_bootstrap_min, valid_password};

const DEVELOPMENT_PASSWORD: &str = "12345678";
const PREVIOUS_DEVELOPMENT_PASSWORD: &str = "123456";

pub(crate) async fn initialize(pool: &PgPool, production: bool, personal_only: bool) -> Result<()> {
    let mut db = pool.begin().await.context("begin account initialization")?;
    lock_access(&mut db)
        .await
        .map_err(|_| anyhow::anyhow!("lock account initialization"))?;
    sqlx::raw_sql(include_str!("../migrations/account-access.sql"))
        .execute(&mut *db)
        .await
        .context("initialize account schema")?;
    if personal_only {
        db.commit().await?;
        return Ok(());
    }
    let migrated = sqlx::query(
        "INSERT INTO word_atlas_personal.settings VALUES ('account-roles-v1') ON CONFLICT DO NOTHING",
    ).execute(&mut *db).await?.rows_affected() != 0;

    if migrated
        && let Ok(id) = std::env::var("ATLAS_ADMIN_USER_ID")
        && !id.is_empty()
    {
        sqlx::query("UPDATE word_atlas_personal.users SET role='admin' WHERE id=$1")
            .bind(id)
            .execute(&mut *db)
            .await?;
    }
    let configured = std::env::var("ATLAS_INITIAL_ADMIN_PASSWORD")
        .ok()
        .filter(|s| !s.is_empty());
    let password = configured
        .as_deref()
        .or((!production).then_some(DEVELOPMENT_PASSWORD));
    let existing: Option<(String, String, String, bool)> = sqlx::query_as(
        "SELECT id,password,source,must_change FROM word_atlas_personal.users WHERE name='admin'",
    )
    .fetch_optional(&mut *db)
    .await?;
    if let Some((id, stored, source, must_change)) = existing {
        if production
            && source == "bootstrap"
            && must_change
            && (matches_password(DEVELOPMENT_PASSWORD, &stored).await?
                || matches_password(PREVIOUS_DEVELOPMENT_PASSWORD, &stored).await?)
        {
            let password = bootstrap_hash(password, true).await?;
            replace_password(&mut db, &id, &password).await?;
        }
    } else if password.is_some() {
        let password = bootstrap_hash(password, production).await?;
        sqlx::query(
            "INSERT INTO word_atlas_personal.users(id,name,password,role,must_change,source,created_at)
             VALUES($1,'admin',$2,'admin',true,'bootstrap',now())",
        ).bind(Uuid::new_v4().to_string()).bind(password).execute(&mut *db).await?;
    }
    let enabled_admin: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM word_atlas_personal.users WHERE role='admin' AND enabled)",
    )
    .fetch_one(&mut *db)
    .await?;
    ensure!(
        enabled_admin,
        "Set ATLAS_INITIAL_ADMIN_PASSWORD to initialize an administrator."
    );
    db.commit().await?;
    Ok(())
}

async fn matches_password(password: &str, stored: &str) -> Result<bool> {
    verify(password, Some(stored))
        .await
        .map_err(|_| anyhow::anyhow!("verify initial administrator password"))
}

async fn bootstrap_hash(password: Option<&str>, production: bool) -> Result<String> {
    let password =
        password.context("Set ATLAS_INITIAL_ADMIN_PASSWORD to initialize an administrator.")?;
    let min = production_bootstrap_min();
    if production && (password == DEVELOPMENT_PASSWORD || password.encode_utf16().count() < min) {
        bail!(
            "ATLAS_INITIAL_ADMIN_PASSWORD must contain at least {min} characters and differ from the development password."
        );
    }
    ensure!(
        valid_password(password, false),
        "ATLAS_INITIAL_ADMIN_PASSWORD does not satisfy the account password policy."
    );
    password_hash(password)
        .await
        .map_err(|_| anyhow::anyhow!("hash initial administrator password"))
}

async fn replace_password(db: &mut PgConnection, id: &str, password: &str) -> Result<()> {
    sqlx::query("UPDATE word_atlas_personal.users SET password=$2 WHERE id=$1")
        .bind(id)
        .bind(password)
        .execute(&mut *db)
        .await?;
    sqlx::query("DELETE FROM word_atlas_personal.sessions WHERE owner=$1")
        .bind(id)
        .execute(db)
        .await?;
    Ok(())
}
