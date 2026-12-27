//! Git status and per-file unified diffs via `git2`, scoped to the
//! workspace root (the repository containing it).

use std::path::Path;

use git2::{Repository, Status};
use serde::Serialize;

use crate::error::{FsError, FsResult};
use crate::paths::resolve_in_root;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusEntry {
    /// Path relative to the workspace root.
    pub path: String,
    pub index: String,
    pub worktree: String,
}

/// Short status letters (Git porcelain style, e.g. `M`, `A`, `??`).
fn status_letters(s: Status) -> (String, String) {
    let mut index = String::new();
    let mut worktree = String::new();

    if s.contains(Status::INDEX_NEW) {
        index.push('A');
    }
    if s.contains(Status::INDEX_MODIFIED) {
        index.push('M');
    }
    if s.contains(Status::INDEX_DELETED) {
        index.push('D');
    }
    if s.contains(Status::INDEX_RENAMED) {
        index.push('R');
    }
    if s.contains(Status::INDEX_TYPECHANGE) {
        index.push('T');
    }

    if s.contains(Status::WT_NEW) {
        worktree.push('?');
    }
    if s.contains(Status::WT_MODIFIED) {
        worktree.push('M');
    }
    if s.contains(Status::WT_DELETED) {
        worktree.push('D');
    }
    if s.contains(Status::WT_RENAMED) {
        worktree.push('R');
    }
    if s.contains(Status::WT_TYPECHANGE) {
        worktree.push('T');
    }
    if s.contains(Status::WT_UNREADABLE) {
        worktree.push('!');
    }
    if s.contains(Status::CONFLICTED) {
        index.push('U');
        worktree.push('U');
    }

    (index, worktree)
}

/// All changed files (index + worktree), paths relative to `root`.
///
/// Returns an empty list when `root` is not inside a git repository.
pub fn status(root: &Path) -> FsResult<Vec<GitStatusEntry>> {
    let repo = match Repository::discover(root) {
        Ok(r) => r,
        Err(_) => return Ok(Vec::new()),
    };

    let mut opts = git2::StatusOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .renames_index_to_workdir(true)
        .renames_head_to_index(true);

    let statuses = repo
        .statuses(Some(&mut opts))
        .map_err(|e| FsError::Git(e.to_string()))?;

    let workdir = repo.workdir().map(|p| p.to_path_buf());

    let mut out = Vec::new();
    // git reports paths relative to the repo workdir; compute root relative
    // to it so we can re-base entries onto the opened workspace.
    let root_in_wd = workdir
        .as_ref()
        .and_then(|wd| root.strip_prefix(wd).ok())
        .map(|p| p.to_path_buf());

    for entry in statuses.iter() {
        let Ok(raw) = entry.path() else { continue };
        let abs = Path::new(raw);
        // Absolute -> strip workdir; relative is already workdir-relative.
        let rel_wd = if abs.is_absolute() {
            match workdir.as_ref().and_then(|wd| abs.strip_prefix(wd).ok()) {
                Some(r) => r.to_path_buf(),
                None => abs.to_path_buf(),
            }
        } else {
            abs.to_path_buf()
        };
        // Re-base from workdir-relative to root-relative.
        let rel = match &root_in_wd {
            Some(prefix) if !prefix.as_os_str().is_empty() => match rel_wd.strip_prefix(prefix) {
                Ok(r) => r.to_path_buf(),
                Err(_) => continue, // changed file is outside the workspace
            },
            _ => rel_wd,
        };
        let (index, worktree) = status_letters(entry.status());
        if index.is_empty() && worktree.is_empty() {
            continue;
        }
        out.push(GitStatusEntry {
            path: rel.to_string_lossy().replace('\\', "/"),
            index,
            worktree,
        });
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    /// "+" | "-" | " "
    pub kind: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub header: String,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    /// Whether the diff is against the index (staged) or the worktree.
    pub staged: bool,
    pub binary: bool,
    pub hunks: Vec<DiffHunk>,
}

/// Unified diff for a single file: staged (`index` vs `HEAD`) when
/// `staged = true`, otherwise worktree vs index (unstaged).
///
/// Untracked files show as a full addition. Returns `hunks: []` when the
/// file has no changes.
pub fn diff_file(root: &Path, rel: &str, staged: bool) -> FsResult<FileDiff> {
    // Validate the path even though git2 takes a pathspec — keeps the
    // security story uniform for all entry points.
    let abs = resolve_in_root(root, rel)?;

    let repo = Repository::discover(root)
        .map_err(|e| FsError::Git(format!("not a git repository: {e}")))?;
    let workdir = repo
        .workdir()
        .ok_or_else(|| FsError::Git("bare repository".into()))?
        .to_path_buf();
    let abs_rel = abs
        .strip_prefix(&workdir)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| rel.replace('\\', "/"));

    let mut opts = git2::DiffOptions::new();
    opts.pathspec(&abs_rel)
        .map_err(|e| FsError::Git(e.to_string()))?;
    opts.context_lines(3);
    opts.include_untracked(true);

    let diff = if staged {
        let head_tree = repo
            .head()
            .ok()
            .and_then(|h| h.peel_to_tree().ok());
        repo.diff_tree_to_index(head_tree.as_ref(), None, Some(&mut opts))
            .map_err(|e| FsError::Git(e.to_string()))?
    } else {
        repo.diff_index_to_workdir(None, Some(&mut opts))
            .map_err(|e| FsError::Git(e.to_string()))?
    };

    // Structured extraction via the Patch API (no text parsing).
    let mut hunks = Vec::new();
    let mut binary = false;
    for idx in 0..diff.deltas().len() {
        let Some(patch) = git2::Patch::from_diff(&diff, idx)
            .map_err(|e| FsError::Git(e.to_string()))?
        else {
            continue;
        };
        if patch.delta().flags().contains(git2::DiffFlags::BINARY) {
            binary = true;
            continue;
        }
        for h in 0..patch.num_hunks() {
            let (hunk, _) = patch
                .hunk(h)
                .map_err(|e| FsError::Git(e.to_string()))?;
            let mut lines = Vec::new();
            let n = patch
                .num_lines_in_hunk(h)
                .map_err(|e| FsError::Git(e.to_string()))?;
            for li in 0..n {
                let line = patch
                    .line_in_hunk(h, li)
                    .map_err(|e| FsError::Git(e.to_string()))?;
                let origin = line.origin();
                let kind = if origin == '+' || origin == '-' {
                    origin.to_string()
                } else {
                    " ".to_string()
                };
                lines.push(DiffLine {
                    kind,
                    // git includes the trailing newline; the viewer renders
                    // one line per entry.
                    content: String::from_utf8_lossy(line.content())
                        .trim_end_matches(['\r', '\n'])
                        .to_string(),
                });
            }
            hunks.push(DiffHunk {
                old_start: hunk.old_start(),
                old_lines: hunk.old_lines(),
                new_start: hunk.new_start(),
                new_lines: hunk.new_lines(),
                header: String::from_utf8_lossy(hunk.header()).into_owned(),
                lines,
            });
        }
    }

    Ok(FileDiff {
        path: rel.replace('\\', "/"),
        staged,
        binary,
        hunks,
    })
}

/// Convenience for tests/tools: is `root` inside a git work tree?
pub fn is_repo(root: &Path) -> bool {
    Repository::discover(root).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_repo(dir: &Path) -> Repository {
        let repo = Repository::init(dir).unwrap();
        {
            let sig = git2::Signature::now("t", "t@t").unwrap();
            let mut idx = repo.index().unwrap();
            std::fs::write(dir.join("a.txt"), "one\n").unwrap();
            idx.add_path(std::path::Path::new("a.txt")).unwrap();
            idx.write().unwrap();
            let tree_id = idx.write_tree().unwrap();
            let tree = repo.find_tree(tree_id).unwrap();
            repo.commit(Some("HEAD"), &sig, &sig, "init", &tree, &[])
                .unwrap();
        }
        repo
    }

    #[test]
    fn status_reports_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        init_repo(root);

        assert!(status(root).unwrap().is_empty());

        std::fs::write(root.join("a.txt"), "two\n").unwrap();
        std::fs::write(root.join("new.txt"), "x").unwrap();

        let s = status(root).unwrap();
        let paths: Vec<&str> = s.iter().map(|e| e.path.as_str()).collect();
        assert!(paths.contains(&"a.txt"), "{s:?}");
        assert!(paths.contains(&"new.txt"), "{s:?}");
    }

    #[test]
    fn diff_shows_unified_hunks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        init_repo(root);

        std::fs::write(root.join("a.txt"), "one\ntwo\n").unwrap();
        let d = diff_file(root, "a.txt", false).unwrap();
        assert!(!d.binary);
        assert!(!d.hunks.is_empty(), "expected hunks");
        let added = d.hunks[0]
            .lines
            .iter()
            .any(|l| l.kind == "+" && l.content == "two");
        assert!(added, "{:?}", d.hunks[0]);
    }

    #[test]
    fn diff_pathspec_rejects_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        init_repo(root);
        assert!(diff_file(root, "../evil.txt", false).is_err());
    }

    #[test]
    fn not_a_repo_is_empty_status() {
        let tmp = tempfile::tempdir().unwrap();
        assert!(status(tmp.path()).unwrap().is_empty());
        assert!(!is_repo(tmp.path()));
    }
}
