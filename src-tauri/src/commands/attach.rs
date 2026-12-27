//! Attachments: native file picker, preview reads, and prompt-attachment
//! JSON building (the one place URI rules live).

use std::path::Path;

use serde::Deserialize;
use serde_json::{json, Value};

/// Hard limits — keeps prompt payloads and history sane.
pub const MAX_ATTACHMENTS: usize = 10;
/// Max size for a picked (path-referenced) file: the server streams it, we
/// never load it, but a cap keeps obviously-wrong picks out.
pub const MAX_PATH_BYTES: u64 = 50 * 1024 * 1024;
/// Max decoded size for inline (pasted/dropped) content: it rides inside the
/// JSON prompt body.
pub const MAX_INLINE_BYTES: usize = 10 * 1024 * 1024;
/// Preview reads are capped separately (thumbnails don't need more).
pub const MAX_PREVIEW_BYTES: u64 = 8 * 1024 * 1024;

/// One attachment as sent from the frontend composer.
#[derive(Debug, Deserialize)]
pub struct AttachSpec {
    pub name: String,
    pub mime: Option<String>,
    /// "path" (picked on disk, referenced by URI) | "inline" (base64 data).
    pub kind: String,
    pub path: Option<String>,
    /// Raw base64 (no `data:` prefix) for `kind: "inline"`.
    pub data: Option<String>,
}

/// What `pick_files` returns per selected file.
#[derive(serde::Serialize)]
pub struct PickedFile {
    pub path: String,
    pub name: String,
    pub size: u64,
}

/// What `read_attachment` returns (preview / thumbnail).
#[derive(serde::Serialize)]
pub struct AttachmentData {
    pub name: String,
    pub mime: String,
    /// Raw base64.
    pub data: String,
}

/// Native multi-select file dialog.
///
/// `kind`: `"image"` filters to image types, anything else shows all files.
/// Cancelling returns an empty list (never an error).
#[tauri::command]
pub async fn pick_files(kind: String) -> Result<Vec<PickedFile>, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title("Attach files");
    if kind == "image" {
        dialog = dialog.add_filter(
            "Images",
            &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"],
        );
    }
    let picked = dialog.pick_files().await.unwrap_or_default();

    let mut out = Vec::new();
    for handle in picked {
        let path = handle.path();
        // Fresh PathBuf by value: `path` stays usable for the result below.
        let meta = std::fs::metadata(handle.path())
            .map_err(|e| format!("{}: {e}", handle.file_name()))?;
        if !meta.is_file() {
            continue; // dialogs can return directories in some shells
        }
        if meta.len() > MAX_PATH_BYTES {
            return Err(format!(
                "{} is larger than 50 MB",
                handle.file_name()
            ));
        }
        out.push(PickedFile {
            path: path.to_string_lossy().into_owned(),
            name: handle.file_name(),
            size: meta.len(),
        });
        if out.len() >= MAX_ATTACHMENTS {
            break;
        }
    }
    Ok(out)
}

/// Read a file as base64 for previews (and inline thumbnails).
///
/// Path-scoping note: this deliberately accepts any existing regular file —
/// attachments are explicitly user-chosen via the native dialog or the
/// webview's own paste/drop, not workspace browsing. Still validated:
/// must exist, be a file, and fit the preview cap.
#[tauri::command]
pub fn read_attachment(path: String) -> Result<AttachmentData, String> {
    let p = Path::new(&path);
    let meta = std::fs::metadata(p).map_err(|e| format!("cannot read attachment: {e}"))?;
    if !meta.is_file() {
        return Err("not a file".into());
    }
    if meta.len() > MAX_PREVIEW_BYTES {
        return Err("preview unavailable: file is larger than 8 MB".into());
    }
    let bytes = std::fs::read(p).map_err(|e| format!("cannot read attachment: {e}"))?;
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "attachment".into());
    let mime = mime_for_name(&name).to_string();
    Ok(AttachmentData {
        name,
        mime,
        data: base64_encode(&bytes),
    })
}

/// Build the `PromptInput.FileAttachment` JSON for one composer entry.
///
/// - `path`  → `file:///` URI, `source: {type:"uri"}` (the server reads it)
/// - `inline` → `data:<mime>;base64,…` URI, `source: {type:"inline"}`
pub fn build_attachment(spec: &AttachSpec) -> Result<Value, String> {
    let name = sanitize_name(&spec.name);
    match spec.kind.as_str() {
        "path" => {
            let raw = spec.path.as_deref().ok_or_else(|| format!("{name}: missing path"))?;
            let p = Path::new(raw);
            let meta = std::fs::metadata(p).map_err(|e| format!("{name}: {e}"))?;
            if !meta.is_file() {
                return Err(format!("{name}: not a file"));
            }
            if meta.len() > MAX_PATH_BYTES {
                return Err(format!("{name}: larger than 50 MB"));
            }
            let canon =
                dunce::canonicalize(p).map_err(|e| format!("{name}: {e}"))?;
            // The file on disk is the source of truth for its display name.
            let name = match canon.file_name() {
                Some(n) => sanitize_name(&n.to_string_lossy()),
                None => name,
            };
            let uri = file_uri(&canon);
            Ok(json!({ "uri": uri, "name": name, "source": { "type": "uri", "uri": uri } }))
        }
        "inline" => {
            let data = spec
                .data
                .as_deref()
                .ok_or_else(|| format!("{name}: missing data"))?;
            if data.is_empty() {
                return Err(format!("{name}: empty data"));
            }
            // Raw base64 → approximate decoded size without decoding.
            if data.len() / 4 * 3 > MAX_INLINE_BYTES {
                return Err(format!("{name}: larger than 10 MB"));
            }
            let mime = spec
                .mime
                .as_deref()
                .filter(|m| !m.is_empty() && is_plausible_mime(m))
                .unwrap_or("application/octet-stream");
            let uri = format!("data:{mime};base64,{data}");
            Ok(json!({ "uri": uri, "name": name, "source": { "type": "inline" } }))
        }
        other => Err(format!("unknown attachment kind: {other}")),
    }
}

/// Absolute path → `file://` URI (forward slashes, no `\\?\` prefix).
fn file_uri(abs: &Path) -> String {
    let p = abs.to_string_lossy().replace('\\', "/");
    if p.starts_with('/') {
        format!("file://{p}") // unix: /home/… → file:///home/…
    } else {
        format!("file:///{p}") // windows: C:/…  → file:///C:/…
    }
}

fn sanitize_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !c.is_control())
        .take(150)
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() {
        "attachment".into()
    } else {
        cleaned.to_string()
    }
}

fn is_plausible_mime(m: &str) -> bool {
    // `type/subtype`, no quotes/angle brackets (defends the data: URI shape).
    let mut parts = m.splitn(2, '/');
    let t = parts.next().unwrap_or("");
    let s = parts.next().unwrap_or("");
    !t.is_empty()
        && !s.is_empty()
        && t.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
        && s.chars().all(|c| c.is_ascii_alphanumeric() || "+.-_".contains(c))
}

/// Small extension → MIME map for previews (the server derives its own mime
/// for path attachments; this only gates thumbnails).
pub fn mime_for_name(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "csv" => "text/csv",
        _ => "application/octet-stream",
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(kind: &str) -> AttachSpec {
        AttachSpec {
            name: "test.png".into(),
            mime: Some("image/png".into()),
            kind: kind.into(),
            path: None,
            data: None,
        }
    }

    #[test]
    fn path_attachment_builds_file_uri() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("shot.png");
        std::fs::write(&file, b"png").unwrap();

        let mut s = spec("path");
        s.path = Some(file.to_string_lossy().into_owned());
        let v = build_attachment(&s).expect("build");

        let uri = v["uri"].as_str().unwrap();
        assert!(uri.starts_with("file:///"), "uri: {uri}");
        assert!(!uri.contains('\\'), "no backslashes in uri: {uri}");
        assert!(!uri.contains("\\\\?\\"), "no win32 prefix: {uri}");
        assert_eq!(v["source"]["type"], "uri");
        assert_eq!(v["name"], "shot.png");
    }

    #[test]
    fn inline_attachment_builds_data_uri() {
        let mut s = spec("inline");
        s.data = Some("aGVsbG8=".into()); // "hello"
        let v = build_attachment(&s).expect("build");
        assert_eq!(v["uri"], "data:image/png;base64,aGVsbG8=");
        assert_eq!(v["source"]["type"], "inline");
    }

    #[test]
    fn rejects_bad_attachments() {
        // missing path
        assert!(build_attachment(&spec("path")).is_err());
        // nonexistent file
        let mut s = spec("path");
        s.path = Some("Z:/definitely/not/here.png".into());
        assert!(build_attachment(&s).is_err());
        // missing data
        assert!(build_attachment(&spec("inline")).is_err());
        // oversize inline: >10 MB DECODED (base64 is 4/3 the byte size, so
        // 14M base64 chars ≈ 10.5 MB decoded)
        let mut s = spec("inline");
        s.data = Some("A".repeat(14 * 1024 * 1024));
        assert!(build_attachment(&s).is_err());
        // unknown kind
        let s = spec("wat");
        assert!(build_attachment(&s).is_err());
        // hostile mime cannot break the data: URI
        let mut s = spec("inline");
        s.mime = Some("text/plain;base64,x\r\nEvil: 1".into());
        s.data = Some("aGk=".into());
        let v = build_attachment(&s).expect("build");
        assert_eq!(v["uri"], "data:application/octet-stream;base64,aGk=");
    }

    #[test]
    fn names_are_sanitized() {
        let mut s = spec("inline");
        s.name = "  \u{0}evil\u{7F} name.png  ".into();
        s.data = Some("aGk=".into());
        let v = build_attachment(&s).unwrap();
        assert_eq!(v["name"], "evil name.png");
    }

    #[test]
    fn mime_map_covers_common_types() {
        assert_eq!(mime_for_name("a.PNG"), "image/png");
        assert_eq!(mime_for_name("b.JPEG"), "image/jpeg");
        assert_eq!(mime_for_name("noext"), "application/octet-stream");
    }
}
