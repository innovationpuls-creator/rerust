use std::sync::OnceLock;

use regex_lite::Regex;
use rusqlite::{params, Connection};
use serde_json::json;
use uuid::Uuid;

use crate::llm::config::RuntimeConfig;
use crate::llm::server_proxy::{self, ServerLlmParams};

fn character_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\*\*(.{1,8})\*\*(?:\s*(?:（[^）]*）))?\s*[：:]")
            .expect("valid character regex")
    })
}

fn scene_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\*\*场景[：:]\*\*\s*([^\n]+)").expect("valid scene regex"))
}

fn time_of_day_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[·・]\s*(日|夜|晨|黄昏|傍晚|午|晚)").expect("valid time regex"))
}

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn uuid() -> String {
    Uuid::new_v4().to_string()
}

fn extract_json_array(text: &str) -> Option<Vec<serde_json::Value>> {
    let trimmed = text.trim();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if let Some(arr) = v.as_array() {
            return Some(arr.clone());
        }
        if let Some(obj) = v.as_object() {
            for val in obj.values() {
                if let Some(arr) = val.as_array() {
                    if !arr.is_empty() {
                        return Some(arr.clone());
                    }
                }
            }
        }
    }
    if let (Some(start), Some(end)) = (trimmed.find('['), trimmed.rfind(']')) {
        if end >= start {
            let slice = &trimmed[start..=end];
            if let Ok(v) = serde_json::from_str::<Vec<serde_json::Value>>(slice) {
                return Some(v);
            }
        }
    }
    None
}

fn normalize_character(raw: &serde_json::Value) -> serde_json::Value {
    json!({
        "id": uuid(),
        "name": raw.get("name").and_then(|v| v.as_str()).unwrap_or("Unknown"),
        "role": raw.get("role").and_then(|v| v.as_str()).unwrap_or("Unknown"),
        "aliases": raw.get("aliases").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>()).unwrap_or_default(),
        "appearance": raw.get("appearance").and_then(|v| v.as_str()).unwrap_or(""),
        "clothing": raw.get("clothing").and_then(|v| v.as_str()).unwrap_or(""),
        "personality": raw.get("personality").and_then(|v| v.as_str()).unwrap_or(""),
        "colorPalette": raw.get("colorPalette").and_then(|v| v.as_str()).unwrap_or(""),
        "visualAnchor": raw.get("visualAnchor").and_then(|v| v.as_str()).unwrap_or(""),
        "aiPrompt": raw.get("aiPrompt").and_then(|v| v.as_str()).unwrap_or(""),
    })
}

fn normalize_scene(raw: &serde_json::Value) -> serde_json::Value {
    json!({
        "id": uuid(),
        "name": raw.get("name").and_then(|v| v.as_str()).unwrap_or("Unknown"),
        "aliases": raw.get("aliases").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>()).unwrap_or_default(),
        "timeOfDay": raw.get("timeOfDay").and_then(|v| v.as_str()).unwrap_or(""),
        "atmosphere": raw.get("atmosphere").and_then(|v| v.as_str()).unwrap_or(""),
        "materials": raw.get("materials").and_then(|v| v.as_str()).unwrap_or(""),
        "landmarks": raw.get("landmarks").and_then(|v| v.as_str()).unwrap_or(""),
        "colorTemperature": raw.get("colorTemperature").and_then(|v| v.as_str()).unwrap_or(""),
        "visualAnchor": raw.get("visualAnchor").and_then(|v| v.as_str()).unwrap_or(""),
        "aiPrompt": raw.get("aiPrompt").and_then(|v| v.as_str()).unwrap_or(""),
    })
}

fn normalize_prop(raw: &serde_json::Value) -> serde_json::Value {
    json!({
        "id": uuid(),
        "name": raw.get("name").and_then(|v| v.as_str()).unwrap_or("Unknown"),
        "aliases": raw.get("aliases").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>()).unwrap_or_default(),
        "dramaticFunction": raw.get("dramaticFunction").and_then(|v| v.as_str()).unwrap_or(""),
        "form": raw.get("form").and_then(|v| v.as_str()).unwrap_or(""),
        "material": raw.get("material").and_then(|v| v.as_str()).unwrap_or(""),
        "surfaceState": raw.get("surfaceState").and_then(|v| v.as_str()).unwrap_or(""),
        "visualAnchor": raw.get("visualAnchor").and_then(|v| v.as_str()).unwrap_or(""),
        "aiPrompt": raw.get("aiPrompt").and_then(|v| v.as_str()).unwrap_or(""),
    })
}

/// Regex-based character extraction from script text (local fallback).
fn extract_characters_from_script(script_body: &str) -> Vec<serde_json::Value> {
    let mut names: Vec<(String, String)> = Vec::new();
    for cap in character_re().captures_iter(script_body) {
        let name = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("").to_string();
        if name.is_empty() || name.starts_with("场景") || name.starts_with("出场") {
            continue;
        }
        if names.iter().any(|(n, _)| n == &name) {
            continue;
        }
        let pos = cap.get(0).map(|m| m.start()).unwrap_or(0);
        let start = crate::services::ceil_char_boundary(script_body, pos.saturating_sub(100));
        let before = script_body.get(start..pos).unwrap_or("");
        let role = if before.contains("女主") {
            "女主"
        } else if before.contains("男主") {
            "男主"
        } else if before.contains("反派") {
            "反派"
        } else {
            ""
        };
        names.push((name, role.to_string()));
    }
    names
        .into_iter()
        .map(|(name, role)| {
            json!({
                "id": uuid(),
                "name": name,
                "role": role,
                "aliases": [],
                "appearance": "",
                "clothing": "",
                "personality": "",
                "colorPalette": "",
                "visualAnchor": "",
                "aiPrompt": "",
            })
        })
        .collect()
}

/// Regex-based scene extraction from script text (local fallback).
fn extract_scenes_from_script(script_body: &str) -> Vec<serde_json::Value> {
    let mut scenes = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for cap in scene_re().captures_iter(script_body) {
        let raw = cap.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if raw.is_empty() || seen.contains(raw) {
            continue;
        }
        seen.insert(raw.to_string());
        let time_of_day = time_of_day_re()
            .captures(raw)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().to_string())
            .unwrap_or_default();
        scenes.push(json!({
            "id": uuid(),
            "name": raw,
            "aliases": [],
            "timeOfDay": time_of_day,
            "atmosphere": "",
            "materials": "",
            "landmarks": "",
            "colorTemperature": "",
            "visualAnchor": "",
            "aiPrompt": "",
        }));
    }
    scenes
}

fn extract_props_from_script(_script_body: &str) -> Vec<serde_json::Value> {
    vec![]
}

fn try_persist_assets(
    conn: &Connection,
    task_id: &str,
    characters: &[serde_json::Value],
    scenes: &[serde_json::Value],
    props: &[serde_json::Value],
    time: &str,
) -> Result<(), String> {
    conn.execute("DELETE FROM asset_records WHERE task_id = ?1", params![task_id])
        .map_err(|e| format!("清理旧资产记录失败：{}", e))?;
    for c in characters {
        conn.execute(
            "INSERT INTO asset_records (id, task_id, asset_type, asset_data_json, created_at) VALUES (?1, ?2, 'character', ?3, ?4)",
            params![uuid(), task_id, c.to_string(), time],
        )
        .map_err(|e| format!("保存角色资产失败：{}", e))?;
    }
    for s in scenes {
        conn.execute(
            "INSERT INTO asset_records (id, task_id, asset_type, asset_data_json, created_at) VALUES (?1, ?2, 'scene', ?3, ?4)",
            params![uuid(), task_id, s.to_string(), time],
        )
        .map_err(|e| format!("保存场景资产失败：{}", e))?;
    }
    for p in props {
        conn.execute(
            "INSERT INTO asset_records (id, task_id, asset_type, asset_data_json, created_at) VALUES (?1, ?2, 'prop', ?3, ?4)",
            params![uuid(), task_id, p.to_string(), time],
        )
        .map_err(|e| format!("保存道具资产失败：{}", e))?;
    }
    Ok(())
}

/// Try LLM extraction with silent retry.
async fn try_extract_array(
    runtime_config: &RuntimeConfig,
    slug: &str,
    script_body: &str,
) -> Option<Vec<serde_json::Value>> {
    for _attempt in 0..2 {
        let result = server_proxy::request_server_llm(ServerLlmParams {
            runtime_config: RuntimeConfig { ..runtime_config.clone() },
            prompt_slug: slug.to_string(),
            temperature: Some(0.2),
            user_messages: vec![json!({"role": "user", "content": script_body})],
        })
        .await;
        match result {
            Ok(text) => {
                let parsed = extract_json_array(&text);
                if let Some(arr) = parsed {
                    if !arr.is_empty() {
                        return Some(arr);
                    }
                }
            }
            Err(_) => continue,
        }
    }
    None
}

fn load_script_body(conn: &Connection, task_id: &str) -> Result<String, String> {
    let row: Result<(Option<String>,), _> = conn.query_row(
        "SELECT script_body FROM script_outputs WHERE task_id = ?1 ORDER BY created_at DESC LIMIT 1",
        params![task_id],
        |row| Ok((row.get(0)?,)),
    );
    match row {
        Ok((Some(body),)) if !body.trim().is_empty() => Ok(body),
        _ => {
            let task_exists: bool = conn
                .query_row("SELECT 1 FROM script_tasks WHERE id = ?1", params![task_id], |_| Ok(true))
                .unwrap_or(false);
            if !task_exists {
                Err("找不到该任务，请重新选择或重新创建剧本任务。".into())
            } else {
                Err("当前剧本任务还没有正文内容。请先在剧本阶段生成剧本，或使用「导入已有剧本」功能上传剧本后再继续。".into())
            }
        }
    }
}

fn extract_assets_local_fallback(runtime_config: &RuntimeConfig, script_body: &str) -> serde_json::Value {
    let time = now();
    let characters = extract_characters_from_script(script_body);
    let scenes = extract_scenes_from_script(script_body);
    let props = extract_props_from_script(script_body);
    let fallback_used = !characters.is_empty() || !scenes.is_empty();
    let extraction_model = format!(
        "workfisher-asset-extractor-v2 / {} / regex-fallback",
        runtime_config.default_model
    );
    json!({
        "characters": characters,
        "scenes": scenes,
        "props": props,
        "extractedAt": time,
        "extractionModel": extraction_model,
        "fallbackUsed": fallback_used,
    })
}

async fn extract_assets_with_config(
    runtime_config: &RuntimeConfig,
    script_body: &str,
) -> serde_json::Value {
    let time = now();
    let mut fallback_used = false;

    let characters = if let Some(parsed) =
        try_extract_array(runtime_config, "asset_character", script_body).await
    {
        parsed.iter().map(normalize_character).collect()
    } else {
        vec![]
    };
    let characters = if !characters.is_empty() {
        characters
    } else {
        let extracted = extract_characters_from_script(script_body);
        if !extracted.is_empty() {
            fallback_used = true;
        }
        extracted
    };

    let scenes = if let Some(parsed) =
        try_extract_array(runtime_config, "asset_scene", script_body).await
    {
        parsed.iter().map(normalize_scene).collect()
    } else {
        vec![]
    };
    let scenes = if !scenes.is_empty() {
        scenes
    } else {
        let extracted = extract_scenes_from_script(script_body);
        if !extracted.is_empty() {
            fallback_used = true;
        }
        extracted
    };

    let props = if let Some(parsed) =
        try_extract_array(runtime_config, "asset_prop", script_body).await
    {
        parsed.iter().map(normalize_prop).collect()
    } else {
        vec![]
    };
    let props = if !props.is_empty() {
        props
    } else {
        extract_props_from_script(script_body)
    };

    let extraction_model = if fallback_used {
        format!(
            "workfisher-asset-extractor-v2 / {} / regex-fallback",
            runtime_config.default_model
        )
    } else {
        format!("workfisher-asset-extractor-v2 / {}", runtime_config.default_model)
    };

    json!({
        "characters": characters,
        "scenes": scenes,
        "props": props,
        "extractedAt": time,
        "extractionModel": extraction_model,
        "fallbackUsed": fallback_used,
    })
}

/// Prepare asset extraction runtime config and script text before releasing DB locks.
pub fn prepare_asset_extraction(
    conn: &Connection,
    task_id: &str,
) -> Result<(RuntimeConfig, String), String> {
    let runtime_config = crate::services::runtime_config_from_conn(conn);
    let script_body = load_script_body(conn, task_id)?;
    Ok((runtime_config, script_body))
}

/// Execute asset extraction (LLM with regex fallback) without holding a DB lock.
pub fn execute_asset_extraction(
    runtime_config: &RuntimeConfig,
    script_body: &str,
) -> serde_json::Value {
    if runtime_config.api_key.trim().is_empty() || runtime_config.api_base_url.trim().is_empty() {
        return extract_assets_local_fallback(runtime_config, script_body);
    }

    let cfg = runtime_config.clone();
    let body = script_body.to_string();
    crate::services::run_async_opt(async move { extract_assets_with_config(&cfg, &body).await })
        .unwrap_or_else(|| {
            log::warn!("Asset extraction task panicked; using regex fallback");
            extract_assets_local_fallback(runtime_config, script_body)
        })
}

/// Persist previously extracted assets and return the enriched JSON payload.
pub fn save_asset_extraction_result(
    conn: &Connection,
    task_id: &str,
    extracted: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let time = extracted
        .get("extractedAt")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(now);
    let characters = extracted
        .get("characters")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let scenes = extracted
        .get("scenes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let props = extracted
        .get("props")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let extraction_model = extracted
        .get("extractionModel")
        .and_then(|v| v.as_str())
        .unwrap_or("workfisher-asset-extractor-v2")
        .to_string();
    let fallback_used = extracted
        .get("fallbackUsed")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    try_persist_assets(conn, task_id, &characters, &scenes, &props, &time)?;

    Ok(json!({
        "taskId": task_id,
        "characters": characters,
        "scenes": scenes,
        "props": props,
        "extractedAt": time,
        "extractionModel": extraction_model,
        "fallbackUsed": fallback_used,
    }))
}

/// Main entry: run asset extraction (LLM + regex fallback).
pub async fn run_asset_extraction(
    conn: &Connection,
    task_id: &str,
) -> Result<serde_json::Value, String> {
    let (runtime_config, script_body) = prepare_asset_extraction(conn, task_id)?;
    let extracted = extract_assets_with_config(&runtime_config, &script_body).await;
    save_asset_extraction_result(conn, task_id, &extracted)
}

/// Update assets directly (from user edit).
pub fn update_assets(conn: &Connection, task_id: &str, characters: &str, scenes: &str, props: &str) {
    crate::db::crud::update_assets(conn, task_id, characters, scenes, props);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_json_array_variants_and_reversed_brackets() {
        assert!(extract_json_array("").is_none());
        assert!(extract_json_array("]broken[").is_none());
        assert!(extract_json_array(r#"结果：{"characters":[broken}"#).is_none());
        let wrapped = r#"结果：{"characters":[{"name":"林晚"}]}"#;
        assert_eq!(extract_json_array(wrapped).unwrap()[0]["name"], "林晚");
        let pure_obj = r#"{"characters":[{"name":"林晚"}]}"#;
        assert_eq!(extract_json_array(pure_obj).unwrap().len(), 1);
        let prose_arr = r#"以下是角色：[{"name":"沈墨"}] 完成"#;
        assert_eq!(extract_json_array(prose_arr).unwrap()[0]["name"], "沈墨");
    }

    #[test]
    fn extract_characters_utf8_boundary_safe_with_roles() {
        // Long Chinese prefix guarantees pos - 100 lands inside a 3-byte UTF-8 character
        let prefix = "女主林晚静静地站在廊下看着窗外细雨飘落，心中早已下定决心今晚一定要揭开真相。";
        let script = format!(
            "{}**场景：** 旧宅·夜\n**出场：** 若干\n**林晚**（冷笑）：来了吗？\n**林晚**：再说一遍。\n**沈墨**：嗯。",
            prefix
        );
        let chars = extract_characters_from_script(&script);
        assert_eq!(chars.len(), 2);
        assert_eq!(chars[0]["name"], "林晚");
        assert_eq!(chars[1]["name"], "沈墨");
    }

    #[test]
    fn extract_scenes_dedup_and_time_of_day() {
        let script = "**场景：** 码头·夜\n**场景：** 码头·夜\n**场景：** 书房・晨";
        let scenes = extract_scenes_from_script(script);
        assert_eq!(scenes.len(), 2);
        assert_eq!(scenes[0]["timeOfDay"], "夜");
        assert_eq!(scenes[1]["timeOfDay"], "晨");
    }

    #[test]
    fn normalize_defaults() {
        assert_eq!(normalize_character(&json!({}))["name"], "Unknown");
        assert_eq!(normalize_scene(&json!({}))["name"], "Unknown");
        assert_eq!(normalize_prop(&json!({}))["name"], "Unknown");
    }

    #[test]
    fn prepare_execute_save_asset_extraction_roundtrip() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        crate::db::schema::create_tables(&conn).expect("create schema");
        conn.execute(
            "INSERT INTO projects (id, name, module_type, status, created_at, updated_at)
             VALUES ('p1', '测试', 'script', 'active', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .expect("insert project");
        conn.execute(
            "INSERT INTO script_tasks (id, project_id, mode, input_summary, duration, stage, created_at, updated_at)
             VALUES ('t1', 'p1', 'plot', '梗概', '2分钟', 'ready', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            [],
        )
        .expect("insert task");
        conn.execute(
            "INSERT INTO script_outputs (id, task_id, characters_json, plot_outline, script_body, raw_response, created_at)
             VALUES ('o1', 't1', '[]', '', '**场景：** 码头·夜\n**林晚**：走。\n**沈墨**：等等。', '{}', '2026-01-01T00:00:00Z')",
            [],
        )
        .expect("insert output");

        let (cfg, body) = prepare_asset_extraction(&conn, "t1").expect("prepare_asset_extraction");
        let extracted = execute_asset_extraction(&cfg, &body);
        assert_eq!(extracted["fallbackUsed"], true);
        let saved = save_asset_extraction_result(&conn, "t1", &extracted)
            .expect("save_asset_extraction_result");
        assert_eq!(saved["taskId"], "t1");
        assert_eq!(saved["characters"].as_array().unwrap().len(), 2);
        assert_eq!(saved["scenes"].as_array().unwrap().len(), 1);
    }
}
