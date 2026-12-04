use std::{sync::Arc, time::Duration};

use serde_json::Value;

use crate::{
    content::{MAX_ASSET, STAGES, array, mime, normalize, text, trimmed},
    http::{ApiError, AppState},
};

use super::{
    change_entry,
    store::{Item, Session, Task},
};

pub(crate) async fn recover(state: &AppState) -> Result<(), ApiError> {
    let mut db = Session::begin(&state.db, true).await?;
    for mut item in db.running().await? {
        for task in item
            .value
            .tasks
            .values_mut()
            .filter(|t| t.state == "running")
        {
            task.state = "failed".into();
            task.error = Some("生成服务已重启，请检查结果后重试。".into());
        }
        db.save(&mut item).await?;
    }
    db.commit().await
}
async fn claim(state: &AppState) -> Result<Option<(Item, &'static str)>, ApiError> {
    let mut db = Session::begin(&state.db, true).await?;
    let result = if let Some(mut item) = db.next_job().await? {
        if let Some(kind) = STAGES
            .into_iter()
            .find(|kind| item.value.status(kind, "queued"))
        {
            item.value.tasks.insert(kind.into(), Task::new("running"));
            db.save(&mut item).await?;
            Some((item, kind))
        } else {
            None
        }
    } else {
        None
    };
    db.commit().await?;
    Ok(result)
}
enum Generated {
    Entry { entry: Value, scene: Option<String> },
    Asset(Vec<u8>, &'static str),
}
async fn generate(state: &AppState, item: &Item, kind: &str) -> Result<Generated, String> {
    let value = &item.value;
    let old = &value.entry;
    if state.providers.flags()[kind] != true {
        return Err("生成服务尚未配置。".into());
    }
    if matches!(kind, "text" | "examples") {
        let examples = kind == "examples";
        let sense = array(&old["senses"]).first();
        if examples && sense.is_none() {
            return Err("请先填写主要义项。".into());
        }
        let mut result = state
            .providers
            .entry(
                text(&old["w"]),
                &value.hint,
                value.level.as_deref(),
                value.topic.as_deref(),
                if examples { sense } else { None },
                &state.bundled.topics,
            )
            .await?;
        let scene = (!examples).then(|| trimmed(&result["scene"], 400));
        if examples {
            let mut entry = old.clone();
            entry["ex"] = result["ex"].clone();
            result = entry;
        } else {
            if let Some(level) = value.level.as_ref().filter(|s| !s.is_empty()) {
                result["cefr"] = Value::String(level.clone());
            }
            if let Some(topic) = value.topic.as_ref().filter(|s| !s.is_empty()) {
                result["topic"] = Value::String(topic.clone());
            }
        }
        let entry = normalize(
            &result,
            &item.id,
            text(&old["w"]),
            &state.bundled.levels,
            &state.bundled.topics,
        );
        let examples = array(&entry["ex"]);
        if array(&entry["senses"]).is_empty()
            || examples.len() != 2
            || examples
                .iter()
                .any(|e| text(&e["en"]).is_empty() || text(&e["zh"]).is_empty())
        {
            return Err("生成的词条缺少释义或双语例句，请重试。".into());
        }
        return Ok(Generated::Entry { entry, scene });
    }
    if value.status("text", "failed") || array(&old["senses"]).is_empty() {
        return Err("请先生成词条或填写释义。".into());
    }
    let bytes = state
        .providers
        .media(kind, old, value.scene.as_deref().unwrap_or_default())
        .await?;
    let mime = mime(kind, &bytes)
        .filter(|_| bytes.len() <= MAX_ASSET)
        .ok_or("生成素材的格式或大小有误。")?;
    Ok(Generated::Asset(bytes, mime))
}
async fn finish(state: &AppState, mut item: Item, kind: &str) -> Result<(), ApiError> {
    let result = generate(state, &item, kind).await;
    let mut db = Session::begin(&state.db, true).await?;
    if db
        .item(&item.owner, "draft", &item.id)
        .await?
        .is_none_or(|latest| latest.revision != item.revision)
    {
        return Ok(());
    }
    let task = match result {
        Ok(Generated::Entry { entry, scene }) => {
            change_entry(&mut db, &mut item, entry).await?;
            if scene.is_some() {
                item.value.scene = scene;
            }
            Task::new("ready")
        }
        Ok(Generated::Asset(bytes, mime)) => match db
            .put_asset(&state.storage, &item.id, kind, mime, &bytes)
            .await
        {
            Ok(()) => Task::new("ready"),
            Err(error) => Task {
                state: "failed".into(),
                error: Some(error.reason().into()),
            },
        },
        Err(error) => Task {
            state: "failed".into(),
            error: Some(error),
        },
    };
    item.value.tasks.insert(kind.into(), task);
    db.save(&mut item).await?;
    db.commit().await
}
pub(crate) async fn worker(state: Arc<AppState>) {
    loop {
        match claim(&state).await {
            Ok(Some((item, kind))) => {
                if let Err(error) = finish(&state, item, kind).await {
                    tracing::error!(
                        message = error.reason(),
                        "personal generation completion failed"
                    );
                }
            }
            Ok(None) => {
                let _ =
                    tokio::time::timeout(Duration::from_secs(1), state.personal_wake.notified())
                        .await;
            }
            Err(error) => {
                tracing::error!(message = error.reason(), "personal generation claim failed");
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
}
