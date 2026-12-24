pub mod screenplay;
pub mod screenplay_store;
pub mod duration;
pub mod script_generation;
pub mod script_review;
pub mod asset_extraction;
pub mod prompt_generation;
pub mod media_prompts;
pub mod seedance_service;
pub mod seedance_store;

use rusqlite::Connection;

use crate::llm::config::RuntimeConfig;

pub(crate) const DEFAULT_TEXT_MODEL: &str = "deepseek-reasoner";

pub(crate) fn runtime_config_from_conn(conn: &Connection) -> RuntimeConfig {
    let settings = crate::db::crud::get_app_settings(conn);
    let default_model = if settings.text_model.trim().is_empty() {
        DEFAULT_TEXT_MODEL.to_string()
    } else {
        settings.text_model
    };
    RuntimeConfig {
        api_key: settings.text_key,
        api_base_url: settings.text_endpoint,
        default_model,
        text_mode: settings.text_mode,
        mode: "remote-configured".into(),
        image_endpoint: String::new(),
        image_key: String::new(),
        image_model: String::new(),
        review_threshold: settings.review_threshold.clamp(0, 100) as u8,
        enable_local_save: settings.enable_local_save,
    }
}

/// Return a prefix of `s` containing at most `max_chars` Unicode scalar values.
pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

/// Return a suffix of `s` containing at most `max_chars` Unicode scalar values.
pub(crate) fn truncate_tail_chars(s: &str, max_chars: usize) -> &str {
    if max_chars == 0 {
        return "";
    }
    match s.char_indices().rev().nth(max_chars - 1) {
        Some((idx, _)) => &s[idx..],
        None => s,
    }
}

/// Advance `index` forward until it lies on a valid UTF-8 character boundary of `s`.
pub(crate) fn ceil_char_boundary(s: &str, index: usize) -> usize {
    let mut i = index.min(s.len());
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// Run a `Send` future synchronously from a non-async context without panicking on
/// multi-thread Tokio workers, `spawn_blocking` threads, or `current_thread` runtimes.
pub(crate) fn run_async_opt<F>(fut: F) -> Option<F::Output>
where
    F: std::future::Future + Send,
    F::Output: Send,
{
    match tokio::runtime::Handle::try_current() {
        Ok(handle) if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            std::thread::scope(|s| s.spawn(move || handle.block_on(fut)).join()).ok()
        }
        Ok(_) => std::thread::scope(|s| {
            s.spawn(move || tauri::async_runtime::block_on(fut)).join()
        })
        .ok(),
        Err(_) => Some(tauri::async_runtime::block_on(fut)),
    }
}
