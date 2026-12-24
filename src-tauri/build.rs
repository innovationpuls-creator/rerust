use std::path::{Path, PathBuf};
use std::process::Command;

fn is_file(path: &Path) -> bool {
    path.is_file()
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if is_file(&candidate) {
            return Some(candidate);
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{}.exe", binary));
            if is_file(&exe) {
                return Some(exe);
            }
        }
    }
    None
}

fn resolve_node_bin() -> Option<String> {
    if let Ok(explicit) = std::env::var("CINEFORGE_NODE_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() && is_file(Path::new(trimmed)) {
            return Some(trimmed.to_string());
        }
    }

    if let Some(path) = find_in_path("node") {
        if let Some(s) = path.to_str() {
            return Some(s.to_string());
        }
    }

    for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node"] {
        if is_file(Path::new(candidate)) {
            return Some(candidate.to_string());
        }
    }

    if let Ok(output) = Command::new("which").arg("node").output() {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            if let Some(first_line) = stdout.lines().next() {
                let trimmed = first_line.trim();
                if !trimmed.is_empty() && is_file(Path::new(trimmed)) {
                    return Some(trimmed.to_string());
                }
            }
        }
    }

    None
}

fn main() {
    println!("cargo:rerun-if-env-changed=CINEFORGE_NODE_BIN");
    println!("cargo:rerun-if-env-changed=PATH");

    if let Some(node_path) = resolve_node_bin() {
        println!("cargo:rustc-env=CINEFORGE_BUILD_NODE_BIN={}", node_path);
    }

    tauri_build::build()
}
