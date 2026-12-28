//! Typed-ish HTTP client for the `opencode serve` REST API.
//!
//! Auth: HTTP Basic with username `opencode` and the server password.
//! Directory scoping: the `x-opencode-directory` header.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{ClientError, ClientResult};

#[derive(Clone)]
pub struct ApiClient {
    http: reqwest::Client,
    base_url: String,
    auth: String,
    directory: String,
}

/// Session summary returned by `GET /api/session`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionInfo {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub model: Option<Value>,
    #[serde(default)]
    pub location: Option<Value>,
    #[serde(default)]
    pub time: Option<Value>,
}

/// Pending human-in-the-loop permission request.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionRequest {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub action: String,
    #[serde(default)]
    pub resources: Vec<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub save: Vec<String>,
    #[serde(default)]
    pub source: Option<Value>,
}

/// "once" | "always" | "reject"
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionDecision {
    Once,
    Always,
    Reject,
}

impl PermissionDecision {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Once => "once",
            Self::Always => "always",
            Self::Reject => "reject",
        }
    }
}

impl ApiClient {
    pub fn new(base_url: String, password: &str, directory: String) -> ClientResult<Self> {
        let http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .build()?;
        let auth = format!(
            "Basic {}",
            base64_encode(format!("opencode:{password}").as_bytes())
        );
        Ok(Self {
            http,
            base_url,
            auth,
            directory,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// `GET /api/event` request builder (SSE; consumed by the event stream).
    pub fn http_get_event(&self) -> reqwest::RequestBuilder {
        self.request(reqwest::Method::GET, "/api/event")
            .header(reqwest::header::ACCEPT, "text/event-stream")
    }

    fn request(&self, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
        self.http
            .request(method, format!("{}{}", self.base_url, path))
            .header(reqwest::header::AUTHORIZATION, &self.auth)
            .header("x-opencode-directory", &self.directory)
            .header(reqwest::header::ACCEPT, "application/json")
    }

    /// Map non-2xx responses into `ClientError::Api` with a readable message.
    async fn checked(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
    ) -> ClientResult<reqwest::Response> {
        let mut req = self.request(method, path);
        if let Some(b) = body {
            req = req.json(b);
        }
        let resp = req.send().await?;
        let status = resp.status();
        if status.is_success() {
            return Ok(resp);
        }
        let text = resp.text().await.unwrap_or_default();
        let message = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("message")
                    .or(v.get("error"))
                    .and_then(|m| m.as_str().map(String::from))
            })
            .unwrap_or_else(|| {
                let t = text.trim();
                if t.is_empty() {
                    status.to_string()
                } else {
                    t.chars().take(300).collect()
                }
            });
        Err(ClientError::Api {
            status: status.as_u16(),
            message,
        })
    }

    /// `GET /api/info` — readiness probe.
    pub async fn info(&self) -> ClientResult<Value> {
        let resp = self.checked(reqwest::Method::GET, "/api/info", None).await?;
        Ok(resp.json().await?)
    }

    /// `GET /api/session` — list sessions, filtered to this directory.
    pub async fn list_sessions(&self) -> ClientResult<Vec<SessionInfo>> {
        let resp = self
            .checked(reqwest::Method::GET, "/api/session", None)
            .await?;
        let v: Value = resp.json().await?;
        let mut sessions: Vec<SessionInfo> = serde_json::from_value(
            v.get("data").cloned().unwrap_or(Value::Array(vec![])),
        )
        .unwrap_or_default();
        sessions.retain(|s| self.session_in_workspace(s));
        Ok(sessions)
    }

    /// Keep sessions whose location matches the opened workspace (or that
    /// have no location at all — global sessions).
    fn session_in_workspace(&self, s: &SessionInfo) -> bool {
        let Some(loc) = &s.location else { return true };
        let Some(dir) = loc.get("directory").and_then(|d| d.as_str()) else {
            return true;
        };
        normalize_path(dir) == normalize_path(&self.directory)
    }

    /// `POST /api/session` — create a session in the workspace directory.
    pub async fn create_session(&self) -> ClientResult<SessionInfo> {
        self.create_session_as(None, None).await
    }

    /// `POST /api/session` with an optional agent pin and title (the agent
    /// must exist in config — `.opencode/agents/*.md` or built-ins).
    pub async fn create_session_as(
        &self,
        agent: Option<&str>,
        title: Option<&str>,
    ) -> ClientResult<SessionInfo> {
        let mut body = serde_json::json!({});
        if let Some(a) = agent {
            body["agent"] = serde_json::Value::String(a.to_string());
        }
        if let Some(t) = title {
            body["title"] = serde_json::Value::String(t.to_string());
        }
        let resp = self
            .checked(reqwest::Method::POST, "/api/session", Some(&body))
            .await?;
        let v: Value = resp.json().await?;
        let inner = v.get("data").cloned().unwrap_or(v);
        Ok(serde_json::from_value(inner)?)
    }

    /// `GET /api/agent` — every agent (built-ins + config files).
    pub async fn list_agents(&self) -> ClientResult<Vec<Value>> {
        let resp = self
            .checked(reqwest::Method::GET, "/api/agent", None)
            .await?;
        let v: Value = resp.json().await?;
        Ok(v.get("data")
            .and_then(|d| d.as_array())
            .cloned()
            .unwrap_or_default())
    }

    /// `GET /api/session/{id}/message` — full message history.
    pub async fn messages(&self, session_id: &str) -> ClientResult<Value> {
        let resp = self
            .checked(
                reqwest::Method::GET,
                &format!("/api/session/{session_id}/message"),
                None,
            )
            .await?;
        Ok(resp.json().await?)
    }

    /// `POST /api/session/{id}/prompt` — send a user message.
    pub async fn prompt(&self, session_id: &str, text: &str) -> ClientResult<Value> {
        self.prompt_with(session_id, &serde_json::json!({ "text": text }))
            .await
    }

    /// `POST /api/session/{id}/prompt` with a pre-built body (text + optional
    /// `files` attachments).
    pub async fn prompt_with(&self, session_id: &str, body: &Value) -> ClientResult<Value> {
        let resp = self
            .checked(
                reqwest::Method::POST,
                &format!("/api/session/{session_id}/prompt"),
                Some(body),
            )
            .await?;
        Ok(resp.json().await?)
    }

    /// `DELETE /api/session/{id}` — delete a session (204 on success).
    pub async fn delete_session(&self, session_id: &str) -> ClientResult<()> {
        self.checked(
            reqwest::Method::DELETE,
            &format!("/api/session/{session_id}"),
            None,
        )
        .await?;
        Ok(())
    }

    /// `POST /api/session/{id}/interrupt` — stop the current run.
    pub async fn interrupt(&self, session_id: &str) -> ClientResult<Value> {
        let resp = self
            .checked(
                reqwest::Method::POST,
                &format!("/api/session/{session_id}/interrupt"),
                Some(&serde_json::json!({})),
            )
            .await?;
        Ok(resp.json().await?)
    }

    // ---------- Models ----------

    /// `GET /api/model` — every model the server knows about.
    pub async fn list_models(&self) -> ClientResult<Vec<Value>> {
        let resp = self.checked(reqwest::Method::GET, "/api/model", None).await?;
        let v: Value = resp.json().await?;
        Ok(data_array(&v))
    }

    /// `GET /api/model/default` — the configured default model, if any.
    pub async fn default_model(&self) -> ClientResult<Option<Value>> {
        let resp = self
            .checked(reqwest::Method::GET, "/api/model/default", None)
            .await?;
        let v: Value = resp.json().await?;
        Ok(v.get("data").cloned().filter(|d| !d.is_null()))
    }

    /// `POST /api/session/{id}/model` — switch the session's model
    /// (`Model.Ref`: `{id, providerID}` where `id` is the model id).
    pub async fn set_session_model(
        &self,
        session_id: &str,
        provider_id: &str,
        model_id: &str,
    ) -> ClientResult<()> {
        let body = serde_json::json!({
            "model": { "id": model_id, "providerID": provider_id }
        });
        self.checked(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/model"),
            Some(&body),
        )
        .await?;
        Ok(())
    }

    // ---------- Integrations / credentials (sign-in & API keys) ----------

    /// `GET /api/integration` — available integrations with their auth
    /// methods (`key`, `env`, `oauth`, `command`) and current connections.
    pub async fn list_integrations(&self) -> ClientResult<Vec<Value>> {
        let resp = self
            .checked(reqwest::Method::GET, "/api/integration", None)
            .await?;
        let v: Value = resp.json().await?;
        Ok(data_array(&v))
    }

    /// `GET /api/credential` — saved credentials (API keys, tokens).
    pub async fn list_credentials(&self) -> ClientResult<Vec<Value>> {
        let resp = self
            .checked(reqwest::Method::GET, "/api/credential", None)
            .await?;
        let v: Value = resp.json().await?;
        Ok(data_array(&v))
    }

    /// `POST /api/integration/{id}/connect/key` — store an API key.
    pub async fn connect_key(
        &self,
        integration_id: &str,
        key: &str,
        label: Option<&str>,
    ) -> ClientResult<Value> {
        let body = serde_json::json!({ "key": key, "label": label });
        let resp = self
            .checked(
                reqwest::Method::POST,
                &format!("/api/integration/{integration_id}/connect/key"),
                Some(&body),
            )
            .await?;
        Ok(resp.json().await.unwrap_or(Value::Null))
    }

    /// `POST /api/integration/{id}/connect/oauth` — begin an OAuth dance
    /// for the given method (`methodID` from the integration's `methods`);
    /// returns `{attemptID, url, instructions}`. The caller opens `url` in
    /// the browser and polls [`ApiClient::oauth_status`].
    pub async fn oauth_begin(&self, integration_id: &str, method_id: &str) -> ClientResult<Value> {
        let body = serde_json::json!({ "methodID": method_id });
        let resp = self
            .checked(
                reqwest::Method::POST,
                &format!("/api/integration/{integration_id}/connect/oauth"),
                Some(&body),
            )
            .await?;
        let v: Value = resp.json().await?;
        Ok(v.get("data").cloned().unwrap_or(v))
    }

    /// `GET /api/integration/{id}/connect/oauth/{attemptID}` — poll the
    /// attempt: `pending` | `complete` | `failed` | `expired`.
    pub async fn oauth_status(
        &self,
        integration_id: &str,
        attempt_id: &str,
    ) -> ClientResult<Value> {
        let resp = self
            .checked(
                reqwest::Method::GET,
                &format!("/api/integration/{integration_id}/connect/oauth/{attempt_id}"),
                None,
            )
            .await?;
        let v: Value = resp.json().await?;
        Ok(v.get("data").cloned().unwrap_or(v))
    }

    /// `DELETE /api/credential/{id}` — remove a saved credential.
    pub async fn delete_credential(&self, credential_id: &str) -> ClientResult<()> {
        self.checked(
            reqwest::Method::DELETE,
            &format!("/api/credential/{credential_id}"),
            None,
        )
        .await?;
        Ok(())
    }

    /// `POST /api/credential/{id}/activate` — make this credential the
    /// active one for its integration (204 on success).
    pub async fn activate_credential(&self, credential_id: &str) -> ClientResult<()> {
        self.checked(
            reqwest::Method::POST,
            &format!("/api/credential/{credential_id}/activate"),
            None,
        )
        .await?;
        Ok(())
    }

    /// `GET /api/session/{id}/permission` — pending permission requests.
    pub async fn permissions(&self, session_id: &str) -> ClientResult<Vec<PermissionRequest>> {
        let resp = self
            .checked(
                reqwest::Method::GET,
                &format!("/api/session/{session_id}/permission"),
                None,
            )
            .await?;
        let v: Value = resp.json().await?;
        let arr = v
            .get("data")
            .cloned()
            .or_else(|| v.as_array().map(|a| Value::Array(a.clone())))
            .unwrap_or_else(|| Value::Array(vec![]));
        Ok(serde_json::from_value(arr).unwrap_or_default())
    }

    /// `POST /api/session/{sid}/permission/{rid}/reply` — accept/reject.
    pub async fn reply_permission(
        &self,
        session_id: &str,
        request_id: &str,
        decision: PermissionDecision,
    ) -> ClientResult<()> {
        let body = serde_json::json!({ "decision": decision.as_str() });
        self.checked(
            reqwest::Method::POST,
            &format!("/api/session/{session_id}/permission/{request_id}/reply"),
            Some(&body),
        )
        .await?;
        Ok(())
    }
}

/// Pull the `data` array out of a `{data: [...]}` envelope.
fn data_array(v: &Value) -> Vec<Value> {
    v.get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// Case-insensitive comparison base for Windows paths; trims trailing
/// separators so `C:\foo` and `C:\foo\` compare equal.
fn normalize_path(p: &str) -> String {
    let t = p.trim_end_matches(['/', '\\']);
    if cfg!(windows) {
        t.replace('/', "\\").to_ascii_lowercase()
    } else {
        t.to_string()
    }
}

/// Minimal base64 (std has no base64; auth strings are short).
fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_known_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"opencode:secret"), "b3BlbmNvZGU6c2VjcmV0");
    }

    #[test]
    fn path_normalization() {
        // Trailing-separator trimming works everywhere…
        assert_eq!(normalize_path("/a/b/"), normalize_path("/a/b"));
        assert_ne!(normalize_path("/a"), normalize_path("/b"));
        // …but separator folding and case-insensitivity only happen on
        // Windows (on Unix `\` is a filename char and case matters).
        #[cfg(windows)]
        assert_eq!(normalize_path(r"C:\foo\"), normalize_path("c:/foo"));
    }
}
