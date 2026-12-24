use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Clone, Serialize, Deserialize)]
pub struct RuntimeConfig {
    pub mode: String,
    pub api_base_url: String,
    pub api_key: String,
    pub default_model: String,
    pub text_mode: String,
    pub image_endpoint: String,
    pub image_key: String,
    pub image_model: String,
    pub review_threshold: u8,
    pub enable_local_save: bool,
}

impl Default for RuntimeConfig {
    fn default() -> Self {
        Self {
            mode: String::new(),
            api_base_url: String::new(),
            api_key: String::new(),
            default_model: "deepseek-reasoner".to_string(),
            text_mode: "openai".to_string(),
            image_endpoint: String::new(),
            image_key: String::new(),
            image_model: String::new(),
            review_threshold: 90,
            enable_local_save: true,
        }
    }
}

impl fmt::Debug for RuntimeConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RuntimeConfig")
            .field("mode", &self.mode)
            .field("api_base_url", &self.api_base_url)
            .field(
                "api_key",
                &if self.api_key.is_empty() {
                    ""
                } else {
                    "[REDACTED]"
                },
            )
            .field("default_model", &self.default_model)
            .field("text_mode", &self.text_mode)
            .field("image_endpoint", &self.image_endpoint)
            .field(
                "image_key",
                &if self.image_key.is_empty() {
                    ""
                } else {
                    "[REDACTED]"
                },
            )
            .field("image_model", &self.image_model)
            .field("review_threshold", &self.review_threshold)
            .field("enable_local_save", &self.enable_local_save)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::RuntimeConfig;

    #[test]
    fn default_config_uses_safe_expected_values() {
        let cfg = RuntimeConfig::default();
        assert_eq!(cfg.default_model, "deepseek-reasoner");
        assert_eq!(cfg.text_mode, "openai");
        assert_eq!(cfg.review_threshold, 90);
        assert!(cfg.enable_local_save);
        assert!(cfg.api_key.is_empty());
        assert!(cfg.image_key.is_empty());
    }

    #[test]
    fn serde_round_trip_preserves_fields() {
        let cfg = RuntimeConfig {
            mode: "custom".to_string(),
            api_base_url: "https://example.com/v1".to_string(),
            api_key: "sk-test-secret".to_string(),
            default_model: "gpt-4o".to_string(),
            text_mode: "anthropic".to_string(),
            image_endpoint: "https://img.example.com".to_string(),
            image_key: "img-secret".to_string(),
            image_model: "flux".to_string(),
            review_threshold: 85,
            enable_local_save: false,
        };
        let json = serde_json::to_string(&cfg).expect("serialize RuntimeConfig");
        let decoded: RuntimeConfig = serde_json::from_str(&json).expect("deserialize RuntimeConfig");
        assert_eq!(decoded.api_base_url, cfg.api_base_url);
        assert_eq!(decoded.api_key, cfg.api_key);
        assert_eq!(decoded.image_key, cfg.image_key);
        assert_eq!(decoded.review_threshold, 85);
        assert!(!decoded.enable_local_save);
    }

    #[test]
    fn debug_redacts_api_and_image_keys() {
        let cfg = RuntimeConfig {
            api_key: "sk-super-secret-value".to_string(),
            image_key: "img-super-secret-value".to_string(),
            ..RuntimeConfig::default()
        };
        let debug_str = format!("{cfg:?}");
        assert!(!debug_str.contains("sk-super-secret-value"));
        assert!(!debug_str.contains("img-super-secret-value"));
        assert!(debug_str.contains("[REDACTED]"));
    }
}
