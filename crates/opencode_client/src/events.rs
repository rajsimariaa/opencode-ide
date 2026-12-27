//! SSE client for `GET /api/event`: parses the stream and reconnects with
//! exponential backoff while the server is alive.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::Value;
use tokio::sync::mpsc;

use crate::api::ApiClient;
use crate::error::ClientResult;

/// One parsed server-sent event.
#[derive(Debug, Clone)]
pub struct ServerEvent {
    /// Event type, e.g. `session.text.delta`.
    pub event_type: String,
    /// Full JSON payload (`data` field).
    pub data: Value,
    /// SSE `id:` field (event id for resumption), if present.
    pub id: Option<String>,
}

const INITIAL_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(5);

/// Stream events into `tx` until `running` flips false or the channel closes.
///
/// Reconnects on any transport error with capped exponential backoff; a
/// `Last-Event-ID` header is sent on reconnect so the server can replay
/// missed events.
pub async fn stream_events(
    api: ApiClient,
    running: Arc<AtomicBool>,
    tx: mpsc::Sender<ServerEvent>,
) {
    let mut backoff = INITIAL_BACKOFF;
    let mut last_event_id: Option<String> = None;

    while running.load(Ordering::Relaxed) {
        match stream_once(&api, &running, &mut last_event_id, &tx).await {
            Ok(()) => {
                // Clean end (running flag flipped or channel closed).
                if !running.load(Ordering::Relaxed) {
                    break;
                }
            }
            Err(e) => {
                if !running.load(Ordering::Relaxed) {
                    break;
                }
                eprintln!("opencode SSE stream error: {e}; retrying in {backoff:?}");
            }
        }

        // Backoff before reconnecting (reset by stream_once on data receipt).
        tokio::select! {
            _ = tokio::time::sleep(backoff) => {}
            _ = wait_for_stop(&running) => break,
        }
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

async fn wait_for_stop(running: &AtomicBool) {
    while running.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// One connection attempt. Returns `Ok(())` when the stream should stop.
async fn stream_once(
    api: &ApiClient,
    running: &AtomicBool,
    last_event_id: &mut Option<String>,
    tx: &mpsc::Sender<ServerEvent>,
) -> ClientResult<()> {
    let mut req = api.http_get_event();
    if let Some(id) = last_event_id.as_deref() {
        req = req.header("Last-Event-ID", id);
    }
    let resp = req.send().await?;
    if !resp.status().is_success() {
        return Err(crate::error::ClientError::Api {
            status: resp.status().as_u16(),
            message: format!("event stream refused: {}", resp.status()),
        });
    }

    let mut stream = resp.bytes_stream();
    let mut buf = Vec::with_capacity(8 * 1024);

    while running.load(Ordering::Relaxed) {
        let chunk = match stream.next().await {
            Some(Ok(c)) => c,
            Some(Err(e)) => return Err(e.into()),
            None => return Ok(()), // server closed the stream
        };
        buf.extend_from_slice(&chunk);

        // Process complete lines (SSE frames end with a blank line).
        while let Some(pos) = find_blank_line(&buf) {
            let frame: Vec<u8> = buf.drain(..pos).collect();
            if let Some(event) = parse_frame(&frame) {
                if let Some(id) = &event.id {
                    *last_event_id = Some(id.clone());
                }
                // Bounded backpressure: if the consumer is slow we block the
                // read loop — the server buffers, nothing is dropped.
                if tx.send(event).await.is_err() {
                    return Ok(()); // consumer gone
                }
            }
        }

        // Defensive cap: a misbehaving server must not grow this unbounded.
        if buf.len() > 4 * 1024 * 1024 {
            buf.clear();
        }
    }
    Ok(())
}

/// Find the index just past a blank line (`\n\n` or `\r\n\r\n`).
fn find_blank_line(buf: &[u8]) -> Option<usize> {
    let mut i = 0;
    while i < buf.len() {
        if buf[i] == b'\n' {
            let next = i + 1;
            if next < buf.len() && buf[next] == b'\n' {
                return Some(next + 1);
            }
            if next + 1 < buf.len() && buf[next] == b'\r' && buf[next + 1] == b'\n' {
                return Some(next + 2);
            }
            // lone \r at end of buffer: wait for more data
            if next < buf.len() && buf[next] == b'\r' && next + 1 == buf.len() {
                return None;
            }
        }
        if buf[i] == b'\r'
            && i + 2 < buf.len()
            && buf[i + 1] == b'\r'
            && buf[i + 2] == b'\n'
        {
            return Some(i + 3);
        }
        i += 1;
    }
    None
}

/// Parse one SSE frame (lines of `field: value`) into a [`ServerEvent`].
fn parse_frame(frame: &[u8]) -> Option<ServerEvent> {
    let text = std::str::from_utf8(frame).ok()?;
    let mut data_lines: Vec<String> = Vec::new();
    let mut event_type = String::new();
    let mut id: Option<String> = None;

    for line in text.lines() {
        if line.starts_with(':') {
            continue; // comment / heartbeat
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "data" => data_lines.push(value.to_string()),
            "event" => event_type = value.to_string(),
            "id" => id = Some(value.to_string()),
            _ => {} // retry, unknown fields
        }
    }

    if data_lines.is_empty() {
        return None;
    }
    let data_str = data_lines.join("\n");
    let data: Value = serde_json::from_str(&data_str).unwrap_or(Value::String(data_str));

    // opencode sends the type inside the JSON payload; `event:` is optional.
    let event_type = if event_type.is_empty() {
        data.get("type").and_then(|t| t.as_str()).unwrap_or("").to_string()
    } else {
        event_type
    };

    Some(ServerEvent {
        event_type,
        data,
        id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_simple_frame() {
        let frame = b"data: {\"type\":\"session.text.delta\",\"data\":{\"delta\":\"hi\"}}\n\n";
        let ev = parse_frame(frame).expect("parse");
        assert_eq!(ev.event_type, "session.text.delta");
        assert_eq!(ev.data["data"]["delta"], "hi");
    }

    #[test]
    fn parses_heartbeat_and_comments() {
        assert!(parse_frame(b": heartbeat\n\n").is_none());
        assert!(parse_frame(b"\n\n").is_none());
    }

    #[test]
    fn parses_explicit_event_field_and_id() {
        let frame = b"event: ping\nid: evt_42\ndata: {}\n\n";
        let ev = parse_frame(frame).expect("parse");
        assert_eq!(ev.event_type, "ping");
        assert_eq!(ev.id.as_deref(), Some("evt_42"));
    }

    #[test]
    fn multiline_data_joined() {
        let frame = b"data: {\"a\":\ndata: 1}\n\n";
        let ev = parse_frame(frame).expect("parse");
        assert_eq!(ev.data["a"], 1);
    }

    #[test]
    fn blank_line_detection_crlf() {
        assert_eq!(find_blank_line(b"a\n\nb"), Some(3));
        assert_eq!(find_blank_line(b"a\r\n\r\nb"), Some(5));
        assert_eq!(find_blank_line(b"a\n"), None);
        assert_eq!(find_blank_line(b"a\r"), None); // incomplete
    }

    #[test]
    fn frame_batching_via_buffer() {
        // Simulate two frames arriving in one chunk plus a partial third.
        let mut buf: Vec<u8> = Vec::new();
        buf.extend_from_slice(b"data: 1\n\ndata: 2\n\ndata: 3\n");
        let mut parsed = Vec::new();
        while let Some(pos) = find_blank_line(&buf) {
            let frame: Vec<u8> = buf.drain(..pos).collect();
            if let Some(ev) = parse_frame(&frame) {
                parsed.push(ev.data);
            }
        }
        assert_eq!(parsed.len(), 2);
        assert_eq!(buf, b"data: 3\n"); // partial frame retained
    }
}
