//! Workspace file tree (gitignore-aware) plus scoped read/write helpers.

use std::path::Path;

use ignore::WalkBuilder;
use serde::Serialize;

use crate::error::{FsError, FsResult};
use crate::paths::resolve_in_root;

/// Hard cap so a pathological repo can't OOM the backend.
const MAX_TREE_ENTRIES: usize = 20_000;
const MAX_TREE_DEPTH: usize = 12;
/// Reads above this size are refused (the editor should open them as binary).
const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileNode {
    /// Path relative to the workspace root, always `/`-separated.
    pub path: String,
    pub name: String,
    pub kind: NodeKind,
    /// Lazily-loaded children: empty until expanded (tree readers fill it).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<FileNode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    File,
    Dir,
    Symlink,
}

/// Read the workspace tree, respecting `.gitignore` / `.ignore` / hidden-file
/// rules from the `ignore` crate (same engine as ripgrep).
///
/// The walk is depth- and entry-capped; `.git` is always excluded.
pub fn read_tree(root: &Path) -> FsResult<Vec<FileNode>> {
    if !root.is_dir() {
        return Err(FsError::InvalidPath(root.display().to_string()));
    }

    let walker = WalkBuilder::new(root)
        .hidden(false) // show dotfiles (except those gitignored)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        // Apply .gitignore rules even when the workspace isn't a git repo.
        .require_git(false)
        .max_depth(Some(MAX_TREE_DEPTH))
        .filter_entry(|e| {
            // Never descend into .git itself.
            e.file_name() != ".git"
        })
        .build();

    let mut entries: Vec<(usize, String, NodeKind)> = Vec::new();
    for result in walker {
        let Ok(entry) = result else { continue };
        let path = entry.path();
        let rel = match path.strip_prefix(root) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if rel.as_os_str().is_empty() {
            continue; // skip the root itself
        }
        let depth = rel.components().count();
        let kind = match entry.file_type() {
            Some(ft) if ft.is_dir() => NodeKind::Dir,
            Some(ft) if ft.is_symlink() => NodeKind::Symlink,
            Some(_) => NodeKind::File,
            None => NodeKind::File,
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        entries.push((depth, rel_str, kind));
        if entries.len() >= MAX_TREE_ENTRIES {
            break;
        }
    }

    Ok(build_tree(entries))
}

/// Convert a flat (depth, path, kind) list — in walker (DFS) order — into a
/// nested tree using an ancestor stack.
fn build_tree(entries: Vec<(usize, String, NodeKind)>) -> Vec<FileNode> {
    let mut roots: Vec<FileNode> = Vec::new();
    // Ancestor chain: (depth, path) of open directories, outermost first.
    let mut stack: Vec<(usize, String)> = Vec::new();

    for (depth, path, kind) in entries {
        // Close every ancestor that is not the parent (depth - 1).
        while stack.last().map(|(d, _)| *d >= depth).unwrap_or(false) {
            stack.pop();
        }
        let node = FileNode {
            name: path.rsplit('/').next().unwrap_or(&path).to_string(),
            path: path.clone(),
            kind,
            children: Vec::new(),
        };

        let parent = stack
            .last()
            .and_then(|(_, p)| find_by_path(&mut roots, p));
        match parent {
            Some(p) => p.children.push(node),
            None => roots.push(node),
        }

        if kind == NodeKind::Dir {
            stack.push((depth, path));
        }
    }
    sort_nodes(&mut roots);
    roots
}

/// Depth-first lookup of a node by its full relative path.
fn find_by_path<'a>(nodes: &'a mut [FileNode], path: &str) -> Option<&'a mut FileNode> {
    for n in nodes.iter_mut() {
        if n.path == path {
            return Some(n);
        }
        if path.starts_with(&format!("{}/", n.path)) {
            return find_by_path(&mut n.children, path);
        }
    }
    None
}

fn sort_nodes(nodes: &mut Vec<FileNode>) {
    nodes.sort_by(|a, b| {
        // Dirs first, then case-insensitive name order.
        let a_dir = a.kind == NodeKind::Dir;
        let b_dir = b.kind == NodeKind::Dir;
        b_dir.cmp(&a_dir).then_with(|| {
            a.name
                .to_lowercase()
                .cmp(&b.name.to_lowercase())
        })
    });
    for n in nodes {
        sort_nodes(&mut n.children);
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub truncated: bool,
    /// True when the bytes aren't valid UTF-8 (open as binary / hex).
    pub binary: bool,
}

/// Read a text file inside the workspace. Refuses files above
/// [`MAX_FILE_BYTES`] and reports binary detection.
pub fn read_file(root: &Path, rel: &str) -> FsResult<FileContent> {
    let path = resolve_in_root(root, rel)?;
    let meta = std::fs::metadata(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            FsError::NotFound(rel.to_string())
        } else {
            FsError::Io(e)
        }
    })?;
    if meta.is_dir() {
        return Err(FsError::InvalidPath(format!("{rel} is a directory")));
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err(FsError::TooLarge(meta.len()));
    }

    let bytes = std::fs::read(&path)?;
    let binary = bytes.iter().take(8192).any(|&b| b == 0);
    let (content, truncated) = match String::from_utf8(bytes) {
        Ok(s) => (s, false),
        Err(e) => {
            if binary {
                (String::new(), false)
            } else {
                // Valid-ish text with invalid bytes near the end: keep what we can.
                let valid = e.utf8_error().valid_up_to();
                let bytes = e.into_bytes();
                let s = String::from_utf8_lossy(&bytes[..valid]).into_owned();
                (s, true)
            }
        }
    };
    Ok(FileContent {
        path: normalize_rel(rel),
        content,
        truncated,
        binary,
    })
}

/// Write a text file inside the workspace (parent directory must exist).
pub fn write_file(root: &Path, rel: &str, content: &str) -> FsResult<()> {
    let path = resolve_in_root(root, rel)?;
    if path.is_dir() {
        return Err(FsError::InvalidPath(format!("{rel} is a directory")));
    }
    if let Some(parent) = path.parent().filter(|p| !p.is_dir()) {
        return Err(FsError::NotFound(format!(
            "{} (parent directory missing)",
            parent.display()
        )));
    }
    std::fs::write(&path, content)?;
    Ok(())
}

fn normalize_rel(rel: &str) -> String {
    rel.replace('\\', "/")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tree_respects_gitignore() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join(".gitignore"), "ignored_dir/\n*.log\n").unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("ignored_dir")).unwrap();
        std::fs::write(root.join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(root.join("ignored_dir/secret.txt"), "x").unwrap();
        std::fs::write(root.join("debug.log"), "x").unwrap();

        let tree = read_tree(root).unwrap();
        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"src"), "tree: {names:?}");
        assert!(!names.contains(&"ignored_dir"), "tree: {names:?}");
        assert!(!names.contains(&"debug.log"), "tree: {names:?}");

        let src = tree.iter().find(|n| n.name == "src").unwrap();
        assert_eq!(src.children.len(), 1);
        assert_eq!(src.children[0].name, "main.rs");
    }

    #[test]
    fn read_and_write_scoped() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("src")).unwrap();
        write_file(root, "src/lib.rs", "pub fn x() {}").unwrap();
        let f = read_file(root, "src/lib.rs").unwrap();
        assert_eq!(f.content, "pub fn x() {}");
        assert!(!f.binary);

        // Traversal must fail.
        assert!(write_file(root, "../evil.rs", "x").is_err());
        assert!(read_file(root, "../evil.rs").is_err());
        assert!(read_file(root, "missing.rs").is_err());
    }

    #[test]
    fn binary_detection() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("b.bin"), [0u8, 1, 2, 3]).unwrap();
        let f = read_file(tmp.path(), "b.bin").unwrap();
        assert!(f.binary);
    }
}
