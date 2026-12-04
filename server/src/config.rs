use std::{env, path::PathBuf};

use anyhow::{Context, Result, ensure};
use url::Url;

#[derive(Clone)]
pub struct Config {
    pub(crate) root: PathBuf,
    pub(crate) mount: String,
    pub(crate) prefix: String,
    pub(crate) production: bool,
    pub(crate) database_url: String,
    pub(crate) personal_only: bool,
    pub(crate) catalog_id: String,
    pub(crate) origin: Option<Url>,
    pub(crate) secure_cookie: bool,
    pub(crate) trust_local_proxy: bool,
    pub host: String,
    pub port: u16,
}

pub(crate) fn configured(key: &str) -> Option<String> {
    env::var(key).ok().filter(|value| !value.is_empty())
}

impl Config {
    pub fn from_env(root: PathBuf) -> Result<Self> {
        let production = configured("ATLAS_SERVER_MODE").as_deref() != Some("development");
        let base = configured("ATLAS_BASE").unwrap_or_default();
        let base = base.trim_matches('/');
        let mount = if base.is_empty() {
            "/".to_owned()
        } else {
            format!("/{base}/")
        };
        let database_url = configured("ATLAS_DATABASE_URL")
            .filter(|value| !value.trim().is_empty())
            .context(
                "ATLAS_DATABASE_URL is required. Configure PostgreSQL to start the backend.",
            )?;
        let personal_only =
            !production && configured("ATLAS_PERSONAL_ONLY").as_deref() == Some("true");
        if configured("ATLAS_REQUIRE_STORAGE").as_deref() == Some("true") {
            ensure!(
                [
                    "ATLAS_S3_ENDPOINT",
                    "ATLAS_S3_ACCESS_KEY",
                    "ATLAS_S3_SECRET_KEY"
                ]
                .iter()
                .all(|key| configured(key).is_some_and(|s| !s.trim().is_empty())),
                "The online image requires the RustFS endpoint and credentials."
            );
        }
        let static_root = root.join(if production { "dist" } else { "public" });
        if production {
            ensure!(
                static_root.join("index.html").is_file(),
                "Run npm run build first."
            );
        }
        let catalog: serde_json::Value = serde_json::from_reader(
            std::fs::File::open(static_root.join("atlas/index.json"))
                .context("open atlas index")?,
        )
        .context("read atlas index")?;
        let catalog_id = catalog["id"]
            .as_str()
            .context("atlas index is missing its ID")?
            .to_owned();
        let origin = configured("ATLAS_ORIGIN");
        let secure_cookie =
            production || origin.as_deref().is_some_and(|s| s.starts_with("https:"));
        Ok(Self {
            prefix: format!("{mount}api/library"),
            mount,
            root,
            production,
            database_url,
            personal_only,
            catalog_id,
            origin: origin
                .map(|s| Url::parse(&s))
                .transpose()
                .context("invalid ATLAS_ORIGIN")?,
            secure_cookie,
            trust_local_proxy: configured("ATLAS_TRUST_LOCAL_PROXY").as_deref() == Some("true"),
            host: configured("ATLAS_HOST").unwrap_or_else(|| "127.0.0.1".into()),
            port: configured("PORT")
                .as_deref()
                .unwrap_or("5188")
                .parse()
                .context("invalid PORT")?,
        })
    }

    pub(crate) fn managed(&self) -> bool {
        !self.personal_only
    }
}
