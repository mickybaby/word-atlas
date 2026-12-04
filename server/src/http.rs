use std::{
    borrow::Cow,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};
use tower::ServiceExt;
use tower_http::services::ServeDir;

use crate::{
    Config, account, administration, catalog,
    content::Bundled,
    database::{self, RateLimits},
    media::ObjectStore,
    personal,
    provider::Providers,
    schema, sync,
};

pub(crate) struct AppState {
    pub config: Config,
    pub db: sqlx::PgPool,
    pub limits: RateLimits,
    pub bundled: Bundled,
    pub providers: Providers,
    pub storage: ObjectStore,
    pub personal_wake: tokio::sync::Notify,
    files: ServeDir,
}

pub async fn app(config: Config) -> anyhow::Result<Router> {
    let assets = config
        .root
        .join(if config.production { "dist" } else { "public" });
    let bundled = Bundled::load(&assets)?;
    let storage = ObjectStore::from_env()?;
    let providers = Providers::from_env()?;
    let db = database::connect(&config).await?;
    schema::initialize(&config, &db, &bundled).await?;
    let state = Arc::new(AppState {
        config,
        db,
        storage,
        providers,
        bundled,
        files: ServeDir::new(assets),
        limits: RateLimits::default(),
        personal_wake: tokio::sync::Notify::new(),
    });
    personal::recover(&state)
        .await
        .map_err(|error| anyhow::anyhow!("{}", error.reason()))?;
    tokio::spawn(personal::worker(state.clone()));
    tokio::spawn(personal::worker(state.clone()));
    if state.config.managed() {
        tokio::spawn(catalog::worker(state.clone()));
    }
    Ok(Router::new().fallback(dispatch).with_state(state))
}

pub(crate) struct ApiError {
    status: StatusCode,
    reason: Cow<'static, str>,
    retry: Option<i32>,
}

impl ApiError {
    pub(crate) fn new(status: StatusCode, reason: &'static str) -> Self {
        Self {
            status,
            reason: reason.into(),
            retry: None,
        }
    }
    pub(crate) fn message(status: StatusCode, reason: String) -> Self {
        Self {
            status,
            reason: reason.into(),
            retry: None,
        }
    }
    pub(crate) fn reason(&self) -> &str {
        &self.reason
    }
    pub(crate) fn status(&self) -> StatusCode {
        self.status
    }
    pub(crate) fn unavailable() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "个人词库暂时不可用，请稍后再试。",
        )
    }
    pub(crate) fn rate_limited(delay: i32) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            reason: "访问过于频繁，请稍后再试。".into(),
            retry: Some(delay),
        }
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(error: sqlx::Error) -> Self {
        tracing::error!(%error, "database request failed");
        Self::unavailable()
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = (self.status, Json(json!({"error": self.reason}))).into_response();
        if let Some(delay) = self.retry {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(delay));
        }
        response
    }
}

pub(crate) fn empty(status: StatusCode) -> Response {
    status.into_response()
}

pub(crate) fn api_json(value: Value) -> Response {
    Json(value).into_response()
}

pub(crate) fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

pub(crate) async fn raw_body(req: Request, limit: usize) -> Result<axum::body::Bytes, ApiError> {
    if header_str(req.headers(), "content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|size| size > limit)
    {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "文件或请求太大。",
        ));
    }
    to_bytes(req.into_body(), limit).await.map_err(|error| {
        if std::error::Error::source(&error)
            .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
        {
            ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "文件或请求太大。")
        } else {
            ApiError::new(StatusCode::BAD_REQUEST, "请求格式有误。")
        }
    })
}

pub(crate) async fn json_body(req: Request, limit: usize) -> Result<Value, ApiError> {
    let bytes = raw_body(req, limit).await?;
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "请求格式有误。"))
}

pub(crate) fn check_mutation(config: &Config, request: &Request) -> Result<(), ApiError> {
    if matches!(*request.method(), Method::GET | Method::HEAD) {
        return Ok(());
    }
    let headers = request.headers();
    let allowed_site = header_str(headers, "sec-fetch-site")
        .is_none_or(|site| matches!(site, "same-origin" | "none"));
    let allowed_origin = header_str(headers, "origin").is_none_or(|value| {
        url::Url::parse(value).ok().is_some_and(|origin| {
            if let Some(expected) = &config.origin {
                return origin.origin() == expected.origin();
            }
            let mut host = origin.host_str().unwrap_or_default().to_owned();
            if let Some(port) = origin.port() {
                host.push_str(&format!(":{port}"));
            }
            header_str(headers, "host") == Some(&host)
        })
    });
    if allowed_origin && allowed_site {
        Ok(())
    } else {
        Err(ApiError::new(StatusCode::FORBIDDEN, "请从本站提交操作。"))
    }
}

fn client_ip(state: &AppState, request: &Request) -> String {
    let peer = request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip());
    if state.config.trust_local_proxy
        && peer.is_some_and(|ip| ip.to_canonical().is_loopback())
        && let Some(forwarded) = header_str(request.headers(), "x-real-ip")
        && forwarded.parse::<IpAddr>().is_ok()
    {
        return forwarded.to_owned();
    }
    peer.map_or_else(|| "unknown".into(), |ip| ip.to_string())
}

fn media_route(route: &str) -> bool {
    ["/catalog/media/", "/media/", "/avatar/"]
        .iter()
        .any(|prefix| route.starts_with(prefix))
}

async fn library(
    state: &AppState,
    route: String,
    request: Request,
    ip: &str,
) -> Result<Response, ApiError> {
    check_mutation(&state.config, &request)?;
    let managed = state.config.managed();
    let catalog = route.starts_with("/catalog/");
    let media = media_route(&route);
    if catalog && !managed {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "在线公共图鉴未启用。"));
    }
    if managed
        && media
        && header_str(request.headers(), "sec-fetch-site") == Some("cross-site")
        && header_str(request.headers(), "sec-fetch-mode") != Some("navigate")
    {
        state.limits.record_media_denial(&state.db, ip);
        return Err(ApiError::new(StatusCode::FORBIDDEN, "请在词光内访问媒体。"));
    }
    let user = account::require(account::current(state, request.headers()).await?)?;
    account::require_password_changed(&user)?;
    if managed && (catalog || media) {
        let (account_scope, ip_scope, account_max, ip_max) = if media {
            ("media:account", "media:ip", 240, 600)
        } else if route == "/catalog/index" {
            ("index:account", "index:ip", 8, 24)
        } else {
            ("catalog:account", "catalog:ip", 75, 200)
        };
        state
            .limits
            .check(
                &state.db,
                &[
                    (account_scope, &user.id, account_max),
                    (ip_scope, ip, ip_max),
                ],
            )
            .await?;
    }
    if managed && (catalog || route.starts_with("/admin/")) {
        catalog::handle(state, &route, request, user).await
    } else {
        personal::handle(state, &route, request, user).await
    }
}

async fn dispatch(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let path = request.uri().path();
    let config = &state.config;
    if let Some(route) = path
        .strip_prefix(&config.prefix)
        .filter(|route| route.starts_with('/'))
    {
        let ip = client_ip(&state, &request);
        let protected_media = config.managed() && media_route(route);
        let mut response = match (route, request.method()) {
            ("/session", &Method::GET) | ("/register" | "/login" | "/logout", &Method::POST) => {
                account::handle(&state, route.to_owned(), request, &ip).await
            }
            ("/password", &Method::POST) if config.managed() => {
                account::handle(&state, route.to_owned(), request, &ip).await
            }
            ("/preferences" | "/progress", _) if config.managed() => {
                sync::handle(&state, route == "/progress", request).await
            }
            (route, _) if config.managed() && administration::matches(route) => {
                administration::handle(&state, route.to_owned(), request).await
            }
            _ => library(&state, route.to_owned(), request, &ip).await,
        }
        .unwrap_or_else(IntoResponse::into_response);
        let headers = response.headers_mut();
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-store"),
        );
        headers.insert(header::VARY, HeaderValue::from_static("*"));
        if protected_media {
            headers.insert(
                "cross-origin-resource-policy",
                HeaderValue::from_static("same-origin"),
            );
        }
        headers.insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        if headers
            .get(header::CONTENT_TYPE)
            .is_some_and(|value| value == "application/json")
        {
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            );
        }
        return response;
    }
    static_response(&state, request).await
}

fn decode_path(path: &str) -> Option<std::borrow::Cow<'_, str>> {
    if path.as_bytes().iter().enumerate().any(|(i, &byte)| {
        byte == b'%'
            && !path
                .as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
    }) {
        return None;
    }
    percent_decode_str(path).decode_utf8().ok()
}

async fn static_response(state: &AppState, mut req: Request) -> Response {
    if let Some(response) = crate::local_media::handle(
        state,
        req.method().clone(),
        req.uri().path().to_owned(),
        req.headers().clone(),
    )
    .await
    {
        return response;
    }
    let path = req.uri().path();
    let mount = &state.config.mount;
    if path == mount.trim_end_matches('/') && mount != "/" {
        return (
            StatusCode::PERMANENT_REDIRECT,
            [(header::LOCATION, mount.as_str())],
        )
            .into_response();
    }
    let Some(relative) = path.strip_prefix(mount) else {
        return empty(StatusCode::NOT_FOUND);
    };
    let Some(decoded) = decode_path(relative) else {
        return empty(StatusCode::BAD_REQUEST);
    };
    if decoded.contains('\0') || decoded.split(['/', '\\']).any(|part| part.starts_with('.')) {
        return empty(StatusCode::NOT_FOUND);
    }
    if state.config.managed() {
        let protected = decoded.to_ascii_lowercase();
        let protected = protected
            .strip_prefix("dist/")
            .or_else(|| protected.strip_prefix("public/"))
            .unwrap_or(&protected);
        if matches!(protected.split('/').next(), Some("atlas" | "local")) {
            return (StatusCode::NOT_FOUND, [(header::CACHE_CONTROL, "no-store")]).into_response();
        }
        if decoded == "sw.js" && req.method() == Method::GET {
            let worker: PathBuf = state.config.root.join(if state.config.production {
                "dist/sw.js"
            } else {
                "public/sw.js"
            });
            return match tokio::fs::read_to_string(worker).await {
                Ok(js) => (
                    [
                        (header::CACHE_CONTROL, "no-store"),
                        (header::CONTENT_TYPE, "text/javascript; charset=utf-8"),
                    ],
                    format!("self.ATLAS_MANAGED = true;\n{js}"),
                )
                    .into_response(),
                Err(_) => empty(StatusCode::INTERNAL_SERVER_ERROR),
            };
        }
    }
    if !matches!(*req.method(), Method::GET | Method::HEAD) {
        return empty(StatusCode::NOT_FOUND);
    }
    let Ok(uri) = format!("/{relative}").parse::<Uri>() else {
        return empty(StatusCode::BAD_REQUEST);
    };
    *req.uri_mut() = uri;
    if let Some(range) = header_str(req.headers(), "range") {
        let valid = range
            .strip_prefix("bytes=")
            .and_then(|range| range.split_once('-'))
            .is_some_and(|(start, end)| {
                let Ok(start) = start.parse::<u64>() else {
                    return false;
                };
                end.is_empty() || end.parse::<u64>().is_ok_and(|end| end >= start)
            });
        if !valid {
            req.headers_mut().remove(header::RANGE);
        }
    }
    let response = state
        .files
        .clone()
        .oneshot(req)
        .await
        .unwrap_or_else(|never| match never {});
    let mut response = response.map(Body::new);
    if response.status().is_success() {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public,max-age=0"),
        );
    }
    response
}
