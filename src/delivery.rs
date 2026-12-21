use crate::{Result, now_ms, source};
use std::{
    path::{Path, PathBuf},
    process::{self, Command},
};

pub fn in_workspace<'a>(command: &'a mut Command, root: &Path) -> &'a mut Command {
    // Hooks and parent tools can export paths that override Git's cwd discovery.
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_PREFIX",
    ] {
        command.env_remove(key);
    }
    command.current_dir(root)
}

fn git(root: &Path, args: &[&str]) -> Result<String> {
    let result = in_workspace(&mut Command::new("git"), root)
        .args(args)
        .output()?;
    if !result.status.success() {
        return Err(format!(
            "git {} failed: {}{}",
            args[0],
            String::from_utf8_lossy(&result.stderr),
            String::from_utf8_lossy(&result.stdout)
        )
        .into());
    }
    Ok(String::from_utf8(result.stdout)?
        .trim_end_matches('\n')
        .to_owned())
}

pub fn input_digest(root: &Path, commit: &str, files: &crate::project::Ids) -> Result<String> {
    let result = in_workspace(&mut Command::new("git"), root)
        .args([
            "--literal-pathspecs",
            "ls-tree",
            "-rz",
            "--full-tree",
            commit,
            "--",
        ])
        .args(files)
        .output()?;
    if !result.status.success() {
        return Err(String::from_utf8_lossy(&result.stderr).into_owned().into());
    }
    Ok(blake3::hash(&result.stdout).to_hex().to_string())
}

pub fn head(root: &Path) -> Result<Option<String>> {
    if !root.join(".git").try_exists()? {
        return Ok(None);
    }
    let result = in_workspace(&mut Command::new("git"), root)
        .args(["rev-parse", "--verify", "--quiet", "HEAD"])
        .output()?;
    match result.status.code() {
        Some(0) => Ok(Some(String::from_utf8(result.stdout)?.trim().into())),
        Some(1) => Ok(None),
        _ => Err(String::from_utf8_lossy(&result.stderr).into_owned().into()),
    }
}

pub fn verify_commit(root: &Path, sha: &str) -> Result<()> {
    if !matches!(sha.len(), 40 | 64)
        || !sha.bytes().all(|b| b.is_ascii_hexdigit())
        || git(root, &["cat-file", "-t", sha])? != "commit"
    {
        return Err(format!("missing or invalid commit {sha}").into());
    }
    Ok(())
}

pub fn checkout(root: &Path, key: &str, base: &str) -> Result<PathBuf> {
    verify_commit(root, base)?;
    if !source::valid_id(key) {
        return Err("invalid workspace key".into());
    }
    let path = root.join(crate::project::WORKTREES).join(key);
    if path.try_exists()? {
        return Err(format!("workspace already exists: {}", path.display()).into());
    }
    git(
        root,
        &[
            "worktree",
            "add",
            "--detach",
            path.to_str().ok_or("workspace path must be UTF-8")?,
            base,
        ],
    )?;
    Ok(path)
}

pub fn remove_unused(root: &Path, path: &Path) -> Result<()> {
    git(
        root,
        &[
            "worktree",
            "remove",
            path.to_str().ok_or("workspace path must be UTF-8")?,
        ],
    )?;
    Ok(())
}

pub fn unchanged(root: &Path) -> Result<bool> {
    Ok(git(root, &["status", "--porcelain", "--untracked-files=no"])?.is_empty())
}

pub fn snapshot(root: &Path, key: &str, base: &str, scope: &[String]) -> Result<String> {
    if !source::valid_id(key) {
        return Err("invalid attempt".into());
    }
    let work = root.join(crate::project::WORKTREES).join(key);
    if !work.join(".git").is_file() {
        return Err("missing worktree, recover from the last pinned checkpoint".into());
    }
    verify_commit(root, base)?;
    git(&work, &["add", "-A", "--", ":/", ":(exclude).omp/onp"])?;
    let changes = git(
        &work,
        &[
            "diff",
            "--cached",
            "--no-renames",
            "--name-only",
            "-z",
            base,
            "--",
        ],
    )?;
    for path in changes.split_terminator('\0') {
        if !source::safe_scope(path) || !scope.iter().any(|s| Path::new(path).starts_with(s)) {
            return Err(format!("{path} outside allowed scope for {key}").into());
        }
    }
    // Construct a single commit from the index, excluding any unreviewed intermediate history.
    let tree = git(&work, &["write-tree"])?;
    let sha = git(
        &work,
        &[
            "commit-tree",
            &tree,
            "-p",
            base,
            "-m",
            &format!("ONP candidate {key}"),
        ],
    )?;
    pin(root, &format!("{key}-{}-{sha}", now_ms()?), &sha)?;
    Ok(sha)
}

pub fn pin(root: &Path, key: &str, sha: &str) -> Result<()> {
    if !source::valid_id(key) {
        return Err("invalid checkpoint name".into());
    }
    verify_commit(root, sha)?;
    let reference = format!("refs/onp/{key}");
    git(root, &["update-ref", &reference, sha, ""])?;
    Ok(())
}

pub fn merge(root: &Path, base: &str, candidate: &str) -> Result<String> {
    verify_commit(root, base)?;
    verify_commit(root, candidate)?;
    let tree = git(root, &["merge-tree", "--write-tree", base, candidate])?;
    git(
        root,
        &[
            "commit-tree",
            &tree,
            "-p",
            base,
            "-p",
            candidate,
            "-m",
            "ONP integration",
        ],
    )
}

pub fn inspect<T>(root: &Path, sha: &str, action: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = checkout(
        root,
        &format!(
            "inspect-{}-{}-{}",
            now_ms()?,
            process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ),
        sha,
    )?;
    let result = action(&dir);
    git(
        root,
        &["worktree", "remove", "--force", dir.to_str().unwrap()],
    )?;
    result
}
