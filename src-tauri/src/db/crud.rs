use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use uuid::Uuid;

use crate::services::screenplay::extract_script_from_steps;
use crate::services::screenplay_store;

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn uuid() -> String {
    Uuid::new_v4().to_string()
}

fn run_async<F: Future>(fut: F) -> F::Output {
    match tokio::runtime::Handle::try_current() {
        Ok(h) => tokio::task::block_in_place(|| h.block_on(fut)),
        Err(_) => tauri::async_runtime::block_on(fut),
    }
}

fn default_app_settings() -> AppSettings {
    AppSettings {
        text_endpoint: String::new(),
        text_key: String::new(),
        text_model: "deepseek-reasoner".to_string(),
        text_mode: "openai".to_string(),
        image_endpoint: String::new(),
        image_key: String::new(),
        image_model: String::new(),
        review_threshold: 90,
        enable_local_save: true,
    }
}

fn collect_task_ids(tx: &Transaction<'_>, table: &str, project_id: &str) -> Result<Vec<String>, String> {
    let sql = format!("SELECT id FROM {} WHERE project_id = ?1", table);
    let mut stmt = tx.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![project_id], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row.map_err(|e| e.to_string())?);
    }
    Ok(ids)
}

fn delete_script_task_children(tx: &Transaction<'_>, task_id: &str) -> Result<(), String> {
    for tbl in &[
        "review_records",
        "script_outputs",
        "asset_records",
        "prompt_output_records",
        "seedance_analysis",
        "seedance_units",
        "media_generations",
    ] {
        tx.execute(&format!("DELETE FROM {} WHERE task_id = ?1", tbl), params![task_id])
            .map_err(|e| e.to_string())?;
    }
    tx.execute("DELETE FROM script_tasks WHERE id = ?1", params![task_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn delete_image_task_children(tx: &Transaction<'_>, task_id: &str) -> Result<(), String> {
    tx.execute("DELETE FROM image_review_records WHERE task_id = ?1", params![task_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM image_outputs WHERE task_id = ?1", params![task_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM image_tasks WHERE id = ?1", params![task_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn delete_video_task_children(tx: &Transaction<'_>, task_id: &str) -> Result<(), String> {
    tx.execute("DELETE FROM video_review_records WHERE task_id = ?1", params![task_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM video_outputs WHERE task_id = ?1", params![task_id])
        .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM video_tasks WHERE id = ?1", params![task_id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn insert_asset_entries(
    tx: &Transaction<'_>,
    task_id: &str,
    asset_type: &str,
    raw_json: &str,
    time: &str,
) -> rusqlite::Result<()> {
    let trimmed = raw_json.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(trimmed) {
        for item in items {
            tx.execute(
                "INSERT INTO asset_records (id, task_id, asset_type, asset_data_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![uuid(), task_id, asset_type, item.to_string(), time],
            )?;
        }
    } else {
        tx.execute(
            "INSERT INTO asset_records (id, task_id, asset_type, asset_data_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![uuid(), task_id, asset_type, trimmed, time],
        )?;
    }
    Ok(())
}

// ── App Settings ──

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub text_endpoint: String,
    pub text_key: String,
    pub text_model: String,
    pub text_mode: String,
    pub image_endpoint: String,
    pub image_key: String,
    pub image_model: String,
    pub review_threshold: i32,
    pub enable_local_save: bool,
}

pub fn get_app_settings(conn: &Connection) -> AppSettings {
    let mut stmt = match conn.prepare("SELECT setting_key, setting_value FROM app_settings") {
        Ok(s) => s,
        Err(e) => {
            log::error!("get_app_settings prepare failed: {}", e);
            return default_app_settings();
        }
    };
    let rows: Vec<(String, Option<String>)> = match stmt
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get(1)?)))
    {
        Ok(mapped) => mapped.filter_map(|r| r.ok()).collect(),
        Err(e) => {
            log::error!("get_app_settings query failed: {}", e);
            return default_app_settings();
        }
    };

    let mut map = HashMap::new();
    for (k, v) in &rows {
        if let Some(val) = v {
            map.insert(k.as_str(), val.as_str());
        }
    }

    AppSettings {
        text_endpoint: map.get("textEndpoint").copied().unwrap_or("").to_string(),
        text_key: map.get("textKey").copied().unwrap_or("").to_string(),
        text_model: map
            .get("textModel")
            .copied()
            .unwrap_or("deepseek-reasoner")
            .to_string(),
        text_mode: {
            let mode = map.get("textMode").copied().unwrap_or("openai");
            matches!(mode, "openai" | "gemini" | "anthropic")
                .then(|| mode.to_string())
                .unwrap_or_else(|| "openai".to_string())
        },
        image_endpoint: map.get("imageEndpoint").copied().unwrap_or("").to_string(),
        image_key: map.get("imageKey").copied().unwrap_or("").to_string(),
        image_model: map.get("imageModel").copied().unwrap_or("").to_string(),
        review_threshold: map
            .get("reviewThreshold")
            .and_then(|s| s.parse::<i32>().ok())
            .map(|v| v.clamp(0, 100))
            .unwrap_or(90),
        enable_local_save: map
            .get("enableLocalSave")
            .map(|s| *s == "1")
            .unwrap_or(true),
    }
}

pub fn save_app_settings(conn: &Connection, input: &AppSettings) -> AppSettings {
    let t = now();
    let threshold = input.review_threshold.clamp(0, 100).to_string();
    let pairs: [(&str, &str); 9] = [
        ("textEndpoint", &input.text_endpoint),
        ("textKey", &input.text_key),
        ("textModel", &input.text_model),
        ("textMode", &input.text_mode),
        ("imageEndpoint", &input.image_endpoint),
        ("imageKey", &input.image_key),
        ("imageModel", &input.image_model),
        ("reviewThreshold", &threshold),
        (
            "enableLocalSave",
            if input.enable_local_save { "1" } else { "0" },
        ),
    ];

    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO app_settings (id, setting_key, setting_value, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(setting_key) DO UPDATE SET
                   setting_value = excluded.setting_value,
                   updated_at = excluded.updated_at",
            )?;
            for (key, val) in &pairs {
                stmt.execute(params![key, key, val, &t])?;
            }
        }
        tx.commit()
    })();

    if let Err(e) = res {
        log::error!("save_app_settings failed: {}", e);
    }

    get_app_settings(conn)
}

// ── Database Meta ──

#[derive(Debug, Serialize)]
pub struct DatabaseMeta {
    pub db_path: String,
    pub data_dir: String,
}

// ── Script Drafts ──

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptDraftInput {
    pub mode: String,
    #[serde(alias = "input_summary")]
    pub input_summary: String,
    pub genre: Option<String>,
    pub style: Option<String>,
    pub duration: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptDraftResult {
    pub project_id: String,
    pub task_id: String,
    pub project_name: String,
    pub saved_at: String,
}

fn script_project_name(mode: &str, input_summary: &str) -> String {
    let prefix = match mode {
        "plot" => "剧情描述生成剧本",
        "image" => "图片生成连续性剧本",
        "rewrite" => "剧本优化重生系统",
        _ => "剧本",
    };
    let s = input_summary.trim();
    if s.is_empty() {
        return format!("{}草稿", prefix);
    }
    let truncated: String = s.chars().take(18).collect();
    format!("{} - {}", prefix, truncated)
}

pub fn save_script_draft(conn: &Connection, input: &ScriptDraftInput) -> ScriptDraftResult {
    let project_id = uuid();
    let task_id = uuid();
    let t = now();
    let project_name = script_project_name(&input.mode, &input.input_summary);

    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO projects (id, name, module_type, status, created_at, updated_at)
             VALUES (?1, ?2, 'script', 'draft', ?3, ?4)",
            params![project_id, project_name, t, t],
        )?;
        tx.execute(
            "INSERT INTO script_tasks (id, project_id, mode, input_summary, genre, style, duration, stage, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'idle', ?8, ?9)",
            params![
                task_id,
                project_id,
                input.mode,
                input.input_summary.trim(),
                input.genre.as_deref().unwrap_or_default(),
                input.style.as_deref().unwrap_or_default(),
                input.duration.as_deref().unwrap_or_default(),
                t,
                t,
            ],
        )?;
        tx.commit()
    })();

    if let Err(e) = res {
        log::error!("save_script_draft failed: {}", e);
    }

    ScriptDraftResult {
        project_id,
        task_id,
        project_name,
        saved_at: t,
    }
}

// ── Image / Video Prompt Drafts ──

#[derive(Debug, Deserialize)]
pub struct ImageVideoDraftInput {
    pub mode: String,
    pub source_script: Option<String>,
    pub visual_style: Option<String>,
    pub image_goal: Option<String>,
    pub script_beats: Option<String>,
    pub video_style: Option<String>,
    pub motion_focus: Option<String>,
    pub project_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DraftResult {
    pub project_id: String,
    pub task_id: String,
    pub saved_at: String,
}

pub fn save_image_draft(conn: &Connection, input: &ImageVideoDraftInput) -> DraftResult {
    let project_id = input.project_id.clone().unwrap_or_else(uuid);
    let task_id = uuid();
    let t = now();

    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO projects (id, name, module_type, status, created_at, updated_at)
             VALUES (?1, '图片提示词草稿', 'image', 'draft', ?2, ?3)
             ON CONFLICT(id) DO NOTHING",
            params![project_id, t, t],
        )?;
        tx.execute(
            "INSERT INTO image_tasks (id, project_id, mode, source_script, visual_style, image_goal, stage, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'idle', ?7, ?8)",
            params![
                task_id,
                project_id,
                input.mode,
                input.source_script.as_deref().unwrap_or_default(),
                input.visual_style.as_deref().unwrap_or_default(),
                input.image_goal.as_deref().unwrap_or_default(),
                t,
                t,
            ],
        )?;
        tx.commit()
    })();

    if let Err(e) = res {
        log::error!("save_image_draft failed: {}", e);
    }

    DraftResult {
        project_id,
        task_id,
        saved_at: t,
    }
}

pub fn save_video_draft(conn: &Connection, input: &ImageVideoDraftInput) -> DraftResult {
    let project_id = input.project_id.clone().unwrap_or_else(uuid);
    let task_id = uuid();
    let t = now();

    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO projects (id, name, module_type, status, created_at, updated_at)
             VALUES (?1, '视频提示词草稿', 'video', 'draft', ?2, ?3)
             ON CONFLICT(id) DO NOTHING",
            params![project_id, t, t],
        )?;
        tx.execute(
            "INSERT INTO video_tasks (id, project_id, mode, script_beats, video_style, motion_focus, stage, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'idle', ?7, ?8)",
            params![
                task_id,
                project_id,
                input.mode,
                input.script_beats.as_deref().unwrap_or_default(),
                input.video_style.as_deref().unwrap_or_default(),
                input.motion_focus.as_deref().unwrap_or_default(),
                t,
                t,
            ],
        )?;
        tx.commit()
    })();

    if let Err(e) = res {
        log::error!("save_video_draft failed: {}", e);
    }

    DraftResult {
        project_id,
        task_id,
        saved_at: t,
    }
}

// ── Script Generation ──

#[derive(Debug, Deserialize)]
pub struct ScriptGenerationInput {
    pub mode: String,
    pub duration: Option<String>,
    pub input_summary: String,
    pub style_preset: Option<String>,
    pub genres: Option<String>,
    pub audience: Option<String>,
    pub tone: Option<String>,
    pub ending: Option<String>,
    pub output_mode: Option<String>,
    pub episodes: Option<String>,
    pub custom_style: Option<String>,
    pub existing_project_id: Option<String>,
    pub existing_task_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ScriptSection {
    pub title: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptGenerationResult {
    pub project_id: String,
    pub task_id: String,
    pub stage: String,
    pub generated_at: String,
    pub project_name: String,
    pub sections: Vec<ScriptSection>,
    pub characters: Vec<serde_json::Value>,
}

pub fn fallback_sections(mode: &str) -> Vec<ScriptSection> {
    let text = match mode {
        "image" => "【图片连续性剧本预演】\n系统正在从参考图片中反推人物身份、视觉线索与冲突起点。",
        "rewrite" => "【剧本优化重生系统预演】\n系统将保留原剧情主线，优先压缩冗余、强化冲突、提前爆点。",
        _ => "【剧情描述生成剧本预演】\n系统会围绕重生、背叛、反击三条线组织故事。",
    };
    vec![ScriptSection {
        title: "完整结果文本".into(),
        content: text.into(),
    }]
}

pub fn save_script_generation(
    conn: &Connection,
    input: &ScriptGenerationInput,
    sections: Vec<ScriptSection>,
    characters: Vec<serde_json::Value>,
    raw_response: Option<serde_json::Value>,
) -> ScriptGenerationResult {
    let t = now();
    let project_id = input.existing_project_id.clone().unwrap_or_else(uuid);
    let task_id = input.existing_task_id.clone().unwrap_or_else(uuid);
    let project_name = script_project_name(&input.mode, &input.input_summary);

    let script_body: String = sections
        .iter()
        .map(|s| s.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    let chars_json = serde_json::to_string(&characters).unwrap_or_default();
    let raw = raw_response
        .map(|v| v.to_string())
        .unwrap_or_else(|| serde_json::json!({ "sections": sections }).to_string());

    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO projects (id, name, module_type, status, created_at, updated_at)
             VALUES (?1, ?2, 'script', 'active', ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, status = excluded.status, updated_at = excluded.updated_at",
            params![project_id, project_name, t, t],
        )?;
        tx.execute(
            "INSERT INTO script_tasks (id, project_id, mode, input_summary, genre, style, duration, stage, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, '', '', ?5, 'ready', ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, input_summary = excluded.input_summary, stage = excluded.stage, updated_at = excluded.updated_at",
            params![
                task_id,
                project_id,
                input.mode,
                input.input_summary.trim(),
                input.duration.as_deref().unwrap_or_default(),
                t,
                t,
            ],
        )?;
        tx.execute("DELETE FROM script_outputs WHERE task_id = ?1", params![task_id])?;
        tx.execute(
            "INSERT INTO script_outputs (id, task_id, characters_json, plot_outline, script_body, hook_opening, storyboard_base, raw_response, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![uuid(), task_id, chars_json, script_body, script_body, script_body, script_body, raw, t],
        )?;
        tx.commit()
    })();

    if let Err(e) = res {
        log::error!("save_script_generation failed: {}", e);
    }

    ScriptGenerationResult {
        project_id,
        task_id,
        stage: "ready".into(),
        generated_at: t,
        project_name,
        sections,
        characters,
    }
}

/// Save the latest script text of a task. Returns false when the task does not exist.
/// `raw_response` keeps what the model originally returned.
pub fn update_script_body(conn: &Connection, task_id: &str, new_body: &str) -> Result<bool, String> {
    let t = now();
    (|| -> rusqlite::Result<bool> {
        let tx = conn.unchecked_transaction()?;
        let tasks = tx.execute(
            "UPDATE script_tasks SET updated_at = ?1 WHERE id = ?2",
            params![t, task_id],
        )?;
        if tasks == 0 {
            return Ok(false);
        }
        write_newest_script_body(&tx, task_id, new_body, &t)?;
        tx.commit()?;
        Ok(true)
    })()
    .map_err(|e| format!("保存剧本失败：{}", e))
}

/// Set the text of a task's newest output, or add its first one.
fn write_newest_script_body(
    tx: &Transaction<'_>,
    task_id: &str,
    body: &str,
    created_at: &str,
) -> rusqlite::Result<()> {
    let outputs = tx.execute(
        "UPDATE script_outputs SET script_body = ?1, plot_outline = ?1
         WHERE id = (SELECT id FROM script_outputs WHERE task_id = ?2 ORDER BY created_at DESC LIMIT 1)",
        params![body, task_id],
    )?;
    if outputs == 0 {
        tx.execute(
            "INSERT INTO script_outputs (id, task_id, characters_json, plot_outline, script_body, created_at)
             VALUES (?1, ?2, '[]', ?3, ?3, ?4)",
            params![uuid(), task_id, body, created_at],
        )?;
    }
    Ok(())
}

// ── Import Existing Script ──

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportScriptInput {
    #[serde(alias = "script_body")]
    pub script_body: String,
    #[serde(alias = "input_summary")]
    pub input_summary: Option<String>,
    pub duration: Option<String>,
}

pub fn import_existing_script(conn: &Connection, input: &ImportScriptInput) -> ScriptGenerationResult {
    let t = now();
    let project_id = uuid();
    let task_id = uuid();
    let clean_body = input.script_body.trim().to_string();
    let first_line = clean_body
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("导入剧本")
        .trim()
        .to_string();
    let truncated: String = first_line.chars().take(24).collect();
    let project_name = format!("导入剧本 - {}", truncated);
    let summary: String = input
        .input_summary
        .clone()
        .unwrap_or(first_line)
        .chars()
        .take(200)
        .collect();
    let raw = serde_json::json!({ "sections": [{ "title": "导入的剧本内容", "content": clean_body }] });

    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO projects (id, name, module_type, status, created_at, updated_at) VALUES (?1, ?2, 'script', 'active', ?3, ?4)",
            params![project_id, project_name, t, t],
        )?;
        tx.execute(
            "INSERT INTO script_tasks (id, project_id, mode, input_summary, genre, style, duration, stage, created_at, updated_at)
             VALUES (?1, ?2, 'plot', ?3, '', '', ?4, 'ready', ?5, ?6)",
            params![task_id, project_id, summary, input.duration.as_deref().unwrap_or("2分钟"), t, t],
        )?;
        tx.execute(
            "INSERT INTO script_outputs (id, task_id, characters_json, plot_outline, script_body, hook_opening, storyboard_base, raw_response, created_at)
             VALUES (?1, ?2, '[]', ?3, ?4, ?5, ?6, ?7, ?8)",
            params![uuid(), task_id, clean_body, clean_body, clean_body, clean_body, raw.to_string(), t],
        )?;
        tx.commit()
    })();

    if let Err(e) = res {
        log::error!("import_existing_script failed: {}", e);
    }

    ScriptGenerationResult {
        project_id,
        task_id,
        stage: "ready".into(),
        generated_at: t,
        project_name,
        sections: vec![ScriptSection {
            title: "导入的剧本内容".into(),
            content: clean_body,
        }],
        characters: vec![],
    }
}

// ── Script Tasks History ──

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptTaskSummary {
    pub task_id: String,
    pub project_id: String,
    pub project_name: String,
    pub mode: String,
    pub input_summary: String,
    pub genre: String,
    pub style: String,
    pub duration: String,
    pub stage: String,
    pub updated_at: String,
    pub review_score: Option<i32>,
    pub review_status: Option<String>,
}

pub fn get_recent_script_tasks(conn: &Connection, limit: i64) -> Vec<ScriptTaskSummary> {
    let mut stmt = match conn.prepare(
        "SELECT st.id, st.project_id, p.name, st.mode, st.input_summary, st.genre, st.style, st.duration, st.stage, st.updated_at, rr.score, rr.status
         FROM script_tasks st INNER JOIN projects p ON p.id = st.project_id
         LEFT JOIN review_records rr ON rr.id = (SELECT inner_rr.id FROM review_records inner_rr WHERE inner_rr.task_id = st.id ORDER BY inner_rr.created_at DESC LIMIT 1)
         ORDER BY st.updated_at DESC LIMIT ?1",
    ) {
        Ok(s) => s,
        Err(e) => {
            log::error!("get_recent_script_tasks prepare failed: {}", e);
            return Vec::new();
        }
    };
    let rows = match stmt.query_map(params![limit], |row| {
        Ok(ScriptTaskSummary {
            task_id: row.get(0)?,
            project_id: row.get(1)?,
            project_name: row.get(2)?,
            mode: row.get(3)?,
            input_summary: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
            genre: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
            style: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
            duration: row.get::<_, Option<String>>(7)?.unwrap_or_default(),
            stage: row.get(8)?,
            updated_at: row.get(9)?,
            review_score: row.get(10)?,
            review_status: row.get(11)?,
        })
    }) {
        Ok(r) => r,
        Err(e) => {
            log::error!("get_recent_script_tasks query failed: {}", e);
            return Vec::new();
        }
    };
    rows.filter_map(|r| r.ok()).collect()
}

pub fn get_recent_image_tasks(conn: &Connection, limit: i64) -> Vec<serde_json::Value> {
    let mut stmt = match conn.prepare("SELECT id, project_id, mode, stage, updated_at FROM image_tasks ORDER BY updated_at DESC LIMIT ?1") {
        Ok(s) => s,
        Err(e) => {
            log::error!("get_recent_image_tasks prepare failed: {}", e);
            return Vec::new();
        }
    };
    let rows = match stmt.query_map(params![limit], |row| {
        Ok(serde_json::json!({
            "taskId": row.get::<_, String>(0)?,
            "projectId": row.get::<_, String>(1)?,
            "mode": row.get::<_, String>(2)?,
            "stage": row.get::<_, String>(3)?,
            "updatedAt": row.get::<_, String>(4)?,
        }))
    }) {
        Ok(r) => r,
        Err(e) => {
            log::error!("get_recent_image_tasks query failed: {}", e);
            return Vec::new();
        }
    };
    rows.filter_map(|r| r.ok()).collect()
}

pub fn get_recent_video_tasks(conn: &Connection, limit: i64) -> Vec<serde_json::Value> {
    let mut stmt = match conn.prepare("SELECT id, project_id, mode, stage, updated_at FROM video_tasks ORDER BY updated_at DESC LIMIT ?1") {
        Ok(s) => s,
        Err(e) => {
            log::error!("get_recent_video_tasks prepare failed: {}", e);
            return Vec::new();
        }
    };
    let rows = match stmt.query_map(params![limit], |row| {
        Ok(serde_json::json!({
            "taskId": row.get::<_, String>(0)?,
            "projectId": row.get::<_, String>(1)?,
            "mode": row.get::<_, String>(2)?,
            "stage": row.get::<_, String>(3)?,
            "updatedAt": row.get::<_, String>(4)?,
        }))
    }) {
        Ok(r) => r,
        Err(e) => {
            log::error!("get_recent_video_tasks query failed: {}", e);
            return Vec::new();
        }
    };
    rows.filter_map(|r| r.ok()).collect()
}

// ── Load Script Task ──

fn extract_sections_from_output(output: Option<&serde_json::Value>) -> Vec<serde_json::Value> {
    let Some(out) = output else {
        return Vec::new();
    };
    if let Some(raw_str) = out["rawResponse"].as_str() {
        if let Ok(raw_val) = serde_json::from_str::<serde_json::Value>(raw_str) {
            if let Some(arr) = raw_val["sections"].as_array() {
                if !arr.is_empty() {
                    return arr.clone();
                }
            }
        }
    }
    if let Some(body) = out["scriptBody"].as_str() {
        if !body.trim().is_empty() {
            return vec![serde_json::json!({ "title": "完整结果文本", "content": body })];
        }
    }
    Vec::new()
}

fn extract_characters_from_output(output: Option<&serde_json::Value>) -> Vec<serde_json::Value> {
    output
        .and_then(|o| o["charactersJson"].as_str())
        .and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(s).ok())
        .unwrap_or_default()
}

pub fn load_script_task(conn: &Connection, task_id: &str) -> Option<serde_json::Value> {
    let task = conn
        .query_row(
            "SELECT st.*, p.name as project_name, p.status as project_status FROM script_tasks st JOIN projects p ON p.id = st.project_id WHERE st.id = ?1",
            params![task_id],
            |row| {
                Ok(serde_json::json!({
                    "taskId": row.get::<_, String>("id").ok(),
                    "projectId": row.get::<_, String>("project_id").ok(),
                    "projectName": row.get::<_, String>("project_name").ok(),
                    "mode": row.get::<_, String>("mode").ok(),
                    "inputSummary": row.get::<_, Option<String>>("input_summary").ok().flatten().unwrap_or_default(),
                    "genre": row.get::<_, Option<String>>("genre").ok().flatten().unwrap_or_default(),
                    "style": row.get::<_, Option<String>>("style").ok().flatten().unwrap_or_default(),
                    "duration": row.get::<_, Option<String>>("duration").ok().flatten().unwrap_or_default(),
                    "stage": row.get::<_, String>("stage").ok(),
                    "status": row.get::<_, String>("project_status").ok(),
                    "createdAt": row.get::<_, String>("created_at").ok(),
                    "updatedAt": row.get::<_, String>("updated_at").ok(),
                }))
            },
        )
        .ok()?;

    let outputs: Vec<serde_json::Value> = match conn.prepare("SELECT * FROM script_outputs WHERE task_id = ?1 ORDER BY created_at DESC") {
        Ok(mut stmt) => match stmt.query_map(params![task_id], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>("id").ok(),
                "taskId": row.get::<_, String>("task_id").ok(),
                "charactersJson": row.get::<_, Option<String>>("characters_json").ok().flatten(),
                "plotOutline": row.get::<_, Option<String>>("plot_outline").ok().flatten(),
                "scriptBody": row.get::<_, Option<String>>("script_body").ok().flatten(),
                "hookOpening": row.get::<_, Option<String>>("hook_opening").ok().flatten(),
                "storyboardBase": row.get::<_, Option<String>>("storyboard_base").ok().flatten(),
                "rawResponse": row.get::<_, Option<String>>("raw_response").ok().flatten(),
                "createdAt": row.get::<_, String>("created_at").ok(),
            }))
        }) {
            Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
            Err(e) => {
                log::error!("load_script_task outputs query failed for {}: {}", task_id, e);
                Vec::new()
            }
        },
        Err(e) => {
            log::error!("load_script_task outputs prepare failed for {}: {}", task_id, e);
            Vec::new()
        }
    };

    let review: Option<serde_json::Value> = conn
        .query_row(
            "SELECT * FROM review_records WHERE task_id = ?1 ORDER BY created_at DESC LIMIT 1",
            params![task_id],
            |row| {
                Ok(serde_json::json!({
                    "id": row.get::<_, String>("id").ok(),
                    "taskId": row.get::<_, String>("task_id").ok(),
                    "score": row.get::<_, Option<i32>>("score").ok().flatten(),
                    "status": row.get::<_, String>("status").ok(),
                    "summary": row.get::<_, Option<String>>("summary").ok().flatten(),
                    "issuesJson": row.get::<_, Option<String>>("issues_json").ok().flatten(),
                    "suggestionsJson": row.get::<_, Option<String>>("suggestions_json").ok().flatten(),
                    "dimensionsJson": row.get::<_, Option<String>>("dimensions_json").ok().flatten(),
                    "reviewModel": row.get::<_, Option<String>>("review_model").ok().flatten(),
                    "createdAt": row.get::<_, String>("created_at").ok(),
                }))
            },
        )
        .ok();

    let assets: Vec<serde_json::Value> = match conn.prepare("SELECT * FROM asset_records WHERE task_id = ?1 ORDER BY created_at") {
        Ok(mut stmt) => match stmt.query_map(params![task_id], |row| {
            let data_json = row.get::<_, Option<String>>("asset_data_json").ok().flatten();
            let asset_data = data_json
                .as_deref()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                .unwrap_or(serde_json::Value::Null);
            Ok(serde_json::json!({
                "id": row.get::<_, String>("id").ok(),
                "taskId": row.get::<_, String>("task_id").ok(),
                "assetType": row.get::<_, String>("asset_type").ok(),
                "assetDataJson": data_json,
                "assetData": asset_data,
                "createdAt": row.get::<_, String>("created_at").ok(),
            }))
        }) {
            Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
            Err(e) => {
                log::error!("load_script_task assets query failed for {}: {}", task_id, e);
                Vec::new()
            }
        },
        Err(e) => {
            log::error!("load_script_task assets prepare failed for {}: {}", task_id, e);
            Vec::new()
        }
    };

    let prompt_output: Option<serde_json::Value> = conn
        .query_row(
            "SELECT * FROM prompt_output_records WHERE task_id = ?1 ORDER BY created_at DESC LIMIT 1",
            params![task_id],
            |row| {
                Ok(serde_json::json!({
                    "id": row.get::<_, String>("id").ok(),
                    "taskId": row.get::<_, String>("task_id").ok(),
                    "gridGroupsJson": row.get::<_, Option<String>>("grid_groups_json").ok().flatten(),
                    "seedanceGroupsJson": row.get::<_, Option<String>>("seedance_groups_json").ok().flatten(),
                    "generationModel": row.get::<_, Option<String>>("generation_model").ok().flatten(),
                    "createdAt": row.get::<_, String>("created_at").ok(),
                }))
            },
        )
        .ok();

    let latest_output = outputs.first();
    let sections = extract_sections_from_output(latest_output);
    let characters = extract_characters_from_output(latest_output);
    let generated_at = latest_output
        .and_then(|o| o["createdAt"].as_str())
        .or_else(|| task["updatedAt"].as_str());

    Some(serde_json::json!({
        "taskId": task["taskId"],
        "projectId": task["projectId"],
        "projectName": task["projectName"],
        "mode": task["mode"],
        "inputSummary": task["inputSummary"],
        "genre": task["genre"],
        "style": task["style"],
        "duration": task["duration"],
        "stage": task["stage"],
        "status": task["status"],
        "createdAt": task["createdAt"],
        "updatedAt": task["updatedAt"],
        "generatedAt": generated_at,
        "sections": sections,
        "characters": characters,
        "task": task,
        "outputs": outputs,
        "review": review,
        "assets": assets,
        "promptOutput": prompt_output,
    }))
}

// ── Delete Tasks ──

pub fn delete_script_task(conn: &Connection, task_id: &str) {
    let res = (|| -> Result<(), String> {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        delete_script_task_children(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())
    })();
    if let Err(e) = res {
        log::error!("delete_script_task failed for {}: {}", task_id, e);
    }
}

pub fn delete_image_task(conn: &Connection, task_id: &str) {
    let res = (|| -> Result<(), String> {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        delete_image_task_children(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())
    })();
    if let Err(e) = res {
        log::error!("delete_image_task failed for {}: {}", task_id, e);
    }
}

pub fn delete_video_task(conn: &Connection, task_id: &str) {
    let res = (|| -> Result<(), String> {
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        delete_video_task_children(&tx, task_id)?;
        tx.commit().map_err(|e| e.to_string())
    })();
    if let Err(e) = res {
        log::error!("delete_video_task failed for {}: {}", task_id, e);
    }
}

// ── Projects ──

pub fn get_projects(conn: &Connection) -> Vec<serde_json::Value> {
    let rows: Vec<(String, String, String, String, String)> = match conn
        .prepare("SELECT id, name, module_type, status, updated_at FROM projects ORDER BY updated_at DESC")
    {
        Ok(mut stmt) => match stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        }) {
            Ok(mapped) => mapped.filter_map(|r| r.ok()).collect(),
            Err(e) => {
                log::error!("get_projects query failed: {}", e);
                return Vec::new();
            }
        },
        Err(e) => {
            log::error!("get_projects prepare failed: {}", e);
            return Vec::new();
        }
    };

    if rows.is_empty() {
        return Vec::new();
    }

    let mut tasks_by_project: HashMap<String, Vec<serde_json::Value>> = HashMap::new();

    if let Ok(mut stmt) = conn.prepare(
        "SELECT st.project_id, st.id, st.mode, st.stage, st.updated_at, rr.score, rr.status
         FROM script_tasks st
         LEFT JOIN review_records rr ON rr.id = (
             SELECT inner_rr.id FROM review_records inner_rr
             WHERE inner_rr.task_id = st.id
             ORDER BY inner_rr.created_at DESC LIMIT 1
         )",
    ) {
        if let Ok(mapped) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                serde_json::json!({
                    "taskId": row.get::<_, String>(1).unwrap_or_default(),
                    "moduleType": "script",
                    "mode": row.get::<_, String>(2).unwrap_or_default(),
                    "stage": row.get::<_, String>(3).unwrap_or_default(),
                    "updatedAt": row.get::<_, String>(4).unwrap_or_default(),
                    "reviewScore": row.get::<_, Option<i32>>(5).ok().flatten(),
                    "reviewStatus": row.get::<_, Option<String>>(6).ok().flatten(),
                }),
            ))
        }) {
            for r in mapped.flatten() {
                tasks_by_project.entry(r.0).or_default().push(r.1);
            }
        }
    }

    if let Ok(mut stmt) = conn.prepare("SELECT project_id, id, mode, stage, updated_at FROM image_tasks") {
        if let Ok(mapped) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                serde_json::json!({
                    "taskId": row.get::<_, String>(1).unwrap_or_default(),
                    "moduleType": "image",
                    "mode": row.get::<_, String>(2).unwrap_or_default(),
                    "stage": row.get::<_, String>(3).unwrap_or_default(),
                    "updatedAt": row.get::<_, String>(4).unwrap_or_default(),
                }),
            ))
        }) {
            for r in mapped.flatten() {
                tasks_by_project.entry(r.0).or_default().push(r.1);
            }
        }
    }

    if let Ok(mut stmt) = conn.prepare("SELECT project_id, id, mode, stage, updated_at FROM video_tasks") {
        if let Ok(mapped) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                serde_json::json!({
                    "taskId": row.get::<_, String>(1).unwrap_or_default(),
                    "moduleType": "video",
                    "mode": row.get::<_, String>(2).unwrap_or_default(),
                    "stage": row.get::<_, String>(3).unwrap_or_default(),
                    "updatedAt": row.get::<_, String>(4).unwrap_or_default(),
                }),
            ))
        }) {
            for r in mapped.flatten() {
                tasks_by_project.entry(r.0).or_default().push(r.1);
            }
        }
    }

    let mut projects = Vec::with_capacity(rows.len());
    for (id, name, module_type, status, updated_at) in rows {
        let mut all_tasks = tasks_by_project.remove(&id).unwrap_or_default();
        all_tasks.sort_by(|a, b| {
            b["updatedAt"]
                .as_str()
                .unwrap_or("")
                .cmp(a["updatedAt"].as_str().unwrap_or(""))
        });
        let latest_date = all_tasks
            .first()
            .and_then(|t| t["updatedAt"].as_str())
            .unwrap_or(&updated_at)
            .to_string();

        projects.push(serde_json::json!({
            "projectId": id,
            "projectName": name,
            "moduleType": module_type,
            "status": status,
            "taskCount": all_tasks.len(),
            "latestDate": latest_date,
            "tasks": all_tasks,
        }));
    }
    projects
}

pub fn rename_project(conn: &Connection, project_id: &str, new_name: &str) -> Result<(), String> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        return Err("项目名称不能为空".to_string());
    }
    conn.execute(
        "UPDATE projects SET name = ?1, updated_at = ?2 WHERE id = ?3",
        params![trimmed, now(), project_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_project(conn: &Connection, project_id: &str) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let script_tids = collect_task_ids(&tx, "script_tasks", project_id)?;
    let image_tids = collect_task_ids(&tx, "image_tasks", project_id)?;
    let video_tids = collect_task_ids(&tx, "video_tasks", project_id)?;

    for tid in &script_tids {
        delete_script_task_children(&tx, tid)?;
    }
    for tid in &image_tids {
        delete_image_task_children(&tx, tid)?;
    }
    for tid in &video_tids {
        delete_video_task_children(&tx, tid)?;
    }
    tx.execute("DELETE FROM projects WHERE id = ?1", params![project_id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

// ── Asset Records ──

pub fn get_assets_by_task(conn: &Connection, task_id: &str) -> Vec<serde_json::Value> {
    let mut stmt = match conn.prepare("SELECT id, asset_type, asset_data_json, created_at FROM asset_records WHERE task_id = ?1 ORDER BY created_at") {
        Ok(s) => s,
        Err(e) => {
            log::error!("get_assets_by_task prepare failed for {}: {}", task_id, e);
            return Vec::new();
        }
    };
    let rows = match stmt.query_map(params![task_id], |row| {
        let data_json = row.get::<_, Option<String>>(2).ok().flatten();
        let asset_data = data_json
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .unwrap_or(serde_json::Value::Null);
        Ok(serde_json::json!({
            "id": row.get::<_, String>(0).unwrap_or_default(),
            "assetType": row.get::<_, String>(1).unwrap_or_default(),
            "assetDataJson": data_json,
            "assetData": asset_data,
            "createdAt": row.get::<_, String>(3).unwrap_or_default(),
        }))
    }) {
        Ok(r) => r,
        Err(e) => {
            log::error!("get_assets_by_task query failed for {}: {}", task_id, e);
            return Vec::new();
        }
    };
    rows.filter_map(|r| r.ok()).collect()
}

pub fn update_assets(conn: &Connection, task_id: &str, characters: &str, scenes: &str, props: &str) {
    let t = now();
    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute("DELETE FROM asset_records WHERE task_id = ?1", params![task_id])?;
        for (ty, val) in [("character", characters), ("scene", scenes), ("prop", props)] {
            insert_asset_entries(&tx, task_id, ty, val, &t)?;
        }
        tx.commit()
    })();
    if let Err(e) = res {
        log::error!("update_assets failed for {}: {}", task_id, e);
    }
}

// ── Prompt Output ──

pub fn get_prompt_output_by_task(conn: &Connection, task_id: &str) -> Option<serde_json::Value> {
    conn.query_row(
        "SELECT * FROM prompt_output_records WHERE task_id = ?1 ORDER BY created_at DESC LIMIT 1",
        params![task_id],
        |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>("id").ok(),
                "taskId": row.get::<_, String>("task_id").ok(),
                "gridGroupsJson": row.get::<_, Option<String>>("grid_groups_json").ok().flatten(),
                "seedanceGroupsJson": row.get::<_, Option<String>>("seedance_groups_json").ok().flatten(),
                "generationModel": row.get::<_, Option<String>>("generation_model").ok().flatten(),
                "createdAt": row.get::<_, String>("created_at").ok(),
            }))
        },
    )
    .ok()
}

pub fn update_prompt_output(conn: &Connection, task_id: &str, seedance_groups: &str) {
    if let Err(e) = conn.execute(
        "UPDATE prompt_output_records SET seedance_groups_json = ?1 WHERE task_id = ?2",
        params![seedance_groups, task_id],
    ) {
        log::error!("update_prompt_output failed for {}: {}", task_id, e);
    }
}

// ── Media Prompt Generation & Review ──

fn non_empty_trimmed_str<'a>(val: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    val.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn input_str_or_empty(val: &serde_json::Value, keys: &[&str]) -> String {
    for key in keys {
        if let Some(s) = val.get(*key).and_then(|v| v.as_str()) {
            return s.to_string();
        }
    }
    String::new()
}

fn media_project_name(prefix: &str, text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return format!("{}项目", prefix);
    }
    let truncated: String = trimmed.chars().take(18).collect();
    format!("{} - {}", prefix, truncated)
}

fn format_sections_json(sections_json: &str) -> String {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str::<serde_json::Value>(sections_json)
    else {
        return String::new();
    };

    let mut formatted = Vec::new();
    for item in items {
        let title = item
            .get("title")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .unwrap_or("");
        let content_text = item
            .get("content")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("");
        let lines_text = item
            .get("lines")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::trim))
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();

        let body = match (content_text.is_empty(), lines_text.is_empty()) {
            (true, true) => String::new(),
            (false, true) => content_text.to_string(),
            (true, false) => lines_text,
            (false, false) => {
                if content_text.contains(&lines_text) {
                    content_text.to_string()
                } else {
                    format!("{}\n{}", content_text, lines_text)
                }
            }
        };

        if title.is_empty() && body.is_empty() {
            continue;
        }
        if !title.is_empty() && !body.is_empty() {
            formatted.push(format!("【{}】\n{}", title, body));
        } else if !body.is_empty() {
            formatted.push(body);
        } else {
            formatted.push(title.to_string());
        }
    }

    formatted.join("\n\n")
}

struct MediaTaskSpec {
    module_type: &'static str,
    task_table: &'static str,
    output_table: &'static str,
    col_primary: &'static str,
    col_style: &'static str,
    col_focus: &'static str,
    project_prefix: &'static str,
    primary_keys: &'static [&'static str],
    style_keys: &'static [&'static str],
    focus_keys: &'static [&'static str],
}

const IMAGE_TASK_SPEC: MediaTaskSpec = MediaTaskSpec {
    module_type: "image",
    task_table: "image_tasks",
    output_table: "image_outputs",
    col_primary: "source_script",
    col_style: "visual_style",
    col_focus: "image_goal",
    project_prefix: "图片提示词",
    primary_keys: &["sourceScript", "source_script"],
    style_keys: &["visualStyle", "visual_style"],
    focus_keys: &["imageGoal", "image_goal"],
};

const VIDEO_TASK_SPEC: MediaTaskSpec = MediaTaskSpec {
    module_type: "video",
    task_table: "video_tasks",
    output_table: "video_outputs",
    col_primary: "script_beats",
    col_style: "video_style",
    col_focus: "motion_focus",
    project_prefix: "视频提示词",
    primary_keys: &["scriptBeats", "script_beats"],
    style_keys: &["videoStyle", "video_style"],
    focus_keys: &["motionFocus", "motion_focus"],
};

fn save_media_generation_result(
    conn: &Connection,
    spec: &MediaTaskSpec,
    input: &serde_json::Value,
    sections: &[serde_json::Value],
    raw_response: &str,
) -> Result<serde_json::Value, String> {
    let t = now();
    let existing_task_id = non_empty_trimmed_str(input, "existingTaskId")
        .or_else(|| non_empty_trimmed_str(input, "existing_task_id"))
        .or_else(|| non_empty_trimmed_str(input, "taskId"));
    let existing_project_id = non_empty_trimmed_str(input, "existingProjectId")
        .or_else(|| non_empty_trimmed_str(input, "existing_project_id"))
        .or_else(|| non_empty_trimmed_str(input, "projectId"));

    let provided_mode = non_empty_trimmed_str(input, "mode").unwrap_or("");
    let primary_val = input_str_or_empty(input, spec.primary_keys);
    let style_val = input_str_or_empty(input, spec.style_keys);
    let focus_val = input_str_or_empty(input, spec.focus_keys);
    let sections_json = serde_json::to_string(sections).map_err(|e| e.to_string())?;
    let project_name = media_project_name(spec.project_prefix, &primary_val);

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;

    let task_id = existing_task_id.map(String::from).unwrap_or_else(uuid);
    let project_id = if let Some(pid) = existing_project_id {
        pid.to_string()
    } else if let Some(tid) = existing_task_id {
        tx.query_row(
            &format!("SELECT project_id FROM {} WHERE id = ?1", spec.task_table),
            params![tid],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .unwrap_or_else(uuid)
    } else {
        uuid()
    };

    tx.execute(
        "INSERT INTO projects (id, name, module_type, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, 'active', ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET status = 'active', updated_at = excluded.updated_at",
        params![project_id, project_name, spec.module_type, t, t],
    )
    .map_err(|e| e.to_string())?;

    tx.execute(
        &format!(
            "INSERT INTO {tbl} (id, project_id, mode, {c1}, {c2}, {c3}, stage, created_at, updated_at)
             VALUES (?1, ?2, CASE WHEN ?3 != '' THEN ?3 ELSE 'default' END, ?4, ?5, ?6, 'ready', ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
               mode = CASE WHEN ?3 != '' THEN ?3 ELSE {tbl}.mode END,
               {c1} = CASE WHEN excluded.{c1} != '' THEN excluded.{c1} ELSE {tbl}.{c1} END,
               {c2} = CASE WHEN excluded.{c2} != '' THEN excluded.{c2} ELSE {tbl}.{c2} END,
               {c3} = CASE WHEN excluded.{c3} != '' THEN excluded.{c3} ELSE {tbl}.{c3} END,
               stage = 'ready',
               updated_at = excluded.updated_at",
            tbl = spec.task_table,
            c1 = spec.col_primary,
            c2 = spec.col_style,
            c3 = spec.col_focus,
        ),
        params![
            task_id,
            project_id,
            provided_mode,
            primary_val,
            style_val,
            focus_val,
            t,
            t
        ],
    )
    .map_err(|e| e.to_string())?;

    tx.execute(
        &format!(
            "INSERT INTO {} (id, task_id, sections_json, raw_response, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            spec.output_table
        ),
        params![uuid(), task_id, sections_json, raw_response, t],
    )
    .map_err(|e| e.to_string())?;

    tx.commit().map_err(|e| e.to_string())?;

    Ok(serde_json::json!({
        "projectId": project_id,
        "taskId": task_id,
        "sections": sections,
        "generatedAt": t,
    }))
}

pub fn save_image_generation_result(
    conn: &rusqlite::Connection,
    input: &serde_json::Value,
    sections: &[serde_json::Value],
    raw_response: &str,
) -> Result<serde_json::Value, String> {
    save_media_generation_result(conn, &IMAGE_TASK_SPEC, input, sections, raw_response)
}

pub fn save_video_generation_result(
    conn: &rusqlite::Connection,
    input: &serde_json::Value,
    sections: &[serde_json::Value],
    raw_response: &str,
) -> Result<serde_json::Value, String> {
    save_media_generation_result(conn, &VIDEO_TASK_SPEC, input, sections, raw_response)
}

fn load_media_task_content(
    conn: &Connection,
    task_id: &str,
    output_table: &'static str,
    task_table: &'static str,
    fallback_col: &'static str,
    label: &'static str,
) -> Result<String, String> {
    let tid = task_id.trim();
    if tid.is_empty() {
        return Err(format!("{}任务 ID 不能为空", label));
    }

    let latest_sections_json: Option<String> = conn
        .query_row(
            &format!(
                "SELECT sections_json FROM {} WHERE task_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
                output_table
            ),
            params![tid],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten();

    if let Some(ref raw_sections) = latest_sections_json {
        let formatted = format_sections_json(raw_sections);
        if !formatted.trim().is_empty() {
            return Ok(formatted);
        }
    }

    let fallback: Option<String> = conn
        .query_row(
            &format!("SELECT {} FROM {} WHERE id = ?1", fallback_col, task_table),
            params![tid],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten();

    if let Some(text) = fallback.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        return Ok(text);
    }

    Err(format!("未找到{}任务 {} 的可审核内容", label, tid))
}

pub fn load_image_task_content(
    conn: &rusqlite::Connection,
    task_id: &str,
) -> Result<String, String> {
    load_media_task_content(
        conn,
        task_id,
        "image_outputs",
        "image_tasks",
        "source_script",
        "图片",
    )
}

pub fn load_video_task_content(
    conn: &rusqlite::Connection,
    task_id: &str,
) -> Result<String, String> {
    load_media_task_content(
        conn,
        task_id,
        "video_outputs",
        "video_tasks",
        "script_beats",
        "视频",
    )
}

fn save_media_review_result(
    conn: &Connection,
    review_table: &'static str,
    label: &'static str,
    task_id: &str,
    review: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let tid = task_id.trim();
    if tid.is_empty() {
        return Err(format!("{}任务 ID 不能为空", label));
    }

    let score: i64 = review
        .get("score")
        .and_then(|v| {
            v.as_i64()
                .or_else(|| {
                    v.as_f64()
                        .filter(|f| f.is_finite())
                        .map(|f| f.round() as i64)
                })
                .or_else(|| {
                    v.as_str().and_then(|s| {
                        s.trim()
                            .parse::<f64>()
                            .ok()
                            .filter(|f| f.is_finite())
                            .map(|f| f.round() as i64)
                    })
                })
        })
        .unwrap_or(0)
        .clamp(0, 100);

    let status = match review
        .get("status")
        .and_then(|v| v.as_str())
        .map(str::trim)
    {
        Some("passed") => "passed",
        Some("failed") => "failed",
        Some(other) if other.eq_ignore_ascii_case("pass") => "passed",
        Some(other) if other.eq_ignore_ascii_case("fail") => "failed",
        _ => {
            if score >= 80 {
                "passed"
            } else {
                "failed"
            }
        }
    };

    let default_summary = if status == "passed" {
        "审核通过"
    } else {
        "审核未通过"
    };
    let summary = review
        .get("summary")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(default_summary);

    let empty_arr = serde_json::Value::Array(Vec::new());
    let issues_json = serde_json::to_string(review.get("issues").unwrap_or(&empty_arr))
        .unwrap_or_else(|_| "[]".to_string());
    let suggestions_json = serde_json::to_string(review.get("suggestions").unwrap_or(&empty_arr))
        .unwrap_or_else(|_| "[]".to_string());
    let review_model = review
        .get("reviewModel")
        .or_else(|| review.get("model"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let created_at = non_empty_trimmed_str(review, "createdAt")
        .map(String::from)
        .unwrap_or_else(now);

    conn.execute(
        &format!(
            "INSERT INTO {} (id, task_id, score, status, summary, issues_json, suggestions_json, review_model, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            review_table
        ),
        params![
            uuid(),
            tid,
            score,
            status,
            summary,
            issues_json,
            suggestions_json,
            review_model,
            created_at,
        ],
    )
    .map_err(|e| e.to_string())?;

    let mut out = if review.is_object() {
        review.clone()
    } else {
        serde_json::json!({})
    };
    if let Some(obj) = out.as_object_mut() {
        obj.insert("score".to_string(), serde_json::json!(score));
        obj.insert("status".to_string(), serde_json::json!(status));
        obj.insert("summary".to_string(), serde_json::json!(summary));
        obj.insert("createdAt".to_string(), serde_json::json!(created_at));
    }

    Ok(out)
}

pub fn save_image_review_result(
    conn: &rusqlite::Connection,
    task_id: &str,
    review: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    save_media_review_result(conn, "image_review_records", "图片", task_id, review)
}

pub fn save_video_review_result(
    conn: &rusqlite::Connection,
    task_id: &str,
    review: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    save_media_review_result(conn, "video_review_records", "视频", task_id, review)
}

// ── Authentication ──

const AUTH_HASH_ROUNDS: u32 = 60_000;

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= usize::from(x ^ y);
    }
    diff == 0
}

fn legacy_hash_password(password: &str, salt: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(salt.as_bytes());
    hasher.update(password.as_bytes());
    hex::encode(hasher.finalize())
}

fn hash_password_v2_rounds(password: &str, salt: &str, rounds: u32) -> String {
    let rounds = rounds.max(1);
    let mut hasher = Sha256::new();
    hasher.update(salt.as_bytes());
    hasher.update(password.as_bytes());
    let mut digest = hasher.finalize();
    for _ in 1..rounds {
        let mut next = Sha256::new();
        next.update(digest);
        next.update(salt.as_bytes());
        digest = next.finalize();
    }
    format!("v2:{}:{}", rounds, hex::encode(digest))
}

fn hash_password_v2(password: &str, salt: &str) -> String {
    hash_password_v2_rounds(password, salt, AUTH_HASH_ROUNDS)
}

/// Returns `(password_matches, needs_rehash_upgrade)`.
fn verify_password(password: &str, salt: &str, stored_hash: &str) -> (bool, bool) {
    if let Some(rest) = stored_hash.strip_prefix("v2:") {
        let mut parts = rest.splitn(2, ':');
        let rounds_str = parts.next().unwrap_or("");
        let expected_hex = parts.next().unwrap_or("");
        let Ok(rounds) = rounds_str.parse::<u32>() else {
            return (false, false);
        };
        if rounds == 0 || expected_hex.is_empty() {
            return (false, false);
        }
        let computed = hash_password_v2_rounds(password, salt, rounds);
        let ok = ct_eq(computed.as_bytes(), stored_hash.as_bytes());
        let needs_upgrade = ok && rounds < AUTH_HASH_ROUNDS;
        (ok, needs_upgrade)
    } else {
        let computed = legacy_hash_password(password, salt);
        let ok = ct_eq(computed.as_bytes(), stored_hash.as_bytes());
        (ok, ok)
    }
}

fn generate_auth_token() -> String {
    let mut bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut bytes);
    hex::encode(bytes)
}

fn auth_timestamps() -> (String, String, String) {
    let current = chrono::Utc::now();
    let updated_at = current.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
    let token_expires_at = (current + chrono::Duration::hours(24))
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string();
    let refresh_expires_at = (current + chrono::Duration::days(30))
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string();
    (updated_at, token_expires_at, refresh_expires_at)
}

/// Legacy rows migrated from older schemas may have NULL/empty expiry timestamps;
/// accept those for one-time validation/rotation while rejecting any non-empty
/// expired or malformed timestamp.
fn is_timestamp_expired_allow_legacy(expires_at: Option<&str>) -> bool {
    let Some(raw) = expires_at.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    match chrono::DateTime::parse_from_rfc3339(raw) {
        Ok(dt) => dt.with_timezone(&chrono::Utc) <= chrono::Utc::now(),
        Err(_) => true,
    }
}

fn validate_username(username: &str) -> Result<&str, &'static str> {
    let trimmed = username.trim();
    let len = trimmed.chars().count();
    if !(1..=64).contains(&len) {
        return Err("用户名长度需为 1-64 个字符");
    }
    if trimmed.chars().any(char::is_control) {
        return Err("用户名不能包含控制字符");
    }
    Ok(trimmed)
}

fn validate_password(password: &str) -> Result<(), &'static str> {
    if password.chars().count() < 6 {
        return Err("密码长度不能少于 6 位");
    }
    Ok(())
}

fn is_valid_email_format(email: &str) -> bool {
    if email.len() > 254 {
        return false;
    }
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return false;
    }
    if email.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some((host, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !host.is_empty() && !host.starts_with('.') && !host.ends_with('.') && tld.len() >= 2
}

fn validate_optional_email(email: &str) -> Result<&str, &'static str> {
    let trimmed = email.trim();
    if trimmed.is_empty() {
        return Ok("");
    }
    if !is_valid_email_format(trimmed) {
        return Err("邮箱格式不正确");
    }
    Ok(trimmed)
}

fn mask_email(email: &str) -> String {
    let trimmed = email.trim();
    let Some((local, domain)) = trimmed.split_once('@') else {
        return String::new();
    };
    let chars: Vec<char> = local.chars().collect();
    let visible = match chars.len() {
        0 => return String::new(),
        1 | 2 => 1,
        _ => 2,
    };
    let prefix: String = chars.into_iter().take(visible).collect();
    format!("{}***@{}", prefix, domain)
}

fn auth_user_json(id: i64, username: &str, email: &str) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "username": username,
        "email": email,
    })
}

pub fn auth_login(
    conn: &rusqlite::Connection,
    identifier: &str,
    password: &str,
) -> serde_json::Value {
    let identifier = identifier.trim();
    if identifier.is_empty() || identifier.chars().any(char::is_control) {
        return serde_json::json!({ "error": "请输入用户名或邮箱" });
    }
    if password.is_empty() {
        return serde_json::json!({ "error": "请输入密码" });
    }

    let row: Option<(i64, String, String, String, String)> = conn
        .query_row(
            "SELECT id, username, email, password_hash, salt
             FROM users
             WHERE username = ?1 OR (email != '' AND LOWER(email) = LOWER(?1))
             ORDER BY CASE WHEN username = ?1 THEN 0 ELSE 1 END
             LIMIT 1",
            params![identifier],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .ok();

    let Some((user_id, username, email, stored_hash, salt)) = row else {
        return serde_json::json!({ "error": "用户名或密码错误" });
    };

    let (ok, needs_upgrade) = verify_password(password, &salt, &stored_hash);
    if !ok {
        return serde_json::json!({ "error": "用户名或密码错误" });
    }

    let token = generate_auth_token();
    let refresh_token = generate_auth_token();
    let (updated_at, token_expires_at, refresh_expires_at) = auth_timestamps();

    let update_res = if needs_upgrade {
        let upgraded_hash = hash_password_v2(password, &salt);
        conn.execute(
            "UPDATE users
             SET password_hash = ?1, token = ?2, refresh_token = ?3,
                 token_expires_at = ?4, refresh_expires_at = ?5, updated_at = ?6
             WHERE id = ?7",
            params![
                upgraded_hash,
                token,
                refresh_token,
                token_expires_at,
                refresh_expires_at,
                updated_at,
                user_id,
            ],
        )
    } else {
        conn.execute(
            "UPDATE users
             SET token = ?1, refresh_token = ?2,
                 token_expires_at = ?3, refresh_expires_at = ?4, updated_at = ?5
             WHERE id = ?6",
            params![
                token,
                refresh_token,
                token_expires_at,
                refresh_expires_at,
                updated_at,
                user_id,
            ],
        )
    };

    if let Err(e) = update_res {
        log::error!("auth_login update failed for user {}: {}", user_id, e);
        return serde_json::json!({ "error": "登录失败，请稍后重试" });
    }

    serde_json::json!({
        "token": token,
        "refreshToken": refresh_token,
        "user": auth_user_json(user_id, &username, &email),
    })
}

pub fn auth_register(
    conn: &rusqlite::Connection,
    username: &str,
    password: &str,
    email: &str,
) -> serde_json::Value {
    let username = match validate_username(username) {
        Ok(u) => u,
        Err(msg) => return serde_json::json!({ "error": msg }),
    };
    if let Err(msg) = validate_password(password) {
        return serde_json::json!({ "error": msg });
    }
    let email = match validate_optional_email(email) {
        Ok(e) => e,
        Err(msg) => return serde_json::json!({ "error": msg }),
    };

    let username_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM users WHERE username = ?1",
            params![username],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if username_exists > 0 {
        return serde_json::json!({ "error": "用户名已被注册" });
    }

    if !email.is_empty() {
        let email_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM users WHERE email != '' AND LOWER(email) = LOWER(?1)",
                params![email],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if email_exists > 0 {
            return serde_json::json!({ "error": "该邮箱已被注册" });
        }
    }

    let salt = generate_auth_token();
    let hash = hash_password_v2(password, &salt);
    let token = generate_auth_token();
    let refresh_token = generate_auth_token();
    let (updated_at, token_expires_at, refresh_expires_at) = auth_timestamps();

    let res = conn.execute(
        "INSERT INTO users (username, email, password_hash, salt, token, refresh_token, token_expires_at, refresh_expires_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            username,
            email,
            hash,
            salt,
            token,
            refresh_token,
            token_expires_at,
            refresh_expires_at,
            updated_at,
        ],
    );

    match res {
        Ok(_) => {
            let user_id = conn.last_insert_rowid();
            serde_json::json!({
                "token": token,
                "refreshToken": refresh_token,
                "user": auth_user_json(user_id, username, email),
            })
        }
        Err(rusqlite::Error::SqliteFailure(err, _))
            if err.code == rusqlite::ErrorCode::ConstraintViolation =>
        {
            serde_json::json!({ "error": "用户名已被注册" })
        }
        Err(e) => {
            log::error!("auth_register failed: {}", e);
            serde_json::json!({ "error": "注册失败，请稍后重试" })
        }
    }
}

pub fn auth_refresh(conn: &rusqlite::Connection, refresh_token: &str) -> serde_json::Value {
    let refresh_token = refresh_token.trim();
    if refresh_token.is_empty() {
        return serde_json::json!({ "error": "refresh token 不能为空" });
    }

    let row: Option<(i64, String, String, Option<String>)> = conn
        .query_row(
            "SELECT id, username, email, refresh_expires_at FROM users WHERE refresh_token = ?1",
            params![refresh_token],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .ok();

    let Some((user_id, username, email, refresh_expires_at)) = row else {
        return serde_json::json!({ "error": "refresh token 无效" });
    };

    if is_timestamp_expired_allow_legacy(refresh_expires_at.as_deref()) {
        return serde_json::json!({ "error": "refresh token 已过期，请重新登录" });
    }

    let new_token = generate_auth_token();
    let new_refresh_token = generate_auth_token();
    let (updated_at, token_expires_at, new_refresh_expires_at) = auth_timestamps();

    match conn.execute(
        "UPDATE users
         SET token = ?1, refresh_token = ?2,
             token_expires_at = ?3, refresh_expires_at = ?4, updated_at = ?5
         WHERE id = ?6 AND refresh_token = ?7",
        params![
            new_token,
            new_refresh_token,
            token_expires_at,
            new_refresh_expires_at,
            updated_at,
            user_id,
            refresh_token,
        ],
    ) {
        Ok(1) => serde_json::json!({
            "token": new_token,
            "refreshToken": new_refresh_token,
            "user": auth_user_json(user_id, &username, &email),
        }),
        Ok(_) => serde_json::json!({ "error": "refresh token 无效" }),
        Err(e) => {
            log::error!("auth_refresh failed for user {}: {}", user_id, e);
            serde_json::json!({ "error": "刷新令牌失败，请重新登录" })
        }
    }
}

pub fn auth_get_current_user(conn: &rusqlite::Connection, token: &str) -> serde_json::Value {
    let token = token.trim();
    if token.is_empty() {
        return serde_json::json!({ "error": "未登录或令牌为空" });
    }

    let row: Option<(i64, String, String, String, Option<String>)> = conn
        .query_row(
            "SELECT id, username, email, created_at, token_expires_at
             FROM users
             WHERE token = ?1",
            params![token],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .ok();

    let Some((user_id, username, email, created_at, token_expires_at)) = row else {
        return serde_json::json!({ "error": "登录状态无效，请重新登录" });
    };

    if is_timestamp_expired_allow_legacy(token_expires_at.as_deref()) {
        return serde_json::json!({ "error": "登录已过期，请重新登录" });
    }

    serde_json::json!({
        "user": {
            "id": user_id,
            "username": username,
            "email": email,
            "createdAt": created_at,
        }
    })
}

pub fn auth_logout(
    conn: &rusqlite::Connection,
    token: &str,
    refresh_token: &str,
) -> serde_json::Value {
    let token = token.trim();
    let refresh_token = refresh_token.trim();

    if !token.is_empty() || !refresh_token.is_empty() {
        let updated_at = now();
        let res = match (!token.is_empty(), !refresh_token.is_empty()) {
            (true, true) => conn.execute(
                "UPDATE users
                 SET token = NULL, refresh_token = NULL,
                     token_expires_at = NULL, refresh_expires_at = NULL,
                     updated_at = ?1
                 WHERE token = ?2 OR refresh_token = ?3",
                params![updated_at, token, refresh_token],
            ),
            (true, false) => conn.execute(
                "UPDATE users
                 SET token = NULL, refresh_token = NULL,
                     token_expires_at = NULL, refresh_expires_at = NULL,
                     updated_at = ?1
                 WHERE token = ?2",
                params![updated_at, token],
            ),
            (false, true) => conn.execute(
                "UPDATE users
                 SET token = NULL, refresh_token = NULL,
                     token_expires_at = NULL, refresh_expires_at = NULL,
                     updated_at = ?1
                 WHERE refresh_token = ?2",
                params![updated_at, refresh_token],
            ),
            (false, false) => Ok(0),
        };
        if let Err(e) = res {
            log::error!("auth_logout failed: {}", e);
        }
    }

    serde_json::json!({ "success": true })
}

pub fn auth_change_password(
    conn: &rusqlite::Connection,
    token: &str,
    current_password: &str,
    new_password: &str,
) -> serde_json::Value {
    let token = token.trim();
    if token.is_empty() {
        return serde_json::json!({ "error": "未登录或令牌为空" });
    }

    let row: Option<(i64, String, String, String, String, Option<String>)> = conn
        .query_row(
            "SELECT id, username, email, password_hash, salt, token_expires_at
             FROM users
             WHERE token = ?1",
            params![token],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )
        .ok();

    let Some((user_id, username, email, stored_hash, salt, token_expires_at)) = row else {
        return serde_json::json!({ "error": "登录状态无效，请重新登录" });
    };

    if is_timestamp_expired_allow_legacy(token_expires_at.as_deref()) {
        return serde_json::json!({ "error": "登录已过期，请重新登录" });
    }

    let (ok, _) = verify_password(current_password, &salt, &stored_hash);
    if !ok {
        return serde_json::json!({ "error": "当前密码错误" });
    }

    if let Err(msg) = validate_password(new_password) {
        return serde_json::json!({ "error": msg });
    }

    let new_salt = generate_auth_token();
    let new_hash = hash_password_v2(new_password, &new_salt);
    let new_token = generate_auth_token();
    let new_refresh_token = generate_auth_token();
    let (updated_at, token_expires_at, refresh_expires_at) = auth_timestamps();

    match conn.execute(
        "UPDATE users
         SET password_hash = ?1, salt = ?2, token = ?3, refresh_token = ?4,
             token_expires_at = ?5, refresh_expires_at = ?6, updated_at = ?7
         WHERE id = ?8 AND token = ?9",
        params![
            new_hash,
            new_salt,
            new_token,
            new_refresh_token,
            token_expires_at,
            refresh_expires_at,
            updated_at,
            user_id,
            token,
        ],
    ) {
        Ok(1) => serde_json::json!({
            "success": true,
            "token": new_token,
            "refreshToken": new_refresh_token,
            "user": auth_user_json(user_id, &username, &email),
        }),
        Ok(_) => serde_json::json!({ "error": "登录状态无效，请重新登录" }),
        Err(e) => {
            log::error!("auth_change_password failed for user {}: {}", user_id, e);
            serde_json::json!({ "error": "修改密码失败，请稍后重试" })
        }
    }
}

pub fn auth_reset_password(
    conn: &rusqlite::Connection,
    username: &str,
    email: &str,
    new_password: &str,
) -> serde_json::Value {
    let input_user = username.trim();
    let input_email = email.trim();

    if input_user.is_empty() && input_email.is_empty() {
        return serde_json::json!({ "error": "请输入用户名或注册邮箱" });
    }
    if let Err(msg) = validate_password(new_password) {
        return serde_json::json!({ "error": msg });
    }

    let mut row: Option<(i64, String, String)> = if !input_user.is_empty() {
        conn.query_row(
            "SELECT id, username, email FROM users WHERE username = ?1",
            params![input_user],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    } else {
        None
    };

    if row.is_none() && input_user.contains('@') {
        row = conn
            .query_row(
                "SELECT id, username, email FROM users WHERE email != '' AND LOWER(email) = LOWER(?1)",
                params![input_user],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
    }

    if row.is_none() && input_user.is_empty() && !input_email.is_empty() {
        row = conn
            .query_row(
                "SELECT id, username, email FROM users WHERE email != '' AND LOWER(email) = LOWER(?1)",
                params![input_email],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .ok();
    }

    let Some((user_id, stored_username, stored_email)) = row else {
        return serde_json::json!({ "error": "未找到匹配的本地账号" });
    };

    let expected_email = stored_email.trim();
    if !expected_email.is_empty()
        && (input_email.is_empty() || !expected_email.eq_ignore_ascii_case(input_email))
    {
        return serde_json::json!({ "error": "注册邮箱不匹配，无法重置密码" });
    }

    let new_salt = generate_auth_token();
    let new_hash = hash_password_v2(new_password, &new_salt);
    let new_token = generate_auth_token();
    let new_refresh_token = generate_auth_token();
    let (updated_at, token_expires_at, refresh_expires_at) = auth_timestamps();

    match conn.execute(
        "UPDATE users
         SET password_hash = ?1, salt = ?2, token = ?3, refresh_token = ?4,
             token_expires_at = ?5, refresh_expires_at = ?6, updated_at = ?7
         WHERE id = ?8",
        params![
            new_hash,
            new_salt,
            new_token,
            new_refresh_token,
            token_expires_at,
            refresh_expires_at,
            updated_at,
            user_id,
        ],
    ) {
        Ok(1) => serde_json::json!({
            "success": true,
            "token": new_token,
            "refreshToken": new_refresh_token,
            "user": auth_user_json(user_id, &stored_username, &stored_email),
        }),
        Ok(_) => serde_json::json!({ "error": "未找到匹配的本地账号" }),
        Err(e) => {
            log::error!("auth_reset_password failed for user {}: {}", user_id, e);
            serde_json::json!({ "error": "重置密码失败，请稍后重试" })
        }
    }
}

pub fn auth_list_local_accounts(conn: &rusqlite::Connection) -> Vec<serde_json::Value> {
    let mut stmt = match conn.prepare(
        "SELECT username, email FROM users ORDER BY updated_at DESC, id DESC",
    ) {
        Ok(s) => s,
        Err(e) => {
            log::error!("auth_list_local_accounts prepare failed: {}", e);
            return Vec::new();
        }
    };
    let rows = match stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) {
        Ok(r) => r,
        Err(e) => {
            log::error!("auth_list_local_accounts query failed: {}", e);
            return Vec::new();
        }
    };
    rows.filter_map(|r| r.ok())
        .map(|(username, email)| {
            let trimmed_email = email.trim();
            let has_email = !trimmed_email.is_empty();
            serde_json::json!({
                "username": username,
                "maskedEmail": if has_email { mask_email(trimmed_email) } else { String::new() },
                "hasEmail": has_email,
            })
        })
        .collect()
}

// ── Generation & Review (legacy delegating wrappers) ──

pub fn run_image_generation(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    match save_image_generation_result(conn, input, &[], "{}") {
        Ok(val) => val,
        Err(e) => {
            log::error!("run_image_generation failed: {}", e);
            serde_json::json!({"sections": [], "taskId": input["taskId"].as_str().unwrap_or(""), "error": e})
        }
    }
}

pub fn run_video_generation(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    match save_video_generation_result(conn, input, &[], "{}") {
        Ok(val) => val,
        Err(e) => {
            log::error!("run_video_generation failed: {}", e);
            serde_json::json!({"sections": [], "taskId": input["taskId"].as_str().unwrap_or(""), "error": e})
        }
    }
}

pub fn run_image_review(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    let task_id = input["taskId"].as_str().unwrap_or("");
    match save_image_review_result(conn, task_id, input) {
        Ok(val) => val,
        Err(e) => {
            log::error!("run_image_review failed for {}: {}", task_id, e);
            serde_json::json!({"score": 0, "status": "failed", "error": e})
        }
    }
}

pub fn run_video_review(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    let task_id = input["taskId"].as_str().unwrap_or("");
    match save_video_review_result(conn, task_id, input) {
        Ok(val) => val,
        Err(e) => {
            log::error!("run_video_review failed for {}: {}", task_id, e);
            serde_json::json!({"score": 0, "status": "failed", "error": e})
        }
    }
}

pub fn run_script_review(conn: &Connection, input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let task_id = input["taskId"].as_str().unwrap_or("").to_string();
    run_async(crate::services::script_review::run_script_review(conn, &task_id))
}

// ── Screenplay Finalize ──

#[derive(Debug, Deserialize)]
pub struct FinalizeScreenplayInput {
    pub project_name: String,
    pub duration: String,
    pub concept: Option<String>,
    pub scenes: Vec<serde_json::Value>,
    pub doctor: Option<serde_json::Value>,
    pub linked_script_task_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct FinalizeScreenplayResult {
    pub project_id: String,
    pub task_id: String,
    pub was_create: bool,
}

/// Finalize into the linked script task when it still exists, so its assets and shots stay attached.
pub fn finalize_screenplay(
    conn: &Connection,
    input: &FinalizeScreenplayInput,
) -> Result<FinalizeScreenplayResult, String> {
    let t = now();

    (|| -> rusqlite::Result<FinalizeScreenplayResult> {
        let tx = conn.unchecked_transaction()?;
        let linked: Option<(String, String)> = tx
            .query_row(
                "SELECT id, project_id FROM script_tasks WHERE id = ?1",
                params![input.linked_script_task_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        let was_create = linked.is_none();
        let (task_id, project_id) = match linked {
            Some(ids) => ids,
            None => {
                let pid = uuid();
                tx.execute(
                    "INSERT INTO projects (id, name, module_type, status, created_at, updated_at) VALUES (?1, ?2, 'script', 'active', ?3, ?4)",
                    params![pid, input.project_name, t, t],
                )?;
                (uuid(), pid)
            }
        };

        tx.execute(
            "INSERT INTO script_tasks (id, project_id, mode, input_summary, duration, stage, created_at, updated_at)
             VALUES (?1, ?2, 'plot', ?3, ?4, 'ready', ?5, ?6)
             ON CONFLICT(id) DO UPDATE SET stage = 'ready', updated_at = ?7",
            params![task_id, project_id, input.concept.as_deref().unwrap_or_default(), input.duration, t, t, t],
        )?;

        let script_body: String = input
            .scenes
            .iter()
            .map(|s| format!("{}\n{}", s["header"].as_str().unwrap_or(""), s["body"].as_str().unwrap_or("")))
            .collect::<Vec<_>>()
            .join("\n\n");
        let raw = serde_json::json!({"scenes": input.scenes, "doctor": input.doctor});

        tx.execute(
            "INSERT INTO script_outputs (id, task_id, characters_json, plot_outline, script_body, raw_response, created_at)
             VALUES (?1, ?2, '[]', ?3, ?4, ?5, ?6)",
            params![uuid(), task_id, script_body, script_body, raw.to_string(), t],
        )?;
        tx.commit()?;
        Ok(FinalizeScreenplayResult {
            project_id,
            task_id,
            was_create,
        })
    })()
    .map_err(|e| format!("剧本定稿失败：{}", e))
}

// ── Seedance ──

pub fn seedance_phase_ad(conn: &Connection, task_id: &str) -> Result<serde_json::Value, String> {
    let tid = task_id.to_string();
    let analysis = run_async(crate::services::seedance_service::run_phase_ad(conn, &tid))?;
    serde_json::to_value(&analysis).map_err(|e| e.to_string())
}

pub fn seedance_get_analysis(conn: &Connection, task_id: &str) -> Option<serde_json::Value> {
    conn.query_row("SELECT * FROM seedance_analysis WHERE task_id = ?1", params![task_id], |row| {
        Ok(serde_json::json!({
            "taskId": row.get::<_, String>("task_id").ok(),
            "paragraphIndexJson": row.get::<_, Option<String>>("paragraph_index_json").ok().flatten(),
            "structureType": row.get::<_, Option<String>>("structure_type").ok().flatten(),
            "emotionMapJson": row.get::<_, Option<String>>("emotion_map_json").ok().flatten(),
            "unitsPlanJson": row.get::<_, Option<String>>("units_plan_json").ok().flatten(),
            "totalSec": row.get::<_, Option<i32>>("total_sec").ok().flatten(),
            "totalUnits": row.get::<_, Option<i32>>("total_units").ok().flatten(),
            "createdAt": row.get::<_, String>("created_at").ok(),
            "updatedAt": row.get::<_, String>("updated_at").ok(),
        }))
    })
    .ok()
}

pub fn seedance_list_units(conn: &Connection, task_id: &str) -> Vec<serde_json::Value> {
    let mut stmt = match conn.prepare("SELECT * FROM seedance_units WHERE task_id = ?1 ORDER BY unit_index") {
        Ok(s) => s,
        Err(e) => {
            log::error!("seedance_list_units prepare failed for {}: {}", task_id, e);
            return Vec::new();
        }
    };
    let rows = match stmt.query_map(params![task_id], |row| {
        Ok(serde_json::json!({
            "id": row.get::<_, String>("id").ok(),
            "taskId": row.get::<_, String>("task_id").ok(),
            "unitIndex": row.get::<_, i32>("unit_index").ok(),
            "durationSec": row.get::<_, Option<i32>>("duration_sec").ok().flatten(),
            "sceneType": row.get::<_, Option<String>>("scene_type").ok().flatten(),
            "subShotCount": row.get::<_, Option<i32>>("sub_shot_count").ok().flatten(),
            "copyArea": row.get::<_, Option<String>>("copy_area").ok().flatten(),
            "noteAreaJson": row.get::<_, Option<String>>("note_area_json").ok().flatten(),
            "status": row.get::<_, String>("status").ok(),
            "retryCount": row.get::<_, i32>("retry_count").ok(),
            "errorMessage": row.get::<_, Option<String>>("error_message").ok().flatten(),
            "createdAt": row.get::<_, String>("created_at").ok(),
            "updatedAt": row.get::<_, String>("updated_at").ok(),
        }))
    }) {
        Ok(r) => r,
        Err(e) => {
            log::error!("seedance_list_units query failed for {}: {}", task_id, e);
            return Vec::new();
        }
    };
    rows.filter_map(|r| r.ok()).collect()
}

pub fn seedance_get_unit(conn: &Connection, task_id: &str, unit_index: i32) -> Option<serde_json::Value> {
    conn.query_row(
        "SELECT * FROM seedance_units WHERE task_id = ?1 AND unit_index = ?2",
        params![task_id, unit_index],
        |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>("id").ok(),
                "taskId": row.get::<_, String>("task_id").ok(),
                "unitIndex": row.get::<_, i32>("unit_index").ok(),
                "durationSec": row.get::<_, Option<i32>>("duration_sec").ok().flatten(),
                "sceneType": row.get::<_, Option<String>>("scene_type").ok().flatten(),
                "subShotCount": row.get::<_, Option<i32>>("sub_shot_count").ok().flatten(),
                "copyArea": row.get::<_, Option<String>>("copy_area").ok().flatten(),
                "noteAreaJson": row.get::<_, Option<String>>("note_area_json").ok().flatten(),
                "status": row.get::<_, String>("status").ok(),
                "retryCount": row.get::<_, i32>("retry_count").ok(),
                "errorMessage": row.get::<_, Option<String>>("error_message").ok().flatten(),
                "createdAt": row.get::<_, String>("created_at").ok(),
                "updatedAt": row.get::<_, String>("updated_at").ok(),
            }))
        },
    )
    .ok()
}

pub fn seedance_run_unit(conn: &Connection, task_id: &str, unit_index: i32) -> Result<serde_json::Value, String> {
    let tid = task_id.to_string();
    run_async(crate::services::seedance_service::run_unit_generation(
        conn,
        &tid,
        unit_index as usize,
    ))
}

pub fn seedance_run_all(conn: &Connection, task_id: &str) -> Result<serde_json::Value, String> {
    let tid = task_id.to_string();
    let results = run_async(crate::services::seedance_service::run_generate_all(conn, &tid, None))?;
    Ok(serde_json::json!({"taskId": task_id, "completed": true, "results": results}))
}

// ── Prompt Generation ──

pub fn run_prompt_generation(conn: &Connection, input: &serde_json::Value) -> Result<serde_json::Value, String> {
    run_async(crate::services::prompt_generation::run_prompt_generation(conn, input))
}

pub fn run_prompt_group_gen(conn: &Connection, input: &serde_json::Value) -> Result<serde_json::Value, String> {
    run_async(crate::services::prompt_generation::run_prompt_group_generation(conn, input))
}

pub fn get_scene_count(conn: &Connection, task_id: &str) -> Option<i64> {
    conn.query_row(
        "SELECT json_array_length(grid_groups_json) FROM prompt_output_records WHERE task_id = ?1 LIMIT 1",
        params![task_id],
        |row| row.get(0),
    )
    .ok()
}

pub fn get_segment_titles(conn: &Connection, task_id: &str) -> Vec<String> {
    let s: Option<String> = conn
        .query_row(
            "SELECT grid_groups_json FROM prompt_output_records WHERE task_id = ?1 LIMIT 1",
            params![task_id],
            |row| row.get(0),
        )
        .ok();
    s.and_then(|s| serde_json::from_str::<Vec<serde_json::Value>>(&s).ok())
        .map(|v| v.iter().filter_map(|g| g["title"].as_str().map(String::from)).collect())
        .unwrap_or_default()
}

pub fn run_quality_check(conn: &Connection, task_id: &str) -> serde_json::Value {
    let grid_groups: Option<String> = conn
        .query_row(
            "SELECT grid_groups_json FROM prompt_output_records WHERE task_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
            params![task_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten();
    let units = seedance_list_units(conn, task_id);
    crate::services::media_prompts::evaluate_prompt_quality(grid_groups.as_deref(), &units)
}

pub fn generate_outline(conn: &Connection, input: &serde_json::Value) -> Result<serde_json::Value, String> {
    run_async(crate::services::prompt_generation::generate_outline(conn, input))
}

pub fn confirm_outline(conn: &Connection, input: &serde_json::Value) {
    crate::services::prompt_generation::confirm_outline(conn, input);
}

pub fn get_outline(conn: &Connection, task_id: &str) -> Option<serde_json::Value> {
    crate::services::prompt_generation::get_outline(conn, task_id)
}

// ── Asset Extraction ──

pub fn run_asset_extraction(conn: &Connection, input: &serde_json::Value) -> Result<serde_json::Value, String> {
    let task_id = input["taskId"].as_str().unwrap_or("").to_string();
    run_async(crate::services::asset_extraction::run_asset_extraction(conn, &task_id))
}

// ── Pi AI Usage Logs & Cross-Provider Contexts ──

fn value_as_i64(val: Option<&serde_json::Value>) -> Option<i64> {
    val.and_then(|v| {
        v.as_i64()
            .or_else(|| v.as_u64().and_then(|u| i64::try_from(u).ok()))
            .or_else(|| v.as_f64().map(|f| f as i64))
    })
}

fn value_as_f64(val: Option<&serde_json::Value>) -> Option<f64> {
    val.and_then(|v| v.as_f64().or_else(|| v.as_i64().map(|i| i as f64)))
}

pub fn record_pi_usage(
    conn: &Connection,
    session_key: Option<&str>,
    provider: &str,
    model_id: &str,
    usage: &serde_json::Value,
    stop_reason: Option<&str>,
) -> Result<(), String> {
    let clean_session = session_key
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let clean_stop = stop_reason
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let input_tokens = value_as_i64(usage.get("input").or_else(|| usage.get("inputTokens")))
        .unwrap_or(0)
        .max(0);
    let output_tokens = value_as_i64(usage.get("output").or_else(|| usage.get("outputTokens")))
        .unwrap_or(0)
        .max(0);
    let cache_read_tokens =
        value_as_i64(usage.get("cacheRead").or_else(|| usage.get("cacheReadTokens")))
            .unwrap_or(0)
            .max(0);
    let cache_write_tokens =
        value_as_i64(usage.get("cacheWrite").or_else(|| usage.get("cacheWriteTokens")))
            .unwrap_or(0)
            .max(0);
    let total_tokens = value_as_i64(usage.get("totalTokens").or_else(|| usage.get("total")))
        .unwrap_or(input_tokens + output_tokens + cache_read_tokens + cache_write_tokens)
        .max(0);

    let cost_usd = value_as_f64(usage.get("cost").and_then(|c| c.get("total")))
        .or_else(|| value_as_f64(usage.get("costUsd")))
        .or_else(|| value_as_f64(usage.get("cost")))
        .unwrap_or(0.0)
        .max(0.0);

    conn.execute(
        "INSERT INTO pi_usage_logs (
            id, session_key, provider, model_id,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            total_tokens, cost_usd, stop_reason, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        params![
            uuid(),
            clean_session,
            provider.trim(),
            model_id.trim(),
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cache_write_tokens,
            total_tokens,
            cost_usd,
            clean_stop,
            now(),
        ],
    )
    .map_err(|e| format!("record_pi_usage failed: {}", e))?;

    Ok(())
}

pub fn get_pi_usage_summary(conn: &Connection) -> serde_json::Value {
    let (total_tokens, total_cost_usd): (i64, f64) = conn
        .query_row(
            "SELECT COALESCE(SUM(total_tokens), 0), COALESCE(SUM(cost_usd), 0.0) FROM pi_usage_logs",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap_or((0, 0.0));

    let by_provider: Vec<serde_json::Value> = match conn.prepare(
        "SELECT provider,
                COALESCE(SUM(total_tokens), 0),
                COALESCE(SUM(input_tokens), 0),
                COALESCE(SUM(output_tokens), 0),
                COALESCE(SUM(cost_usd), 0.0),
                COUNT(*)
         FROM pi_usage_logs
         GROUP BY provider
         ORDER BY SUM(cost_usd) DESC, SUM(total_tokens) DESC",
    ) {
        Ok(mut stmt) => match stmt.query_map([], |row| {
            Ok(serde_json::json!({
                "provider": row.get::<_, String>(0)?,
                "totalTokens": row.get::<_, i64>(1)?,
                "inputTokens": row.get::<_, i64>(2)?,
                "outputTokens": row.get::<_, i64>(3)?,
                "costUsd": row.get::<_, f64>(4)?,
                "requests": row.get::<_, i64>(5)?,
            }))
        }) {
            Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
            Err(e) => {
                log::error!("get_pi_usage_summary by_provider query failed: {}", e);
                Vec::new()
            }
        },
        Err(e) => {
            log::error!("get_pi_usage_summary by_provider prepare failed: {}", e);
            Vec::new()
        }
    };

    let recent_logs: Vec<serde_json::Value> = match conn.prepare(
        "SELECT id, session_key, provider, model_id,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                total_tokens, cost_usd, stop_reason, created_at
         FROM pi_usage_logs
         ORDER BY created_at DESC, rowid DESC
         LIMIT 30",
    ) {
        Ok(mut stmt) => match stmt.query_map([], |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "sessionKey": row.get::<_, Option<String>>(1)?,
                "provider": row.get::<_, String>(2)?,
                "modelId": row.get::<_, String>(3)?,
                "inputTokens": row.get::<_, i64>(4)?,
                "outputTokens": row.get::<_, i64>(5)?,
                "cacheReadTokens": row.get::<_, i64>(6)?,
                "cacheWriteTokens": row.get::<_, i64>(7)?,
                "totalTokens": row.get::<_, i64>(8)?,
                "costUsd": row.get::<_, f64>(9)?,
                "stopReason": row.get::<_, Option<String>>(10)?,
                "createdAt": row.get::<_, String>(11)?,
            }))
        }) {
            Ok(rows) => rows.filter_map(|r| r.ok()).collect(),
            Err(e) => {
                log::error!("get_pi_usage_summary recent_logs query failed: {}", e);
                Vec::new()
            }
        },
        Err(e) => {
            log::error!("get_pi_usage_summary recent_logs prepare failed: {}", e);
            Vec::new()
        }
    };

    serde_json::json!({
        "totalTokens": total_tokens,
        "totalCostUsd": total_cost_usd,
        "byProvider": by_provider,
        "recentLogs": recent_logs,
    })
}

pub fn save_pi_context(
    conn: &Connection,
    session_key: &str,
    provider: &str,
    model_id: &str,
    context: &serde_json::Value,
) -> Result<(), String> {
    let key = session_key.trim();
    if key.is_empty() {
        return Err("session_key cannot be empty".to_string());
    }
    let context_json = serde_json::to_string(context)
        .map_err(|e| format!("Failed to serialize pi context: {}", e))?;
    conn.execute(
        "INSERT INTO pi_contexts (session_key, provider, model_id, context_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(session_key) DO UPDATE SET
           provider = excluded.provider,
           model_id = excluded.model_id,
           context_json = excluded.context_json,
           updated_at = excluded.updated_at",
        params![key, provider.trim(), model_id.trim(), context_json, now()],
    )
    .map_err(|e| format!("save_pi_context failed: {}", e))?;
    Ok(())
}

pub fn get_pi_context(conn: &Connection, session_key: &str) -> Option<serde_json::Value> {
    let key = session_key.trim();
    if key.is_empty() {
        return None;
    }
    conn.query_row(
        "SELECT session_key, provider, model_id, context_json, updated_at
         FROM pi_contexts
         WHERE session_key = ?1",
        params![key],
        |row| {
            let raw_ctx: String = row.get(3)?;
            let context =
                serde_json::from_str::<serde_json::Value>(&raw_ctx).unwrap_or(serde_json::Value::Null);
            Ok(serde_json::json!({
                "sessionKey": row.get::<_, String>(0)?,
                "provider": row.get::<_, String>(1)?,
                "modelId": row.get::<_, String>(2)?,
                "context": context,
                "updatedAt": row.get::<_, String>(4)?,
            }))
        },
    )
    .ok()
}

// ── Media Generations & Project Archive Export/Import ──

fn opt_non_empty_str(val: &serde_json::Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = val.get(*key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn json_text_or_default(val: &serde_json::Value, json_key: &str, raw_key: &str, default: &str) -> String {
    if let Some(v) = val.get(json_key) {
        if let Some(s) = v.as_str() {
            return s.to_string();
        }
        if !v.is_null() {
            return v.to_string();
        }
    }
    if let Some(v) = val.get(raw_key) {
        if let Some(s) = v.as_str() {
            return s.to_string();
        }
        if !v.is_null() {
            return v.to_string();
        }
    }
    default.to_string()
}

fn row_to_media_generation(row: &rusqlite::Row<'_>) -> rusqlite::Result<serde_json::Value> {
    Ok(serde_json::json!({
        "id": row.get::<_, String>(0)?,
        "kind": row.get::<_, String>(1)?,
        "taskId": row.get::<_, Option<String>>(2)?,
        "unitIndex": row.get::<_, Option<i64>>(3)?,
        "prompt": row.get::<_, String>(4)?,
        "model": row.get::<_, Option<String>>(5)?,
        "provider": row.get::<_, Option<String>>(6)?,
        "status": row.get::<_, String>(7)?,
        "jobId": row.get::<_, Option<String>>(8)?,
        "filePath": row.get::<_, Option<String>>(9)?,
        "dataUrl": row.get::<_, Option<String>>(10)?,
        "videoUrl": row.get::<_, Option<String>>(11)?,
        "mimeType": row.get::<_, Option<String>>(12)?,
        "errorMessage": row.get::<_, Option<String>>(13)?,
        "createdAt": row.get::<_, String>(14)?,
        "updatedAt": row.get::<_, String>(15)?,
    }))
}

pub fn save_media_generation(
    conn: &Connection,
    record: &serde_json::Value,
) -> Result<(), String> {
    let job_id = opt_non_empty_str(record, &["jobId", "job_id"]);
    let id = opt_non_empty_str(record, &["id"])
        .or_else(|| job_id.clone())
        .unwrap_or_else(uuid);
    let file_path = opt_non_empty_str(record, &["filePath", "file_path"]);
    let data_url = opt_non_empty_str(record, &["dataUrl", "data_url"]);
    let video_url = opt_non_empty_str(record, &["videoUrl", "video_url"]);
    let mime_type = opt_non_empty_str(record, &["mimeType", "mime_type"]);
    let error_message = opt_non_empty_str(record, &["errorMessage", "error_message", "error"]);

    let kind = opt_non_empty_str(record, &["kind"]).unwrap_or_else(|| {
        if video_url.is_some() || job_id.is_some() {
            "video".to_string()
        } else {
            "image".to_string()
        }
    });
    let task_id = opt_non_empty_str(record, &["taskId", "task_id"]);
    let unit_index = value_as_i64(record.get("unitIndex").or_else(|| record.get("unit_index")));
    let prompt = record
        .get("prompt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let model = opt_non_empty_str(record, &["model"]);
    let provider = opt_non_empty_str(record, &["provider"]);
    let status = opt_non_empty_str(record, &["status"]).unwrap_or_else(|| {
        if kind == "video" && video_url.is_none() && file_path.is_none() {
            "queued".to_string()
        } else {
            "completed".to_string()
        }
    });
    let ts_now = now();
    let created_at = opt_non_empty_str(record, &["createdAt", "created_at"])
        .unwrap_or_else(|| ts_now.clone());
    let updated_at = opt_non_empty_str(record, &["updatedAt", "updated_at"]).unwrap_or(ts_now);

    conn.execute(
        "INSERT INTO media_generations (
            id, kind, task_id, unit_index, prompt, model, provider, status,
            job_id, file_path, data_url, video_url, mime_type, error_message,
            created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
        ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            task_id = COALESCE(excluded.task_id, media_generations.task_id),
            unit_index = COALESCE(excluded.unit_index, media_generations.unit_index),
            prompt = CASE WHEN excluded.prompt != '' THEN excluded.prompt ELSE media_generations.prompt END,
            model = COALESCE(excluded.model, media_generations.model),
            provider = COALESCE(excluded.provider, media_generations.provider),
            status = excluded.status,
            job_id = COALESCE(excluded.job_id, media_generations.job_id),
            file_path = COALESCE(excluded.file_path, media_generations.file_path),
            data_url = COALESCE(excluded.data_url, media_generations.data_url),
            video_url = COALESCE(excluded.video_url, media_generations.video_url),
            mime_type = COALESCE(excluded.mime_type, media_generations.mime_type),
            error_message = excluded.error_message,
            updated_at = excluded.updated_at",
        params![
            id,
            kind,
            task_id,
            unit_index,
            prompt,
            model,
            provider,
            status,
            job_id,
            file_path,
            data_url,
            video_url,
            mime_type,
            error_message,
            created_at,
            updated_at,
        ],
    )
    .map_err(|e| format!("save_media_generation failed: {}", e))?;

    Ok(())
}

/// Save the answer to a generation request. One that was cancelled before it had a job leaves no row.
pub fn save_media_response(conn: &Connection, record: &serde_json::Value) -> Result<(), String> {
    if record["status"] == "cancelled" && record["jobId"].is_null() {
        return Ok(());
    }
    save_media_generation(conn, record)
}

/// A cancelled row stays cancelled, whatever a late answer says.
pub fn update_media_generation_status(
    conn: &Connection,
    job_id: &str,
    status_payload: &serde_json::Value,
) -> Result<(), String> {
    let trimmed_job_id = job_id.trim();
    if trimmed_job_id.is_empty() {
        return Err("job_id cannot be empty".to_string());
    }

    let status = opt_non_empty_str(status_payload, &["status"]);
    let file_path = opt_non_empty_str(status_payload, &["filePath", "file_path"]);
    let data_url = opt_non_empty_str(status_payload, &["dataUrl", "data_url"]);
    let video_url = opt_non_empty_str(status_payload, &["videoUrl", "video_url"]);
    let mime_type = opt_non_empty_str(status_payload, &["mimeType", "mime_type"]);
    let has_explicit_error = status_payload.get("errorMessage").is_some()
        || status_payload.get("error_message").is_some()
        || status_payload.get("error").is_some();
    let error_message = opt_non_empty_str(status_payload, &["errorMessage", "error_message", "error"]);
    let clear_error = if (has_explicit_error && error_message.is_none())
        || matches!(status.as_deref(), Some("completed" | "done" | "succeeded"))
    {
        1i64
    } else {
        0i64
    };

    conn.execute(
        "UPDATE media_generations
         SET status = COALESCE(?1, status),
             file_path = COALESCE(?2, file_path),
             data_url = COALESCE(?3, data_url),
             video_url = COALESCE(?4, video_url),
             mime_type = COALESCE(?5, mime_type),
             error_message = CASE
                 WHEN ?6 = 1 THEN NULL
                 WHEN ?7 IS NOT NULL THEN ?7
                 ELSE error_message
             END,
             updated_at = ?8
         WHERE (job_id = ?9 OR id = ?9) AND status != 'cancelled'",
        params![
            status,
            file_path,
            data_url,
            video_url,
            mime_type,
            clear_error,
            error_message,
            now(),
            trimmed_job_id,
        ],
    )
    .map_err(|e| format!("update_media_generation_status failed: {}", e))?;

    Ok(())
}

pub fn list_media_generations(
    conn: &Connection,
    kind: Option<&str>,
    task_id: Option<&str>,
) -> Vec<serde_json::Value> {
    let clean_kind = kind.map(str::trim).filter(|s| !s.is_empty());
    let clean_task_id = task_id.map(str::trim).filter(|s| !s.is_empty());

    query_media_generations(conn, clean_kind, clean_task_id, 200).unwrap_or_else(|e| {
        log::error!("list_media_generations failed: {}", e);
        Vec::new()
    })
}

/// Newest first. A negative limit returns every row.
fn query_media_generations(
    conn: &Connection,
    kind: Option<&str>,
    task_id: Option<&str>,
    limit: i64,
) -> rusqlite::Result<Vec<serde_json::Value>> {
    let mut stmt = conn.prepare(
        "SELECT id, kind, task_id, unit_index, prompt, model, provider, status,
                job_id, file_path, data_url, video_url, mime_type, error_message,
                created_at, updated_at
         FROM media_generations
         WHERE (?1 IS NULL OR kind = ?1)
           AND (?2 IS NULL OR task_id = ?2)
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?3",
    )?;
    let rows = stmt.query_map(params![kind, task_id, limit], row_to_media_generation)?;
    rows.collect()
}

pub fn delete_media_generation(conn: &Connection, id: &str) -> Result<(), String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Err("媒体记录 ID 不能为空".to_string());
    }
    conn.execute("DELETE FROM media_generations WHERE id = ?1", params![trimmed])
        .map_err(|e| format!("delete_media_generation failed: {}", e))?;
    Ok(())
}

fn find_matching_screenplay_project(
    project_id: Option<&str>,
    task_id: Option<&str>,
) -> Option<screenplay_store::ProjectRecord> {
    let recent = screenplay_store::list_recent_projects(usize::MAX);
    for item in recent {
        let Some(sp_id) = item.get("projectId").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(rec) = screenplay_store::load_project(sp_id) else {
            continue;
        };
        let task_match = task_id.is_some() && rec.linked_script_task_id.as_deref() == task_id;
        let project_match = project_id == Some(rec.project_id.as_str());
        if task_match || project_match {
            return Some(rec);
        }
    }
    None
}

/// Read one row for an archive: null when there is none, an error when it cannot be read.
fn query_archive_row(
    conn: &Connection,
    sql: &str,
    id: Option<&str>,
    to_json: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let row = query_archive_rows(conn, sql, id, to_json)?.into_iter().next();
    Ok(row.unwrap_or(serde_json::Value::Null))
}

/// Read all rows for an archive. An archive must never miss rows silently, so any error is returned.
fn query_archive_rows(
    conn: &Connection,
    sql: &str,
    id: Option<&str>,
    to_json: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<serde_json::Value>,
) -> Result<Vec<serde_json::Value>, String> {
    let Some(id) = id else {
        return Ok(Vec::new());
    };
    (|| -> rusqlite::Result<Vec<serde_json::Value>> {
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![id], to_json)?;
        rows.collect()
    })()
    .map_err(|e| format!("读取项目数据失败：{}", e))
}

/// `project_id` may be the id of a screenplay record or of a row in `projects`.
pub fn export_project_archive(
    conn: &Connection,
    project_id: Option<&str>,
    task_id: Option<&str>,
) -> Result<serde_json::Value, String> {
    let req_project_id = project_id.map(str::trim).filter(|s| !s.is_empty());
    let req_task_id = task_id.map(str::trim).filter(|s| !s.is_empty());

    if req_project_id.is_none() && req_task_id.is_none() {
        return Err("请提供 projectId 或 taskId 以导出项目归档".to_string());
    }

    let direct_record = req_project_id.and_then(screenplay_store::load_project);
    let linked_task_id = direct_record
        .as_ref()
        .and_then(|rec| rec.linked_script_task_id.as_deref());

    let find_task = |sql: &str, id: &str| -> Result<Option<(String, String)>, String> {
        conn.query_row(sql, params![id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
            .map_err(|e| format!("读取剧本任务失败：{}", e))
    };
    let mut task: Option<(String, String)> = None;
    for tid in [req_task_id, linked_task_id].into_iter().flatten() {
        if task.is_none() {
            task = find_task("SELECT id, project_id FROM script_tasks WHERE id = ?1", tid)?;
        }
    }
    if task.is_none() {
        if let Some(pid) = req_project_id {
            task = find_task(
                "SELECT id, project_id FROM script_tasks WHERE project_id = ?1 ORDER BY updated_at DESC LIMIT 1",
                pid,
            )?;
        }
    }
    let (resolved_task_id, resolved_project_id) = match task {
        Some((tid, pid)) => (Some(tid), Some(pid)),
        None => (None, req_project_id.map(String::from)),
    };
    let screenplay_record = direct_record.or_else(|| {
        find_matching_screenplay_project(resolved_project_id.as_deref(), resolved_task_id.as_deref())
    });

    let project = query_archive_row(
        conn,
        "SELECT id, name, module_type, status, created_at, updated_at
         FROM projects WHERE id = ?1",
        resolved_project_id.as_deref(),
        |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "moduleType": row.get::<_, String>(2)?,
                "status": row.get::<_, String>(3)?,
                "createdAt": row.get::<_, String>(4)?,
                "updatedAt": row.get::<_, String>(5)?,
            }))
        },
    )?;

    let script_task = query_archive_row(
        conn,
        "SELECT id, project_id, mode, input_summary, genre, style, duration, stage, created_at, updated_at
         FROM script_tasks WHERE id = ?1",
        resolved_task_id.as_deref(),
        |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "projectId": row.get::<_, String>(1)?,
                "mode": row.get::<_, String>(2)?,
                "inputSummary": row.get::<_, Option<String>>(3)?,
                "genre": row.get::<_, Option<String>>(4)?,
                "style": row.get::<_, Option<String>>(5)?,
                "duration": row.get::<_, Option<String>>(6)?,
                "stage": row.get::<_, String>(7)?,
                "createdAt": row.get::<_, String>(8)?,
                "updatedAt": row.get::<_, String>(9)?,
            }))
        },
    )?;

    if project.is_null() && script_task.is_null() && screenplay_record.is_none() {
        return Err("未找到对应的项目或剧本任务，无法导出归档".to_string());
    }

    let script_outputs = query_archive_rows(
        conn,
        "SELECT id, task_id, characters_json, plot_outline, script_body, hook_opening, storyboard_base, raw_response, created_at
         FROM script_outputs WHERE task_id = ?1 ORDER BY created_at DESC",
        resolved_task_id.as_deref(),
        |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "taskId": row.get::<_, String>(1)?,
                "charactersJson": row.get::<_, Option<String>>(2)?,
                "plotOutline": row.get::<_, Option<String>>(3)?,
                "scriptBody": row.get::<_, Option<String>>(4)?,
                "hookOpening": row.get::<_, Option<String>>(5)?,
                "storyboardBase": row.get::<_, Option<String>>(6)?,
                "rawResponse": row.get::<_, Option<String>>(7)?,
                "createdAt": row.get::<_, String>(8)?,
            }))
        },
    )?;

    let assets = query_archive_rows(
        conn,
        "SELECT id, task_id, asset_type, asset_data_json, created_at
         FROM asset_records WHERE task_id = ?1 ORDER BY created_at ASC",
        resolved_task_id.as_deref(),
        |row| {
            let raw: String = row.get(3)?;
            let parsed = serde_json::from_str::<serde_json::Value>(&raw)
                .unwrap_or_else(|_| serde_json::Value::String(raw.clone()));
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "taskId": row.get::<_, String>(1)?,
                "assetType": row.get::<_, String>(2)?,
                "assetDataJson": raw,
                "assetData": parsed,
                "createdAt": row.get::<_, String>(4)?,
            }))
        },
    )?;

    let seedance_analysis = query_archive_row(
        conn,
        "SELECT task_id, paragraph_index_json, structure_type, emotion_map_json, units_plan_json, total_sec, total_units, created_at, updated_at
         FROM seedance_analysis WHERE task_id = ?1",
        resolved_task_id.as_deref(),
        |row| {
            Ok(serde_json::json!({
                "taskId": row.get::<_, String>(0)?,
                "paragraphIndexJson": row.get::<_, String>(1)?,
                "structureType": row.get::<_, Option<String>>(2)?,
                "emotionMapJson": row.get::<_, String>(3)?,
                "unitsPlanJson": row.get::<_, String>(4)?,
                "totalSec": row.get::<_, Option<i64>>(5)?,
                "totalUnits": row.get::<_, Option<i64>>(6)?,
                "createdAt": row.get::<_, String>(7)?,
                "updatedAt": row.get::<_, String>(8)?,
            }))
        },
    )?;

    let seedance_units = query_archive_rows(
        conn,
        "SELECT id, task_id, unit_index, duration_sec, scene_type, sub_shot_count, copy_area, note_area_json, status, retry_count, error_message, created_at, updated_at
         FROM seedance_units WHERE task_id = ?1 ORDER BY unit_index ASC",
        resolved_task_id.as_deref(),
        |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "taskId": row.get::<_, String>(1)?,
                "unitIndex": row.get::<_, i64>(2)?,
                "durationSec": row.get::<_, Option<i64>>(3)?,
                "sceneType": row.get::<_, Option<String>>(4)?,
                "subShotCount": row.get::<_, Option<i64>>(5)?,
                "copyArea": row.get::<_, Option<String>>(6)?,
                "noteAreaJson": row.get::<_, Option<String>>(7)?,
                "status": row.get::<_, String>(8)?,
                "retryCount": row.get::<_, i64>(9)?,
                "errorMessage": row.get::<_, Option<String>>(10)?,
                "createdAt": row.get::<_, String>(11)?,
                "updatedAt": row.get::<_, String>(12)?,
            }))
        },
    )?;

    let prompt_output = query_archive_row(
        conn,
        "SELECT id, task_id, grid_groups_json, seedance_groups_json, generation_model, created_at
         FROM prompt_output_records WHERE task_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
        resolved_task_id.as_deref(),
        |row| {
            Ok(serde_json::json!({
                "id": row.get::<_, String>(0)?,
                "taskId": row.get::<_, String>(1)?,
                "gridGroupsJson": row.get::<_, String>(2)?,
                "seedanceGroupsJson": row.get::<_, String>(3)?,
                "generationModel": row.get::<_, Option<String>>(4)?,
                "createdAt": row.get::<_, String>(5)?,
            }))
        },
    )?;

    let mut media_generations = match resolved_task_id.as_deref() {
        Some(tid) => query_media_generations(conn, None, Some(tid), -1)
            .map_err(|e| format!("读取媒体记录失败：{}", e))?,
        None => Vec::new(),
    };
    for media in &mut media_generations {
        // A path on this computer means nothing elsewhere
        media["filePath"] = serde_json::Value::Null;
    }

    let screenplay_project = serde_json::to_value(&screenplay_record)
        .map_err(|e| format!("读取剧本项目失败：{}", e))?;

    Ok(serde_json::json!({
        "version": "3.1.0",
        "exportedAt": now(),
        "project": project,
        "scriptTask": script_task,
        "scriptOutputs": script_outputs,
        "assets": assets,
        "seedanceAnalysis": seedance_analysis,
        "seedanceUnits": seedance_units,
        "promptOutput": prompt_output,
        "mediaGenerations": media_generations,
        "screenplayProject": screenplay_project,
    }))
}

pub fn import_project_archive(
    conn: &Connection,
    archive_json: &str,
) -> Result<serde_json::Value, String> {
    let trimmed = archive_json.trim();
    if trimmed.is_empty() {
        return Err("归档 JSON 内容为空".to_string());
    }
    let archive: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|e| format!("归档 JSON 解析失败：{}", e))?;
    let Some(obj) = archive.as_object() else {
        return Err("归档格式无效：顶层必须为 JSON 对象".to_string());
    };

    let has_content = [
        "project",
        "scriptTask",
        "scriptOutputs",
        "assets",
        "seedanceAnalysis",
        "seedanceUnits",
        "promptOutput",
        "mediaGenerations",
        "screenplayProject",
    ]
    .iter()
    .any(|k| match obj.get(*k) {
        Some(serde_json::Value::Null) | None => false,
        Some(serde_json::Value::Array(arr)) => !arr.is_empty(),
        Some(serde_json::Value::Object(map)) => !map.is_empty(),
        Some(serde_json::Value::String(s)) => !s.trim().is_empty(),
        Some(_) => true,
    });

    if !has_content {
        return Err("归档不包含任何可导入的项目数据".to_string());
    }

    let new_project_id = uuid();
    let new_task_id = uuid();
    let ts = now();

    let proj_val = obj.get("project").filter(|v| v.is_object());
    let task_val = obj.get("scriptTask").filter(|v| v.is_object());

    let project_name = proj_val
        .and_then(|p| opt_non_empty_str(p, &["name"]))
        .or_else(|| {
            obj.get("screenplayProject")
                .and_then(|sp| sp.get("init"))
                .and_then(|init| opt_non_empty_str(init, &["name"]))
        })
        .or_else(|| {
            task_val
                .and_then(|t| opt_non_empty_str(t, &["inputSummary", "input_summary"]))
                .map(|s| s.chars().take(28).collect())
        })
        .unwrap_or_else(|| "导入项目".to_string());

    let module_type = proj_val
        .and_then(|p| opt_non_empty_str(p, &["moduleType", "module_type"]))
        .unwrap_or_else(|| "script".to_string());
    let project_status = proj_val
        .and_then(|p| opt_non_empty_str(p, &["status"]))
        .unwrap_or_else(|| "active".to_string());
    let project_created_at = proj_val
        .and_then(|p| opt_non_empty_str(p, &["createdAt", "created_at"]))
        .unwrap_or_else(|| ts.clone());
    let project_updated_at = ts.clone();

    let task_mode = task_val
        .and_then(|t| opt_non_empty_str(t, &["mode"]))
        .unwrap_or_else(|| "plot".to_string());
    let input_summary = task_val
        .and_then(|t| opt_non_empty_str(t, &["inputSummary", "input_summary"]))
        .unwrap_or_default();
    let genre = task_val
        .and_then(|t| opt_non_empty_str(t, &["genre"]))
        .unwrap_or_default();
    let style = task_val
        .and_then(|t| opt_non_empty_str(t, &["style"]))
        .unwrap_or_default();
    let duration = task_val
        .and_then(|t| opt_non_empty_str(t, &["duration"]))
        .unwrap_or_default();
    let stage = task_val
        .and_then(|t| opt_non_empty_str(t, &["stage"]))
        .unwrap_or_else(|| "ready".to_string());
    let task_created_at = task_val
        .and_then(|t| opt_non_empty_str(t, &["createdAt", "created_at"]))
        .unwrap_or_else(|| ts.clone());

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("开启导入事务失败：{}", e))?;

    tx.execute(
        "INSERT INTO projects (id, name, module_type, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            new_project_id,
            project_name,
            module_type,
            project_status,
            project_created_at,
            project_updated_at,
        ],
    )
    .map_err(|e| format!("导入项目失败：{}", e))?;

    tx.execute(
        "INSERT INTO script_tasks (
            id, project_id, mode, input_summary, genre, style, duration, stage, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            new_task_id,
            new_project_id,
            task_mode,
            input_summary,
            genre,
            style,
            duration,
            stage,
            task_created_at,
            ts,
        ],
    )
    .map_err(|e| format!("导入剧本任务失败：{}", e))?;

    let mut first_script_body: Option<String> = None;

    if let Some(outputs) = obj.get("scriptOutputs").and_then(|v| v.as_array()) {
        for out in outputs {
            if !out.is_object() {
                continue;
            }
            let characters_json = json_text_or_default(out, "charactersJson", "characters", "[]");
            let plot_outline = out
                .get("plotOutline")
                .or_else(|| out.get("plot_outline"))
                .and_then(|v| v.as_str())
                .map(String::from);
            let script_body = out
                .get("scriptBody")
                .or_else(|| out.get("script_body"))
                .and_then(|v| v.as_str())
                .map(String::from);
            if first_script_body.is_none() {
                first_script_body = script_body
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(String::from);
            }
            let hook_opening = out
                .get("hookOpening")
                .or_else(|| out.get("hook_opening"))
                .and_then(|v| v.as_str())
                .map(String::from);
            let storyboard_base = out
                .get("storyboardBase")
                .or_else(|| out.get("storyboard_base"))
                .and_then(|v| v.as_str())
                .map(String::from);
            let raw_response = out
                .get("rawResponse")
                .or_else(|| out.get("raw_response"))
                .map(|v| match v {
                    serde_json::Value::String(s) => s.clone(),
                    other if !other.is_null() => other.to_string(),
                    _ => String::new(),
                })
                .filter(|s| !s.is_empty());
            let created_at = opt_non_empty_str(out, &["createdAt", "created_at"])
                .unwrap_or_else(|| ts.clone());

            tx.execute(
                "INSERT INTO script_outputs (
                    id, task_id, characters_json, plot_outline, script_body, hook_opening, storyboard_base, raw_response, created_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    uuid(),
                    new_task_id,
                    characters_json,
                    plot_outline,
                    script_body,
                    hook_opening,
                    storyboard_base,
                    raw_response,
                    created_at,
                ],
            )
            .map_err(|e| format!("导入剧本输出失败：{}", e))?;
        }
    }

    let screenplay_record = build_imported_screenplay_project(
        obj.get("screenplayProject"),
        &new_project_id,
        &new_task_id,
        &project_name,
        &input_summary,
        &duration,
        &genre,
        first_script_body.as_deref(),
    );
    // The archived outputs can be older than the record, or missing
    let script = extract_script_from_steps(&screenplay_record, &SCRIPT_STEPS);
    if script != first_script_body {
        if let Some(body) = script {
            write_newest_script_body(&tx, &new_task_id, &body, &ts)
                .map_err(|e| format!("导入剧本输出失败：{}", e))?;
        }
    }

    if let Some(assets) = obj.get("assets").and_then(|v| v.as_array()) {
        for asset in assets {
            if !asset.is_object() {
                continue;
            }
            let asset_type = opt_non_empty_str(asset, &["assetType", "asset_type"])
                .unwrap_or_else(|| "character".to_string());
            let asset_data_json =
                json_text_or_default(asset, "assetDataJson", "assetData", "{}");
            let created_at = opt_non_empty_str(asset, &["createdAt", "created_at"])
                .unwrap_or_else(|| ts.clone());

            tx.execute(
                "INSERT INTO asset_records (id, task_id, asset_type, asset_data_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![uuid(), new_task_id, asset_type, asset_data_json, created_at],
            )
            .map_err(|e| format!("导入视觉资产失败：{}", e))?;
        }
    }

    if let Some(analysis) = obj.get("seedanceAnalysis").filter(|v| v.is_object()) {
        let paragraph_index_json =
            json_text_or_default(analysis, "paragraphIndexJson", "paragraphIndex", "[]");
        let structure_type = opt_non_empty_str(analysis, &["structureType", "structure_type"]);
        let emotion_map_json =
            json_text_or_default(analysis, "emotionMapJson", "emotionMap", "[]");
        let units_plan_json =
            json_text_or_default(analysis, "unitsPlanJson", "unitsPlan", "[]");
        let total_sec = value_as_i64(analysis.get("totalSec").or_else(|| analysis.get("total_sec")));
        let total_units =
            value_as_i64(analysis.get("totalUnits").or_else(|| analysis.get("total_units")));
        let created_at = opt_non_empty_str(analysis, &["createdAt", "created_at"])
            .unwrap_or_else(|| ts.clone());
        let updated_at = opt_non_empty_str(analysis, &["updatedAt", "updated_at"])
            .unwrap_or_else(|| ts.clone());

        tx.execute(
            "INSERT INTO seedance_analysis (
                task_id, paragraph_index_json, structure_type, emotion_map_json, units_plan_json,
                total_sec, total_units, created_at, updated_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                new_task_id,
                paragraph_index_json,
                structure_type,
                emotion_map_json,
                units_plan_json,
                total_sec,
                total_units,
                created_at,
                updated_at,
            ],
        )
        .map_err(|e| format!("导入 Seedance 分析失败：{}", e))?;
    }

    if let Some(units) = obj.get("seedanceUnits").and_then(|v| v.as_array()) {
        let mut used_indices = std::collections::HashSet::new();
        for (fallback_idx, unit) in units.iter().enumerate() {
            if !unit.is_object() {
                continue;
            }
            let mut unit_index =
                value_as_i64(unit.get("unitIndex").or_else(|| unit.get("unit_index")))
                    .unwrap_or(fallback_idx as i64);
            while !used_indices.insert(unit_index) {
                unit_index += 1;
            }
            let duration_sec =
                value_as_i64(unit.get("durationSec").or_else(|| unit.get("duration_sec")));
            let scene_type = opt_non_empty_str(unit, &["sceneType", "scene_type"]);
            let sub_shot_count =
                value_as_i64(unit.get("subShotCount").or_else(|| unit.get("sub_shot_count")));
            let copy_area = unit
                .get("copyArea")
                .or_else(|| unit.get("copy_area"))
                .and_then(|v| v.as_str())
                .map(String::from);
            let note_area_json = if unit.get("noteAreaJson").is_some()
                || unit.get("note_area_json").is_some()
                || unit.get("noteArea").is_some()
            {
                Some(json_text_or_default(unit, "noteAreaJson", "noteArea", "{}"))
            } else {
                None
            };
            let status = opt_non_empty_str(unit, &["status"])
                .unwrap_or_else(|| "done".to_string());
            let retry_count =
                value_as_i64(unit.get("retryCount").or_else(|| unit.get("retry_count")))
                    .unwrap_or(0)
                    .max(0);
            let error_message = opt_non_empty_str(unit, &["errorMessage", "error_message"]);
            let created_at = opt_non_empty_str(unit, &["createdAt", "created_at"])
                .unwrap_or_else(|| ts.clone());
            let updated_at = opt_non_empty_str(unit, &["updatedAt", "updated_at"])
                .unwrap_or_else(|| ts.clone());

            tx.execute(
                "INSERT INTO seedance_units (
                    id, task_id, unit_index, duration_sec, scene_type, sub_shot_count,
                    copy_area, note_area_json, status, retry_count, error_message, created_at, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
                params![
                    uuid(),
                    new_task_id,
                    unit_index,
                    duration_sec,
                    scene_type,
                    sub_shot_count,
                    copy_area,
                    note_area_json,
                    status,
                    retry_count,
                    error_message,
                    created_at,
                    updated_at,
                ],
            )
            .map_err(|e| format!("导入 Seedance 分镜单元失败：{}", e))?;
        }
    }

    if let Some(prompt_out) = obj.get("promptOutput").filter(|v| v.is_object()) {
        let grid_groups_json =
            json_text_or_default(prompt_out, "gridGroupsJson", "gridGroups", "[]");
        let seedance_groups_json =
            json_text_or_default(prompt_out, "seedanceGroupsJson", "seedanceGroups", "[]");
        let generation_model =
            opt_non_empty_str(prompt_out, &["generationModel", "generation_model"]);
        let created_at = opt_non_empty_str(prompt_out, &["createdAt", "created_at"])
            .unwrap_or_else(|| ts.clone());

        tx.execute(
            "INSERT INTO prompt_output_records (
                id, task_id, grid_groups_json, seedance_groups_json, generation_model, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                uuid(),
                new_task_id,
                grid_groups_json,
                seedance_groups_json,
                generation_model,
                created_at,
            ],
        )
        .map_err(|e| format!("导入提示词记录失败：{}", e))?;
    }

    if let Some(media_list) = obj.get("mediaGenerations").and_then(|v| v.as_array()) {
        // Archives list the newest row first; insert oldest first so that order survives equal timestamps
        for item in media_list.iter().rev() {
            if !item.is_object() {
                continue;
            }
            let kind = opt_non_empty_str(item, &["kind"]).unwrap_or_else(|| "image".to_string());
            let unit_index =
                value_as_i64(item.get("unitIndex").or_else(|| item.get("unit_index")));
            let prompt = item
                .get("prompt")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let model = opt_non_empty_str(item, &["model"]);
            let provider = opt_non_empty_str(item, &["provider"]);
            // Local paths and jobs belong to the computer that exported the archive
            let data_url = opt_non_empty_str(item, &["dataUrl", "data_url"])
                .filter(|url| is_inline_image(url));
            let video_url = opt_non_empty_str(item, &["videoUrl", "video_url"])
                .filter(|url| url.starts_with("https://") || url.starts_with("http://"));
            let mime_type = opt_non_empty_str(item, &["mimeType", "mime_type"]);
            let status =
                opt_non_empty_str(item, &["status"]).unwrap_or_else(|| "completed".to_string());
            let (status, error_message) =
                if matches!(
                    status.as_str(),
                    "completed" | "done" | "succeeded" | "failed" | "cancelled"
                ) {
                    let error = opt_non_empty_str(item, &["errorMessage", "error_message", "error"]);
                    (status, error)
                } else {
                    let error = "导出时还没有生成完，导入后无法继续，请重新生成".to_string();
                    ("failed".to_string(), Some(error))
                };
            let created_at = opt_non_empty_str(item, &["createdAt", "created_at"])
                .unwrap_or_else(|| ts.clone());
            let updated_at = opt_non_empty_str(item, &["updatedAt", "updated_at"])
                .unwrap_or_else(|| ts.clone());

            tx.execute(
                "INSERT INTO media_generations (
                    id, kind, task_id, unit_index, prompt, model, provider, status,
                    data_url, video_url, mime_type, error_message, created_at, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
                params![
                    uuid(),
                    kind,
                    new_task_id,
                    unit_index,
                    prompt,
                    model,
                    provider,
                    status,
                    data_url,
                    video_url,
                    mime_type,
                    error_message,
                    created_at,
                    updated_at,
                ],
            )
            .map_err(|e| format!("导入媒体生成记录失败：{}", e))?;
        }
    }

    // The script file goes first: if either write fails, neither side keeps the project
    let has_store = screenplay_store::is_initialized();
    if has_store {
        screenplay_store::save_project_record_checked(&screenplay_record)
            .map_err(|e| format!("写入剧本文件失败：{}", e))?;
    }
    tx.commit().map_err(|e| {
        if has_store {
            screenplay_store::delete_project_file(&new_project_id);
        }
        format!("提交导入事务失败：{}", e)
    })?;

    Ok(serde_json::json!({
        "projectId": new_project_id,
        "taskId": new_task_id,
        "projectName": project_name,
    }))
}

fn is_inline_image(url: &str) -> bool {
    url.strip_prefix("data:image/")
        .and_then(|rest| rest.split_once(";base64,"))
        .is_some_and(|(format, data)| {
            matches!(format, "png" | "jpeg" | "webp" | "gif")
                && data
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        })
}

/// The steps that hold a full script, latest first.
const SCRIPT_STEPS: [u8; 2] = [8, 5];

#[allow(clippy::too_many_arguments)]
fn build_imported_screenplay_project(
    screenplay_val: Option<&serde_json::Value>,
    new_project_id: &str,
    new_task_id: &str,
    project_name: &str,
    input_summary: &str,
    duration: &str,
    genre: &str,
    script_body: Option<&str>,
) -> screenplay_store::ProjectRecord {
    let has_existing_sp = screenplay_val.is_some_and(|v| v.is_object());
    let mut rec = if let Some(sp) = screenplay_val.filter(|v| v.is_object()) {
        match serde_json::from_value::<screenplay_store::ProjectRecord>(sp.clone()) {
            Ok(mut parsed) => {
                parsed.project_id = new_project_id.to_string();
                parsed.linked_script_task_id = Some(new_task_id.to_string());
                parsed.updated_at = now();
                if parsed
                    .init
                    .name
                    .as_deref()
                    .map(str::trim)
                    .unwrap_or("")
                    .is_empty()
                {
                    parsed.init.name = Some(project_name.to_string());
                }
                parsed
            }
            Err(e) => {
                log::warn!(
                    "Failed to deserialize archived screenplayProject for {}, synthesizing fallback record: {}",
                    new_project_id,
                    e
                );
                let mut fallback = screenplay_store::build_project_record_with_id(
                    new_project_id,
                    screenplay_store::ProjectInit {
                        name: Some(project_name.to_string()),
                        concept: (!input_summary.trim().is_empty())
                            .then(|| input_summary.to_string()),
                        duration: (!duration.trim().is_empty()).then(|| duration.to_string()),
                        path: None,
                        imported_script: None,
                        imported_file_name: None,
                        format: None,
                        ultrashort_mode: None,
                        genres: (!genre.trim().is_empty()).then(|| vec![genre.to_string()]),
                        chinese: Some(true),
                        master: None,
                    },
                );
                if let Some(steps_obj) = sp.get("steps").and_then(|v| v.as_object()) {
                    for (k, v) in steps_obj {
                        if let Ok(bucket) =
                            serde_json::from_value::<screenplay_store::StepBucket>(v.clone())
                        {
                            fallback.steps.insert(k.clone(), bucket);
                        }
                    }
                }
                fallback.linked_script_task_id = Some(new_task_id.to_string());
                fallback
            }
        }
    } else {
        let mut fresh = screenplay_store::build_project_record_with_id(
            new_project_id,
            screenplay_store::ProjectInit {
                name: Some(project_name.to_string()),
                concept: (!input_summary.trim().is_empty()).then(|| input_summary.to_string()),
                duration: (!duration.trim().is_empty()).then(|| duration.to_string()),
                path: None,
                imported_script: None,
                imported_file_name: None,
                format: None,
                ultrashort_mode: None,
                genres: (!genre.trim().is_empty()).then(|| vec![genre.to_string()]),
                chinese: Some(true),
                master: None,
            },
        );
        fresh.linked_script_task_id = Some(new_task_id.to_string());
        fresh
    };

    // The database copy can be older than the record, so it only fills in for a missing script
    let record_script = extract_script_from_steps(&rec, &SCRIPT_STEPS);
    if let Some(body) = record_script.as_deref().or(script_body) {
        for step in [5u8, 8u8] {
            let has_step_content = rec.steps.get(&step.to_string()).is_some_and(|bucket| {
                bucket.versions.iter().any(|v| {
                    v.output
                        .as_deref()
                        .is_some_and(|s| !s.trim().is_empty())
                        || v.structured
                            .as_ref()
                            .and_then(screenplay_store::extract_output_text)
                            .is_some()
                })
            });
            if !has_step_content {
                screenplay_store::append_version_into(
                    &mut rec,
                    step,
                    Some("导入定稿".into()),
                    Some(body.to_string()),
                    Some(serde_json::json!({ "content": body })),
                    None,
                );
            }
        }
        if !has_existing_sp {
            rec.current_step = 8;
            for step in [5u8, 8u8] {
                if !rec.done_steps.contains(&step) {
                    rec.done_steps.push(step);
                }
            }
        }
    }

    rec
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{configure_connection, init_database, schema};

    fn setup_memory_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        configure_connection(&conn).unwrap();
        schema::create_tables(&conn).unwrap();
        conn
    }

    #[test]
    fn schema_pragmas_and_indexes() {
        let conn = setup_memory_db();
        let fk: i64 = conn.query_row("PRAGMA foreign_keys;", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);
        let timeout: i64 = conn.query_row("PRAGMA busy_timeout;", [], |r| r.get(0)).unwrap();
        assert_eq!(timeout, 5000);
        let sync: i64 = conn.query_row("PRAGMA synchronous;", [], |r| r.get(0)).unwrap();
        assert_eq!(sync, 1); // NORMAL = 1

        let expected_indexes = [
            "idx_projects_updated_at",
            "idx_script_tasks_project_id",
            "idx_script_tasks_updated_at",
            "idx_script_outputs_task_id_created_at",
            "idx_image_tasks_project_id",
            "idx_image_tasks_updated_at",
            "idx_image_outputs_task_id",
            "idx_image_review_records_task_id",
            "idx_video_tasks_project_id",
            "idx_video_tasks_updated_at",
            "idx_video_outputs_task_id",
            "idx_video_review_records_task_id",
            "idx_review_records_task_id_created_at",
            "idx_asset_records_task_id_created_at",
            "idx_prompt_output_records_task_id_created_at",
            "idx_users_refresh_token",
            "idx_users_token",
            "idx_users_email",
        ];
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .unwrap();
        let found: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        for idx in &expected_indexes {
            assert!(found.iter().any(|n| n == idx), "missing index: {}", idx);
        }

        // Verify WAL mode on a file-backed DB
        let tmp_path = std::env::temp_dir().join(format!("cineforge_test_{}.db", uuid()));
        let file_conn = init_database(&tmp_path).unwrap();
        let mode: String = file_conn
            .query_row("PRAGMA journal_mode;", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        drop(file_conn);
        let _ = std::fs::remove_file(&tmp_path);
        let _ = std::fs::remove_file(tmp_path.with_extension("db-wal"));
        let _ = std::fs::remove_file(tmp_path.with_extension("db-shm"));
    }

    #[test]
    fn app_settings_roundtrip_and_clamping() {
        let conn = setup_memory_db();
        let defaults = get_app_settings(&conn);
        assert_eq!(defaults.text_model, "deepseek-reasoner");
        assert_eq!(defaults.text_mode, "openai");
        assert_eq!(defaults.review_threshold, 90);
        assert!(defaults.enable_local_save);

        let updated = AppSettings {
            text_endpoint: "https://example.com/v1".into(),
            text_key: "sk-test".into(),
            text_model: "gpt-4o".into(),
            text_mode: "anthropic".into(),
            image_endpoint: "https://img.example.com".into(),
            image_key: "ik-test".into(),
            image_model: "flux".into(),
            review_threshold: 150,
            enable_local_save: false,
        };
        let saved = save_app_settings(&conn, &updated);
        assert_eq!(saved.text_endpoint, "https://example.com/v1");
        assert_eq!(saved.text_mode, "anthropic");
        assert_eq!(saved.review_threshold, 100);
        assert!(!saved.enable_local_save);
    }

    #[test]
    fn serde_camelcase_contracts() {
        let draft_input: ScriptDraftInput = serde_json::from_str(
            r#"{"mode":"plot","inputSummary":"测试剧情","genre":"都市","style":"写实","duration":"2分钟"}"#,
        )
        .unwrap();
        assert_eq!(draft_input.input_summary, "测试剧情");

        let draft_input_snake: ScriptDraftInput = serde_json::from_str(
            r#"{"mode":"plot","input_summary":"蛇形测试"}"#,
        )
        .unwrap();
        assert_eq!(draft_input_snake.input_summary, "蛇形测试");

        let draft_res = ScriptDraftResult {
            project_id: "p1".into(),
            task_id: "t1".into(),
            project_name: "proj".into(),
            saved_at: "2026-01-01T00:00:00Z".into(),
        };
        let draft_json = serde_json::to_value(&draft_res).unwrap();
        assert_eq!(draft_json["projectId"], "p1");
        assert_eq!(draft_json["taskId"], "t1");
        assert_eq!(draft_json["projectName"], "proj");
        assert_eq!(draft_json["savedAt"], "2026-01-01T00:00:00Z");

        let summary = ScriptTaskSummary {
            task_id: "t1".into(),
            project_id: "p1".into(),
            project_name: "proj".into(),
            mode: "plot".into(),
            input_summary: "sum".into(),
            genre: "".into(),
            style: "".into(),
            duration: "2分钟".into(),
            stage: "ready".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
            review_score: Some(88),
            review_status: Some("passed".into()),
        };
        let sum_json = serde_json::to_value(&summary).unwrap();
        assert_eq!(sum_json["taskId"], "t1");
        assert_eq!(sum_json["projectId"], "p1");
        assert_eq!(sum_json["projectName"], "proj");
        assert_eq!(sum_json["inputSummary"], "sum");
        assert_eq!(sum_json["updatedAt"], "2026-01-01T00:00:00Z");
        assert_eq!(sum_json["reviewScore"], 88);
        assert_eq!(sum_json["reviewStatus"], "passed");

        let import_in: ImportScriptInput = serde_json::from_str(
            r#"{"scriptBody":"第一幕\n内容","inputSummary":"概要","duration":"3分钟"}"#,
        )
        .unwrap();
        assert_eq!(import_in.script_body, "第一幕\n内容");
        assert_eq!(import_in.input_summary.as_deref(), Some("概要"));

        let gen_res = ScriptGenerationResult {
            project_id: "p1".into(),
            task_id: "t1".into(),
            stage: "ready".into(),
            generated_at: "2026-01-01T00:00:00Z".into(),
            project_name: "proj".into(),
            sections: vec![ScriptSection {
                title: "s1".into(),
                content: "c1".into(),
            }],
            characters: vec![],
        };
        let gen_json = serde_json::to_value(&gen_res).unwrap();
        assert_eq!(gen_json["projectId"], "p1");
        assert_eq!(gen_json["taskId"], "t1");
        assert_eq!(gen_json["generatedAt"], "2026-01-01T00:00:00Z");
        assert_eq!(gen_json["projectName"], "proj");
    }

    #[test]
    fn delete_project_cascades_with_foreign_keys_on() {
        let conn = setup_memory_db();
        let draft = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "要删除的项目".into(),
                genre: None,
                style: None,
                duration: Some("2分钟".into()),
            },
        );
        let pid = draft.project_id;
        let stid = draft.task_id;
        let img = save_image_draft(
            &conn,
            &ImageVideoDraftInput {
                mode: "single".into(),
                source_script: Some("s".into()),
                visual_style: None,
                image_goal: None,
                script_beats: None,
                video_style: None,
                motion_focus: None,
                project_id: Some(pid.clone()),
            },
        );
        let vid = save_video_draft(
            &conn,
            &ImageVideoDraftInput {
                mode: "single".into(),
                source_script: None,
                visual_style: None,
                image_goal: None,
                script_beats: Some("b".into()),
                video_style: None,
                motion_focus: None,
                project_id: Some(pid.clone()),
            },
        );

        let t = now();
        // Populate every child table
        conn.execute(
            "INSERT INTO script_outputs (id, task_id, script_body, created_at) VALUES (?1, ?2, 'body', ?3)",
            params![uuid(), stid, t],
        ).unwrap();
        conn.execute(
            "INSERT INTO review_records (id, task_id, score, status, created_at) VALUES (?1, ?2, 92, 'passed', ?3)",
            params![uuid(), stid, t],
        ).unwrap();
        conn.execute(
            "INSERT INTO asset_records (id, task_id, asset_type, asset_data_json, created_at) VALUES (?1, ?2, 'character', '{}', ?3)",
            params![uuid(), stid, t],
        ).unwrap();
        conn.execute(
            "INSERT INTO prompt_output_records (id, task_id, grid_groups_json, seedance_groups_json, created_at) VALUES (?1, ?2, '[]', '[]', ?3)",
            params![uuid(), stid, t],
        ).unwrap();
        conn.execute(
            "INSERT INTO seedance_analysis (task_id, paragraph_index_json, emotion_map_json, units_plan_json, created_at, updated_at) VALUES (?1, '[]', '[]', '[]', ?2, ?2)",
            params![stid, t],
        ).unwrap();
        conn.execute(
            "INSERT INTO seedance_units (id, task_id, unit_index, created_at, updated_at) VALUES (?1, ?2, 0, ?3, ?3)",
            params![uuid(), stid, t],
        ).unwrap();
        run_image_generation(&conn, &serde_json::json!({ "taskId": img.task_id }));
        run_image_review(&conn, &serde_json::json!({ "taskId": img.task_id }));
        run_video_generation(&conn, &serde_json::json!({ "taskId": vid.task_id }));
        run_video_review(&conn, &serde_json::json!({ "taskId": vid.task_id }));

        // Create an unrelated project to confirm isolation
        let other = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "保留项目".into(),
                genre: None,
                style: None,
                duration: None,
            },
        );

        delete_project(&conn, &pid).unwrap();

        for tbl in &[
            "review_records",
            "script_outputs",
            "asset_records",
            "prompt_output_records",
            "seedance_analysis",
            "seedance_units",
        ] {
            let cnt: i64 = conn
                .query_row(
                    &format!("SELECT COUNT(*) FROM {} WHERE task_id = ?1", tbl),
                    params![stid],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cnt, 0, "leftover rows in {}", tbl);
        }
        let proj_cnt: i64 = conn
            .query_row("SELECT COUNT(*) FROM projects WHERE id = ?1", params![pid], |r| r.get(0))
            .unwrap();
        assert_eq!(proj_cnt, 0);

        let other_cnt: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM projects WHERE id = ?1",
                params![other.project_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(other_cnt, 1);
    }

    #[test]
    fn rename_project_validation_and_persistence() {
        let conn = setup_memory_db();
        let draft = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "旧名字".into(),
                genre: None,
                style: None,
                duration: None,
            },
        );
        assert!(rename_project(&conn, &draft.project_id, "   ").is_err());
        rename_project(&conn, &draft.project_id, " 新名字 ").unwrap();
        let name: String = conn
            .query_row(
                "SELECT name FROM projects WHERE id = ?1",
                params![draft.project_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(name, "新名字");
    }

    #[test]
    fn get_projects_batched_structure_and_ordering() {
        let conn = setup_memory_db();
        let p1 = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "项目一".into(),
                genre: None,
                style: None,
                duration: None,
            },
        );
        let p2 = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "项目二".into(),
                genre: None,
                style: None,
                duration: None,
            },
        );

        // Set deterministic timestamps
        conn.execute(
            "UPDATE projects SET updated_at = '2026-01-01T10:00:00.000Z' WHERE id = ?1",
            params![p1.project_id],
        ).unwrap();
        conn.execute(
            "UPDATE projects SET updated_at = '2026-01-02T10:00:00.000Z' WHERE id = ?1",
            params![p2.project_id],
        ).unwrap();
        conn.execute(
            "UPDATE script_tasks SET updated_at = '2026-01-01T10:00:00.000Z' WHERE id = ?1",
            params![p1.task_id],
        ).unwrap();
        conn.execute(
            "INSERT INTO review_records (id, task_id, score, status, created_at) VALUES (?1, ?2, 70, 'failed', '2026-01-01T11:00:00.000Z')",
            params![uuid(), p1.task_id],
        ).unwrap();
        conn.execute(
            "INSERT INTO review_records (id, task_id, score, status, created_at) VALUES (?1, ?2, 95, 'passed', '2026-01-01T12:00:00.000Z')",
            params![uuid(), p1.task_id],
        ).unwrap();
        let img = save_image_draft(
            &conn,
            &ImageVideoDraftInput {
                mode: "single".into(),
                source_script: Some("x".into()),
                visual_style: None,
                image_goal: None,
                script_beats: None,
                video_style: None,
                motion_focus: None,
                project_id: Some(p1.project_id.clone()),
            },
        );
        conn.execute(
            "UPDATE image_tasks SET updated_at = '2026-01-03T10:00:00.000Z' WHERE id = ?1",
            params![img.task_id],
        ).unwrap();

        let projects = get_projects(&conn);
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0]["projectId"], p2.project_id);
        assert_eq!(projects[1]["projectId"], p1.project_id);
        assert_eq!(projects[1]["taskCount"], 2);
        assert_eq!(projects[1]["latestDate"], "2026-01-03T10:00:00.000Z");

        let p1_tasks = projects[1]["tasks"].as_array().unwrap();
        assert_eq!(p1_tasks[0]["moduleType"], "image");
        assert_eq!(p1_tasks[1]["moduleType"], "script");
        assert_eq!(p1_tasks[1]["reviewScore"], 95);
        assert_eq!(p1_tasks[1]["reviewStatus"], "passed");
    }

    #[test]
    fn update_assets_uses_singular_types_and_returns_parsed_data() {
        let conn = setup_memory_db();
        let draft = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "资产测试".into(),
                genre: None,
                style: None,
                duration: None,
            },
        );

        let chars = r#"[{"name":"林晚","role":"女主"},{"name":"顾言","role":"男主"}]"#;
        let scenes = r#"[{"name":"雨夜街头"}]"#;
        let props = r#"[{"name":"怀表"}]"#;
        update_assets(&conn, &draft.task_id, chars, scenes, props);

        let assets = get_assets_by_task(&conn, &draft.task_id);
        assert_eq!(assets.len(), 4);
        let types: Vec<&str> = assets.iter().filter_map(|a| a["assetType"].as_str()).collect();
        assert_eq!(types, vec!["character", "character", "scene", "prop"]);
        assert_eq!(assets[0]["assetData"]["name"], "林晚");
        assert_eq!(assets[2]["assetData"]["name"], "雨夜街头");
        assert_eq!(assets[3]["assetData"]["name"], "怀表");

        // Clearing props with empty array and falling back for single object
        update_assets(&conn, &draft.task_id, r#"{"name":"单个角色"}"#, "[]", "");
        let assets2 = get_assets_by_task(&conn, &draft.task_id);
        assert_eq!(assets2.len(), 1);
        assert_eq!(assets2[0]["assetType"], "character");
        assert_eq!(assets2[0]["assetData"]["name"], "单个角色");
    }

    #[test]
    fn load_script_task_exposes_top_level_sections_and_characters() {
        let conn = setup_memory_db();
        let imported = import_existing_script(
            &conn,
            &ImportScriptInput {
                script_body: "第一场 雨夜\n林晚推门而入。".into(),
                input_summary: Some("雨夜开场".into()),
                duration: Some("3分钟".into()),
            },
        );
        let loaded = load_script_task(&conn, &imported.task_id).unwrap();
        assert_eq!(loaded["taskId"], imported.task_id);
        assert_eq!(loaded["projectId"], imported.project_id);
        assert_eq!(loaded["inputSummary"], "雨夜开场");
        assert_eq!(loaded["sections"][0]["title"], "导入的剧本内容");
        assert!(loaded["sections"][0]["content"].as_str().unwrap().contains("林晚"));
        assert!(loaded["task"].is_object());
        assert!(loaded["outputs"].is_array());
        assert!(loaded["assets"].is_array());

        // Multi-section save_script_generation with raw_response = None
        let gen = save_script_generation(
            &conn,
            &ScriptGenerationInput {
                mode: "plot".into(),
                duration: Some("2分钟".into()),
                input_summary: "双段剧本".into(),
                style_preset: None,
                genres: None,
                audience: None,
                tone: None,
                ending: None,
                output_mode: None,
                episodes: None,
                custom_style: None,
                existing_project_id: None,
                existing_task_id: None,
            },
            vec![
                ScriptSection {
                    title: "开篇钩子".into(),
                    content: "钩子内容".into(),
                },
                ScriptSection {
                    title: "高潮反转".into(),
                    content: "反转内容".into(),
                },
            ],
            vec![serde_json::json!({ "name": "主角" })],
            None,
        );
        let loaded_gen = load_script_task(&conn, &gen.task_id).unwrap();
        assert_eq!(loaded_gen["sections"].as_array().unwrap().len(), 2);
        assert_eq!(loaded_gen["sections"][0]["title"], "开篇钩子");
        assert_eq!(loaded_gen["characters"][0]["name"], "主角");
    }

    #[test]
    fn auth_users_table_flows() {
        let conn = setup_memory_db();
        conn.execute(
            "INSERT INTO users (username, email, password_hash, salt, token, refresh_token) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params!["alice", "alice@example.com", "hash1", "salt1", "tok1", "ref1"],
        )
        .unwrap();

        // Unique username enforcement
        let dup = conn.execute(
            "INSERT INTO users (username, email, password_hash, salt) VALUES (?1, ?2, ?3, ?4)",
            params!["alice", "a2@example.com", "h2", "s2"],
        );
        assert!(dup.is_err());

        let username: String = conn
            .query_row(
                "SELECT username FROM users WHERE refresh_token = ?1",
                params!["ref1"],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(username, "alice");

        conn.execute(
            "UPDATE users SET token = ?1 WHERE username = ?2",
            params!["tok2", username],
        )
        .unwrap();
        let token: String = conn
            .query_row("SELECT token FROM users WHERE username = ?1", params!["alice"], |r| r.get(0))
            .unwrap();
        assert_eq!(token, "tok2");
    }

    #[test]
    fn finalize_screenplay_create_and_link() {
        let conn = setup_memory_db();
        let created = finalize_screenplay(
            &conn,
            &FinalizeScreenplayInput {
                project_name: "测试电影".into(),
                duration: "5分钟".into(),
                concept: Some("概念".into()),
                scenes: vec![serde_json::json!({ "header": "S1", "body": "内容" })],
                doctor: None,
                linked_script_task_id: None,
            },
        )
        .unwrap();
        assert!(created.was_create);
        assert!(!created.project_id.is_empty());
        update_assets(&conn, &created.task_id, r#"[{"name":"陈叔"}]"#, "[]", "[]");
        conn.execute(
            "INSERT INTO seedance_units (id, task_id, unit_index, created_at, updated_at) VALUES ('u1', ?1, 0, 't', 't')",
            params![created.task_id],
        )
        .unwrap();

        let linked = finalize_screenplay(
            &conn,
            &FinalizeScreenplayInput {
                project_name: "测试电影2".into(),
                duration: "5分钟".into(),
                concept: Some("概念2".into()),
                scenes: vec![serde_json::json!({ "header": "S2", "body": "内容2" })],
                doctor: None,
                linked_script_task_id: Some(created.task_id.clone()),
            },
        )
        .unwrap();
        assert!(!linked.was_create);
        assert_eq!(linked.project_id, created.project_id);
        assert_eq!(linked.task_id, created.task_id);
        let tasks: i64 = conn
            .query_row("SELECT COUNT(*) FROM script_tasks", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tasks, 1);
        let body: String = conn
            .query_row(
                "SELECT script_body FROM script_outputs WHERE task_id = ?1 ORDER BY rowid DESC LIMIT 1",
                params![created.task_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(body.contains("内容2"));
        assert_eq!(get_assets_by_task(&conn, &linked.task_id).len(), 1);
        assert_eq!(seedance_list_units(&conn, &linked.task_id).len(), 1);

        // A linked task that is gone is replaced by a new one
        let recreated = finalize_screenplay(
            &conn,
            &FinalizeScreenplayInput {
                project_name: "测试电影3".into(),
                duration: "5分钟".into(),
                concept: None,
                scenes: vec![],
                doctor: None,
                linked_script_task_id: Some("gone".into()),
            },
        )
        .unwrap();
        assert!(recreated.was_create);
        assert_ne!(recreated.task_id, "gone");
    }

    #[test]
    fn schema_migrates_legacy_users_table_without_data_loss() {
        let conn = Connection::open_in_memory().unwrap();
        configure_connection(&conn).unwrap();
        conn.execute_batch(
            "CREATE TABLE users (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              username TEXT NOT NULL UNIQUE,
              email TEXT NOT NULL DEFAULT '',
              password_hash TEXT NOT NULL,
              salt TEXT NOT NULL,
              token TEXT,
              refresh_token TEXT,
              created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO users (username, email, password_hash, salt, token, refresh_token)
             VALUES ('legacy_user', 'legacy@example.com', 'oldhash', 'oldsalt', 'oldtok', 'oldref')",
            [],
        )
        .unwrap();

        // Run full create_tables including idempotent migration twice
        schema::create_tables(&conn).unwrap();
        schema::create_tables(&conn).unwrap();

        let mut stmt = conn.prepare("PRAGMA table_info(users)").unwrap();
        let cols: Vec<String> = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .filter_map(|r| r.ok())
            .collect();
        for expected in ["token_expires_at", "refresh_expires_at", "updated_at"] {
            assert!(
                cols.iter().any(|c| c == expected),
                "missing migrated column: {}",
                expected
            );
        }

        let (username, email, token_exp, refresh_exp, updated_at): (String, String, String, String, String) = conn
            .query_row(
                "SELECT username, email, token_expires_at, refresh_expires_at, updated_at FROM users WHERE username = 'legacy_user'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(username, "legacy_user");
        assert_eq!(email, "legacy@example.com");
        assert!(chrono::DateTime::parse_from_rfc3339(&token_exp).is_ok());
        assert!(chrono::DateTime::parse_from_rfc3339(&refresh_exp).is_ok());
        assert!(chrono::DateTime::parse_from_rfc3339(&updated_at).is_ok());

        // Backfilled legacy refresh token must be immediately refreshable & rotated
        let refreshed = auth_refresh(&conn, "oldref");
        assert!(refreshed["error"].is_null());
        assert!(refreshed["token"].is_string());
        assert!(refreshed["refreshToken"].is_string());
        assert_eq!(refreshed["user"]["username"], "legacy_user");
        assert_eq!(refreshed["user"]["email"], "legacy@example.com");
    }

    #[test]
    fn auth_register_validation_and_success() {
        let conn = setup_memory_db();

        assert!(auth_register(&conn, "", "secret123", "a@example.com")["error"].is_string());
        assert!(auth_register(&conn, "  ", "secret123", "a@example.com")["error"].is_string());
        assert!(auth_register(&conn, "bad\nname", "secret123", "a@example.com")["error"].is_string());
        let too_long = "u".repeat(65);
        assert!(auth_register(&conn, &too_long, "secret123", "a@example.com")["error"].is_string());
        assert!(auth_register(&conn, "validuser", "12345", "a@example.com")["error"].is_string());
        assert!(auth_register(&conn, "validuser", "secret123", "not-an-email")["error"].is_string());

        // 1-char username is allowed
        let one_char = auth_register(&conn, "a", "secret123", "");
        assert!(one_char["error"].is_null());
        assert_eq!(one_char["user"]["username"], "a");
        assert_eq!(one_char["user"]["email"], "");
        assert!(auth_login(&conn, "a", "secret123")["error"].is_null());

        let reg = auth_register(&conn, " validuser ", "secret123", " V@Example.com ");
        assert!(reg["error"].is_null());
        assert!(!reg["token"].as_str().unwrap().is_empty());
        assert!(!reg["refreshToken"].as_str().unwrap().is_empty());
        assert_eq!(reg["user"]["username"], "validuser");
        assert_eq!(reg["user"]["email"], "V@Example.com");
        assert!(reg["user"]["id"].as_i64().unwrap() > 0);

        let (stored_hash, token_exp, refresh_exp, updated_at): (String, String, String, String) = conn
            .query_row(
                "SELECT password_hash, token_expires_at, refresh_expires_at, updated_at FROM users WHERE username = 'validuser'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .unwrap();
        assert!(stored_hash.starts_with("v2:60000:"));
        assert!(chrono::DateTime::parse_from_rfc3339(&token_exp).is_ok());
        assert!(chrono::DateTime::parse_from_rfc3339(&refresh_exp).is_ok());
        assert!(chrono::DateTime::parse_from_rfc3339(&updated_at).is_ok());

        // Duplicate username rejected
        let dup = auth_register(&conn, "validuser", "otherpass", "x@example.com");
        assert_eq!(dup["error"], "用户名已被注册");

        // Duplicate non-empty email rejected case-insensitively
        let dup_email = auth_register(&conn, "otheruser", "otherpass", "v@example.com");
        assert_eq!(dup_email["error"], "该邮箱已被注册");

        // Case-insensitive email login succeeds
        let email_login = auth_login(&conn, " v@EXAMPLE.COM ", "secret123");
        assert!(email_login["error"].is_null());
        assert_eq!(email_login["user"]["username"], "validuser");
        assert_eq!(email_login["user"]["email"], "V@Example.com");
    }

    #[test]
    fn auth_login_v2_and_legacy_auto_upgrade() {
        let conn = setup_memory_db();

        // v2 user
        let reg = auth_register(&conn, "bob", "password99", "bob@example.com");
        assert!(reg["token"].is_string());
        let wrong = auth_login(&conn, "bob", "wrongpass");
        assert!(wrong["error"].is_string());
        let ok_v2 = auth_login(&conn, "bob", "password99");
        assert!(ok_v2["error"].is_null());
        assert!(!ok_v2["token"].as_str().unwrap().is_empty());
        assert!(!ok_v2["refreshToken"].as_str().unwrap().is_empty());
        assert_eq!(ok_v2["user"]["username"], "bob");
        assert_eq!(ok_v2["user"]["email"], "bob@example.com");

        // Backwards compatibility with existing v2:100000: rows (must not fail or downgrade)
        let salt_100k = "salt-100k-compat";
        let hash_100k = hash_password_v2_rounds("compatpass", salt_100k, 100_000);
        assert!(hash_100k.starts_with("v2:100000:"));
        conn.execute(
            "INSERT INTO users (username, email, password_hash, salt) VALUES ('u100k', 'u100k@example.com', ?1, ?2)",
            params![hash_100k, salt_100k],
        )
        .unwrap();
        let compat_ok = auth_login(&conn, "u100k", "compatpass");
        assert!(compat_ok["error"].is_null());
        let stored_after: String = conn
            .query_row(
                "SELECT password_hash FROM users WHERE username = 'u100k'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(stored_after, hash_100k);

        // Legacy single-round SHA-256 user auto-upgrades to v2:60000: on login
        let legacy_salt = "legacy-salt-value";
        let legacy_hash = legacy_hash_password("oldpass123", legacy_salt);
        assert!(!legacy_hash.starts_with("v2:"));
        conn.execute(
            "INSERT INTO users (username, email, password_hash, salt) VALUES ('carol', 'c@example.com', ?1, ?2)",
            params![legacy_hash, legacy_salt],
        )
        .unwrap();

        let bad_legacy = auth_login(&conn, "carol", "nope1234");
        assert!(bad_legacy["error"].is_string());

        let upgraded = auth_login(&conn, "carol", "oldpass123");
        assert!(upgraded["error"].is_null());
        assert!(upgraded["token"].is_string());

        let new_stored: String = conn
            .query_row(
                "SELECT password_hash FROM users WHERE username = 'carol'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(new_stored.starts_with("v2:60000:"));

        // Subsequent login still succeeds against upgraded v2 hash
        let second = auth_login(&conn, "carol", "oldpass123");
        assert!(second["error"].is_null());
    }

    #[test]
    fn auth_refresh_validation_expiry_and_rotation() {
        let conn = setup_memory_db();

        assert!(auth_refresh(&conn, "")["error"].is_string());
        assert!(auth_refresh(&conn, "   ")["error"].is_string());
        assert!(auth_refresh(&conn, "nonexistent")["error"].is_string());

        let reg = auth_register(&conn, "dave", "pass123456", "d@example.com");
        let old_token = reg["token"].as_str().unwrap().to_string();
        let old_refresh = reg["refreshToken"].as_str().unwrap().to_string();

        // Valid refresh rotates both token and refreshToken
        let rotated = auth_refresh(&conn, &old_refresh);
        assert!(rotated["error"].is_null());
        let new_token = rotated["token"].as_str().unwrap().to_string();
        let new_refresh = rotated["refreshToken"].as_str().unwrap().to_string();
        assert_ne!(new_token, old_token);
        assert_ne!(new_refresh, old_refresh);
        assert_eq!(rotated["user"]["username"], "dave");

        // Old refresh token is invalidated
        assert!(auth_refresh(&conn, &old_refresh)["error"].is_string());

        // Legacy NULL refresh_expires_at is accepted once and rotated to fresh expiry
        conn.execute(
            "UPDATE users SET refresh_expires_at = NULL WHERE username = 'dave'",
            [],
        )
        .unwrap();
        let migrated = auth_refresh(&conn, &new_refresh);
        assert!(migrated["error"].is_null());
        let migrated_refresh = migrated["refreshToken"].as_str().unwrap().to_string();
        let migrated_exp: String = conn
            .query_row(
                "SELECT refresh_expires_at FROM users WHERE username = 'dave'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(chrono::DateTime::parse_from_rfc3339(&migrated_exp).is_ok());

        // Malformed timestamp is rejected
        conn.execute(
            "UPDATE users SET refresh_expires_at = 'not-a-timestamp' WHERE username = 'dave'",
            [],
        )
        .unwrap();
        assert!(auth_refresh(&conn, &migrated_refresh)["error"].is_string());

        // Expired refresh token is rejected
        let past = (chrono::Utc::now() - chrono::Duration::days(1))
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string();
        conn.execute(
            "UPDATE users SET refresh_expires_at = ?1 WHERE username = 'dave'",
            params![past],
        )
        .unwrap();
        assert!(auth_refresh(&conn, &migrated_refresh)["error"].is_string());
    }

    #[test]
    fn auth_current_user_logout_and_password_flows() {
        let conn = setup_memory_db();

        // Register user with email and user without email
        let reg = auth_register(&conn, "eve", "pass1111", "53123456@qq.com");
        let token = reg["token"].as_str().unwrap().to_string();
        let refresh = reg["refreshToken"].as_str().unwrap().to_string();

        // auth_get_current_user
        assert!(auth_get_current_user(&conn, "")["error"].is_string());
        assert!(auth_get_current_user(&conn, "badtok")["error"].is_string());
        let me = auth_get_current_user(&conn, &token);
        assert!(me["error"].is_null());
        assert_eq!(me["user"]["username"], "eve");
        assert_eq!(me["user"]["email"], "53123456@qq.com");
        assert!(me["user"]["createdAt"].is_string());

        // Legacy NULL token_expires_at accepted
        conn.execute(
            "UPDATE users SET token_expires_at = NULL WHERE username = 'eve'",
            [],
        )
        .unwrap();
        assert!(auth_get_current_user(&conn, &token)["error"].is_null());

        // Expired token rejected
        let past = (chrono::Utc::now() - chrono::Duration::hours(1))
            .format("%Y-%m-%dT%H:%M:%S%.3fZ")
            .to_string();
        conn.execute(
            "UPDATE users SET token_expires_at = ?1 WHERE username = 'eve'",
            params![past],
        )
        .unwrap();
        assert!(auth_get_current_user(&conn, &token)["error"].is_string());

        // Restore fresh token via refresh
        let ref_res = auth_refresh(&conn, &refresh);
        let tok2 = ref_res["token"].as_str().unwrap().to_string();
        let ref2 = ref_res["refreshToken"].as_str().unwrap().to_string();

        // auth_change_password: wrong current password, too-short new password, then valid change
        assert!(auth_change_password(&conn, &tok2, "wrong", "newpass22")["error"].is_string());
        assert!(auth_change_password(&conn, &tok2, "pass1111", "12345")["error"].is_string());
        let changed = auth_change_password(&conn, &tok2, "pass1111", "newpass22");
        assert_eq!(changed["success"], true);
        let tok3 = changed["token"].as_str().unwrap().to_string();
        let ref3 = changed["refreshToken"].as_str().unwrap().to_string();
        assert_ne!(tok3, tok2);
        assert_ne!(ref3, ref2);
        assert!(auth_get_current_user(&conn, &tok2)["error"].is_string());
        assert!(auth_login(&conn, "eve", "pass1111")["error"].is_string());
        assert!(auth_login(&conn, "eve", "newpass22")["error"].is_null());

        // auth_logout invalidates both token and refresh_token
        let login_res = auth_login(&conn, "eve", "newpass22");
        let tok4 = login_res["token"].as_str().unwrap().to_string();
        let ref4 = login_res["refreshToken"].as_str().unwrap().to_string();
        let logout_res = auth_logout(&conn, &tok4, &ref4);
        assert_eq!(logout_res["success"], true);
        assert!(auth_get_current_user(&conn, &tok4)["error"].is_string());
        assert!(auth_refresh(&conn, &ref4)["error"].is_string());

        // auth_reset_password: wrong email rejected, valid case-insensitive email succeeds
        assert!(auth_reset_password(&conn, "eve", "wrong@qq.com", "resetpass33")["error"].is_string());
        assert!(auth_reset_password(&conn, "eve", "", "resetpass33")["error"].is_string());
        assert!(auth_reset_password(&conn, "eve", "53123456@QQ.COM", "123")["error"].is_string());
        let reset_ok = auth_reset_password(&conn, "eve", "53123456@QQ.COM", "resetpass33");
        assert_eq!(reset_ok["success"], true);
        assert_eq!(reset_ok["user"]["username"], "eve");
        assert!(reset_ok["token"].is_string());
        assert!(reset_ok["refreshToken"].is_string());
        assert!(auth_login(&conn, "eve", "resetpass33")["error"].is_null());

        // auth_reset_password via email in username field
        let reset_by_email = auth_reset_password(&conn, "53123456@qq.com", "53123456@qq.com", "resetpass44");
        assert_eq!(reset_by_email["success"], true);
        assert!(auth_login(&conn, "eve", "resetpass44")["error"].is_null());

        // auth_reset_password for empty-email account works by username only
        let no_email = auth_register(&conn, "frank", "frankpass", "");
        assert!(no_email["error"].is_null());
        let reset_no_email = auth_reset_password(&conn, "frank", "", "franknew99");
        assert_eq!(reset_no_email["success"], true);
        assert_eq!(reset_no_email["user"]["username"], "frank");
        assert!(auth_login(&conn, "frank", "franknew99")["error"].is_null());

        // auth_list_local_accounts exposes only non-sensitive fields and masks emails
        let accounts = auth_list_local_accounts(&conn);
        assert_eq!(accounts.len(), 2);
        for acc in &accounts {
            assert!(acc.get("password_hash").is_none());
            assert!(acc.get("passwordHash").is_none());
            assert!(acc.get("salt").is_none());
            assert!(acc.get("token").is_none());
            assert!(acc.get("refreshToken").is_none());
            assert!(acc.get("refresh_token").is_none());
            assert!(acc.get("email").is_none());
        }
        let eve_entry = accounts.iter().find(|a| a["username"] == "eve").unwrap();
        assert_eq!(eve_entry["hasEmail"], true);
        assert_eq!(eve_entry["maskedEmail"], "53***@qq.com");
        let frank_entry = accounts.iter().find(|a| a["username"] == "frank").unwrap();
        assert_eq!(frank_entry["hasEmail"], false);
        assert_eq!(frank_entry["maskedEmail"], "");
    }

    #[test]
    fn image_and_video_generation_load_and_review_roundtrip() {
        let conn = setup_memory_db();

        // Image: create via save_image_generation_result with structured sections
        let img_sections = vec![
            serde_json::json!({ "title": "镜头一", "lines": ["近景雨夜街头", "霓虹倒影"] }),
            serde_json::json!({ "title": "镜头二", "content": "林晚回头凝视" }),
        ];
        let img_input = serde_json::json!({
            "mode": "storyboard",
            "sourceScript": "雨夜街头回退剧本",
            "visualStyle": "赛博电影感",
            "imageGoal": "情绪特写"
        });
        let img_res = save_image_generation_result(&conn, &img_input, &img_sections, "{\"ok\":true}").unwrap();
        let img_pid = img_res["projectId"].as_str().unwrap().to_string();
        let img_tid = img_res["taskId"].as_str().unwrap().to_string();
        assert_eq!(img_res["sections"].as_array().unwrap().len(), 2);
        assert!(img_res["generatedAt"].is_string());

        let img_content = load_image_task_content(&conn, &img_tid).unwrap();
        assert!(img_content.contains("【镜头一】"));
        assert!(img_content.contains("近景雨夜街头\n霓虹倒影"));
        assert!(img_content.contains("林晚回头凝视"));

        // Regenerate on existingProjectId & existingTaskId
        let img_regen = save_image_generation_result(
            &conn,
            &serde_json::json!({
                "existingProjectId": img_pid,
                "existingTaskId": img_tid,
                "mode": "storyboard"
            }),
            &[],
            "{}",
        )
        .unwrap();
        assert_eq!(img_regen["projectId"], img_pid);
        assert_eq!(img_regen["taskId"], img_tid);

        // With latest output empty, fallback to source_script
        let img_fallback = load_image_task_content(&conn, &img_tid).unwrap();
        assert_eq!(img_fallback, "雨夜街头回退剧本");

        // Save image review with real float score rounded & clamped
        let img_review = save_image_review_result(
            &conn,
            &img_tid,
            &serde_json::json!({
                "score": 92.6,
                "status": "passed",
                "summary": "构图光影到位",
                "issues": [],
                "suggestions": ["可增强景深"],
                "model": "gpt-4o"
            }),
        )
        .unwrap();
        assert_eq!(img_review["score"], 93);
        assert_eq!(img_review["status"], "passed");
        assert_eq!(img_review["summary"], "构图光影到位");
        assert!(img_review["createdAt"].is_string());

        let persisted_score: i64 = conn
            .query_row(
                "SELECT score FROM image_review_records WHERE task_id = ?1 ORDER BY created_at DESC LIMIT 1",
                params![img_tid],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(persisted_score, 93);

        // Video: create, load, fallback, review
        let vid_sections = vec![serde_json::json!({ "title": "动态一", "content": "镜头缓慢推近" })];
        let vid_res = save_video_generation_result(
            &conn,
            &serde_json::json!({
                "mode": "motion",
                "scriptBeats": "视频回退节拍",
                "videoStyle": "纪实手持",
                "motionFocus": "推进"
            }),
            &vid_sections,
            "{\"v\":1}",
        )
        .unwrap();
        let vid_tid = vid_res["taskId"].as_str().unwrap().to_string();
        let vid_content = load_video_task_content(&conn, &vid_tid).unwrap();
        assert!(vid_content.contains("镜头缓慢推近"));

        let vid_review = save_video_review_result(
            &conn,
            &vid_tid,
            &serde_json::json!({
                "score": 68,
                "status": "failed",
                "summary": "运镜节奏偏慢"
            }),
        )
        .unwrap();
        assert_eq!(vid_review["score"], 68);
        assert_eq!(vid_review["status"], "failed");

        // Task with no content errors cleanly
        let empty_vid = save_video_draft(
            &conn,
            &ImageVideoDraftInput {
                mode: "single".into(),
                source_script: None,
                visual_style: None,
                image_goal: None,
                script_beats: None,
                video_style: None,
                motion_focus: None,
                project_id: None,
            },
        );
        assert!(load_video_task_content(&conn, &empty_vid.task_id).is_err());
        assert!(load_image_task_content(&conn, "missing-task").is_err());
    }

    #[test]
    fn run_quality_check_uses_real_evaluation() {
        let conn = setup_memory_db();
        let draft = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "质检测试".into(),
                genre: None,
                style: None,
                duration: None,
            },
        );

        // Empty task should not pass with a fake hardcoded score
        let empty_qc = run_quality_check(&conn, &draft.task_id);
        assert_eq!(empty_qc["passed"], false);
        assert!(empty_qc["score"].as_i64().unwrap() < 80);

        // Populate prompt output + failed seedance unit
        let t = now();
        conn.execute(
            "INSERT INTO prompt_output_records (id, task_id, grid_groups_json, seedance_groups_json, created_at)
             VALUES (?1, ?2, ?3, '[]', ?4)",
            params![
                uuid(),
                draft.task_id,
                r#"[{"title":"组1","prompt":"高质量电影感雨夜街头远景，冷暖光影对比强烈，缓慢推镜，35mm胶片质感，细雨反光"}]"#,
                t
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO seedance_units (id, task_id, unit_index, status, copy_area, error_message, created_at, updated_at)
             VALUES (?1, ?2, 0, 'failed', '', 'timeout', ?3, ?3)",
            params![uuid(), draft.task_id, t],
        )
        .unwrap();

        let failed_qc = run_quality_check(&conn, &draft.task_id);
        assert_eq!(failed_qc["passed"], false);

        // Fix unit to done with substantial copy_area
        conn.execute(
            "UPDATE seedance_units SET status = 'done', copy_area = '镜头从雨幕中缓缓推向主角林晚，她握紧怀表转身离去，霓虹灯光映出地面水洼波纹。', error_message = NULL WHERE task_id = ?1",
            params![draft.task_id],
        )
        .unwrap();

        let done_qc = run_quality_check(&conn, &draft.task_id);
        assert!(done_qc["score"].as_i64().unwrap() > failed_qc["score"].as_i64().unwrap());
    }

    #[test]
    fn pi_usage_logs_record_and_summary() {
        let conn = setup_memory_db();

        let empty = get_pi_usage_summary(&conn);
        assert_eq!(empty["totalTokens"], 0);
        assert_eq!(empty["totalCostUsd"], 0.0);
        assert_eq!(empty["byProvider"].as_array().unwrap().len(), 0);
        assert_eq!(empty["recentLogs"].as_array().unwrap().len(), 0);

        record_pi_usage(
            &conn,
            Some("screenplay:p1:step1"),
            "anthropic",
            "claude-sonnet-4-20250514",
            &serde_json::json!({
                "input": 100,
                "output": 50,
                "cacheRead": 20,
                "cacheWrite": 10,
                "totalTokens": 180,
                "cost": { "total": 0.0125 }
            }),
            Some("stop"),
        )
        .unwrap();

        record_pi_usage(
            &conn,
            Some("  "),
            "deepseek",
            "deepseek-reasoner",
            &serde_json::json!({
                "input": 200,
                "output": 300,
                "cost": { "total": 0.0025 }
            }),
            None,
        )
        .unwrap();

        // Insert 32 more logs to verify recentLogs caps at 30
        for i in 0..32 {
            record_pi_usage(
                &conn,
                Some(&format!("sess-{}", i)),
                "openai",
                "gpt-4.1",
                &serde_json::json!({
                    "input": 10,
                    "output": 5,
                    "totalTokens": 15,
                    "cost": { "total": 0.001 }
                }),
                Some("stop"),
            )
            .unwrap();
        }

        let summary = get_pi_usage_summary(&conn);
        assert_eq!(summary["totalTokens"], 180 + 500 + 32 * 15);
        let cost = summary["totalCostUsd"].as_f64().unwrap();
        assert!((cost - 0.047).abs() < 1e-9, "unexpected total cost: {}", cost);
        assert_eq!(summary["byProvider"].as_array().unwrap().len(), 3);
        assert_eq!(summary["recentLogs"].as_array().unwrap().len(), 30);
        assert_eq!(summary["recentLogs"][0]["provider"], "openai");
        assert_eq!(summary["recentLogs"][0]["sessionKey"], "sess-31");
    }

    #[test]
    fn pi_contexts_save_update_and_get() {
        let conn = setup_memory_db();

        assert!(get_pi_context(&conn, "missing").is_none());
        assert!(get_pi_context(&conn, "   ").is_none());
        assert!(save_pi_context(&conn, "  ", "openai", "gpt-4.1", &serde_json::json!({})).is_err());

        let ctx1 = serde_json::json!({
            "systemPrompt": "你是编剧",
            "messages": [{ "role": "user", "content": "开场雨夜" }]
        });
        save_pi_context(&conn, "screenplay:1", "anthropic", "claude-sonnet-4-20250514", &ctx1)
            .unwrap();

        let loaded1 = get_pi_context(&conn, "screenplay:1").unwrap();
        assert_eq!(loaded1["sessionKey"], "screenplay:1");
        assert_eq!(loaded1["provider"], "anthropic");
        assert_eq!(loaded1["modelId"], "claude-sonnet-4-20250514");
        assert_eq!(loaded1["context"], ctx1);
        assert!(loaded1["updatedAt"].is_string());

        // Upsert cross-provider handoff
        let ctx2 = serde_json::json!({
            "systemPrompt": "你是编剧",
            "messages": [
                { "role": "user", "content": "开场雨夜" },
                { "role": "assistant", "content": "第一幕..." }
            ]
        });
        save_pi_context(&conn, "screenplay:1", "openai", "gpt-4.1", &ctx2).unwrap();

        let loaded2 = get_pi_context(&conn, "screenplay:1").unwrap();
        assert_eq!(loaded2["provider"], "openai");
        assert_eq!(loaded2["modelId"], "gpt-4.1");
        assert_eq!(loaded2["context"], ctx2);
    }

    #[test]
    fn media_generations_crud_and_status_update() {
        let conn = setup_memory_db();
        let draft = save_script_draft(
            &conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "媒体测试".into(),
                genre: None,
                style: None,
                duration: None,
            },
        );

        save_media_generation(
            &conn,
            &serde_json::json!({
                "id": "img-1",
                "kind": "image",
                "taskId": draft.task_id,
                "unitIndex": 0,
                "prompt": "雨夜霓虹",
                "model": "gpt-image-1",
                "provider": "openai",
                "status": "completed",
                "filePath": "/tmp/img-1.png",
                "dataUrl": "data:image/png;base64,AAA",
                "mimeType": "image/png"
            }),
        )
        .unwrap();

        save_media_generation(
            &conn,
            &serde_json::json!({
                "id": "vid-1",
                "kind": "video",
                "taskId": draft.task_id,
                "unitIndex": 1,
                "prompt": "镜头推近",
                "model": "sora",
                "provider": "openai",
                "status": "queued",
                "jobId": "job-123"
            }),
        )
        .unwrap();

        let all = list_media_generations(&conn, None, Some(&draft.task_id));
        assert_eq!(all.len(), 2);
        assert_eq!(list_media_generations(&conn, Some("image"), None).len(), 1);
        assert_eq!(list_media_generations(&conn, Some("video"), None).len(), 1);

        update_media_generation_status(
            &conn,
            "job-123",
            &serde_json::json!({
                "status": "completed",
                "videoUrl": "https://example.com/v.mp4",
                "filePath": "/tmp/job-123.mp4",
                "mimeType": "video/mp4"
            }),
        )
        .unwrap();

        let videos = list_media_generations(&conn, Some("video"), Some(&draft.task_id));
        assert_eq!(videos.len(), 1);
        assert_eq!(videos[0]["status"], "completed");
        assert_eq!(videos[0]["videoUrl"], "https://example.com/v.mp4");
        assert_eq!(videos[0]["filePath"], "/tmp/job-123.mp4");
        assert!(videos[0]["errorMessage"].is_null());

        // Failed update records errorMessage
        update_media_generation_status(
            &conn,
            "job-123",
            &serde_json::json!({
                "status": "failed",
                "error": "upstream timeout"
            }),
        )
        .unwrap();
        let videos_failed = list_media_generations(&conn, Some("video"), None);
        assert_eq!(videos_failed[0]["status"], "failed");
        assert_eq!(videos_failed[0]["errorMessage"], "upstream timeout");

        // Delete one record
        delete_media_generation(&conn, "img-1").unwrap();
        assert_eq!(list_media_generations(&conn, None, None).len(), 1);
        assert!(delete_media_generation(&conn, "   ").is_err());
        assert!(update_media_generation_status(&conn, " ", &serde_json::json!({})).is_err());
    }

    #[test]
    fn cancelled_media_never_comes_back() {
        let conn = setup_memory_db();
        save_media_response(
            &conn,
            &serde_json::json!({ "id": "img-1", "kind": "image", "status": "cancelled" }),
        )
        .unwrap();
        assert!(list_media_generations(&conn, None, None).is_empty());

        save_media_response(
            &conn,
            &serde_json::json!({ "kind": "video", "status": "queued", "jobId": "job-1" }),
        )
        .unwrap();
        for (status, url) in [("cancelled", ""), ("completed", "https://example.com/v.mp4")] {
            update_media_generation_status(
                &conn,
                "job-1",
                &serde_json::json!({ "status": status, "videoUrl": url }),
            )
            .unwrap();
            let rows = list_media_generations(&conn, None, None);
            assert_eq!(rows[0]["status"], "cancelled");
            assert!(rows[0]["videoUrl"].is_null());
        }
    }

    #[test]
    fn project_archive_export_import_roundtrip_with_fresh_ids() {
        let tmp_dir = std::env::temp_dir().join(format!("cineforge-archive-test-{}", uuid()));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let prev_dir = crate::services::screenplay_store::set_test_dir(Some(tmp_dir.clone()));

        let conn = setup_memory_db();
        let gen = save_script_generation(
            &conn,
            &ScriptGenerationInput {
                mode: "plot".into(),
                duration: Some("2分钟".into()),
                input_summary: "末班地铁的失物招领".into(),
                style_preset: None,
                genres: None,
                audience: None,
                tone: None,
                ending: None,
                output_mode: None,
                episodes: None,
                custom_style: None,
                existing_project_id: None,
                existing_task_id: None,
            },
            vec![ScriptSection {
                title: "第一幕".into(),
                content: "站台灯光闪烁，林晚拾起一只停摆的怀表。".into(),
            }],
            vec![serde_json::json!({ "name": "林晚", "role": "主角" })],
            None,
        );

        update_assets(
            &conn,
            &gen.task_id,
            r#"[{"name":"林晚","role":"主角"}]"#,
            r#"[{"name":"末班地铁站台"}]"#,
            r#"[{"name":"怀表"}]"#,
        );

        let t = now();
        conn.execute(
            "INSERT INTO seedance_analysis (task_id, paragraph_index_json, structure_type, emotion_map_json, units_plan_json, total_sec, total_units, created_at, updated_at)
             VALUES (?1, '[]', 'linear', '[]', '[]', 15, 1, ?2, ?2)",
            params![gen.task_id, t],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO seedance_units (id, task_id, unit_index, duration_sec, scene_type, sub_shot_count, copy_area, note_area_json, status, retry_count, created_at, updated_at)
             VALUES (?1, ?2, 0, 15, 'dialogue', 2, '分镜内容', '{}', 'done', 0, ?3, ?3)",
            params![uuid(), gen.task_id, t],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO prompt_output_records (id, task_id, grid_groups_json, seedance_groups_json, generation_model, created_at)
             VALUES (?1, ?2, '[{\"title\":\"G1\",\"prompt\":\"雨夜站台\"}]', '[]', 'gpt-4.1', ?3)",
            params![uuid(), gen.task_id, t],
        )
        .unwrap();
        save_media_generation(
            &conn,
            &serde_json::json!({
                "id": "orig-media-1",
                "kind": "image",
                "taskId": gen.task_id,
                "unitIndex": 0,
                "prompt": "雨夜站台",
                "status": "completed",
                "dataUrl": "data:image/png;base64,BBB",
                "mimeType": "image/png"
            }),
        )
        .unwrap();

        let archive = export_project_archive(&conn, Some(&gen.project_id), None).unwrap();
        assert_eq!(archive["version"], "3.1.0");
        assert!(archive["exportedAt"].is_string());
        assert_eq!(archive["project"]["id"], gen.project_id);
        assert_eq!(archive["scriptTask"]["id"], gen.task_id);
        assert_eq!(archive["scriptOutputs"].as_array().unwrap().len(), 1);
        assert_eq!(archive["assets"].as_array().unwrap().len(), 3);
        assert_eq!(archive["seedanceAnalysis"]["structureType"], "linear");
        assert_eq!(archive["seedanceUnits"].as_array().unwrap().len(), 1);
        assert_eq!(archive["promptOutput"]["generationModel"], "gpt-4.1");
        assert_eq!(archive["mediaGenerations"].as_array().unwrap().len(), 1);

        let archive_str = serde_json::to_string(&archive).unwrap();
        let imported = import_project_archive(&conn, &archive_str).unwrap();
        let new_pid = imported["projectId"].as_str().unwrap().to_string();
        let new_tid = imported["taskId"].as_str().unwrap().to_string();

        // Must allocate fresh non-colliding IDs
        assert_ne!(new_pid, gen.project_id);
        assert_ne!(new_tid, gen.task_id);
        assert_eq!(imported["projectName"], archive["project"]["name"]);

        let loaded = load_script_task(&conn, &new_tid).unwrap();
        assert_eq!(loaded["projectId"], new_pid);
        assert_eq!(loaded["assets"].as_array().unwrap().len(), 3);
        assert_eq!(loaded["sections"][0]["title"], "第一幕");

        let new_units = seedance_list_units(&conn, &new_tid);
        assert_eq!(new_units.len(), 1);
        assert_eq!(new_units[0]["copyArea"], "分镜内容");

        let new_media = list_media_generations(&conn, None, Some(&new_tid));
        assert_eq!(new_media.len(), 1);
        assert_ne!(new_media[0]["id"], "orig-media-1");
        assert_eq!(new_media[0]["prompt"], "雨夜站台");

        // Original project remains untouched
        assert_eq!(get_projects(&conn).len(), 2);

        // Validation rejects empty / invalid JSON
        assert!(import_project_archive(&conn, "").is_err());
        assert!(import_project_archive(&conn, "{bad").is_err());
        assert!(import_project_archive(&conn, "[]").is_err());
        assert!(import_project_archive(&conn, "{}").is_err());
        assert!(export_project_archive(&conn, None, None).is_err());

        crate::services::screenplay_store::set_test_dir(prev_dir);
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    /// A temporary screenplay store for one test.
    struct TempProjects {
        dir: std::path::PathBuf,
        prev: Option<std::path::PathBuf>,
    }

    impl TempProjects {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("cineforge-archive-test-{}", uuid()));
            std::fs::create_dir_all(&dir).unwrap();
            let prev = screenplay_store::set_test_dir(Some(dir.clone()));
            Self { dir, prev }
        }
    }

    impl Drop for TempProjects {
        fn drop(&mut self) {
            screenplay_store::set_test_dir(self.prev.take());
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn draft_task(conn: &Connection) -> ScriptDraftResult {
        save_script_draft(
            conn,
            &ScriptDraftInput {
                mode: "plot".into(),
                input_summary: "末班地铁的失物招领".into(),
                genre: None,
                style: None,
                duration: None,
            },
        )
    }

    /// A screenplay record as the app creates it, with a script in step 5.
    fn screenplay_with_script(name: &str, script: &str) -> String {
        let init = serde_json::from_value(serde_json::json!({ "name": name })).unwrap();
        let rec = screenplay_store::create_project(init);
        assert!(screenplay_store::update_active_step_structured(
            &rec.project_id,
            5,
            serde_json::json!({ "content": script })
        ));
        rec.project_id
    }

    fn table_counts(conn: &Connection) -> Vec<i64> {
        [
            "projects",
            "script_tasks",
            "script_outputs",
            "asset_records",
            "seedance_analysis",
            "seedance_units",
            "prompt_output_records",
            "media_generations",
        ]
        .iter()
        .map(|table| {
            conn.query_row(&format!("SELECT COUNT(*) FROM {}", table), [], |r| r.get(0))
                .unwrap()
        })
        .collect()
    }

    /// An archive with at least one row for every table.
    fn full_archive() -> String {
        serde_json::json!({
            "version": "3.1.0",
            "project": { "name": "怀表" },
            "scriptTask": { "mode": "plot" },
            "scriptOutputs": [{ "scriptBody": "第一场 · 站台" }],
            "assets": [{ "assetType": "prop", "assetDataJson": "[]" }],
            "seedanceAnalysis": { "structureType": "linear" },
            "seedanceUnits": [{ "unitIndex": 0, "copyArea": "推近" }],
            "promptOutput": { "gridGroupsJson": "[]" },
            "mediaGenerations": [{ "kind": "image", "prompt": "站台" }]
        })
        .to_string()
    }

    #[test]
    fn update_script_body_inserts_updates_and_rejects_missing_task() {
        let conn = setup_memory_db();
        let task_id = draft_task(&conn).task_id;
        let bodies = || -> Vec<(String, Option<String>)> {
            conn.prepare(
                "SELECT script_body, raw_response FROM script_outputs ORDER BY created_at DESC",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
        };

        // A task without any output gets its first row
        assert!(update_script_body(&conn, &task_id, "初稿").unwrap());
        assert_eq!(bodies(), [("初稿".to_string(), None)]);

        // With several rows only the newest changes, and the model's response stays
        conn.execute(
            "INSERT INTO script_outputs (id, task_id, script_body, raw_response, created_at)
             VALUES ('newest', ?1, '二稿', 'model text', '2999-01-01T00:00:00.000Z')",
            params![task_id],
        )
        .unwrap();
        assert!(update_script_body(&conn, &task_id, "二稿改").unwrap());
        assert_eq!(
            bodies(),
            [
                ("二稿改".to_string(), Some("model text".to_string())),
                ("初稿".to_string(), None),
            ]
        );

        // A missing task is an answer, a database error is not
        assert!(!update_script_body(&conn, "missing", "丢失").unwrap());
        assert_eq!(bodies().len(), 2);
        conn.execute_batch("DROP TABLE script_outputs").unwrap();
        assert!(update_script_body(&conn, &task_id, "三稿").is_err());
    }

    #[test]
    fn export_accepts_screenplay_ids() {
        let _projects = TempProjects::new();
        let conn = setup_memory_db();
        let script = "第一场 · 站台 · 夜 · 内\n\n林晚拾起一只停摆的怀表。";
        let sp_id = screenplay_with_script("末班地铁", script);

        // Without a linked task the screenplay record is the whole project
        let unlinked = export_project_archive(&conn, Some(&sp_id), None).unwrap();
        assert!(unlinked["project"].is_null());
        assert_eq!(unlinked["screenplayProject"]["projectId"], sp_id);
        let imported = import_project_archive(&conn, &unlinked.to_string()).unwrap();
        assert_eq!(imported["projectName"], "末班地铁");
        let new_id = imported["projectId"].as_str().unwrap();
        let rec = screenplay_store::load_project(new_id).unwrap();
        assert_eq!(rec.init.name.as_deref(), Some("末班地铁"));
        assert_eq!(extract_script_from_steps(&rec, &[5]).as_deref(), Some(script));
        assert_eq!(extract_script_from_steps(&rec, &[8]).as_deref(), Some(script));
        let task = load_script_task(&conn, imported["taskId"].as_str().unwrap()).unwrap();
        assert_eq!(task["outputs"][0]["scriptBody"], script);

        // With one, the task is found with or without being named
        let linked = crate::services::screenplay::finalize_to_script_task(&conn, &sp_id).unwrap();
        let task_id = linked["scriptTaskId"].as_str().unwrap();
        for requested_task in [Some(task_id), None] {
            let archive = export_project_archive(&conn, Some(&sp_id), requested_task).unwrap();
            assert_eq!(archive["project"]["id"], linked["projectId"]);
            assert_eq!(archive["project"]["name"], "末班地铁");
            assert_eq!(archive["scriptTask"]["id"], task_id);
            assert_eq!(archive["screenplayProject"]["projectId"], sp_id);
        }

        // When the task is gone, the screenplay record is still exported
        delete_script_task(&conn, task_id);
        let archive = export_project_archive(&conn, Some(&sp_id), Some(task_id)).unwrap();
        assert!(archive["scriptTask"].is_null());
        assert_eq!(archive["screenplayProject"]["projectId"], sp_id);

        assert!(export_project_archive(&conn, Some("sp_missing"), None).is_err());
    }

    #[test]
    fn import_prefers_the_screenplay_record_over_older_copies() {
        let _projects = TempProjects::new();
        let conn = setup_memory_db();
        let sp_id = screenplay_with_script("怀表", "改过的剧本");
        let mut archive = export_project_archive(&conn, Some(&sp_id), None).unwrap();
        archive["scriptTask"] = serde_json::json!({ "inputSummary": "一段梗概" });
        archive["scriptOutputs"] = serde_json::json!([{ "scriptBody": "较早的剧本" }]);

        let imported = import_project_archive(&conn, &archive.to_string()).unwrap();
        assert_eq!(imported["projectName"], "怀表");
        let rec = screenplay_store::load_project(imported["projectId"].as_str().unwrap()).unwrap();
        assert_eq!(extract_script_from_steps(&rec, &[8, 5]).as_deref(), Some("改过的剧本"));
        let task = load_script_task(&conn, imported["taskId"].as_str().unwrap()).unwrap();
        assert_eq!(task["outputs"].as_array().unwrap().len(), 1);
        assert_eq!(task["outputs"][0]["scriptBody"], "改过的剧本");
    }

    #[test]
    fn export_fails_when_a_table_cannot_be_read() {
        let _projects = TempProjects::new();
        for table in [
            "script_outputs",
            "asset_records",
            "seedance_analysis",
            "seedance_units",
            "prompt_output_records",
            "media_generations",
        ] {
            let conn = setup_memory_db();
            let draft = draft_task(&conn);
            let export = || export_project_archive(&conn, Some(&draft.project_id), None);
            assert!(export().is_ok());
            conn.execute_batch(&format!("DROP TABLE {}", table)).unwrap();
            assert!(export().is_err(), "{} was skipped", table);
        }
    }

    #[test]
    fn export_includes_every_media_row_without_local_paths() {
        let _projects = TempProjects::new();
        let conn = setup_memory_db();
        let draft = draft_task(&conn);
        for i in 0..205 {
            save_media_generation(
                &conn,
                &serde_json::json!({
                    "id": format!("img-{}", i),
                    "kind": "image",
                    "taskId": draft.task_id,
                    "filePath": "/Users/someone/img.png",
                    "dataUrl": "data:image/png;base64,AAAA"
                }),
            )
            .unwrap();
        }

        let archive = export_project_archive(&conn, Some(&draft.project_id), None).unwrap();
        let media = archive["mediaGenerations"].as_array().unwrap();
        assert_eq!(media.len(), 205);
        assert!(media.iter().all(|m| m["filePath"].is_null() && m["dataUrl"].is_string()));
        assert_eq!(list_media_generations(&conn, None, Some(&draft.task_id)).len(), 200);
    }

    #[test]
    fn import_drops_untrusted_media_fields() {
        let _projects = TempProjects::new();
        let conn = setup_memory_db();
        let archive = serde_json::json!({
            "project": { "name": "怀表" },
            "mediaGenerations": [
                {
                    "prompt": "svg", "status": "completed", "jobId": "job-1", "filePath": "/etc/passwd",
                    "dataUrl": "data:image/svg+xml;base64,AAAA", "videoUrl": "file:///etc/passwd"
                },
                {
                    "prompt": "good", "status": "completed",
                    "dataUrl": "data:image/webp;base64,AA+/==", "videoUrl": "https://example.com/v.mp4"
                },
                { "prompt": "bad data", "status": "failed", "error": "超时", "dataUrl": "data:image/png;base64,\"><b>" },
                { "prompt": "running", "kind": "video", "status": "processing", "jobId": "job-2" },
                { "prompt": "cancelled", "kind": "video", "status": "cancelled", "jobId": "job-3" }
            ]
        });
        let imported = import_project_archive(&conn, &archive.to_string()).unwrap();
        // Same timestamps, so this also checks that the order survives
        let media = list_media_generations(&conn, None, imported["taskId"].as_str());
        let prompts: Vec<_> = media.iter().map(|m| m["prompt"].as_str().unwrap()).collect();
        assert_eq!(prompts, ["svg", "good", "bad data", "running", "cancelled"]);
        assert!(media.iter().all(|m| m["jobId"].is_null() && m["filePath"].is_null()));
        assert!(media[0]["dataUrl"].is_null() && media[0]["videoUrl"].is_null());
        assert_eq!(media[1]["dataUrl"], "data:image/webp;base64,AA+/==");
        assert_eq!(media[1]["videoUrl"], "https://example.com/v.mp4");
        assert!(media[2]["dataUrl"].is_null());
        assert_eq!(media[2]["errorMessage"], "超时");
        assert_eq!(media[3]["status"], "failed");
        assert!(media[3]["errorMessage"].is_string());
        assert_eq!(media[4]["status"], "cancelled");
        assert!(media[4]["errorMessage"].is_null());
    }

    #[test]
    fn import_leaves_nothing_behind_when_the_script_file_fails() {
        let projects = TempProjects::new();
        let conn = setup_memory_db();
        // The store's folder cannot be created below a regular file
        let blocker = projects.dir.join("blocker");
        std::fs::write(&blocker, "").unwrap();
        screenplay_store::set_test_dir(Some(blocker.join("store")));

        assert!(import_project_archive(&conn, &full_archive()).is_err());
        assert_eq!(table_counts(&conn), [0; 8]);

        screenplay_store::set_test_dir(Some(projects.dir.clone()));
        import_project_archive(&conn, &full_archive()).unwrap();
        assert_eq!(table_counts(&conn), [1; 8]);
    }

    #[test]
    fn import_removes_the_script_file_when_the_commit_fails() {
        let projects = TempProjects::new();
        let db_path = projects.dir.join("test.db");
        let conn = init_database(&db_path).unwrap();
        // Without WAL, an open read blocks the commit but not the inserts before it
        conn.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0;")
            .unwrap();
        let reader = Connection::open(&db_path).unwrap();
        reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM projects;")
            .unwrap();

        let err = import_project_archive(&conn, &full_archive()).unwrap_err();
        assert!(err.contains("提交导入事务失败"), "{}", err);
        reader.execute_batch("COMMIT").unwrap();
        assert_eq!(table_counts(&conn), [0; 8]);
        assert!(screenplay_store::list_recent_projects(10).is_empty());
    }

    #[test]
    fn archive_roundtrip_keeps_everything_but_ids_and_times() {
        fn strip(value: &mut serde_json::Value) {
            match value {
                serde_json::Value::Object(map) => {
                    for key in [
                        "id",
                        "projectId",
                        "taskId",
                        "linkedScriptTaskId",
                        "createdAt",
                        "updatedAt",
                        "exportedAt",
                    ] {
                        map.remove(key);
                    }
                    map.values_mut().for_each(strip);
                }
                serde_json::Value::Array(items) => items.iter_mut().for_each(strip),
                _ => {}
            }
        }

        let _projects = TempProjects::new();
        let conn = setup_memory_db();
        let sp_id = screenplay_with_script("怀表", "第一场 · 站台\n\n初稿");
        assert!(screenplay_store::update_active_step_structured(
            &sp_id,
            8,
            serde_json::json!({ "content": "第一场 · 站台\n\n定稿", "title": "终稿润色" })
        ));
        let task_id = draft_task(&conn).task_id;
        screenplay_store::set_linked_script_task_id(&sp_id, &task_id).unwrap();
        assert!(update_script_body(&conn, &task_id, "第一场 · 站台\n\n定稿").unwrap());
        update_assets(&conn, &task_id, r#"[{"name":"林晚"}]"#, r#"[{"name":"站台"}]"#, r#"[{"name":"怀表"}]"#);
        let t = now();
        conn.execute(
            "INSERT INTO seedance_analysis (task_id, paragraph_index_json, structure_type, emotion_map_json, units_plan_json, total_sec, total_units, created_at, updated_at)
             VALUES (?1, '[1]', 'linear', '[2]', '[3]', 15, 2, ?2, ?2)",
            params![task_id, t],
        )
        .unwrap();
        for (index, note) in [(0, r#"{"title":"镜头 1","note":"画面提示词：雨夜"}"#), (1, "{}")] {
            conn.execute(
                "INSERT INTO seedance_units (id, task_id, unit_index, duration_sec, scene_type, sub_shot_count, copy_area, note_area_json, status, retry_count, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 15, '叙事', 2, '分镜内容', ?4, 'completed', 1, ?5, ?5)",
                params![uuid(), task_id, index, note, t],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO prompt_output_records (id, task_id, grid_groups_json, seedance_groups_json, generation_model, created_at)
             VALUES (?1, ?2, '[{\"title\":\"G1\"}]', '[]', 'gpt-4.1', ?3)",
            params![uuid(), task_id, t],
        )
        .unwrap();
        for prompt in ["首帧一", "首帧二"] {
            save_media_generation(
                &conn,
                &serde_json::json!({
                    "kind": "image", "taskId": task_id, "unitIndex": 0, "prompt": prompt,
                    "model": "gpt-image-1", "provider": "openai",
                    "dataUrl": "data:image/png;base64,AAAA", "mimeType": "image/png"
                }),
            )
            .unwrap();
        }

        let mut before = export_project_archive(&conn, Some(&sp_id), Some(&task_id)).unwrap();
        let imported = import_project_archive(&conn, &before.to_string()).unwrap();
        let new_id = imported["projectId"].as_str();
        let mut after = export_project_archive(&conn, new_id, None).unwrap();
        assert_eq!(after["screenplayProject"]["projectId"].as_str(), new_id);
        strip(&mut before);
        strip(&mut after);
        assert_eq!(before, after);
    }
}
