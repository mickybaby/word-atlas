use std::time::Duration;

use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use s3::{Bucket, BucketConfiguration, Region, creds::Credentials, error::S3Error};
use serde_json::json;
use tokio::sync::OnceCell;

use crate::{
    config::configured,
    database::hash,
    http::{ApiError, header_str},
};

pub(crate) struct ObjectStore {
    bucket: Option<Box<Bucket>>,
    writable: OnceCell<()>,
}

impl ObjectStore {
    pub fn from_env() -> anyhow::Result<Self> {
        let bucket = match (
            configured("ATLAS_S3_ENDPOINT"),
            configured("ATLAS_S3_ACCESS_KEY"),
            configured("ATLAS_S3_SECRET_KEY"),
        ) {
            (Some(endpoint), Some(key), Some(secret)) => {
                let region = Region::Custom {
                    region: configured("ATLAS_S3_REGION").unwrap_or_else(|| "us-east-1".into()),
                    endpoint,
                };
                let creds = Credentials::new(Some(&key), Some(&secret), None, None, None)?;
                let name = configured("ATLAS_S3_BUCKET").unwrap_or_else(|| "word-atlas".into());
                Some(
                    Bucket::new(&name, region, creds)?
                        .with_path_style()
                        .with_request_timeout(Duration::from_secs(30))?,
                )
            }
            _ => None,
        };
        Ok(Self {
            bucket,
            writable: OnceCell::new(),
        })
    }
    fn bucket(&self) -> Result<&Bucket, ApiError> {
        self.bucket
            .as_deref()
            .ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "RustFS 尚未配置。"))
    }
    pub async fn ensure_bucket(&self) -> Result<(), ApiError> {
        let bucket = self.bucket()?;
        self.writable
            .get_or_try_init(|| async {
                let head = bucket.head_object("").await;
                match head {
                    Ok((_, 200..=299)) => Ok(()),
                    Ok((_, 404)) | Err(S3Error::HttpFailWithBody(404, _)) => {
                        let result = Bucket::create_with_path_style(
                            &bucket.name,
                            bucket.region.clone(),
                            bucket.credentials().await.map_err(|e| storage_error(&e))?,
                            BucketConfiguration::default(),
                        )
                        .await;
                        match result {
                            Ok(response)
                                if (200..300).contains(&response.response_code)
                                    || (response.response_code == 409
                                        && response
                                            .response_text
                                            .contains("BucketAlreadyOwnedByYou")) =>
                            {
                                Ok(())
                            }
                            Err(S3Error::HttpFailWithBody(409, body))
                                if body.contains("BucketAlreadyOwnedByYou") =>
                            {
                                Ok(())
                            }
                            Err(e) => Err(storage_error(&e)),
                            Ok(response) => Err(status_error(response.response_code)),
                        }
                    }
                    Ok((_, status)) => Err(status_error(status)),
                    Err(e) => Err(storage_error(&e)),
                }
            })
            .await
            .map(|_| ())
    }
    pub async fn put(&self, key: &str, mime: &str, bytes: &[u8]) -> Result<(), ApiError> {
        self.ensure_bucket().await?;
        let reply = self
            .bucket()?
            .put_object_with_content_type(key, bytes, mime)
            .await
            .map_err(|e| storage_error(&e))?;
        if (200..300).contains(&reply.status_code()) {
            Ok(())
        } else {
            Err(status_error(reply.status_code()))
        }
    }
    pub async fn put_personal(
        &self,
        path: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<String, ApiError> {
        let key = format!("personal/{path}/{}", hash(bytes));
        self.put(&key, mime, bytes).await?;
        Ok(key)
    }
    pub async fn get(&self, key: &str) -> Result<Bytes, ApiError> {
        let reply = self
            .bucket()?
            .get_object(key)
            .await
            .map_err(|e| storage_error(&e))?;
        if (200..300).contains(&reply.status_code()) {
            Ok(reply.into_bytes())
        } else {
            Err(status_error(reply.status_code()))
        }
    }
    pub async fn original(&self, id: &str, kind: &str) -> Result<Option<Bytes>, ApiError> {
        let prefix = format!("bundled/{id}/{kind}/");
        let (page, status) = self
            .bucket()?
            .list_page(prefix.clone(), Some("/".into()), None, None, None)
            .await
            .map_err(|e| storage_error(&e))?;
        if !(200..300).contains(&status) {
            return Err(status_error(status));
        }
        let key = page.contents.iter().find(|object| {
            object.key.strip_prefix(&prefix).is_some_and(|suffix| {
                suffix.len() == 64
                    && suffix
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        });
        match key {
            Some(object) => self.get(&object.key).await.map(Some),
            None => Ok(None),
        }
    }
}

fn status_error(code: u16) -> ApiError {
    if code == 404 {
        ApiError::new(StatusCode::NOT_FOUND, "RustFS 中找不到这项素材。")
    } else {
        ApiError::new(StatusCode::BAD_GATEWAY, "暂时无法从 RustFS 读取素材。")
    }
}
fn storage_error(error: &S3Error) -> ApiError {
    if let S3Error::HttpFailWithBody(status, _) = error {
        return status_error(*status);
    }
    tracing::warn!("RustFS request failed");
    status_error(502)
}
fn bounds(range: &str, size: usize) -> Option<(usize, usize)> {
    let (start, end) = range.strip_prefix("bytes=")?.split_once('-')?;
    let digits = |s: &str| {
        (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse::<usize>().unwrap_or(usize::MAX))
    };
    if start.is_empty() {
        let suffix = digits(end)?;
        let start = size.saturating_sub(suffix);
        return (start < size).then_some((start, size));
    }
    let start = digits(start)?;
    let end = if end.is_empty() {
        size
    } else {
        digits(end)?.saturating_add(1).min(size)
    };
    (start < end).then_some((start, end))
}
pub(crate) fn payload(
    method: &Method,
    headers: &HeaderMap,
    data: Bytes,
    mime: &str,
    mode: RangeMode,
) -> Response {
    let size = data.len();
    let (status, start, end) = match (mode, header_str(headers, "range")) {
        (RangeMode::Catalog | RangeMode::Personal | RangeMode::Local, Some(value)) => {
            match if matches!(mode, RangeMode::Local) && value.starts_with("bytes=-") {
                None
            } else {
                bounds(value, size)
            } {
                Some((start, end)) => (StatusCode::PARTIAL_CONTENT, start, end),
                None => {
                    let mut res = if matches!(mode, RangeMode::Personal) && method != Method::HEAD {
                        (
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            axum::Json(json!({"error":"音频范围无效。"})),
                        )
                            .into_response()
                    } else {
                        StatusCode::RANGE_NOT_SATISFIABLE.into_response()
                    };
                    res.headers_mut()
                        .insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
                    res.headers_mut().insert(
                        header::CONTENT_RANGE,
                        format!("bytes */{size}").parse().unwrap(),
                    );
                    return res;
                }
            }
        }
        _ => (StatusCode::OK, 0, size),
    };
    let mut res = Response::new(if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(data.slice(start..end))
    });
    *res.status_mut() = status;
    let headers = res.headers_mut();
    if let Ok(mime) = mime.parse() {
        headers.insert(header::CONTENT_TYPE, mime);
    }
    headers.insert(
        header::CONTENT_LENGTH,
        (end - start).to_string().parse().unwrap(),
    );
    if !matches!(mode, RangeMode::None) {
        headers.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    }
    if status == StatusCode::PARTIAL_CONTENT {
        headers.insert(
            header::CONTENT_RANGE,
            format!("bytes {start}-{}/{size}", end - 1).parse().unwrap(),
        );
    }
    res
}
#[derive(Clone, Copy)]
pub(crate) enum RangeMode {
    None,
    Catalog,
    Personal,
    Local,
}
