//! `opencode_client` — spawn, monitor, and talk to `opencode serve`.
//!
//! - [`OpenCodeServer::spawn`] launches the server bound to `127.0.0.1` on a
//!   free port with a per-instance password, and blocks until it is ready.
//! - The SSE event stream ([`events::stream_events`]) reconnects with
//!   backoff and hands [`events::ServerEvent`]s to a bounded channel.
//! - [`OpenCodeServer::shutdown`] (and `Drop`) terminate the whole process
//!   tree so no orphaned children survive the app.

pub mod api;
pub mod binary;
mod error;
pub mod events;
pub mod server;

pub use api::{ApiClient, PermissionDecision, PermissionRequest, SessionInfo};
pub use error::{ClientError, ClientResult};
pub use events::ServerEvent;
pub use server::{OpenCodeServer, ServerStatus};
