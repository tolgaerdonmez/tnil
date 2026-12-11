//! The program a process plugin's command runs under, pinned per machine.
//!
//! A manifest command such as `["python3", "-I", "-u", "plugin.py"]` names its first program by
//! name, so whatever `python3` is first on `PATH` would run the plugin's pinned code. Installing
//! the plugin therefore records the program's resolved path - and, for the interpreters below,
//! its `--version` - and the host runs that path and checks the version before every start.
//!
//! [`harden`] adds the flags every plugin process runs with: Python's isolated mode without
//! bytecode (`-I -B`) and Bun without auto-install (`--no-install`).

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// How long `--version` may take.
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);

/// A resolved program and, for a known interpreter, its version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Interpreter {
    /// The command's first element, as the manifest names it.
    pub command: String,
    /// The program's canonical path.
    pub path: PathBuf,
    /// The first line of `--version`, for Python, Bun, Node and Deno.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

fn file_name(program: &str) -> &str {
    Path::new(program)
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or(program)
}

fn is_python(program: &str) -> bool {
    let name = file_name(program);
    name == "python"
        || name == "python3"
        || name
            .strip_prefix("python3.")
            .is_some_and(|minor| !minor.is_empty() && minor.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether `program`'s version is pinned: Python, Bun, Node and Deno.
#[must_use]
pub fn versioned(program: &str) -> bool {
    is_python(program) || matches!(file_name(program), "bun" | "node" | "deno")
}

/// Whether the manifest's first program is looked up on `PATH` (not `./` inside the plugin).
#[must_use]
pub fn external(program: &str) -> bool {
    !program.is_empty() && !program.starts_with("./")
}

/// `command` with the flags every plugin runs with added where missing: `-I -B` right after a
/// Python program, `--no-install` right after `bun`.
#[must_use]
pub fn harden(command: &[String]) -> Vec<String> {
    let Some((program, args)) = command.split_first() else {
        return Vec::new();
    };
    let mut add: Vec<&str> = Vec::new();
    // Flags count only before the script (Python) or subcommand (Bun) they apply to.
    let leading: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .take_while(|a| a.starts_with('-'))
        .collect();
    if is_python(program) {
        let has = |flag: char| {
            leading
                .iter()
                .any(|a| !a.starts_with("--") && a[1..].contains(flag))
        };
        if !has('I') {
            add.push("-I");
        }
        if !has('B') {
            add.push("-B");
        }
    } else if file_name(program) == "bun" && !leading.contains(&"--no-install") {
        add.push("--no-install");
    }
    std::iter::once(program.clone())
        .chain(add.into_iter().map(str::to_owned))
        .chain(args.iter().cloned())
        .collect()
}

/// Finds `program` (a name looked up on `path_var`, or a path as is) and canonicalizes it.
///
/// # Errors
///
/// The program is not found or not executable.
pub fn locate(program: &str, path_var: Option<&OsStr>) -> std::io::Result<PathBuf> {
    let not_found = || {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("`{program}` is not on PATH"),
        )
    };
    if Path::new(program).is_absolute() {
        return std::fs::canonicalize(program);
    }
    if program.contains('/') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "`{program}` must be `./…` inside the plugin, a name on PATH or an absolute path"
            ),
        ));
    }
    let path_var = path_var.ok_or_else(not_found)?;
    for dir in std::env::split_paths(path_var) {
        let candidate = dir.join(program);
        if is_executable(&candidate) {
            return std::fs::canonicalize(candidate);
        }
    }
    Err(not_found())
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// The first non-empty line `path --version` prints (standard output, else standard error).
///
/// # Errors
///
/// The program cannot run, fails, prints nothing or takes longer than 5 s.
pub async fn version(path: &Path) -> std::io::Result<String> {
    let child = tokio::process::Command::new(path)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let out = tokio::time::timeout(VERSION_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("`{} --version` did not finish", path.display()),
            )
        })??;
    let first = |bytes: &[u8]| {
        String::from_utf8_lossy(bytes)
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .map(str::to_owned)
    };
    if !out.status.success() {
        return Err(std::io::Error::other(format!(
            "`{} --version` failed ({})",
            path.display(),
            out.status
        )));
    }
    first(&out.stdout)
        .or_else(|| first(&out.stderr))
        .ok_or_else(|| {
            std::io::Error::other(format!("`{} --version` printed nothing", path.display()))
        })
}

/// Resolves the manifest command's first program: its path, and its version when pinned.
/// `None` when the program lives inside the plugin (`./…`).
///
/// # Errors
///
/// The program is not found, or its version cannot be read.
pub async fn resolve(
    command: &[String],
    path_var: Option<&OsStr>,
) -> std::io::Result<Option<Interpreter>> {
    let Some(program) = command.first().filter(|p| external(p)) else {
        return Ok(None);
    };
    let path = locate(program, path_var)?;
    let version = if versioned(program) {
        Some(version(&path).await?)
    } else {
        None
    };
    Ok(Some(Interpreter {
        command: program.clone(),
        path,
        version,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn python_gets_isolated_mode_without_bytecode() {
        assert_eq!(
            harden(&v(&["python3", "-u", "plugin.py"])),
            v(&["python3", "-I", "-B", "-u", "plugin.py"])
        );
        assert_eq!(
            harden(&v(&["/usr/bin/python3.12", "plugin.py", "-I"])),
            v(&["/usr/bin/python3.12", "-I", "-B", "plugin.py", "-I"])
        );
    }

    #[test]
    fn present_flags_are_kept_as_they_are() {
        let cmd = v(&["python3", "-I", "-B", "-u", "plugin.py"]);
        assert_eq!(harden(&cmd), cmd);
        let combined = v(&["python", "-IBu", "plugin.py"]);
        assert_eq!(harden(&combined), combined);
        let bun = v(&["bun", "--no-install", "run", "plugin.ts"]);
        assert_eq!(harden(&bun), bun);
    }

    #[test]
    fn bun_gets_no_install_and_other_programs_nothing() {
        assert_eq!(
            harden(&v(&["bun", "run", "plugin.ts"])),
            v(&["bun", "--no-install", "run", "plugin.ts"])
        );
        let node = v(&["node", "plugin.js"]);
        assert_eq!(harden(&node), node);
        let own = v(&["./plugin", "--flag"]);
        assert_eq!(harden(&own), own);
        assert!(!is_python("python3.x"));
        assert!(!is_python("pythonista"));
    }

    #[test]
    fn locate_follows_path_order_and_reads_the_version() {
        let tmp = tempfile::tempdir().unwrap();
        let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
        for (dir, out) in [(&a, "Python 9.9.1"), (&b, "Python 0.0.1")] {
            std::fs::create_dir_all(dir).unwrap();
            let file = dir.join("python3");
            std::fs::write(&file, format!("#!/bin/sh\necho '{out}'\n")).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let path = std::env::join_paths([&a, &b]).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let found = rt
            .block_on(resolve(&v(&["python3", "x.py"]), Some(&path)))
            .unwrap()
            .unwrap();
        assert_eq!(
            found.path,
            std::fs::canonicalize(a.join("python3")).unwrap()
        );
        assert_eq!(found.version.as_deref(), Some("Python 9.9.1"));
        assert!(
            rt.block_on(resolve(&v(&["./own"],), Some(&path)))
                .unwrap()
                .is_none()
        );
        assert!(locate("nothing-like-this", Some(&path)).is_err());
        assert!(locate("bin/python3", Some(&path)).is_err());
    }
}
