use super::{
    Check, Limits, checked, complete, design, hub, leads, management, prepare, reserve, run_wave,
    text,
};
use crate::{
    Result, commands,
    project::{Progress, Store},
};
use serde_json::{Value, json};
use std::num::NonZeroUsize;

#[derive(clap::Args)]
pub struct Orchestrate {
    /// Current project revision from plan. Authorizes all current tasks, including later waves.
    #[arg(long)]
    if_revision: u64,
    #[arg(long, default_value = "1")]
    parallel: NonZeroUsize,
    #[arg(long)]
    model: Option<String>,
    /// Extend the graph from the project goal before dispatching.
    #[arg(long, requires = "scope")]
    design: bool,
    #[command(flatten)]
    planning: design::Design,
    /// Start a separate OMP Reviewer on each submitted candidate.
    #[arg(long)]
    review_model: Option<String>,
    /// Additional attempts per rejected task during this run.
    #[arg(long)]
    max_rework: Option<u32>,
    #[command(flatten)]
    management: leads::Management,
    /// Also check the final integrated commit and advance Stable.
    #[arg(long)]
    release: bool,
    #[arg(long, requires = "release")]
    risk: Vec<String>,
    #[command(flatten)]
    limits: Limits,
    #[command(flatten)]
    check: Check,
}

fn wave_result(results: Vec<Value>) -> Value {
    let submitted = results
        .iter()
        .filter(|row| row["status"] == "review")
        .count();
    json!({"submitted":submitted,"incomplete":results.len()-submitted,"results":results})
}

pub(super) fn execute_wave(
    store: Store,
    ids: &[String],
    model: Option<&str>,
    restore: bool,
    limits: Limits,
    config: &leads::Management,
    reviewer: Option<&str>,
) -> Result<(Store, Value)> {
    let (mut store, mut links) = leads::dispatch(store, ids, model, config, limits)?;
    // Both the tier and its availability may change while the Lead is working.
    let routes = crate::ModelRoutes::load()?;
    let policy = routes.worker_policy(model)?;
    super::assets::prime(&mut store, ids)?;
    let cursor = store.state.log.len();
    let jobs = ids
        .iter()
        .map(|id| {
            let resolved = policy.resolve(&store.state, id)?;
            if reviewer.is_some_and(|r| r.trim() == resolved.executor.trim()) {
                return Err("reviewer must differ from the workers".into());
            }
            let worker = resolved.executor.to_owned();
            let choice = crate::selection::Selection::from(resolved);
            prepare(
                &mut store,
                id,
                worker,
                Some(choice),
                links.remove(id),
                restore,
                limits,
            )
        })
        .collect::<Result<Vec<_>>>()?;
    let paths = reserve(store, &jobs, true)?;
    let mut results = run_wave(&jobs, &paths)?;
    let mut store = Store::open()?;
    // A plain dispatch ends at the Worker boundary. Continuing beyond that
    // boundary requires the same authority as at the start of the wave.
    if reviewer.is_some() || jobs.iter().any(|j| j.managed) {
        commands::refresh(&mut store, true)?;
        let events = store
            .state
            .log
            .get(cursor..)
            .ok_or("project history changed")?;
        if events.iter().any(|event| {
            let d = &event["detail"];
            let allowed = match event["action"].as_str() {
                Some(
                    "start" | "bind" | "handoff" | "notify" | "checkpoint" | "submit" | "finding"
                    | "compacted" | "exposure" | "worker-exit" | "interrupted",
                ) => true,
                Some("return") => matches!(d["phase"].as_str(), Some("budget" | "blocked")),
                _ => false,
            };
            !allowed
                || !jobs
                    .iter()
                    .any(|j| d["attempt"] == j.key && d["task"] == j.id)
        }) {
            commands::compact(&wave_result(results))?;
            return Err("project changed during execution. Run onp plan again".into());
        }
    }
    // All Workers have stopped. Even a one-slot project can now wake its Lead.
    // Finish each read-only inspection before starting any independent review.
    for (index, job) in jobs.iter().enumerate() {
        if !job.managed || results[index]["status"] == "failed" {
            continue;
        }
        let detail;
        (store, detail) = match leads::handback(store, &job.id, config.role_seconds) {
            Ok(result) => result,
            Err(error) => {
                for (row, pending) in results[index..].iter_mut().zip(&jobs[index..]) {
                    if pending.managed && row["status"] == "review" {
                        row["status"] = json!("lead_pending");
                    }
                }
                commands::compact(&wave_result(results))?;
                return Err(format!("{}: {error}. Inspect onp brief and retry onp lead-review with the current revision",job.id).into());
            }
        };
        let row = &mut results[index];
        if detail["outcome"] == "escalate" {
            row["status"] = json!("escalated");
            row["reason"] = detail["summary"].clone();
        }
        row["lead"] = detail;
    }
    Ok((store, wave_result(results)))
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
    let routes = crate::ModelRoutes::load()?;
    let policy = routes.worker_policy(options.model.as_deref())?;
    let review_model = routes.select(
        crate::skills::Role::Reviewer,
        options.review_model.as_deref(),
        None,
    )?;
    if let Some(reviewer) = review_model {
        text(reviewer)?;
    } else if options.max_rework.is_some() {
        return Err("--max-rework requires a Reviewer tier or --review-model".into());
    }
    let role_seconds = options.management.role_seconds;
    if role_seconds == 0 {
        return Err("role seconds must be positive".into());
    }
    hub::open()?;
    if options.design {
        (store, _) = design::build(
            store,
            &options.planning,
            &routes,
            options.model.as_deref(),
            role_seconds,
        )?;
    } else if options.planning.recruit
        || options.planning.refresh_guide
        || !options.planning.scope.is_empty()
        || options.planning.architect_model.is_some()
        || options.planning.lead_model.is_some()
        || options.planning.director_model.is_some()
    {
        return Err("use --design to generate tasks with these planning options".into());
    }
    if store.state.tasks.is_empty() {
        return Err("no tasks to orchestrate".into());
    }
    for (id, task) in &store.state.tasks {
        let conflict = match task.progress {
            Progress::Pending => {
                policy.resolve(&store.state, id)?.executor.trim() == check.reviewer.trim()
            }
            Progress::Integrated if !options.release => false,
            _ => task
                .attempts
                .last()
                .is_some_and(|a| a.worker.trim() == check.reviewer.trim()),
        };
        if conflict
            || store
                .state
                .task_lead(task)
                .is_some_and(|lead| lead.name.trim() == check.reviewer.trim())
        {
            return Err("reviewer must differ from the workers and responsible Lead".into());
        }
    }
    let mut retries = std::collections::BTreeMap::<String, u32>::new();
    loop {
        hub::connected()?;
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
                && t.attempts.last().is_some_and(|a| {
                    !a.direct
                        && a.lead
                            .as_ref()
                            .is_none_or(|l| l.outcome.as_deref() != Some("ready"))
                })
                && p.task_lead(t).is_some()
                && !options.management.workers_only
            {
                (store, _) = leads::handback(store, &id, role_seconds)?;
                continue;
            }
            if t.needs_lead_review() {
                return Err(format!("Lead handback pending for {id}. Resolve the escalation or run onp lead-review before acceptance").into());
            }
            if action == "accept"
                && let Some(reviewer) = review_model
            {
                let used = retries.entry(id.clone()).or_default();
                let retry = *used < options.max_rework.unwrap_or(0);
                let passed;
                (store, passed) = management::review(
                    store,
                    &id,
                    reviewer,
                    role_seconds,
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
        let wave;
        (store, wave) = execute_wave(
            store,
            &ids,
            options.model.as_deref(),
            false,
            options.limits,
            &options.management,
            Some(&check.reviewer),
        )?;
        if let Err(error) = complete(&wave) {
            commands::compact(&wave)?;
            return Err(error);
        }
    }
}
