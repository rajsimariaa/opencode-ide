use thiserror::Error;

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("opencode binary not found: {0}")]
    BinaryNotFound(String),

    #[error("failed to spawn `opencode serve`: {0}")]
    Spawn(#[source] std::io::Error),

    #[error("server did not become ready: {0}")]
    NotReady(String),

    #[error("server exited during startup (code {0:?})")]
    ExitedEarly(Option<i32>),

    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("api error ({status}): {message}")]
    Api { status: u16, message: String },

    #[error("server is not running")]
    NotRunning,

    #[error("{0}")]
    Other(String),
}

pub type ClientResult<T> = Result<T, ClientError>;
