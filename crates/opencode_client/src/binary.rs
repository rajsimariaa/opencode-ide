//! Locate the `opencode` executable on this machine.
//!
//! Resolution order:
//! 1. `OPENCODE_IDE_OPENCODE` env var (explicit path to the binary/shim)
//! 2. `opencode.exe` (Windows) / `opencode` (Unix) on `PATH`
//! 3. Windows only: `opencode.cmd` / `opencode.bat` npm shim, launched via
//!    `cmd.exe /C` (batch files can't be executed directly by CreateProcess)

use std::path::{Path, PathBuf};

use crate::error::{ClientError, ClientResult};

/// A resolved launch recipe: `program` executed with `prefix_args` first.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
}

impl Resolved {
    /// Build the final argument list for the `serve` subcommand.
    pub fn serve_args(&self, port: u16) -> Vec<String> {
        let mut args = self.prefix_args.clone();
        args.extend([
            "serve".to_string(),
            "--hostname".to_string(),
            "127.0.0.1".to_string(),
            "--port".to_string(),
            port.to_string(),
        ]);
        args
    }
}

fn is_file(p: &Path) -> bool {
    p.is_file()
}

/// Wrap a batch shim in `cmd.exe /C` (Windows cannot CreateProcess .cmd).
fn wrap_batch(path: &Path) -> Resolved {
    Resolved {
        program: PathBuf::from(if cfg!(windows) { "cmd.exe" } else { "sh" }),
        prefix_args: if cfg!(windows) {
            vec!["/C".to_string(), path.to_string_lossy().into_owned()]
        } else {
            vec![path.to_string_lossy().into_owned()]
        },
    }
}

pub fn resolve() -> ClientResult<Resolved> {
    // 1. Explicit override.
    if let Some(explicit) = std::env::var_os("OPENCODE_IDE_OPENCODE") {
        let p = PathBuf::from(explicit);
        if !is_file(&p) {
            return Err(ClientError::BinaryNotFound(format!(
                "OPENCODE_IDE_OPENCODE points to a missing file: {}",
                p.display()
            )));
        }
        let ext = p
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        return Ok(if ext == "cmd" || ext == "bat" {
            wrap_batch(&p)
        } else {
            Resolved {
                program: p,
                prefix_args: vec![],
            }
        });
    }

    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let dirs: Vec<PathBuf> = std::env::split_paths(&path_var).collect();

    // 2. Native binary on PATH.
    let native_names: &[&str] = if cfg!(windows) {
        &["opencode.exe"]
    } else {
        &["opencode"]
    };
    for dir in &dirs {
        for name in native_names {
            let cand = dir.join(name);
            if is_file(&cand) {
                return Ok(Resolved {
                    program: cand,
                    prefix_args: vec![],
                });
            }
        }
    }

    // 3. Windows batch shims (npm global install).
    #[cfg(windows)]
    for dir in &dirs {
        for name in ["opencode.cmd", "opencode.bat"] {
            let cand = dir.join(name);
            if is_file(&cand) {
                return Ok(wrap_batch(&cand));
            }
        }
    }

    // 4. Last resort: bare name (let the shell/PATHEXT resolve it).
    Ok(Resolved {
        program: PathBuf::from(if cfg!(windows) { "cmd.exe" } else { "opencode" }),
        prefix_args: if cfg!(windows) {
            vec!["/C".to_string(), "opencode".to_string()]
        } else {
            vec![]
        },
    })
}
