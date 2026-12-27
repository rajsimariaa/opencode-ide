//! Path validation: every caller-supplied path must resolve inside the
//! workspace root. Defends against `..`, absolute paths, and symlink escapes.

use std::path::{Component, Path, PathBuf};

use crate::error::{FsError, FsResult};

/// Resolve `rel` against `root`, guaranteeing the result stays inside `root`.
///
/// - Rejects absolute paths and any `..` component (defense in depth).
/// - Canonicalizes the deepest existing ancestor so symlinks pointing outside
///   the workspace are rejected even when the target doesn't exist yet.
pub fn resolve_in_root(root: &Path, rel: &str) -> FsResult<PathBuf> {
    let rel_path = Path::new(rel);
    if rel_path.is_absolute() {
        return Err(FsError::PathEscape(rel.to_string()));
    }
    for comp in rel_path.components() {
        match comp {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(FsError::PathEscape(rel.to_string()));
            }
        }
    }

    let joined = root.join(rel_path);

    // Canonicalize root once (must exist).
    let canon_root = dunce::canonicalize(root)
        .map_err(|e| FsError::InvalidPath(format!("{}: {e}", root.display())))?;

    // Canonicalize the deepest existing ancestor of the candidate, then
    // re-append the non-existent remainder. This catches symlink escapes for
    // paths that don't exist yet (e.g. writes).
    let mut existing = joined.clone();
    let mut remainder: Vec<std::ffi::OsString> = Vec::new();
    loop {
        match dunce::canonicalize(&existing) {
            Ok(canon) => {
                let mut resolved = canon;
                for part in remainder.iter().rev() {
                    resolved.push(part);
                }
                if resolved != canon_root && !resolved.starts_with(&canon_root) {
                    return Err(FsError::PathEscape(rel.to_string()));
                }
                return Ok(joined);
            }
            Err(_) => {
                let Some(name) = existing.file_name() else {
                    return Err(FsError::InvalidPath(rel.to_string()));
                };
                remainder.push(name.to_os_string());
                existing = existing
                    .parent()
                    .map(Path::to_path_buf)
                    .ok_or_else(|| FsError::InvalidPath(rel.to_string()))?;
                if existing.as_os_str().is_empty() {
                    return Err(FsError::PathEscape(rel.to_string()));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn accepts_paths_inside_root() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("src")).unwrap();
        assert!(resolve_in_root(tmp.path(), "src/main.rs").is_ok());
        assert!(resolve_in_root(tmp.path(), "").is_ok());
        assert!(resolve_in_root(tmp.path(), "./a/b").is_ok());
    }

    #[test]
    fn rejects_traversal_and_absolute() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(resolve_in_root(tmp.path(), "../outside.txt").is_err());
        assert!(resolve_in_root(tmp.path(), "a/../../b").is_err());
        assert!(resolve_in_root(tmp.path(), "/etc/passwd").is_err());
        // A Windows drive path is only "absolute" on Windows; on Unix it is
        // a single relative filename (backslashes aren't separators) and
        // must simply stay inside the root.
        #[cfg(windows)]
        assert!(resolve_in_root(tmp.path(), "C:\\Windows\\system32").is_err());
        #[cfg(unix)]
        assert!(resolve_in_root(tmp.path(), "C:\\Windows\\system32").is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_escape() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), tmp.path().join("link")).unwrap();
        assert!(resolve_in_root(tmp.path(), "link/secret.txt").is_err());
    }

    #[test]
    fn accepts_new_file_in_existing_dir() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir_all(tmp.path().join("src")).unwrap();
        let p = resolve_in_root(tmp.path(), "src/new.rs").unwrap();
        assert!(p.ends_with("src/new.rs"));
    }
}
