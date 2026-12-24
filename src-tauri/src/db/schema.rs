use rusqlite::Connection;

pub fn create_tables(conn: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          module_type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS script_tasks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          input_summary TEXT,
          genre TEXT,
          style TEXT,
          duration TEXT,
          stage TEXT NOT NULL DEFAULT 'idle',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id)
        );

        CREATE TABLE IF NOT EXISTS script_outputs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          characters_json TEXT,
          plot_outline TEXT,
          script_body TEXT,
          hook_opening TEXT,
          storyboard_base TEXT,
          raw_response TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES script_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS image_tasks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          source_script TEXT,
          visual_style TEXT,
          image_goal TEXT,
          stage TEXT NOT NULL DEFAULT 'idle',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id)
        );

        CREATE TABLE IF NOT EXISTS image_outputs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          sections_json TEXT,
          raw_response TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES image_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS video_tasks (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          script_beats TEXT,
          video_style TEXT,
          motion_focus TEXT,
          stage TEXT NOT NULL DEFAULT 'idle',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (project_id) REFERENCES projects(id)
        );

        CREATE TABLE IF NOT EXISTS video_outputs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          sections_json TEXT,
          raw_response TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES video_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS video_review_records (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          score INTEGER,
          status TEXT NOT NULL,
          summary TEXT,
          issues_json TEXT,
          suggestions_json TEXT,
          review_model TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES video_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS image_review_records (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          score INTEGER,
          status TEXT NOT NULL,
          summary TEXT,
          issues_json TEXT,
          suggestions_json TEXT,
          review_model TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES image_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS review_records (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          score INTEGER,
          status TEXT NOT NULL,
          summary TEXT,
          issues_json TEXT,
          suggestions_json TEXT,
          dimensions_json TEXT,
          priority_json TEXT,
          rewrite_example TEXT,
          review_model TEXT,
          surgery_table_json TEXT,
          revision_path_json TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES script_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS app_settings (
          id TEXT PRIMARY KEY,
          setting_key TEXT NOT NULL UNIQUE,
          setting_value TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS asset_records (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          asset_type TEXT NOT NULL,
          asset_data_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES script_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS prompt_output_records (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          grid_groups_json TEXT NOT NULL,
          seedance_groups_json TEXT NOT NULL,
          generation_model TEXT,
          created_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES script_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS seedance_analysis (
          task_id TEXT PRIMARY KEY,
          paragraph_index_json TEXT NOT NULL,
          structure_type TEXT,
          emotion_map_json TEXT NOT NULL,
          units_plan_json TEXT NOT NULL,
          total_sec INTEGER,
          total_units INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (task_id) REFERENCES script_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS seedance_units (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          unit_index INTEGER NOT NULL,
          duration_sec INTEGER,
          scene_type TEXT,
          sub_shot_count INTEGER,
          copy_area TEXT,
          note_area_json TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          retry_count INTEGER NOT NULL DEFAULT 0,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(task_id, unit_index),
          FOREIGN KEY (task_id) REFERENCES script_tasks(id)
        );

        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL DEFAULT '',
          password_hash TEXT NOT NULL,
          salt TEXT NOT NULL,
          token TEXT,
          refresh_token TEXT,
          token_expires_at TEXT,
          refresh_expires_at TEXT,
          updated_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS pi_usage_logs (
          id TEXT PRIMARY KEY,
          session_key TEXT,
          provider TEXT NOT NULL,
          model_id TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL NOT NULL DEFAULT 0.0,
          stop_reason TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS pi_contexts (
          session_key TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          model_id TEXT NOT NULL,
          context_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS media_generations (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          task_id TEXT,
          unit_index INTEGER,
          prompt TEXT NOT NULL,
          model TEXT,
          provider TEXT,
          status TEXT NOT NULL,
          job_id TEXT,
          file_path TEXT,
          data_url TEXT,
          video_url TEXT,
          mime_type TEXT,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        -- Foreign key, timestamp, and auth lookup indexes
        CREATE INDEX IF NOT EXISTS idx_projects_updated_at
          ON projects(updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_script_tasks_project_id
          ON script_tasks(project_id);
        CREATE INDEX IF NOT EXISTS idx_script_tasks_updated_at
          ON script_tasks(updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_script_outputs_task_id_created_at
          ON script_outputs(task_id, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_image_tasks_project_id
          ON image_tasks(project_id);
        CREATE INDEX IF NOT EXISTS idx_image_tasks_updated_at
          ON image_tasks(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_image_outputs_task_id
          ON image_outputs(task_id);
        CREATE INDEX IF NOT EXISTS idx_image_review_records_task_id
          ON image_review_records(task_id);

        CREATE INDEX IF NOT EXISTS idx_video_tasks_project_id
          ON video_tasks(project_id);
        CREATE INDEX IF NOT EXISTS idx_video_tasks_updated_at
          ON video_tasks(updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_video_outputs_task_id
          ON video_outputs(task_id);
        CREATE INDEX IF NOT EXISTS idx_video_review_records_task_id
          ON video_review_records(task_id);

        CREATE INDEX IF NOT EXISTS idx_review_records_task_id_created_at
          ON review_records(task_id, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_asset_records_task_id_created_at
          ON asset_records(task_id, created_at);

        CREATE INDEX IF NOT EXISTS idx_prompt_output_records_task_id_created_at
          ON prompt_output_records(task_id, created_at DESC);

        CREATE INDEX IF NOT EXISTS idx_users_refresh_token
          ON users(refresh_token);
        CREATE INDEX IF NOT EXISTS idx_users_token
          ON users(token);
        CREATE INDEX IF NOT EXISTS idx_users_email
          ON users(email);

        CREATE INDEX IF NOT EXISTS idx_pi_usage_logs_created_at
          ON pi_usage_logs(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_pi_usage_logs_provider
          ON pi_usage_logs(provider);
        CREATE INDEX IF NOT EXISTS idx_pi_usage_logs_session_key
          ON pi_usage_logs(session_key);
        CREATE INDEX IF NOT EXISTS idx_pi_contexts_updated_at
          ON pi_contexts(updated_at DESC);

        CREATE INDEX IF NOT EXISTS idx_media_generations_kind_created_at
          ON media_generations(kind, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_media_generations_task_id
          ON media_generations(task_id);
        CREATE INDEX IF NOT EXISTS idx_media_generations_job_id
          ON media_generations(job_id);
        CREATE INDEX IF NOT EXISTS idx_media_generations_created_at
          ON media_generations(created_at DESC);
        ",
    )?;

    migrate_users_table(conn)?;

    Ok(())
}

fn migrate_users_table(conn: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    let mut existing_columns = std::collections::HashSet::new();
    {
        let mut stmt = conn.prepare("PRAGMA table_info(users)")?;
        let cols = stmt.query_map([], |row| row.get::<_, String>(1))?;
        for col in cols {
            existing_columns.insert(col?);
        }
    }

    let required_columns = [
        ("token_expires_at", "TEXT"),
        ("refresh_expires_at", "TEXT"),
        ("updated_at", "TEXT"),
    ];

    for (name, col_type) in required_columns {
        if !existing_columns.contains(name) {
            conn.execute(
                &format!("ALTER TABLE users ADD COLUMN {} {}", name, col_type),
                [],
            )?;
        }
    }

    conn.execute_batch(
        "UPDATE users
         SET refresh_expires_at = strftime('%Y-%m-%dT%H:%M:%S.000Z', 'now', '+30 days'),
             token_expires_at = COALESCE(
               NULLIF(token_expires_at, ''),
               strftime('%Y-%m-%dT%H:%M:%S.000Z', 'now', '+24 hours')
             ),
             updated_at = COALESCE(
               NULLIF(updated_at, ''),
               strftime('%Y-%m-%dT%H:%M:%S.000Z', 'now')
             )
         WHERE refresh_token IS NOT NULL
           AND refresh_token != ''
           AND (refresh_expires_at IS NULL OR refresh_expires_at = '');

         CREATE INDEX IF NOT EXISTS idx_users_token_expires_at
           ON users(token_expires_at);
         CREATE INDEX IF NOT EXISTS idx_users_refresh_expires_at
           ON users(refresh_expires_at);",
    )?;

    Ok(())
}
