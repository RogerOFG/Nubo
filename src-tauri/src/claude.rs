// Claude API client — the same integration as ClaudeService.swift: multi-turn
// chat with web search, and files sent as document/image/text blocks.
//
// Everything happens here rather than in the island: the API key never leaves
// the credential store, and file bytes never cross the IPC boundary.
//
// Without a key, the chat and the one-shot answers go to the user's own Claude
// Code instead (claude_code.rs); « OK Nubo » still needs the key, its tools
// being Nubo's own.
//
// NUBO_ANTHROPIC_BASE_URL points the chat at an Anthropic-compatible gateway
// instead (issue #180). Only that variable is read: Claude Code's own
// ANTHROPIC_BASE_URL may name a proxy the user never meant to hand this key to.

use std::sync::OnceLock;
use std::time::{Duration, Instant};

use reqwest::Url;
use serde_json::{json, Value};

use crate::chat::{self, Chat, ChatContext, ChatReply, Cut, ModelInfo, Question};
use crate::i18n::{t, tf};
use crate::{claude_code, net, secrets};

/// Credential store entry of the Anthropic API key.
pub const KEY: &str = "anthropic-api-key";
const DEFAULT_ENDPOINT: &str = "https://api.anthropic.com/v1/messages";
const BASE_URL_VAR: &str = "NUBO_ANTHROPIC_BASE_URL";
const ANTHROPIC_VERSION: &str = "2023-06-01";
/// Server-side fallback: on a policy decline the API retries the same request on
/// a fallback model inside the same call, so the island never shows a dead end.
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
const MAX_TOKENS: u32 = 4096;
/// The largest dropped files sent: text and code (inlined), pictures (the API
/// takes 10 MB once in base64) and PDFs (within the 32 MB a request may weigh
/// on the platforms a gateway can stand for).
const MAX_INLINE_TEXT: u64 = 200_000;
const MAX_IMAGE: u64 = 7_000_000;
const MAX_PDF: u64 = 20_000_000;
/// One request, and one chat turn with the web searches it resumes.
const CALL_LIMIT: Duration = Duration::from_secs(90);
const TURN_LIMIT: Duration = Duration::from_secs(180);
/// How many times a paused turn is resumed.
const MAX_RESUMES: usize = 5;

pub const DEFAULT_MODEL: &str = "claude-opus-5";

/// Why a request failed, for the callers that act on it; `message` is for the user.
#[derive(Debug, Clone, PartialEq)]
pub struct Failure {
    pub kind: Kind,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// No key saved.
    NoKey,
    /// The API refused with this HTTP status.
    Status(u16),
    /// Nothing answered.
    Network,
    Timeout,
    /// An answer that can't be used: refused, empty, unreadable.
    Answer,
}

impl Failure {
    fn new(kind: Kind, message: String) -> Self {
        Self { kind, message }
    }

    /// Another model may still answer: this one is unknown to the account, or busy.
    pub fn another_model_may_answer(&self) -> bool {
        matches!(self.kind, Kind::Status(404 | 429 | 500 | 502 | 503 | 529))
    }
}

impl From<Failure> for String {
    fn from(failure: Failure) -> String {
        failure.message
    }
}

/// The family and version in a model id: ("opus", 4, 8) for claude-opus-4-8,
/// ("haiku", 4, 5) for claude-haiku-4-5-20251001. None for the older
/// claude-3-… names and for anything a gateway made up.
fn version(model: &str) -> Option<(&str, u32, u32)> {
    let mut parts = model.strip_prefix("claude-")?.split('-');
    let family = parts.next().filter(|f| f.chars().all(|c| c.is_ascii_alphabetic()))?;
    let major = parts.next()?.parse().ok()?;
    // A date is not a minor version.
    let minor = parts.next().and_then(|p| p.parse().ok()).filter(|n| *n < 100).unwrap_or(0);
    Some((family, major, minor))
}

/// Anthropic's web search for `model`. The version that filters its results needs
/// Claude 4.6 or later; every model takes the basic one.
fn web_search_tool(model: &str) -> &'static str {
    match version(model) {
        Some((_, major, minor)) if (major, minor) >= (4, 6) => "web_search_20260209",
        _ => "web_search_20250305",
    }
}

/// Whether `model` can be held to a JSON schema.
fn takes_schema(model: &str) -> bool {
    match version(model) {
        Some(("opus" | "haiku", major, minor)) => (major, minor) >= (4, 5),
        Some((_, major, minor)) => (major, minor) >= (4, 6),
        None => false,
    }
}

/// Whether Claude can answer at all: an API key, or else Claude Code.
pub fn ready() -> bool {
    secrets::present(KEY) || claude_code::available()
}

/// True when the answers come from Claude Code rather than the API.
pub fn uses_relay() -> bool {
    !secrets::present(KEY) && claude_code::available()
}

/// The Messages endpoint: Anthropic's, or the gateway in NUBO_ANTHROPIC_BASE_URL.
/// Read once; the gateway's host (never the key) goes to the log once.
fn endpoint() -> Result<Url, String> {
    static ENDPOINT: OnceLock<Result<Url, String>> = OnceLock::new();
    ENDPOINT
        .get_or_init(|| {
            let raw = std::env::var(BASE_URL_VAR).ok().filter(|v| !v.trim().is_empty());
            let resolved = match raw {
                None => Ok(Url::parse(DEFAULT_ENDPOINT).expect("valid default endpoint")),
                Some(raw) => net::anthropic_endpoint(&raw),
            };
            match &resolved {
                Ok(url) if url.as_str() != DEFAULT_ENDPOINT => crate::log::line(format!(
                    "chat: Claude requests go to {} ({BASE_URL_VAR})",
                    net::host_for_log(url)
                )),
                Err(err) => crate::log::line(format!("chat: {err}")),
                _ => {}
            }
            resolved
        })
        .clone()
}

/// Anthropic's own API, not a gateway, which may refuse a field it does not know.
fn is_anthropic(endpoint: &Url) -> bool {
    endpoint.as_str() == DEFAULT_ENDPOINT
}

/// The model list endpoint next to the Messages one.
fn models_endpoint(messages: &Url) -> Url {
    let mut url = messages.clone();
    let path = url.path().trim_end_matches("/messages").to_string();
    url.set_path(&format!("{path}/models"));
    url.set_query(Some("limit=100"));
    url
}

/// The user's content blocks for one turn. File / window context rides along
/// with the first message only, exactly like ClaudeService.chat(). Also the name
/// of a file that could not be read; one that is too large is an error.
fn user_content(first: bool, context: Option<&ChatContext>, query: &str) -> Result<(Vec<Value>, Option<String>), String> {
    let mut content: Vec<Value> = Vec::new();
    let mut unread = None;
    if first {
        match context {
            Some(ChatContext::File { name, path }) => {
                match file_block(path)? {
                    Some(block) => content.push(block),
                    None => unread = Some(name.clone()),
                }
                content.push(json!({ "type": "text", "text": format!("File: {name}") }));
            }
            Some(ChatContext::Window { app_name, title, url }) => {
                let line = chat::window_line(app_name, title, url.as_deref());
                content.push(json!({ "type": "text", "text": line }));
            }
            None => {}
        }
    }
    content.push(json!({ "type": "text", "text": query }));
    Ok((content, unread))
}

fn request_body(model: &str, system: &str, history: &[Value], user: &Value) -> Value {
    let mut messages = history.to_vec();
    messages.push(user.clone());
    json!({
        "model": model,
        "max_tokens": MAX_TOKENS,
        "system": system,
        "tools": [{ "type": web_search_tool(model), "name": "web_search", "max_uses": 5 }],
        "fallbacks": "default",
        "messages": messages,
    })
}

/// The assistant's full text from a Messages API content array — the same as
/// claudeResponseText() on the Mac (#67). Web search answers interleave text
/// with tool blocks, and citations split a sentence across adjacent text
/// blocks: every text block is kept, joined as is, and only the whole trimmed.
pub fn response_text(content: &[Value]) -> Option<String> {
    let text: String = content
        .iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .collect();
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// The content blocks to keep in the history and the text to show, or why there are none.
fn interpret(response: &Value) -> Result<(Vec<Value>, String), String> {
    // A policy decline comes back as HTTP 200 with stop_reason "refusal".
    if response.get("stop_reason").and_then(Value::as_str) == Some("refusal") {
        let why = response
            .pointer("/stop_details/explanation")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| t("Claude declined this one."));
        return Err(why);
    }
    let blocks = response
        .get("content")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| t("Unexpected API response."))?;
    let text = response_text(&blocks).ok_or_else(|| match cut(response) {
        Some(Cut::Length) => t("The answer reached its length limit before any text. Ask for something shorter."),
        _ => t("No response text."),
    })?;
    Ok((blocks, text))
}

/// Whether the answer stopped before its end.
fn cut(response: &Value) -> Option<Cut> {
    match response.get("stop_reason").and_then(Value::as_str) {
        Some("max_tokens" | "model_context_window_exceeded") => Some(Cut::Length),
        Some("pause_turn") => Some(Cut::Paused),
        _ => None,
    }
}

/// The answer as the history keeps it: its blocks, or its text alone when it stopped
/// between a search and its results, which the API would refuse next time.
fn answer_message(blocks: Vec<Value>, text: &str) -> Value {
    let open = blocks.iter().any(|b| {
        b["type"] == "server_tool_use" && !blocks.iter().any(|r| r.get("tool_use_id").is_some_and(|id| *id == b["id"]))
    });
    json!({ "role": "assistant", "content": if open { json!(text) } else { json!(blocks) } })
}

/// One turn: a long web search comes back paused, and is sent again as it is
/// until the answer is there. `call` makes one request.
async fn run_turn<F: std::future::Future<Output = Result<Value, Failure>>>(
    mut body: Value,
    call: impl Fn(Value) -> F,
) -> Result<Value, Failure> {
    let asked = body["messages"].as_array().map_or(0, Vec::len);
    let mut answer: Vec<Value> = Vec::new();
    let mut resumes = 0;
    loop {
        let mut response = call(body.clone()).await?;
        let paused = response["stop_reason"] == "pause_turn";
        if let Some(blocks) = response["content"].as_array() {
            answer.extend(blocks.iter().cloned());
        }
        if !paused || resumes == MAX_RESUMES {
            // An answer without content stays one: interpret() says so.
            if response["content"].is_array() {
                response["content"] = json!(answer);
            }
            return Ok(response);
        }
        resumes += 1;
        if let Some(messages) = body["messages"].as_array_mut() {
            messages.truncate(asked);
            messages.push(json!({ "role": "assistant", "content": answer }));
        }
        // The sandbox that filters the search results goes on where it was.
        if let Some(id) = response.pointer("/container/id") {
            body["container"] = id.clone();
        }
    }
}

/// One chat turn. Returns the assistant's text, or a message the island shows
/// in the note view.
pub async fn send(
    chat: &Chat,
    model: &str,
    query: Question,
    context: Option<ChatContext>,
) -> Result<ChatReply, String> {
    // No key: Settings → Chat → Your AI subscriptions lets Claude Code answer
    // instead (cli_relay.rs); chat.rs sends the turn there before it gets here.
    let Some(key) = secrets::get_async(KEY).await else {
        return Err(t("API key missing. Open settings."));
    };
    let endpoint = endpoint()?;

    // Search results of one tool version are not sent to a model that uses the other.
    let mut turn = chat.begin_as(chat::ANTHROPIC, web_search_tool(model));
    turn.mail |= query.mail.is_some();
    let first = turn.first;
    let (user, unread, plain, query) = tauri::async_runtime::spawn_blocking(move || {
        let (content, unread) = user_content(first, context.as_ref(), &query.sent())?;
        let plain = chat::plain_question(first, context.as_ref(), &query.kept());
        Ok::<_, String>((json!({ "role": "user", "content": content }), unread, plain, query))
    }).await.map_err(|error| error.to_string())??;
    let mut body = request_body(model, &chat::system_prompt(true), &turn.history, &user);
    if is_anthropic(&endpoint) {
        // The conversation so far (and its file) is read from the cache on the next turn.
        body["cache_control"] = json!({ "type": "ephemeral" });
    }

    let deadline = Instant::now() + TURN_LIMIT;
    let response = run_turn(body, |body| {
        let (endpoint, key) = (&endpoint, &key);
        async move {
            let left = deadline.saturating_duration_since(Instant::now()).min(CALL_LIMIT);
            call_with_timeout(endpoint, key, &body, left).await
        }
    })
    .await?;
    let (blocks, text) = interpret(&response)?;

    // Store the whole content — tool_use / tool_result blocks included — so the
    // next turn has the right context.
    chat.commit_question(&turn, &query, user, answer_message(blocks, &text), &plain, &text);
    Ok(ChatReply { text, notice: chat::notice(unread.as_deref(), cut(&response).as_ref()) })
}

/// One question, one answer, no history: the dictation clean-up. The text of the
/// answer, or why there is none.
pub async fn complete(model: &str, system: &str, user: &str, max_tokens: u32, timeout: Duration) -> Result<String, String> {
    Ok(complete_as(model, system, user, max_tokens, timeout, None).await?)
}

/// The same for the notes of a call, held to a JSON `schema` where the model takes one.
/// An answer that was cut is an error: half a text is worse than none here.
pub async fn complete_as(
    model: &str,
    system: &str,
    user: &str,
    max_tokens: u32,
    timeout: Duration,
    schema: Option<&Value>,
) -> Result<String, Failure> {
    let Some(key) = secrets::get_async(KEY).await else {
        if !claude_code::available() {
            return Err(Failure::new(Kind::NoKey, t("API key missing. Open settings.")));
        }
        let request = claude_code::Request { model, system, prompt: user, tools: &[], read_dir: None, timeout };
        return claude_code::ask(&request).await.map_err(|e| Failure::new(Kind::Answer, e));
    };
    let endpoint = endpoint().map_err(|e| Failure::new(Kind::Network, e))?;
    let mut body = json!({
        "model": model,
        "max_tokens": max_tokens,
        "system": system,
        "messages": [{ "role": "user", "content": user }],
    });
    if let Some(schema) = schema.filter(|_| is_anthropic(&endpoint) && takes_schema(model)) {
        body["output_config"] = json!({ "format": { "type": "json_schema", "schema": schema } });
    }
    let response = call_with_timeout(&endpoint, &key, &body, timeout).await?;
    whole_text(&response).map_err(|e| Failure::new(Kind::Answer, e))
}

/// The text of an answer that reached its end, or why it can't be used.
fn whole_text(response: &Value) -> Result<String, String> {
    let (_, text) = interpret(response)?;
    if let Some(cut) = cut(response) {
        return Err(cut.notice());
    }
    if response["stop_reason"] == "schema_enforcement_failed" {
        return Err(t("Unexpected API response."));
    }
    Ok(text)
}

/// One turn of « OK Nubo »'s conversation with tools: the API's whole answer
/// (content blocks and stop_reason), within `limit`.
pub async fn voice_turn(model: &str, system: &str, messages: &[Value], tools: &[Value], limit: Duration) -> Result<Value, Failure> {
    let key = secrets::get_async(KEY).await.ok_or_else(|| Failure::new(Kind::NoKey, t("API key missing. Open settings.")))?;
    let endpoint = endpoint().map_err(|e| Failure::new(Kind::Network, e))?;
    let body = json!({
        "model": model,
        "max_tokens": 1024,
        "system": system,
        "messages": messages,
        "tools": tools,
    });
    call_with_timeout(&endpoint, &key, &body, limit).await
}

/// One request, sent again while the API is busy (chat::post), all within `timeout`.
async fn call_with_timeout(endpoint: &Url, key: &str, body: &Value, timeout: Duration) -> Result<Value, Failure> {
    // One client whatever the time left: post() sets each request's own limit.
    let client = net::client(endpoint, CALL_LIMIT).map_err(|e| Failure::new(Kind::Network, e))?;
    let chat::Answered { response, retry_after } = chat::post(timeout, || {
        client
            .post(endpoint.clone())
            .header("x-api-key", key)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .header("anthropic-beta", FALLBACK_BETA)
            .header("content-type", "application/json")
            .json(body)
    })
    .await
    .map_err(|e| {
        let kind = if e.is_timeout() { Kind::Timeout } else { Kind::Network };
        Failure::new(kind, tf("Network error: {error}", &[("error", &e.to_string())]))
    })?;

    let status = response.status();
    if !status.is_success() {
        // Surface the API's own message, which is what makes a bad key obvious.
        let body = net::read_capped(response, net::MAX_ERROR_BODY).await.unwrap_or_default();
        let message = format!("Claude API {status}: {}", net::error_detail(&body));
        return Err(Failure::new(Kind::Status(status.as_u16()), chat::with_wait(message, retry_after)));
    }
    let bytes = net::read_capped(response, net::MAX_BODY).await.map_err(|e| Failure::new(Kind::Network, e))?;
    serde_json::from_slice(&bytes)
        .map_err(|e| Failure::new(Kind::Answer, tf("Bad API response: {error}", &[("error", &e.to_string())])))
}

/// The models on the user's Anthropic account, newest first, as the API lists them.
pub async fn available_models() -> Result<Vec<ModelInfo>, String> {
    let key = secrets::get_async(KEY).await.ok_or_else(|| t("No API key — add it in Settings."))?;
    models(&key).await
}

pub async fn models(key: &str) -> Result<Vec<ModelInfo>, String> {
    let url = models_endpoint(&endpoint()?);
    let response = net::client(&url, Duration::from_secs(10))?
        .get(url.clone())
        .header("x-api-key", key)
        .header("anthropic-version", ANTHROPIC_VERSION)
        .send()
        .await
        .map_err(|e| tf("Network error: {error}", &[("error", &e.to_string())]))?;
    let status = response.status();
    if !status.is_success() {
        let body = net::read_capped(response, net::MAX_ERROR_BODY).await.unwrap_or_default();
        return Err(format!("Claude API {status}: {}", net::error_detail(&body)));
    }
    let bytes = net::read_capped(response, net::MAX_BODY).await?;
    let json: Value = serde_json::from_slice(&bytes).map_err(|_| t("Unexpected API response."))?;
    Ok(parse_models(&json))
}

fn parse_models(json: &Value) -> Vec<ModelInfo> {
    json.get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_string();
            let label = m.get("display_name").and_then(Value::as_str).unwrap_or(&id).to_string();
            Some(ModelInfo { id, label })
        })
        .collect()
}

/// PDF → document block, image → image block, text/code → inline text.
/// Mirrors readFileAsBlock() in ClaudeService.swift. None for a file that can't
/// be read; its size is checked before a byte of it is.
fn file_block(path: &str) -> Result<Option<Value>, String> {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    let media_type = match ext.as_str() {
        "pdf" => Some(("document", "application/pdf")),
        "jpg" | "jpeg" => Some(("image", "image/jpeg")),
        "png" => Some(("image", "image/png")),
        "gif" => Some(("image", "image/gif")),
        "webp" => Some(("image", "image/webp")),
        _ => None,
    };

    let Ok(meta) = std::fs::metadata(path) else { return Ok(None) };
    let limit = match media_type {
        Some(("document", _)) => MAX_PDF,
        Some(_) => MAX_IMAGE,
        None => MAX_INLINE_TEXT,
    };
    if meta.len() > limit {
        return Err(chat::too_large(path, limit));
    }
    if let Some((block_type, media)) = media_type {
        return Ok(std::fs::read(path).ok().map(|bytes| {
            json!({
                "type": block_type,
                "source": { "type": "base64", "media_type": media, "data": base64(&bytes) },
            })
        }));
    }
    let text = std::fs::read_to_string(path).ok();
    Ok(text.map(|text| json!({ "type": "text", "text": format!("File contents:\n{text}") })))
}

/// Small standalone base64 encoder — not worth another dependency.
/// Also used for Stripe's basic auth and the images sent to other providers.
pub(crate) fn base64_for(bytes: &[u8]) -> String {
    base64(bytes)
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "Uses the configured Claude API key for model discovery and one short synthetic request"]
    fn configured_api_lists_and_calls_sonnet_5_5() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let models = runtime.block_on(available_models()).unwrap_or_else(|_| panic!("Configured Claude API model discovery failed"));
        println!("Available Claude API models: {:?}", models.iter().map(|m| &m.id).collect::<Vec<_>>());
        assert!(models.iter().any(|m| m.id == "claude-sonnet-5-5"), "Sonnet 5.5 is not in this account's model list");
        let reply = runtime.block_on(complete("claude-sonnet-5-5", "Answer with the single word OK.", "This is a synthetic connection test.", 256, Duration::from_secs(60)))
            .unwrap_or_else(|_| panic!("Sonnet 5.5 synthetic request failed"));
        assert_eq!(reply.trim(), "OK");
        println!("Sonnet 5.5 returned the expected synthetic reply");
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foob"), "Zm9vYg==");
        assert_eq!(base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    fn texts(parts: &[&str]) -> Vec<Value> {
        parts.iter().map(|t| json!({ "type": "text", "text": t })).collect()
    }

    #[test]
    fn every_text_block_is_kept_in_order_without_added_separators() {
        assert_eq!(response_text(&texts(&["Simple answer."])).as_deref(), Some("Simple answer."));
        let content = vec![
            json!({"type":"text","text":"I'll look that up.\n"}),
            json!({"type":"server_tool_use","id":"srvtoolu_01","name":"web_search","input":{"query":"test"}}),
            json!({"type":"web_search_tool_result","tool_use_id":"srvtoolu_01","content":[]}),
            json!({"type":"text","text":"The answer is 42."}),
        ];
        assert_eq!(response_text(&content).as_deref(), Some("I'll look that up.\nThe answer is 42."));
        // An empty leading block does not hide the answer.
        let content = vec![
            json!({"type":"text","text":""}),
            json!({"type":"web_search_tool_result","tool_use_id":"b","content":[]}),
            json!({"type":"text","text":"Here is the actual answer."}),
        ];
        assert_eq!(response_text(&content).as_deref(), Some("Here is the actual answer."));
        // Citations split a sentence across blocks: no newline is inserted.
        assert_eq!(
            response_text(&texts(&["Paris is the ", "capital", " of France."])).as_deref(),
            Some("Paris is the capital of France.")
        );
        // Search result text never leaks into the answer.
        let content = vec![
            json!({"type":"text","text":"Answer."}),
            json!({"type":"web_search_tool_result","tool_use_id":"a","content":[{"type":"web_search_result","title":"Page","text":"Leak"}]}),
        ];
        assert_eq!(response_text(&content).as_deref(), Some("Answer."));
        assert_eq!(response_text(&[json!({"type":"server_tool_use","id":"x"})]), None);
        assert_eq!(response_text(&texts(&["", "  \n"])), None);
    }

    #[test]
    fn a_refusal_or_an_empty_answer_is_an_error() {
        let refusal = json!({"stop_reason":"refusal","stop_details":{"explanation":"Not this."},"content":[]});
        assert_eq!(interpret(&refusal).unwrap_err(), "Not this.");
        assert_eq!(interpret(&json!({"stop_reason":"refusal"})).unwrap_err(), "Claude declined this one.");
        assert_eq!(interpret(&json!({"id":"x"})).unwrap_err(), "Unexpected API response.");
        assert_eq!(interpret(&json!({"content":[]})).unwrap_err(), "No response text.");
        let (blocks, text) = interpret(&json!({"content":[{"type":"text","text":" Hi "}]})).unwrap();
        assert_eq!(text, "Hi");
        assert_eq!(blocks.len(), 1);
    }

    #[test]
    fn the_request_carries_history_web_search_and_the_new_turn_last() {
        let history = vec![json!({"role":"user","content":"a"}), json!({"role":"assistant","content":"b"})];
        let user = json!({"role":"user","content":[{"type":"text","text":"c"}]});
        let body = request_body("claude-x", "sys", &history, &user);
        assert_eq!(body["model"], "claude-x");
        assert_eq!(body["system"], "sys");
        assert_eq!(body["max_tokens"], MAX_TOKENS);
        assert_eq!(body["tools"][0]["name"], "web_search");
        assert_eq!(body["messages"].as_array().unwrap().len(), 3);
        assert_eq!(body["messages"][2], user);
    }

    #[test]
    fn context_is_sent_with_the_first_turn_only() {
        let ctx = ChatContext::Window { app_name: "Edge".into(), title: "Docs".into(), url: Some("https://x.dev".into()) };
        let (first, unread) = user_content(true, Some(&ctx), "q").unwrap();
        assert_eq!(unread, None);
        assert_eq!(first.len(), 2);
        assert_eq!(first[0]["text"], "Context — App: Edge, Window: Docs, URL: https://x.dev");
        assert_eq!(user_content(false, Some(&ctx), "q").unwrap().0, vec![json!({"type":"text","text":"q"})]);
        // A file that cannot be read still names itself, and the user is told.
        let ctx = ChatContext::File { name: "gone.pdf".into(), path: "/no/such/gone.pdf".into() };
        let (content, unread) = user_content(true, Some(&ctx), "q").unwrap();
        assert_eq!(content[0]["text"], "File: gone.pdf");
        assert_eq!(unread.as_deref(), Some("gone.pdf"));
    }

    #[test]
    fn a_file_past_its_limit_stops_the_question() {
        let dir = std::env::temp_dir().join(format!("nubo-claude-files-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for (name, limit) in [("big.txt", MAX_INLINE_TEXT), ("big.png", MAX_IMAGE), ("big.pdf", MAX_PDF)] {
            let path = dir.join(name);
            let file = std::fs::File::create(&path).unwrap();
            let ctx = ChatContext::File { name: name.into(), path: path.to_string_lossy().into() };
            file.set_len(limit + 1).unwrap();
            let err = user_content(true, Some(&ctx), "q").unwrap_err();
            assert!(err.starts_with(&format!("{name} is too large to send")), "{err}");
            file.set_len(10).unwrap();
            assert_eq!(user_content(true, Some(&ctx), "q").unwrap().1, None, "{name}");
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_web_search_and_the_schema_follow_the_model() {
        for model in ["claude-opus-5", "claude-opus-5-6", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-fable-5-2"] {
            assert_eq!(web_search_tool(model), "web_search_20260209", "{model}");
            assert!(takes_schema(model), "{model}");
        }
        for model in ["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-opus-4-20250514", "claude-3-5-haiku-20241022", "my-gateway/model"] {
            assert_eq!(web_search_tool(model), "web_search_20250305", "{model}");
        }
        assert!(takes_schema("claude-haiku-4-5") && !takes_schema("claude-sonnet-4-5") && !takes_schema("my-gateway/model"));
    }

    #[test]
    fn a_cut_answer_is_not_a_whole_one() {
        let half = json!({"stop_reason":"max_tokens","content":[{"type":"text","text":"Half an ans"}]});
        assert_eq!(cut(&half), Some(Cut::Length));
        assert_eq!(whole_text(&half).unwrap_err(), Cut::Length.notice());
        let thought = json!({"stop_reason":"max_tokens","content":[{"type":"thinking","thinking":""}]});
        assert!(interpret(&thought).unwrap_err().contains("length limit"));
        let done = json!({"stop_reason":"end_turn","content":[{"type":"text","text":"Done."}]});
        assert_eq!(cut(&done), None);
        assert_eq!(whole_text(&done).unwrap(), "Done.");
        // Cut between a search and its results: only the text can be sent back.
        let open = vec![json!({"type":"text","text":"Let me look."}), json!({"type":"server_tool_use","id":"s1"})];
        assert_eq!(answer_message(open.clone(), "Let me look.")["content"], "Let me look.");
        let closed = [open, vec![json!({"type":"web_search_tool_result","tool_use_id":"s1"})]].concat();
        assert_eq!(answer_message(closed.clone(), "x")["content"], json!(closed));
    }

    #[test]
    fn a_paused_turn_is_resumed_as_it_was() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let asked = std::sync::Mutex::new(Vec::<Value>::new());
        let answers = [
            json!({"stop_reason":"pause_turn","container":{"id":"c1"},"content":[{"type":"text","text":"Looking. "}]}),
            json!({"stop_reason":"pause_turn","content":[{"type":"server_tool_use","id":"s"}]}),
            json!({"stop_reason":"end_turn","content":[{"type":"text","text":"Found."}]}),
        ];
        let body = request_body("claude-x", "sys", &[], &json!({"role":"user","content":"q"}));
        let response = runtime
            .block_on(run_turn(body, |body| {
                let mut asked = asked.lock().unwrap();
                asked.push(body);
                std::future::ready(Ok(answers[asked.len() - 1].clone()))
            }))
            .unwrap();
        assert_eq!(interpret(&response).unwrap().1, "Looking. Found.");
        assert_eq!(cut(&response), None);
        let asked = asked.into_inner().unwrap();
        assert_eq!(asked.len(), 3);
        assert!(asked[0].get("container").is_none());
        assert_eq!(asked[1]["container"], "c1");
        // One question, then everything answered so far in one message.
        assert_eq!(asked[2]["messages"].as_array().unwrap().len(), 2);
        assert_eq!(asked[2]["messages"][1]["content"].as_array().unwrap().len(), 2);

        // It ends, and says so, when the search never does.
        let count = std::sync::atomic::AtomicUsize::new(0);
        let body = request_body("claude-x", "sys", &[], &json!({"role":"user","content":"q"}));
        let response = runtime
            .block_on(run_turn(body, |_| {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                std::future::ready(Ok(answers[0].clone()))
            }))
            .unwrap();
        assert_eq!(count.into_inner(), MAX_RESUMES + 1);
        assert_eq!(cut(&response), Some(Cut::Paused));
    }

    #[test]
    fn a_refused_call_keeps_its_status_and_the_wait() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let body = br#"{"error":{"message":"slow down"}}"#;
        let headers = format!("Retry-After: 60\r\nContent-Length: {}\r\n", body.len());
        let url = Url::parse(&net::tests::serve_once("429 Too Many Requests", &headers, body.to_vec())).unwrap();
        let failure = runtime.block_on(call_with_timeout(&url, "k", &json!({}), Duration::from_secs(5))).unwrap_err();
        assert_eq!(failure.kind, Kind::Status(429));
        assert_eq!(failure.message, "Claude API 429 Too Many Requests: slow down Try again in 60 s.");
        assert!(failure.another_model_may_answer());
        for kind in [Kind::Status(400), Kind::Status(401), Kind::Status(403), Kind::Network, Kind::Timeout, Kind::NoKey, Kind::Answer] {
            assert!(!Failure::new(kind, String::new()).another_model_may_answer(), "{kind:?}");
        }
    }

    #[test]
    fn the_model_list_sits_next_to_the_messages_endpoint() {
        let url = Url::parse(DEFAULT_ENDPOINT).unwrap();
        assert_eq!(models_endpoint(&url).as_str(), "https://api.anthropic.com/v1/models?limit=100");
        let url = net::anthropic_endpoint("https://gw.example.com/anthropic").unwrap();
        assert_eq!(models_endpoint(&url).as_str(), "https://gw.example.com/anthropic/v1/models?limit=100");
        let list = json!({"data":[{"id":"claude-opus-5","display_name":"Claude Opus 5"},{"id":"claude-x"},{"nope":1}]});
        assert_eq!(
            parse_models(&list),
            vec![
                ModelInfo { id: "claude-opus-5".into(), label: "Claude Opus 5".into() },
                ModelInfo { id: "claude-x".into(), label: "claude-x".into() },
            ]
        );
    }
}
