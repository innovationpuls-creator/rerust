use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};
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

// ── Generation & Review (mock wrappers) ──

pub fn run_image_generation(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    let task_id = input["taskId"].as_str().unwrap_or("");
    let t = now();
    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute("UPDATE image_tasks SET stage = 'ready', updated_at = ?1 WHERE id = ?2", params![t, task_id])?;
        tx.execute(
            "INSERT INTO image_outputs (id, task_id, sections_json, raw_response, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![uuid(), task_id, "[]", "{}", t],
        )?;
        tx.commit()
    })();
    if let Err(e) = res {
        log::error!("run_image_generation failed for {}: {}", task_id, e);
    }
    serde_json::json!({"sections": [], "taskId": task_id, "generatedAt": t})
}

pub fn run_video_generation(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    let task_id = input["taskId"].as_str().unwrap_or("");
    let t = now();
    let res = (|| -> rusqlite::Result<()> {
        let tx = conn.unchecked_transaction()?;
        tx.execute("UPDATE video_tasks SET stage = 'ready', updated_at = ?1 WHERE id = ?2", params![t, task_id])?;
        tx.execute(
            "INSERT INTO video_outputs (id, task_id, sections_json, raw_response, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![uuid(), task_id, "[]", "{}", t],
        )?;
        tx.commit()
    })();
    if let Err(e) = res {
        log::error!("run_video_generation failed for {}: {}", task_id, e);
    }
    serde_json::json!({"sections": [], "taskId": task_id, "generatedAt": t})
}

pub fn run_image_review(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    let task_id = input["taskId"].as_str().unwrap_or("");
    let t = now();
    if let Err(e) = conn.execute(
        "INSERT INTO image_review_records (id, task_id, score, status, summary, created_at) VALUES (?1, ?2, 85, 'passed', '自动审核通过', ?3)",
        params![uuid(), task_id, t],
    ) {
        log::error!("run_image_review failed for {}: {}", task_id, e);
    }
    serde_json::json!({"score": 85, "status": "passed"})
}

pub fn run_video_review(conn: &Connection, input: &serde_json::Value) -> serde_json::Value {
    let task_id = input["taskId"].as_str().unwrap_or("");
    let t = now();
    if let Err(e) = conn.execute(
        "INSERT INTO video_review_records (id, task_id, score, status, summary, created_at) VALUES (?1, ?2, 85, 'passed', '自动审核通过', ?3)",
        params![uuid(), task_id, t],
    ) {
        log::error!("run_video_review failed for {}: {}", task_id, e);
    }
    serde_json::json!({"score": 85, "status": "passed"})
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

pub fn run_quality_check(_conn: &Connection, _task_id: &str) -> serde_json::Value {
    serde_json::json!({"passed": true, "issues": [], "score": 90})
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
}
