use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::fmt;

pub const DEFAULT_PROVIDER: &str = "deepseek";

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
pub struct ProviderPreset {
    pub key: &'static str,
    pub label: &'static str,
    pub base_url: &'static str,
    pub default_model: &'static str,
    pub models: &'static [&'static str],
    pub needs_key: bool,
    pub note: &'static str,
}

const fn preset(
    key: &'static str, label: &'static str, base_url: &'static str,
    models: &'static [&'static str], needs_key: bool, note: &'static str,
) -> ProviderPreset {
    let default_model = match models { [first, ..] => *first, [] => "" };
    ProviderPreset { key, label, base_url, default_model, models, needs_key, note }
}

pub fn provider_presets() -> &'static [ProviderPreset] {
    const PRESETS: &[ProviderPreset] = &[
        preset("deepseek", "DeepSeek（默认）", "https://api.deepseek.com/v1",
            &["deepseek-chat", "deepseek-reasoner"], true, "中文术语表现好、价格低，适合批量生成词典"),
        preset("openai", "OpenAI", "https://api.openai.com/v1",
            &["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini"], true, ""),
        preset("claude", "Claude（OpenAI 兼容层）", "https://api.anthropic.com/v1",
            &["claude-3-5-sonnet-latest", "claude-3-5-haiku-latest"], true, ""),
        preset("gemini", "Gemini", "https://generativelanguage.googleapis.com/v1beta/openai",
            &["gemini-2.0-flash", "gemini-1.5-pro"], true, ""),
        preset("qwen", "通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1",
            &["qwen-plus", "qwen-max", "qwen-turbo"], true, ""),
        preset("zhipu", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4",
            &["glm-4-flash", "glm-4-plus"], true, ""),
        preset("kimi", "Kimi", "https://api.moonshot.cn/v1",
            &["moonshot-v1-8k", "moonshot-v1-32k"], true, ""),
        preset("siliconflow", "硅基流动", "https://api.siliconflow.cn/v1",
            &["Qwen/Qwen2.5-7B-Instruct", "deepseek-ai/DeepSeek-V3"], true, ""),
        preset("ollama", "Ollama（本地，零成本零外发）", "http://127.0.0.1:11434/v1",
            &["qwen2.5:7b", "qwen2.5:14b", "llama3.1:8b"], false, "完全离线；速度取决于本机显卡"),
        preset("custom", "自定义（OpenAI 兼容）", "",
            &[], true, "自建 vLLM / LM Studio / 公司内网"),
    ];
    PRESETS
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub struct AiConfig {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    #[serde(skip)]
    pub api_key: String,
    pub temperature: f64,
    pub batch_size: i32,
    pub concurrency: i32,
    pub budget_usd: f64,
    pub use_cache: bool,
    pub remember_key: bool,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            provider: DEFAULT_PROVIDER.into(),
            base_url: String::new(),
            model: String::new(),
            api_key: String::new(),
            temperature: 0.1,
            batch_size: 25,
            concurrency: 3,
            budget_usd: 0.50,
            use_cache: true,
            remember_key: false,
        }
    }
}

impl fmt::Debug for AiConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AiConfig").field("provider", &self.provider).field("model", &self.model)
            .field("temperature", &self.temperature).field("batch_size", &self.batch_size)
            .field("concurrency", &self.concurrency).field("budget_usd", &self.budget_usd)
            .field("use_cache", &self.use_cache).field("remember_key", &self.remember_key)
            .finish_non_exhaustive()
    }
}

impl AiConfig {
    fn preset(&self) -> Option<&'static ProviderPreset> {
        provider_presets().iter().find(|preset| preset.key == self.provider)
    }

    pub fn resolved(&self) -> Self {
        self.clone().into_resolved()
    }

    pub(crate) fn into_resolved(mut self) -> Self {
        self.base_url = self.url().to_owned();
        if let Some(preset) = self.preset() {
            if self.model.is_empty() {
                self.model = preset.default_model.into();
            }
        }
        self
    }

    fn url(&self) -> &str {
        let url = self.base_url.trim();
        if url.is_empty() { self.preset().map_or("", |p| p.base_url) } else { url }
    }

    /// 与请求使用同一 URL 解析器。协议和主机名忽略大小写，路径仍区分大小写。
    pub fn same_endpoint(&self, other: &Self) -> bool {
        if self.provider != other.provider { return false; }
        let (Ok(left), Ok(right)) = (reqwest::Url::parse(self.url()), reqwest::Url::parse(other.url())) else {
            return false;
        };
        matches!(left.scheme(), "http" | "https")
            && left.as_str().trim_end_matches('/') == right.as_str().trim_end_matches('/')
    }

    pub(crate) fn model_name(&self) -> &str {
        if self.model.is_empty() { self.preset().map_or("", |p| p.default_model) } else { &self.model }
    }

    pub fn validate(&self) -> Vec<&'static str> {
        let url = self.url();
        let preset = self.preset();
        let mut problems = Vec::new();
        if url.is_empty() {
            problems.push("未填写 Base URL");
        } else if !url.split_once("://").is_some_and(|(scheme, _)|
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")) {
            problems.push("Base URL 必须以 http:// 或 https:// 开头");
        }
        if self.model_name().is_empty() {
            problems.push("未选择模型");
        }
        if self.api_key.trim().is_empty() && preset.is_none_or(|preset| preset.needs_key) {
            problems.push("未填写 API Key");
        }
        if !(1..=200).contains(&self.batch_size) {
            problems.push("批量大小需在 1–200 之间");
        }
        if !(1..=8).contains(&self.concurrency) {
            problems.push("并发需在 1–8 之间");
        }
        problems
    }

    pub fn endpoint(&self) -> String {
        format!("{}/chat/completions", self.url().trim_end_matches('/'))
    }

    pub fn from_workbench_settings(settings: &Map<String, Value>, api_key: String) -> Self {
        let text = |key: &str| settings.get(key).and_then(Value::as_str).unwrap_or("");
        let provider = text("ai_provider");
        let mut config = Self {
            api_key,
            base_url: text("ai_base_url").into(),
            model: text("ai_model").into(),
            ..Self::default()
        };
        if !provider.is_empty() {
            config.provider = provider.into();
        }
        let number = |key: &str| settings.get(key).and_then(Value::as_f64)
            .or_else(|| text(key).trim().parse().ok()).filter(|v| v.is_finite());
        let integer = |key: &str| settings.get(key).and_then(Value::as_i64)
            .or_else(|| text(key).trim().parse().ok()).and_then(|v| i32::try_from(v).ok());
        if let Some(value) = number("ai_budget").filter(|v| *v >= 0.0) {
            config.budget_usd = value;
        }
        if let Some(value) = integer("ai_batch").filter(|v| *v != 0) {
            config.batch_size = value;
        }
        if let Some(value) = number("ai_temperature") {
            config.temperature = value;
        }
        if let Some(value) = integer("ai_concurrency") {
            config.concurrency = value;
        }
        if let Some(value) = settings.get("ai_use_cache").and_then(Value::as_bool)
            .or_else(|| text("ai_use_cache").trim().parse().ok()) {
            config.use_cache = value;
        }
        config
    }

    /// 独立导出时保留旧配置的精简格式，缺省字段由读取端恢复。
    pub fn workbench_settings(&self) -> Map<String, Value> {
        let mut values = self.workbench_settings_for_merge();
        let defaults = Self::default();
        if self.temperature == defaults.temperature { values.remove("ai_temperature"); }
        if self.concurrency == defaults.concurrency { values.remove("ai_concurrency"); }
        if self.use_cache == defaults.use_cache { values.remove("ai_use_cache"); }
        values
    }

    /// 合并到已有设置时必须显式写入默认值，否则用户无法重置旧的自定义值。
    pub fn workbench_settings_for_merge(&self) -> Map<String, Value> {
        Map::from_iter([
            ("ai_provider".into(), json!(self.provider)),
            ("ai_base_url".into(), json!(self.base_url)),
            ("ai_model".into(), json!(self.model)),
            ("ai_budget".into(), json!(self.budget_usd)),
            ("ai_batch".into(), json!(self.batch_size)),
            ("ai_temperature".into(), json!(self.temperature)),
            ("ai_concurrency".into(), json!(self.concurrency)),
            ("ai_use_cache".into(), json!(self.use_cache)),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_matches_only_the_same_provider_and_service() {
        let config = AiConfig { provider: "openai".into(), ..AiConfig::default() };
        let same = AiConfig { base_url: "  HTTPS://API.OpenAI.com/v1///  ".into(), ..config.clone() };
        assert!(config.same_endpoint(&same));
        assert_eq!(same.validate(), ["未填写 API Key"]);
        assert!(!config.same_endpoint(&AiConfig { provider: "custom".into(), ..same }));
        for url in ["http://api.openai.com/v1", "https://api.openai.com/V1", "https://api.openai.com:8443/v1",
                    "https://api.openai.com@elsewhere.example/v1", "https://api.openai.com.example/v1", "invalid"] {
            assert!(!config.same_endpoint(&AiConfig { base_url: url.into(), ..config.clone() }), "{url}");
        }
    }

    #[test]
    fn workbench_options_and_zero_budget_survive_save_and_reset() {
        let config = AiConfig {
            temperature: 0.65, concurrency: 6, use_cache: false, budget_usd: 0.0, ..AiConfig::default()
        };
        let mut saved = config.workbench_settings();
        assert_eq!(saved["ai_temperature"], 0.65);
        assert_eq!(saved["ai_concurrency"], 6);
        assert_eq!(saved["ai_use_cache"], false);
        assert_eq!(AiConfig::from_workbench_settings(&saved, String::new()), config);
        saved.extend(AiConfig::default().workbench_settings_for_merge());
        assert_eq!(AiConfig::from_workbench_settings(&saved, String::new()), AiConfig::default());
        for value in [json!("0.0"), json!(0)] {
            saved.insert("ai_budget".into(), value);
            assert_eq!(AiConfig::from_workbench_settings(&saved, String::new()).budget_usd, 0.0);
        }
        for invalid in [json!(-0.01), json!("NaN"), json!("inf")] {
            saved.insert("ai_budget".into(), invalid);
            assert_eq!(AiConfig::from_workbench_settings(&saved, String::new()).budget_usd, 0.50);
        }
    }
}

pub fn mask_key(key: &str) -> String {
    let count = key.chars().count();
    if count <= 8 {
        return "•".repeat(count);
    }
    let visible = key.chars().skip(count - 4).collect::<String>();
    format!("{}{}", "•".repeat(count - 4), visible)
}
