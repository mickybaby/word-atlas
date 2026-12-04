use std::{net::SocketAddr, path::PathBuf};

use anyhow::{Context, Result, bail};
use tokio::{net::TcpListener, signal};
use word_atlas_server::{Config, app};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let root = std::env::var_os("ATLAS_ROOT")
        .map(PathBuf::from)
        .unwrap_or(std::env::current_dir()?);
    match std::env::args().nth(1).as_deref() {
        Some("--healthcheck") => return healthcheck().await,
        Some("--migrate-media") => return word_atlas_server::migrate_media::run(root).await,
        Some(flag) => bail!("Unknown option {flag}"),
        None => {}
    }
    let config = Config::from_env(root)?;
    let listener = TcpListener::bind((config.host.as_str(), config.port))
        .await
        .context("bind Atlas HTTP listener")?;
    let address = listener.local_addr()?;
    let router = app(config).await?;
    tracing::info!("Word Atlas listening on http://{address}");
    let server = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown());
    server.await.context("serve Atlas HTTP")
}

async fn shutdown() {
    let mut terminate = signal::unix::signal(signal::unix::SignalKind::terminate())
        .expect("install SIGTERM handler");
    tokio::select! {
        _ = signal::ctrl_c() => {},
        _ = terminate.recv() => {},
    }
}

async fn healthcheck() -> Result<()> {
    use std::time::Duration;
    let port = std::env::var("PORT")
        .unwrap_or_else(|_| "5188".to_owned())
        .parse::<u16>()?;
    let base = std::env::var("ATLAS_BASE").unwrap_or_default();
    let mount = base.trim_matches('/');
    let path = if mount.is_empty() {
        "/".into()
    } else {
        format!("/{mount}/")
    };
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()?
        .get(format!("http://127.0.0.1:{port}{path}"))
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}
