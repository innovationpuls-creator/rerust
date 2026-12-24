use futures::StreamExt;
use rand::RngCore;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::Duration;

const STARTUP_TIMEOUT: Duration = Duration::from_secs(10);
const JSON_REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

struct PiSidecarInner {
    child: Child,
    port: u16,
    token: String,
    node_bin: String,
    server_script: PathBuf,
}

struct SidecarState {
    inner: Option<PiSidecarInner>,
    last_error: Option<String>,
}

pub struct PiSidecar {
    state: Mutex<SidecarState>,
    data_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    json_client: reqwest::Client,
    stream_client: reqwest::Client,
}

impl PiSidecar {
    pub fn new(app_data_dir: PathBuf, resource_dir: Option<PathBuf>) -> Self {
        let json_client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(JSON_REQUEST_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let stream_client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            state: Mutex::new(SidecarState {
                inner: None,
                last_error: None,
            }),
            data_dir: app_data_dir.join("pi-engine"),
            resource_dir,
            json_client,
            stream_client,
        }
    }

    pub fn start(&self) -> Result<(), String> {
        let _ = self.ensure_started()?;
        Ok(())
    }

    pub fn ensure_started(&self) -> Result<(u16, String), String> {
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "Pi sidecar state lock poisoned".to_string())?;

        if let Some(ref mut inner) = guard.inner {
            match inner.child.try_wait() {
                Ok(None) => return Ok((inner.port, inner.token.clone())),
                Ok(Some(status)) => {
                    let msg = format!("Pi sidecar exited unexpectedly with status {}", status);
                    log::warn!("{}", msg);
                    guard.last_error = Some(msg);
                    guard.inner = None;
                }
                Err(e) => {
                    let msg = format!("Failed to inspect Pi sidecar process: {}", e);
                    log::warn!("{}", msg);
                    guard.last_error = Some(msg);
                    guard.inner = None;
                }
            }
        }

        match self.spawn_process() {
            Ok(inner) => {
                let info = (inner.port, inner.token.clone());
                log::info!(
                    "Pi sidecar started on 127.0.0.1:{} (node={}, script={:?})",
                    inner.port,
                    inner.node_bin,
                    inner.server_script
                );
                guard.last_error = None;
                guard.inner = Some(inner);
                Ok(info)
            }
            Err(err) => {
                log::warn!("Pi sidecar unavailable: {}", err);
                guard.last_error = Some(err.clone());
                Err(err)
            }
        }
    }

    fn spawn_process(&self) -> Result<PiSidecarInner, String> {
        let server_script = resolve_server_script(self.resource_dir.as_deref()).ok_or_else(|| {
            "pi-engine/server.mjs not found in app resources or workspace".to_string()
        })?;
        let node_bin = resolve_node_bin();

        if let Err(e) = std::fs::create_dir_all(&self.data_dir) {
            return Err(format!(
                "Failed to create Pi engine data dir {:?}: {}",
                self.data_dir, e
            ));
        }

        let token = generate_token_hex();

        let mut cmd = Command::new(&node_bin);
        cmd.arg(&server_script)
            .env("PI_ENGINE_TOKEN", &token)
            .env("PI_ENGINE_DATA_DIR", &self.data_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Failed to spawn Node ({}) for Pi sidecar ({:?}): {}",
                node_bin, server_script, e
            )
        })?;

        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Failed to capture Pi sidecar stdout".to_string());
        };

        if let Some(stderr) = child.stderr.take() {
            let token_for_stderr = token.clone();
            std::thread::Builder::new()
                .name("pi-engine-stderr".to_string())
                .spawn(move || {
                    let reader = BufReader::new(stderr);
                    for line in reader.lines().map_while(Result::ok) {
                        let safe = redact_secret(&line, &token_for_stderr);
                        if !safe.trim().is_empty() {
                            log::warn!("[pi-engine] {}", safe);
                        }
                    }
                })
                .ok();
        }

        let (tx, rx) = mpsc::channel::<Result<String, String>>();
        let token_for_stdout = token.clone();
        std::thread::Builder::new()
            .name("pi-engine-stdout".to_string())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                let mut first_line = String::new();
                match reader.read_line(&mut first_line) {
                    Ok(0) => {
                        let _ = tx.send(Err("Pi sidecar closed stdout before ready".to_string()));
                        return;
                    }
                    Ok(_) => {
                        let _ = tx.send(Ok(first_line));
                    }
                    Err(e) => {
                        let _ = tx.send(Err(format!("Failed reading Pi sidecar stdout: {}", e)));
                        return;
                    }
                }
                // Keep draining stdout so the child never blocks on a full pipe buffer.
                for line in reader.lines().map_while(Result::ok) {
                    let safe = redact_secret(&line, &token_for_stdout);
                    if !safe.trim().is_empty() {
                        log::debug!("[pi-engine] {}", safe);
                    }
                }
            })
            .map_err(|e| {
                let _ = child.kill();
                let _ = child.wait();
                format!("Failed to spawn Pi sidecar stdout reader: {}", e)
            })?;

        let ready_line = match rx.recv_timeout(STARTUP_TIMEOUT) {
            Ok(Ok(line)) => line,
            Ok(Err(e)) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "Pi sidecar did not report ready within {}s",
                    STARTUP_TIMEOUT.as_secs()
                ));
            }
        };

        let parsed: Value = match serde_json::from_str(ready_line.trim()) {
            Ok(v) => v,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let safe = redact_secret(ready_line.trim(), &token);
                return Err(format!(
                    "Invalid Pi sidecar ready handshake ({}): {}",
                    e, safe
                ));
            }
        };

        let is_ready = parsed.get("ready").and_then(Value::as_bool) == Some(true);
        let port = parsed
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|p| u16::try_from(p).ok())
            .filter(|&p| p > 0);

        match (is_ready, port) {
            (true, Some(port)) => Ok(PiSidecarInner {
                child,
                port,
                token,
                node_bin,
                server_script,
            }),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let safe = redact_secret(&parsed.to_string(), &token);
                Err(format!("Unexpected Pi sidecar ready payload: {}", safe))
            }
        }
    }

    pub fn status(&self) -> Value {
        let mut guard = match self.state.lock() {
            Ok(g) => g,
            Err(_) => {
                return json!({
                    "running": false,
                    "ready": false,
                    "port": Value::Null,
                    "error": "Pi sidecar state lock poisoned",
                    "nodeBin": resolve_node_bin(),
                    "serverScript": resolve_server_script(self.resource_dir.as_deref())
                        .map(|p| p.to_string_lossy().to_string()),
                    "dataDir": self.data_dir.to_string_lossy().to_string(),
                });
            }
        };

        if let Some(ref mut inner) = guard.inner {
            match inner.child.try_wait() {
                Ok(None) => {
                    return json!({
                        "running": true,
                        "ready": true,
                        "port": inner.port,
                        "error": Value::Null,
                        "nodeBin": inner.node_bin,
                        "serverScript": inner.server_script.to_string_lossy().to_string(),
                        "dataDir": self.data_dir.to_string_lossy().to_string(),
                    });
                }
                Ok(Some(status)) => {
                    let msg = format!("Pi sidecar exited with status {}", status);
                    guard.last_error = Some(msg);
                    guard.inner = None;
                }
                Err(e) => {
                    let msg = format!("Failed to check Pi sidecar status: {}", e);
                    guard.last_error = Some(msg);
                    guard.inner = None;
                }
            }
        }

        json!({
            "running": false,
            "ready": false,
            "port": Value::Null,
            "error": guard.last_error,
            "nodeBin": resolve_node_bin(),
            "serverScript": resolve_server_script(self.resource_dir.as_deref())
                .map(|p| p.to_string_lossy().to_string()),
            "dataDir": self.data_dir.to_string_lossy().to_string(),
        })
    }

    pub async fn get_json(&self, path: &str) -> Result<Value, String> {
        let (port, token) = self.ensure_started()?;
        let url = format!("http://127.0.0.1:{}{}", port, path);
        let resp = self
            .json_client
            .get(&url)
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| format!("Pi sidecar GET {} failed: {}", path, e))?;
        parse_json_response(path, resp).await
    }

    pub async fn get_json_with_timeout(
        &self,
        path: &str,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (port, token) = self.ensure_started()?;
        let url = format!("http://127.0.0.1:{}{}", port, path);
        let resp = self
            .stream_client
            .get(&url)
            .bearer_auth(&token)
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| format!("Pi sidecar GET {} failed: {}", path, e))?;
        parse_json_response(path, resp).await
    }

    pub async fn post_json(&self, path: &str, body: &Value) -> Result<Value, String> {
        let (port, token) = self.ensure_started()?;
        let url = format!("http://127.0.0.1:{}{}", port, path);
        let resp = self
            .json_client
            .post(&url)
            .bearer_auth(&token)
            .json(body)
            .send()
            .await
            .map_err(|e| format!("Pi sidecar POST {} failed: {}", path, e))?;
        parse_json_response(path, resp).await
    }

    pub async fn post_json_with_timeout(
        &self,
        path: &str,
        body: &Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let (port, token) = self.ensure_started()?;
        let url = format!("http://127.0.0.1:{}{}", port, path);
        let resp = self
            .stream_client
            .post(&url)
            .bearer_auth(&token)
            .timeout(timeout)
            .json(body)
            .send()
            .await
            .map_err(|e| format!("Pi sidecar POST {} failed: {}", path, e))?;
        parse_json_response(path, resp).await
    }

    pub async fn delete_json(&self, path: &str) -> Result<Value, String> {
        let (port, token) = self.ensure_started()?;
        let url = format!("http://127.0.0.1:{}{}", port, path);
        let resp = self
            .json_client
            .delete(&url)
            .bearer_auth(&token)
            .send()
            .await
            .map_err(|e| format!("Pi sidecar DELETE {} failed: {}", path, e))?;
        parse_json_response(path, resp).await
    }

    pub async fn stream_sse<F>(
        &self,
        path: &str,
        body: &Value,
        mut on_event: F,
    ) -> Result<(), String>
    where
        F: FnMut(Value),
    {
        let (port, token) = self.ensure_started()?;
        let url = format!("http://127.0.0.1:{}{}", port, path);
        let resp = self
            .stream_client
            .post(&url)
            .bearer_auth(&token)
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .json(body)
            .send()
            .await
            .map_err(|e| format!("Pi sidecar SSE {} failed: {}", path, e))?;

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(extract_http_error(path, status.as_u16(), &text));
        }

        let mut parser = SseFrameParser::new();
        let mut byte_stream = resp.bytes_stream();

        while let Some(chunk_res) = byte_stream.next().await {
            let chunk = chunk_res.map_err(|e| format!("Pi sidecar stream read error: {}", e))?;
            for event in parser.push(&chunk) {
                on_event(event);
            }
        }

        for event in parser.finish() {
            on_event(event);
        }

        Ok(())
    }

    pub fn shutdown(&self) {
        let inner = self.state.lock().ok().and_then(|mut guard| guard.inner.take());
        if let Some(mut inner) = inner {
            if let Ok(None) = inner.child.try_wait() {
                let _ = inner.child.kill();
            }
            let _ = inner.child.wait();
            log::info!("Pi sidecar stopped cleanly");
        }
    }
}

impl Drop for PiSidecar {
    fn drop(&mut self) {
        self.shutdown();
    }
}

async fn parse_json_response(path: &str, resp: reqwest::Response) -> Result<Value, String> {
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| format!("Failed reading Pi sidecar response from {}: {}", path, e))?;

    if !status.is_success() {
        return Err(extract_http_error(path, status.as_u16(), &text));
    }

    if text.trim().is_empty() {
        return Ok(json!({ "ok": true }));
    }

    serde_json::from_str(&text)
        .map_err(|e| format!("Invalid JSON from Pi sidecar {}: {}", path, e))
}

fn extract_http_error(path: &str, status_code: u16, body: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(body) {
        if let Some(msg) = val.get("error").and_then(Value::as_str) {
            let trimmed = msg.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    let snippet: String = body.trim().chars().take(240).collect();
    if snippet.is_empty() {
        format!("Pi sidecar {} returned HTTP {}", path, status_code)
    } else {
        format!(
            "Pi sidecar {} returned HTTP {}: {}",
            path, status_code, snippet
        )
    }
}

fn generate_token_hex() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn redact_secret(line: &str, secret: &str) -> String {
    if secret.is_empty() {
        return line.to_string();
    }
    line.replace(secret, "[REDACTED]")
}

fn resolve_node_bin() -> String {
    if let Ok(explicit) = std::env::var("CINEFORGE_NODE_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return trimmed.to_string();
        }
    }

    if let Some(build_node) = option_env!("CINEFORGE_BUILD_NODE_BIN") {
        let trimmed = build_node.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return trimmed.to_string();
        }
    }

    for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
        if Path::new(candidate).is_file() {
            return candidate.to_string();
        }
    }

    "node".to_string()
}

fn resolve_server_script(resource_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(res_dir) = resource_dir {
        for rel in ["pi-engine/server.mjs", "_up_/pi-engine/server.mjs"] {
            let candidate = res_dir.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    let manifest_candidate = Path::new(env!("CARGO_MANIFEST_DIR")).join("../pi-engine/server.mjs");
    if manifest_candidate.is_file() {
        return Some(manifest_candidate);
    }

    if let Ok(cwd) = std::env::current_dir() {
        for rel in ["pi-engine/server.mjs", "../pi-engine/server.mjs"] {
            let candidate = cwd.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

/// Percent-encode a single URL path segment or query parameter value (RFC 3986 unreserved set).
pub fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{:02X}", b);
        }
    }
    out
}

/// Map legacy CineForge text API endpoint URLs to Pi provider IDs.
pub fn map_legacy_provider(endpoint: &str) -> &'static str {
    let lower = endpoint.trim().to_ascii_lowercase();
    if lower.contains("api.deepseek.com") {
        "deepseek"
    } else if lower.contains("api.openai.com") {
        "openai"
    } else if lower.contains("api.anthropic.com") {
        "anthropic"
    } else if lower.contains("generativelanguage.googleapis.com") {
        "google"
    } else {
        "custom"
    }
}

/// UTF-8 safe byte-buffered SSE frame parser splitting on `\n\n` or `\r\n\r\n`.
pub struct SseFrameParser {
    buffer: Vec<u8>,
}

impl Default for SseFrameParser {
    fn default() -> Self {
        Self::new()
    }
}

impl SseFrameParser {
    pub fn new() -> Self {
        Self { buffer: Vec::new() }
    }

    pub fn push(&mut self, bytes: &[u8]) -> Vec<Value> {
        self.buffer.extend_from_slice(bytes);
        let mut events = Vec::new();
        while let Some((frame_end, sep_len)) = find_sse_delimiter(&self.buffer) {
            let frame_bytes: Vec<u8> = self.buffer.drain(..frame_end + sep_len).collect();
            let raw_frame = &frame_bytes[..frame_end];
            if let Some(val) = parse_sse_frame(raw_frame) {
                events.push(val);
            }
        }
        events
    }

    pub fn finish(&mut self) -> Vec<Value> {
        if self.buffer.is_empty() {
            return Vec::new();
        }
        let remaining = std::mem::take(&mut self.buffer);
        parse_sse_frame(&remaining).into_iter().collect()
    }
}

fn find_sse_delimiter(buf: &[u8]) -> Option<(usize, usize)> {
    let mut i = 0;
    while i + 1 < buf.len() {
        if buf[i] == b'\n' && buf[i + 1] == b'\n' {
            return Some((i, 2));
        }
        if i + 3 < buf.len()
            && buf[i] == b'\r'
            && buf[i + 1] == b'\n'
            && buf[i + 2] == b'\r'
            && buf[i + 3] == b'\n'
        {
            return Some((i, 4));
        }
        i += 1;
    }
    None
}

fn parse_sse_frame(raw_bytes: &[u8]) -> Option<Value> {
    let text = std::str::from_utf8(raw_bytes).ok()?;
    let mut data_lines: Vec<&str> = Vec::new();

    for raw_line in text.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() || line.starts_with(':') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let content = rest.strip_prefix(' ').unwrap_or(rest);
            data_lines.push(content);
        }
    }

    if data_lines.is_empty() {
        return None;
    }

    let payload = data_lines.join("\n");
    if payload.trim().is_empty() || payload.trim() == "[DONE]" {
        return None;
    }

    match serde_json::from_str::<Value>(&payload) {
        Ok(val) => Some(val),
        Err(e) => {
            log::warn!("Failed to parse SSE JSON event: {}", e);
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_parser_handles_split_utf8_and_crlf_and_comments() {
        let mut parser = SseFrameParser::new();

        // Multi-byte UTF-8 Chinese characters split right across chunk boundaries
        let full = "event: message\r\n: keepalive\r\ndata: {\"type\":\"text_delta\",\"delta\":\"你好世界🎬\"}\r\n\r\ndata: {\"type\":\"done\",\"text\":\"完成\"}\n\n";
        let bytes = full.as_bytes();
        let split_at = bytes
            .windows("好".len())
            .position(|w| w == "好".as_bytes())
            .unwrap()
            + 1; // intentionally mid-codepoint!

        let first = parser.push(&bytes[..split_at]);
        assert!(first.is_empty());

        let second = parser.push(&bytes[split_at..]);
        assert_eq!(second.len(), 2);
        assert_eq!(second[0]["type"], "text_delta");
        assert_eq!(second[0]["delta"], "你好世界🎬");
        assert_eq!(second[1]["type"], "done");
        assert_eq!(second[1]["text"], "完成");
        assert!(parser.finish().is_empty());
    }

    #[test]
    fn sse_parser_handles_multiline_data_and_trailing_frame_and_ignores_done() {
        let mut parser = SseFrameParser::new();
        let chunk = "data: {\"type\":\"start\",\ndata: \"model\":\"claude\"}\n\ndata: [DONE]\n\ndata: {\"type\":\"aborted\"}";
        let events = parser.push(chunk.as_bytes());
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["type"], "start");
        assert_eq!(events[0]["model"], "claude");

        let tail = parser.finish();
        assert_eq!(tail.len(), 1);
        assert_eq!(tail[0]["type"], "aborted");
    }

    #[test]
    fn legacy_provider_mapping_covers_known_and_custom_endpoints() {
        assert_eq!(map_legacy_provider("https://api.deepseek.com/v1"), "deepseek");
        assert_eq!(map_legacy_provider("HTTPS://API.DEEPSEEK.COM"), "deepseek");
        assert_eq!(map_legacy_provider("https://api.openai.com/v1"), "openai");
        assert_eq!(map_legacy_provider("https://api.anthropic.com/v1"), "anthropic");
        assert_eq!(
            map_legacy_provider("https://generativelanguage.googleapis.com/v1beta"),
            "google"
        );
        assert_eq!(map_legacy_provider("http://localhost:11434/v1"), "custom");
        assert_eq!(map_legacy_provider(""), "custom");
    }

    #[test]
    fn url_encode_component_encodes_reserved_and_unicode() {
        assert_eq!(url_encode_component("openai-codex"), "openai-codex");
        assert_eq!(url_encode_component("a/b?c=d&e f"), "a%2Fb%3Fc%3Dd%26e%20f");
        assert_eq!(url_encode_component("中文"), "%E4%B8%AD%E6%96%87");
        assert_eq!(url_encode_component("AZaz09-_.~"), "AZaz09-_.~");
    }

    #[test]
    fn redact_secret_replaces_all_occurrences() {
        assert_eq!(
            redact_secret("token=abc123 header abc123", "abc123"),
            "token=[REDACTED] header [REDACTED]"
        );
        assert_eq!(redact_secret("plain line", ""), "plain line");
    }
}
