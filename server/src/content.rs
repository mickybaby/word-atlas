use std::{collections::HashMap, fs::File, path::Path, sync::LazyLock};

use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::{Value, json};
use unicode_normalization::UnicodeNormalization;

pub(crate) const MEDIA: [&str; 5] = ["img", "uk", "us", "ex", "ex2"];
pub(crate) const STAGES: [&str; 7] = ["text", "examples", "img", "uk", "us", "ex", "ex2"];
pub(crate) const MAX_ASSET: usize = 8_000_000;
pub(crate) fn bit(kind: &str) -> u64 {
    MEDIA.iter().position(|&k| k == kind).map_or(0, |i| 1 << i)
}
pub(crate) fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
pub(crate) fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
pub(crate) fn trimmed(value: &Value, max: usize) -> String {
    let mut len = 0;
    text(value)
        .trim()
        .chars()
        .take_while(|c| {
            len += c.len_utf16();
            len <= max
        })
        .collect()
}
pub(crate) fn word_key(word: &str) -> String {
    word.nfkc()
        .collect::<String>()
        .replace('’', "'")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
pub(crate) fn valid_word(word: &str) -> bool {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z][A-Za-z0-9 .'’\-]{0,79}$").unwrap());
    RE.is_match(word)
}
pub(crate) fn normalize(
    entry: &Value,
    id: &str,
    word: &str,
    levels: &[String],
    topics: &[String],
) -> Value {
    let strings = |field: &str, limit| {
        array(&entry[field])
            .iter()
            .take(limit)
            .map(|v| trimmed(v, 300))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
    };
    let objects = |field: &str, limit| {
        array(&entry[field])
            .iter()
            .take(limit)
            .filter(|v| v.is_object() || v.is_array())
    };
    let senses: Vec<_> = objects("senses", 3).map(|s| json!({
        "pos": trimmed(&s["pos"], 30), "zh": trimmed(&s["zh"], 300), "en": trimmed(&s["en"], 300)
    })).filter(|s| !text(&s["zh"]).is_empty()).collect();
    let ex: Vec<_> = objects("ex", 2)
        .map(|e| {
            json!({
                "en": trimmed(&e["en"], 500), "zh": trimmed(&e["zh"], 500)
            })
        })
        .collect();
    let allowed = |field: &str, list: &[String], fallback: &'static str| {
        let v = text(&entry[field]);
        if list.iter().any(|s| s == v) {
            v.to_owned()
        } else {
            fallback.to_owned()
        }
    };
    json!({"id":id,"w":word,"uk":trimmed(&entry["uk"],100),"us":trimmed(&entry["us"],100),
        "senses":senses,"ex":ex,"col":strings("col",4),"fam":strings("fam",4),"syn":strings("syn",3),
        "ant":strings("ant",3),"tip":trimmed(&entry["tip"],100),"cefr":allowed("cefr",levels,"B1"),
        "topic":allowed("topic",topics,"thinking"),
        "note":trimmed(entry.get("note").filter(|v| !v.is_null()).unwrap_or(&entry["flag"]),300),"m":0})
}
pub(crate) fn example<'a>(entry: &'a Value, kind: &str) -> &'a str {
    match kind {
        "ex" => text(&entry["ex"][0]["en"]),
        "ex2" => text(&entry["ex"][1]["en"]),
        _ => text(&entry["w"]),
    }
}
pub(crate) fn same_content(a: &Value, b: &Value, kind: &str) -> bool {
    match kind {
        "img" => {
            a["w"] == b["w"]
                && a["senses"][0]["zh"] == b["senses"][0]["zh"]
                && a["senses"][0]["en"] == b["senses"][0]["en"]
        }
        "uk" | "us" => a["w"] == b["w"] && a[kind] == b[kind],
        _ => example(a, kind) == example(b, kind),
    }
}
pub(crate) fn publishable(entry: &Value) -> bool {
    !array(&entry["senses"]).is_empty()
        && array(&entry["ex"])
            .iter()
            .all(|v| text(&v["en"]).is_empty() == text(&v["zh"]).is_empty())
        && (example(entry, "ex2").is_empty() || !example(entry, "ex").is_empty())
}
pub(crate) fn mime(kind: &str, bytes: &[u8]) -> Option<&'static str> {
    if kind == "img" {
        if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            Some("image/png")
        } else if bytes.starts_with(&[255, 216, 255]) {
            Some("image/jpeg")
        } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
            Some("image/webp")
        } else {
            None
        }
    } else if bytes.starts_with(b"ID3")
        || (bytes.first() == Some(&255) && bytes.get(1).is_some_and(|b| b & 224 == 224))
    {
        Some("audio/mpeg")
    } else {
        None
    }
}

pub(crate) struct Bundled {
    pub index: Value,
    pub levels: Vec<String>,
    pub topics: Vec<String>,
    pub order: HashMap<String, usize>,
    by_word: HashMap<String, String>,
    entries: HashMap<String, Value>,
    pub ordered_entries: Vec<String>,
}
impl Bundled {
    pub fn load(dir: &Path) -> Result<Self> {
        let dir = dir.join("atlas");
        let index: Value = serde_json::from_reader(File::open(dir.join("index.json"))?)?;
        let levels = array(&index["cefr"])
            .iter()
            .map(|v| text(v).to_owned())
            .collect();
        let topics = array(&index["topics"])
            .iter()
            .map(|v| text(&v[0]).to_owned())
            .collect();
        let words = array(&index["words"]);
        let chunk = index["chunk"]
            .as_u64()
            .context("missing atlas chunk size")? as usize;
        ensure!(chunk > 0, "invalid atlas chunk size");
        let mut order = HashMap::new();
        let mut by_word = HashMap::new();
        for (i, v) in words.iter().enumerate() {
            let id = text(&v[0]);
            order.insert(id.to_owned(), i);
            by_word
                .entry(word_key(text(&v[1])))
                .or_insert_with(|| id.to_owned());
        }
        let mut entries = HashMap::new();
        let mut ordered_entries = Vec::new();
        for n in 0..words.len().div_ceil(chunk) {
            let entries_file = dir.join("entries").join(format!("{n}.json"));
            let rows: Vec<Value> = serde_json::from_reader(
                File::open(&entries_file)
                    .with_context(|| format!("open {}", entries_file.display()))?,
            )?;
            for row in rows {
                let id = text(&row["id"]).to_owned();
                ordered_entries.push(id.clone());
                entries.insert(id, row);
            }
        }
        Ok(Self {
            index,
            levels,
            topics,
            order,
            by_word,
            entries,
            ordered_entries,
        })
    }
    pub fn get(&self, id: &str) -> Option<&Value> {
        self.entries.get(id)
    }
    pub fn matching(&self, key: &str) -> Option<&str> {
        self.by_word.get(key).map(String::as_str)
    }
}
