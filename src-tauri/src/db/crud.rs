use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use uuid::Uuid;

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

pub fn update_script_body(conn: &Connection, task_id: &str, new_body: &str) {
    let output_id: Option<String> = conn
        .query_row(
            "SELECT id FROM script_outputs WHERE task_id = ?1 ORDER BY created_at DESC LIMIT 1",
            params![task_id],
            |row| row.get(0),
        )
        .ok();
    if let Some(ref oid) = output_id {
        if let Err(e) = conn.execute(
            "UPDATE script_outputs SET script_body = ?1, plot_outline = ?1 WHERE id = ?2",
            params![new_body, oid],
        ) {
            log::error!("update_script_body output update failed for {}: {}", task_id, e);
        }
    }
    if let Err(e) = conn.execute(
        "UPDATE script_tasks SET updated_at = ?1 WHERE id = ?2",
        params![now(), task_id],
    ) {
        log::error!("update_script_body task update failed for {}: {}", task_id, e);
    }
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

pub fn finalize_screenplay(conn: &Connection, input: &FinalizeScreenplayInput) -> FinalizeScreenplayResult {
    let t = now();
    let task_id = uuid();
    let was_create = input.linked_script_task_id.is_none();

    let mut project_id = String::new();
    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        project_id = match input.linked_script_task_id.as_ref().and_then(|linked| {
            tx.query_row(
                "SELECT project_id FROM script_tasks WHERE id = ?1",
                params![linked],
                |row| row.get::<_, String>(0),
            )
            .ok()
        }) {
            Some(pid) => pid,
            None => {
                let pid = uuid();
                tx.execute(
                    "INSERT INTO projects (id, name, module_type, status, created_at, updated_at) VALUES (?1, ?2, 'script', 'active', ?3, ?4)",
                    params![pid, input.project_name, t, t],
                )?;
                pid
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
        tx.commit()
    })();

    if let Err(e) = res {
        log::error!("finalize_screenplay failed: {}", e);
    }

    FinalizeScreenplayResult {
        project_id,
        task_id,
        was_create,
    }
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
        );
        assert!(created.was_create);
        assert!(!created.project_id.is_empty());

        let linked = finalize_screenplay(
            &conn,
            &FinalizeScreenplayInput {
                project_name: "测试电影2".into(),
                duration: "5分钟".into(),
                concept: Some("概念2".into()),
                scenes: vec![serde_json::json!({ "header": "S2", "body": "内容2" })],
                doctor: None,
                linked_script_task_id: Some(created.task_id),
            },
        );
        assert!(!linked.was_create);
        assert_eq!(linked.project_id, created.project_id);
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
}
