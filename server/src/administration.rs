use std::{collections::HashMap, sync::LazyLock};

use axum::{
    extract::Request,
    http::{Method, StatusCode},
    response::Response,
};
use regex::Regex;
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use crate::{
    account::{
        self, User, duplicate_name, get_mode, len, lock_access, password_hash, random_hex, string,
        strong,
    },
    account_policy::{USERNAME_MESSAGE, normalize_username, valid_username},
    http::{ApiError, AppState, api_json, check_mutation, json_body},
};

const ROLES: [&str; 3] = ["admin", "member", "user"];
const MODES: [&str; 3] = ["closed", "invite", "open"];
const USER_FILTER: &str =
    "FROM word_atlas_personal.users u LEFT JOIN word_atlas_personal.profiles p ON p.owner=u.id
    WHERE ($1='' OR strpos(lower(u.name),lower($1))>0 OR strpos(lower(p.nickname),lower($1))>0)
    AND ($2='' OR u.role=$2) AND ($3='' OR u.enabled=($3='enabled'))";
const INVITE_STATE: &str =
    "CASE WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at<=now() THEN 'expired'
    WHEN used>=max_uses THEN 'used' ELSE 'active' END";

pub(crate) fn matches(path: &str) -> bool {
    path.strip_prefix("/admin/").is_some_and(|value| {
        matches!(
            value.split('/').next(),
            Some("users" | "registration" | "invites")
        )
    })
}

fn forbidden() -> ApiError {
    ApiError::new(StatusCode::FORBIDDEN, "需要管理员权限。")
}

fn unknown() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "找不到这个请求。")
}

fn not_found_user() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "找不到账号。")
}

fn not_found_invite() -> ApiError {
    ApiError::new(StatusCode::NOT_FOUND, "找不到邀请码。")
}

fn created(value: Value) -> Response {
    let mut response = api_json(value);
    *response.status_mut() = StatusCode::CREATED;
    response
}

async fn admin_transaction(
    pool: &PgPool,
    actor: &User,
) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, ApiError> {
    let mut db = pool.begin().await?;
    lock_access(&mut db).await?;
    let still_admin: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM word_atlas_personal.users WHERE id=$1 AND enabled AND role='admin' AND NOT must_change)",
    ).bind(&actor.id).fetch_one(&mut *db).await?;
    if !still_admin {
        return Err(forbidden());
    }
    Ok(db)
}

async fn clear_sessions(db: &mut PgConnection, owner: &str) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM word_atlas_personal.sessions WHERE owner=$1")
        .bind(owner)
        .execute(db)
        .await?;
    Ok(())
}

fn filter(query: &HashMap<String, String>, key: &str) -> String {
    query.get(key).cloned().unwrap_or_default()
}

fn offset(query: &HashMap<String, String>) -> i64 {
    let page = query
        .get("page")
        .and_then(|value| value.trim().parse::<f64>().ok())
        .filter(|n| !n.is_nan())
        .unwrap_or(1.0)
        .floor()
        .clamp(1.0, 10_000.0);
    (page as i64 - 1) * 20
}

async fn list_users(
    pool: &PgPool,
    actor: &User,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let q: String = filter(query, "q").trim().chars().take(64).collect();
    let role = filter(query, "role");
    let status = filter(query, "status");
    let users: Vec<Value> = sqlx::query_scalar(&format!(
        r#"SELECT jsonb_build_object('id',u.id,'name',u.name,'role',u.role,'enabled',u.enabled,
             'source',u.source,'nickname',p.nickname,'created_at',to_char(u.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
             {USER_FILTER} ORDER BY CASE WHEN u.id=$4 THEN 0 ELSE 1 END,u.name LIMIT 20 OFFSET $5"#,
    )).bind(&q).bind(&role).bind(&status).bind(&actor.id).bind(offset(query)).fetch_all(pool).await?;
    let total: i32 = sqlx::query_scalar(&format!("SELECT count(*)::int {USER_FILTER}"))
        .bind(q)
        .bind(role)
        .bind(status)
        .fetch_one(pool)
        .await?;
    Ok(api_json(json!({"users": users, "total": total})))
}

async fn create_user(pool: &PgPool, actor: &User, req: Request) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let name = normalize_username(string(&input["name"]));
    if !valid_username(&name) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            USERNAME_MESSAGE.as_str(),
        ));
    }
    let role = if input["role"].is_null() {
        "user"
    } else {
        string(&input["role"])
    };
    if !ROLES.contains(&role) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "请选择有效角色。"));
    }
    let password = string(&input["password"]);
    strong(password)?;
    let password = password_hash(password).await?;
    let id = Uuid::new_v4().to_string();
    let mut db = admin_transaction(pool, actor).await?;
    let result = sqlx::query(
        "INSERT INTO word_atlas_personal.users(id,name,password,role,must_change,source,created_at)
         VALUES($1,$2,$3,$4,true,'admin',now()) ON CONFLICT(name) DO NOTHING",
    )
    .bind(&id)
    .bind(name)
    .bind(password)
    .bind(role)
    .execute(&mut *db)
    .await?;
    if result.rows_affected() == 0 {
        return Err(duplicate_name());
    }
    db.commit().await?;
    Ok(created(json!({"id": id})))
}

async fn update_user(
    pool: &PgPool,
    actor: &User,
    id: &str,
    req: Request,
) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let Some(enabled) = input["enabled"]
        .as_bool()
        .filter(|_| ROLES.contains(&string(&input["role"])))
    else {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请选择有效角色和状态。",
        ));
    };
    let role = string(&input["role"]);
    let mut db = admin_transaction(pool, actor).await?;
    let (old_role, old_enabled): (String, bool) =
        sqlx::query_as("SELECT role,enabled FROM word_atlas_personal.users WHERE id=$1")
            .bind(id)
            .fetch_optional(&mut *db)
            .await?
            .ok_or_else(not_found_user)?;
    if role != "admin" || !enabled {
        if actor.id == id {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "不能停用或降级当前登录账号。",
            ));
        }
        if old_role == "admin" && old_enabled {
            let others: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM word_atlas_personal.users WHERE role='admin' AND enabled AND id<>$1)",
            ).bind(id).fetch_one(&mut *db).await?;
            if !others {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "系统至少需要一个启用的管理员。",
                ));
            }
        }
    }
    sqlx::query("UPDATE word_atlas_personal.users SET role=$2,enabled=$3 WHERE id=$1")
        .bind(id)
        .bind(role)
        .bind(enabled)
        .execute(&mut *db)
        .await?;
    if !enabled || old_role != role {
        clear_sessions(&mut db, id).await?;
    }
    db.commit().await?;
    Ok(api_json(json!({})))
}

async fn reset_password(
    pool: &PgPool,
    actor: &User,
    id: &str,
    req: Request,
) -> Result<Response, ApiError> {
    if id == actor.id {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "请在个人中心修改自己的密码。",
        ));
    }
    let input = json_body(req, 128_000).await?;
    let password = string(&input["password"]);
    strong(password)?;
    let password = password_hash(password).await?;
    let mut db = admin_transaction(pool, actor).await?;
    let result = sqlx::query(
        "UPDATE word_atlas_personal.users SET password=$2,must_change=true WHERE id=$1",
    )
    .bind(id)
    .bind(password)
    .execute(&mut *db)
    .await?;
    if result.rows_affected() == 0 {
        return Err(not_found_user());
    }
    clear_sessions(&mut db, id).await?;
    db.commit().await?;
    Ok(api_json(json!({})))
}

fn pg_invite_fields(alias: &str) -> String {
    format!(
        r#"to_jsonb({alias}) || jsonb_build_object(
        'expires_at',to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'created_at',to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'revoked_at',to_char(revoked_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))"#
    )
}

async fn list_invites(
    pool: &PgPool,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let q: String = filter(query, "q").trim().chars().take(80).collect();
    let status = filter(query, "status");
    let filter = format!(
        "FROM word_atlas_personal.invites i
        WHERE ($1='' OR strpos(lower(code),lower($1))>0 OR strpos(lower(note),lower($1))>0)
        AND ($2='' OR ({INVITE_STATE})=$2)"
    );
    let invites: Vec<Value> = sqlx::query_scalar(&format!(
        "SELECT {} || jsonb_build_object('status',{INVITE_STATE}) {filter}
        ORDER BY created_at DESC,id LIMIT 20 OFFSET $3",
        pg_invite_fields("i"),
    ))
    .bind(&q)
    .bind(&status)
    .bind(offset(query))
    .fetch_all(pool)
    .await?;
    let total: i32 = sqlx::query_scalar(&format!("SELECT count(*)::int {filter}"))
        .bind(q)
        .bind(status)
        .fetch_one(pool)
        .await?;
    Ok(api_json(json!({"invites": invites, "total": total})))
}

async fn create_invite(pool: &PgPool, actor: &User, req: Request) -> Result<Response, ApiError> {
    let input = json_body(req, 128_000).await?;
    let note = string(&input["note"]).trim();
    let expires = string(&input["expiresAt"]);
    let invalid = || {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "请填写有效的使用次数及到期时间，备注最多 120 字。",
        )
    };
    let max_uses = input["maxUses"]
        .as_f64()
        .filter(|n| (1.0..=10000.0).contains(n) && n.fract() == 0.0)
        .ok_or_else(invalid)? as i32;
    if len(note) > 120 || expires.is_empty() || expires.len() > 64 {
        return Err(invalid());
    }
    let id = Uuid::new_v4().to_string();
    let raw = random_hex::<10>().to_ascii_uppercase();
    let code = format!(
        "WA-{}-{}-{}-{}",
        &raw[0..5],
        &raw[5..10],
        &raw[10..15],
        &raw[15..20]
    );
    let mut db = admin_transaction(pool, actor).await?;
    let result: Value = sqlx::query_scalar(&format!(
        "INSERT INTO word_atlas_personal.invites AS i(id,code,note,max_uses,expires_at)
         SELECT $1,$2,$3,$4,$5::text::timestamptz WHERE isfinite($5::text::timestamptz) AND $5::text::timestamptz>now()
         RETURNING {}", pg_invite_fields("i"),
    )).bind(id).bind(code).bind(note).bind(max_uses).bind(expires).fetch_optional(&mut *db).await
        .map_err(|err| match &err {
            sqlx::Error::Database(db) if db.code().is_some_and(|code| matches!(code.as_ref(), "22007" | "22008" | "22009")) => invalid(),
            _ => err.into(),
        })?.ok_or_else(invalid)?;
    db.commit().await?;
    Ok(created(result))
}

async fn invite_uses(
    pool: &PgPool,
    id: &str,
    query: &HashMap<String, String>,
) -> Result<Response, ApiError> {
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM word_atlas_personal.invites WHERE id=$1)")
            .bind(id)
            .fetch_one(pool)
            .await?;
    if !exists {
        return Err(not_found_invite());
    }
    let uses: Vec<Value> = sqlx::query_scalar(
        r#"SELECT jsonb_build_object('name',u.name,'used_at',to_char(x.used_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'total',count(*) OVER()::int) FROM word_atlas_personal.invite_uses x
            JOIN word_atlas_personal.users u ON u.id=x.user_id WHERE x.invite_id=$1
            ORDER BY x.used_at DESC,u.id LIMIT 20 OFFSET $2"#,
    ).bind(id).bind(offset(query)).fetch_all(pool).await?;
    let total = uses
        .first()
        .map_or(0, |value| value["total"].as_i64().unwrap_or(0));
    Ok(api_json(json!({"uses": uses, "total": total})))
}

pub(crate) async fn handle(
    state: &AppState,
    path: String,
    req: Request,
) -> Result<Response, ApiError> {
    check_mutation(&state.config, &req)?;
    let actor = account::require(account::current(state, req.headers()).await?)?;
    account::require_password_changed(&actor)?;
    if actor.role != "admin" {
        return Err(forbidden());
    }
    let pool = &state.db;
    let mut query = HashMap::new();
    for (key, value) in
        url::form_urlencoded::parse(req.uri().query().unwrap_or_default().as_bytes())
    {
        query
            .entry(key.into_owned())
            .or_insert_with(|| value.into_owned());
    }
    match (path.as_str(), req.method()) {
        ("/admin/users", &Method::GET) => list_users(pool, &actor, &query).await,
        ("/admin/users", &Method::POST) => create_user(pool, &actor, req).await,
        ("/admin/registration", &Method::GET) => {
            let mode = get_mode(&mut *pool.acquire().await?).await?;
            Ok(api_json(json!({"mode": mode})))
        }
        ("/admin/registration", &Method::PATCH) => {
            let input = json_body(req, 128_000).await?;
            let mode = string(&input["mode"]);
            if !MODES.contains(&mode) {
                return Err(ApiError::new(StatusCode::BAD_REQUEST, "请选择注册方式。"));
            }
            let mut db = admin_transaction(pool, &actor).await?;
            sqlx::query("UPDATE word_atlas_personal.registration SET mode=$1 WHERE singleton")
                .bind(mode)
                .execute(&mut *db)
                .await?;
            db.commit().await?;
            Ok(api_json(json!({"mode": mode})))
        }
        ("/admin/invites", &Method::GET) => list_invites(pool, &query).await,
        ("/admin/invites", &Method::POST) => create_invite(pool, &actor, req).await,
        _ => {
            static PATTERN: LazyLock<Regex> = LazyLock::new(|| {
                Regex::new(r"^/admin/(users|invites)/([a-f0-9-]{36})(?:/(password|uses|revoke))?$")
                    .unwrap()
            });
            let parts = PATTERN.captures(&path).ok_or_else(unknown)?;
            let id = &parts[2];
            match (&parts[1], parts.get(3).map(|m| m.as_str()), req.method()) {
                ("users", None, &Method::PATCH) => update_user(pool, &actor, id, req).await,
                ("users", Some("password"), &Method::POST) => {
                    reset_password(pool, &actor, id, req).await
                }
                ("invites", Some("uses"), &Method::GET) => invite_uses(pool, id, &query).await,
                ("invites", Some("revoke"), &Method::POST) => {
                    let mut db = admin_transaction(pool, &actor).await?;
                    let result = sqlx::query(
                        "UPDATE word_atlas_personal.invites SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1",
                    ).bind(id).execute(&mut *db).await?;
                    if result.rows_affected() == 0 {
                        return Err(not_found_invite());
                    }
                    db.commit().await?;
                    Ok(api_json(json!({})))
                }
                _ => Err(unknown()),
            }
        }
    }
}
