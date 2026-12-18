mod commands;
mod context;
mod delivery;
mod project;
mod report;
mod schedule;
mod skills;
mod source;
mod workflow;

use clap::Parser;
use report::{Feedback, Mode, Outcome, Run};
use serde::Serialize;
use std::env;
use std::error::Error;
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{self, Command, ExitCode};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const PLUGIN: &str = include_str!("../omp/onp.ts");
const PANEL: &str = include_str!("../omp/panel.ts");

#[derive(Parser)]
#[command(
    version,
    about,
    after_help = "Run onp with no arguments to talk to the Director."
)]
struct Arguments {
    /// Only act on the displayed project revision.
    #[arg(long)]
    at_revision: Option<u64>,
    #[command(subcommand)]
    command: Option<Cli>,
}

#[derive(clap::Subcommand)]
enum Cli {
    #[command(flatten)]
    Project(commands::ProjectCommand),
    /// List bundled Skills or print the guidance for a role, core or graph.
    Skill { topic: Option<String> },
    /// Launch OMP with the bundled extension. Use -- to forward OMP arguments.
    Run {
        /// Collect metrics without asking the Director to choose a workflow.
        #[arg(long)]
        observe: bool,
        /// Select the main session's ONP role. Defaults to director.
        #[arg(long, value_enum, conflicts_with = "observe")]
        role: Option<skills::Role>,
        #[arg(last = true)]
        omp_args: Vec<OsString>,
    },
    /// List runs, newest first.
    List,
    /// Show local totals and workflow decisions.
    Report { id: RunId },
    /// Append a human assessment. Notes stay local.
    Feedback {
        id: RunId,
        verdict: Feedback,
        note: Option<String>,
    },
    /// Write a JSON summary with anonymous actor and model numbers to stdout.
    Export { id: RunId },
}

#[derive(Clone)]
struct RunId(String);

impl std::str::FromStr for RunId {
    type Err = &'static str;
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        valid_id(value)
            .then(|| Self(value.into()))
            .ok_or("expected a run ID from onp list")
    }
}

type Result<T, E = Box<dyn Error>> = std::result::Result<T, E>;

fn now_ms() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn runs() -> Result<PathBuf> {
    let base = match env::var_os("XDG_STATE_HOME").map(PathBuf::from) {
        Some(path) if path.is_absolute() => path,
        _ => env::home_dir()
            .ok_or("cannot locate home directory")?
            .join(".local/state"),
    };
    Ok(base.join("onp/runs"))
}

fn valid_id(id: &str) -> bool {
    id.split_once('-').is_some_and(|(time, pid)| {
        [time, pid]
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
    })
}

fn append(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    File::options()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(&line)?;
    Ok(())
}

enum Invocation<'a> {
    Interactive,
    Worker(&'a Path, &'a str, &'a str),
    Consultation {
        dir: &'a Path,
        reply: &'a Path,
        revision: u64,
        deadline: u64,
    },
}

fn run(
    root: &Path,
    mode: Mode,
    role: skills::Role,
    forwarded: &[OsString],
    invocation: Invocation<'_>,
) -> Result<u8> {
    if forwarded.iter().any(|arg| arg == "--no-tools") {
        return Err("OMP --no-tools disables the ONP extension".into());
    }
    let started = now_ms()?;
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(root)?;
    builder.recursive(false);
    // Concurrent workers in this process may start within the same millisecond.
    let mut stamp = started;
    let (id, dir) = loop {
        let id = format!("{stamp}-{}", process::id());
        let dir = root.join(&id);
        match builder.create(&dir) {
            Ok(()) => break (id, dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => stamp += 1,
            Err(e) => return Err(e.into()),
        }
    };
    let plugin = dir.join("onp.ts");
    let events = dir.join("events.jsonl");
    fs::write(&plugin, PLUGIN)?;
    let panel = dir.join("panel.ts");
    fs::write(&panel, PANEL)?;
    File::create_new(&events)?;
    let run = Run {
        mode,
        started,
        version: env!("CARGO_PKG_VERSION").into(),
    };
    fs::write(dir.join("run.json"), serde_json::to_vec(&run)?)?;
    eprintln!("onp run {id} ({mode})");
    let clock = Instant::now();
    let mut command = Command::new("omp");
    if !forwarded
        .iter()
        .any(|arg| arg == "--cwd" || arg.as_encoded_bytes().starts_with(b"--cwd="))
    {
        let cwd = env::current_dir()?;
        command.arg("--cwd").arg(match invocation {
            Invocation::Interactive => cwd.as_path(),
            Invocation::Worker(dir, ..) | Invocation::Consultation { dir, .. } => dir,
        });
    }
    let binary = env::current_exe()?;
    if matches!(mode, Mode::Auto) {
        let path = env::var_os("PATH").unwrap_or_default();
        let bin_dir = binary
            .parent()
            .ok_or("cannot locate onp binary directory")?;
        command.env(
            "PATH",
            env::join_paths(std::iter::once(bin_dir.to_owned()).chain(env::split_paths(&path)))?,
        );
    }
    command
        .arg("-e")
        .arg(&plugin)
        .args(forwarded)
        .env("ONP_BIN", binary)
        .env("ONP_ROLE", role.name())
        .env("ONP_EVENTS", &events)
        .env("ONP_MODE", mode.to_string());
    command.env_remove("ONP_WORKER").env_remove("ONP_REPLY");
    let child: Result<_> = match invocation {
        Invocation::Worker(dir, task, attempt) => {
            delivery::in_workspace(&mut command, dir)
                .env("ONP_WORKER", attempt)
                .stdin(process::Stdio::null())
                .stdout(process::Stdio::from(std::io::stderr()));
            workflow::supervise(&mut command, task, attempt)
        }
        Invocation::Consultation {
            dir,
            reply,
            revision,
            deadline,
        } => {
            delivery::in_workspace(&mut command, dir)
                .env("ONP_REPLY", reply)
                .stdin(process::Stdio::null())
                .stdout(process::Stdio::null());
            workflow::supervise_consultation(&mut command, revision, deadline)
        }
        Invocation::Interactive => command.status().map_err(Into::into),
    };
    let elapsed_ms = clock.elapsed().as_millis() as u64;
    let exit = match &child {
        Ok(status) => status.code().unwrap_or_else(|| {
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                if let Some(signal) = status.signal() {
                    return 128 + signal;
                }
            }
            1
        }),
        Err(_) => 127,
    };
    fs::write(
        dir.join("outcome.json"),
        serde_json::to_vec(&Outcome { exit, elapsed_ms })?,
    )?;
    fs::remove_file(plugin)?;
    fs::remove_file(panel)?;
    child.map_err(|e| format!("could not start omp: {e}"))?;
    if events.metadata()?.len() == 0 {
        eprintln!("onp: no extension events recorded. Check OMP extension loading.");
        if exit == 0 {
            return Ok(1);
        }
    }
    Ok(exit as u8)
}

fn list(root: &Path) -> Result<()> {
    if !root.try_exists()? {
        return Ok(());
    }
    let mut ids = Vec::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if entry.file_type()?.is_dir()
            && let Ok(id) = entry.file_name().into_string()
            && valid_id(&id)
        {
            ids.push(id);
        }
    }
    ids.sort_unstable();
    for id in ids.iter().rev() {
        match report::overview(&root.join(id)) {
            Ok(line) => println!("{id}  {line}"),
            Err(err) => eprintln!("{id}  unreadable: {err}"),
        }
    }
    Ok(())
}

fn cli() -> Result<u8> {
    let Arguments {
        command,
        at_revision,
    } = Arguments::parse();
    let command = command.unwrap_or(Cli::Run {
        observe: false,
        role: None,
        omp_args: Vec::new(),
    });
    if at_revision.is_some() && !matches!(command, Cli::Project(_)) {
        return Err("--at-revision requires a project command".into());
    }
    if let Cli::Skill { topic } = command {
        skills::show(topic.as_deref())?;
        return Ok(0);
    }
    let workspace = project::workspace()?;
    if let Cli::Project(action) = command {
        if let Some((root, attempt)) = workspace {
            if at_revision.is_some() {
                return Err("--at-revision requires the project workspace".into());
            }
            commands::execute_worker(action, root, &attempt)?;
        } else {
            commands::execute(action, at_revision)?;
        }
        return Ok(0);
    }
    if env::var_os("ONP_WORKER").is_some() {
        return Err("managed workers can only use their assigned project commands".into());
    }
    let root = runs()?;
    let locate = |id: &RunId| -> Result<PathBuf> {
        let dir = root.join(&id.0);
        if !dir.join("run.json").try_exists()? {
            return Err(format!("unknown run {}", id.0).into());
        }
        Ok(dir)
    };
    match command {
        Cli::Project(_) | Cli::Skill { .. } => unreachable!(),
        Cli::Run {
            observe,
            role,
            omp_args,
        } => {
            let mode = if observe { Mode::Observe } else { Mode::Auto };
            let role = if workspace.is_some() {
                skills::Role::Worker
            } else {
                role.unwrap_or(skills::Role::Director)
            };
            return run(&root, mode, role, &omp_args, Invocation::Interactive);
        }
        Cli::List => list(&root)?,
        Cli::Feedback { id, verdict, note } => {
            let entry = serde_json::json!({"at":now_ms()?, "verdict":verdict, "note":note});
            append(&locate(&id)?.join("feedback.jsonl"), &entry)?;
            println!("{}  {verdict}", id.0);
        }
        Cli::Export { id } => {
            serde_json::to_writer_pretty(std::io::stdout().lock(), &report::load(&locate(&id)?)?)?;
            println!();
        }
        Cli::Report { id } => report::load(&locate(&id)?)?.print(&id.0),
    }
    Ok(0)
}

fn main() -> ExitCode {
    match cli() {
        Ok(code) => ExitCode::from(code),
        Err(err) => {
            eprintln!("onp: {err}");
            ExitCode::FAILURE
        }
    }
}
