use std::collections::HashMap;

use axum::{
    body::Bytes,
    extract::Request,
    http::{StatusCode, header},
    response::Response,
};
use serde_json::json;

use super::store::Session;
use crate::{
    account::{self, User},
    content::mime,
    database::hash,
    http::{ApiError, AppState, api_json, header_str, raw_body},
    media::{RangeMode, payload},
};

const MAX: usize = 2 * 1024 * 1024;
const PROFILE_SQL: &str = "INSERT INTO profiles(owner,nickname,bio) VALUES($1,$2,$3)
    ON CONFLICT(owner) DO UPDATE SET nickname=excluded.nickname,bio=excluded.bio";
const AVATAR_SQL: &str =
    "UPDATE profiles SET avatar=$2,avatar_mime=$3,avatar_version=$4 WHERE owner=$1";

pub(super) async fn update(
    state: &AppState,
    req: Request,
    user: User,
) -> Result<Response, ApiError> {
    let format_error = || ApiError::new(StatusCode::BAD_REQUEST, "资料格式有误。");
    let format = header_str(req.headers(), "content-type").ok_or_else(format_error)?;
    if !format
        .to_ascii_lowercase()
        .starts_with("multipart/form-data;")
    {
        return Err(format_error());
    }
    let invalid = || ApiError::new(StatusCode::BAD_REQUEST, "无法读取个人资料，请重试。");
    let boundary = multer::parse_boundary(format).map_err(|_| invalid())?;
    let headers = req.headers().clone();
    let data = raw_body(req, MAX + 24_000).await?;
    let mut form = multer::Multipart::new(
        futures::stream::once(async { Ok::<_, std::io::Error>(data) }),
        boundary,
    );
    let mut fields: HashMap<String, (bool, Bytes)> = HashMap::new();
    while let Some(field) = form.next_field().await.map_err(|_| invalid())? {
        let key = field.name().unwrap_or_default().to_owned();
        if !matches!(
            key.as_str(),
            "owner" | "nickname" | "bio" | "avatar" | "removeAvatar"
        ) || fields.contains_key(&key)
        {
            continue;
        }
        let is_file = field.file_name().is_some();
        fields.insert(key, (is_file, field.bytes().await.map_err(|_| invalid())?));
    }
    let field = |key: &str| {
        fields
            .get(key)
            .filter(|(file, _)| !file)
            .map(|(_, bytes)| String::from_utf8_lossy(bytes))
    };
    if field("owner").as_deref() != Some(&user.id) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "账号已切换，请重新打开个人中心。",
        ));
    }
    let invalid_names = || {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "昵称最多 32 个字符，个人简介最多 200 个字符。",
        )
    };
    let nickname = field("nickname")
        .filter(|s| s.encode_utf16().count() <= 32)
        .ok_or_else(invalid_names)?;
    let bio = field("bio")
        .filter(|s| s.encode_utf16().count() <= 200)
        .ok_or_else(invalid_names)?;
    let remove = field("removeAvatar").as_deref() == Some("true");
    let upload = if let Some((is_file, bytes)) = fields.get("avatar") {
        if !is_file || remove || bytes.is_empty() || bytes.len() > MAX {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "请选择一张不超过 2 MB 的图片。",
            ));
        }
        let mime = mime("img", bytes).ok_or_else(|| {
            ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "头像仅支持 PNG、JPEG 或 WebP。",
            )
        })?;
        Some((bytes.as_ref(), mime, hash(bytes)[..24].to_owned()))
    } else {
        None
    };
    let mut db = Session::begin(&state.db, true).await?;
    sqlx::query(PROFILE_SQL)
        .bind(&user.id)
        .bind(nickname.trim())
        .bind(bio.trim())
        .execute(db.connection())
        .await?;
    if upload.is_some() || remove {
        let mime = upload.as_ref().map(|(_, mime, _)| *mime);
        let version = upload.as_ref().map(|(_, _, version)| version.as_str());
        let key = if let Some((bytes, mime, _)) = upload.as_ref() {
            Some(
                state
                    .storage
                    .put_personal(&format!("avatar/{}", user.id), mime, bytes)
                    .await?,
            )
        } else {
            None
        };
        sqlx::query(AVATAR_SQL)
            .bind(&user.id)
            .bind(key)
            .bind(mime)
            .bind(version)
            .execute(db.connection())
            .await?;
    }
    db.commit().await?;
    let user = account::require(account::current(state, &headers).await?)?;
    Ok(api_json(json!({"user":account::account(state,&user)})))
}

pub(super) async fn avatar(
    state: &AppState,
    req: Request,
    owner: &str,
    id: &str,
    version: &str,
) -> Result<Response, ApiError> {
    let missing = || ApiError::new(StatusCode::NOT_FOUND, "找不到这个头像。");
    if owner != id {
        return Err(missing());
    }
    let query = "SELECT avatar,avatar_mime FROM profiles WHERE owner=$1 AND avatar_version=$2 AND avatar IS NOT NULL";
    let mut db = Session::begin(&state.db, false).await?;
    let (key, mime): (String, String) = sqlx::query_as(query)
        .bind(id)
        .bind(version)
        .fetch_optional(db.connection())
        .await?
        .ok_or_else(missing)?;
    db.commit().await?;
    let bytes = state.storage.get(&key).await?;
    let mut res = payload(req.method(), req.headers(), bytes, &mime, RangeMode::None);
    res.headers_mut().remove(header::ACCEPT_RANGES);
    Ok(res)
}
