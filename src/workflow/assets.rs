//! A graph node denotes one capability. The operator approves an integrated
//! implementation and its exact input surface, never a model-provided command.
use super::{Result, Store, delivery, json, verification};
use crate::{
    commands::compact,
    organization,
    project::{Ids, Progress, Project},
    source,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, fs, io::Read, path::Path, process::Stdio, time::Instant};

#[derive(clap::Subcommand)]
pub enum Command {
    /// Graph providers, current versions and measured usage.
    List,
    /// Assign the node's script to one pending implementation task.
    Reserve {
        node: String,
        task: String,
        script: String,
    },
    /// Approve the integrated data-only Python script and current input paths.
    Publish { node: String },
    /// Withdraw the capability before replacing it.
    Retire { node: String },
}

#[derive(Serialize, Deserialize)]
pub struct Tool {
    task: String,
    script: String,
    version: u64,
    approval: Option<Approval>,
    retired: bool,
}
#[derive(Serialize, Deserialize)]
struct Approval {
    commit: String,
    script_digest: String,
    interface: String,
    runtime: String,
}
#[derive(Serialize, Deserialize)]
pub struct Receipt {
    grant: u64,
    node: String,
    elapsed_ms: u64,
    result: Option<Value>,
}

fn runtime() -> Result<String> {
    Ok(blake3::hash(&fs::read("/usr/bin/python3")?)
        .to_hex()
        .to_string())
}
fn covers(scope: &[String], file: &str) -> bool {
    scope.iter().any(|path| Path::new(file).starts_with(path))
}

impl Project {
    fn asset_inputs(&self, node: &str) -> (Ids, Ids) {
        let nodes = self.context_nodes(&Ids::from([node.to_owned()]));
        let files = self.linked_files(&nodes);
        (nodes, files)
    }

    fn input_key(&self, node: &str, tool: &Tool) -> Result<String> {
        let approval = tool
            .approval
            .as_ref()
            .ok_or_else(|| format!("tool {node} reserved for {}", tool.task))?;
        let (nodes, files) = self.asset_inputs(node);
        if self.fingerprint(&nodes, &files, false) != approval.interface
            || self
                .baseline()
                .files
                .get(&tool.script)
                .is_none_or(|f| f.digest != approval.script_digest)
        {
            return Err(format!("tool {node} needs renewed approval").into());
        }
        let content = self.fingerprint(&nodes, &files, true);
        Ok(
            blake3::hash(format!("{content}:{}", approval.runtime).as_bytes())
                .to_hex()
                .to_string(),
        )
    }

    pub(crate) fn tool_views(&self, nodes: &Ids, results: bool) -> BTreeMap<&str, Value> {
        self.tools
            .iter()
            .filter(|(n, t)| nodes.contains(*n) && !t.retired)
            .map(|(node, t)| {
                let mut row = json!({"builder":t.task,"script":t.script,"version":t.version});
                let state = match self.input_key(node, t) {
                    Err(_) if t.approval.is_none() => "reserved",
                    Err(_) => "review",
                    Ok(key) => match self.tool_results.get(&key) {
                        None => "cold",
                        Some(r) if r.result.is_none() => "failed",
                        Some(r) => {
                            row["grant"] = json!(r.grant);
                            if results {
                                row["result"] = json!(r.result);
                            }
                            "reuse"
                        }
                    },
                };
                row["state"] = json!(state);
                (node.as_str(), row)
            })
            .collect()
    }

    pub(crate) fn catalog(&self, nodes: Option<&Ids>) -> BTreeMap<&str, Value> {
        self.tools.iter().filter(|(id,_)|nodes.is_none_or(|n|n.contains(*id))).map(|(id,t)|{
            let runs=self.tool_results.values().filter(|r|&r.node==id);
            let failed=runs.clone().filter(|r|r.result.is_none()).count();
            let mut uses=std::collections::BTreeSet::new();
            let mut reused=0;
            let mut saved=0u64;
            for key in self.tasks.values().flat_map(|t|&t.attempts).filter_map(|a|a.tool_inputs.get(id)) {
                if !uses.insert(key){
                    reused+=1;
                    saved+=self.tool_results[key].elapsed_ms;
                }
            }
            (id.as_str(),json!({"asset":t,"executions":runs.count(),"failures":failed,"reuses":reused,"saved_ms_estimate":saved}))
        }).collect()
    }

    pub(crate) fn tool_blockers(&self, id: &str) -> Vec<String> {
        if self.tools.is_empty() {
            return vec![];
        }
        let task = &self.tasks[id];
        let nodes = self.context_nodes(&task.nodes);
        let mut reasons = Vec::new();
        for (node, t) in &self.tools {
            if t.retired {
                continue;
            }
            if t.task == id && t.approval.is_none() {
                continue;
            }
            if covers(&task.scope, &t.script) {
                reasons.push(format!("tool {node} owned by {}", t.task));
            } else if nodes.contains(node) {
                match self.input_key(node, t) {
                    Err(e) => reasons.push(e.to_string()),
                    Ok(key)
                        if self
                            .tool_results
                            .get(&key)
                            .is_some_and(|r| r.result.is_none()) =>
                    {
                        reasons.push(format!("tool {node} failed or interrupted"))
                    }
                    _ => {}
                }
            }
        }
        reasons
    }

    pub(crate) fn bindings(&self, id: &str) -> Result<BTreeMap<String, String>> {
        if self.tools.is_empty() {
            return Ok(BTreeMap::new());
        }
        let nodes = self.context_nodes(&self.tasks[id].nodes);
        self.tools
            .iter()
            .filter(|(n, t)| !t.retired && nodes.contains(*n) && t.task != id)
            .map(|(node, t)| Ok((node.clone(), self.input_key(node, t)?)))
            .collect()
    }

    pub(crate) fn require_inputs(&self, id: &str) -> Result<()> {
        let task = &self.tasks[id];
        if let Some(a) = task.attempts.last()
            && a.tool_inputs != self.bindings(id)?
        {
            return Err("graph tool inputs changed; return for replanning".into());
        }
        Ok(())
    }
}

pub fn manage(mut store: Store, action: Command, revision: Option<u64>) -> Result<()> {
    let p = &mut store.state;
    if matches!(action, Command::List) {
        return compact(&json!(p.catalog(None)));
    }
    organization::director()?;
    if revision != Some(p.revision) {
        return Err("tool updates require --at-revision REV".into());
    }
    let node = match &action {
        Command::Reserve { node, .. } | Command::Publish { node } | Command::Retire { node } => {
            node.clone()
        }
        Command::List => unreachable!(),
    };
    if !p.nodes.contains_key(&node) {
        return Err("unknown tool node".into());
    }
    if p.tasks.values().any(|t| {
        (t.active().is_some()
            || t.claimed
            || matches!(t.progress, Progress::Review | Progress::Accepted))
            && p.context_nodes(&t.nodes).contains(&node)
    }) {
        return Err("active work must settle before changing its graph tools".into());
    }
    let event = match action {
        Command::Reserve { task, script, .. } => {
            let builder = p.task(&task)?;
            if builder.progress != Progress::Pending
                || !builder.nodes.contains(&node)
                || !covers(&builder.scope, &script)
                || !p.nodes[&node].files.contains(&script)
                || !script.ends_with(".py")
                || !source::safe_scope(&script)
                || script.split('/').any(str::is_empty)
                || Path::new(&script)
                    .iter()
                    .any(|s| matches!(s.to_str(), Some(".git" | ".omp" | ".onp")))
            {
                return Err("expected pending owner with a mapped Python script in scope".into());
            }
            if p.tools
                .iter()
                .any(|(n, t)| !t.retired && (*n == node || t.script == script))
            {
                return Err("capability or script already reserved".into());
            }
            if p.tasks.values().any(|t| {
                (t.active().is_some()
                    || t.claimed
                    || matches!(t.progress, Progress::Review | Progress::Accepted))
                    && covers(&t.scope, &script)
            }) {
                return Err("script has an active writer".into());
            }
            p.tools.insert(
                node.clone(),
                Tool {
                    task,
                    script,
                    version: p.revision + 1,
                    approval: None,
                    retired: false,
                },
            );
            "tool-reserve"
        }
        Command::Publish { .. } => {
            let t = p
                .tools
                .get(&node)
                .filter(|t| !t.retired)
                .ok_or("reserve the capability first")?;
            let owner = p.task(&t.task)?;
            if !owner.done()
                || owner.evidence.last().is_none_or(|e| e["exit"] != 0)
                || p.pending_decisions().contains(&t.task)
            {
                return Err(
                    "a current integrated and independently verified script is required".into(),
                );
            }
            let (nodes, files) = p.asset_inputs(&node);
            let index = p
                .integrated_index
                .as_ref()
                .ok_or("missing integrated index")?;
            if files.iter().any(|file| !index.files.contains_key(file))
                || !files.contains(&t.script)
            {
                return Err("missing integrated tool input".into());
            }
            let approval = Approval {
                commit: p.integration.clone().ok_or("missing baseline")?,
                script_digest: index.files[&t.script].digest.clone(),
                interface: p.fingerprint(&nodes, &files, false),
                runtime: runtime()?,
            };
            let t = p.tools.get_mut(&node).unwrap();
            t.approval = Some(approval);
            t.version = p.revision + 1;
            "tool-publish"
        }
        Command::Retire { .. } => {
            let t = p
                .tools
                .get_mut(&node)
                .filter(|t| !t.retired)
                .ok_or("no active tool")?;
            t.retired = true;
            "tool-retire"
        }
        Command::List => unreachable!(),
    };
    let detail = json!({"node":node,"task":p.tools[&node].task,"asset":p.tools[&node],"revision":p.revision+1});
    store.commit(event, detail.clone())?;
    compact(&detail)
}

// Keep the project lock across this short, bounded operation. Persist a spent
// grant first, so a crash, failed JSON parse or concurrent start cannot retry it.
pub(super) fn prime(store: &mut Store, ids: &[String]) -> Result<()> {
    if store.state.tools.is_empty() {
        return Ok(());
    }
    for id in ids {
        let t = store.state.task(id)?;
        let blockers = store.state.blockers(id);
        if t.progress != Progress::Pending || !blockers.is_empty() {
            return Err(format!("cannot start {id}: {blockers:?}").into());
        }
    }
    for id in ids {
        for (node, key) in store.state.bindings(id)? {
            let p = &mut store.state;
            let tool = &p.tools[&node];
            if runtime()? != tool.approval.as_ref().unwrap().runtime {
                return Err("tool runtime changed; review the approval".into());
            }
            if let Some(r) = p.tool_results.get(&key) {
                if r.result.is_none() {
                    return Err("tool failed or interrupted".into());
                }
                continue;
            }
            let grant = p.revision + 1;
            p.tool_results.insert(
                key.clone(),
                Receipt {
                    grant,
                    node: node.clone(),
                    elapsed_ms: 0,
                    result: None,
                },
            );
            let detail =
                json!({"task":id,"node":node,"key":key,"grant":grant,"version":tool.version});
            store.commit("tool-start", detail.clone())?;
            let start = Instant::now();
            let result = execute(store, &node);
            let r = store.state.tool_results.get_mut(&key).unwrap();
            r.elapsed_ms = start.elapsed().as_millis() as u64;
            match result {
                Ok(value) => {
                    r.result = Some(value);
                    store.commit("tool-result", detail)?;
                }
                Err(e) => {
                    store.commit("tool-failed", detail)?;
                    return Err(format!("tool {node} failed: {e}").into());
                }
            }
        }
    }
    Ok(())
}

fn execute(store: &Store, node: &str) -> Result<Value> {
    let p = &store.state;
    let t = &p.tools[node];
    let (_, files) = p.asset_inputs(node);
    delivery::inspect(
        &store.root,
        p.integration.as_deref().ok_or("missing integration")?,
        |dir| {
            let mut cmd = verification::sandbox();
            cmd.args(["--tmpfs", "/work"]);
            for file in &files {
                let path = dir.join(file);
                if !source::safe_scope(file)
                    || path.canonicalize()? != path
                    || !path.is_file()
                    || blake3::hash(&fs::read(&path)?).to_hex().as_str()
                        != p.baseline()
                            .files
                            .get(file)
                            .ok_or("unindexed input")?
                            .digest
                {
                    return Err("tool input is not an indexed regular file".into());
                }
                cmd.arg("--ro-bind").arg(path).arg(format!("/work/{file}"));
            }
            let mut child = cmd
                .args([
                    "--remount-ro",
                    "/work",
                    "--chdir",
                    "/work",
                    "--",
                    "/usr/bin/timeout",
                    "-k",
                    "1",
                    "5",
                    "/usr/bin/python3",
                    "-I",
                    "-B",
                    "--",
                ])
                .arg(format!("/work/{}", t.script))
                .stderr(Stdio::null())
                .stdout(Stdio::piped())
                .spawn()?;
            let mut bytes = Vec::new();
            let read = child
                .stdout
                .take()
                .unwrap()
                .take(8193)
                .read_to_end(&mut bytes);
            let status = child.wait()?;
            if read? > 8192 || !status.success() {
                return Err("expected one JSON result within 8 KiB and five seconds".into());
            }
            Ok(serde_json::from_slice(&bytes)?)
        },
    )
}
