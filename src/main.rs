mod agent;
mod commands;
mod context;
mod delivery;
mod knowledge;
mod mapping;
mod organization;
mod project;
mod report;
mod route;
mod schedule;
mod selection;
mod skills;
mod source;
mod web;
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
const HUB: &str = include_str!("../omp/hub.ts");
const PANEL: &str = include_str!("../omp/panel.ts");
const MODELS: &str = include_str!("../omp/models.ts");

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
    /// Launch the local OMP workbench in a browser (Unix, requires Bun).
    Web {
        /// Prefer WebGL2 over the default DOM renderer.
        #[arg(long)]
        webgl: bool,
        #[arg(last = true)]
        omp_args: Vec<OsString>,
    },
    #[command(hide = true)]
    Agent {
        #[arg(long)]
        confirmed: bool,
        #[arg(long)]
        changes: bool,
        #[arg(last = true)]
        args: Vec<String>,
    },
    #[command(hide = true)]
    WebState,
    #[command(hide = true)]
    WebCheck {
        task: String,
        attempt: String,
        revision: Option<u64>,
    },
    /// List runs, newest first.
    List,
    /// Save a project feedback JSON file. With a run ID, print that run's totals.
    Report { id: Option<RunId> },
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

// A command inherited from a closed session must not revive its authority.
fn require_host() -> Result<()> {
    let missing = "This command requires an active OMP session. Start onp and use /onp.";
    let events = env::var_os("ONP_EVENTS").ok_or(missing)?;
    let file = File::open(events).map_err(|_| missing)?;
    match file.try_lock_shared() {
        Err(std::fs::TryLockError::WouldBlock) => Ok(()),
        Err(std::fs::TryLockError::Error(e)) => Err(e.into()),
        Ok(()) => Err(missing.into()),
    }
}

fn model_dir() -> Result<PathBuf> {
    let config = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::home_dir().map(|home| home.join(".config")))
        .ok_or("cannot locate user configuration")?;
    Ok(config.join("onp/models"))
}

#[derive(serde::Deserialize)]
struct ModelRoutes {
    current: Option<String>,
    routes: std::collections::BTreeMap<String, Option<String>>,
    #[serde(default)]
    available: std::collections::BTreeSet<String>,
    #[serde(default)]
    efforts: std::collections::BTreeMap<String, Vec<String>>,
    #[serde(default, rename = "workerCandidates")]
    worker_candidates: Vec<selection::Candidate>,
    #[serde(default, rename = "leadCandidates")]
    lead_candidates: Vec<selection::Candidate>,
}

impl ModelRoutes {
    fn supports(&self, route: &str) -> bool {
        self.available.contains(route)
            || route.rsplit_once(':').is_some_and(|(model, effort)| {
                self.available.contains(model)
                    && self
                        .efforts
                        .get(model)
                        .is_some_and(|levels| levels.iter().any(|s| s == effort))
            })
    }

    fn check_lead_model(&self, model: &str) -> Result<()> {
        if !self.supports(model)
            || (self.routes.contains_key("lead")
                && !self
                    .lead_candidates
                    .iter()
                    .any(|candidate| candidate.id == model))
        {
            return Err(format!(
                "{model} is unavailable or outside the assigned Lead tier. Check /onp model"
            )
            .into());
        }
        Ok(())
    }

    fn load() -> Result<Self> {
        let path = PathBuf::from(env::var_os("ONP_EVENTS").ok_or("missing OMP session")?)
            .with_file_name("routes.json");
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }

    fn select<'a>(
        &'a self,
        role: skills::Role,
        explicit: Option<&'a str>,
        default: Option<&'a str>,
    ) -> Result<Option<&'a str>> {
        let name = role.name();
        let route = if explicit.is_some() {
            explicit
        } else {
            match self.routes.get(&name) {
                Some(id) => id.as_deref(),
                None if matches!(role, skills::Role::Reviewer) => return Ok(None),
                None => default.or(self.current.as_deref()),
            }
        };
        if let Some(id) = route {
            // Keep legacy unqualified overrides. Never let OMP clamp an explicit effort.
            if !id.contains(':') || self.supports(id) {
                return Ok(Some(id));
            }
        }
        Err(format!("no available model for {name}. Check /onp model").into())
    }
}

// Only managed invocations use ONP routes. Interactive OMP arguments pass through verbatim.
fn managed_effort(args: &[OsString]) -> Result<Option<(usize, &str, &str)>> {
    let index = args
        .iter()
        .position(|arg| arg == "--model")
        .ok_or("missing managed model")?
        + 1;
    let route = args[index].to_str().ok_or("invalid model id")?;
    let Some((model, effort)) = route.rsplit_once(':') else {
        return Ok(None);
    };
    let routes = ModelRoutes::load()?;
    if routes.available.contains(route) {
        return Ok(None); // A literal catalog ID (for example, a tagged local model).
    }
    if !routes.supports(route) {
        return Err(format!("unavailable model or effort: {route}. Check /onp model").into());
    }
    Ok(Some((index, model, effort)))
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
    Web {
        webgl: bool,
    },
    Worker(&'a Path, &'a str, &'a str, &'a mut selection::Execution),
    Consultation {
        id: &'a str,
        dir: &'a Path,
        reply: &'a Path,
        execution: &'a mut selection::Execution,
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
    // Enforce the ceiling before extension loading, even if OMP cannot load our hook.
    let mut restricted = Vec::new();
    let forwarded = if matches!(mode, Mode::Auto) {
        let mut args = forwarded.iter();
        while let Some(arg) = args.next() {
            match arg.to_str().unwrap_or_default() {
                "--tools" => {
                    args.next().ok_or("--tools needs a value")?;
                }
                "--no-extensions" | "--no-lsp" | "--no-context-files" | "--no-rules"
                | "--no-skills" => {}
                s if s.starts_with("--tools=") || s.starts_with("--only-mcp=") => {}
                "-e" | "--extension" | "--extensions" | "--only-mcp" => {
                    return Err("custom executable extensions are unavailable in ONP".into());
                }
                s if s.starts_with("--extension=") || s.starts_with("-e=") => {
                    return Err("custom executable extensions are unavailable in ONP".into());
                }
                _ => restricted.push(arg.clone()),
            }
        }
        restricted.as_slice()
    } else {
        forwarded
    };
    let web_run = matches!(invocation, Invocation::Web { .. });
    let interactive = web_run || matches!(invocation, Invocation::Interactive);
    let requested = if interactive {
        None
    } else {
        managed_effort(forwarded)?
    };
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
    let gate = dir.join("gate.ts");
    fs::write(&gate, include_str!("../omp/gate.ts"))?;
    let hub = dir.join("hub.ts");
    fs::write(&hub, HUB)?;
    let panel = dir.join("panel.ts");
    fs::write(&panel, PANEL)?;
    let models = dir.join("models.ts");
    fs::write(&models, MODELS)?;
    let lease = File::create_new(&events)?;
    // Metrics-only OMP is not an ONP control host.
    if matches!(mode, Mode::Auto) {
        lease.lock()?;
    }
    let run = Run {
        mode,
        started,
        version: env!("CARGO_PKG_VERSION").into(),
    };
    fs::write(dir.join("run.json"), serde_json::to_vec(&run)?)?;
    fs::write(dir.join("role"), role.name())?;
    eprintln!("onp run {id} ({mode})");
    let clock = Instant::now();
    let mut command = match invocation {
        Invocation::Web { webgl } => web::launch(&dir, webgl)?,
        _ => Command::new("omp"),
    };
    let explicit_cwd = forwarded.iter().enumerate().find_map(|(i, arg)| {
        if arg == "--cwd" {
            forwarded.get(i + 1).map(Path::new)
        } else {
            arg.to_str()?.strip_prefix("--cwd=").map(Path::new)
        }
    });
    let cwd = env::current_dir()?;
    if explicit_cwd.is_none() {
        command.arg("--cwd").arg(match invocation {
            Invocation::Interactive | Invocation::Web { .. } => cwd.as_path(),
            Invocation::Worker(dir, ..) | Invocation::Consultation { dir, .. } => dir,
        });
    }
    if interactive && let Err(error) = report::session(&dir, explicit_cwd.unwrap_or(&cwd)) {
        eprintln!("onp: session telemetry not linked: {error}");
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
        .env_remove("ONP_REQUESTED_EFFORT");
    if matches!(mode, Mode::Auto) {
        let workspace_bound =
            matches!(role, skills::Role::Worker) && project::workspace()?.is_some();
        command.args([
            "--no-extensions",
            "--no-lsp",
            "--no-rules",
            "--no-skills",
            "--no-context-files",
            "--only-mcp=onp-none",
            "--tools",
            if matches!(invocation, Invocation::Consultation { .. }) {
                "read,grep,glob"
            } else if matches!(invocation, Invocation::Worker(..)) || workspace_bound {
                "onp"
            } else {
                "read,grep,glob,onp"
            },
        ]);
    }
    if let Some((index, model, effort)) = requested {
        command
            .args(&forwarded[..index])
            .arg(model)
            .args(["--thinking", effort])
            .args(&forwarded[index + 1..])
            .env("ONP_REQUESTED_EFFORT", effort);
    } else {
        command.args(forwarded);
    }
    let expected = requested.map(|(_, model, effort)| (model, effort));
    let mut verified = true;
    command
        .env("ONP_BIN", binary)
        .env("ONP_MODEL_DIR", model_dir()?)
        .env("ONP_ROLE", role.name())
        .env("ONP_EVENTS", &events)
        .env("ONP_MODE", mode.to_string());
    command
        .env_remove("ONP_WORKER")
        .env_remove("ONP_REPLY")
        .env_remove("ONP_HUB")
        .env_remove("ONP_CHANNEL");
    let child: Result<_> = match invocation {
        Invocation::Worker(dir, task, attempt, execution) => {
            delivery::in_workspace(&mut command, dir)
                .env("ONP_WORKER", attempt)
                .stdin(process::Stdio::null())
                .stdout(process::Stdio::from(std::io::stderr()));
            let status = workflow::supervise(&mut command, task, attempt, &events);
            verified = execution.observe(&events, expected);
            status
        }
        Invocation::Consultation {
            id,
            dir,
            reply,
            execution,
            revision,
            deadline,
        } => {
            delivery::in_workspace(&mut command, dir)
                .env("ONP_REPLY", reply)
                .stdin(process::Stdio::null())
                .stdout(process::Stdio::null());
            let status =
                workflow::supervise_consultation(&mut command, id, revision, deadline, &events);
            verified = execution.observe(&events, expected);
            status
        }
        Invocation::Interactive | Invocation::Web { .. } => command.status().map_err(Into::into),
    };
    drop(lease);
    let elapsed_ms = clock.elapsed().as_millis() as u64;
    let exit = match &child {
        Ok(status) if status.success() && !verified => 1,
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
    fs::remove_file(gate)?;
    fs::remove_file(hub)?;
    fs::remove_file(panel)?;
    fs::remove_file(models)?;
    if web_run {
        fs::remove_dir_all(dir.join("web"))?;
    }
    let executable = if web_run {
        "bun (required for onp web)"
    } else {
        "omp"
    };
    child.map_err(|e| format!("could not start {executable}: {e}"))?;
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
    if !matches!(command, Cli::Run { .. } | Cli::Web { .. }) {
        require_host()?;
    }
    if let Cli::Agent {
        args,
        confirmed,
        changes,
    } = command
    {
        agent::invoke(args, confirmed, changes)?;
        return Ok(0);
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
    if workspace.is_some()
        && matches!(
            command,
            Cli::Web { .. } | Cli::WebState | Cli::WebCheck { .. }
        )
    {
        return Err("web commands require the project workspace".into());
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
        Cli::Project(_) | Cli::Skill { .. } | Cli::Agent { .. } => unreachable!(),
        Cli::Web { webgl, omp_args } => {
            if omp_args.iter().any(|a| {
                matches!(
                    a.to_str().and_then(|s| s.split('=').next()),
                    Some(
                        "--cwd" | "--profile" | "--no-session" | "--mode" | "-p" | "--print" | "--"
                    )
                )
            }) {
                return Err("onp web needs an interactive, saved session in the current workspace and default profile".into());
            }
            return run(
                &root,
                Mode::Auto,
                skills::Role::Director,
                &omp_args,
                Invocation::Web { webgl },
            );
        }
        Cli::WebState => web::state()?,
        Cli::WebCheck {
            task,
            attempt,
            revision,
        } => web::check(&task, &attempt, revision)?,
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
        Cli::Report { id: Some(id) } => report::load(&locate(&id)?)?.print(&id.0),
        Cli::Report { id: None } => {
            if workspace.is_some() {
                return Err("project reports require the project workspace".into());
            }
            selection::manager()?;
            let path = report::save_project(project::Store::open()?, &root)?;
            println!("{}", path.display());
        }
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
