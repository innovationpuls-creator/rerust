use rusqlite::{params, Connection, Row, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::utils::v5_parser::{NoteArea, V5Analysis};

fn now() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

fn uuid() -> String {
    Uuid::new_v4().to_string()
}

/// Parameters for upserting a single Seedance unit record.
pub struct UpsertUnitInput<'a, N = NoteArea> {
    pub task_id: &'a str,
    pub unit_index: i32,
    pub duration_sec: Option<i32>,
    pub scene_type: &'a str,
    pub sub_shot_count: Option<i32>,
    pub copy_area: &'a str,
    pub note_area: &'a N,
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
pub fn upsert_unit_record<N: Serialize>(
    conn: &Connection,
    input: &UpsertUnitInput<'_, N>,
) -> Result<(), String> {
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
    rows.collect::<rusqlite::Result<_>>()
        .map_err(|e| format!("Failed to read seedance_units: {}", e))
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

/// Delete all units for a task, propagating SQLite errors.
pub fn try_delete_units(conn: &Connection, task_id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM seedance_units WHERE task_id = ?1", params![task_id])
        .map(|_| ())
        .map_err(|e| format!("Failed to delete seedance units for {}: {}", task_id, e))
}

/// Delete all units for a task.
pub fn delete_units(conn: &Connection, task_id: &str) {
    if let Err(e) = try_delete_units(conn, task_id) {
        log::error!("{}", e);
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SaveMode {
    /// The units are the task's whole storyboard: rows that are not among them are removed.
    Replace,
    /// Only the given units change.
    Upsert,
    /// The units come from the old WebView storage and are written only if they win over the database.
    Migrate,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoryboardUnit {
    pub unit_index: i32,
    pub duration_sec: Option<i32>,
    pub scene_type: Option<String>,
    pub sub_shot_count: Option<i32>,
    pub copy_area: Option<String>,
    pub note_area_json: String,
    pub status: String,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveUnitsInput {
    pub task_id: String,
    pub mode: SaveMode,
    pub units: Vec<StoryboardUnit>,
    /// When the WebView copy was last saved. Only used by `SaveMode::Migrate`.
    pub local_updated_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SaveOutcome {
    Saved,
    KeptExisting,
    TaskMissing,
}

/// Local units win when the task has no rows yet, or when they are provably newer than every row.
fn local_units_win(
    conn: &Connection,
    task_id: &str,
    local_updated_at: Option<&str>,
) -> Result<bool, String> {
    let read_error = |e: rusqlite::Error| format!("Failed to read seedance_units: {}", e);
    let mut stmt = conn
        .prepare("SELECT updated_at FROM seedance_units WHERE task_id = ?1")
        .map_err(read_error)?;
    let rows = stmt
        .query_map(params![task_id], |row| row.get::<_, String>(0))
        .map_err(read_error)?;
    let stored = rows.collect::<rusqlite::Result<Vec<_>>>().map_err(read_error)?;
    if stored.is_empty() {
        return Ok(true);
    }
    // Imported archives keep their own timestamp format, so compare instants instead of text
    let parse = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok();
    let Some(local) = local_updated_at.and_then(parse) else {
        return Ok(false);
    };
    Ok(stored.iter().all(|s| parse(s).is_some_and(|t| local > t)))
}

/// Save storyboard units for a task in one transaction: either all of them are stored or nothing changes.
pub fn save_units(conn: &Connection, input: &SaveUnitsInput) -> Result<SaveOutcome, String> {
    let task_id = input.task_id.as_str();
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("Failed to start transaction: {}", e))?;

    let task_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM script_tasks WHERE id = ?1)",
            params![task_id],
            |row| row.get(0),
        )
        .map_err(|e| format!("Failed to look up script task: {}", e))?;

    if input.mode == SaveMode::Migrate {
        if !task_exists {
            return Ok(SaveOutcome::TaskMissing);
        }
        if input.units.is_empty()
            || !local_units_win(&tx, task_id, input.local_updated_at.as_deref())?
        {
            return Ok(SaveOutcome::KeptExisting);
        }
    } else if !task_exists {
        return Err("分镜所属的剧本任务不存在".to_string());
    }

    if input.mode != SaveMode::Upsert {
        try_delete_units(&tx, task_id)?;
    }
    for unit in &input.units {
        let note_area: serde_json::Value = serde_json::from_str(&unit.note_area_json)
            .map_err(|e| format!("Invalid note area for unit {}: {}", unit.unit_index, e))?;
        upsert_unit_record(
            &tx,
            &UpsertUnitInput {
                task_id,
                unit_index: unit.unit_index,
                duration_sec: unit.duration_sec,
                scene_type: unit.scene_type.as_deref().unwrap_or_default(),
                sub_shot_count: unit.sub_shot_count,
                copy_area: unit.copy_area.as_deref().unwrap_or_default(),
                note_area: &note_area,
                status: &unit.status,
                retry_count: 0,
                error_message: unit.error_message.as_deref(),
            },
        )?;
    }
    tx.commit()
        .map_err(|e| format!("Failed to commit seedance units: {}", e))?;
    Ok(SaveOutcome::Saved)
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

    fn setup_task_db() -> Connection {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        crate::db::configure_connection(&conn).expect("configure");
        crate::db::schema::create_tables(&conn).expect("schema");
        conn.execute_batch(
            "INSERT INTO projects (id, name, module_type, created_at, updated_at) VALUES ('p1', 'P', 'script', 't', 't');
             INSERT INTO script_tasks (id, project_id, mode, created_at, updated_at) VALUES ('t1', 'p1', 'plot', 't', 't');",
        )
        .expect("seed task");
        conn
    }

    /// Goes through JSON so the tests also cover the shape the frontend sends.
    fn input(mode: &str, prompts: &[(i32, &str)], local_updated_at: Option<&str>) -> SaveUnitsInput {
        let units: Vec<_> = prompts
            .iter()
            .map(|(index, prompt)| {
                serde_json::json!({
                    "taskId": "t1",
                    "unitIndex": index,
                    "durationSec": 12,
                    "sceneType": "叙事",
                    "subShotCount": 3,
                    "copyArea": prompt,
                    "noteAreaJson": r#"{"title":"开场","summary":"雨夜","note":"","sceneIndex":1}"#,
                    "status": "completed",
                    "errorMessage": null,
                })
            })
            .collect();
        serde_json::from_value(serde_json::json!({
            "taskId": "t1",
            "mode": mode,
            "units": units,
            "localUpdatedAt": local_updated_at,
        }))
        .expect("valid payload")
    }

    fn stored(conn: &Connection) -> Vec<(i64, String)> {
        try_list_units(conn, "t1")
            .expect("list units")
            .iter()
            .map(|u| {
                (
                    u["unitIndex"].as_i64().unwrap(),
                    u["copyArea"].as_str().unwrap().to_string(),
                )
            })
            .collect()
    }

    fn rows(prompts: &[(i64, &str)]) -> Vec<(i64, String)> {
        prompts.iter().map(|(i, p)| (*i, p.to_string())).collect()
    }

    fn set_updated_at(conn: &Connection, updated_at: &str) {
        conn.execute("UPDATE seedance_units SET updated_at = ?1", params![updated_at])
            .unwrap();
    }

    #[test]
    fn replace_removes_orphans_and_upsert_touches_one_unit() {
        let conn = setup_task_db();
        let all = input("replace", &[(0, "a"), (1, "b"), (2, "c")], None);
        assert_eq!(save_units(&conn, &all), Ok(SaveOutcome::Saved));
        save_units(&conn, &input("upsert", &[(1, "edited")], None)).unwrap();
        assert_eq!(stored(&conn), rows(&[(0, "a"), (1, "edited"), (2, "c")]));

        let unit = get_unit(&conn, "t1", 1).unwrap();
        assert_eq!(unit["durationSec"], 12);
        let note: serde_json::Value =
            serde_json::from_str(unit["noteAreaJson"].as_str().unwrap()).unwrap();
        assert_eq!(
            note,
            serde_json::json!({ "title": "开场", "summary": "雨夜", "note": "", "sceneIndex": 1 })
        );

        save_units(&conn, &input("replace", &[(0, "x")], None)).unwrap();
        assert_eq!(stored(&conn), rows(&[(0, "x")]));
    }

    #[test]
    fn failed_save_leaves_the_database_unchanged() {
        let conn = setup_task_db();
        save_units(&conn, &input("replace", &[(0, "a"), (1, "b")], None)).unwrap();
        set_updated_at(&conn, "2026-01-01T00:00:00.000Z");
        conn.execute_batch(
            "CREATE TRIGGER fail_mid_write BEFORE INSERT ON seedance_units WHEN NEW.copy_area = 'boom'
             BEGIN SELECT RAISE(ABORT, 'disk error'); END;",
        )
        .unwrap();

        let units = [(0, "new"), (1, "boom"), (2, "new")];
        for mode in ["replace", "upsert", "migrate"] {
            let result = save_units(&conn, &input(mode, &units, Some("2026-02-01T00:00:00.000Z")));
            assert!(result.is_err(), "{mode}");
            assert_eq!(stored(&conn), rows(&[(0, "a"), (1, "b")]), "{mode}");

            // A unit that is rejected before it reaches SQLite rolls back the ones before it too
            let ok_units = [(0, "new"), (1, "new"), (2, "new")];
            let mut bad_note = input(mode, &ok_units, Some("2026-02-01T00:00:00.000Z"));
            bad_note.units[1].note_area_json = "{broken".into();
            assert!(save_units(&conn, &bad_note).is_err(), "{mode}");
            assert_eq!(stored(&conn), rows(&[(0, "a"), (1, "b")]), "{mode}");
        }
    }

    #[test]
    fn migration_decision() {
        let db_time = "2026-01-02T00:00:00.000Z";
        let newer = Some("2026-01-03T00:00:00.000Z");
        let older = Some("2026-01-01T00:00:00.000Z");
        let local = [(0, "local"), (1, "local")];

        // Empty database: local units are written, with or without a timestamp
        for local_time in [None, older] {
            let conn = setup_task_db();
            let migrate = input("migrate", &local, local_time);
            assert_eq!(save_units(&conn, &migrate), Ok(SaveOutcome::Saved));
            // Running it again changes nothing
            assert_eq!(save_units(&conn, &migrate), Ok(SaveOutcome::KeptExisting));
            assert_eq!(stored(&conn), rows(&[(0, "local"), (1, "local")]));
        }

        for (local_time, wins) in [
            (newer, true),
            (older, false),
            (Some(db_time), false),
            (Some("not a date"), false),
            (None, false),
        ] {
            let conn = setup_task_db();
            save_units(&conn, &input("replace", &[(0, "db"), (1, "db"), (2, "db")], None)).unwrap();
            set_updated_at(&conn, db_time);
            let outcome = save_units(&conn, &input("migrate", &local, local_time)).unwrap();
            if wins {
                assert_eq!(outcome, SaveOutcome::Saved);
                assert_eq!(stored(&conn), rows(&[(0, "local"), (1, "local")]));
            } else {
                assert_eq!(outcome, SaveOutcome::KeptExisting, "{local_time:?}");
                assert_eq!(stored(&conn), rows(&[(0, "db"), (1, "db"), (2, "db")]));
            }
        }
    }

    #[test]
    fn migration_compares_instants_and_never_empties_the_storyboard() {
        let local = [(0, "local")];
        for (stored_time, wins) in [
            // Sorts after the local time as text, but is an earlier instant
            ("2026-01-03T06:00:00+08:00", true),
            // Sorts before the local time as text, but is a later instant
            ("2026-01-02T22:00:00-08:00", false),
            ("2026-01-01 00:00:00", false),
        ] {
            let conn = setup_task_db();
            save_units(&conn, &input("replace", &[(0, "db"), (1, "db")], None)).unwrap();
            set_updated_at(&conn, "2026-01-01T00:00:00.000Z");
            conn.execute(
                "UPDATE seedance_units SET updated_at = ?1 WHERE unit_index = 1",
                params![stored_time],
            )
            .unwrap();

            let local_time = Some("2026-01-03T00:00:00.000Z");
            let empty = input("migrate", &[], local_time);
            assert_eq!(save_units(&conn, &empty), Ok(SaveOutcome::KeptExisting));
            assert_eq!(stored(&conn).len(), 2);

            let outcome = save_units(&conn, &input("migrate", &local, local_time)).unwrap();
            assert_eq!(outcome == SaveOutcome::Saved, wins, "{stored_time}");
            assert_eq!(stored(&conn).len(), if wins { 1 } else { 2 }, "{stored_time}");
        }
    }

    #[test]
    fn missing_task_is_reported_and_never_written() {
        let conn = setup_task_db();
        conn.execute("DELETE FROM script_tasks", []).unwrap();
        let units = [(0, "a")];
        assert_eq!(
            save_units(&conn, &input("migrate", &units, None)),
            Ok(SaveOutcome::TaskMissing)
        );
        assert!(save_units(&conn, &input("replace", &units, None)).is_err());
        assert!(save_units(&conn, &input("upsert", &units, None)).is_err());
        assert!(stored(&conn).is_empty());
    }
}
