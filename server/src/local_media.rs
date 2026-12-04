use std::{path::Path, sync::LazyLock};

use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::Response,
};
use regex::Regex;
use serde_json::Value;

use crate::{
    http::{AppState, empty},
    media::{RangeMode, payload},
};

pub(crate) async fn handle(
    state: &AppState,
    method: Method,
    path: String,
    request_headers: HeaderMap,
) -> Option<Response> {
    if !path.starts_with("/local/") {
        return None;
    }
    if state.config.managed()
        || state.config.production
        || !matches!(method, Method::GET | Method::HEAD)
    {
        let mut response = empty(StatusCode::NOT_FOUND);
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Some(response);
    }

    let root = state.config.root.join(".local");
    if path == "/local/catalog.json" {
        let Ok(bytes) = tokio::fs::read(root.join("catalog.json")).await else {
            return Some(empty(StatusCode::NOT_FOUND));
        };
        let size = bytes.len();
        let mut response = Response::new(if method == Method::HEAD {
            Body::empty()
        } else {
            Body::from(bytes)
        });
        let headers = response.headers_mut();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
        return Some(response);
    }

    static ASSET: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^/local/media/(image|uk|us|sentence)/([0-9]{1,5})$").unwrap()
    });
    let Some(matched) = ASSET.captures(&path) else {
        return Some(empty(StatusCode::NOT_FOUND));
    };
    let map = tokio::fs::read(root.join("media-map.json"))
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let Some(file) = map
        .as_ref()
        .and_then(|v| v[&matched[2]][&matched[1]].as_str())
    else {
        return Some(empty(StatusCode::NOT_FOUND));
    };
    let file = root.join(Path::new(file));
    let Ok(bytes) = tokio::fs::read(&file).await else {
        return Some(empty(StatusCode::NOT_FOUND));
    };
    let extension = file
        .extension()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        _ => "application/octet-stream",
    };
    let mut result = payload(
        &method,
        &request_headers,
        bytes.into(),
        mime,
        RangeMode::Local,
    );
    result.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=3600"),
    );
    Some(result)
}
