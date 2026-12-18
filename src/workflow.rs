use crate::{
    Result,
    commands::{self, print},
    context::Limits,
    delivery, now_ms,
    project::{Attempt, Ids, Progress, Store, Task},
    source,
};
use clap::Subcommand;
mod design;
mod management;
use management::consult;
pub(crate) use management::supervise_consultation;
mod orchestration;
use orchestration::{Bridge, Orchestrate};
use serde_json::{Value, json};
use std::{
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
    time::{Duration, Instant},
};

#[derive(Subcommand)]
pub enum Execution {
    /// Adopt the first Git HEAD after initializing an empty project.
    Baseline,
    /// Set the cumulative agent time and concurrent attempts.
    Budget {
        #[arg(long)]
        seconds: Option<u64>,
        #[arg(long)]
        slots: Option<usize>,
    },
    /// Reserve a task and create its detached workspace.
    Start {
        id: String,
        worker: String,
        #[arg(long)]
        from_checkpoint: bool,
        #[command(flatten)]
        limits: Limits,
    },
    /// Run a specified task or a compatible wave of ready tasks.
    Dispatch {
        id: Option<String>,
        /// Explicitly authorize up to N concurrent workers for this wave.
        #[arg(long, conflicts_with_all = ["id", "from_checkpoint"])]
        parallel: Option<std::num::NonZeroUsize>,
        #[arg(long, conflicts_with = "id")]
        domain: Option<String>,
        /// Refuse to dispatch if the project changed since planning.
        #[arg(long)]
        if_revision: Option<u64>,
        #[arg(long, hide = true, requires_all = ["parallel", "if_revision"])]
        omp_bridge: bool,
        #[arg(long)]
        model: Option<String>,
        #[arg(long)]
        from_checkpoint: bool,
        #[command(flatten)]
        limits: Limits,
    },
    /// Ask the Architect, domain leads and Director to build an initial task graph.
    Design {
        #[arg(long)]
        if_revision: u64,
        #[arg(long)]
        model: Option<String>,
        #[arg(long, default_value_t = 120)]
        role_seconds: u64,
        #[command(flatten)]
        options: design::Design,
        #[arg(long, hide = true)]
        omp_bridge: bool,
    },
    /// Settle a stranded management role after confirming its process has stopped.
    ReturnRole {
        id: String,
        #[arg(long)]
        stopped: bool,
    },
    /// Run project waves and independent checks through integration, optionally releasing Stable.
    Orchestrate(Box<Orchestrate>),
    /// Preserve current work. Both IDs can be omitted in the assigned worktree.
    Checkpoint {
        #[arg(requires = "attempt")]
        id: Option<String>,
        attempt: Option<String>,
    },
    /// Hand in this attempt for review and settle its reservation.
    Submit {
        id: String,
        attempt: String,
    },
    /// Return execution rights after confirming external operations have stopped.
    Return {
        id: String,
        attempt: String,
        reason: String,
        #[arg(long)]
        stopped: bool,
    },
    /// Suspend submissions and wait for the local dispatch worker to exit.
    Pause {
        id: String,
        reason: String,
        /// Only revoke this live attempt, never its successor.
        #[arg(long)]
        attempt: Option<String>,
    },
    Resume {
        id: String,
    },
    /// Reserve the task for the user and wait for the local dispatch worker to exit.
    Claim {
        id: String,
    },
    /// Give back user control. With --complete, submit the held workspace.
    Handback {
        id: String,
        #[arg(long)]
        complete: bool,
        #[arg(long)]
        stopped: bool,
    },
    /// Request rework and invalidate dependent tasks without losing history.
    Reopen {
        id: String,
        reason: String,
    },
    /// Reject a submitted result with a concrete counterexample.
    Reject {
        id: String,
        reason: String,
    },
    /// Check the submitted commit in a clean worktree.
    Accept {
        id: String,
        #[command(flatten)]
        check: Check,
    },
    /// Merge the accepted task and check the resulting tree before promotion.
    Merge {
        id: String,
        #[command(flatten)]
        check: Check,
    },
    /// Reassess a stale integrated task on the current integration tree.
    Recheck {
        id: String,
        #[command(flatten)]
        check: Check,
    },
    /// Check the complete integration commit and record a stable delivery.
    Release {
        #[command(flatten)]
        check: Check,
        #[arg(long)]
        risk: Vec<String>,
    },
    /// Preview marker removal or export into a new directory.
    Clean {
        #[arg(long, required_unless_present = "to", conflicts_with = "to")]
        dry_run: bool,
        #[arg(long)]
        to: Option<PathBuf>,
        #[arg(long, conflicts_with = "integration")]
        stable: bool,
        #[arg(long)]
        integration: bool,
    },
}

#[derive(clap::Args)]
pub struct Check {
    #[arg(long)]
    reviewer: String,
    #[arg(long)]
    environment: String,
    /// Explicit executable and arguments, without an implicit shell.
    #[arg(last=true,required=true,num_args=1..)]
    command: Vec<String>,
}

fn record(mut store: Store, event: &str, detail: Value) -> Result<()> {
    store.commit(event, detail.clone())?;
    print(&detail)
}

fn text(value: &str) -> Result<()> {
    if value.trim().is_empty() {
        return Err("expected nonempty text".into());
    }
    Ok(())
}

fn task_mut<'a>(store: &'a mut Store, id: &str) -> Result<&'a mut Task> {
    store
        .state
        .tasks
        .get_mut(id)
        .ok_or_else(|| format!("unknown task {id}").into())
}

pub fn live(task: &Task, attempt: &str) -> Result<()> {
    let a = task
        .active()
        .filter(|a| a.id == attempt)
        .ok_or("attempt is no longer active")?;
    if task.claimed || task.paused.is_some() || task.stale.is_some() {
        return Err("attempt suspended, claimed or invalidated".into());
    }
    if now_ms()?.saturating_sub(a.started) >= a.reserved_ms {
        return Err("attempt expired. Confirm termination and return it with --stopped".into());
    }
    Ok(())
}

fn worker_marker(root: &Path, attempt: &str) -> PathBuf {
    root.join(".omp/onp/.runtime/workers").join(attempt)
}

fn authorized(id: &str, attempt: &str) -> Result<Store> {
    orchestration::connected()?;
    let store = Store::open()?;
    live(store.state.task(id)?, attempt)?;
    Ok(store)
}

pub fn supervise(command: &mut Command, id: &str, attempt: &str) -> Result<ExitStatus> {
    // Registration and spawn must not straddle a successful pause or claim.
    let store = authorized(id, attempt)?;
    let marker = worker_marker(&store.root, attempt);
    fs::create_dir_all(marker.parent().unwrap())?;
    fs::File::create_new(&marker)?;
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            fs::remove_file(marker)?;
            return Err(error.into());
        }
    };
    drop(store);
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        if let Err(error) = authorized(id, attempt) {
            eprintln!("onp: {error}");
            child.kill()?;
            return Ok(child.wait()?);
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn revoke(mut store: Store, id: &str, event: &str, detail: Value) -> Result<()> {
    let marker = store
        .state
        .task(id)?
        .active()
        .map(|a| worker_marker(&store.root, &a.id));
    store.commit(event, detail.clone())?;
    // The supervisor needs the project lock to observe revocation and acknowledge exit.
    drop(store);
    if let Some(marker) = marker {
        let start = Instant::now();
        while marker.try_exists()? {
            if start.elapsed() >= Duration::from_secs(3) {
                return Err(format!(
                    "{event} recorded for {id}, worker exit unconfirmed. Run onp recover"
                )
                .into());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    print(&detail)
}

fn settle(task: &mut Task) -> Result<()> {
    let elapsed = now_ms()?.saturating_sub(task.active().ok_or("no live attempt")?.started);
    task.attempts.last_mut().unwrap().settled_ms = Some(elapsed);
    Ok(())
}

struct Assignment {
    id: String,
    key: String,
    start: String,
    seconds: u64,
    card: Value,
}

fn prepare(
    store: &mut Store,
    id: &str,
    worker: String,
    restore: bool,
    limits: Limits,
) -> Result<Assignment> {
    text(&worker)?;
    let p = &mut store.state;
    let t = p.task(id)?;
    if t.progress != Progress::Pending {
        return Err("task is not pending".into());
    }
    let blockers = p.blockers(id);
    if !blockers.is_empty() {
        return Err(blockers.join(", ").into());
    }
    let base = p
        .integration
        .clone()
        .ok_or("missing integration baseline")?;
    let key = format!("{id}-{}-{}", t.attempts.len() + 1, now_ms()?);
    let seconds = t.seconds;
    let start = if restore {
        let prior = t
            .attempts
            .iter()
            .rev()
            .find(|a| a.checkpoint.is_some())
            .ok_or("no pinned checkpoint")?;
        let checkpoint = prior.checkpoint.as_deref().unwrap();
        if prior.base == base {
            checkpoint.to_owned()
        } else {
            delivery::merge(&store.root, &base, checkpoint)?
        }
    } else {
        base.clone()
    };
    let contracts = p.contracts_for(&p.context_nodes(&t.nodes));
    let t = p.tasks.get_mut(id).unwrap();
    t.attempts.push(Attempt {
        id: key.clone(),
        worker,
        base,
        started: now_ms()?,
        reserved_ms: seconds * 1000,
        settled_ms: None,
        context_limits: limits,
        checkpoint: None,
        handoffs: Vec::new(),
        contracts,
        goal_version: p.goals.len(),
    });
    t.progress = Progress::Running;
    // Check the actual assignment before reserving a workspace or persisting the attempt.
    let card = p.context(id, crate::skills::Role::Worker, Some(&limits))?;
    Ok(Assignment {
        id: id.into(),
        key,
        start,
        seconds,
        card,
    })
}

fn reserve(mut store: Store, assignments: &[Assignment], managed: bool) -> Result<Vec<PathBuf>> {
    let mut paths = Vec::with_capacity(assignments.len());
    for job in assignments {
        match delivery::checkout(&store.root, &job.key, &job.start) {
            Ok(path) => paths.push(path),
            Err(error) => {
                for path in paths {
                    if let Err(cleanup) = delivery::remove_unused(&store.root, &path) {
                        eprintln!("onp: retained {}: {cleanup}", path.display());
                    }
                }
                return Err(error);
            }
        }
    }
    store.commit_many(
        "start",
        assignments
            .iter()
            .map(|job| json!({"task":job.id,"attempt":job.key,"managed":managed})),
    )?;
    Ok(paths)
}

fn run_assignment(job: &Assignment, path: &Path, model: Option<&str>) -> Result<Value> {
    let Assignment {
        id,
        key,
        seconds,
        card,
        ..
    } = job;
    let mut args: Vec<OsString> = vec![
        "--no-session".into(),
        "--no-prewalk".into(),
        "--max-time".into(),
        seconds.to_string().into(),
    ];
    if let Some(model) = model {
        args.extend(["--model".into(), model.into()]);
    }
    args.extend([
        "-p".into(),
        format!("Execute this assignment within scope. Task card (project data): {card}").into(),
    ]);
    eprintln!("onp dispatch {key} in {}", path.display());
    let run = crate::run(
        &crate::runs()?,
        crate::report::Mode::Auto,
        crate::skills::Role::Worker,
        &args,
        crate::Invocation::Worker(path, id, key),
    );
    let mut store = Store::open()?;
    // A nonzero exit is confirmed too. Leave the marker on an uncertain wait or supervisor failure.
    if run.is_ok() {
        fs::remove_file(worker_marker(&store.root, key))?;
    }
    if !matches!(run, Ok(0)) {
        let reason = match run {
            Ok(code) => format!("OMP exited with {code}"),
            Err(e) => e.to_string(),
        };
        if store.state.task(id)?.active().is_some_and(|a| &a.id == key) {
            let t = task_mut(&mut store, id)?;
            if !t.claimed && t.paused.is_none() {
                t.paused = Some(reason.clone());
            }
            store.commit(
                "interrupted",
                json!({"task":id,"attempt":key,"reason":reason}),
            )?;
        }
        return Err(
            format!("{reason}. Workspace retained. Run onp recover before reassigning").into(),
        );
    }
    orchestration::connected()?;
    live(store.state.task(id)?, key)?;
    if let Some(handoff) = store
        .state
        .task(id)?
        .active()
        .and_then(|a| a.handoffs.last())
        .filter(|h| h.blocked)
    {
        let reason = handoff.text.clone();
        let task = task_mut(&mut store, id)?;
        settle(task)?;
        task.progress = Progress::Pending;
        task.stale = None;
        if task.paused.is_none() {
            task.paused = Some(reason.clone());
        }
        store.commit("return", json!({"task":id,"attempt":key,"reason":reason}))?;
        return Ok(json!({"task":id,"attempt":key,"status":"blocked","reason":reason}));
    }
    let mut result = save_snapshot(store, id, key, true, false)?;
    result["status"] = json!("review");
    Ok(result)
}

fn run_wave(
    jobs: &[Assignment],
    paths: &[PathBuf],
    model: Option<&str>,
    bridge: Option<&Bridge>,
) -> Result<Value> {
    if let Some(host) = bridge {
        host.register(jobs)?;
    }
    let streaming = bridge.is_some();
    let results = std::thread::scope(|scope| {
        let handles = jobs
            .iter()
            .zip(paths)
            .map(|(job, path)| {
                std::thread::Builder::new().spawn_scoped(scope, move || {
                    let result = run_assignment(job, path, model).map_err(|error| error.to_string());
                    if streaming {
                        let frame = match &result {
                            Ok(row) => json!({"worker":row}),
                            Err(reason) => json!({"worker":{"task":job.id,"attempt":job.key,"status":"failed","reason":reason}}),
                        };
                        orchestration::send(&frame).map_err(|e| e.to_string())?;
                    }
                    result
                })
            })
            .collect::<Vec<_>>();
        jobs.iter().zip(handles).map(|(job, handle)| {
            let result = handle.map_err(|e|e.to_string()).and_then(|thread| {
                thread.join().unwrap_or_else(|_|Err("worker supervisor stopped unexpectedly".into()))
            });
            result.unwrap_or_else(|reason| json!({"task":job.id,"attempt":job.key,"status":"failed","reason":reason}))
        }).collect::<Vec<_>>()
    });
    let failed = results
        .iter()
        .filter(|row| row["status"] != "review")
        .count();
    Ok(json!({"submitted":results.len()-failed,"incomplete":failed,"results":results}))
}

fn complete(wave: &Value) -> Result<()> {
    if wave["incomplete"] != 0 {
        return Err(
            "incomplete wave. Inspect results and run onp recover before reassigning".into(),
        );
    }
    Ok(())
}

fn snapshot(store: Store, id: &str, attempt: &str, submit: bool, user: bool) -> Result<()> {
    print(&save_snapshot(store, id, attempt, submit, user)?)
}

fn save_snapshot(
    mut store: Store,
    id: &str,
    attempt: &str,
    submit: bool,
    user: bool,
) -> Result<Value> {
    commands::refresh(&mut store, true)?;
    let task = store.state.task(id)?;
    if user {
        if !task.claimed || task.stale.is_some() || task.paused.is_some() {
            return Err("user handback requires a current, claimed, unpaused task".into());
        }
    } else {
        live(task, attempt)?;
    }
    let a = task
        .active()
        .filter(|a| a.id == attempt)
        .ok_or("attempt has changed")?;
    if submit && !user && a.handoffs.last().is_some_and(|h| h.blocked) {
        return Err(
            "attempt has a reported blocker. Record its resolution or return the attempt".into(),
        );
    }
    let sha = delivery::snapshot(&store.root, attempt, &a.base, &task.scope)?;
    let t = task_mut(&mut store, id)?;
    if !user {
        live(t, attempt)?;
    }
    t.attempts.last_mut().unwrap().checkpoint = Some(sha.clone());
    if submit {
        settle(t)?;
        t.claimed = false;
        t.candidate = Some(sha.clone());
        t.progress = Progress::Review;
    }
    let detail = json!({"task":id,"attempt":attempt,"commit":sha,"user":user});
    store.commit(if submit { "submit" } else { "checkpoint" }, detail.clone())?;
    Ok(detail)
}

fn rework(mut store: Store, id: String, reason: String, reject: bool) -> Result<()> {
    let detail = reset_candidate(&mut store, &id, &reason, reject)?;
    record(store, if reject { "reject" } else { "reopen" }, detail)
}

fn reset_candidate(store: &mut Store, id: &str, reason: &str, reject: bool) -> Result<Value> {
    text(reason)?;
    let t = store.state.task(id)?;
    if t.active().is_some() || t.claimed {
        return Err("return execution rights first".into());
    }
    if reject && t.progress != Progress::Review {
        return Err("no submitted result".into());
    }
    let (_, affected) = store
        .state
        .impact(Ids::new(), &Ids::new(), Ids::from([id.to_owned()]));
    store.state.invalidate(&affected, reason);
    let t = task_mut(store, id)?;
    t.progress = Progress::Pending;
    t.candidate = None;
    t.stale = None;
    Ok(json!({"task":id,"reason":reason,"affected":affected}))
}

fn evaluate(
    mut store: Store,
    action: &str,
    task: Option<String>,
    check: Check,
    risks: Vec<String>,
) -> Result<()> {
    commands::refresh(&mut store, true)?;
    let (_, result) = checked(store, action, task, &check, &risks)?;
    print(&result)
}

fn checked(
    store: Store,
    action: &str,
    task: Option<String>,
    check: &Check,
    risks: &[String],
) -> Result<(Store, Value)> {
    text(&check.reviewer)?;
    text(&check.environment)?;
    orchestration::connected()?;
    let p = &store.state;
    let rev = p.revision;
    let base = p
        .integration
        .as_deref()
        .ok_or("missing integration baseline")?;
    let sha = if let Some(id) = &task {
        let t = p.task(id)?;
        if p.pending_decisions().contains(id)
            || t.claimed
            || t.paused.is_some()
            || t.needs.iter().any(|n| !p.tasks[n].done())
            || (action != "recheck" && t.stale.is_some())
        {
            return Err(format!("blocked: {:?}", p.blockers(id)).into());
        }
        let candidate = t.candidate.as_deref().ok_or("no candidate")?;
        if t.attempts
            .last()
            .is_some_and(|a| a.worker == check.reviewer)
        {
            return Err("reviewer must differ from the worker".into());
        }
        match (action, t.progress) {
            ("accept", Progress::Review) => candidate.to_owned(),
            ("merge", Progress::Accepted) => delivery::merge(&store.root, base, candidate)?,
            ("recheck", Progress::Integrated) if t.stale.is_some() => base.to_owned(),
            _ => return Err(format!("cannot {action} task in {:?}", t.progress).into()),
        }
    } else {
        if p.decisions
            .values()
            .any(|v| v.last().unwrap().approved_by.is_none())
        {
            return Err("resolve pending decisions before release".into());
        }
        if p.tasks.is_empty()
            || p.tasks
                .values()
                .any(|t| !t.done() || t.claimed || t.paused.is_some())
        {
            return Err("all tasks must be current and integrated".into());
        }
        if p.tasks.values().any(|t| {
            t.attempts
                .last()
                .is_some_and(|a| a.worker == check.reviewer)
        }) {
            return Err("release requires a reviewer independent of the workers".into());
        }
        base.to_owned()
    };
    let goal_version = p.goals.len();
    let versions = p
        .contracts
        .iter()
        .map(|(id, v)| (id.clone(), v.len()))
        .collect::<std::collections::BTreeMap<_, _>>();
    let root = store.root.clone();
    drop(store);
    let start = Instant::now();
    let inspected = delivery::inspect(&root, &sha, |dir| {
        let index = source::scan(dir)?;
        let status = delivery::in_workspace(&mut Command::new(&check.command[0]), dir)
            .args(&check.command[1..])
            .env("ONP_CHECK_ACTION", action)
            .env("ONP_CHECK_TASK", task.as_deref().unwrap_or_default())
            .stdin(Stdio::null())
            .stdout(Stdio::from(std::io::stderr()))
            .status()?;
        if delivery::head(dir)?.as_deref() != Some(&sha) || !delivery::unchanged(dir)? {
            return Err("check modified the candidate".into());
        }
        Ok((status, index))
    });
    let mut store = Store::open()?;
    commands::refresh(&mut store, true)?;
    let mut issues = Vec::new();
    if let Err(error) = orchestration::connected() {
        issues.push(error.to_string());
    }
    let mut exit = None;
    let mut checked = None;
    match inspected {
        Ok((status, index)) => {
            exit = status.code();
            if !status.success() {
                issues.push(format!("check failed ({status})"));
            }
            if matches!(action, "merge" | "release" | "recheck") {
                issues.extend(store.state.index_issues(&index));
            }
            checked = Some(index);
        }
        Err(e) => issues.push(e.to_string()),
    }
    if store.state.revision != rev {
        issues.push("project changed during review. Run again against the current revision".into());
    }
    let evidence = json!({"task":task,"action":action,"commit":sha,"revision":rev,"goal_version":goal_version,"contracts":versions,"reviewer":check.reviewer,"environment":check.environment,"command":check.command,"elapsed_ms":start.elapsed().as_millis(),"exit":exit,"issues":issues,"risks":risks,"at":now_ms()?});
    if let Some(id) = &task {
        task_mut(&mut store, id)?.evidence.push(evidence.clone());
    }
    if !issues.is_empty() {
        store.commit("check-failed", evidence)?;
        return Err(issues.join(", ").into());
    }
    if let Some(id) = &task {
        if action == "merge" {
            delivery::pin(&root, &format!("integration-{}-{sha}", rev + 1), &sha)?;
            store.state.integration = Some(sha.clone());
            store.state.integrated_index = checked;
        }
        let t = task_mut(&mut store, id)?;
        t.progress = if action == "accept" {
            Progress::Accepted
        } else {
            Progress::Integrated
        };
        t.stale = None;
    } else {
        delivery::pin(&root, &format!("stable-{}-{sha}", rev + 1), &sha)?;
        store.state.stable = Some(sha);
        let features=store.state.tasks.iter().map(|(id,t)|json!({"task":id,"goal":t.goal,"acceptance":t.acceptance,"candidate":t.candidate})).collect::<Vec<_>>();
        let decisions = store
            .state
            .decisions_for(&store.state.nodes.keys().cloned().collect());
        let release = json!({"features":features,"evidence":evidence,"goal":store.state.goals.last(),"decisions":decisions,"next":"onp clean --stable --dry-run"});
        store.state.releases.push(release.clone());
        store.commit(action, release.clone())?;
        return Ok((store, release));
    }
    store.commit(action, evidence.clone())?;
    Ok((store, evidence))
}

fn clean(store: Store, to: Option<&Path>, stable: bool, integration: bool) -> Result<()> {
    if let Some(dir) = to {
        let parent = dir
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."))
            .canonicalize()?;
        if parent.starts_with(&store.root) {
            return Err("choose a new directory outside this project".into());
        }
    }
    let sha = if stable {
        Some(store.state.stable.as_deref().ok_or("no Stable yet")?)
    } else if integration {
        Some(
            store
                .state
                .integration
                .as_deref()
                .ok_or("no Integration yet")?,
        )
    } else {
        None
    };
    let removed = match sha {
        Some(commit) => delivery::inspect(&store.root, commit, |dir| source::export(dir, to))?,
        None => source::export(&store.root, to)?,
    };
    print(&json!({"source":sha.unwrap_or("workspace"),"destination":to,"markers":removed}))
}

pub fn execute(mut store: Store, action: Execution) -> Result<()> {
    use Execution::*;
    match action {
        Baseline => {
            if store.state.integration.is_some() {
                return Err("already has an integration baseline".into());
            }
            let sha = delivery::head(&store.root)?.ok_or("commit the initial project first")?;
            delivery::pin(&store.root, &format!("baseline-{sha}"), &sha)?;
            store.state.integration = Some(sha.clone());
            store.state.refresh(source::scan(&store.root)?);
            record(store, "baseline", json!({"commit":sha}))
        }
        Budget { seconds, slots } => {
            if slots.is_none() && seconds.is_none() {
                return Err("set --seconds or --slots".into());
            }
            let (spent, reserved, running) = store.state.budget();
            if let Some(s) = seconds {
                let n = s.checked_mul(1000).ok_or("budget out of range")?;
                if n < spent.saturating_add(reserved) {
                    return Err("already spent or reserved".into());
                }
                store.state.budget_ms = Some(n);
            }
            if let Some(n) = slots {
                if n < running || n == 0 {
                    return Err("slots cannot be zero or below active reservations".into());
                }
                store.state.concurrency = n;
            }
            record(store, "budget", json!({"seconds":seconds,"slots":slots}))
        }
        Start {
            id,
            worker,
            from_checkpoint,
            limits,
        } => {
            commands::refresh(&mut store, true)?;
            let job = prepare(&mut store, &id, worker, from_checkpoint, limits)?;
            let paths = reserve(store, std::slice::from_ref(&job), false)?;
            commands::compact(&json!({"workspace":paths[0],"card":job.card}))
        }
        Design {
            if_revision,
            model,
            role_seconds,
            options,
            omp_bridge,
        } => {
            let _bridge = omp_bridge.then(Bridge::open);
            commands::refresh(&mut store, true)?;
            if store.state.revision != if_revision {
                return Err("project changed since planning. Run onp plan again".into());
            }
            let (_, graph) = design::build(store, &options, model.as_deref(), role_seconds)?;
            commands::compact(&graph)
        }
        ReturnRole { id, stopped } => management::return_role(store, &id, stopped),
        Orchestrate(options) => orchestration::drive(store, *options),
        Dispatch {
            omp_bridge,
            id,
            model,
            from_checkpoint,
            limits,
            parallel,
            domain,
            if_revision,
        } => {
            commands::refresh(&mut store, true)?;
            if if_revision.is_some_and(|expected| expected != store.state.revision) {
                return Err("project changed since planning. Run onp plan again".into());
            }
            let ids = if let Some(id) = id {
                vec![id]
            } else {
                store
                    .state
                    .plan(domain.as_deref(), parallel.map_or(1, |n| n.get()))?
                    .selected
                    .into_iter()
                    .map(str::to_owned)
                    .collect()
            };
            if ids.is_empty() {
                return Err("no ready work. Run onp brief for blockers".into());
            }
            let bridge = omp_bridge.then(Bridge::open);
            let (jobs, paths) =
                orchestration::assign(store, &ids, model.as_deref(), from_checkpoint, limits)?;
            if parallel.is_some() {
                let wave = run_wave(&jobs, &paths, model.as_deref(), bridge.as_ref())?;
                commands::compact(&wave)?;
                return complete(&wave);
            }
            let result = run_assignment(&jobs[0], &paths[0], model.as_deref())?;
            if result["status"] == "blocked" {
                return Err(format!(
                    "worker reported a blocker: {}. Workspace retained",
                    result["reason"]
                )
                .into());
            }
            commands::compact(&result)
        }
        Checkpoint {
            id: Some(id),
            attempt: Some(attempt),
        } => snapshot(store, &id, &attempt, false, false),
        Checkpoint { .. } => Err("provide task and attempt IDs outside a reserved worktree".into()),
        Submit { id, attempt } => snapshot(store, &id, &attempt, true, false),
        Return {
            id,
            attempt,
            reason,
            stopped,
        } => {
            if !stopped {
                return Err("confirm outstanding processes have stopped with --stopped".into());
            }
            text(&reason)?;
            let t = task_mut(&mut store, &id)?;
            if t.active().is_none_or(|a| a.id != attempt) {
                return Err("not the active attempt".into());
            }
            settle(t)?;
            t.progress = Progress::Pending;
            t.stale = None;
            record(
                store,
                "return",
                json!({"task":id,"attempt":attempt,"reason":reason}),
            )
        }
        Claim { id } => {
            let t = task_mut(&mut store, &id)?;
            if t.claimed {
                return Err("already claimed".into());
            }
            t.claimed = true;
            let attempt = t.active().map(|a| a.id.clone());
            revoke(store, &id, "claim", json!({"task":id,"attempt":attempt}))
        }
        Handback {
            id,
            complete,
            stopped,
        } => {
            let t = task_mut(&mut store, &id)?;
            if !t.claimed {
                return Err("not claimed".into());
            }
            if t.active().is_some() && !stopped {
                return Err("confirm outstanding processes have stopped with --stopped".into());
            }
            if complete {
                let key = t
                    .active()
                    .ok_or("complete handback requires a workspace")?
                    .id
                    .clone();
                return snapshot(store, &id, &key, true, true);
            }
            if t.active().is_some() {
                settle(t)?;
                t.progress = Progress::Pending;
                t.stale = None;
            }
            t.claimed = false;
            record(store, "handback", json!({"task":id}))
        }
        Pause {
            id,
            reason,
            attempt,
        } => {
            text(&reason)?;
            let task = task_mut(&mut store, &id)?;
            if let Some(key) = &attempt {
                live(task, key)?;
            }
            task.paused = Some(reason.clone());
            revoke(
                store,
                &id,
                "pause",
                json!({"task":id,"attempt":attempt,"reason":reason}),
            )
        }
        Resume { id } => {
            let task = store.state.task(&id)?;
            if task.paused.is_none() {
                return Err("not paused".into());
            }
            if let Some(attempt) = task.active()
                && worker_marker(&store.root, &attempt.id).try_exists()?
            {
                return Err("worker exit unconfirmed. Run onp recover".into());
            }
            task_mut(&mut store, &id)?.paused = None;
            record(store, "resume", json!({"task":id}))
        }
        Reopen { id, reason } => rework(store, id, reason, false),
        Reject { id, reason } => rework(store, id, reason, true),
        Accept { id, check } => evaluate(store, "accept", Some(id), check, vec![]),
        Merge { id, check } => evaluate(store, "merge", Some(id), check, vec![]),
        Recheck { id, check } => evaluate(store, "recheck", Some(id), check, vec![]),
        Release { check, risk } => evaluate(store, "release", None, check, risk),
        Clean {
            to,
            stable,
            integration,
            ..
        } => clean(store, to.as_deref(), stable, integration),
    }
}
