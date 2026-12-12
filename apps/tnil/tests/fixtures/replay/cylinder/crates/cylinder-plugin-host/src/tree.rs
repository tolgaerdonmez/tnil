//! Content hashes of plugin trees.
//!
//! A tree hash is sha256 over the sorted list of `(relative path, executable bit, sha256 of the
//! content)` of every file, so it does not depend on timestamps, file order or the machine.
//! Symbolic links are refused. `cylinder-plugin.sig` at the root is left out: it signs the hash.

use std::fmt::Write as _;
use std::io;
use std::path::Path;

use cylinder_plugin_sdk::manifest::SIGNATURE_FILE;
use sha2::{Digest, Sha256};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    })
}

/// `sha256:<hex>` of a file's content.
///
/// # Errors
///
/// The file cannot be read.
pub fn file_hash(path: &Path) -> io::Result<String> {
    Ok(format!(
        "sha256:{}",
        hex(&Sha256::digest(std::fs::read(path)?))
    ))
}

/// `sha256:<hex>` of a byte string.
#[must_use]
pub fn bytes_hash(bytes: &[u8]) -> String {
    format!("sha256:{}", hex(&Sha256::digest(bytes)))
}

#[cfg(unix)]
fn executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn executable(_meta: &std::fs::Metadata) -> bool {
    false
}

/// Every file under `dir` as `(relative path with '/', executable)`, sorted, signature left out.
///
/// # Errors
///
/// An unreadable directory or a symbolic link.
pub fn files(dir: &Path) -> io::Result<Vec<(String, bool)>> {
    let mut out = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), String::new())];
    while let Some((path, rel)) = stack.pop() {
        for entry in std::fs::read_dir(&path)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            let meta = std::fs::symlink_metadata(entry.path())?;
            if meta.file_type().is_symlink() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("symbolic link `{rel}` in a plugin tree"),
                ));
            }
            if meta.is_dir() {
                stack.push((entry.path(), rel));
            } else if rel != SIGNATURE_FILE {
                out.push((rel, executable(&meta)));
            }
        }
    }
    out.sort();
    Ok(out)
}

/// The tree hash of `dir`.
///
/// # Errors
///
/// An unreadable file or a symbolic link.
pub fn tree_hash(dir: &Path) -> io::Result<String> {
    let mut hasher = Sha256::new();
    for (rel, exec) in files(dir)? {
        let content = Sha256::digest(std::fs::read(dir.join(&rel))?);
        hasher.update(rel.as_bytes());
        hasher.update([0, u8::from(exec), 0]);
        hasher.update(hex(&content).as_bytes());
        hasher.update(b"\n");
    }
    Ok(format!("sha256:{}", hex(&hasher.finalize())))
}
