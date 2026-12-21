//! Execution belongs to the verifier, not to an OMP role. Claim under the
//! project lock before starting a process. Losing a process never refunds it.
use super::{Check, Ids, Result, Store, Value, delivery, json, text};
use crate::project::Project;
use std::{
    path::Path,
    process::{Command, Stdio},
};

// A task label, attempt, reviewer, command, environment and lifecycle phase
// are not new requirements. Include transitive prerequisites and cyclic uses.
fn key(store: &Store, id: &str, commit: &str) -> Result<String> {
    let p = &store.state;
    let task = p.task(id)?;
    text(&task.acceptance)?;
    let mut nodes = Ids::new();
    let mut files = Ids::new();
    let mut seen = Ids::new();
    let mut todo = vec![id];
    while let Some(next) = todo.pop() {
        if seen.insert(next.to_owned()) {
            let t = p.task(next)?;
            nodes.extend(t.nodes.iter().cloned());
            files.extend(t.scope.iter().cloned());
            todo.extend(t.needs.iter().map(String::as_str));
        }
    }
    let nodes = p.context_nodes(&nodes);
    for node in &nodes {
        files.extend(p.files_for(node));
    }
    if nodes.is_empty() || files.is_empty() {
        return Err("missing graph verification inputs".into());
    }
    let graph = nodes
        .iter()
        .map(|n| (n, &p.nodes[n].uses))
        .collect::<Vec<_>>();
    let approved = p
        .decisions
        .iter()
        .filter_map(|(id, versions)| {
            let decision = versions.last()?;
            (!decision.nodes.is_disjoint(&nodes)).then_some((
                id,
                versions.len(),
                &decision.approved_by,
            ))
        })
        .collect::<Vec<_>>();
    let inputs = delivery::input_digest(&store.root, commit, &files)?;
    let requirement = task.acceptance.split_whitespace().collect::<Vec<_>>();
    let data = (
        &task.nodes,
        requirement,
        graph,
        files,
        inputs,
        p.contracts_for(&nodes),
        approved,
    );
    Ok(blake3::hash(&serde_json::to_vec(&data)?)
        .to_hex()
        .to_string())
}

fn proof<'a>(project: &'a Project, key: &str) -> Result<Option<&'a Value>> {
    for event in project.log.iter().rev() {
        let d = &event["detail"];
        if d["verification"]["key"] != key {
            continue;
        }
        match event["action"].as_str() {
            Some("check-start") => {
                return Err(
                    "verification already reserved or interrupted; no duplicate execution".into(),
                );
            }
            Some("check-failed") => {
                return Err(
                    "verification already failed; correct the affected inputs before another check"
                        .into(),
                );
            }
            Some("accept" | "merge" | "recheck")
                if d["exit"] == 0 && d["issues"].as_array().is_some_and(Vec::is_empty) =>
            {
                return Ok(Some(d));
            }
            _ => {}
        }
    }
    Ok(None)
}

pub(super) fn claim(
    store: &mut Store,
    task: Option<&str>,
    commit: &str,
    check: &Check,
) -> Result<Value> {
    text(&check.command[0])?;
    for (id, t) in &store.state.tasks {
        if task.is_some_and(|wanted| wanted != id) {
            continue;
        }
        if store
            .state
            .task_lead(t)
            .is_some_and(|lead| lead.name.trim() == check.reviewer.trim())
            || t.attempts
                .last()
                .and_then(|a| a.responsible.as_deref())
                .is_some_and(|name| name.trim() == check.reviewer.trim())
        {
            return Err("reviewer must be independent of the responsible Lead".into());
        }
    }
    let Some(id) = task else {
        // Release is a separate authorization, not another invocation of the suite.
        let mut coverage = serde_json::Map::new();
        let mut matched = false;
        for id in store.state.tasks.keys() {
            let key = key(store, id, commit)?;
            let d = proof(&store.state, &key)?.ok_or_else(|| {
                format!("missing current verified inputs for {id}; recheck before release")
            })?;
            if d["environment"] != check.environment {
                return Err(format!("unverified release environment for {id}").into());
            }
            matched |= d["command"] == json!(check.command);
            coverage.insert(id.clone(), d["verification"].clone());
        }
        if !matched {
            return Err("release recipe has no current evidence".into());
        }
        return Ok(json!({"reused":true,"coverage":coverage}));
    };
    let key = key(store, id, commit)?;
    if let Some(previous) = proof(&store.state, &key)? {
        if previous["environment"] != check.environment
            || previous["command"] != json!(check.command)
        {
            return Err("verification already performed; cannot switch recipe or environment for identical inputs".into());
        }
        let mut v = previous["verification"].clone();
        v["reused"] = json!(true);
        return Ok(v);
    }
    let task = store.state.task(id)?;
    let receipt =
        json!({"key":key,"grant":store.state.revision+1,"reused":false,"reviewer":check.reviewer});
    store.commit("check-start",json!({"task":id,"commit":commit,"verification":receipt,
        "reason":task.acceptance,"nodes":task.nodes,"environment":check.environment,"command":check.command}))?;
    Ok(receipt)
}

// Never lend the verifier the host's credentials, Git metadata, hub, network,
// stdin or writable project state. A missing sandbox is a failed check.
pub(super) fn run(
    dir: &Path,
    id: &str,
    action: &str,
    check: &Check,
) -> Result<std::process::ExitStatus> {
    let mut command = Command::new("/usr/bin/bwrap");
    command
        .env_clear()
        .args([
            "--unshare-all",
            "--die-with-parent",
            "--new-session",
            "--cap-drop",
            "ALL",
            "--ro-bind",
            "/usr",
            "/usr",
            "--ro-bind-try",
            "/bin",
            "/bin",
            "--ro-bind-try",
            "/lib",
            "/lib",
            "--ro-bind-try",
            "/lib64",
            "/lib64",
            "--ro-bind-try",
            "/etc/ld.so.cache",
            "/etc/ld.so.cache",
            "--ro-bind-try",
            "/etc/alternatives",
            "/etc/alternatives",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            "--tmpfs",
            "/tmp",
            "--bind",
        ])
        .arg(dir)
        .args(["/work", "--chdir", "/work", "--"])
        .args(&check.command)
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("HOME", "/tmp")
        .env("ONP_CHECK_TASK", id)
        .env("ONP_CHECK_ACTION", action)
        .stdin(Stdio::null())
        .stdout(Stdio::from(std::io::stderr()));
    Ok(command.status()?)
}
