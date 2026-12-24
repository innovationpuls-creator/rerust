use crate::llm::config::RuntimeConfig;
use crate::llm::truncate_chars;
use std::sync::OnceLock;
use std::time::Duration;

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct ContextualLlmParams {
    pub runtime_config: RuntimeConfig,
    pub context_type: String,
    pub context_params: serde_json::Value,
    pub temperature: Option<f32>,
    pub max_tokens_override: Option<u32>,
}

#[derive(Debug)]
pub struct ServerLlmParams {
    pub runtime_config: RuntimeConfig,
    pub prompt_slug: String,
    pub user_messages: Vec<serde_json::Value>,
    pub temperature: Option<f32>,
}

// ── Shared HTTP clients ──

static HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
static STREAM_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const NON_STREAM_TIMEOUT: Duration = Duration::from_secs(120);
const TEST_CONNECTION_TIMEOUT: Duration = Duration::from_secs(15);
const STREAM_READ_TIMEOUT: Duration = Duration::from_secs(300);

fn build_http_client(
    connect_timeout: Duration,
    request_timeout: Option<Duration>,
    read_timeout: Option<Duration>,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().connect_timeout(connect_timeout);
    if let Some(t) = request_timeout {
        builder = builder.timeout(t);
    }
    if let Some(t) = read_timeout {
        builder = builder.read_timeout(t);
    }
    builder
        .build()
        .map_err(|e| format!("LLM 客户端初始化失败：{}", e))
}

fn http_client() -> Result<&'static reqwest::Client, String> {
    HTTP_CLIENT
        .get_or_init(|| build_http_client(CONNECT_TIMEOUT, Some(NON_STREAM_TIMEOUT), None))
        .as_ref()
        .map_err(Clone::clone)
}

fn stream_http_client() -> Result<&'static reqwest::Client, String> {
    STREAM_HTTP_CLIENT
        .get_or_init(|| build_http_client(CONNECT_TIMEOUT, None, Some(STREAM_READ_TIMEOUT)))
        .as_ref()
        .map_err(Clone::clone)
}

fn format_reqwest_error(prefix: &str, err: reqwest::Error) -> String {
    // Strip URL so query-parameter API keys (e.g. Gemini ?key=...) never leak into errors.
    format!("{prefix}：{}", err.without_url())
}

/// Non-streaming server LLM call: builds prompt via build_prompt_slug(),
/// calls the LLM directly, returns the full response text.
pub async fn request_server_llm(params: ServerLlmParams) -> Result<String, String> {
    let mut full = String::new();
    {
        let mut collect = |chunk: &str| full.push_str(chunk);
        request_server_llm_inner(&params, &mut collect).await?;
    }
    Ok(full)
}

/// Streaming server LLM call: builds prompt via build_prompt_slug(),
/// calls the LLM directly, delivering chunks to on_chunk callback.
/// Returns the full response text.
pub async fn request_server_llm_stream(
    params: ServerLlmParams,
    on_chunk: impl FnMut(&str),
) -> Result<String, String> {
    request_server_llm_inner(&params, on_chunk).await
}

async fn request_server_llm_inner(
    params: &ServerLlmParams,
    mut on_chunk: impl FnMut(&str),
) -> Result<String, String> {
    let (system_prompt, user_messages) =
        crate::llm::prompts::build_prompt_slug(&params.prompt_slug, &params.user_messages);

    let mut messages = vec![serde_json::json!({"role": "system", "content": system_prompt})];
    messages.extend(user_messages);

    let cfg = &params.runtime_config;
    let model = &cfg.default_model;
    let mode = &cfg.text_mode;
    let temperature = resolve_temperature(model, params.temperature);

    if cfg.api_key.is_empty() || cfg.api_base_url.is_empty() {
        return Err("API 未配置，无法发起远程调用。".into());
    }

    match mode.as_str() {
        "gemini" => request_gemini(cfg, model, &messages, temperature, &mut on_chunk).await,
        "anthropic" => {
            request_anthropic_stream(cfg, model, &messages, temperature, &mut on_chunk).await
        }
        _ => request_openai_stream(cfg, model, &messages, temperature, &mut on_chunk, 8192).await,
    }
}

pub async fn request_contextual_llm_stream(
    params: ContextualLlmParams,
    on_chunk: impl FnMut(&str),
) -> Result<String, String> {
    let (system_prompt, user_prompt) =
        crate::llm::prompts::build_prompt(&params.context_type, &params.context_params);

    let messages = vec![
        serde_json::json!({"role": "system", "content": system_prompt}),
        serde_json::json!({"role": "user", "content": user_prompt}),
    ];

    let cfg = &params.runtime_config;
    let model = &cfg.default_model;
    let mode = &cfg.text_mode;
    let temperature = resolve_temperature(model, params.temperature);
    let max_tokens = params.max_tokens_override.unwrap_or(8192);

    if cfg.api_key.is_empty() || cfg.api_base_url.is_empty() {
        return Err("API 未配置，无法发起远程调用。".into());
    }

    match mode.as_str() {
        "gemini" => request_gemini(cfg, model, &messages, temperature, on_chunk).await,
        "anthropic" => request_anthropic_stream(cfg, model, &messages, temperature, on_chunk).await,
        _ => request_openai_stream(cfg, model, &messages, temperature, on_chunk, max_tokens).await,
    }
}

/// Test connectivity to a configured LLM endpoint.
/// Returns (ok, latency_ms, error_message).
pub async fn test_connection(
    endpoint: &str,
    key: &str,
    model: &str,
    mode: &str,
) -> Result<(bool, u64, String), String> {
    let start = std::time::Instant::now();
    let url = build_text_url(endpoint, model, mode);
    let headers = build_headers(key, mode)?;
    let client = http_client()?;

    let body = match mode {
        "gemini" => build_gemini_body(&[serde_json::json!({"role": "user", "content": "hi"})]),
        "anthropic" => serde_json::json!({
            "model": model,
            "max_tokens": 1,
            "messages": [{"role": "user", "content": "hi"}]
        }),
        _ => serde_json::json!({
            "model": model,
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 1
        }),
    };

    let full_url = if mode == "gemini" {
        let sep = if url.contains('?') { "&" } else { "?" };
        format!("{}{}key={}", url, sep, urlencoding(key))
    } else {
        url
    };

    let response = client
        .post(&full_url)
        .timeout(TEST_CONNECTION_TIMEOUT)
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_reqwest_error("网络错误", e))?;

    let latency = start.elapsed().as_millis() as u64;
    let status = response.status();

    if status.is_success() {
        return Ok((true, latency, String::new()));
    }

    let detail = response.text().await.unwrap_or_default();
    let upstream = extract_upstream_error(&detail);

    let msg = match status.as_u16() {
        400 => {
            if looks_like_model_error(&detail) {
                format!(
                    "模型名无效：{}",
                    upstream.unwrap_or_else(|| "上游拒绝该模型".into())
                )
            } else {
                format!("请求参数错误（400）{}", upstream_msg(upstream))
            }
        }
        401 => format!("API Key 无效或已过期{}", upstream_msg(upstream)),
        403 => format!("权限不足或配额耗尽{}", upstream_msg(upstream)),
        404 => format!("端点路径不存在（404）{}", upstream_msg(upstream)),
        429 => format!("请求过频或配额耗尽（429）{}", upstream_msg(upstream)),
        _ if status.as_u16() >= 500 => {
            format!(
                "上游服务异常（{}）{}",
                status.as_u16(),
                upstream_msg(upstream)
            )
        }
        _ => format!("HTTP {}{}", status.as_u16(), upstream_msg(upstream)),
    };

    Ok((false, latency, msg))
}

// ── URL Building ──

fn normalize_endpoint(endpoint: &str) -> String {
    endpoint.trim().trim_end_matches('/').to_string()
}

fn build_text_url(endpoint: &str, model: &str, mode: &str) -> String {
    let base = normalize_endpoint(endpoint);
    match mode {
        "gemini" => format!("{}/models/{}:generateContent", base, model),
        "anthropic" => {
            if base.ends_with("/messages") {
                base
            } else {
                format!("{}/messages", base)
            }
        }
        _ => {
            if base.ends_with("/chat/completions") {
                base
            } else {
                format!("{}/chat/completions", base)
            }
        }
    }
}

// ── Headers ──

fn build_headers(key: &str, mode: &str) -> Result<reqwest::header::HeaderMap, String> {
    use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CONTENT_TYPE};

    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));

    if mode != "gemini" && key.bytes().any(|b| !b.is_ascii_graphic()) {
        return Err("API Key 包含无效的 HTTP 请求头字符。".to_string());
    }

    match mode {
        "anthropic" => {
            let mut val = HeaderValue::from_str(key)
                .map_err(|_| "API Key 包含无效的 HTTP 请求头字符。".to_string())?;
            val.set_sensitive(true);
            headers.insert(HeaderName::from_static("x-api-key"), val);
            headers.insert(
                HeaderName::from_static("anthropic-version"),
                HeaderValue::from_static("2023-06-01"),
            );
        }
        "gemini" => {
            // key goes in query param, not header
        }
        _ => {
            let mut val = HeaderValue::from_str(&format!("Bearer {}", key))
                .map_err(|_| "API Key 包含无效的 HTTP 请求头字符。".to_string())?;
            val.set_sensitive(true);
            headers.insert(AUTHORIZATION, val);
        }
    }
    Ok(headers)
}

// ── Request body builders ──

fn build_openai_body(
    model: &str,
    messages: &[serde_json::Value],
    temperature: f32,
    stream: bool,
    max_tokens: u32,
) -> serde_json::Value {
    serde_json::json!({
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "stream": stream,
        "max_tokens": max_tokens,
    })
}

fn build_anthropic_body(
    model: &str,
    messages: &[serde_json::Value],
    temperature: f32,
    stream: bool,
) -> serde_json::Value {
    let system = messages
        .iter()
        .find(|m| m["role"] == "system")
        .and_then(|m| m["content"].as_str())
        .unwrap_or("");
    let user_messages: Vec<serde_json::Value> = messages
        .iter()
        .filter(|m| m["role"] != "system")
        .cloned()
        .collect();

    serde_json::json!({
        "model": model,
        "max_tokens": 8192,
        "temperature": temperature,
        "system": system,
        "messages": user_messages,
        "stream": stream,
    })
}

fn build_gemini_body(messages: &[serde_json::Value]) -> serde_json::Value {
    let contents: Vec<serde_json::Value> = messages
        .iter()
        .map(|m| {
            let text = m["content"].as_str().unwrap_or("");
            serde_json::json!({
                "role": "user",
                "parts": [{"text": text}]
            })
        })
        .collect();
    serde_json::json!({ "contents": contents })
}

// ── API callers ──

async fn request_openai_stream(
    cfg: &RuntimeConfig,
    model: &str,
    messages: &[serde_json::Value],
    temperature: f32,
    mut on_chunk: impl FnMut(&str),
    max_tokens: u32,
) -> Result<String, String> {
    let url = build_text_url(&cfg.api_base_url, model, "openai");
    let headers = build_headers(&cfg.api_key, "openai")?;
    let body = build_openai_body(model, messages, temperature, true, max_tokens);

    let client = stream_http_client()?;
    let response = client
        .post(&url)
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_reqwest_error("OpenAI 调用失败", e))?;

    let status = response.status();
    if !status.is_success() {
        let detail = response.text().await.unwrap_or_default();
        return Err(format!(
            "OpenAI 调用失败（{}）：{}",
            status.as_u16(),
            truncate_chars(&detail, 200)
        ));
    }

    parse_sse_stream(response, SseProvider::OpenAi, &mut on_chunk).await
}

async fn request_anthropic_stream(
    cfg: &RuntimeConfig,
    model: &str,
    messages: &[serde_json::Value],
    temperature: f32,
    mut on_chunk: impl FnMut(&str),
) -> Result<String, String> {
    let url = build_text_url(&cfg.api_base_url, model, "anthropic");
    let headers = build_headers(&cfg.api_key, "anthropic")?;
    let body = build_anthropic_body(model, messages, temperature, true);

    let client = stream_http_client()?;
    let response = client
        .post(&url)
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_reqwest_error("Anthropic 调用失败", e))?;

    let status = response.status();
    if !status.is_success() {
        let detail = response.text().await.unwrap_or_default();
        return Err(format!(
            "Anthropic 调用失败（{}）：{}",
            status.as_u16(),
            truncate_chars(&detail, 200)
        ));
    }

    parse_sse_stream(response, SseProvider::Anthropic, &mut on_chunk).await
}

async fn request_gemini(
    cfg: &RuntimeConfig,
    model: &str,
    messages: &[serde_json::Value],
    _temperature: f32,
    mut on_chunk: impl FnMut(&str),
) -> Result<String, String> {
    let url = build_text_url(&cfg.api_base_url, model, "gemini");
    let headers = build_headers(&cfg.api_key, "gemini")?;
    let body = build_gemini_body(messages);

    let sep = if url.contains('?') { "&" } else { "?" };
    let full_url = format!("{}{}key={}", url, sep, urlencoding(&cfg.api_key));

    let client = http_client()?;
    let response = client
        .post(&full_url)
        .headers(headers)
        .json(&body)
        .send()
        .await
        .map_err(|e| format_reqwest_error("Gemini 调用失败", e))?;

    let status = response.status();
    if !status.is_success() {
        let detail = response.text().await.unwrap_or_default();
        return Err(format!(
            "Gemini 调用失败（{}）：{}",
            status.as_u16(),
            truncate_chars(&detail, 200)
        ));
    }

    let payload: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format_reqwest_error("Gemini 响应解析失败", e))?;

    let text: String = payload["candidates"]
        .as_array()
        .and_then(|c| c.first())
        .and_then(|c| c["content"]["parts"].as_array())
        .map(|parts| parts.iter().filter_map(|p| p["text"].as_str()).collect())
        .unwrap_or_default();

    if text.is_empty() {
        return Err("Gemini 返回了空内容。".into());
    }

    // Gemini doesn't support streaming here — deliver full result at once.
    on_chunk(&text);
    Ok(text)
}

// ── SSE Parsing ──

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SseProvider {
    OpenAi,
    Anthropic,
}

struct SseParser {
    provider: SseProvider,
    buffer: Vec<u8>,
    full: String,
    saw_done: bool,
}

impl SseParser {
    fn new(provider: SseProvider) -> Self {
        Self {
            provider,
            buffer: Vec::new(),
            full: String::new(),
            saw_done: false,
        }
    }

    fn push_bytes(&mut self, chunk: &[u8], on_chunk: &mut impl FnMut(&str)) {
        self.buffer.extend_from_slice(chunk);
        let mut start = 0;
        while let Some(rel) = self.buffer[start..].iter().position(|&b| b == b'\n') {
            let end = start + rel;
            let line = String::from_utf8_lossy(&self.buffer[start..end]);
            process_sse_line(
                self.provider,
                &line,
                &mut self.full,
                &mut self.saw_done,
                on_chunk,
            );
            start = end + 1;
        }
        if start > 0 {
            self.buffer.drain(..start);
        }
    }

    fn finish(mut self, on_chunk: &mut impl FnMut(&str)) -> String {
        if !self.buffer.is_empty() {
            let line = String::from_utf8_lossy(&self.buffer);
            process_sse_line(
                self.provider,
                &line,
                &mut self.full,
                &mut self.saw_done,
                on_chunk,
            );
            self.buffer.clear();
        }
        self.full.trim().to_string()
    }
}

fn process_sse_line(
    provider: SseProvider,
    line: &str,
    full: &mut String,
    saw_done: &mut bool,
    on_chunk: &mut impl FnMut(&str),
) {
    let trimmed = line.trim();
    let Some(raw_data) = trimmed.strip_prefix("data:") else {
        return;
    };
    let data = raw_data.trim();
    if data.is_empty() {
        return;
    }
    if data == "[DONE]" {
        *saw_done = true;
        return;
    }

    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(data) else {
        log::debug!("Ignoring malformed SSE JSON chunk");
        return;
    };

    let delta_text = match provider {
        SseProvider::OpenAi => parsed["choices"]
            .as_array()
            .and_then(|c| c.first())
            .and_then(|c| c["delta"]["content"].as_str()),
        SseProvider::Anthropic => {
            if parsed["type"] == "message_stop" {
                *saw_done = true;
                None
            } else if parsed["type"] == "content_block_delta" {
                parsed["delta"]["text"].as_str()
            } else {
                None
            }
        }
    };

    if let Some(text) = delta_text {
        full.push_str(text);
        on_chunk(text);
    }
}

async fn parse_sse_stream(
    response: reqwest::Response,
    provider: SseProvider,
    on_chunk: &mut impl FnMut(&str),
) -> Result<String, String> {
    use futures::StreamExt;

    let mut stream = response.bytes_stream();
    let mut parser = SseParser::new(provider);

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => parser.push_bytes(&bytes, on_chunk),
            Err(err) => {
                if parser.saw_done {
                    log::warn!(
                        "SSE stream closed with error after completion marker: {}",
                        err.without_url()
                    );
                    break;
                }
                return Err(format_reqwest_error("SSE 流读取失败", err));
            }
        }
    }

    Ok(parser.finish(on_chunk))
}

// ── Utilities ──

fn resolve_temperature(model: &str, requested: Option<f32>) -> f32 {
    let name = model.to_lowercase();
    if name.starts_with("kimi-k2") {
        return 1.0;
    }
    requested.unwrap_or(0.8)
}

fn urlencoding(s: &str) -> String {
    // Simple URL encoding for API keys (only encode special chars)
    let mut result = String::with_capacity(s.len());
    for byte in s.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                result.push(byte as char);
            }
            b' ' => result.push_str("%20"),
            _ => {
                result.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    result
}

fn extract_upstream_error(detail: &str) -> Option<String> {
    let trimmed = detail.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(e) = parsed.get("error") {
            let msg = match e {
                serde_json::Value::String(s) => Some(s.as_str()),
                _ => e
                    .get("message")
                    .or_else(|| e.get("msg"))
                    .or_else(|| e.get("reason"))
                    .and_then(|v| v.as_str()),
            };
            if let Some(s) = msg.filter(|s| !s.trim().is_empty()) {
                return Some(truncate_chars(s.trim(), 200).to_string());
            }
        }
        if let Some(s) = parsed
            .get("message")
            .or_else(|| parsed.get("msg"))
            .or_else(|| parsed.get("detail"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            return Some(truncate_chars(s.trim(), 200).to_string());
        }
        return None;
    }
    Some(truncate_chars(trimmed, 200).to_string())
}

fn upstream_msg(msg: Option<String>) -> String {
    match msg {
        Some(s) if !s.is_empty() => format!("：{}", truncate_chars(&s, 200)),
        _ => String::new(),
    }
}

fn looks_like_model_error(detail: &str) -> bool {
    let s = detail.to_lowercase();
    s.contains("model not found")
        || s.contains("model_not_found")
        || s.contains("no such model")
        || s.contains("invalid model")
        || s.contains("unknown model")
        || s.contains("model does not exist")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_headers_accepts_valid_keys_and_marks_sensitive() {
        let openai = build_headers("sk-valid_123.abc", "openai").expect("valid openai key");
        let auth = openai.get(reqwest::header::AUTHORIZATION).unwrap();
        assert!(auth.is_sensitive());
        assert_eq!(auth.to_str().unwrap(), "Bearer sk-valid_123.abc");

        let anthropic =
            build_headers("sk-ant-api03-xyz", "anthropic").expect("valid anthropic key");
        let x_key = anthropic.get("x-api-key").unwrap();
        assert!(x_key.is_sensitive());
        assert_eq!(x_key.to_str().unwrap(), "sk-ant-api03-xyz");
        assert_eq!(
            anthropic.get("anthropic-version").unwrap().to_str().unwrap(),
            "2023-06-01"
        );

        let gemini = build_headers("AIzaSy-test", "gemini").expect("valid gemini headers");
        assert!(gemini.get(reqwest::header::AUTHORIZATION).is_none());
        assert!(gemini.get("x-api-key").is_none());
    }

    #[test]
    fn build_headers_rejects_invalid_keys_without_leaking_secret() {
        let bad_keys = [
            "sk-secret\r\nX-Injected: 1",
            "sk-secret\nnewline",
            "sk-secret\0null",
            "sk-secret with space",
            "sk-secret中文",
        ];
        for bad in bad_keys {
            for mode in ["openai", "anthropic"] {
                let err = build_headers(bad, mode).expect_err("invalid key must return Err");
                assert!(!err.contains("sk-secret"), "error leaked key for mode {mode}: {err}");
            }
        }
    }

    #[test]
    fn shared_http_clients_initialize_cleanly() {
        assert!(http_client().is_ok());
        assert!(stream_http_client().is_ok());
    }

    #[test]
    fn sse_parser_openai_handles_split_utf8_malformed_done_and_eof() {
        let mut parser = SseParser::new(SseProvider::OpenAi);
        let mut chunks = Vec::new();
        let mut on_chunk = |c: &str| chunks.push(c.to_string());

        let payload = concat!(
            ": keep-alive\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n",
            "\r\n",
            "data: {not-valid-json}\n",
            "data:{\"choices\":[{\"delta\":{\"content\":\"世界\"}}]}\n",
            "data: [DONE]\n"
        );
        // Split right through the middle of a multi-byte UTF-8 character.
        let bytes = payload.as_bytes();
        let split_at = payload.find("好").unwrap() + 1;
        parser.push_bytes(&bytes[..split_at], &mut on_chunk);
        parser.push_bytes(&bytes[split_at..], &mut on_chunk);

        let saw_done = parser.saw_done;
        let full = parser.finish(&mut on_chunk);
        assert!(saw_done);
        assert_eq!(full, "你好世界");
        assert_eq!(chunks, vec!["你好", "世界"]);

        // Unexpected EOF without trailing newline still flushes final data line.
        let mut eof_parser = SseParser::new(SseProvider::OpenAi);
        let mut eof_chunks = Vec::new();
        eof_parser.push_bytes(
            br#"data: {"choices":[{"delta":{"content":"tail"}}]}"#,
            &mut |c| eof_chunks.push(c.to_string()),
        );
        assert!(!eof_parser.saw_done);
        let eof_full = eof_parser.finish(&mut |c| eof_chunks.push(c.to_string()));
        assert_eq!(eof_full, "tail");
        assert_eq!(eof_chunks, vec!["tail"]);
    }

    #[test]
    fn sse_parser_anthropic_handles_deltas_events_malformed_and_eof() {
        let mut parser = SseParser::new(SseProvider::Anthropic);
        let mut chunks = Vec::new();
        let mut on_chunk = |c: &str| chunks.push(c.to_string());

        parser.push_bytes(
            b"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"\xe4\xb8\xad",
            &mut on_chunk,
        );
        parser.push_bytes(
            b"\"}}\n\ndata: broken\ndata: {\"type\":\"ping\"}\n\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"\xe6\x96\x87\"}}\ndata: {\"type\":\"message_stop\"}",
            &mut on_chunk,
        );

        let full = parser.finish(&mut on_chunk);
        assert_eq!(full, "中文");
        assert_eq!(chunks, vec!["中", "文"]);
    }

    #[test]
    fn extract_upstream_error_handles_json_nested_top_level_plain_text_and_utf8() {
        assert_eq!(extract_upstream_error(""), None);
        assert_eq!(extract_upstream_error("   "), None);
        assert_eq!(
            extract_upstream_error(r#"{"error":"invalid api key"}"#).as_deref(),
            Some("invalid api key")
        );
        assert_eq!(
            extract_upstream_error(r#"{"error":{"message":"model not found"}}"#).as_deref(),
            Some("model not found")
        );
        assert_eq!(
            extract_upstream_error(r#"{"error":{"msg":"额度不足"}}"#).as_deref(),
            Some("额度不足")
        );
        assert_eq!(
            extract_upstream_error(r#"{"error":{"reason":"overloaded"}}"#).as_deref(),
            Some("overloaded")
        );
        // Previously unreachable when JSON had no "error" field or empty "error" object
        assert_eq!(
            extract_upstream_error(r#"{"message":"top-level message"}"#).as_deref(),
            Some("top-level message")
        );
        assert_eq!(
            extract_upstream_error(r#"{"error":{},"message":"fallback message"}"#).as_deref(),
            Some("fallback message")
        );
        assert_eq!(
            extract_upstream_error(r#"{"detail":"forbidden"}"#).as_deref(),
            Some("forbidden")
        );
        assert_eq!(extract_upstream_error(r#"{"unrelated":true}"#), None);

        let long_cn = "错".repeat(260);
        let extracted = extract_upstream_error(&long_cn).expect("plain text error");
        assert_eq!(extracted.chars().count(), 200);
        assert_eq!(upstream_msg(Some(long_cn)).chars().count(), 201);
    }

    #[test]
    fn build_text_url_and_urlencoding_work_correctly() {
        assert_eq!(
            build_text_url("https://api.openai.com/v1/", "gpt-4o", "openai"),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            build_text_url(
                "https://api.openai.com/v1/chat/completions",
                "gpt-4o",
                "openai"
            ),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            build_text_url("https://api.anthropic.com/v1/", "claude", "anthropic"),
            "https://api.anthropic.com/v1/messages"
        );
        assert_eq!(
            build_text_url("https://generativelanguage.googleapis.com/v1beta/", "gemini-pro", "gemini"),
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:generateContent"
        );
        assert_eq!(urlencoding("abc-123_4.5~6+/= "), "abc-123_4.5~6%2B%2F%3D%20");
    }
}
