pub mod db;
pub mod llm;
pub mod pi_sidecar;
pub mod services;
pub mod utils;

use std::sync::{Arc, Mutex};
use tauri::Manager;

mod cmd {
    use crate::db::crud;
    use crate::pi_sidecar::{self, PiSidecar};
    use crate::services::{self, screenplay, screenplay_store, seedance_store};
    use futures::StreamExt;
    use rusqlite::Connection;
    use std::sync::{Arc, Mutex};
    use tauri::{AppHandle, Emitter, State};
    use tauri_plugin_dialog::DialogExt;

    type DbState = Arc<Mutex<Connection>>;
    type PiState = Arc<PiSidecar>;

    // Project archives carry their images inline
    const MAX_TEXT_FILE_BYTES: u64 = 200 * 1024 * 1024;
    const MAX_IMAGE_FILE_BYTES: u64 = 20 * 1024 * 1024;

    fn with_db<F, R>(state: &DbState, f: F) -> Result<R, String>
    where
        F: FnOnce(&Connection) -> R,
    {
        let c = state.lock().map_err(|e| e.to_string())?;
        Ok(f(&c))
    }

    pub(crate) fn encode_base64(input: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        for chunk in input.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
            let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((n >> 6) & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
            if chunk.len() > 2 {
                out.push(TABLE[(n & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
        }
        out
    }

    pub(crate) fn mime_type_for_extension(ext: &str) -> &'static str {
        match ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            _ => "application/octet-stream",
        }
    }

    fn parse_unit_index(payload: &serde_json::Value) -> Result<usize, String> {
        let raw = payload["unitIndex"].as_i64().unwrap_or(0);
        if raw < 0 {
            return Err("unitIndex 不能为负数".to_string());
        }
        Ok(raw as usize)
    }

    #[tauri::command]
    pub fn get_version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    #[tauri::command]
    pub fn get_database_meta(state: State<'_, DbState>) -> serde_json::Value {
        with_db(&state, |c| {
            let path: String = c
                .query_row("PRAGMA database_list", [], |row| row.get::<_, String>(2))
                .unwrap_or_default();
            let p = std::path::Path::new(&path);
            let data_dir = p
                .parent()
                .map(|d| d.to_string_lossy().to_string())
                .unwrap_or_default();
            serde_json::json!({ "dbPath": path, "dataDir": data_dir })
        })
        .unwrap_or_else(|e| serde_json::json!({ "error": e }))
    }

    #[tauri::command]
    pub fn get_app_settings(state: State<'_, DbState>) -> Result<crud::AppSettings, String> {
        with_db(&state, crud::get_app_settings)
    }

    #[tauri::command]
    pub fn save_app_settings(
        state: State<'_, DbState>,
        payload: crud::AppSettings,
    ) -> Result<crud::AppSettings, String> {
        with_db(&state, |c| crud::save_app_settings(c, &payload))
    }

    fn shared_http_client() -> Result<&'static reqwest::Client, String> {
        static CLIENT: std::sync::OnceLock<Result<reqwest::Client, String>> =
            std::sync::OnceLock::new();
        CLIENT
            .get_or_init(|| {
                reqwest::Client::builder()
                    .connect_timeout(std::time::Duration::from_secs(10))
                    .timeout(std::time::Duration::from_secs(15))
                    .build()
                    .map_err(|e| format!("HTTP 客户端初始化失败：{}", e))
            })
            .as_ref()
            .map_err(Clone::clone)
    }

    fn truncate_chars(s: &str, max_chars: usize) -> &str {
        match s.char_indices().nth(max_chars) {
            Some((idx, _)) => &s[..idx],
            None => s,
        }
    }

    #[tauri::command]
    pub async fn test_connection(payload: serde_json::Value) -> serde_json::Value {
        let endpoint = payload["endpoint"].as_str().unwrap_or("");
        let key = payload["key"].as_str().unwrap_or("");
        let model = payload["model"].as_str().unwrap_or("");
        let test_type = payload["type"].as_str().unwrap_or("text");
        let mode = payload["mode"].as_str().unwrap_or("openai");

        if test_type == "image" {
            // Image endpoints use openai-compatible format
            let start = std::time::Instant::now();
            let url = format!("{}/images/generations", endpoint.trim_end_matches('/'));
            let client = match shared_http_client() {
                Ok(c) => c,
                Err(e) => return serde_json::json!({ "ok": false, "latencyMs": 0, "error": e }),
            };
            let response = client
                .post(&url)
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {}", key))
                .json(&serde_json::json!({
                    "model": model,
                    "prompt": "test",
                    "n": 1,
                    "size": "256x256"
                }))
                .send()
                .await;
            return match response {
                Ok(r) => {
                    let latency = start.elapsed().as_millis() as u64;
                    let status = r.status();
                    if status.is_success() {
                        serde_json::json!({ "ok": true, "latencyMs": latency })
                    } else {
                        let code = status.as_u16();
                        let detail = r.text().await.unwrap_or_default();
                        serde_json::json!({ "ok": false, "latencyMs": latency, "error": format!("HTTP {}: {}", code, truncate_chars(&detail, 200)) })
                    }
                }
                Err(e) => serde_json::json!({ "ok": false, "latencyMs": 0, "error": format!("网络错误：{}", e) }),
            };
        }

        match crate::llm::server_proxy::test_connection(endpoint, key, model, mode).await {
            Ok((ok, latency, err)) => {
                if ok {
                    serde_json::json!({ "ok": true, "latencyMs": latency })
                } else {
                    serde_json::json!({ "ok": false, "latencyMs": latency, "error": err })
                }
            }
            Err(e) => serde_json::json!({ "ok": false, "latencyMs": 0, "error": e }),
        }
    }

    #[tauri::command]
    pub fn get_recent_script_tasks(
        state: State<'_, DbState>,
    ) -> Result<Vec<crud::ScriptTaskSummary>, String> {
        with_db(&state, |c| crud::get_recent_script_tasks(c, 8))
    }

    #[tauri::command]
    pub fn get_recent_image_tasks(
        state: State<'_, DbState>,
    ) -> Result<Vec<serde_json::Value>, String> {
        with_db(&state, |c| crud::get_recent_image_tasks(c, 8))
    }

    #[tauri::command]
    pub fn get_recent_video_tasks(
        state: State<'_, DbState>,
    ) -> Result<Vec<serde_json::Value>, String> {
        with_db(&state, |c| crud::get_recent_video_tasks(c, 8))
    }

    #[tauri::command]
    pub fn load_script_task(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<Option<serde_json::Value>, String> {
        with_db(&state, |c| crud::load_script_task(c, &task_id))
    }

    #[tauri::command]
    pub fn delete_script_task(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::delete_script_task(c, &task_id))?;
        Ok(serde_json::json!({ "success": true, "taskId": task_id }))
    }

    #[tauri::command]
    pub fn delete_image_task(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::delete_image_task(c, &task_id))?;
        Ok(serde_json::json!({ "success": true, "taskId": task_id }))
    }

    #[tauri::command]
    pub fn delete_video_task(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::delete_video_task(c, &task_id))?;
        Ok(serde_json::json!({ "success": true, "taskId": task_id }))
    }

    #[tauri::command]
    pub fn save_script_draft(
        state: State<'_, DbState>,
        payload: crud::ScriptDraftInput,
    ) -> Result<crud::ScriptDraftResult, String> {
        with_db(&state, |c| crud::save_script_draft(c, &payload))
    }

    #[tauri::command]
    pub fn save_image_prompt_draft(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| {
            let input = crud::ImageVideoDraftInput {
                mode: payload["mode"].as_str().unwrap_or("").to_string(),
                source_script: payload["sourceScript"].as_str().map(String::from),
                visual_style: payload["visualStyle"].as_str().map(String::from),
                image_goal: payload["imageGoal"].as_str().map(String::from),
                project_id: payload["projectId"].as_str().map(String::from),
                script_beats: None,
                video_style: None,
                motion_focus: None,
            };
            let r = crud::save_image_draft(c, &input);
            serde_json::json!({ "projectId": r.project_id, "taskId": r.task_id, "savedAt": r.saved_at })
        })
    }

    #[tauri::command]
    pub fn save_video_prompt_draft(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| {
            let input = crud::ImageVideoDraftInput {
                mode: payload["mode"].as_str().unwrap_or("").to_string(),
                project_id: payload["projectId"].as_str().map(String::from),
                script_beats: payload["scriptBeats"].as_str().map(String::from),
                video_style: payload["videoStyle"].as_str().map(String::from),
                motion_focus: payload["motionFocus"].as_str().map(String::from),
                source_script: None,
                visual_style: None,
                image_goal: None,
            };
            let r = crud::save_video_draft(c, &input);
            serde_json::json!({ "projectId": r.project_id, "taskId": r.task_id, "savedAt": r.saved_at })
        })
    }

    #[tauri::command]
    pub async fn save_script_generation(
        app: AppHandle,
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let input = crud::ScriptGenerationInput {
            mode: payload["mode"].as_str().unwrap_or("plot").to_string(),
            duration: payload["duration"].as_str().map(String::from),
            input_summary: payload["inputSummary"].as_str().unwrap_or("").to_string(),
            style_preset: payload["stylePreset"].as_str().map(String::from),
            genres: payload["genres"].as_str().map(String::from),
            audience: payload["audience"].as_str().map(String::from),
            tone: payload["tone"].as_str().map(String::from),
            ending: payload["ending"].as_str().map(String::from),
            output_mode: payload["outputMode"].as_str().map(String::from),
            episodes: payload["episodes"].as_str().map(String::from),
            custom_style: payload["customStyle"].as_str().map(String::from),
            existing_project_id: payload["existingProjectId"].as_str().map(String::from),
            existing_task_id: payload["existingTaskId"].as_str().map(String::from),
        };
        let runtime_config = with_db(&state, services::runtime_config_from_conn)?;
        let app_for_emit = app.clone();
        let on_chunk = move |chunk: &str| {
            // Frontend concatenates raw string chunk directly: C(Cn => Cn + fe)
            app_for_emit.emit("script:stream-chunk", chunk).ok();
        };
        let (sections, characters, raw_response) =
            services::script_generation::generate_script_content(
                &runtime_config,
                &input,
                Some(&on_chunk),
            )
            .await?;
        let result = with_db(&state, |c| {
            crud::save_script_generation(c, &input, sections, characters, raw_response)
        })?;
        serde_json::to_value(&result).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn update_script_body(
        state: State<'_, DbState>,
        task_id: String,
        new_body: String,
    ) -> Result<bool, String> {
        with_db(&state, |c| crud::update_script_body(c, &task_id, &new_body))?
    }

    #[tauri::command]
    pub fn import_existing_script(
        state: State<'_, DbState>,
        payload: crud::ImportScriptInput,
    ) -> Result<crud::ScriptGenerationResult, String> {
        with_db(&state, |c| crud::import_existing_script(c, &payload))
    }

    #[tauri::command]
    pub async fn run_script_review(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("").to_string();
        let (runtime_config, script_body) = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            services::script_review::prepare_script_review(&conn, &task_id)?
        };
        let review = tokio::task::spawn_blocking(move || {
            services::script_review::execute_script_review(&runtime_config, &script_body)
        })
        .await
        .map_err(|e| format!("剧本审核任务执行失败：{}", e))?;
        with_db(&state, |c| {
            services::script_review::save_script_review_result(c, &task_id, &review)
        })?
    }

    #[tauri::command]
    pub async fn run_image_generation(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let runtime_config = with_db(&state, services::runtime_config_from_conn)?;
        let output =
            services::media_prompts::generate_image_prompts(&runtime_config, &payload).await?;
        let sections: Vec<serde_json::Value> = output
            .sections
            .iter()
            .map(|s| serde_json::to_value(s).unwrap_or_default())
            .collect();
        with_db(&state, |c| {
            crud::save_image_generation_result(c, &payload, &sections, &output.raw_response)
        })?
    }

    #[tauri::command]
    pub async fn run_video_generation(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let runtime_config = with_db(&state, services::runtime_config_from_conn)?;
        let output =
            services::media_prompts::generate_video_prompts(&runtime_config, &payload).await?;
        let sections: Vec<serde_json::Value> = output
            .sections
            .iter()
            .map(|s| serde_json::to_value(s).unwrap_or_default())
            .collect();
        with_db(&state, |c| {
            crud::save_video_generation_result(c, &payload, &sections, &output.raw_response)
        })?
    }

    #[tauri::command]
    pub async fn run_image_review(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("").to_string();
        let mode = payload["mode"].as_str().unwrap_or("single").to_string();
        let (runtime_config, content) = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            let cfg = services::runtime_config_from_conn(&conn);
            let content = crud::load_image_task_content(&conn, &task_id)?;
            (cfg, content)
        };
        let review =
            services::media_prompts::review_image_prompts(&runtime_config, &content, &mode).await?;
        with_db(&state, |c| {
            crud::save_image_review_result(c, &task_id, &review)
        })?
    }

    #[tauri::command]
    pub async fn run_video_review(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("").to_string();
        let mode = payload["mode"].as_str().unwrap_or("beat").to_string();
        let (runtime_config, content) = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            let cfg = services::runtime_config_from_conn(&conn);
            let content = crud::load_video_task_content(&conn, &task_id)?;
            (cfg, content)
        };
        let review =
            services::media_prompts::review_video_prompts(&runtime_config, &content, &mode).await?;
        with_db(&state, |c| {
            crud::save_video_review_result(c, &task_id, &review)
        })?
    }

    #[tauri::command]
    pub async fn run_asset_extraction(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("").to_string();
        let (runtime_config, script_body) = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            services::asset_extraction::prepare_asset_extraction(&conn, &task_id)?
        };
        let extracted = tokio::task::spawn_blocking(move || {
            services::asset_extraction::execute_asset_extraction(&runtime_config, &script_body)
        })
        .await
        .map_err(|e| format!("资产提取任务执行失败：{}", e))?;
        with_db(&state, |c| {
            services::asset_extraction::save_asset_extraction_result(c, &task_id, &extracted)
        })?
    }

    #[tauri::command]
    pub fn get_assets_by_task(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<Vec<serde_json::Value>, String> {
        with_db(&state, |c| crud::get_assets_by_task(c, &task_id))
    }

    #[tauri::command]
    pub fn update_assets(
        state: State<'_, DbState>,
        task_id: String,
        characters: String,
        scenes: String,
        props: String,
    ) {
        with_db(&state, |c| crud::update_assets(c, &task_id, &characters, &scenes, &props)).ok();
    }

    #[tauri::command]
    pub fn run_prompt_generation(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let conn = state.lock().map_err(|e| e.to_string())?;
        crud::run_prompt_generation(&conn, &payload)
    }

    #[tauri::command]
    pub fn run_prompt_group_generation(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let conn = state.lock().map_err(|e| e.to_string())?;
        crud::run_prompt_group_gen(&conn, &payload)
    }

    #[tauri::command]
    pub fn update_prompt_output(
        state: State<'_, DbState>,
        task_id: String,
        seedance_groups: String,
    ) {
        with_db(&state, |c| crud::update_prompt_output(c, &task_id, &seedance_groups)).ok();
    }

    #[tauri::command]
    pub fn get_prompt_output_by_task(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<Option<serde_json::Value>, String> {
        with_db(&state, |c| crud::get_prompt_output_by_task(c, &task_id))
    }

    #[tauri::command]
    pub fn get_scene_count(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<Option<i64>, String> {
        with_db(&state, |c| crud::get_scene_count(c, &task_id))
    }

    #[tauri::command]
    pub fn get_segment_titles(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<Vec<String>, String> {
        with_db(&state, |c| crud::get_segment_titles(c, &task_id))
    }

    #[tauri::command]
    pub fn run_prompt_quality_check(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::run_quality_check(c, &task_id))
    }

    #[tauri::command]
    pub fn generate_outline(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let conn = state.lock().map_err(|e| e.to_string())?;
        crud::generate_outline(&conn, &payload)
    }

    #[tauri::command]
    pub fn confirm_outline(state: State<'_, DbState>, payload: serde_json::Value) {
        with_db(&state, |c| crud::confirm_outline(c, &payload)).ok();
    }

    #[tauri::command]
    pub fn get_outline(
        state: State<'_, DbState>,
        task_id: String,
    ) -> Result<Option<serde_json::Value>, String> {
        with_db(&state, |c| crud::get_outline(c, &task_id))
    }

    // ── Projects ──

    #[tauri::command]
    pub fn get_projects(state: State<'_, DbState>) -> Result<Vec<serde_json::Value>, String> {
        with_db(&state, crud::get_projects)
    }

    #[tauri::command]
    pub fn rename_project(
        state: State<'_, DbState>,
        project_id: String,
        new_name: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::rename_project(c, &project_id, &new_name))??;
        Ok(serde_json::json!({ "success": true }))
    }

    #[tauri::command]
    pub fn delete_project(
        state: State<'_, DbState>,
        project_id: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::delete_project(c, &project_id))??;
        Ok(serde_json::json!({ "success": true, "projectId": project_id }))
    }

    // ── Seedance ──

    #[tauri::command]
    pub async fn seedance_run_phase_ad(
        app: AppHandle,
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("").to_string();
        let prepared = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            services::seedance_service::prepare_phase_ad(&conn, &task_id)?
        };
        let tid_emit = task_id.clone();
        let analysis = services::seedance_service::execute_phase_ad_stream(&prepared, |chunk| {
            app.emit(
                "seedance:analysis-chunk",
                serde_json::json!({ "taskId": tid_emit, "chunk": chunk }),
            )
            .ok();
        })
        .await?;
        with_db(&state, |c| {
            services::seedance_service::commit_phase_ad(c, &task_id, &analysis);
        })?;
        serde_json::to_value(&analysis).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn seedance_get_analysis(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<Option<serde_json::Value>, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("");
        with_db(&state, |c| crud::seedance_get_analysis(c, task_id))
    }

    #[tauri::command]
    pub async fn seedance_run_unit(
        app: AppHandle,
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("").to_string();
        let unit_index = parse_unit_index(&payload)?;
        let prepared = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            services::seedance_service::prepare_unit_generation(&conn, &task_id, unit_index)?
        };
        app.emit(
            "seedance:progress",
            serde_json::json!({ "taskId": task_id, "unitIndex": unit_index, "status": "generating" }),
        )
        .ok();

        let tid_emit = task_id.clone();
        let outcome = services::seedance_service::execute_unit_stream(&prepared, |chunk| {
            app.emit(
                "seedance:unit-chunk",
                serde_json::json!({ "taskId": tid_emit, "unitIndex": unit_index, "chunk": chunk }),
            )
            .ok();
        })
        .await;

        match outcome {
            Ok((copy_area, note_area)) => {
                let saved = {
                    let conn = state.lock().map_err(|e| e.to_string())?;
                    services::seedance_service::commit_unit_success(
                        &conn,
                        &task_id,
                        &prepared,
                        &copy_area,
                        &note_area,
                    )
                };
                match saved {
                    Ok(val) => {
                        app.emit(
                            "seedance:progress",
                            serde_json::json!({ "taskId": task_id, "unitIndex": unit_index, "status": "done" }),
                        )
                        .ok();
                        Ok(val)
                    }
                    Err(db_err) => {
                        app.emit(
                            "seedance:progress",
                            serde_json::json!({ "taskId": task_id, "unitIndex": unit_index, "status": "failed", "error": db_err }),
                        )
                        .ok();
                        Err(db_err)
                    }
                }
            }
            Err(err) => {
                if let Ok(conn) = state.lock() {
                    services::seedance_service::commit_unit_failure(&conn, &task_id, &prepared, &err);
                }
                app.emit(
                    "seedance:progress",
                    serde_json::json!({ "taskId": task_id, "unitIndex": unit_index, "status": "failed", "error": err }),
                )
                .ok();
                Err(err)
            }
        }
    }

    #[tauri::command]
    pub async fn seedance_run_all(
        app: AppHandle,
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("").to_string();
        let concurrency = payload["concurrency"]
            .as_u64()
            .map(|n| n as usize)
            .unwrap_or(3)
            .clamp(1, 6);
        let force_all = payload["force"].as_bool().unwrap_or(false)
            || payload["regenerateAll"].as_bool().unwrap_or(false);

        let (prepared_units, mut results) = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            let analysis = services::seedance_service::get_analysis(&conn, &task_id)
                .ok_or_else(|| "请先生成 Phase A-D 分析.".to_string())?;
            let existing = services::seedance_service::list_all_units(&conn, &task_id);
            let mut done_indices = std::collections::HashSet::new();
            let mut kept_results = Vec::new();
            if !force_all {
                for u in existing {
                    if u["status"].as_str() == Some("done") {
                        if let Some(idx) = u["unitIndex"].as_i64() {
                            if idx >= 0 {
                                done_indices.insert(idx as usize);
                            }
                        }
                        kept_results.push(u);
                    }
                }
            }
            let mut to_run = Vec::new();
            for unit in &analysis.units {
                if !force_all && done_indices.contains(&unit.index) {
                    continue;
                }
                let prep =
                    services::seedance_service::prepare_unit_generation(&conn, &task_id, unit.index)?;
                to_run.push((unit.index, prep));
            }
            (to_run, kept_results)
        };

        let db = state.inner().clone();
        let outcomes = futures::stream::iter(prepared_units)
            .map(|(unit_idx, prep)| {
                let app_c = app.clone();
                let db_c = db.clone();
                let tid_c = task_id.clone();
                async move {
                    app_c
                        .emit(
                            "seedance:progress",
                            serde_json::json!({ "taskId": tid_c, "unitIndex": unit_idx, "status": "generating" }),
                        )
                        .ok();
                    let tid_emit = tid_c.clone();
                    let app_emit = app_c.clone();
                    let outcome =
                        services::seedance_service::execute_unit_stream(&prep, |chunk| {
                            app_emit
                                .emit(
                                    "seedance:unit-chunk",
                                    serde_json::json!({ "taskId": tid_emit, "unitIndex": unit_idx, "chunk": chunk }),
                                )
                                .ok();
                        })
                        .await;

                    match outcome {
                        Ok((copy_area, note_area)) => {
                            let saved = match db_c.lock() {
                                Ok(conn) => services::seedance_service::commit_unit_success(
                                    &conn,
                                    &tid_c,
                                    &prep,
                                    &copy_area,
                                    &note_area,
                                ),
                                Err(e) => Err(e.to_string()),
                            };
                            match saved {
                                Ok(val) => {
                                    app_c
                                        .emit(
                                            "seedance:progress",
                                            serde_json::json!({ "taskId": tid_c, "unitIndex": unit_idx, "status": "done" }),
                                        )
                                        .ok();
                                    (unit_idx, Ok(val))
                                }
                                Err(db_err) => {
                                    log::error!(
                                        "seedance_run_all unit {} commit failed for {}: {}",
                                        unit_idx,
                                        tid_c,
                                        db_err
                                    );
                                    app_c
                                        .emit(
                                            "seedance:progress",
                                            serde_json::json!({ "taskId": tid_c, "unitIndex": unit_idx, "status": "failed", "error": db_err }),
                                        )
                                        .ok();
                                    (unit_idx, Err(db_err))
                                }
                            }
                        }
                        Err(err) => {
                            log::warn!(
                                "seedance_run_all unit {} failed for {}: {}",
                                unit_idx,
                                tid_c,
                                err
                            );
                            if let Ok(conn) = db_c.lock() {
                                services::seedance_service::commit_unit_failure(
                                    &conn,
                                    &tid_c,
                                    &prep,
                                    &err,
                                );
                            }
                            app_c
                                .emit(
                                    "seedance:progress",
                                    serde_json::json!({ "taskId": tid_c, "unitIndex": unit_idx, "status": "failed", "error": err }),
                                )
                                .ok();
                            (unit_idx, Err(err))
                        }
                    }
                }
            })
            .buffer_unordered(concurrency)
            .collect::<Vec<_>>()
            .await;

        let mut failed_count: usize = 0;
        for (unit_idx, res) in outcomes {
            match res {
                Ok(val) => results.push(val),
                Err(err) => {
                    failed_count += 1;
                    results.push(serde_json::json!({
                        "taskId": task_id,
                        "unitIndex": unit_idx,
                        "status": "failed",
                        "errorMessage": err,
                    }));
                }
            }
        }
        results.sort_by_key(|r| r["unitIndex"].as_i64().unwrap_or(0));

        Ok(serde_json::json!({
            "taskId": task_id,
            "completed": failed_count == 0,
            "failedCount": failed_count,
            "results": results,
        }))
    }

    #[tauri::command]
    pub fn seedance_list_units(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<Vec<serde_json::Value>, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("");
        with_db(&state, |c| seedance_store::try_list_units(c, task_id))?
    }

    #[tauri::command]
    pub fn seedance_save_units(
        state: State<'_, DbState>,
        payload: seedance_store::SaveUnitsInput,
    ) -> Result<seedance_store::SaveOutcome, String> {
        with_db(&state, |c| seedance_store::save_units(c, &payload))?
    }

    #[tauri::command]
    pub fn seedance_get_unit(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<Option<serde_json::Value>, String> {
        let task_id = payload["taskId"].as_str().unwrap_or("");
        let unit_index = payload["unitIndex"].as_i64().unwrap_or(0) as i32;
        with_db(&state, |c| crud::seedance_get_unit(c, task_id, unit_index))
    }

    // ── Auth / Token ──

    fn sync_auth_token_from_response(
        auth_state: &State<'_, Mutex<Option<String>>>,
        res: &serde_json::Value,
    ) {
        if let Some(token) = res
            .get("token")
            .and_then(|v| v.as_str())
            .filter(|t| !t.trim().is_empty())
        {
            if let Ok(mut guard) = auth_state.lock() {
                *guard = Some(token.to_string());
            }
        }
    }

    fn resolve_auth_token(
        auth_state: &State<'_, Mutex<Option<String>>>,
        token: Option<String>,
    ) -> String {
        if let Some(t) = token.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
            return t;
        }
        auth_state
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_default()
    }

    async fn run_auth_blocking<F>(db: DbState, err_prefix: &str, f: F) -> serde_json::Value
    where
        F: FnOnce(&Connection) -> serde_json::Value + Send + 'static,
    {
        match tokio::task::spawn_blocking(move || with_db(&db, f)).await {
            Ok(Ok(val)) => val,
            Ok(Err(e)) => serde_json::json!({ "error": format!("{}：{}", err_prefix, e) }),
            Err(e) => serde_json::json!({ "error": format!("{}：{}", err_prefix, e) }),
        }
    }

    #[tauri::command]
    pub fn set_auth_token(
        auth_state: State<'_, Mutex<Option<String>>>,
        token: String,
        _refresh_token: String,
    ) -> Result<(), String> {
        let mut guard = auth_state.lock().map_err(|e| e.to_string())?;
        *guard = if token.is_empty() { None } else { Some(token) };
        Ok(())
    }

    #[tauri::command]
    pub async fn auth_login(
        state: State<'_, DbState>,
        auth_state: State<'_, Mutex<Option<String>>>,
        username: String,
        password: String,
    ) -> Result<serde_json::Value, String> {
        let db = state.inner().clone();
        let res = run_auth_blocking(db, "登录失败", move |c| {
            crud::auth_login(c, &username, &password)
        })
        .await;
        sync_auth_token_from_response(&auth_state, &res);
        Ok(res)
    }

    #[tauri::command]
    pub async fn auth_register(
        state: State<'_, DbState>,
        auth_state: State<'_, Mutex<Option<String>>>,
        username: String,
        password: String,
        email: String,
    ) -> Result<serde_json::Value, String> {
        let db = state.inner().clone();
        let res = run_auth_blocking(db, "注册失败", move |c| {
            crud::auth_register(c, &username, &password, &email)
        })
        .await;
        sync_auth_token_from_response(&auth_state, &res);
        Ok(res)
    }

    #[tauri::command]
    pub async fn auth_refresh(
        state: State<'_, DbState>,
        auth_state: State<'_, Mutex<Option<String>>>,
        refresh_token: String,
    ) -> Result<serde_json::Value, String> {
        let db = state.inner().clone();
        let res = run_auth_blocking(db, "刷新令牌失败", move |c| {
            crud::auth_refresh(c, &refresh_token)
        })
        .await;
        sync_auth_token_from_response(&auth_state, &res);
        Ok(res)
    }

    #[tauri::command]
    pub async fn auth_get_current_user(
        state: State<'_, DbState>,
        auth_state: State<'_, Mutex<Option<String>>>,
        token: Option<String>,
    ) -> Result<serde_json::Value, String> {
        let resolved_token = resolve_auth_token(&auth_state, token);
        let db = state.inner().clone();
        Ok(run_auth_blocking(db, "获取当前用户失败", move |c| {
            crud::auth_get_current_user(c, &resolved_token)
        })
        .await)
    }

    #[tauri::command]
    pub async fn auth_logout(
        state: State<'_, DbState>,
        auth_state: State<'_, Mutex<Option<String>>>,
        token: Option<String>,
        refresh_token: Option<String>,
    ) -> Result<serde_json::Value, String> {
        let explicit_token = token
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let stored_token = auth_state
            .lock()
            .ok()
            .and_then(|mut g| g.take())
            .filter(|s| !s.trim().is_empty());
        let refresh = refresh_token.unwrap_or_default();
        let db = state.inner().clone();
        Ok(run_auth_blocking(db, "退出登录失败", move |c| {
            let primary = explicit_token
                .as_deref()
                .or(stored_token.as_deref())
                .unwrap_or("");
            let out = crud::auth_logout(c, primary, &refresh);
            if let (Some(explicit), Some(stored)) =
                (explicit_token.as_deref(), stored_token.as_deref())
            {
                if explicit != stored {
                    let _ = crud::auth_logout(c, stored, "");
                }
            }
            out
        })
        .await)
    }

    #[tauri::command]
    pub async fn auth_change_password(
        state: State<'_, DbState>,
        auth_state: State<'_, Mutex<Option<String>>>,
        token: Option<String>,
        current_password: String,
        new_password: String,
    ) -> Result<serde_json::Value, String> {
        let resolved_token = resolve_auth_token(&auth_state, token);
        let db = state.inner().clone();
        let res = run_auth_blocking(db, "修改密码失败", move |c| {
            crud::auth_change_password(c, &resolved_token, &current_password, &new_password)
        })
        .await;
        sync_auth_token_from_response(&auth_state, &res);
        Ok(res)
    }

    #[tauri::command]
    pub async fn auth_reset_password(
        state: State<'_, DbState>,
        auth_state: State<'_, Mutex<Option<String>>>,
        username: String,
        email: String,
        new_password: String,
    ) -> Result<serde_json::Value, String> {
        let db = state.inner().clone();
        let res = run_auth_blocking(db, "重置密码失败", move |c| {
            crud::auth_reset_password(c, &username, &email, &new_password)
        })
        .await;
        sync_auth_token_from_response(&auth_state, &res);
        Ok(res)
    }

    #[tauri::command]
    pub fn auth_list_local_accounts(state: State<'_, DbState>) -> Vec<serde_json::Value> {
        with_db(&state, crud::auth_list_local_accounts).unwrap_or_default()
    }

    // ── Screenplay ──

    #[tauri::command]
    pub fn screenplay_skill_status() -> serde_json::Value {
        screenplay::skill_status()
    }

    #[tauri::command]
    pub fn screenplay_create_project(
        init: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let project_init = screenplay_store::ProjectInit {
            name: init["name"].as_str().map(String::from),
            concept: init["concept"].as_str().map(String::from),
            duration: init["duration"].as_str().map(String::from),
            path: init["path"].as_str().map(String::from),
            imported_script: init["importedScript"].as_str().map(String::from),
            imported_file_name: init["importedFileName"].as_str().map(String::from),
            format: init["format"].as_str().map(String::from),
            ultrashort_mode: init["ultrashortMode"].as_str().map(String::from),
            genres: init["genres"].as_array().map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            }),
            chinese: init["chinese"].as_bool(),
            master: init["master"].as_str().map(String::from),
        };
        let rec = screenplay::create_project(project_init);
        serde_json::to_value(&rec).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn screenplay_get_project(
        project_id: String,
    ) -> Result<Option<serde_json::Value>, String> {
        Ok(screenplay::get_project(&project_id).and_then(|r| serde_json::to_value(r).ok()))
    }

    #[tauri::command]
    pub fn screenplay_list_recent_projects(limit: Option<usize>) -> Vec<serde_json::Value> {
        screenplay::list_recent_projects(limit.unwrap_or(20))
    }

    #[tauri::command]
    pub fn screenplay_delete_project(project_id: String) -> serde_json::Value {
        let ok = screenplay::delete_project(&project_id);
        serde_json::json!({ "success": ok })
    }

    #[tauri::command]
    pub fn screenplay_update_step_structured(payload: serde_json::Value) -> serde_json::Value {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let step = payload["stepNumber"].as_i64().unwrap_or(1).clamp(0, 255) as u8;
        let structured = payload["structured"].clone();
        let create_version = payload["createVersion"].as_bool().unwrap_or(false);
        let ok = if create_version {
            let label = payload["label"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from);
            let output = screenplay_store::extract_output_text(&structured);
            screenplay_store::append_version(pid, step, label, output, Some(structured), None)
                .is_ok()
        } else {
            screenplay::update_step_structured(pid, step, structured)
        };
        serde_json::json!({ "success": ok })
    }

    #[tauri::command]
    pub fn screenplay_rename_project(payload: serde_json::Value) -> serde_json::Value {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let name = payload["newName"].as_str().unwrap_or("");
        let ok = screenplay::rename_project(pid, name);
        serde_json::json!({ "success": ok })
    }

    #[tauri::command]
    pub fn screenplay_finalize_to_script_task(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let conn = state.lock().map_err(|e| e.to_string())?;
        screenplay::finalize_to_script_task(&conn, pid)
    }

    #[tauri::command]
    pub async fn screenplay_generate_step(
        app: AppHandle,
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let pid = payload["projectId"].as_str().unwrap_or("").to_string();
        let step = payload["stepNumber"].as_i64().unwrap_or(1) as u8;
        let feedback = payload["userFeedback"].as_str().map(String::from);

        let settings = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            crud::get_app_settings(&conn)
        };
        let settings_json = serde_json::to_value(&settings).unwrap_or_default();

        screenplay::generate_step_async(settings_json, &pid, step, feedback, |chunk| {
            app.emit(
                "screenplay:stream-chunk",
                serde_json::json!({ "projectId": pid, "stepNumber": step, "chunk": chunk }),
            )
            .ok();
        })
        .await
    }

    #[tauri::command]
    pub async fn screenplay_selfcheck_step(
        app: AppHandle,
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let pid = payload["projectId"].as_str().unwrap_or("").to_string();
        let step = payload["stepNumber"].as_i64().unwrap_or(1) as u8;

        let settings = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            crud::get_app_settings(&conn)
        };
        let settings_json = serde_json::to_value(&settings).unwrap_or_default();

        screenplay::selfcheck_step_async(settings_json, &pid, step, |chunk| {
            app.emit(
                "screenplay:stream-chunk",
                serde_json::json!({ "projectId": pid, "stepNumber": step, "chunk": chunk }),
            )
            .ok();
        })
        .await
    }

    #[tauri::command]
    pub fn screenplay_get_cached_selfcheck(
        payload: serde_json::Value,
    ) -> Option<serde_json::Value> {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let step = payload["stepNumber"].as_i64().unwrap_or(1) as u8;
        screenplay::get_cached_selfcheck(pid, step)
    }

    #[tauri::command]
    pub fn screenplay_approve_step(payload: serde_json::Value) -> serde_json::Value {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let step = payload["stepNumber"].as_i64().unwrap_or(1) as u8;
        let next = payload["nextStep"].as_i64().map(|n| n as u8);
        let rec = screenplay::approve_step(pid, step, next);
        serde_json::to_value(&rec).unwrap_or_default()
    }

    #[tauri::command]
    pub fn screenplay_rollback_to(payload: serde_json::Value) -> serde_json::Value {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let target = payload["targetStep"].as_i64().unwrap_or(1) as u8;
        let rec = screenplay::rollback_to(pid, target);
        serde_json::to_value(&rec).unwrap_or_default()
    }

    #[tauri::command]
    pub fn screenplay_list_versions(payload: serde_json::Value) -> Vec<serde_json::Value> {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let step = payload["stepNumber"].as_i64().unwrap_or(1) as u8;
        screenplay::list_versions(pid, step)
            .into_iter()
            .filter_map(|v| serde_json::to_value(&v).ok())
            .collect()
    }

    #[tauri::command]
    pub fn screenplay_restore_version(payload: serde_json::Value) {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let step = payload["stepNumber"].as_i64().unwrap_or(1) as u8;
        let vid = payload["versionId"].as_str().unwrap_or("");
        screenplay::restore_version(pid, step, vid);
    }

    #[tauri::command]
    pub fn screenplay_set_step_selection(payload: serde_json::Value) {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let step = payload["stepNumber"].as_i64().unwrap_or(1) as u8;
        let sel = payload["selectionId"].as_str().map(String::from);
        screenplay::set_step_selection(pid, step, sel);
    }

    #[tauri::command]
    pub fn screenplay_get_checkpoint(payload: serde_json::Value) -> Option<String> {
        let pid = payload["projectId"].as_str().unwrap_or("");
        let trigger = payload["trigger"].as_str().unwrap_or("");
        screenplay::get_checkpoint(pid, trigger)
    }

    #[tauri::command]
    pub async fn screenplay_regenerate_checkpoint(
        state: State<'_, DbState>,
        payload: serde_json::Value,
    ) -> Result<String, String> {
        let pid = payload["projectId"].as_str().unwrap_or("").to_string();
        let trigger = payload["trigger"].as_str().unwrap_or("after-step-6").to_string();

        let settings = {
            let conn = state.lock().map_err(|e| e.to_string())?;
            crud::get_app_settings(&conn)
        };
        let settings_json = serde_json::to_value(&settings).unwrap_or_default();

        screenplay::generate_checkpoint_async(settings_json, &pid, &trigger).await
    }

    // ── Pi AI Sidecar ──

    pub(crate) async fn import_legacy_settings_impl(
        db: &DbState,
        pi: &PiState,
        only_if_empty: bool,
    ) -> Result<serde_json::Value, String> {
        let settings = with_db(db, crud::get_app_settings)?;
        let api_key = settings.text_key.trim().to_string();
        if api_key.is_empty() {
            return Ok(serde_json::json!({
                "imported": false,
                "reason": "no_legacy_key",
            }));
        }

        if only_if_empty {
            let auth_status = pi.get_json("/api/auth/status").await?;
            let has_connected = auth_status
                .get("providers")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .any(|p| p.get("connected").and_then(|c| c.as_bool()) == Some(true))
                })
                .unwrap_or(false);
            if has_connected {
                return Ok(serde_json::json!({
                    "imported": false,
                    "reason": "already_configured",
                }));
            }
        }

        let endpoint = settings.text_endpoint.trim().to_string();
        let model = settings.text_model.trim().to_string();
        let provider = pi_sidecar::map_legacy_provider(&endpoint);

        let mut key_payload = serde_json::json!({
            "provider": provider,
            "apiKey": api_key,
        });
        if provider == "custom" && !endpoint.is_empty() {
            key_payload["baseUrl"] = serde_json::Value::String(endpoint);
        }
        if !model.is_empty() {
            key_payload["defaultModel"] = serde_json::Value::String(model.clone());
        }

        pi.post_json("/api/auth/apikey", &key_payload).await?;

        if !model.is_empty() {
            let _ = pi
                .post_json(
                    "/api/auth/defaults",
                    &serde_json::json!({
                        "activeProvider": provider,
                        "activeModel": model,
                    }),
                )
                .await;
        }

        Ok(serde_json::json!({
            "imported": true,
            "provider": provider,
            "model": model,
        }))
    }

    #[tauri::command]
    pub fn pi_status(pi_state: State<'_, PiState>) -> serde_json::Value {
        pi_state.status()
    }

    #[tauri::command]
    pub async fn pi_list_providers(pi_state: State<'_, PiState>) -> Result<serde_json::Value, String> {
        pi_state.get_json("/api/providers").await
    }

    #[tauri::command]
    pub async fn pi_list_models(
        pi_state: State<'_, PiState>,
        provider: String,
    ) -> Result<serde_json::Value, String> {
        let encoded = pi_sidecar::url_encode_component(provider.trim());
        pi_state
            .get_json(&format!("/api/models?provider={}", encoded))
            .await
    }

    #[tauri::command]
    pub async fn pi_get_auth_status(
        pi_state: State<'_, PiState>,
    ) -> Result<serde_json::Value, String> {
        pi_state.get_json("/api/auth/status").await
    }

    #[tauri::command]
    pub async fn pi_save_api_key(
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        pi_state.post_json("/api/auth/apikey", &payload).await
    }

    #[tauri::command]
    pub async fn pi_remove_auth(
        pi_state: State<'_, PiState>,
        provider: String,
    ) -> Result<serde_json::Value, String> {
        let encoded = pi_sidecar::url_encode_component(provider.trim());
        pi_state
            .delete_json(&format!("/api/auth/{}", encoded))
            .await
    }

    #[tauri::command]
    pub async fn pi_save_defaults(
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        pi_state.post_json("/api/auth/defaults", &payload).await
    }

    #[tauri::command]
    pub async fn pi_test_provider(
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        // Give Node's 20s AUTH_TEST_TIMEOUT_MS headroom so it returns structured JSON
        pi_state
            .post_json_with_timeout(
                "/api/auth/test",
                &payload,
                std::time::Duration::from_secs(30),
            )
            .await
    }

    #[tauri::command]
    pub async fn pi_oauth_start(
        pi_state: State<'_, PiState>,
        provider: String,
    ) -> Result<serde_json::Value, String> {
        pi_state
            .post_json(
                "/api/oauth/start",
                &serde_json::json!({ "provider": provider }),
            )
            .await
    }

    #[tauri::command]
    pub async fn pi_oauth_status(
        pi_state: State<'_, PiState>,
        session_id: String,
    ) -> Result<serde_json::Value, String> {
        let encoded = pi_sidecar::url_encode_component(session_id.trim());
        pi_state
            .get_json(&format!("/api/oauth/status/{}", encoded))
            .await
    }

    #[tauri::command]
    pub async fn pi_oauth_submit(
        pi_state: State<'_, PiState>,
        session_id: String,
        input: String,
    ) -> Result<serde_json::Value, String> {
        let encoded = pi_sidecar::url_encode_component(session_id.trim());
        pi_state
            .post_json(
                &format!("/api/oauth/submit/{}", encoded),
                &serde_json::json!({ "input": input }),
            )
            .await
    }

    #[tauri::command]
    pub async fn pi_stream_generate(
        app: AppHandle,
        state: State<'_, DbState>,
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let session_key = payload
            .get("sessionKey")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        let provider = payload
            .get("provider")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let model_id = payload
            .get("modelId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let mut terminal_event: Option<serde_json::Value> = None;
        let app_for_emit = app.clone();

        pi_state
            .stream_sse("/api/stream", &payload, |event| {
                if let Some(ev_type) = event.get("type").and_then(|v| v.as_str()) {
                    if matches!(ev_type, "done" | "aborted" | "error") {
                        terminal_event = Some(event.clone());
                    }
                }
                app_for_emit.emit("pi:stream-event", &event).ok();
            })
            .await?;

        let Some(final_event) = terminal_event else {
            return Err("Pi stream ended without terminal event".to_string());
        };

        let ev_type = final_event
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        match ev_type {
            "done" => {
                let effective_provider = final_event
                    .get("provider")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&provider)
                    .to_string();
                let effective_model = final_event
                    .get("model")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&model_id)
                    .to_string();
                let usage = final_event
                    .get("usage")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));
                let stop_reason = final_event
                    .get("stopReason")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                let context_opt = final_event
                    .get("context")
                    .filter(|v| !v.is_null())
                    .cloned();

                let db_res = with_db(&state, |conn| {
                    if let Err(e) = crud::record_pi_usage(
                        conn,
                        session_key.as_deref(),
                        &effective_provider,
                        &effective_model,
                        &usage,
                        stop_reason.as_deref(),
                    ) {
                        log::warn!("Failed to persist Pi usage log: {}", e);
                    }
                    if let (Some(sk), Some(ctx)) = (session_key.as_deref(), context_opt.as_ref()) {
                        if let Err(e) = crud::save_pi_context(
                            conn,
                            sk,
                            &effective_provider,
                            &effective_model,
                            ctx,
                        ) {
                            log::warn!("Failed to persist Pi context: {}", e);
                        }
                    }
                });
                if let Err(e) = db_res {
                    log::warn!("Failed to lock DB for Pi persistence: {}", e);
                }

                Ok(final_event)
            }
            "aborted" => {
                if let (Some(sk), Some(ctx)) = (
                    session_key.as_deref(),
                    final_event.get("context").filter(|v| !v.is_null()),
                ) {
                    let effective_provider = final_event
                        .get("provider")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&provider);
                    let effective_model = final_event
                        .get("model")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&model_id);
                    if let Err(e) = with_db(&state, |conn| {
                        if let Err(err) = crud::save_pi_context(
                            conn,
                            sk,
                            effective_provider,
                            effective_model,
                            ctx,
                        ) {
                            log::warn!("Failed to persist aborted Pi context: {}", err);
                        }
                    }) {
                        log::warn!("Failed to lock DB for aborted Pi context: {}", e);
                    }
                }
                Ok(final_event)
            }
            "error" => {
                let msg = final_event
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Pi generation error");
                Err(msg.to_string())
            }
            _ => Ok(final_event),
        }
    }

    #[tauri::command]
    pub async fn pi_abort_stream(
        pi_state: State<'_, PiState>,
        request_id: String,
    ) -> Result<serde_json::Value, String> {
        pi_state
            .post_json(
                "/api/abort",
                &serde_json::json!({ "requestId": request_id }),
            )
            .await
    }

    #[tauri::command]
    pub fn pi_get_usage_summary(state: State<'_, DbState>) -> Result<serde_json::Value, String> {
        with_db(&state, crud::get_pi_usage_summary)
    }

    #[tauri::command]
    pub fn pi_get_context(
        state: State<'_, DbState>,
        session_key: String,
    ) -> Result<Option<serde_json::Value>, String> {
        with_db(&state, |c| crud::get_pi_context(c, &session_key))
    }

    #[tauri::command]
    pub fn pi_save_context(
        state: State<'_, DbState>,
        session_key: String,
        provider: String,
        model_id: String,
        context: serde_json::Value,
    ) -> Result<(), String> {
        with_db(&state, |c| {
            crud::save_pi_context(c, &session_key, &provider, &model_id, &context)
        })?
    }

    #[tauri::command]
    pub async fn pi_import_legacy_settings(
        state: State<'_, DbState>,
        pi_state: State<'_, PiState>,
    ) -> Result<serde_json::Value, String> {
        import_legacy_settings_impl(state.inner(), pi_state.inner(), false).await
    }

    // ── Media Generation & Agent Pipeline ──

    const MEDIA_MODELS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
    const MEDIA_GENERATION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);
    // Longer than the sidecar's status query and download together, so polls of one job never overlap
    const VIDEO_STATUS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

    #[tauri::command]
    pub async fn pi_media_get_config(
        pi_state: State<'_, PiState>,
    ) -> Result<serde_json::Value, String> {
        pi_state.get_json("/api/media/config").await
    }

    #[tauri::command]
    pub async fn pi_media_save_config(
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        pi_state.post_json("/api/media/config", &payload).await
    }

    #[tauri::command]
    pub async fn pi_media_list_models(
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        pi_state
            .post_json_with_timeout("/api/media/models", &payload, MEDIA_MODELS_TIMEOUT)
            .await
    }

    fn merge_media_record(
        kind: &str,
        default_status: &str,
        payload: &serde_json::Value,
        response: &serde_json::Value,
    ) -> serde_json::Value {
        let mut rec = response.clone();
        if let Some(map) = rec.as_object_mut() {
            map.entry("kind".to_string())
                .or_insert_with(|| serde_json::Value::String(kind.to_string()));
            map.entry("status".to_string())
                .or_insert_with(|| serde_json::Value::String(default_status.to_string()));
            for key in ["taskId", "unitIndex", "prompt", "model", "provider"] {
                let missing = matches!(map.get(key), None | Some(serde_json::Value::Null));
                if missing {
                    if let Some(v) = payload.get(key) {
                        if !v.is_null() {
                            map.insert(key.to_string(), v.clone());
                        }
                    }
                }
            }
        }
        rec
    }

    #[tauri::command]
    pub async fn pi_generate_image(
        state: State<'_, DbState>,
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let response = pi_state
            .post_json_with_timeout("/api/media/generate-image", &payload, MEDIA_GENERATION_TIMEOUT)
            .await?;
        let record = merge_media_record("image", "completed", &payload, &response);
        with_db(&state, |conn| crud::save_media_response(conn, &record))??;
        Ok(record)
    }

    #[tauri::command]
    pub async fn pi_generate_video(
        state: State<'_, DbState>,
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let response = pi_state
            .post_json_with_timeout("/api/media/generate-video", &payload, MEDIA_GENERATION_TIMEOUT)
            .await?;
        let record = merge_media_record("video", "queued", &payload, &response);
        with_db(&state, |conn| crud::save_media_response(conn, &record))??;
        Ok(record)
    }

    #[tauri::command]
    pub async fn pi_video_status(
        state: State<'_, DbState>,
        pi_state: State<'_, PiState>,
        job_id: String,
    ) -> Result<serde_json::Value, String> {
        let trimmed = job_id.trim();
        let encoded = pi_sidecar::url_encode_component(trimmed);
        let status_json = pi_state
            .get_json_with_timeout(
                &format!("/api/media/video-status/{}", encoded),
                VIDEO_STATUS_TIMEOUT,
            )
            .await?;
        with_db(&state, |conn| {
            crud::update_media_generation_status(conn, trimmed, &status_json)
        })??;
        Ok(status_json)
    }

    #[tauri::command]
    pub async fn pi_cancel_media(
        state: State<'_, DbState>,
        pi_state: State<'_, PiState>,
        request_id: Option<String>,
        job_id: Option<String>,
    ) -> Result<serde_json::Value, String> {
        let payload = serde_json::json!({ "requestId": request_id, "jobId": job_id });
        let response = pi_state.post_json("/api/media/cancel", &payload).await;
        let Some(job_id) = job_id else {
            return response;
        };
        let answer = response.unwrap_or_else(|e| {
            log::warn!("Media cancel did not reach the sidecar: {}", e);
            serde_json::json!({ "jobId": job_id, "status": "cancelled", "remoteCancelled": false })
        });
        with_db(&state, |conn| {
            crud::update_media_generation_status(conn, &job_id, &answer)
        })??;
        Ok(answer)
    }

    #[tauri::command]
    pub fn list_media_generations(
        state: State<'_, DbState>,
        kind: Option<String>,
        task_id: Option<String>,
    ) -> Result<Vec<serde_json::Value>, String> {
        with_db(&state, |c| {
            crud::list_media_generations(c, kind.as_deref(), task_id.as_deref())
        })
    }

    #[tauri::command]
    pub fn delete_media_generation(
        state: State<'_, DbState>,
        id: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::delete_media_generation(c, &id))??;
        Ok(serde_json::json!({ "ok": true, "id": id }))
    }

    #[tauri::command]
    pub async fn pi_agent_run(
        app: AppHandle,
        state: State<'_, DbState>,
        pi_state: State<'_, PiState>,
        payload: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let provider = payload
            .get("provider")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let model_id = payload
            .get("modelId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let session_key = payload
            .get("sessionKey")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        let mut terminal_event: Option<serde_json::Value> = None;
        let app_for_emit = app.clone();

        pi_state
            .stream_sse("/api/agent/run", &payload, |event| {
                if let Some(ev_type) = event.get("type").and_then(|v| v.as_str()) {
                    if matches!(ev_type, "run_done" | "run_aborted" | "run_error" | "error") {
                        terminal_event = Some(event.clone());
                    }
                }
                app_for_emit.emit("pi:agent-event", &event).ok();
            })
            .await?;

        let Some(final_event) = terminal_event else {
            return Err("Pi agent stream ended without terminal event".to_string());
        };

        let ev_type = final_event
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        match ev_type {
            "run_done" => {
                let run_id = final_event
                    .get("runId")
                    .and_then(|v| v.as_str())
                    .map(|id| format!("agent:{}", id));
                let eff_session = session_key.or(run_id);
                let eff_provider = final_event
                    .get("provider")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&provider)
                    .to_string();
                let eff_model = final_event
                    .get("model")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&model_id)
                    .to_string();
                let total_usage = final_event
                    .get("totalUsage")
                    .or_else(|| final_event.get("usage"))
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({}));

                if let Err(e) = with_db(&state, |conn| {
                    if let Err(err) = crud::record_pi_usage(
                        conn,
                        eff_session.as_deref(),
                        &eff_provider,
                        &eff_model,
                        &total_usage,
                        Some("stop"),
                    ) {
                        log::warn!("Failed to persist Pi agent usage log: {}", err);
                    }
                }) {
                    log::warn!("Failed to lock DB for Pi agent usage log: {}", e);
                }
                Ok(final_event)
            }
            "run_aborted" => Ok(final_event),
            "run_error" | "error" => {
                let msg = final_event
                    .get("error")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Pi agent pipeline error");
                Err(msg.to_string())
            }
            _ => Ok(final_event),
        }
    }

    #[tauri::command]
    pub async fn pi_agent_approve(
        pi_state: State<'_, PiState>,
        run_id: String,
        approved: bool,
        feedback: Option<String>,
    ) -> Result<serde_json::Value, String> {
        let encoded = pi_sidecar::url_encode_component(run_id.trim());
        let mut body = serde_json::json!({ "approved": approved });
        if let Some(fb) = feedback {
            body["feedback"] = serde_json::Value::String(fb);
        }
        pi_state
            .post_json(&format!("/api/agent/approve/{}", encoded), &body)
            .await
    }

    #[tauri::command]
    pub async fn pi_agent_abort(
        pi_state: State<'_, PiState>,
        run_id: String,
    ) -> Result<serde_json::Value, String> {
        let encoded = pi_sidecar::url_encode_component(run_id.trim());
        pi_state
            .post_json(
                &format!("/api/agent/abort/{}", encoded),
                &serde_json::json!({}),
            )
            .await
    }

    // ── Project Archive & Native Export ──

    #[tauri::command]
    pub async fn save_export_file(
        app: AppHandle,
        default_name: String,
        filter_name: String,
        extensions: Vec<String>,
        content: String,
    ) -> Result<serde_json::Value, String> {
        let result = tokio::task::spawn_blocking(move || -> Result<serde_json::Value, String> {
            let ext_refs: Vec<&str> = extensions
                .iter()
                .map(|s| s.trim().trim_start_matches('.'))
                .filter(|s| !s.is_empty())
                .collect();
            let mut dialog = app.dialog().file().set_file_name(&default_name);
            if !filter_name.trim().is_empty() && !ext_refs.is_empty() {
                dialog = dialog.add_filter(&filter_name, &ext_refs);
            }
            let Some(picked) = dialog.blocking_save_file() else {
                return Ok(serde_json::json!({ "cancelled": true }));
            };
            let path = picked
                .into_path()
                .map_err(|e| format!("无法解析导出路径：{}", e))?;
            let parent = path.parent().ok_or_else(|| "导出目录无效".to_string())?;
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("创建导出目录失败：{}", e))?;
            }
            let tmp_name = format!(
                ".{}.{}.tmp",
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("export"),
                uuid::Uuid::new_v4()
            );
            let tmp_path = parent.join(tmp_name);
            let write_res = (|| -> std::io::Result<()> {
                use std::io::Write;
                let mut f = std::fs::File::create(&tmp_path)?;
                f.write_all(content.as_bytes())?;
                f.sync_all()?;
                Ok(())
            })();
            if let Err(e) = write_res {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!("写入导出文件失败：{}", e));
            }
            if let Err(e) = std::fs::rename(&tmp_path, &path) {
                let _ = std::fs::remove_file(&tmp_path);
                return Err(format!("保存导出文件失败：{}", e));
            }
            Ok(serde_json::json!({
                "cancelled": false,
                "filePath": path.to_string_lossy().to_string(),
            }))
        })
        .await
        .map_err(|e| format!("导出任务异常：{}", e))??;

        Ok(result)
    }

    #[tauri::command]
    pub fn export_project_archive(
        state: State<'_, DbState>,
        project_id: Option<String>,
        task_id: Option<String>,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| {
            crud::export_project_archive(c, project_id.as_deref(), task_id.as_deref())
        })?
    }

    #[tauri::command]
    pub fn import_project_archive(
        state: State<'_, DbState>,
        archive_json: String,
    ) -> Result<serde_json::Value, String> {
        with_db(&state, |c| crud::import_project_archive(c, &archive_json))?
    }

    // ── File dialogs ──

    #[tauri::command]
    pub async fn select_text_file(app: AppHandle) -> serde_json::Value {
        let result = tokio::task::spawn_blocking(move || {
            let picked = app
                .dialog()
                .file()
                .add_filter("Text files", &["txt", "md", "fountain", "fdx", "csv", "json"])
                .blocking_pick_file();
            let Some(file_path) = picked else {
                return serde_json::json!({ "cancelled": true, "content": "" });
            };
            let path = match file_path.into_path() {
                Ok(p) => p,
                Err(e) => {
                    return serde_json::json!({
                        "cancelled": true,
                        "content": "",
                        "error": format!("无法解析文件路径：{}", e),
                    });
                }
            };
            let meta = match std::fs::metadata(&path) {
                Ok(m) => m,
                Err(e) => {
                    return serde_json::json!({
                        "cancelled": true,
                        "content": "",
                        "error": format!("读取文件信息失败：{}", e),
                    });
                }
            };
            if meta.len() > MAX_TEXT_FILE_BYTES {
                return serde_json::json!({
                    "cancelled": true,
                    "content": "",
                    "error": "文件超过 200 MB 大小限制",
                });
            }
            match std::fs::read_to_string(&path) {
                Ok(content) => serde_json::json!({
                    "cancelled": false,
                    "filePath": path.to_string_lossy().to_string(),
                    "content": content,
                }),
                Err(e) => serde_json::json!({
                    "cancelled": true,
                    "content": "",
                    "error": format!("读取文本文件失败：{}", e),
                }),
            }
        })
        .await;

        result.unwrap_or_else(|e| {
            serde_json::json!({
                "cancelled": true,
                "content": "",
                "error": format!("文件选择任务异常：{}", e),
            })
        })
    }

    #[tauri::command]
    pub async fn select_image_file(app: AppHandle) -> serde_json::Value {
        let result = tokio::task::spawn_blocking(move || {
            let picked = app
                .dialog()
                .file()
                .add_filter("Image files", &["png", "jpg", "jpeg", "webp", "gif"])
                .blocking_pick_file();
            let Some(file_path) = picked else {
                return serde_json::json!({ "cancelled": true, "base64": "", "mimeType": "" });
            };
            let path = match file_path.into_path() {
                Ok(p) => p,
                Err(e) => {
                    return serde_json::json!({
                        "cancelled": true,
                        "base64": "",
                        "mimeType": "",
                        "error": format!("无法解析文件路径：{}", e),
                    });
                }
            };
            let meta = match std::fs::metadata(&path) {
                Ok(m) => m,
                Err(e) => {
                    return serde_json::json!({
                        "cancelled": true,
                        "base64": "",
                        "mimeType": "",
                        "error": format!("读取图片信息失败：{}", e),
                    });
                }
            };
            if meta.len() > MAX_IMAGE_FILE_BYTES {
                return serde_json::json!({
                    "cancelled": true,
                    "base64": "",
                    "mimeType": "",
                    "error": "图片超过 20 MB 大小限制",
                });
            }
            let bytes = match std::fs::read(&path) {
                Ok(b) => b,
                Err(e) => {
                    return serde_json::json!({
                        "cancelled": true,
                        "base64": "",
                        "mimeType": "",
                        "error": format!("读取图片文件失败：{}", e),
                    });
                }
            };
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            let mime_type = mime_type_for_extension(ext);
            let base64 = encode_base64(&bytes);
            serde_json::json!({
                "cancelled": false,
                "filePath": path.to_string_lossy().to_string(),
                "base64": base64,
                "mimeType": mime_type,
            })
        })
        .await;

        result.unwrap_or_else(|e| {
            serde_json::json!({
                "cancelled": true,
                "base64": "",
                "mimeType": "",
                "error": format!("图片选择任务异常：{}", e),
            })
        })
    }
}

pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    std::panic::set_hook(Box::new(|panic_info| {
        log::error!("CineForge unhandled panic: {}", panic_info);
    }));

    let app = match tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            let app_data = app.path().app_data_dir()?;
            let db_path = app_data.join("cineforge.db");

            if let Some(parent) = db_path.parent() {
                std::fs::create_dir_all(parent)?;
            }

            let conn = db::init_database(&db_path)?;
            let db_state = Arc::new(Mutex::new(conn));
            app.manage(db_state.clone());
            app.manage(Mutex::<Option<String>>::new(None));

            let resource_dir = app.path().resource_dir().ok();
            let sidecar = Arc::new(pi_sidecar::PiSidecar::new(app_data.clone(), resource_dir));
            app.manage(sidecar.clone());

            // Non-blocking background startup + one-time legacy key auto-migration
            tauri::async_runtime::spawn(async move {
                let start_res = tokio::task::spawn_blocking({
                    let s = sidecar.clone();
                    move || s.start()
                })
                .await;

                match start_res {
                    Ok(Ok(())) => {
                        match cmd::import_legacy_settings_impl(&db_state, &sidecar, true).await {
                            Ok(result) => {
                                if result.get("imported").and_then(|v| v.as_bool()) == Some(true) {
                                    log::info!("Auto-migrated legacy text API settings: {}", result);
                                }
                            }
                            Err(e) => {
                                log::warn!("Legacy API key auto-migration skipped: {}", e);
                            }
                        }
                    }
                    Ok(Err(e)) => {
                        log::warn!("Pi sidecar background startup failed (non-fatal): {}", e);
                    }
                    Err(e) => {
                        log::warn!("Pi sidecar startup task panicked (non-fatal): {}", e);
                    }
                }
            });

            // Initialize screenplay projects directory
            services::screenplay_store::init_projects_dir(&app_data);

            log::info!(
                "CineForge v{} started, database at: {:?}",
                env!("CARGO_PKG_VERSION"),
                db_path
            );
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmd::get_version,
            cmd::get_database_meta,
            cmd::get_app_settings,
            cmd::save_app_settings,
            cmd::test_connection,
            cmd::get_recent_script_tasks,
            cmd::get_recent_image_tasks,
            cmd::get_recent_video_tasks,
            cmd::load_script_task,
            cmd::delete_script_task,
            cmd::delete_image_task,
            cmd::delete_video_task,
            cmd::save_script_draft,
            cmd::save_image_prompt_draft,
            cmd::save_video_prompt_draft,
            cmd::save_script_generation,
            cmd::update_script_body,
            cmd::import_existing_script,
            cmd::run_script_review,
            cmd::run_image_generation,
            cmd::run_video_generation,
            cmd::run_image_review,
            cmd::run_video_review,
            cmd::run_asset_extraction,
            cmd::get_assets_by_task,
            cmd::update_assets,
            cmd::run_prompt_generation,
            cmd::run_prompt_group_generation,
            cmd::update_prompt_output,
            cmd::get_prompt_output_by_task,
            cmd::get_scene_count,
            cmd::get_segment_titles,
            cmd::run_prompt_quality_check,
            cmd::generate_outline,
            cmd::confirm_outline,
            cmd::get_outline,
            cmd::get_projects,
            cmd::rename_project,
            cmd::delete_project,
            cmd::seedance_run_phase_ad,
            cmd::seedance_get_analysis,
            cmd::seedance_run_unit,
            cmd::seedance_run_all,
            cmd::seedance_list_units,
            cmd::seedance_save_units,
            cmd::seedance_get_unit,
            cmd::set_auth_token,
            cmd::auth_login,
            cmd::auth_register,
            cmd::auth_refresh,
            cmd::auth_get_current_user,
            cmd::auth_logout,
            cmd::auth_change_password,
            cmd::auth_reset_password,
            cmd::auth_list_local_accounts,
            cmd::screenplay_skill_status,
            cmd::screenplay_create_project,
            cmd::screenplay_get_project,
            cmd::screenplay_list_recent_projects,
            cmd::screenplay_delete_project,
            cmd::screenplay_update_step_structured,
            cmd::screenplay_rename_project,
            cmd::screenplay_finalize_to_script_task,
            cmd::screenplay_generate_step,
            cmd::screenplay_selfcheck_step,
            cmd::screenplay_get_cached_selfcheck,
            cmd::screenplay_approve_step,
            cmd::screenplay_rollback_to,
            cmd::screenplay_list_versions,
            cmd::screenplay_restore_version,
            cmd::screenplay_set_step_selection,
            cmd::screenplay_get_checkpoint,
            cmd::screenplay_regenerate_checkpoint,
            cmd::pi_status,
            cmd::pi_list_providers,
            cmd::pi_list_models,
            cmd::pi_get_auth_status,
            cmd::pi_save_api_key,
            cmd::pi_remove_auth,
            cmd::pi_save_defaults,
            cmd::pi_test_provider,
            cmd::pi_oauth_start,
            cmd::pi_oauth_status,
            cmd::pi_oauth_submit,
            cmd::pi_stream_generate,
            cmd::pi_abort_stream,
            cmd::pi_get_usage_summary,
            cmd::pi_get_context,
            cmd::pi_save_context,
            cmd::pi_import_legacy_settings,
            cmd::pi_media_get_config,
            cmd::pi_media_save_config,
            cmd::pi_media_list_models,
            cmd::pi_generate_image,
            cmd::pi_generate_video,
            cmd::pi_video_status,
            cmd::pi_cancel_media,
            cmd::list_media_generations,
            cmd::delete_media_generation,
            cmd::pi_agent_run,
            cmd::pi_agent_approve,
            cmd::pi_agent_abort,
            cmd::save_export_file,
            cmd::export_project_archive,
            cmd::import_project_archive,
            cmd::select_text_file,
            cmd::select_image_file,
        ])
        .build(tauri::generate_context!())
    {
        Ok(app) => app,
        Err(e) => {
            log::error!("error while building CineForge: {}", e);
            return;
        }
    };

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(sidecar) = app_handle.try_state::<Arc<pi_sidecar::PiSidecar>>() {
                sidecar.shutdown();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::cmd::{encode_base64, mime_type_for_extension};

    #[test]
    fn base64_rfc4648_vectors_and_binary() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foob"), "Zm9vYg==");
        assert_eq!(encode_base64(b"fooba"), "Zm9vYmE=");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
        assert_eq!(encode_base64(&[0xff, 0x00, 0xab]), "/wCr");
    }

    #[test]
    fn mime_type_detection() {
        assert_eq!(mime_type_for_extension("png"), "image/png");
        assert_eq!(mime_type_for_extension("PNG"), "image/png");
        assert_eq!(mime_type_for_extension(".jpg"), "image/jpeg");
        assert_eq!(mime_type_for_extension("JPEG"), "image/jpeg");
        assert_eq!(mime_type_for_extension("webp"), "image/webp");
        assert_eq!(mime_type_for_extension("gif"), "image/gif");
        assert_eq!(mime_type_for_extension("bmp"), "application/octet-stream");
    }
}
