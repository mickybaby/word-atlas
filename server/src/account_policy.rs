use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;

#[derive(Deserialize)]
struct Rule {
    min: usize,
    max: usize,
}

#[derive(Deserialize)]
struct PasswordRule {
    min: usize,
    max: usize,
    #[serde(rename = "legacyMin")]
    legacy_min: usize,
    #[serde(rename = "productionBootstrapMin")]
    production_bootstrap_min: usize,
}

#[derive(Deserialize)]
struct UsernameRule {
    #[serde(flatten)]
    length: Rule,
    pattern: String,
}

#[derive(Deserialize)]
struct Policy {
    username: UsernameRule,
    password: PasswordRule,
}

static POLICY: LazyLock<Policy> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../account-policy.json")).expect("valid account policy")
});

static NAME_PATTERN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&POLICY.username.pattern).expect("valid username pattern"));

pub(crate) static USERNAME_MESSAGE: LazyLock<String> = LazyLock::new(|| {
    let Rule { min, max } = POLICY.username.length;
    format!("用户名须为 {min}–{max} 个字符，以英文字母或数字开头，可含 . _ @ + -。")
});

pub(crate) static PASSWORD_MESSAGE: LazyLock<String> = LazyLock::new(|| {
    let PasswordRule { min, max, .. } = POLICY.password;
    format!("新密码须为 {min}–{max} 个字符。")
});

pub(crate) fn normalize_username(value: &str) -> String {
    value
        .trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
        .to_lowercase()
}

pub(crate) fn valid_username(name: &str) -> bool {
    let Rule { min, max } = POLICY.username.length;
    (min..=max).contains(&name.len()) && NAME_PATTERN.is_match(name)
}

pub(crate) fn valid_password(value: &str, existing: bool) -> bool {
    let rule = &POLICY.password;
    let min = if existing { rule.legacy_min } else { rule.min };
    (min..=rule.max).contains(&value.encode_utf16().count())
}

pub(crate) fn production_bootstrap_min() -> usize {
    POLICY.password.production_bootstrap_min
}
