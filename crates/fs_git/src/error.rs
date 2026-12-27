use thiserror::Error;

#[derive(Debug, Error)]
pub enum FsError {
    #[error("path escapes the workspace root: {0}")]
    PathEscape(String),
    #[error("invalid path: {0}")]
    InvalidPath(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("git error: {0}")]
    Git(String),
    #[error("file too large ({0} bytes)")]
    TooLarge(u64),
}

pub type FsResult<T> = Result<T, FsError>;
