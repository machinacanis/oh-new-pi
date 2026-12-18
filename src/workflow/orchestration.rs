use super::{
    Assignment, Check, Limits, checked, complete, design, live, management, prepare, reserve,
    run_wave, text,
};
use crate::{
    Result, commands,
    project::{Progress, Store},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Write},
    num::NonZeroUsize,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

#[derive(clap::Args)]
pub struct Orchestrate {
    /// Current project revision from plan. Authorizes all current tasks, including later waves.
    #[arg(long)]
    if_revision: u64,
    #[arg(long, default_value = "1")]
    parallel: NonZeroUsize,
    #[arg(long)]
    model: Option<String>,
    /// Build the initial graph from the project goal before dispatching.
    #[arg(long, requires = "scope")]
    design: bool,
    #[command(flatten)]
    planning: design::Design,
    /// Start a separate OMP Reviewer on each submitted candidate.
    #[arg(long)]
    review_model: Option<String>,
    /// Additional attempts per rejected task during this run.
    #[arg(long, requires = "review_model")]
    max_rework: Option<u32>,
    /// Reservation and deadline per management or review call.
    #[arg(long, default_value_t = 120)]
    role_seconds: u64,
    /// Also check the final integrated commit and advance Stable.
    #[arg(long)]
    release: bool,
    #[arg(long, requires = "release")]
    risk: Vec<String>,
    #[arg(long, hide = true)]
    omp_bridge: bool,
    #[command(flatten)]
    limits: Limits,
    #[command(flatten)]
    check: Check,
}

// One CLI invocation owns one host pipe. EOF revokes all its workers, even
// if the extension dies before it can forward individual cancel signals.
static HOST_GONE: AtomicBool = AtomicBool::new(false);

pub(super) fn connected() -> Result<()> {
    if HOST_GONE.load(Ordering::Acquire) {
        return Err("OMP host disconnected. Run onp recover".into());
    }
    Ok(())
}

pub(super) fn send(frame: &Value) -> Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, frame)?;
    writeln!(out)?;
    Ok(())
}

#[derive(Deserialize)]
struct Binding {
    attempt: String,
    agent: String,
    job: String,
}

pub(super) struct Bridge(mpsc::Receiver<String>);

impl Bridge {
    pub(super) fn open() -> Self {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in io::stdin()
                .lock()
                .lines()
                .map_while(std::result::Result::ok)
            {
                if tx.send(line).is_err() {
                    break;
                }
            }
            HOST_GONE.store(true, Ordering::Release);
        });
        Self(rx)
    }

    pub(super) fn register(&self, jobs: &[Assignment]) -> Result<()> {
        let wave = jobs
            .iter()
            .map(|j| json!({"task":j.id,"attempt":j.key}))
            .collect::<Vec<_>>();
        send(&json!({"wave":wave}))?;
        // Never hold the project lock while OMP registers its jobs.
        let reply = self
            .0
            .recv_timeout(Duration::from_secs(30))
            .map_err(|_| "OMP registration incomplete. Run onp recover")?;
        let bindings: Vec<Binding> = serde_json::from_str(&reply)?;
        if bindings.len() != jobs.len() {
            return Err("incomplete OMP wave registration".into());
        }
        let mut store = Store::open()?;
        for (job, b) in jobs.iter().zip(&bindings) {
            if job.key != b.attempt || b.agent.is_empty() || b.job.is_empty() {
                return Err("mismatched OMP attempt registration".into());
            }
            live(store.state.task(&job.id)?, &job.key)?;
        }
        connected()?;
        store.commit_many(
            "bind",
            jobs.iter()
                .zip(bindings)
                .map(|(j, b)| json!({"task":j.id,"attempt":j.key,"agent":b.agent,"job":b.job})),
        )
    }
}

pub(super) fn assign(
    mut store: Store,
    ids: &[String],
    model: Option<&str>,
    restore: bool,
    limits: Limits,
) -> Result<(Vec<Assignment>, Vec<PathBuf>)> {
    let jobs = ids
        .iter()
        .map(|id| {
            prepare(
                &mut store,
                id,
                model.unwrap_or("omp").into(),
                restore,
                limits,
            )
        })
        .collect::<Result<Vec<_>>>()?;
    let paths = reserve(store, &jobs, true)?;
    Ok((jobs, paths))
}

pub(super) fn drive(mut store: Store, options: Orchestrate) -> Result<()> {
    commands::refresh(&mut store, true)?;
    let since = options.if_revision;
    if store.state.revision != since {
        return Err("project changed since planning. Run onp plan again".into());
    }
    let check = &options.check;
    text(&check.reviewer)?;
    text(&check.environment)?;
    text(&check.command[0])?;
    if store.state.budget().2 != 0 {
        return Err("outstanding attempts. Run onp recover before orchestrating".into());
    }
    let model = options.model.as_deref();
    if let Some(reviewer) = &options.review_model {
        text(reviewer)?;
    }
    if options.role_seconds == 0 {
        return Err("role seconds must be positive".into());
    }
    let bridge = options.omp_bridge.then(Bridge::open);
    if options.design {
        if check.reviewer == model.unwrap_or("omp") {
            return Err("reviewer must differ from the workers".into());
        }
        (store, _) = design::build(store, &options.planning, model, options.role_seconds)?;
    } else if !options.planning.scope.is_empty() || options.planning.architect_model.is_some() {
        return Err("use --design to generate tasks with these planning options".into());
    }
    if store.state.tasks.is_empty() {
        return Err("no tasks to orchestrate".into());
    }
    if store.state.tasks.values().any(|t| match t.progress {
        Progress::Pending => check.reviewer == model.unwrap_or("omp"),
        Progress::Integrated if !options.release => false,
        _ => t
            .attempts
            .last()
            .is_some_and(|a| a.worker == check.reviewer),
    }) {
        return Err("reviewer must differ from the workers".into());
    }
    let mut retries = std::collections::BTreeMap::<String, u32>::new();
    loop {
        connected()?;
        let p = &store.state;
        // Resume from the last durable gate, including an accepted candidate whose merge failed.
        if let Some((id, t)) = p
            .tasks
            .iter()
            .find(|(_, t)| matches!(t.progress, Progress::Review | Progress::Accepted))
        {
            let action = if t.progress == Progress::Review {
                "accept"
            } else {
                "merge"
            };
            let id = id.clone();
            if action == "accept"
                && let Some(reviewer) = &options.review_model
            {
                let used = retries.entry(id.clone()).or_default();
                let retry = *used < options.max_rework.unwrap_or(0);
                let passed;
                (store, passed) = management::review(
                    store,
                    &id,
                    reviewer,
                    options.role_seconds,
                    &check.reviewer,
                    &options.limits,
                    retry,
                )?;
                if !passed {
                    if !retry {
                        return Err(format!("Reviewer rejected {id}. Rework limit reached. Inspect onp history {id} before resume").into());
                    }
                    *used += 1;
                    continue;
                }
            }
            (store, _) = checked(store, action, Some(id), check, &[])?;
            continue;
        }
        if p.tasks
            .values()
            .all(|t| t.done() && !t.claimed && t.paused.is_none())
        {
            if options.release {
                (store, _) = checked(store, "release", None, check, &options.risk)?;
            }
            return commands::compact(&store.state.summary(since)?);
        }
        let ids = p
            .plan(None, options.parallel.get())?
            .selected
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if ids.is_empty() {
            return Err("no ready work. Inspect onp brief for blockers or stale results".into());
        }
        let cursor = p.log.len();
        let (jobs, paths) = assign(store, &ids, model, false, options.limits)?;
        let wave = run_wave(&jobs, &paths, model, bridge.as_ref())?;
        if let Err(error) = complete(&wave) {
            commands::compact(&wave)?;
            return Err(error);
        }
        store = Store::open()?;
        commands::refresh(&mut store, true)?;
        // Only this wave's bookkeeping and live messages may advance the authorization.
        let events = store
            .state
            .log
            .get(cursor..)
            .ok_or("project history changed")?;
        if events.iter().any(|event| {
            let d = &event["detail"];
            !matches!(
                event["action"].as_str(),
                Some("start" | "bind" | "handoff" | "notify" | "checkpoint" | "submit")
            ) || !jobs
                .iter()
                .any(|j| d["attempt"] == j.key && d["task"] == j.id)
        }) {
            return Err("project changed during execution. Run onp plan again".into());
        }
    }
}
