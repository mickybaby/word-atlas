use std::{collections::HashMap, io::Cursor};

use axum::{
    body::Bytes,
    extract::Request,
    http::{StatusCode, header},
    response::Response,
};
use image::{DynamicImage, ImageDecoder, ImageReader, Limits};
use multer::{Constraints, SizeLimit};
use serde_json::json;
use tokio::sync::Semaphore;

use super::store::Session;
use crate::{
    account::{self, User},
    database::hash,
    http::{ApiError, AppState, api_json, header_str},
    media::{RangeMode, payload},
};

const MAX_UPLOAD: u64 = 100 * 1024 * 1024;
const FORM_OVERHEAD: u64 = 24_000;
const AVATAR_EDGE: u32 = 512;
const MAX_PIXELS: u64 = 64_000_000;
const AVATAR_MIME: &str = "image/webp";
// Keep concurrent input buffering and image decoding within the same memory budget.
static PROFILE_UPLOAD: Semaphore = Semaphore::const_new(1);
const PROFILE_SQL: &str = "INSERT INTO profiles(owner,nickname,bio) VALUES($1,$2,$3)
    ON CONFLICT(owner) DO UPDATE SET nickname=excluded.nickname,bio=excluded.bio";
const AVATAR_SQL: &str =
    "UPDATE profiles SET avatar=$2,avatar_mime=$3,avatar_version=$4 WHERE owner=$1";

fn form_error(error: multer::Error) -> ApiError {
    match error {
        multer::Error::FieldSizeExceeded { .. } | multer::Error::StreamSizeExceeded { .. } => {
            ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "头像大小不能超过 100 MB。")
        }
        _ => ApiError::new(StatusCode::BAD_REQUEST, "无法读取个人资料，请重试。"),
    }
}

fn compressed_avatar(bytes: Bytes) -> Result<Vec<u8>, ApiError> {
    let unsupported = || {
        ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "头像仅支持 PNG、JPEG 或 WebP。",
        )
    };
    let invalid = |_| {
        ApiError::new(
            StatusCode::BAD_REQUEST,
            "无法读取头像，图片可能已损坏或尺寸过大。",
        )
    };
    let format = image::guess_format(&bytes).map_err(|_| unsupported())?;
    if !matches!(
        format,
        image::ImageFormat::Png | image::ImageFormat::Jpeg | image::ImageFormat::WebP
    ) {
        return Err(unsupported());
    }
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(invalid)?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "头像不能超过 6400 万像素。",
        ));
    }
    let orientation = decoder.orientation().map_err(invalid)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(invalid)?;
    image.apply_orientation(orientation);
    if image.width() > AVATAR_EDGE || image.height() > AVATAR_EDGE {
        image = image.thumbnail(AVATAR_EDGE, AVATAR_EDGE);
    }
    // WebP preserves transparency. Converting to 8-bit also supports 16-bit PNG inputs.
    let image = if image.color().has_alpha() {
        DynamicImage::ImageRgba8(image.into_rgba8())
    } else {
        DynamicImage::ImageRgb8(image.into_rgb8())
    };
    let mut output = Cursor::new(Vec::new());
    image
        .write_to(&mut output, image::ImageFormat::WebP)
        .map_err(|_| ApiError::unavailable())?;
    Ok(output.into_inner())
}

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
    let boundary = multer::parse_boundary(format).map_err(form_error)?;
    let headers = req.headers().clone();
    let slot = PROFILE_UPLOAD.try_acquire().map_err(|_| {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "正在处理其他头像，请稍后重试。",
        )
    })?;
    let limits = SizeLimit::new()
        .whole_stream(MAX_UPLOAD + FORM_OVERHEAD)
        .per_field(FORM_OVERHEAD)
        .for_field("avatar", MAX_UPLOAD);
    let mut form = multer::Multipart::with_constraints(
        req.into_body().into_data_stream(),
        boundary,
        Constraints::new().size_limit(limits),
    );
    let mut fields: HashMap<String, (bool, Bytes)> = HashMap::new();
    while let Some(field) = form.next_field().await.map_err(form_error)? {
        let key = field.name().unwrap_or_default().to_owned();
        if !matches!(
            key.as_str(),
            "owner" | "nickname" | "bio" | "avatar" | "removeAvatar"
        ) || fields.contains_key(&key)
        {
            continue;
        }
        let is_file = field.file_name().is_some();
        fields.insert(key, (is_file, field.bytes().await.map_err(form_error)?));
    }
    let avatar = fields.remove("avatar");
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
    let upload = if let Some((is_file, bytes)) = avatar {
        if !is_file || remove || bytes.is_empty() {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "请选择一张头像图片。",
            ));
        }
        let bytes = tokio::task::spawn_blocking(move || {
            let _slot = slot;
            compressed_avatar(bytes)
        })
        .await
        .map_err(|_| ApiError::unavailable())??;
        let version = hash(&bytes)[..24].to_owned();
        Some((bytes, version))
    } else {
        drop(slot);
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
        let mime = upload.as_ref().map(|_| AVATAR_MIME);
        let version = upload.as_ref().map(|(_, version)| version.as_str());
        let key = if let Some((bytes, _)) = upload.as_ref() {
            Some(
                state
                    .storage
                    .put_personal(&format!("avatar/{}", user.id), AVATAR_MIME, bytes)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compresses_a_transparent_png_without_changing_its_aspect_ratio() {
        let source = image::RgbaImage::from_pixel(1024, 768, image::Rgba([20, 40, 60, 128]));
        let mut png = Cursor::new(Vec::new());
        source.write_to(&mut png, image::ImageFormat::Png).unwrap();

        let webp = compressed_avatar(Bytes::from(png.into_inner()))
            .unwrap_or_else(|error| panic!("{}", error.reason()));
        let result = image::load_from_memory_with_format(&webp, image::ImageFormat::WebP)
            .unwrap()
            .into_rgba8();
        assert_eq!(result.dimensions(), (512, 384));
        assert_eq!(result.get_pixel(0, 0)[3], 128);
    }
}
