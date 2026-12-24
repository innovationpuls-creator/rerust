pub mod crud;
pub mod schema;

use rusqlite::Connection;
use std::path::Path;
use std::time::Duration;

pub fn configure_connection(conn: &Connection) -> Result<(), Box<dyn std::error::Error>> {
    conn.busy_timeout(Duration::from_millis(5000))?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA synchronous=NORMAL;
         PRAGMA foreign_keys=ON;
         PRAGMA busy_timeout=5000;",
    )?;
    Ok(())
}

pub fn init_database(db_path: &Path) -> Result<Connection, Box<dyn std::error::Error>> {
    let conn = Connection::open(db_path)?;

    configure_connection(&conn)?;
    schema::create_tables(&conn)?;

    Ok(conn)
}
