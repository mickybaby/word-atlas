use axum::{
    extract::Request,
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use rand::{RngCore, rngs::OsRng};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::{
    account_policy::{
        PASSWORD_MESSAGE, USERNAME_MESSAGE, normalize_username, valid_password, valid_username,
    },
    database::{hash, now},
    http::{ApiError, AppState, api_json, check_mutation, header_str, json_body},
};

const COOKIE: &str = "word_atlas_session";
const SESSION_SECONDS: i64 = 30 * 86_400;
static HASH_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

#[derive(sqlx::FromRow)]
pub(crate) struct User {
    pub id: String,
    pub name: String,
    pub role: String,
    pub must_change: bool,
    nickname: Option<String>,
    bio: Option<String>,
    avatar_version: Option<String>,
}

#[derive(sqlx::FromRow)]
struct Credentials {
    id: String,
    password: String,
    enabled: bool,
    must_change: bool,
}

fn ascii_hex(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn token(headers: &HeaderMap) -> Option<String> {
    let cookie = header_str(headers, "cookie")?
        .split(';')
        .find_map(|cookie| cookie.trim_start().strip_prefix(COOKIE)?.strip_prefix('='))?;
    (cookie.len() == 64 && ascii_hex(cookie)).then(|| hash(cookie))
}

pub(crate) fn random_hex<const N: usize>() -> String {
    let mut data = [0; N];
    OsRng.fill_bytes(&mut data);
    hex::encode(data)
}

pub(crate) fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

pub(crate) fn len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn derive(password: &str, salt: &str) -> Result<[u8; 64], ApiError> {
    let params = scrypt::Params::new(14, 8, 1, 64).map_err(|_| ApiError::unavailable())?;
    let mut output = [0; 64];
    scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut output)
        .map_err(|_| ApiError::unavailable())?;
    Ok(output)
}

pub(crate) async fn password_hash(password: &str) -> Result<String, ApiError> {
    let password = password.to_owned();
    let slot = HASH_SLOTS
        .acquire()
        .await
        .map_err(|_| ApiError::unavailable())?;
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        let salt = random_hex::<16>();
        Ok(format!("{salt}:{}", hex::encode(derive(&password, &salt)?)))
    })
    .await
    .map_err(|_| ApiError::unavailable())?
}

pub(crate) async fn verify(password: &str, stored: Option<&str>) -> Result<bool, ApiError> {
    if !valid_password(password, true) {
        return Ok(false);
    }
    let (salt, secret) = stored
        .map(|stored| {
            let mut fields = stored.split(':');
            (fields.next().unwrap_or_default(), fields.next().unwrap_or_default())
        })
        .unwrap_or(("unknown-user-salt", "00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"));
    if secret.len() != 128 || !ascii_hex(secret) {
        return Ok(false);
    }
    let guess = password.to_owned();
    let salt = salt.to_owned();
    let expected = hex::decode(secret).map_err(|_| ApiError::unavailable())?;
    let slot = HASH_SLOTS
        .acquire()
        .await
        .map_err(|_| ApiError::unavailable())?;
    let matches = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        Ok::<_, ApiError>(bool::from(
            derive(&guess, &salt)?.as_slice().ct_eq(&expected),
        ))
    })
    .await
    .map_err(|_| ApiError::unavailable())??;
    Ok(matches && stored.is_some())
}

pub(crate) fn strong(password: &str) -> Result<(), ApiError> {
    if !valid_password(password, false) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            PASSWORD_MESSAGE.as_str(),
        ));
    }
    Ok(())
}

pub(crate) async fn current(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<User>, ApiError> {
    let Some(token) = token(headers) else {
        return Ok(None);
    };
    Ok(sqlx::query_as(
        "SELECT u.id,u.name,u.role,u.must_change,p.nickname,p.bio,p.avatar_version
             FROM word_atlas_personal.sessions s JOIN word_atlas_personal.users u ON u.id=s.owner
             LEFT JOIN word_atlas_personal.profiles p ON p.owner=u.id
             WHERE s.token=$1 AND s.expiry>$2 AND u.enabled",
    )
    .bind(token)
    .bind(now())
    .fetch_optional(&state.db)
    .await?)
}

pub(crate) fn require(user: Option<User>) -> Result<User, ApiError> {
    user.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "请先登录。"))
}

pub(crate) fn require_password_changed(user: &User) -> Result<(), ApiError> {
    if user.must_change {
        Err(ApiError::new(StatusCode::FORBIDDEN, "请先修改初始密码。"))
    } else {
        Ok(())
    }
}

pub(crate) fn account(state: &AppState, user: &User) -> Value {
    json!({
        "id": user.id, "name": user.name, "admin": user.role == "admin", "role": user.role,
        "mustChangePassword": user.must_change, "nickname": user.nickname.as_deref().unwrap_or_default(),
        "bio": user.bio.as_deref().unwrap_or_default(),
        "avatar": user.avatar_version.as_ref().filter(|version| !version.is_empty())
            .map(|version| format!("{}/avatar/{}/{version}", state.config.prefix, user.id)),
    })
}

fn session_cookie(
    state: &AppState,
    response: &mut Response,
    token: &str,
    age: i64,
) -> Result<(), ApiError> {
    let secure = if state.config.secure_cookie {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{COOKIE}={token}; Path={}; Max-Age={age}; HttpOnly; SameSite=Strict{secure}",
        state.config.prefix
    );
    response.headers_mut().insert(
        header::SET_COOKIE,
        cookie.parse().map_err(|_| ApiError::unavailable())?,
    );
    Ok(())
}

async fn signed_in(state: &AppState, raw: &str) -> Result<Response, ApiError> {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        format!("{COOKIE}={raw}")
            .parse()
            .map_err(|_| ApiError::unavailable())?,
    );
    let user = require(current(state, &headers).await?)?;
    let mut response = api_json(json!({"user": account(state, &user)}));
    session_cookie(state, &mut response, raw, SESSION_SECONDS)?;
    Ok(response)
}

pub(crate) async fn get_mode(db: &mut PgConnection) -> Result<String, ApiError> {
    Ok(
        sqlx::query_scalar("SELECT mode FROM word_atlas_personal.registration WHERE singleton")
            .fetch_one(db)
            .await?,
    )
}

pub(crate) async fn lock_access(db: &mut PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(851844)")
        .execute(db)
        .await?;
    Ok(())
}

async fn pg_user(db: &mut PgConnection, id: &str) -> Result<Option<Credentials>, ApiError> {
    Ok(sqlx::query_as(
        "SELECT id,password,enabled,must_change FROM word_atlas_personal.users WHERE id=$1",
    )
    .bind(id)
    .fetch_optional(db)
    .await?)
}

fn invalid_login() -> ApiError {
    ApiError::new(StatusCode::UNAUTHORIZED, "用户名或密码不正确。")
}

pub(crate) fn duplicate_name() -> ApiError {
    ApiError::new(StatusCode::CONFLICT, "此用户名已被使用。")
}

async fn pg_register(
    pool: &PgPool,
    name: &str,
    password: &str,
    invite: &str,
    personal_only: bool,
) -> Result<Credentials, ApiError> {
    let password = password_hash(password).await?;
    let mut db = pool.begin().await?;
    lock_access(&mut db).await?;
    let mode = if personal_only {
        "open".to_owned()
    } else {
        get_mode(&mut db).await?
    };
    if mode == "closed" {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "注册当前已关闭。"));
    }
    let mut invite_id: Option<String> = None;
    if mode == "invite" {
        let invite = invite.trim().to_uppercase();
        let invalid = || ApiError::new(StatusCode::BAD_REQUEST, "邀请码无效、已过期或已用完。");
        if len(&invite) > 64 {
            return Err(invalid());
        }
        invite_id = Some(sqlx::query_scalar(
            "UPDATE word_atlas_personal.invites SET used=used+1
             WHERE code=$1 AND revoked_at IS NULL AND expires_at>now() AND used<max_uses RETURNING id",
        ).bind(invite).fetch_optional(&mut *db).await?.ok_or_else(invalid)?);
    }
    let id = Uuid::new_v4().to_string();
    let inserted = sqlx::query(
        "INSERT INTO word_atlas_personal.users(id,name,password,role,must_change,source,created_at)
         VALUES($1,$2,$3,'user',false,$4,now()) ON CONFLICT(name) DO NOTHING",
    )
    .bind(&id)
    .bind(name)
    .bind(&password)
    .bind(mode)
    .execute(&mut *db)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(duplicate_name());
    }
    if let Some(invite_id) = invite_id {
        sqlx::query("INSERT INTO word_atlas_personal.invite_uses(invite_id,user_id) VALUES($1,$2)")
            .bind(invite_id)
            .bind(&id)
            .execute(&mut *db)
            .await?;
    }
    db.commit().await?;
    Ok(Credentials {
        id,
        password,
        enabled: true,
        must_change: false,
    })
}

async fn login(
    state: &AppState,
    route: &str,
    req: Request,
    ip: &str,
) -> Result<Response, ApiError> {
    state.limits.check(&state.db, &[("auth", ip, 25)]).await?;
    let previous = token(req.headers());
    let input = json_body(req, 128_000).await?;
    let name = normalize_username(string(&input["name"]));
    let password = string(&input["password"]);
    let register = route == "/register";
    if !valid_username(&name) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            USERNAME_MESSAGE.as_str(),
        ));
    }
    if register {
        strong(password)?;
    } else if !valid_password(password, true) {
        return Err(invalid_login());
    }
    let raw = random_hex::<32>();
    let next = hash(&raw);
    let pool = &state.db;
    let user =
        if register {
            pg_register(
                pool,
                &name,
                password,
                string(&input["invite"]),
                state.config.personal_only,
            )
            .await?
        } else {
            let user: Option<Credentials> = sqlx::query_as(
            "SELECT id,password,enabled,must_change FROM word_atlas_personal.users WHERE name=$1",
        ).bind(&name).fetch_optional(pool).await?;
            if !verify(password, user.as_ref().map(|u| u.password.as_str())).await? {
                return Err(invalid_login());
            }
            user.filter(|u| u.enabled).ok_or_else(invalid_login)?
        };
    let mut db = pool.begin().await?;
    lock_access(&mut db).await?;
    let active = pg_user(&mut db, &user.id).await?;
    if !active.is_some_and(|u| u.enabled && u.password == user.password) {
        return Err(invalid_login());
    }
    if let Some(previous) = previous {
        sqlx::query("DELETE FROM word_atlas_personal.sessions WHERE token=$1")
            .bind(previous)
            .execute(&mut *db)
            .await?;
    }
    let now = now();
    sqlx::query("DELETE FROM word_atlas_personal.sessions WHERE expiry<=$1")
        .bind(now)
        .execute(&mut *db)
        .await?;
    sqlx::query("INSERT INTO word_atlas_personal.sessions VALUES($1,$2,$3)")
        .bind(&next)
        .bind(&user.id)
        .bind(now + SESSION_SECONDS * 1000)
        .execute(&mut *db)
        .await?;
    db.commit().await?;
    signed_in(state, &raw).await
}

async fn change_password(state: &AppState, req: Request, ip: &str) -> Result<Response, ApiError> {
    let user = require(current(state, req.headers()).await?)?;
    let old_token = token(req.headers()).ok_or_else(invalid_login)?;
    state
        .limits
        .check(
            &state.db,
            &[("password", ip, 10), ("password-account", &user.id, 8)],
        )
        .await?;
    let input = json_body(req, 128_000).await?;
    let password = string(&input["password"]);
    strong(password)?;
    let pool = &state.db;
    let snapshot = pg_user(&mut *pool.acquire().await?, &user.id)
        .await?
        .filter(|u| u.enabled)
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "请重新登录。"))?;
    if !snapshot.must_change
        && !verify(string(&input["currentPassword"]), Some(&snapshot.password)).await?
    {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "当前密码不正确。"));
    }
    if verify(password, Some(&snapshot.password)).await? {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "新密码须与当前密码不同。",
        ));
    }
    let password = password_hash(password).await?;
    let raw = random_hex::<32>();
    let mut db = pool.begin().await?;
    lock_access(&mut db).await?;
    let now = now();
    let valid: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM word_atlas_personal.sessions WHERE token=$1 AND owner=$2 AND expiry>$3)")
        .bind(old_token).bind(&user.id).bind(now).fetch_one(&mut *db).await?;
    let active = pg_user(&mut db, &user.id).await?;
    if !valid || !active.is_some_and(|u| u.enabled && u.password == snapshot.password) {
        return Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "账号状态已更新，请重新登录。",
        ));
    }
    sqlx::query("UPDATE word_atlas_personal.users SET password=$2,must_change=false WHERE id=$1")
        .bind(&user.id)
        .bind(password)
        .execute(&mut *db)
        .await?;
    sqlx::query("DELETE FROM word_atlas_personal.sessions WHERE owner=$1")
        .bind(&user.id)
        .execute(&mut *db)
        .await?;
    sqlx::query("INSERT INTO word_atlas_personal.sessions VALUES($1,$2,$3)")
        .bind(hash(&raw))
        .bind(user.id)
        .bind(now + SESSION_SECONDS * 1000)
        .execute(&mut *db)
        .await?;
    db.commit().await?;
    signed_in(state, &raw).await
}

pub(crate) async fn handle(
    state: &AppState,
    route: String,
    req: Request,
    ip: &str,
) -> Result<Response, ApiError> {
    check_mutation(&state.config, &req)?;
    match route.as_str() {
        "/session" => {
            let user = current(state, req.headers()).await?;
            let mode = if state.config.personal_only {
                "open".to_owned()
            } else {
                get_mode(&mut *state.db.acquire().await?).await?
            };
            Ok(api_json(json!({
                "user": user.as_ref().map(|user| account(state, user)),
                "registration": mode != "closed", "managed": state.config.managed(),
                "invite": mode == "invite", "capabilities": state.providers.flags(),
            })))
        }
        "/register" | "/login" => login(state, &route, req, ip).await,
        "/password" => change_password(state, req, ip).await,
        "/logout" => {
            if let Some(token) = token(req.headers()) {
                sqlx::query("DELETE FROM word_atlas_personal.sessions WHERE token=$1")
                    .bind(token)
                    .execute(&state.db)
                    .await?;
            }
            let mut response = api_json(json!({}));
            session_cookie(state, &mut response, "", 0)?;
            Ok(response)
        }
        _ => unreachable!(),
    }
}
