pub mod config;
pub mod prompts;
pub mod server_proxy;

/// Return a prefix of `s` containing at most `max_chars` Unicode scalar values,
/// always sliced on a valid UTF-8 char boundary (compatible with Rust 1.80+).
pub(crate) fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

#[cfg(test)]
mod tests {
    use super::truncate_chars;

    #[test]
    fn truncate_chars_handles_ascii_and_multibyte_utf8() {
        assert_eq!(truncate_chars("", 10), "");
        assert_eq!(truncate_chars("hello", 0), "");
        assert_eq!(truncate_chars("hello", 3), "hel");
        assert_eq!(truncate_chars("hello", 10), "hello");
        assert_eq!(truncate_chars("你好世界！", 0), "");
        assert_eq!(truncate_chars("你好世界！", 2), "你好");
        assert_eq!(truncate_chars("你好世界！", 5), "你好世界！");
        assert_eq!(truncate_chars("你好世界！", 20), "你好世界！");
        assert_eq!(truncate_chars("a🎬b中c", 3), "a🎬b");
    }
}
