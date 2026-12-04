use std::{sync::LazyLock, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use regex::Regex;
use reqwest::{Client, RequestBuilder};
use serde_json::{Value, json};

use crate::{
    config::configured,
    content::{example, text},
};

static PROMPTS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../scripts/atlas/prompts.json")).unwrap()
});

pub(crate) struct Providers {
    client: Client,
    text_url: Option<String>,
    text_key: Option<String>,
    text_model: String,
    image_url: Option<String>,
    image_key: Option<String>,
    image_model: String,
    voice_key: Option<String>,
    voice_model: String,
    voice_url: String,
    uk: String,
    us: String,
}
impl Providers {
    pub fn from_env() -> anyhow::Result<Self> {
        let legacy_url = configured("SUB2_BASE_URL");
        let legacy_key = configured("SUB2_API_KEY");
        let text_url = configured("ATLAS_TEXT_URL");
        let no_auth =
            text_url.is_some() && configured("ATLAS_TEXT_NO_AUTH").as_deref() == Some("true");
        let text_key = if no_auth {
            None
        } else {
            configured("ATLAS_TEXT_KEY").or_else(|| legacy_key.clone())
        };
        let image_key = configured("ATLAS_IMAGE_KEY").or(legacy_key);
        Ok(Self {
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .build()?,
            text_url: (no_auth || text_key.is_some())
                .then(|| text_url.or_else(|| legacy_url.clone()))
                .flatten(),
            text_key,
            text_model: configured("ATLAS_TEXT_MODEL").unwrap_or_else(|| "gpt-6".into()),
            image_url: image_key
                .as_ref()
                .and_then(|_| configured("ATLAS_IMAGE_URL").or(legacy_url)),
            image_key,
            image_model: configured("ATLAS_IMAGE_MODEL")
                .unwrap_or_else(|| "gpt-image-2.5-flare".into()),
            voice_key: configured("ELEVENLABS_API_KEY"),
            voice_model: configured("ATLAS_VOICE_MODEL")
                .unwrap_or_else(|| "eleven_v4_turbo".into()),
            voice_url: configured("ATLAS_VOICE_URL")
                .unwrap_or_else(|| "https://api.elevenlabs.io/v1".into()),
            uk: configured("ATLAS_UK_VOICE").unwrap_or_else(|| "Xb7hH8MSUJpSbSDYk0k2".into()),
            us: configured("ATLAS_US_VOICE").unwrap_or_else(|| "EXAVITQu4vr4xnSDxMaL".into()),
        })
    }
    pub fn flags(&self) -> Value {
        json!({"text":self.text_url.is_some(),"examples":self.text_url.is_some(),"img":self.image_url.is_some(),
            "uk":self.voice_key.is_some(),"us":self.voice_key.is_some(),"ex":self.voice_key.is_some(),"ex2":self.voice_key.is_some()})
    }
    fn post(&self, url: &str, path: &str, key: Option<&str>) -> RequestBuilder {
        let request = self
            .client
            .post(format!("{}{path}", url.trim_end_matches('/')));
        match key {
            Some(key) => request.bearer_auth(key),
            None => request,
        }
    }
    async fn send(
        &self,
        request: RequestBuilder,
        body: Value,
        max: usize,
        seconds: u64,
    ) -> Result<Vec<u8>, String> {
        let failure = || "生成服务连接失败或超时，可以稍后重试。".to_owned();
        let mut response = request
            .json(&body)
            .timeout(Duration::from_secs(seconds))
            .send()
            .await
            .map_err(|_| failure())?;
        if response.status().is_redirection() {
            return Err(failure());
        }
        if !response.status().is_success() {
            return Err(format!(
                "生成服务返回 HTTP {}。",
                response.status().as_u16()
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| failure())? {
            if bytes.len() + chunk.len() > max {
                return Err("生成结果超出大小限制。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }
    async fn completion(
        &self,
        system: String,
        user: Value,
        max: usize,
        timeout: u64,
    ) -> Result<Value, String> {
        let url = self.text_url.as_deref().ok_or("所选生成服务尚未配置。")?;
        let raw = self.send(self.post(url, "/chat/completions", self.text_key.as_deref()), json!({
            "model":self.text_model,"messages":[{"role":"system","content":system},{"role":"user","content":user.to_string()}]
        }),max,timeout).await?;
        let data = parse(&raw)?;
        let Some(content) = data["choices"][0]["message"]["content"].as_str() else {
            return Ok(Value::Null);
        };
        static FENCES: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"^```(?:json)?\s*|\s*```$").unwrap());
        parse(FENCES.replace_all(content.trim(), "").as_bytes())
    }
    pub async fn recommend(&self, word: &str, hint: &str, topics: Value) -> Result<Value, String> {
        let result = self.completion(
            r#"Classify the English word by its intended sense. Choose only one candidate ID. Return JSON {"topic":"ID"}, or {"topic":null} when no candidate fits."#.into(),
            json!({"word":word,"hint":hint,"topics":topics}),16_000,30).await?;
        Ok(result["topic"].clone())
    }
    pub async fn entry(
        &self,
        word: &str,
        hint: &str,
        level: Option<&str>,
        topic: Option<&str>,
        sense: Option<&Value>,
        topics: &[String],
    ) -> Result<Value, String> {
        let system = if sense.is_some() {
            r#"Write exactly two original example sentences using the supplied English word in its supplied sense. Sentence one: 7–13 words, natural everyday English. Sentence two: 12–22 words, IELTS-style English. Use the word or an inflected form in both. Translate each into natural Chinese. Return only JSON {"ex":[{"en":"…","zh":"…"},{"en":"…","zh":"…"}]}."#.to_owned()
        } else {
            text(&PROMPTS["entry"]).replace("[TOPICS]", &json!(topics).to_string())
                + " If the user provides an intended sense, make it the first sense and focus the examples and scene on it."
        };
        let mut user = json!({"word":word,"intendedSense":hint});
        if let Some(value) = sense {
            user["primarySense"] = value.clone();
        }
        if let Some(value) = level {
            user["cefr"] = json!(value);
        }
        if let Some(value) = topic {
            user["topic"] = json!(value);
        }
        let result = self.completion(system, user, 256_000, 90).await?;
        let entry = if sense.is_some() {
            result
        } else {
            result["entries"][0].clone()
        };
        if !entry.is_object() {
            Err("生成服务没有返回词条。".into())
        } else {
            Ok(entry)
        }
    }
    pub async fn media(&self, kind: &str, entry: &Value, scene: &str) -> Result<Vec<u8>, String> {
        if kind == "img" {
            let url = self.image_url.as_deref().ok_or("所选生成服务尚未配置。")?;
            let scene = if scene.is_empty() {
                let first = &entry["senses"][0];
                let meaning = first["en"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(text(&first["zh"]));
                format!(
                    "An unmistakable visual depiction of “{}” meaning “{meaning}”.",
                    text(&entry["w"])
                )
            } else {
                scene.into()
            };
            let raw = self.send(self.post(url,"/images/generations",self.image_key.as_deref()),
                json!({"model":self.image_model,"prompt":format!("{}\n\nScene: {scene}",text(&PROMPTS["image"])),
                "size":"1024x1024","quality":"low","n":1}),14_000_000,300).await?;
            let data = parse(&raw)?;
            let b64 = data["data"][0]["b64_json"]
                .as_str()
                .ok_or("生成服务没有返回图片数据。")?;
            return STANDARD
                .decode(b64.trim())
                .map_err(|_| "生成服务没有返回图片数据。".into());
        }
        let voice = if matches!(kind, "us" | "ex2") {
            &self.us
        } else {
            &self.uk
        };
        let voice =
            percent_encoding::utf8_percent_encode(voice, percent_encoding::NON_ALPHANUMERIC);
        let line = example(entry, kind);
        if line.is_empty() {
            return Err("请先填写这句英文例句。".into());
        }
        let line = if matches!(kind, "uk" | "us") {
            format!("{line}.")
        } else {
            line.to_owned()
        };
        self.send(
            self.post(
                &self.voice_url,
                &format!("/text-to-speech/{voice}?output_format=mp3_44100_64"),
                None,
            )
            .header(
                "xi-api-key",
                self.voice_key.as_deref().ok_or("所选生成服务尚未配置。")?,
            ),
            json!({"text":line,"model_id":self.voice_model,"language_code":"en"}),
            5_000_000,
            75,
        )
        .await
    }
}
fn parse(bytes: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(bytes).map_err(|_| "生成服务没有返回有效的 JSON。".into())
}
