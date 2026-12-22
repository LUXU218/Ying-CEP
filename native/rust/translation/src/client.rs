use std::collections::BTreeMap;
use std::error::Error;
use std::sync::Arc;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::AiConfig;

#[derive(Clone, Debug, thiserror::Error, PartialEq, Eq)]
#[error("{message}")]
pub struct AiError {
    message: String,
    pub retryable: bool,
    pub status: u16,
}

impl AiError {
    pub fn from_status(status: u16) -> Self {
        let message = match status {
            400 => "翻译服务拒绝了请求，请检查接口设置和模型。",
            401 => "翻译服务的 API Key 校验失败，请检查密钥。",
            402 => "翻译服务余额不足。补足余额后可重试待处理词条。",
            403 => "翻译服务拒绝访问，请检查 API Key 和模型权限。",
            404 => "找不到翻译接口或模型，请检查接口地址和模型名称。",
            408 => "翻译服务请求超时，请稍后重试。",
            429 => "翻译服务请求过于频繁或已达到配额，请稍后重试。",
            _ => "翻译服务暂时无法完成请求。",
        };
        Self {
            message: format!("{message}（HTTP {status}）"),
            retryable: matches!(status, 408 | 429 | 500 | 502 | 503 | 504),
            status,
        }
    }

    fn protocol(message: &'static str) -> Self {
        Self { message: message.into(), retryable: false, status: 0 }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransportError {
    Connection,
    Interrupted,
    Timeout,
    Certificate,
    InvalidRequest,
}

impl From<TransportError> for AiError {
    fn from(error: TransportError) -> Self {
        let (message, retryable) = match error {
            TransportError::Connection => ("无法连接翻译服务，请检查网络或接口地址。", true),
            TransportError::Interrupted => ("翻译服务连接中断，请稍后重试。", true),
            TransportError::Timeout => ("翻译服务请求超时，请稍后重试。", true),
            TransportError::Certificate => ("无法验证翻译服务的证书。", false),
            TransportError::InvalidRequest => ("翻译接口地址或请求配置不正确。", false),
        };
        Self { message: message.into(), retryable, status: 0 }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Message {
    pub role: String,
    pub content: String,
}

impl Message {
    pub fn new(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self { role: role.into(), content: content.into() }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct Usage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct ChatResult {
    pub text: String,
    pub usage: Usage,
    pub model: String,
    pub elapsed: f64,
    pub finish_reason: String,
}

#[derive(Clone)]
pub struct HttpRequest {
    pub url: String,
    pub headers: BTreeMap<&'static str, String>,
    pub body: Value,
    pub timeout: Duration,
}

pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

pub trait Transport: Send + Sync {
    fn post(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError>;
}

pub struct ReqwestTransport(Client);

impl ReqwestTransport {
    pub fn new() -> Result<Self, AiError> {
        Client::builder().build().map(Self).map_err(|_| TransportError::InvalidRequest.into())
    }
}

impl Transport for ReqwestTransport {
    fn post(&self, request: &HttpRequest) -> Result<HttpResponse, TransportError> {
        let mut outgoing = self.0.post(&request.url).timeout(request.timeout);
        for (key, value) in &request.headers {
            outgoing = outgoing.header(*key, value);
        }
        let incoming = outgoing.json(&request.body).send().map_err(transport_error)?;
        let status = incoming.status().as_u16();
        let body = if (200..300).contains(&status) {
            incoming.bytes().map_err(transport_error)?.to_vec()
        } else {
            Vec::new()
        };
        Ok(HttpResponse { status, body })
    }
}

fn transport_error(error: reqwest::Error) -> TransportError {
    if error.is_timeout() {
        return TransportError::Timeout;
    }
    if error.is_builder() || error.is_redirect() {
        return TransportError::InvalidRequest;
    }
    let mut cause = error.source();
    while let Some(inner) = cause {
        // The TLS backend reports certificate details in the error chain. Match
        // them here and keep the raw error out of the workbench.
        let detail = inner.to_string().to_ascii_lowercase();
        if detail.contains("certificate")
            || detail.contains("cert_e_")
            || detail.contains("0x800b010")
            || detail.contains("0x80090325") {
            return TransportError::Certificate;
        }
        cause = inner.source();
    }
    if error.is_body() || error.is_decode() {
        TransportError::Interrupted
    } else {
        TransportError::Connection
    }
}

pub struct ChatClient {
    config: AiConfig,
    transport: Arc<dyn Transport>,
    pub timeout: Duration,
}

impl ChatClient {
    pub fn new(config: AiConfig) -> Result<Self, AiError> {
        Ok(Self::with_transport(config, Arc::new(ReqwestTransport::new()?)))
    }

    pub fn with_transport(config: AiConfig, transport: Arc<dyn Transport>) -> Self {
        Self { config: config.into_resolved(), transport, timeout: Duration::from_secs(60) }
    }

    pub fn chat(&self, messages: &[Message], max_tokens: u32) -> Result<ChatResult, AiError> {
        let elapsed = Instant::now();
        let mut headers = BTreeMap::from([
            ("Content-Type", "application/json".into()),
            ("Accept", "application/json".into()),
            ("User-Agent", "AeLocalizer/0.1".into()),
        ]);
        let api_key = self.config.api_key.trim();
        if !api_key.is_empty() {
            headers.insert("Authorization", format!("Bearer {api_key}"));
        }
        let response = self.transport.post(&HttpRequest {
            url: self.config.endpoint(), headers, timeout: self.timeout,
            body: json!({
                "model": self.config.model, "messages": messages, "temperature": self.config.temperature,
                "max_tokens": max_tokens, "stream": false,
            }),
        })?;
        if !(200..300).contains(&response.status) {
            return Err(AiError::from_status(response.status));
        }
        let elapsed = elapsed.elapsed().as_secs_f64();
        let mut obj: Value = serde_json::from_slice(&response.body)
            .map_err(|_| AiError::protocol("翻译服务返回的数据格式不正确。"))?;
        let metrics = &obj["usage"];
        let prompt_tokens = parse_tokens(&metrics["prompt_tokens"]);
        let completion_tokens = parse_tokens(&metrics["completion_tokens"]);
        let total_tokens = match parse_tokens(&metrics["total_tokens"]) {
            0 => prompt_tokens.saturating_add(completion_tokens),
            n => n,
        };
        let first = obj.get_mut("choices").and_then(|rows| rows.get_mut(0))
            .filter(|row| row.is_object())
            .ok_or_else(|| AiError::protocol("翻译服务返回的数据缺少译文。"))?;
        let content = if first["message"].is_object() {
            first["message"].get_mut("content")
        } else {
            first.get_mut("text")
        };
        let text = match content.map(Value::take) {
            Some(Value::String(text)) => text,
            None | Some(Value::Null) => String::new(),
            _ => return Err(AiError::protocol("翻译服务返回的译文格式不正确。")),
        };
        Ok(ChatResult {
            text, elapsed,
            usage: Usage { prompt_tokens, completion_tokens, total_tokens },
            finish_reason: first["finish_reason"].as_str().unwrap_or_default().into(),
            model: obj["model"].as_str().unwrap_or_default().into(),
        })
    }
}

fn parse_tokens(value: &Value) -> u64 {
    match value {
        Value::Number(number) => number.as_u64().or_else(|| number.as_f64().map(|n| n as u64))
            .unwrap_or(0),
        Value::String(text) => text.trim().parse().unwrap_or(0),
        Value::Bool(value) => u64::from(*value),
        _ => 0,
    }
}

pub fn strip_code_fence(text: &str) -> String {
    let trimmed = text.trim();
    if !trimmed.starts_with("```") {
        return trimmed.into();
    }
    let mut lines: Vec<_> = trimmed.lines().skip(1).collect();
    if lines.last().is_some_and(|line| line.trim_start().starts_with("```")) {
        lines.pop();
    }
    lines.join("\n").trim().into()
}
