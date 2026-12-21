use crate::{Result, commands::print, now_ms, project, workflow};
use serde_json::json;
use std::{collections::BTreeMap, env, fs, path::Path, process::Command};

// Keep the executable self-contained; do not resolve modules from the observed repository.
pub fn launch(dir: &Path, webgl: bool) -> Result<Command> {
    if !cfg!(unix) {
        return Err("onp web requires Unix PTYs".into());
    }
    let web = dir.join("web");
    fs::create_dir(&web)?;
    macro_rules! assets {
        ($($file:literal),+) => { $(
            fs::write(web.join(Path::new($file).file_name().unwrap()),
                include_bytes!(concat!("../web/", $file)))?;
        )+ };
    }
    assets!(
        "index.html",
        "app.js",
        "style.css",
        "client.js",
        "server.mjs",
        "observer.mjs",
        "vendor/terminal.js",
        "vendor/terminal.css",
        "vendor/ghostty.js",
        "vendor/ghostty-vt.wasm",
        "vendor/LICENSE"
    );
    let mut cmd = Command::new("bun");
    cmd.args(["--no-install", "--no-env-file"])
        .arg(web.join("server.mjs"))
        .arg(if webgl { "webgl" } else { "dom" });
    Ok(cmd)
}

pub fn state() -> Result<()> {
    let Some(root) = project::find_root(&env::current_dir()?)? else {
        return print(&json!({"project":null}));
    };
    let source = root.join(project::STATE);
    let p = project::Store::open_at(root)?.into_state();
    let (spent, reserved, _) = p.budget();
    let leads: BTreeMap<_, _> = p
        .appointments
        .keys()
        .filter_map(|domain| p.lead(domain).map(|a| (domain, &a.name)))
        .collect();
    let contracts: Vec<_> = p
        .contracts
        .iter()
        .filter_map(|(id, versions)| {
            versions
                .last()
                .map(|c| json!({"id":id, "version":versions.len(), "nodes":c.nodes, "text":c.text}))
        })
        .collect();
    let tasks: BTreeMap<_, _> = p.tasks.iter().map(|(id,t)| (id, json!({
        "goal":t.goal, "owner":t.owner, "nodes":t.nodes, "needs":t.needs, "scope":t.scope,
        "progress":t.progress, "paused":t.paused, "stale":t.stale, "acceptance":t.acceptance
    }))).collect();
    let events: Vec<_> = p.log.iter().rev().take(30).map(|v| json!({
        "revision":v["revision"], "action":v["action"], "at":v["at"], "task":v["detail"]["task"]
    })).collect();
    print(&json!({"source":source, "project":{
        "goal":p.goals.last(), "revision":p.revision, "nodes":p.nodes, "tasks":tasks,
        "leads":leads, "contracts":contracts, "events":events, "integration":p.integration,
        "stable":p.stable, "budget_ms":p.budget_ms, "spent_ms":spent, "reserved_ms":reserved,
        "concurrency":p.concurrency
    }}))
}

pub fn check(task: &str, attempt: &str, revision: Option<u64>) -> Result<()> {
    let store = project::Store::open()?;
    let p = &store.state;
    if revision.is_some_and(|r| r != p.revision) {
        return Err("project revision changed".into());
    }
    if let Some(c) = p
        .consultation
        .iter()
        .chain(&p.parallel_consultations)
        .find(|c| c.id == attempt && c.label == task)
    {
        if now_ms()?.saturating_sub(c.started) >= c.reserved_ms {
            return Err("consultation expired".into());
        }
    } else {
        workflow::live(p.task(task)?, attempt)?;
    }
    print(&json!({"revision":p.revision}))
}
