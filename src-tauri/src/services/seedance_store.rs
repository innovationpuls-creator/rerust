use rusqlite::{params, Connection, Row};
use uuid::Uuid;

use crate::utils::v5_parser::{NoteArea, V5Analysis};

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn uuid() -> String {
    Uuid::new_v4().to_string()
}

/// Parameters for upserting a single Seedance unit record.
pub struct UpsertUnitInput<'a> {
    pub task_id: &'a str,
    pub unit_index: i32,
    pub duration_sec: Option<i32>,
    pub scene_type: &'a str,
    pub sub_shot_count: Option<i32>,
    pub copy_area: &'a str,
    pub note_area: &'a NoteArea,
    pub status: &'a str,
    pub retry_count: i32,
    pub error_message: Option<&'a str>,
}

fn row_to_unit_json(row: &Row<'_>) -> rusqlite::Result<serde_json::Value> {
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
}

/// Save (upsert) V5 analysis to seedance_analysis table.
pub fn save_analysis(conn: &Connection, task_id: &str, analysis: &V5Analysis) {
    let t = now();
    let p_idx = serde_json::to_string(&analysis.paragraph_facts).unwrap_or_default();
    let st = &analysis.structure_type;
    let em = serde_json::to_string(&analysis.emotion_map).unwrap_or_default();
    let up = serde_json::to_string(&analysis.units).unwrap_or_default();
    let ts = analysis.total_sec as i64;
    let tu = analysis.total_units as i64;
    if let Err(e) = conn.execute(
        "INSERT INTO seedance_analysis (task_id, paragraph_index_json, structure_type, emotion_map_json, units_plan_json, total_sec, total_units, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(task_id) DO UPDATE SET
           paragraph_index_json = excluded.paragraph_index_json,
           structure_type = excluded.structure_type,
           emotion_map_json = excluded.emotion_map_json,
           units_plan_json = excluded.units_plan_json,
           total_sec = excluded.total_sec,
           total_units = excluded.total_units,
           updated_at = excluded.updated_at",
        params![task_id, &p_idx, st, &em, &up, ts, tu, t, t],
    ) {
        log::error!("Failed to save seedance analysis for {}: {}", task_id, e);
    }
}

/// Load V5 analysis from seedance_analysis table.
pub fn load_analysis(conn: &Connection, task_id: &str) -> Option<V5Analysis> {
    let row: Result<(String, String, String, String, i64, i64), _> = conn.query_row(
        "SELECT paragraph_index_json, structure_type, emotion_map_json, units_plan_json, total_sec, total_units FROM seedance_analysis WHERE task_id = ?1",
        params![task_id],
        |row| Ok((
            row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?,
        )),
    );
    let (p_idx, st, em, up, ts, tu) = row.ok()?;
    let paragraph_facts: Vec<crate::utils::v5_parser::ParagraphFact> =
        serde_json::from_str(&p_idx).unwrap_or_default();
    let emotion_map: crate::utils::v5_parser::EmotionMap =
        serde_json::from_str(&em).unwrap_or_default();
    let units: Vec<crate::utils::v5_parser::V5UnitPlan> =
        serde_json::from_str(&up).unwrap_or_default();
    Some(V5Analysis {
        paragraph_facts,
        structure_type: st,
        emotion_map,
        units,
        total_sec: ts.max(0) as usize,
        total_units: tu.max(0) as usize,
        warnings: vec![],
    })
}

/// Delete all analysis data for a task.
pub fn delete_analysis(conn: &Connection, task_id: &str) {
    if let Err(e) = conn.execute("DELETE FROM seedance_analysis WHERE task_id = ?1", params![task_id]) {
        log::error!("Failed to delete seedance analysis for {}: {}", task_id, e);
    }
}

/// Upsert a single unit record in `seedance_units`, propagating SQLite/serialization errors.
pub fn upsert_unit_record(conn: &Connection, input: &UpsertUnitInput<'_>) -> Result<(), String> {
    let t = now();
    let note_json = serde_json::to_string(input.note_area)
        .map_err(|e| format!("Failed to serialize note area: {}", e))?;
    conn.execute(
        "INSERT INTO seedance_units (id, task_id, unit_index, duration_sec, scene_type, sub_shot_count, copy_area, note_area_json, status, retry_count, error_message, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(task_id, unit_index) DO UPDATE SET
           duration_sec = excluded.duration_sec,
           scene_type = excluded.scene_type,
           sub_shot_count = excluded.sub_shot_count,
           copy_area = excluded.copy_area,
           note_area_json = excluded.note_area_json,
           status = excluded.status,
           retry_count = excluded.retry_count,
           error_message = excluded.error_message,
           updated_at = excluded.updated_at",
        params![
            uuid(),
            input.task_id,
            input.unit_index,
            input.duration_sec,
            input.scene_type,
            input.sub_shot_count,
            input.copy_area,
            &note_json,
            input.status,
            input.retry_count,
            input.error_message,
            t,
            t
        ],
    )
    .map_err(|e| format!("Failed to upsert seedance unit: {}", e))?;
    Ok(())
}

/// Upsert a single unit record in seedance_units table.
#[allow(clippy::too_many_arguments)]
pub fn upsert_unit(conn: &Connection, task_id: &str, unit_index: i32, duration_sec: Option<i32>, scene_type: &str, sub_shot_count: Option<i32>, copy_area: &str, note_area: &NoteArea, status: &str, retry_count: i32, error_message: Option<&str>) {
    if let Err(e) = upsert_unit_record(
        conn,
        &UpsertUnitInput {
            task_id,
            unit_index,
            duration_sec,
            scene_type,
            sub_shot_count,
            copy_area,
            note_area,
            status,
            retry_count,
            error_message,
        },
    ) {
        log::error!("{}", e);
    }
}

/// List all units for a task, ordered by unit_index, propagating SQLite errors.
pub fn try_list_units(conn: &Connection, task_id: &str) -> Result<Vec<serde_json::Value>, String> {
    let mut stmt = conn
        .prepare("SELECT * FROM seedance_units WHERE task_id = ?1 ORDER BY unit_index")
        .map_err(|e| format!("Failed to prepare seedance_units query: {}", e))?;
    let rows = stmt
        .query_map(params![task_id], row_to_unit_json)
        .map_err(|e| format!("Failed to query seedance_units: {}", e))?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

/// List all units for a task, ordered by unit_index.
pub fn list_units(conn: &Connection, task_id: &str) -> Vec<serde_json::Value> {
    match try_list_units(conn, task_id) {
        Ok(units) => units,
        Err(e) => {
            log::error!("{}", e);
            Vec::new()
        }
    }
}

/// Get a single unit record.
pub fn get_unit(conn: &Connection, task_id: &str, unit_index: i32) -> Option<serde_json::Value> {
    conn.query_row(
        "SELECT * FROM seedance_units WHERE task_id = ?1 AND unit_index = ?2",
        params![task_id, unit_index],
        row_to_unit_json,
    )
    .ok()
}

/// Delete all units for a task.
pub fn delete_units(conn: &Connection, task_id: &str) {
    if let Err(e) = conn.execute("DELETE FROM seedance_units WHERE task_id = ?1", params![task_id]) {
        log::error!("Failed to delete seedance units for {}: {}", task_id, e);
    }
}

/// Delete a single unit.
pub fn delete_unit(conn: &Connection, task_id: &str, unit_index: i32) {
    if let Err(e) = conn.execute(
        "DELETE FROM seedance_units WHERE task_id = ?1 AND unit_index = ?2",
        params![task_id, unit_index],
    ) {
        log::error!("Failed to delete seedance unit {} for {}: {}", unit_index, task_id, e);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::utils::v5_parser::{EmotionMap, V5UnitPlan};

    fn setup_db() -> Connection {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        conn.execute_batch(
            "CREATE TABLE seedance_analysis (
                task_id TEXT PRIMARY KEY,
                paragraph_index_json TEXT,
                structure_type TEXT,
                emotion_map_json TEXT,
                units_plan_json TEXT,
                total_sec INTEGER,
                total_units INTEGER,
                created_at TEXT,
                updated_at TEXT
            );
            CREATE TABLE seedance_units (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                unit_index INTEGER NOT NULL,
                duration_sec INTEGER,
                scene_type TEXT,
                sub_shot_count INTEGER,
                copy_area TEXT,
                note_area_json TEXT,
                status TEXT,
                retry_count INTEGER,
                error_message TEXT,
                created_at TEXT,
                updated_at TEXT,
                UNIQUE(task_id, unit_index)
            );",
        )
        .expect("create schema");
        conn
    }

    #[test]
    fn list_units_does_not_panic_when_table_missing() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        assert!(try_list_units(&conn, "t1").is_err());
        assert!(list_units(&conn, "t1").is_empty());
    }

    #[test]
    fn roundtrip_analysis_and_units() {
        let conn = setup_db();
        let analysis = V5Analysis {
            paragraph_facts: vec![],
            structure_type: "linear".into(),
            emotion_map: EmotionMap::default(),
            units: vec![V5UnitPlan {
                index: 1,
                section_refs: vec!["§1".into()],
                duration_sec: 14,
                scene_type: "文戏".into(),
                sub_shot_count: 3,
                summary: "开场".into(),
                planned_entry_state: "进门".into(),
                planned_exit_state: "停顿".into(),
                scene_id: Some(1),
            }],
            total_sec: 14,
            total_units: 1,
            warnings: vec![],
        };
        save_analysis(&conn, "t1", &analysis);
        let loaded = load_analysis(&conn, "t1").expect("loaded analysis");
        assert_eq!(loaded.total_units, 1);

        let note = NoteArea::default();
        upsert_unit_record(
            &conn,
            &UpsertUnitInput {
                task_id: "t1",
                unit_index: 1,
                duration_sec: Some(14),
                scene_type: "文戏",
                sub_shot_count: Some(3),
                copy_area: "内容",
                note_area: &note,
                status: "done",
                retry_count: 0,
                error_message: None,
            },
        )
        .expect("upsert unit");
        assert_eq!(list_units(&conn, "t1").len(), 1);
        assert_eq!(get_unit(&conn, "t1", 1).unwrap()["status"], "done");
        delete_unit(&conn, "t1", 1);
        assert!(list_units(&conn, "t1").is_empty());
        delete_analysis(&conn, "t1");
        assert!(load_analysis(&conn, "t1").is_none());
    }
}
