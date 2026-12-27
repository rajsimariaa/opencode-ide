//! `fs_git` — everything the IDE needs from the filesystem and git, always
//! strictly scoped to an opened workspace root.
//!
//! Security invariant: every public entry point that accepts a caller-
//! supplied path resolves it through [`paths::resolve_in_root`], which
//! rejects absolute paths, `..` traversal, and symlinks escaping the root.

pub mod error;
pub mod git;
pub mod paths;
pub mod tree;
pub mod watcher;

pub use error::FsError;
pub use git::{diff_file, status, DiffLine, DiffHunk, FileDiff, GitStatusEntry};
pub use paths::resolve_in_root;
pub use tree::{read_file, read_tree, write_file, FileContent, FileNode};
pub use watcher::{spawn_watcher, FsEvent, WatcherHandle};
