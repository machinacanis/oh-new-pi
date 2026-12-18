use super::{consult, text};
use crate::{
    Result, now_ms,
    project::{Decision, Ids, Kind, Node, Progress, Project, Revision, Store, Task},
    skills::Role,
    source,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

#[derive(clap::Args)]
#[group(id = "DesignOptions")]
pub struct Design {
    /// Authorized file or directory, repeatable. Required when designing a graph.
    #[arg(long = "scope")]
    pub(super) scope: Vec<String>,
    #[arg(long, default_value_t = 4)]
    pub(super) max_domains: usize,
    #[arg(long, default_value_t = 16)]
    pub(super) max_tasks: usize,
    #[arg(long)]
    pub(super) architect_model: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Architecture {
    nodes: Vec<Component>,
    contracts: Vec<Contract>,
    decisions: Vec<Proposal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Component {
    id: String,
    domain: String,
    description: String,
    files: Vec<String>,
    uses: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Contract {
    id: String,
    text: String,
    nodes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    id: String,
    text: String,
    nodes: Vec<String>,
    reason: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    tasks: Vec<Work>,
    decisions: Vec<Proposal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Work {
    id: String,
    goal: String,
    accept: String,
    nodes: Vec<String>,
    scope: Vec<String>,
    seconds: u64,
    needs: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Coordination {
    dependencies: Vec<Dependency>,
    decisions: Vec<Proposal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Dependency {
    task: String,
    needs: Vec<String>,
}

fn unique(values: Vec<String>) -> Result<Ids> {
    let mut ids = Ids::new();
    for value in values {
        if !ids.insert(value) {
            return Err("duplicate entry in design list".into());
        }
    }
    Ok(ids)
}

fn fresh(id: &str, exists: bool) -> Result<()> {
    if !source::valid_id(id) || exists {
        return Err(format!("invalid or duplicate design ID {id}").into());
    }
    Ok(())
}

fn paths(paths: &[String], scope: Option<&[String]>) -> Result<()> {
    for path in paths {
        if path.trim().is_empty()
            || path.contains('\0')
            || !source::safe_scope(path)
            || scope.is_some_and(|roots| !roots.iter().any(|s| Path::new(path).starts_with(s)))
        {
            return Err(format!("unsafe path or outside authorized scope: {path}").into());
        }
    }
    Ok(())
}

// Consultations checkpoint their own events. Keep the proposed graph out of Store until all finish.
#[derive(Default, Serialize)]
struct Draft {
    selected: Ids,
    nodes: BTreeMap<String, Node>,
    contracts: BTreeMap<String, Revision>,
    decisions: BTreeMap<String, Decision>,
    tasks: BTreeMap<String, Task>,
}

impl Draft {
    fn check_nodes(&self, p: &Project, ids: &Ids, owner: Option<&str>) -> Result<()> {
        if ids.is_empty() {
            return Err("expected at least one node".into());
        }
        for id in ids {
            let node = self
                .nodes
                .get(id)
                .or_else(|| p.nodes.get(id))
                .ok_or_else(|| format!("unknown node {id}"))?;
            if owner.is_some_and(|domain| domain != node.domain) {
                return Err(format!("node {id} belongs to another domain").into());
            }
        }
        Ok(())
    }

    fn propose(
        &mut self,
        p: &Project,
        rows: Vec<Proposal>,
        role: Role,
        domain: Option<&str>,
    ) -> Result<()> {
        for row in rows {
            fresh(
                &row.id,
                p.decisions.contains_key(&row.id) || self.decisions.contains_key(&row.id),
            )?;
            text(&row.text)?;
            text(&row.reason)?;
            let nodes = unique(row.nodes)?;
            self.check_nodes(p, &nodes, domain)?;
            self.decisions.insert(
                row.id,
                Decision {
                    text: row.text,
                    nodes,
                    reason: row.reason,
                    author: domain.map_or_else(|| role.name(), |d| format!("lead:{d}")),
                    approved_by: None,
                    seen: false,
                    at: now_ms()?,
                },
            );
        }
        Ok(())
    }

    fn architecture(&mut self, p: &Project, plan: Architecture, opts: &Design) -> Result<Ids> {
        let mut domains = Ids::new();
        for row in plan.nodes {
            fresh(&row.id, !self.selected.insert(row.id.clone()))?;
            text(&row.domain)?;
            text(&row.description)?;
            domains.insert(row.domain.clone());
            let uses = unique(row.uses)?;
            if let Some(old) = p.nodes.get(&row.id) {
                if old.domain != row.domain
                    || old.description != row.description
                    || old.files != unique(row.files)?
                    || old.uses != uses
                {
                    return Err(format!("cannot redefine existing node {}", row.id).into());
                }
                continue;
            }
            paths(&row.files, Some(&opts.scope))?;
            self.nodes.insert(
                row.id,
                Node {
                    domain: row.domain,
                    description: row.description,
                    kind: Kind::Intended,
                    files: unique(row.files)?,
                    uses,
                    marked: false,
                },
            );
        }
        if domains.is_empty() || domains.len() > opts.max_domains || domains.len() > opts.max_tasks
        {
            return Err(
                "design needs at least one domain and room for one task per domain within limits"
                    .into(),
            );
        }
        for node in self.nodes.values().filter(|n| !n.uses.is_empty()) {
            self.check_nodes(p, &node.uses, None)?;
        }
        for row in plan.contracts {
            fresh(
                &row.id,
                p.contracts.contains_key(&row.id) || self.contracts.contains_key(&row.id),
            )?;
            text(&row.text)?;
            let nodes = unique(row.nodes)?;
            self.check_nodes(p, &nodes, None)?;
            self.contracts.insert(
                row.id,
                Revision {
                    text: row.text,
                    nodes,
                    at: now_ms()?,
                },
            );
        }
        self.propose(p, plan.decisions, Role::Architect, None)?;
        Ok(domains)
    }

    fn assign(
        &mut self,
        p: &Project,
        domain: &str,
        plan: Plan,
        scope: &[String],
        limit: usize,
    ) -> Result<()> {
        if plan.tasks.is_empty() || plan.tasks.len() > limit {
            return Err(format!("domain {domain} needs 1..={limit} tasks").into());
        }
        for row in plan.tasks {
            fresh(&row.id, self.tasks.contains_key(&row.id))?;
            text(&row.goal)?;
            text(&row.accept)?;
            if row.scope.is_empty() || row.seconds == 0 || row.seconds > u64::MAX / 1000 {
                return Err(format!(
                    "{} requires scope and a positive estimate in seconds",
                    row.id
                )
                .into());
            }
            paths(&row.scope, Some(scope))?;
            let nodes = unique(row.nodes)?;
            self.check_nodes(p, &nodes, Some(domain))?;
            self.tasks.insert(
                row.id,
                Task {
                    owner: domain.into(),
                    goal: row.goal,
                    acceptance: row.accept,
                    nodes,
                    scope: row.scope,
                    seconds: row.seconds,
                    needs: unique(row.needs)?,
                    progress: Progress::Pending,
                    attempts: vec![],
                    claimed: false,
                    paused: None,
                    stale: None,
                    candidate: None,
                    evidence: vec![],
                },
            );
        }
        self.propose(p, plan.decisions, Role::Lead, Some(domain))
    }

    fn coordinate(mut self, p: &mut Project, plan: Coordination) -> Result<()> {
        self.propose(p, plan.decisions, Role::Director, None)?;
        let mut targets = Ids::new();
        for row in plan.dependencies {
            let task = self
                .tasks
                .get_mut(&row.task)
                .ok_or_else(|| format!("unknown task {}", row.task))?;
            if !targets.insert(row.task) || row.needs.is_empty() {
                return Err("expected one nonempty dependency list per target task".into());
            }
            task.needs.extend(unique(row.needs)?);
        }
        p.nodes.extend(self.nodes);
        p.contracts
            .extend(self.contracts.into_iter().map(|(id, c)| (id, vec![c])));
        p.decisions
            .extend(self.decisions.into_iter().map(|(id, d)| (id, vec![d])));
        p.tasks = self.tasks;
        Ok(())
    }
}

const RULES: &str = r#"Inspect relevant source and tests read-only. Return only one JSON object with exactly the indicated fields. Use [] for empty lists. IDs start with an ASCII letter or digit and contain only letters, digits, dot, dash or underscore. Preserve prior records. Put unresolved product, compatibility or risk choices in decisions as {"id":"...","text":"proposal","nodes":["..."],"reason":"evidence and tradeoff"}. Never approve them."#;

pub(super) fn build(
    mut store: Store,
    opts: &Design,
    model: Option<&str>,
    role_seconds: u64,
) -> Result<(Store, Value)> {
    let p = &store.state;
    if !p.tasks.is_empty() {
        return Err("design requires a project without tasks".into());
    }
    if opts.scope.is_empty() || opts.max_domains == 0 || opts.max_tasks == 0 {
        return Err("design requires --scope and positive domain and task limits".into());
    }
    paths(&opts.scope, None)?;
    let commit = p
        .integration
        .clone()
        .ok_or("design requires a Git baseline")?;
    let prior = json!({
        "goal":p.goals.last(), "scope":opts.scope,"max_domains":opts.max_domains,"max_tasks":opts.max_tasks,
        "nodes":p.nodes,
        "contracts":p.contracts.iter().map(|(id,v)| (id, (v.len(),v.last()))).collect::<BTreeMap<_,_>>(),
        "decisions":p.decisions.iter().map(|(id,v)| (id, (v.len(),v.last()))).collect::<BTreeMap<_,_>>()
    }).to_string();
    let prompt = format!(
        r#"ONP_DESIGN_ARCHITECT
{RULES}
Map the goal to intended components and concrete shared contracts. Select at least one node, within the domain limit and with room for one task per domain. New files must be under authorized scope. For work on an existing node repeat its id, domain, description, files and uses unchanged. Reference other existing or proposed nodes by ID in uses. Each selected domain gets a Lead.
{{"nodes":[{{"id":"...","domain":"...","description":"...","files":["path"],"uses":[]}}],"contracts":[{{"id":"...","text":"...","nodes":["..."]}}],"decisions":[]}}
Project (contracts and decisions are [version,record]): {prior}"#
    );
    let architecture;
    (store, architecture) = consult::<Architecture>(
        store,
        Role::Architect,
        "architect",
        &commit,
        opts.architect_model.as_deref().or(model),
        role_seconds,
        prompt,
    )?;
    let mut draft = Draft::default();
    let domains = draft.architecture(&store.state, architecture, opts)?;
    let architecture = serde_json::to_string(&draft)?;
    for (i, domain) in domains.iter().enumerate() {
        let limit = opts.max_tasks - draft.tasks.len() - (domains.len() - i - 1);
        let assignment = json!({"domain":domain,"task_limit":limit});
        let prompt = format!(
            r#"ONP_DESIGN_LEAD {assignment}
{RULES}
Plan 1 to {limit} small, independently checkable tasks for your domain. Cover its assigned work. Reference only your domain's nodes for tasks and decisions. Prefix task and decision IDs with your domain. Give observable acceptance criteria, a positive integer time budget in seconds, and minimal writable paths under scope. Use needs for prerequisite task IDs without cycles. Leave cross-domain ordering to the Director.
{{"tasks":[{{"id":"...","goal":"...","accept":"...","nodes":["..."],"scope":["path"],"seconds":600,"needs":[]}}],"decisions":[]}}
Project: {prior}
Architecture: {architecture}"#
        );
        let plan;
        (store, plan) = consult::<Plan>(
            store,
            Role::Lead,
            domain,
            &commit,
            model,
            role_seconds,
            prompt,
        )?;
        draft.assign(&store.state, domain, plan, &opts.scope, limit)?;
    }
    let prompt = format!(
        r#"ONP_DESIGN_DIRECTOR
{RULES}
Check goal coverage, shared contracts and cross-domain ordering. Add only necessary prerequisite edges, one entry per target, preserving parallel work and avoiding cycles. Use the exact task IDs. Raise unresolved gaps as pending decisions on affected nodes.
{{"dependencies":[{{"task":"consumer","needs":["prerequisite"]}}],"decisions":[]}}
Project: {prior}
Proposed graph: {}"#,
        serde_json::to_string(&draft)?
    );
    let plan;
    (store, plan) = consult::<Coordination>(
        store,
        Role::Director,
        "director",
        &commit,
        model,
        role_seconds,
        prompt,
    )?;
    draft.coordinate(&mut store.state, plan)?;
    let p = &store.state;
    let tasks = p.tasks.keys().collect::<Vec<_>>();
    let pending = p
        .decisions
        .iter()
        .filter_map(|(id, v)| v.last()?.approved_by.is_none().then_some(id))
        .collect::<Vec<_>>();
    let mut result = json!({"tasks":tasks,"domains":domains,"pending":pending});
    // Store validates all references and the complete task DAG before its atomic rename.
    store.commit(
        "design",
        json!({"affected":tasks,"domains":domains,"pending":pending,"scope":opts.scope}),
    )?;
    result["revision"] = json!(store.state.revision);
    Ok((store, result))
}
