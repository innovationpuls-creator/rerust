use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use uuid::Uuid;

static PROJECTS_DIR: OnceLock<PathBuf> = OnceLock::new();

#[cfg(test)]
thread_local! {
    static TEST_PROJECTS_DIR: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn set_test_dir(dir: Option<PathBuf>) -> Option<PathBuf> {
    TEST_PROJECTS_DIR.with(|cell| cell.replace(dir))
}

pub fn is_initialized() -> bool {
    #[cfg(test)]
    if TEST_PROJECTS_DIR.with(|cell| cell.borrow().is_some()) {
        return true;
    }
    PROJECTS_DIR.get().is_some()
}

fn resolve_projects_dir() -> PathBuf {
    #[cfg(test)]
    if let Some(dir) = TEST_PROJECTS_DIR.with(|cell| cell.borrow().clone()) {
        if let Err(e) = std::fs::create_dir_all(&dir) {
            log::error!("Failed to create test screenplay projects dir {:?}: {}", dir, e);
        }
        return dir;
    }
    PROJECTS_DIR
        .get_or_init(|| {
            let dir = std::env::current_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .join("data")
                .join("screenplay-projects");
            if let Err(e) = std::fs::create_dir_all(&dir) {
                log::error!("Failed to create screenplay projects dir {:?}: {}", dir, e);
            }
            dir
        })
        .clone()
}

fn is_valid_project_id(project_id: &str) -> bool {
    !project_id.is_empty()
        && !project_id.contains('/')
        && !project_id.contains('\\')
        && !project_id.contains("..")
}

fn project_file(project_id: &str) -> Option<PathBuf> {
    if !is_valid_project_id(project_id) {
        return None;
    }
    Some(resolve_projects_dir().join(format!("{}.json", project_id)))
}

fn save_to_path(file: &Path, rec: &ProjectRecord) -> Result<(), String> {
    let dir = file
        .parent()
        .ok_or_else(|| "Invalid project file path".to_string())?;
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create project directory {:?}: {}", dir, e))?;
    let json = serde_json::to_string_pretty(rec)
        .map_err(|e| format!("Failed to serialize project {}: {}", rec.project_id, e))?;
    let tmp_name = format!(".{}.{}.tmp", rec.project_id, Uuid::new_v4());
    let tmp_file = dir.join(tmp_name);
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp_file)?;
        f.write_all(json.as_bytes())?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_file);
        return Err(format!("Failed to write temp project file {:?}: {}", tmp_file, e));
    }
    if let Err(e) = std::fs::rename(&tmp_file, file) {
        let _ = std::fs::remove_file(&tmp_file);
        return Err(format!("Failed to rename temp project file to {:?}: {}", file, e));
    }
    Ok(())
}

fn load_from_path(file: &Path) -> Result<Option<ProjectRecord>, String> {
    if !file.exists() {
        return Ok(None);
    }
    let content = std::fs::read_to_string(file)
        .map_err(|e| format!("Failed to read project file {:?}: {}", file, e))?;
    let rec = serde_json::from_str::<ProjectRecord>(&content)
        .map_err(|e| format!("Failed to parse project file {:?}: {}", file, e))?;
    Ok(Some(rec))
}

fn list_recent_in_dir(dir: &Path, limit: usize) -> Vec<serde_json::Value> {
    let mut items: Vec<serde_json::Value> = Vec::new();
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) => {
            log::warn!("Failed to read screenplay projects dir {:?}: {}", dir, e);
            return items;
        }
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let content = match std::fs::read_to_string(&path) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("Skipping unreadable project file {:?}: {}", path, e);
                continue;
            }
        };
        let rec = match serde_json::from_str::<serde_json::Value>(&content) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("Skipping corrupt project JSON {:?}: {}", path, e);
                continue;
            }
        };
        let project_id = rec["projectId"]
            .as_str()
            .or_else(|| rec["project_id"].as_str())
            .map(String::from)
            .unwrap_or_default();
        let updated_at = rec["updatedAt"]
            .as_str()
            .or_else(|| rec["updated_at"].as_str())
            .map(String::from)
            .unwrap_or_default();
        let name = rec["init"]["name"].as_str();
        let concept = rec["init"]["concept"].as_str();
        items.push(serde_json::json!({
            "projectId": project_id,
            "updatedAt": updated_at,
            "name": name,
            "concept": concept.map(|s| s.chars().take(40).collect::<String>()),
        }));
    }
    items.sort_by(|a, b| {
        b["updatedAt"]
            .as_str()
            .unwrap_or("")
            .cmp(a["updatedAt"].as_str().unwrap_or(""))
    });
    items.truncate(limit);
    items
}

fn new_project_id() -> String {
    use rand::Rng;
    format!("sp_{:012x}", rand::thread_rng().gen::<u64>())
}

fn new_version_id() -> String {
    use rand::Rng;
    format!("v_{:08x}", rand::thread_rng().gen::<u32>())
}

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInit {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub concept: Option<String>,
    #[serde(default)]
    pub duration: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(alias = "imported_script", default)]
    pub imported_script: Option<String>,
    #[serde(alias = "imported_file_name", default)]
    pub imported_file_name: Option<String>,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(alias = "ultrashort_mode", default)]
    pub ultrashort_mode: Option<String>,
    #[serde(default)]
    pub genres: Option<Vec<String>>,
    #[serde(default)]
    pub chinese: Option<bool>,
    #[serde(default)]
    pub master: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VersionEntry {
    pub id: String,
    #[serde(alias = "step_number", default)]
    pub step_number: u8,
    #[serde(alias = "version_number", default)]
    pub version_number: u32,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub structured: Option<serde_json::Value>,
    #[serde(alias = "user_feedback", default)]
    pub user_feedback: Option<String>,
    #[serde(alias = "created_at")]
    pub created_at: String,
    #[serde(alias = "is_active", default)]
    pub is_active: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct StepBucket {
    #[serde(default)]
    pub versions: Vec<VersionEntry>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SelfcheckData {
    pub items: Vec<serde_json::Value>,
    #[serde(alias = "created_at")]
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    #[serde(alias = "project_id")]
    pub project_id: String,
    pub init: ProjectInit,
    #[serde(alias = "created_at")]
    pub created_at: String,
    #[serde(alias = "updated_at")]
    pub updated_at: String,
    #[serde(alias = "current_step", default)]
    pub current_step: u8,
    #[serde(alias = "done_steps", default)]
    pub done_steps: Vec<u8>,
    #[serde(default)]
    pub steps: HashMap<String, StepBucket>,
    #[serde(default)]
    pub selections: HashMap<String, String>,
    #[serde(default)]
    pub selfchecks: HashMap<String, SelfcheckData>,
    #[serde(alias = "linked_script_task_id", default)]
    pub linked_script_task_id: Option<String>,
    #[serde(default)]
    pub checkpoints: HashMap<String, String>,
    #[serde(alias = "structural_choices", default)]
    pub structural_choices: Option<serde_json::Value>,
}

impl ProjectRecord {
    fn create_with_id(project_id: Option<&str>, init: ProjectInit) -> Self {
        let t = now();
        let mut effective_init = init;
        effective_init.name = effective_init
            .name
            .filter(|n| !n.trim().is_empty())
            .or_else(|| {
                effective_init
                    .concept
                    .as_ref()
                    .map(|c| c.chars().take(30).collect::<String>())
            })
            .or_else(|| Some("未命名剧本".into()));

        let current_step = if effective_init.path.as_deref() == Some("import") {
            8
        } else {
            1
        };

        Self {
            project_id: project_id
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or_else(new_project_id),
            init: effective_init,
            created_at: t.clone(),
            updated_at: t,
            current_step,
            done_steps: vec![0],
            steps: HashMap::new(),
            selections: HashMap::new(),
            selfchecks: HashMap::new(),
            linked_script_task_id: None,
            checkpoints: HashMap::new(),
            structural_choices: None,
        }
    }

    pub fn create(init: ProjectInit) -> Self {
        Self::create_with_id(None, init)
    }

    pub fn empty_for(project_id: &str) -> Self {
        let t = now();
        Self {
            project_id: project_id.to_string(),
            init: ProjectInit {
                name: None,
                concept: None,
                duration: None,
                path: None,
                imported_script: None,
                imported_file_name: None,
                format: None,
                ultrashort_mode: None,
                genres: None,
                chinese: None,
                master: None,
            },
            created_at: t.clone(),
            updated_at: t,
            current_step: 1,
            done_steps: vec![],
            steps: HashMap::new(),
            selections: HashMap::new(),
            selfchecks: HashMap::new(),
            linked_script_task_id: None,
            checkpoints: HashMap::new(),
            structural_choices: None,
        }
    }

    pub fn save_checked(&self) -> Result<(), String> {
        let file = project_file(&self.project_id)
            .ok_or_else(|| format!("Invalid project id: {}", self.project_id))?;
        save_to_path(&file, self)
    }

    pub fn save(&self) {
        if let Err(e) = self.save_checked() {
            log::error!("Failed to save screenplay project {}: {}", self.project_id, e);
        }
    }

    pub fn load(project_id: &str) -> Option<Self> {
        let file = project_file(project_id)?;
        match load_from_path(&file) {
            Ok(rec) => rec,
            Err(e) => {
                log::warn!("{}", e);
                None
            }
        }
    }

    pub fn list_recent(limit: usize) -> Vec<serde_json::Value> {
        list_recent_in_dir(&resolve_projects_dir(), limit)
    }
}

// ── Public API ──

pub fn init_projects_dir(app_data_dir: &Path) {
    let dir = app_data_dir.join("screenplay-projects");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        log::error!("Failed to initialize screenplay projects dir {:?}: {}", dir, e);
    }
    PROJECTS_DIR.set(dir).ok();
}

pub fn create_project(init: ProjectInit) -> ProjectRecord {
    let rec = ProjectRecord::create(init);
    rec.save();
    rec
}

pub fn build_project_record_with_id(project_id: &str, init: ProjectInit) -> ProjectRecord {
    ProjectRecord::create_with_id(Some(project_id), init)
}

pub fn save_project_record_checked(rec: &ProjectRecord) -> Result<(), String> {
    rec.save_checked()
}

pub fn extract_output_text(structured: &serde_json::Value) -> Option<String> {
    ["content", "text", "body"].iter().find_map(|key| {
        structured
            .get(*key)
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(String::from)
    })
}

pub fn load_project(project_id: &str) -> Option<ProjectRecord> {
    ProjectRecord::load(project_id)
}

pub fn save_project(rec: &ProjectRecord) {
    rec.save();
}

pub fn list_recent_projects(limit: usize) -> Vec<serde_json::Value> {
    ProjectRecord::list_recent(limit)
}

pub fn delete_project_file(project_id: &str) -> bool {
    let Some(file) = project_file(project_id) else {
        return false;
    };
    file.exists() && std::fs::remove_file(&file).is_ok()
}

pub fn rename_project(project_id: &str, new_name: &str) -> bool {
    let mut rec = match load_project(project_id) {
        Some(r) => r,
        None => return false,
    };
    rec.init.name = Some(new_name.trim().to_string());
    rec.updated_at = now();
    rec.save_checked().is_ok()
}

pub fn append_version_into(
    rec: &mut ProjectRecord,
    step_number: u8,
    label: Option<String>,
    output: Option<String>,
    structured: Option<serde_json::Value>,
    user_feedback: Option<String>,
) -> VersionEntry {
    let bucket = rec
        .steps
        .entry(step_number.to_string())
        .or_insert(StepBucket { versions: vec![] });

    for v in &mut bucket.versions {
        v.is_active = false;
    }

    let version = VersionEntry {
        id: new_version_id(),
        step_number,
        version_number: (bucket.versions.len() + 1) as u32,
        label,
        output,
        structured,
        user_feedback,
        created_at: now(),
        is_active: true,
    };
    bucket.versions.push(version.clone());
    rec.updated_at = now();
    version
}

pub fn append_version(
    project_id: &str,
    step_number: u8,
    label: Option<String>,
    output: Option<String>,
    structured: Option<serde_json::Value>,
    user_feedback: Option<String>,
) -> Result<VersionEntry, String> {
    let mut rec = load_project(project_id).ok_or_else(|| format!("Project not found: {}", project_id))?;
    let version = append_version_into(&mut rec, step_number, label, output, structured, user_feedback);
    rec.save_checked()?;
    Ok(version)
}

pub fn approve_step(project_id: &str, step_number: u8, next_step: Option<u8>) -> Result<ProjectRecord, String> {
    let mut rec = load_project(project_id).ok_or_else(|| format!("Project not found: {}", project_id))?;
    if !rec.done_steps.contains(&step_number) {
        rec.done_steps.push(step_number);
    }
    rec.current_step = next_step
        .map(|n| n.clamp(0, 9))
        .unwrap_or_else(|| (step_number + 1).min(9));
    rec.updated_at = now();
    rec.save_checked()?;
    Ok(rec)
}

pub fn rollback_to(project_id: &str, target_step: u8) -> Result<ProjectRecord, String> {
    let mut rec = load_project(project_id).ok_or_else(|| format!("Project not found: {}", project_id))?;
    rec.current_step = target_step;
    rec.done_steps.retain(|n| *n < target_step);
    rec.updated_at = now();
    rec.save_checked()?;
    Ok(rec)
}

pub fn set_active_version(project_id: &str, step_number: u8, version_id: &str) -> Result<(), String> {
    let mut rec = load_project(project_id).ok_or_else(|| format!("Project not found: {}", project_id))?;
    if let Some(bucket) = rec.steps.get_mut(&step_number.to_string()) {
        for v in &mut bucket.versions {
            v.is_active = v.id == version_id;
        }
    }
    rec.updated_at = now();
    rec.save_checked()
}

pub fn get_active_version(project_id: &str, step_number: u8) -> Option<VersionEntry> {
    let rec = load_project(project_id)?;
    let bucket = rec.steps.get(&step_number.to_string())?;
    bucket
        .versions
        .iter()
        .find(|v| v.is_active)
        .cloned()
        .or_else(|| bucket.versions.last().cloned())
}

pub fn list_versions(project_id: &str, step_number: u8) -> Vec<VersionEntry> {
    load_project(project_id)
        .and_then(|rec| rec.steps.get(&step_number.to_string()).cloned())
        .map(|b| b.versions)
        .unwrap_or_default()
}

pub fn set_step_selection(project_id: &str, step_number: u8, selection_id: Option<String>) -> Result<(), String> {
    let mut rec = load_project(project_id).ok_or_else(|| format!("Project not found: {}", project_id))?;
    if let Some(sid) = selection_id {
        rec.selections.insert(step_number.to_string(), sid);
    } else {
        rec.selections.remove(&step_number.to_string());
    }
    rec.updated_at = now();
    rec.save_checked()
}

pub fn save_selfcheck(project_id: &str, step_number: u8, items: Vec<serde_json::Value>) -> Result<(), String> {
    let mut rec = load_project(project_id).ok_or_else(|| format!("Project not found: {}", project_id))?;
    rec.selfchecks.insert(
        step_number.to_string(),
        SelfcheckData {
            items,
            created_at: now(),
        },
    );
    rec.updated_at = now();
    rec.save_checked()
}

pub fn get_selfcheck(project_id: &str, step_number: u8) -> Option<SelfcheckData> {
    load_project(project_id)
        .and_then(|rec| rec.selfchecks.get(&step_number.to_string()).cloned())
}

pub fn save_checkpoint(project_id: &str, trigger: &str, content: &str) -> bool {
    let mut rec = match load_project(project_id) {
        Some(r) => r,
        None => return false,
    };
    rec.checkpoints
        .insert(trigger.to_string(), content.to_string());
    rec.updated_at = now();
    rec.save_checked().is_ok()
}

pub fn get_checkpoint(project_id: &str, trigger: &str) -> Option<String> {
    load_project(project_id)
        .and_then(|rec| rec.checkpoints.get(trigger).cloned())
}

pub fn set_linked_script_task_id(project_id: &str, task_id: &str) -> Result<(), String> {
    let mut rec = load_project(project_id).ok_or_else(|| format!("Project not found: {}", project_id))?;
    rec.linked_script_task_id = Some(task_id.to_string());
    rec.updated_at = now();
    rec.save_checked()
}

pub fn build_project_snapshot(project_id: &str) -> serde_json::Value {
    let rec = match load_project(project_id) {
        Some(r) => r,
        None => return serde_json::json!({"steps":{}, "selections":{}, "checkpoints":{}}),
    };

    let mut steps = serde_json::json!({});
    for n in 1..=8 {
        if let Some(version) = get_active_version(project_id, n) {
            if version.structured.is_some() {
                steps[&n.to_string()] = serde_json::json!({"structured": version.structured});
            }
        }
    }

    let ckpt = rec
        .checkpoints
        .get("after-step-6")
        .cloned()
        .unwrap_or_default();
    let mut checkpoints = serde_json::json!({});
    if !ckpt.is_empty() {
        checkpoints["after-step-6"] = serde_json::Value::String(ckpt);
    }

    serde_json::json!({
        "steps": steps,
        "selections": rec.selections,
        "checkpoints": checkpoints,
    })
}

pub fn update_active_step_structured(
    project_id: &str,
    step_number: u8,
    structured: serde_json::Value,
) -> bool {
    let mut rec = match load_project(project_id) {
        Some(r) => r,
        None => return false,
    };
    let output = extract_output_text(&structured);
    let bucket = rec
        .steps
        .entry(step_number.to_string())
        .or_insert(StepBucket { versions: vec![] });

    if bucket.versions.is_empty() {
        bucket.versions.push(VersionEntry {
            id: new_version_id(),
            step_number,
            version_number: 1,
            label: Some("初稿".into()),
            output,
            structured: Some(structured),
            user_feedback: None,
            created_at: now(),
            is_active: true,
        });
    } else {
        let active = if let Some(idx) = bucket.versions.iter().position(|v| v.is_active) {
            bucket.versions.get_mut(idx)
        } else {
            bucket.versions.last_mut()
        };
        let Some(active) = active else {
            return false;
        };
        active.structured = Some(structured);
        if output.is_some() {
            active.output = output;
        }
    }
    rec.updated_at = now();
    rec.save_checked().is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("cineforge_sp_test_{}", Uuid::new_v4()));
            std::fs::create_dir_all(&dir).expect("create temp test dir");
            Self(dir)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn sample_init() -> ProjectInit {
        ProjectInit {
            name: Some("测试剧本".into()),
            concept: Some("雨夜复仇故事".into()),
            duration: Some("3分钟".into()),
            path: None,
            imported_script: None,
            imported_file_name: None,
            format: None,
            ultrashort_mode: None,
            genres: None,
            chinese: Some(true),
            master: None,
        }
    }

    #[test]
    fn atomic_save_load_and_corrupt_json_handling() {
        let tmp = TempDirGuard::new();
        let rec = ProjectRecord::create(sample_init());
        let file = tmp.path().join(format!("{}.json", rec.project_id));

        save_to_path(&file, &rec).expect("atomic save");
        let loaded = load_from_path(&file)
            .expect("read ok")
            .expect("record exists");
        assert_eq!(loaded.project_id, rec.project_id);
        assert_eq!(loaded.init.name.as_deref(), Some("测试剧本"));

        // Corrupt JSON is reported as Err and skipped cleanly by list_recent_in_dir
        let corrupt = tmp.path().join("corrupt.json");
        std::fs::write(&corrupt, "{not valid json").expect("write corrupt");
        assert!(load_from_path(&corrupt).is_err());

        let recent = list_recent_in_dir(tmp.path(), 10);
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0]["projectId"], rec.project_id);

        // No leftover temp files
        let has_tmp = std::fs::read_dir(tmp.path())
            .expect("read dir")
            .flatten()
            .any(|e| e.path().extension().and_then(|x| x.to_str()) == Some("tmp"));
        assert!(!has_tmp);
    }

    #[test]
    fn missing_project_returns_err_or_none_without_panicking() {
        let missing = format!("missing_{}", Uuid::new_v4());
        assert!(load_project(&missing).is_none());
        assert!(append_version(&missing, 1, None, None, None, None).is_err());
        assert!(approve_step(&missing, 1, None).is_err());
        assert!(rollback_to(&missing, 1).is_err());
        assert!(set_active_version(&missing, 1, "v1").is_err());
        assert!(set_step_selection(&missing, 1, None).is_err());
        assert!(save_selfcheck(&missing, 1, vec![]).is_err());
        assert!(set_linked_script_task_id(&missing, "t1").is_err());
        assert!(get_active_version(&missing, 1).is_none());
        assert!(!delete_project_file(&missing));
        assert!(!is_valid_project_id("../escape"));
        assert!(project_file("../escape").is_none());
    }
}
