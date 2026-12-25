use std::sync::OnceLock;

use regex_lite::Regex;
use rusqlite::Connection;

use crate::db::crud;
use crate::llm::config::RuntimeConfig;
use crate::llm::server_proxy;
use crate::services::screenplay_store;
use crate::utils::step_parser;

fn imported_scene_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"【\s*(场景|场)\s*[一二三四五六七八九十百零\d]+\s*[:：][^】]+】\s*[（(][^)）]*[)）]")
            .expect("valid imported scene regex")
    })
}

fn markdown_scene_re() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?m)^(?:(?:#{1,4}\s*)?【\s*(?:场景|场)\s*[一二三四五六七八九十百零\d]+[^】\n]*】.*|#{1,4}\s*【?(?:场景|场)\s*[一二三四五六七八九十百零\d]+.*)$",
        )
        .ok()
    })
    .as_ref()
}

fn build_scenes_from_matches(script_text: &str, matches: &[regex_lite::Match<'_>]) -> Vec<serde_json::Value> {
    matches
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let start = m.start();
            let end = if i + 1 < matches.len() {
                matches[i + 1].start()
            } else {
                script_text.len()
            };
            let block = script_text.get(start..end).unwrap_or("").trim().to_string();
            let header = block.lines().next().unwrap_or("").trim().to_string();
            let body = block
                .strip_prefix(&header)
                .unwrap_or("")
                .trim()
                .to_string();
            let dur = duration_digits_re()
                .captures(&header)
                .and_then(|c| c.get(1))
                .map(|m| format!("约 {} 秒", m.as_str()))
                .unwrap_or_else(|| "约 30 秒".into());
            serde_json::json!({
                "index": i + 1,
                "header": header,
                "duration": dur,
                "plotRhythm": "中",
                "emotionRhythm": "中",
                "body": body,
            })
        })
        .collect()
}

pub fn extract_best_script_from_record(rec: &screenplay_store::ProjectRecord) -> Option<String> {
    extract_script_from_steps(rec, &[8, 5, 4, 3, 2, 1, 6, 7])
}

/// The active text of the first of these steps that has any.
pub fn extract_script_from_steps(
    rec: &screenplay_store::ProjectRecord,
    steps: &[u8],
) -> Option<String> {
    for step in steps {
        let Some(bucket) = rec.steps.get(&step.to_string()) else {
            continue;
        };
        let active = bucket
            .versions
            .iter()
            .find(|v| v.is_active)
            .or_else(|| bucket.versions.last());
        let Some(ver) = active else {
            continue;
        };
        if let Some(text) = ver.output.as_deref().filter(|s| !s.trim().is_empty()) {
            return Some(text.to_string());
        }
        if let Some(text) = ver
            .structured
            .as_ref()
            .and_then(screenplay_store::extract_output_text)
        {
            return Some(text);
        }
    }
    None
}

pub fn split_script_scenes(title: &str, duration: &str, script_text: &str) -> Vec<serde_json::Value> {
    let trimmed = script_text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let primary_matches: Vec<_> = imported_scene_re().find_iter(trimmed).collect();
    if primary_matches.len() >= 2 {
        return build_scenes_from_matches(trimmed, &primary_matches);
    }
    if let Some(re) = markdown_scene_re() {
        let secondary_matches: Vec<_> = re.find_iter(trimmed).collect();
        if secondary_matches.len() >= 2 {
            return build_scenes_from_matches(trimmed, &secondary_matches);
        }
    }
    let header = if title.trim().is_empty() {
        "【完整剧本】".into()
    } else {
        format!("【完整剧本：{}】", title.trim())
    };
    let dur = if duration.trim().is_empty() {
        "未知"
    } else {
        duration.trim()
    };
    vec![serde_json::json!({
        "index": 1,
        "header": header,
        "duration": dur,
        "plotRhythm": "中",
        "emotionRhythm": "中",
        "body": trimmed,
    })]
}

fn duration_digits_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"[（(][^)）]*?(\d+)[^)）]*?[)）]").expect("valid duration digits regex")
    })
}

fn runtime_config_from_settings_json(settings: &serde_json::Value) -> RuntimeConfig {
    RuntimeConfig {
        api_key: settings["textKey"].as_str().unwrap_or_default().to_string(),
        api_base_url: settings["textEndpoint"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        default_model: settings["textModel"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(crate::services::DEFAULT_TEXT_MODEL)
            .to_string(),
        text_mode: settings["textMode"].as_str().unwrap_or("openai").to_string(),
        mode: "remote-configured".into(),
        image_endpoint: String::new(),
        image_key: String::new(),
        image_model: String::new(),
        review_threshold: settings["reviewThreshold"].as_i64().unwrap_or(90).clamp(0, 100) as u8,
        enable_local_save: settings["enableLocalSave"].as_bool().unwrap_or(false),
    }
}

// ── Skill Status ──

pub fn skill_status() -> serde_json::Value {
    serde_json::json!({
        "cached": true, "cacheDir": "(server-managed)", "main": true, "core": true,
        "formatUltrashort": true, "formatShort": true, "chinese": true, "craft": true,
        "aiPitfalls": true, "checkpointTemplate": true, "genreHookLibrary": true,
    })
}

// ── Public API for IPC handlers ──

pub fn create_project(init: screenplay_store::ProjectInit) -> screenplay_store::ProjectRecord {
    screenplay_store::create_project(init)
}

pub fn get_project(project_id: &str) -> Option<screenplay_store::ProjectRecord> {
    screenplay_store::load_project(project_id)
}

pub fn list_recent_projects(limit: usize) -> Vec<serde_json::Value> {
    screenplay_store::list_recent_projects(limit)
}

pub fn delete_project(project_id: &str) -> bool {
    screenplay_store::delete_project_file(project_id)
}

pub fn update_step_structured(
    project_id: &str,
    step_number: u8,
    structured: serde_json::Value,
) -> bool {
    screenplay_store::update_active_step_structured(project_id, step_number, structured)
}

pub fn rename_project(project_id: &str, new_name: &str) -> bool {
    screenplay_store::rename_project(project_id, new_name)
}

pub fn finalize_to_script_task(
    conn: &Connection,
    project_id: &str,
) -> Result<serde_json::Value, String> {
    let rec = screenplay_store::load_project(project_id).ok_or("Project not found")?;

    let project_name = rec
        .init
        .name
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| rec.init.concept.as_ref().map(|c| c.chars().take(30).collect()))
        .unwrap_or_else(|| "未命名剧本".into());
    let duration_str = rec.init.duration.clone().unwrap_or_else(|| "2分钟".into());

    let scenes = if rec.init.path.as_deref() == Some("import") {
        let imported_script = rec.init.imported_script.clone().unwrap_or_default();
        if imported_script.trim().is_empty() {
            return Err("Imported script is empty".into());
        }
        let matches: Vec<_> = imported_scene_re().find_iter(&imported_script).collect();

        if matches.len() >= 2 {
            build_scenes_from_matches(&imported_script, &matches)
        } else {
            let file_name = rec.init.imported_file_name.clone();
            let header = file_name
                .map(|n| format!("【导入剧本：{}】", n))
                .unwrap_or_else(|| "【导入剧本】".into());
            vec![serde_json::json!({
                "index": 1, "header": header, "duration": rec.init.duration.clone().unwrap_or_else(|| "未知".into()),
                "plotRhythm": "中", "emotionRhythm": "中", "body": imported_script.trim(),
            })]
        }
    } else {
        let legacy_step7_scenes = screenplay_store::get_active_version(project_id, 7)
            .and_then(|v| v.structured)
            .and_then(|s| s["scenes"].as_array().cloned())
            .filter(|arr| !arr.is_empty());

        if let Some(arr) = legacy_step7_scenes {
            arr
        } else {
            let best_script = extract_best_script_from_record(&rec)
                .ok_or_else(|| "请先生成或填写至少一步剧本内容后再定稿".to_string())?;
            split_script_scenes(&project_name, &duration_str, &best_script)
        }
    };

    let doctor = screenplay_store::get_active_version(project_id, 8).and_then(|v| v.structured);

    let result = crud::finalize_screenplay(
        conn,
        &crud::FinalizeScreenplayInput {
            project_name,
            duration: duration_str,
            concept: rec.init.concept.clone(),
            scenes,
            doctor,
            linked_script_task_id: rec.linked_script_task_id.clone(),
        },
    )?;

    screenplay_store::set_linked_script_task_id(project_id, &result.task_id)?;

    Ok(serde_json::json!({
        "projectId": result.project_id,
        "scriptTaskId": result.task_id,
        "wasCreate": result.was_create,
    }))
}

async fn generate_step_with_config(
    runtime_config: RuntimeConfig,
    project_id: &str,
    step_number: u8,
    user_feedback: Option<String>,
    on_chunk: impl Fn(&str),
) -> Result<serde_json::Value, String> {
    if runtime_config.api_key.is_empty() || runtime_config.api_base_url.is_empty() {
        return Err("API 未配置, 请先到设置页填写文字模型 API 地址和密钥.".into());
    }

    let rec = screenplay_store::load_project(project_id).ok_or("Project not found")?;
    let project_snapshot = screenplay_store::build_project_snapshot(project_id);

    let params = server_proxy::ContextualLlmParams {
        runtime_config,
        context_type: "screenplay_step".into(),
        context_params: serde_json::json!({
            "stepNumber": step_number,
            "init": rec.init,
            "projectSnapshot": project_snapshot,
            "userFeedback": user_feedback,
        }),
        temperature: None,
        max_tokens_override: None,
    };

    let mut full_text = String::new();
    server_proxy::request_contextual_llm_stream(params, |chunk| {
        full_text.push_str(chunk);
        on_chunk(chunk);
    })
    .await
    .map_err(|e| e.to_string())?;

    let structured = parse_step_output(step_number, &full_text);
    let label = user_feedback
        .as_ref()
        .map(|fb| format!("修改: {}", crate::services::truncate_chars(fb, 20)))
        .or_else(|| Some("初版".into()));

    let version = screenplay_store::append_version(
        project_id,
        step_number,
        label,
        Some(full_text.clone()),
        structured.clone(),
        user_feedback,
    )?;

    Ok(serde_json::json!({
        "versionId": version.id,
        "text": full_text,
        "structured": structured,
    }))
}

pub async fn generate_step(
    conn: &Connection,
    project_id: &str,
    step_number: u8,
    user_feedback: Option<String>,
    on_chunk: impl Fn(&str),
) -> Result<serde_json::Value, String> {
    let runtime_config = crate::services::runtime_config_from_conn(conn);
    generate_step_with_config(runtime_config, project_id, step_number, user_feedback, on_chunk)
        .await
}

pub async fn generate_step_async(
    settings: serde_json::Value,
    project_id: &str,
    step_number: u8,
    user_feedback: Option<String>,
    on_chunk: impl Fn(&str),
) -> Result<serde_json::Value, String> {
    let runtime_config = runtime_config_from_settings_json(&settings);
    generate_step_with_config(runtime_config, project_id, step_number, user_feedback, on_chunk)
        .await
}

async fn selfcheck_step_with_config(
    runtime_config: RuntimeConfig,
    project_id: &str,
    step_number: u8,
    on_chunk: impl Fn(&str),
) -> Result<serde_json::Value, String> {
    let rec = screenplay_store::load_project(project_id).ok_or("Project not found")?;

    let active = screenplay_store::get_active_version(project_id, step_number);
    let current_output = active
        .as_ref()
        .and_then(|v| v.output.clone())
        .unwrap_or_else(|| "(无产出)".into());
    let current_selection = rec.selections.get(&step_number.to_string()).cloned();

    let params = server_proxy::ContextualLlmParams {
        runtime_config,
        context_type: "screenplay_selfcheck".into(),
        context_params: serde_json::json!({
            "stepNumber": step_number,
            "init": rec.init,
            "currentOutput": current_output,
            "currentSelection": current_selection,
        }),
        temperature: None,
        max_tokens_override: None,
    };

    let mut full_text = String::new();
    server_proxy::request_contextual_llm_stream(params, |chunk| {
        full_text.push_str(chunk);
        on_chunk(chunk);
    })
    .await
    .map_err(|e| e.to_string())?;

    let items = parse_selfcheck(&full_text);
    screenplay_store::save_selfcheck(project_id, step_number, items.clone())?;

    Ok(serde_json::json!({ "items": items }))
}

pub async fn selfcheck_step(
    conn: &Connection,
    project_id: &str,
    step_number: u8,
    on_chunk: impl Fn(&str),
) -> Result<serde_json::Value, String> {
    let runtime_config = crate::services::runtime_config_from_conn(conn);
    selfcheck_step_with_config(runtime_config, project_id, step_number, on_chunk).await
}

pub async fn selfcheck_step_async(
    settings: serde_json::Value,
    project_id: &str,
    step_number: u8,
    on_chunk: impl Fn(&str),
) -> Result<serde_json::Value, String> {
    let runtime_config = runtime_config_from_settings_json(&settings);
    selfcheck_step_with_config(runtime_config, project_id, step_number, on_chunk).await
}

fn parse_step_output(step_number: u8, text: &str) -> Option<serde_json::Value> {
    step_parser::parse_step_output(step_number, text)
}

fn parse_selfcheck(text: &str) -> Vec<serde_json::Value> {
    step_parser::parse_selfcheck(text)
}

// ── Checkpoint ──

async fn generate_checkpoint_with_config(
    runtime_config: RuntimeConfig,
    project_id: &str,
    trigger: &str,
) -> Result<String, String> {
    let rec = screenplay_store::load_project(project_id).ok_or("Project not found")?;
    let project_snapshot = screenplay_store::build_project_snapshot(project_id);

    let params = server_proxy::ContextualLlmParams {
        runtime_config,
        context_type: "screenplay_checkpoint".into(),
        context_params: serde_json::json!({
            "init": rec.init,
            "projectSnapshot": project_snapshot,
        }),
        temperature: None,
        max_tokens_override: None,
    };

    let mut full_text = String::new();
    server_proxy::request_contextual_llm_stream(params, |chunk| {
        full_text.push_str(chunk);
    })
    .await
    .map_err(|e| e.to_string())?;

    let content = full_text.trim().to_string();
    if content.is_empty() {
        return Err("LLM 返回空, checkpoint 未生成".into());
    }

    screenplay_store::save_checkpoint(project_id, trigger, &content);
    Ok(content)
}

pub async fn generate_checkpoint(
    conn: &Connection,
    project_id: &str,
    trigger: &str,
) -> Result<String, String> {
    let runtime_config = crate::services::runtime_config_from_conn(conn);
    generate_checkpoint_with_config(runtime_config, project_id, trigger).await
}

pub async fn generate_checkpoint_async(
    settings: serde_json::Value,
    project_id: &str,
    trigger: &str,
) -> Result<String, String> {
    let runtime_config = runtime_config_from_settings_json(&settings);
    generate_checkpoint_with_config(runtime_config, project_id, trigger).await
}

pub fn get_checkpoint(project_id: &str, trigger: &str) -> Option<String> {
    screenplay_store::get_checkpoint(project_id, trigger)
}

pub fn get_cached_selfcheck(project_id: &str, step_number: u8) -> Option<serde_json::Value> {
    screenplay_store::get_selfcheck(project_id, step_number).map(|s| {
        serde_json::json!({ "items": s.items, "createdAt": s.created_at })
    })
}

pub fn approve_step(
    project_id: &str,
    step_number: u8,
    next_step: Option<u8>,
) -> screenplay_store::ProjectRecord {
    screenplay_store::approve_step(project_id, step_number, next_step).unwrap_or_else(|e| {
        log::error!("approve_step failed: {}", e);
        screenplay_store::ProjectRecord::empty_for(project_id)
    })
}

pub fn rollback_to(
    project_id: &str,
    target_step: u8,
) -> screenplay_store::ProjectRecord {
    screenplay_store::rollback_to(project_id, target_step).unwrap_or_else(|e| {
        log::error!("rollback_to failed: {}", e);
        screenplay_store::ProjectRecord::empty_for(project_id)
    })
}

pub fn list_versions(project_id: &str, step_number: u8) -> Vec<screenplay_store::VersionEntry> {
    screenplay_store::list_versions(project_id, step_number)
}

pub fn restore_version(project_id: &str, step_number: u8, version_id: &str) {
    if let Err(e) = screenplay_store::set_active_version(project_id, step_number, version_id) {
        log::error!("restore_version failed: {}", e);
    }
}

pub fn set_step_selection(project_id: &str, step_number: u8, selection_id: Option<String>) {
    if let Err(e) = screenplay_store::set_step_selection(project_id, step_number, selection_id) {
        log::error!("set_step_selection failed: {}", e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{configure_connection, schema};
    use std::path::PathBuf;
    use uuid::Uuid;

    struct TestProjectsDirGuard {
        dir: PathBuf,
        prev: Option<PathBuf>,
    }

    impl TestProjectsDirGuard {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("cineforge_e2e_sp_{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create e2e temp dir");
            let prev = screenplay_store::set_test_dir(Some(dir.clone()));
            Self { dir, prev }
        }
    }

    impl Drop for TestProjectsDirGuard {
        fn drop(&mut self) {
            screenplay_store::set_test_dir(self.prev.take());
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn setup_memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory db");
        configure_connection(&conn).expect("configure db");
        schema::create_tables(&conn).expect("create tables");
        conn
    }

    #[test]
    fn from_scratch_screenplay_to_archive_e2e() {
        let _dir_guard = TestProjectsDirGuard::new();
        let conn = setup_memory_db();

        // 1. Create project from scratch
        let created = create_project(screenplay_store::ProjectInit {
            name: Some("末班地铁的失物招领".into()),
            concept: Some("老站务员陈叔与乘客林岚在末班地铁寻回遗失磁带".into()),
            duration: Some("3分钟".into()),
            path: None,
            imported_script: None,
            imported_file_name: None,
            format: Some("short".into()),
            ultrashort_mode: None,
            genres: Some(vec!["温情悬疑".into()]),
            chinese: Some(true),
            master: None,
        });
        let pid = created.project_id.clone();

        // Empty project must return helpful Chinese error on finalize
        let empty_err = finalize_to_script_task(&conn, &pid).unwrap_err();
        assert_eq!(empty_err, "请先生成或填写至少一步剧本内容后再定稿");

        // 2. Save Step 1 & Step 5 via update_active_step_structured on a brand-new project (BUG #1)
        let step1_text = "主题：记忆可以被找回，但时间无法倒流。";
        let step5_text = "\
【场景一：地铁末班车厢】
雨夜，车厢灯光忽明忽暗。林岚在座位缝隙里发现一盘泛黄的磁带。

【场景二：站台失物招领处】
陈叔戴上老花镜，缓缓按下录音机播放键，熟悉的歌声回荡在空荡站台。";

        assert!(update_step_structured(
            &pid,
            1,
            serde_json::json!({ "content": step1_text })
        ));
        assert!(update_step_structured(
            &pid,
            5,
            serde_json::json!({ "content": step5_text })
        ));

        // 3. Reload & verify versions created with synced output and structured content
        let reloaded = get_project(&pid).expect("project exists on disk");
        assert!(reloaded.steps.contains_key("1"));
        assert!(reloaded.steps.contains_key("5"));
        let v1_list = list_versions(&pid, 1);
        assert_eq!(v1_list.len(), 1);
        assert_eq!(v1_list[0].version_number, 1);
        assert!(v1_list[0].is_active);
        assert_eq!(v1_list[0].output.as_deref(), Some(step1_text));

        let v5_list = list_versions(&pid, 5);
        assert_eq!(v5_list.len(), 1);
        assert_eq!(v5_list[0].output.as_deref(), Some(step5_text));

        // 4. Approve steps
        let after_s1 = approve_step(&pid, 1, Some(5));
        assert!(after_s1.done_steps.contains(&1));
        assert_eq!(after_s1.current_step, 5);
        let after_s5 = approve_step(&pid, 5, Some(8));
        assert!(after_s5.done_steps.contains(&5));
        assert_eq!(after_s5.current_step, 8);

        // 5. Finalize to script task — splits multi-scene v3.x prose without Step 7 JSON (BUG #2)
        let finalized = finalize_to_script_task(&conn, &pid).expect("finalize succeeds");
        let sql_pid = finalized["projectId"].as_str().expect("sql projectId").to_string();
        let task_id = finalized["scriptTaskId"].as_str().expect("scriptTaskId").to_string();
        assert_eq!(finalized["wasCreate"], true);

        let linked = get_project(&pid).expect("reloaded linked project");
        assert_eq!(linked.linked_script_task_id.as_deref(), Some(task_id.as_str()));

        // 6. Verify SQLite script task has scriptBody & sections
        let loaded_task = crud::load_script_task(&conn, &task_id).expect("load_script_task");
        let script_body = loaded_task["outputs"][0]["scriptBody"]
            .as_str()
            .expect("scriptBody present");
        assert!(script_body.contains("【场景一：地铁末班车厢】"));
        assert!(script_body.contains("【场景二：站台失物招领处】"));
        assert!(script_body.contains("林岚"));
        assert!(script_body.contains("陈叔"));
        let sections = loaded_task["sections"].as_array().expect("sections array");
        assert!(!sections.is_empty());

        let raw_str = loaded_task["outputs"][0]["rawResponse"]
            .as_str()
            .expect("rawResponse");
        let raw_json: serde_json::Value = serde_json::from_str(raw_str).expect("rawResponse json");
        assert_eq!(raw_json["scenes"].as_array().expect("scenes").len(), 2);

        // 7. Save & read multiple assets per category
        crud::update_assets(
            &conn,
            &task_id,
            r#"[{"name":"陈叔","role":"老站务员"},{"name":"林岚","role":"晚归乘客"}]"#,
            r#"[{"name":"地铁末班车厢"},{"name":"站台失物招领处"}]"#,
            r#"[{"name":"泛黄磁带"}]"#,
        );
        let assets = crud::get_assets_by_task(&conn, &task_id);
        assert_eq!(assets.len(), 5);
        assert_eq!(
            assets.iter().filter(|a| a["assetType"] == "character").count(),
            2
        );
        assert_eq!(
            assets.iter().filter(|a| a["assetType"] == "scene").count(),
            2
        );
        assert_eq!(
            assets.iter().filter(|a| a["assetType"] == "prop").count(),
            1
        );

        // 8. Export project archive and verify screenplayProject is included
        let archive = crud::export_project_archive(&conn, Some(&sql_pid), Some(&task_id))
            .expect("export archive");
        assert_eq!(archive["screenplayProject"]["projectId"], pid);

        // 9. Import project archive and verify BOTH SQLite and screenplay_store persist (BUG #4)
        let archive_str = serde_json::to_string(&archive).expect("serialize archive");
        let imported = crud::import_project_archive(&conn, &archive_str).expect("import archive");
        let new_pid = imported["projectId"].as_str().expect("new projectId").to_string();
        let new_tid = imported["taskId"].as_str().expect("new taskId").to_string();
        assert_ne!(new_pid, sql_pid);
        assert_ne!(new_tid, task_id);

        let imported_task = crud::load_script_task(&conn, &new_tid).expect("imported task");
        let imported_body = imported_task["outputs"][0]["scriptBody"]
            .as_str()
            .expect("imported scriptBody");
        assert!(imported_body.contains("【场景一：地铁末班车厢】"));
        assert!(imported_body.contains("【场景二：站台失物招领处】"));
        assert!(!imported_task["sections"].as_array().expect("sections").is_empty());
        assert_eq!(imported_task["assets"].as_array().expect("assets").len(), 5);

        let imported_sp = get_project(&new_pid).expect("imported screenplayProject persisted");
        assert_eq!(imported_sp.linked_script_task_id.as_deref(), Some(new_tid.as_str()));
        let imported_sp_script =
            extract_best_script_from_record(&imported_sp).expect("screenplay text present");
        assert!(imported_sp_script.contains("【场景一：地铁末班车厢】"));
        assert!(imported_sp_script.contains("【场景二：站台失物招领处】"));
        assert!(imported_sp.steps.contains_key("1"));
        assert!(imported_sp.steps.contains_key("5"));
        assert!(imported_sp.steps.contains_key("8"));

        // 10. Also verify importing archive WITHOUT screenplayProject still hydrates steps 5 & 8
        let mut archive_no_sp = archive;
        archive_no_sp["screenplayProject"] = serde_json::Value::Null;
        let imported2 = crud::import_project_archive(
            &conn,
            &serde_json::to_string(&archive_no_sp).expect("serialize archive_no_sp"),
        )
        .expect("import archive without screenplayProject");
        let new_pid2 = imported2["projectId"].as_str().expect("new_pid2").to_string();
        let hydrated_sp = get_project(&new_pid2).expect("hydrated screenplayProject persisted");
        assert!(hydrated_sp.steps.contains_key("5"));
        assert!(hydrated_sp.steps.contains_key("8"));
        assert_eq!(hydrated_sp.current_step, 8);
    }

    #[test]
    fn split_script_scenes_handles_markdown_and_single_scene() {
        let md = "### 场景一：雨夜咖啡馆\n林岚推门而入。\n\n### 场景二：街角电话亭\n陈叔挂断电话。";
        let scenes = split_script_scenes("雨夜", "2分钟", md);
        assert_eq!(scenes.len(), 2);
        assert_eq!(scenes[0]["header"], "### 场景一：雨夜咖啡馆");
        assert_eq!(scenes[1]["header"], "### 场景二：街角电话亭");

        let single = "一段没有场景标记的完整独白。";
        let wrapped = split_script_scenes("独白", "1分钟", single);
        assert_eq!(wrapped.len(), 1);
        assert_eq!(wrapped[0]["header"], "【完整剧本：独白】");
        assert_eq!(wrapped[0]["body"], single);
    }
}
