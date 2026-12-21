use crate::{
    Result, context, delivery, now_ms,
    project::{Ids, Kind, Progress, Project, Revision, Store, Task},
    schedule,
    skills::Role,
    source, workflow,
};
use clap::{Subcommand, ValueEnum};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
};

#[derive(Clone, Copy, ValueEnum)]
pub enum View {
    Components,
    Tasks,
    Files,
    Sequence,
    State,
    Json,
}

#[derive(Subcommand)]
pub enum ProjectCommand {
    #[command(hide = true)]
    Init {
        goal: String,
        #[arg(long)]
        map: Option<std::path::PathBuf>,
    },
    #[command(flatten)]
    Organization(crate::organization::Command),
    /// Apply a scoped JSON graph change (- reads stdin). Requires --at-revision.
    Map { file: std::path::PathBuf },
    /// Sample workspace names and Git HEAD without initializing or loading a project.
    Overview {
        /// Maximum examples per group (1–10).
        #[arg(long, default_value_t = 5)]
        limit: usize,
    },
    /// Show delivery, budget, ready work and blockers.
    Status,
    /// Compact control panel snapshot. Returns just the revision when unchanged.
    Panel {
        #[arg(long)]
        since: Option<u64>,
    },
    /// Compact JSON for planning. In a worktree show just the current assignment.
    Brief {
        #[arg(long)]
        domain: Option<String>,
        #[arg(long, default_value_t = 5)]
        limit: usize,
    },
    /// Derive next action, constraints, code locations and reusable evidence from the graph.
    Route(crate::route::Query),
    /// Manage graph-owned data tools. Mutations require trusted operator approval.
    #[command(subcommand)]
    Tool(workflow::assets::Command),
    /// Persist a finding or challenge an experience version supplied to this attempt.
    Finding(crate::knowledge::Finding),
    #[command(hide = true)]
    Compacted { event: String },
    /// Retain the current advice after investigating its counterexamples.
    Uphold {
        id: String,
        version: usize,
        #[arg(long)]
        by: String,
        #[arg(long)]
        evidence: String,
    },
    /// Record evidence or a blocker from inside the assigned worktree.
    Handoff {
        text: String,
        #[arg(long)]
        blocked: bool,
    },
    /// Record a project update for exactly one live attempt. The latest text wins per topic.
    Notify {
        id: String,
        attempt: String,
        topic: String,
        text: String,
    },
    /// Read current updates for this worktree without acknowledging them.
    Updates {
        #[arg(long, default_value_t = 0)]
        since: u64,
        #[arg(long, default_value = "4")]
        limit: std::num::NonZeroUsize,
    },
    /// Rebuild source associations and invalidate affected work.
    Scan,
    /// Inspect marker consistency and unindexed changes without editing the project.
    Verify,
    /// Render Mermaid diagrams or a machine-readable graph.
    Graph {
        #[arg(value_enum, default_value = "components")]
        view: View,
        #[arg(long)]
        domain: Option<String>,
        #[arg(long)]
        integration: bool,
    },
    /// Look up architecture, source symbols, contracts, tasks and experience.
    Find { query: String },
    /// Create or update an architecture node and its outgoing runtime dependencies.
    Node {
        id: String,
        description: String,
        #[arg(long)]
        domain: String,
        #[arg(long, value_enum, default_value = "intended")]
        kind: Kind,
        #[arg(long = "file")]
        files: Vec<String>,
        #[arg(long)]
        uses: Vec<String>,
    },
    /// Record ordered business messages. Each step is 'sender receiver message'.
    Flow {
        id: String,
        #[arg(long = "step", required = true)]
        steps: Vec<String>,
    },
    /// Propose a versioned decision. Affected work waits for approval.
    Decide {
        id: String,
        text: String,
        #[arg(long)]
        author: String,
        #[arg(long)]
        reason: String,
        #[arg(long = "node", required = true)]
        nodes: Vec<String>,
    },
    /// Record or revise domain experience bound to nodes and current contracts.
    Experience {
        id: String,
        text: String,
        /// Expected previous version. Required when resolving a challenge.
        #[arg(long)]
        version: Option<usize>,
        #[arg(long)]
        author: String,
        #[arg(long)]
        evidence: String,
        #[arg(long)]
        condition: String,
        #[arg(long)]
        reconsider: String,
        #[arg(long = "node", required = true)]
        nodes: Vec<String>,
    },
    /// Retire current domain experience while keeping its history and reason.
    Retire {
        id: String,
        #[arg(long)]
        version: Option<usize>,
        #[arg(long)]
        by: String,
        #[arg(long)]
        reason: String,
    },
    /// Mark the displayed version as read, without approving it.
    Seen { id: String, version: usize },
    /// Mark all displayed versions as read atomically, without approving them.
    SeenBatch {
        #[arg(required = true, value_name = "ID:VERSION")]
        versions: Vec<String>,
    },
    /// Approve this exact version of a pending decision.
    Approve {
        id: String,
        version: usize,
        by: String,
    },
    /// Trace consumers and downstream tasks from a node, contract, experience, file or task.
    Impact { target: String },
    /// Replace the project goal and invalidate affected work.
    Goal { text: String },
    /// Publish a contract revision and invalidate affected consumers.
    Contract {
        id: String,
        text: String,
        #[arg(long = "node", required = true)]
        nodes: Vec<String>,
    },
    /// Register work with an owner, acceptance criterion and write scope.
    Task(schedule::TaskInput),
    /// Register a JSON array of tasks atomically. Use - for stdin.
    Batch { file: std::path::PathBuf },
    /// Preview one compatible wave of ready work without reserving it.
    Plan {
        #[arg(long)]
        domain: Option<String>,
        #[arg(long)]
        parallel: Option<std::num::NonZeroUsize>,
    },
    /// Compact events after a revision. Resume with the returned next cursor.
    Changes {
        /// Only events about or affecting this task, plus its current next action.
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        since: u64,
        #[arg(long, default_value = "20")]
        limit: std::num::NonZeroUsize,
    },
    /// Current delivery state and counts of events after a revision.
    Summary {
        #[arg(long, default_value_t = 0)]
        since: u64,
    },
    /// Replace a task's prerequisites. Pass no prerequisites to remove them.
    Depends { id: String, needs: Vec<String> },
    /// Print ready work ordered by remaining critical path.
    Ready,
    /// Build a role-specific task card with the latest contracts.
    Context(context::Context),
    /// List project revisions or the history of a task, contract, decision, experience or flow.
    History { id: Option<String> },
    /// Report unsynced references, active work and current recovery options.
    Recover,
    #[command(flatten)]
    Selection(crate::selection::Command),
    #[command(flatten)]
    Execution(workflow::Execution),
}

pub fn compact(value: &Value) -> Result<()> {
    serde_json::to_writer(std::io::stdout().lock(), value)?;
    println!();
    Ok(())
}

pub fn print(value: &Value) -> Result<()> {
    serde_json::to_writer_pretty(std::io::stdout().lock(), value)?;
    println!();
    Ok(())
}

impl Task {
    fn next_action(&self, blockers: usize, now: u64) -> &'static str {
        if self.claimed {
            "await_user"
        } else if let Some(a) = self.active() {
            if blockers != 0 || now.saturating_sub(a.started) >= a.reserved_ms {
                "recover"
            } else if a.handoffs.last().is_some_and(|h| h.blocked) {
                "inspect_handoff"
            } else {
                "monitor"
            }
        } else if self.paused.is_some() {
            "paused"
        } else if self.stale.is_some() && blockers == 1 {
            if self.progress == Progress::Integrated {
                "recheck"
            } else {
                "reopen"
            }
        } else if blockers != 0 {
            "wait"
        } else {
            match self.progress {
                Progress::Pending => "dispatch",
                Progress::Review if self.needs_lead_review() => "lead_review",
                Progress::Review => "accept",
                Progress::Accepted => "merge",
                Progress::Integrated => "integrated",
                Progress::Running => unreachable!("validated running task has an attempt"),
            }
        }
    }
}

// Both views visit tasks in critical-path order. Resolve ties in that order,
// before the brief truncates each group. This is a discussion cue, never a grant.
#[derive(Default)]
struct Focus<'a> {
    task: Option<(&'a str, &'static str)>,
}

impl<'a> Focus<'a> {
    fn consider(&mut self, id: &'a str, next: &'static str) {
        let rank = |action: &str| match action {
            "recover" | "inspect_handoff" => 0,
            "lead_review" | "accept" | "merge" | "recheck" | "reopen" => 1,
            "dispatch" => 2,
            "paused" | "await_user" => 3,
            "monitor" => 4,
            _ => 5,
        };
        if next != "integrated" && self.task.is_none_or(|(_, old)| rank(next) < rank(old)) {
            self.task = Some((id, next));
        }
    }

    fn describe(&self, p: &Project, now: u64) -> Value {
        if let Some(c) = &p.consultation {
            let next = if now.saturating_sub(c.started) >= c.reserved_ms {
                "recover_role"
            } else {
                "consultation"
            };
            return json!({"next":next,"role":c.role,"id":c.id,"label":c.label});
        }
        if !matches!(self.task, Some((_, "recover" | "inspect_handoff")))
            && let Some((id, versions)) = p
                .decisions
                .iter()
                .find(|(_, v)| v.last().unwrap().approved_by.is_none())
        {
            let d = versions.last().unwrap();
            return json!({"next":"decision","id":id,"version":versions.len(),"text":d.text,"reason":d.reason});
        }
        if let Some((id, next)) = self.task {
            let t = &p.tasks[id];
            let mut cue = json!({"next":next,"task":id,"goal":t.goal});
            if next == "wait" && p.integration.is_none() && t.progress == Progress::Pending {
                cue["next"] = json!("baseline");
            }
            if let Some(a) = t.active() {
                cue["attempt"] = json!(a.id);
            }
            return cue;
        }
        let next = if p.nodes.is_empty() {
            "map"
        } else if p.tasks.is_empty() {
            "plan"
        } else if p.stable.is_some() && p.stable == p.integration {
            "stable"
        } else {
            "release"
        };
        json!({"next":next})
    }
}

impl Project {
    pub fn budget(&self) -> (u64, u64, usize) {
        let mut used = self.consultation_ms;
        let mut reserved = self.consultation.as_ref().map_or(0, |c| c.reserved_ms);
        let mut running = usize::from(self.consultation.is_some());
        for consultation in &self.parallel_consultations {
            reserved = reserved.saturating_add(consultation.reserved_ms);
            running += 1;
        }
        for a in self.tasks.values().flat_map(|t| &t.attempts) {
            if let Some(elapsed) = a.settled_ms {
                used = used.saturating_add(elapsed);
            } else {
                reserved = reserved.saturating_add(a.reserved_ms);
                running += 1;
            }
        }
        (used, reserved, running)
    }

    pub fn blockers(&self, id: &str) -> Vec<String> {
        self.blockers_at(id, &self.pending_decisions(), self.budget())
    }

    pub(crate) fn blockers_at(
        &self,
        id: &str,
        pending: &Ids,
        budget: (u64, u64, usize),
    ) -> Vec<String> {
        let task = &self.tasks[id];
        let mut reasons = vec![];
        if task.claimed {
            reasons.push("held by user".into());
        }
        if pending.contains(id) {
            reasons.push("pending decision".into());
        }
        if let Some(reason) = &task.paused {
            reasons.push(format!("paused: {reason}"));
        }
        if let Some(reason) = &task.stale {
            reasons.push(format!("requires review: {reason}"));
        }
        for dep in &task.needs {
            if !self.tasks[dep].done() {
                reasons.push(format!("waiting for {dep}"));
            }
        }
        if task.progress == Progress::Pending {
            reasons.extend(self.division_issues(id));
            reasons.extend(self.tool_blockers(id));
            if self.integration.is_none() {
                reasons.push("missing Git baseline".into());
            }
            let (used, reserved, running) = budget;
            if running >= self.concurrency {
                reasons.push("concurrency limit".into());
            }
            if self.budget_ms.is_some_and(|total| {
                total.saturating_sub(used).saturating_sub(reserved) < task.seconds * 1000
            }) {
                reasons.push("insufficient time budget".into());
            }
            for (other, t) in &self.tasks {
                if other != id && (t.active().is_some() || t.claimed) && schedule::overlaps(t, task)
                {
                    reasons.push(format!("scope held by {other}"));
                }
            }
        }
        reasons
    }

    fn queue(&self, only_ready: bool) -> Result<Vec<Value>> {
        let priority = self.priorities()?;
        let mut ids: Vec<_> = self.tasks.keys().collect();
        ids.sort_by_key(|id| Reverse(priority[*id]));
        let mut rows = vec![];
        let pending = self.pending_decisions();
        let budget = self.budget();
        for id in ids {
            let t = &self.tasks[id];
            let blockers = self.blockers_at(id, &pending, budget);
            let ready = t.progress == Progress::Pending && blockers.is_empty();
            if only_ready && !ready {
                continue;
            }
            rows.push(json!({"id":id,"owner":t.owner,"goal":t.goal,"progress":t.progress,"ready":ready,"critical_seconds":priority[id],"blockers":blockers,"attempt":t.active().map(|a|&a.id),"candidate":t.candidate}));
        }
        Ok(rows)
    }

    pub(crate) fn task_action(&self, id: &str, blockers: &[String], now: u64) -> Value {
        let t = &self.tasks[id];
        let next = t.next_action(blockers.len(), now);
        let mut action = json!({"owner": t.owner, "next":next});
        if let Some(lead) = self.task_lead(t) {
            action["lead"] = json!(lead.name);
            action["direct"] = json!(t.direct);
        }
        if !t.claimed
            && let Some(a) = t.active()
        {
            action["attempt"] = json!(a.id);
            action["remaining_ms"] =
                json!(a.reserved_ms.saturating_sub(now.saturating_sub(a.started)));
        } else if next == "dispatch" {
            action["seconds"] = json!(t.seconds);
        }
        if !blockers.is_empty() {
            action["blockers"] = json!(blockers);
        }
        action
    }

    fn brief(&self, domain: Option<&str>, limit: usize) -> Result<Value> {
        let priorities = self.priorities()?;
        let budget @ (spent, reserved, running) = self.budget();
        let pending = self.pending_decisions();
        let now = now_ms()?;
        let mut actions = serde_json::Map::new();
        let mut ready = Vec::new();
        let mut active = Vec::new();
        let mut waiting = Vec::new();
        let mut review = Vec::new();
        let mut done = 0;
        let mut focus = Focus::default();
        let mut scoped: Vec<_> = self
            .tasks
            .iter()
            .filter(|(_, t)| {
                domain.is_none_or(|d| t.nodes.iter().any(|n| self.nodes[n].domain == d))
            })
            .collect();
        scoped.sort_by_key(|(id, _)| Reverse(priorities[*id]));
        for (id, t) in scoped {
            let blockers = self.blockers_at(id, &pending, budget);
            let group = if !blockers.is_empty() {
                &mut waiting
            } else {
                match t.progress {
                    Progress::Pending => &mut ready,
                    Progress::Running => &mut active,
                    Progress::Review | Progress::Accepted => &mut review,
                    Progress::Integrated => {
                        done += 1;
                        continue;
                    }
                }
            };
            focus.consider(id, t.next_action(blockers.len(), now));
            if group.len() < limit {
                let mut action = self.task_action(id, &blockers, now);
                if t.progress == Progress::Pending {
                    action["critical_seconds"] = json!(priorities[id]);
                }
                actions.insert(id.clone(), action);
            }
            group.push(id);
        }
        let pending_versions: Vec<_> = self
            .decisions
            .iter()
            .filter_map(|(id, versions)| {
                let d = versions.last()?;
                if d.approved_by.is_some() {
                    return None;
                }
                if let Some(domain) = domain
                    && !d.nodes.iter().any(|n| self.nodes[n].domain == domain)
                {
                    let (_, affected) = self.impact(d.nodes.clone(), &Ids::new(), Ids::new());
                    if !affected.iter().any(|id| {
                        self.tasks[id]
                            .nodes
                            .iter()
                            .any(|n| self.nodes[n].domain == domain)
                    }) {
                        return None;
                    }
                }
                Some(json!({"id":id,"version":versions.len()}))
            })
            .take(limit)
            .collect();
        let group =
            |ids: Vec<&String>| json!({"count":ids.len(),"ids":&ids[..ids.len().min(limit)]});
        Ok(json!({
            "revision": self.revision,
            "goal": self.goals.last(),
            "domain": domain,
            "team": self.team_slice(domain, limit, limit.min(2)),
            "focus": (domain.is_none() && limit > 0).then(|| focus.describe(self, now)),
            "ready": group(ready),
            "running": group(active),
            "waiting": group(waiting),
            "review": group(review),
            "integrated": done,
            "actions": actions,
            "pending_decisions": pending_versions,
            "release_candidate": domain.is_none() && done > 0 && done == self.tasks.len()
                && self.decisions.values().all(|v| v.last().unwrap().approved_by.is_some()),
            "stable": self.stable,
            "integration": self.integration,
            "free_slots": self.concurrency.saturating_sub(running),
            "available_ms": self.budget_ms.map(|b| b.saturating_sub(spent).saturating_sub(reserved)),
            "experience_review": self.experiences_needing_review(domain, limit),
        }))
    }

    fn status(&self) -> Result<Value> {
        let (used, reserved, running) = self.budget();
        let decisions = self
            .decisions_for(&self.nodes.keys().cloned().collect())
            .into_iter()
            .filter(|v| v["decision"]["seen"] != true || v["decision"]["approved_by"].is_null())
            .collect::<Vec<_>>();
        let mut state = json!({
            "goal": self.goals.last(),
            "revision": self.revision,
            "goal_version": self.goals.len(),
            "team": self.team(),
            "schema": self.schema,
            "nodes": self.nodes.len(),
            "files": self.index.files.len(),
            "contracts": self.contracts.len(),
            "experiences": self.experiences.len(),
            "experience_review": self.experiences_needing_review(None, usize::MAX),
            "integration": self.integration,
            "stable": self.stable,
            "releases": self.releases.len(),
            "budget_ms": self.budget_ms,
            "spent_ms": used,
            "reserved_ms": reserved,
            "concurrency": self.concurrency,
            "consultation": self.consultation,
            "parallel_consultations": self.parallel_consultations,
            "consultation_ms": self.consultation_ms,
            "running": running,
            "issues": self.issues(),
        });
        state["decisions"] = Value::Array(decisions);
        state["tasks"] = Value::Array(self.queue(false)?);
        Ok(state)
    }

    fn panel(&self, since: Option<u64>) -> Result<Value> {
        if since == Some(self.revision) {
            return Ok(json!({"revision":self.revision}));
        }
        let now = now_ms()?;
        let mut state = self.status()?;
        let domains: BTreeSet<_> = self.nodes.values().map(|n| &n.domain).collect();
        state["domains"] = json!(domains);
        state["last_release_check"] = self.last_release_check().unwrap_or(Value::Null);
        let recent = &self.log[self.log.len().saturating_sub(12)..];
        state["events"] = Value::Array(
            recent
                .iter()
                .map(|e| schedule::event_summary(e, true))
                .collect(),
        );

        let mut running = BTreeMap::new();
        let mut focus = Focus::default();
        for row in state["tasks"].as_array_mut().unwrap() {
            let (id, t) = self
                .tasks
                .get_key_value(row["id"].as_str().unwrap())
                .unwrap();
            let active = t.active();
            row["scope"] = json!(t.scope);
            row["acceptance"] = json!(t.acceptance);
            row["needs"] = json!(t.needs);
            row["seconds"] = json!(t.seconds);
            let next = t.next_action(row["blockers"].as_array().unwrap().len(), now);
            focus.consider(id, next);
            row["next"] = json!(next);
            row["claimed"] = json!(t.claimed);
            row["paused"] = json!(t.paused);
            row["stale"] = json!(t.stale);
            row["worker"] = json!(active.map(|a| &a.worker));
            row["lead"] = json!(self.task_lead(t).map(|a| &a.name));
            row["direct"] = json!(t.direct);
            row["deadline_ms"] = json!(active.map(|a| a.started.saturating_add(a.reserved_ms)));
            row["handoff"] = active
                .and_then(|a| a.handoffs.last())
                .map_or(Value::Null, |h| json!({"text":h.text,"blocked":h.blocked}));
            row["last_check"] = t.last_check().unwrap_or(Value::Null);
            row["agent"] = Value::Null;
            row["job"] = Value::Null;
            if let Some(a) = active {
                running.insert((id.as_str(), a.id.as_str()), row);
            }
        }
        // Bindings are recorded after reservation. Never carry one over to a retry.
        for event in self.log.iter().rev() {
            if running.is_empty() {
                break;
            }
            if !matches!(event["action"].as_str(), Some("bind" | "start")) {
                continue;
            }
            let detail = &event["detail"];
            if let (Some(task), Some(attempt)) =
                (detail["task"].as_str(), detail["attempt"].as_str())
                && let Some(row) = running.remove(&(task, attempt))
                && event["action"] == "bind"
            {
                row["agent"] = detail["agent"].clone();
                row["job"] = detail["job"].clone();
            }
        }
        state["focus"] = focus.describe(self, now);
        Ok(state)
    }

    fn find(&self, q: &str) -> Value {
        let files: Vec<_> = self
            .index
            .files
            .iter()
            .filter(|(p, f)| p.contains(q) || f.symbols.keys().any(|s| s.contains(q)))
            .map(|(p, f)| json!({"path":p,"symbols":f.symbols,"imports":f.imports}))
            .collect();
        let nodes:Vec<_>=self.nodes.iter().filter(|(id,n)|id.contains(q)||n.description.contains(q)||n.domain.contains(q)||self.files_for(id).iter().any(|p|p.contains(q)||self.index.files.get(p).is_some_and(|f|f.symbols.keys().any(|s|s.contains(q))))).map(|(id,n)|json!({"id":id,"node":n,"markers":self.index.markers.get(id),"contracts":self.contracts_for(&Ids::from([id.clone()])),"tasks":self.tasks.iter().filter(|(_,t)|t.nodes.contains(id)).map(|(k,_)|k).collect::<Vec<_>>()})).collect();
        let experiences: Vec<_> = self
            .experiences
            .iter()
            .filter_map(|(id, versions)| {
                let e = versions.last()?;
                (id.contains(q)
                    || e.text.contains(q)
                    || e.condition.contains(q)
                    || e.reconsider.contains(q)
                    || e.evidence.contains(q)
                    || e.nodes.iter().any(|node| node.contains(q)))
                .then(|| {
                    json!({
                        "id": id,
                        "version": versions.len(),
                        "status": self.experience_status(e),
                        "experience": e
                    })
                })
            })
            .collect();
        json!({"files":files,"nodes":nodes,"contract":self.contracts.get(q),"task":self.tasks.get(q),"experiences":experiences})
    }

    fn render(&self, view: View, domain: Option<String>) -> Result<()> {
        let included = |id: &str| domain.as_ref().is_none_or(|d| self.nodes[id].domain == *d);
        let label = |s: &str| {
            s.chars()
                .map(|c| {
                    if c.is_alphanumeric() || "_-. /".contains(c) {
                        c
                    } else {
                        ' '
                    }
                })
                .collect::<String>()
        };
        let key = |s: &str| format!("n{}", &blake3::hash(s.as_bytes()).to_hex()[..16]);
        match view {
            View::Json => {
                let nodes = self
                    .nodes
                    .iter()
                    .filter(|(id, _)| included(id))
                    .collect::<std::collections::BTreeMap<_, _>>();
                let tasks = self
                    .tasks
                    .iter()
                    .filter(|(_, t)| t.nodes.iter().any(|n| included(n)))
                    .collect::<std::collections::BTreeMap<_, _>>();
                let paths: Ids = nodes.keys().flat_map(|id| self.files_for(id)).collect();
                let files = self
                    .index
                    .files
                    .iter()
                    .filter(|(p, _)| domain.is_none() || paths.contains(*p))
                    .collect::<std::collections::BTreeMap<_, _>>();
                let flows = self
                    .flows
                    .iter()
                    .filter(|(_, steps)| steps.iter().any(|s| included(&s.from) || included(&s.to)))
                    .collect::<std::collections::BTreeMap<_, _>>();
                let contracts = self
                    .contracts
                    .iter()
                    .filter(|(_, v)| v.last().unwrap().nodes.iter().any(|n| included(n)))
                    .collect::<std::collections::BTreeMap<_, _>>();
                let markers = self
                    .index
                    .markers
                    .iter()
                    .filter(|(id, _)| included(id))
                    .collect::<std::collections::BTreeMap<_, _>>();
                print(
                    &json!({"revision":self.revision,"goal":self.goals.last(),"team":self.team_report(domain.as_deref(),None),"nodes":nodes,"contracts":contracts,"flows":flows,"decisions":self.decisions_for(&nodes.keys().copied().cloned().collect()),"tasks":tasks,"files":files,"markers":markers,"tools":self.catalog(Some(&nodes.keys().copied().cloned().collect()))}),
                )?
            }
            View::Components => {
                println!("flowchart LR");
                for (id, n) in &self.nodes {
                    if included(id) {
                        println!(
                            "  {}[\"{} · {} · {:?}\"]",
                            key(id),
                            id,
                            label(&n.description),
                            n.kind
                        );
                        for dep in &n.uses {
                            if !included(dep) {
                                println!("  {}[\"{}\"]", key(dep), dep);
                            }
                            println!("  {} -->|uses| {}", key(id), key(dep));
                        }
                    }
                }
                for (id, versions) in &self.contracts {
                    for node in &versions.last().unwrap().nodes {
                        if included(node) {
                            println!(
                                "  c{}[\"{} v{}\"] -.->|contract| {}",
                                key(id),
                                id,
                                versions.len(),
                                key(node)
                            );
                        }
                    }
                }
            }
            View::Tasks => {
                println!("flowchart LR");
                for (id, t) in &self.tasks {
                    if t.nodes.iter().any(|n| included(n)) {
                        println!(
                            "  {}[\"{} · {} · {:?}\"]",
                            key(id),
                            id,
                            label(&t.owner),
                            t.progress
                        );
                        for dep in &t.needs {
                            println!("  {} --> {}", key(dep), key(id));
                        }
                    }
                }
            }
            View::Files => {
                println!("flowchart LR");
                let filter: Ids = self
                    .nodes
                    .keys()
                    .filter(|id| included(id))
                    .flat_map(|id| self.files_for(id))
                    .collect();
                for (p, f) in &self.index.files {
                    if domain.is_none() || filter.contains(p) {
                        println!("  {}[\"{}\"]", key(p), label(p));
                        for target in &f.imports {
                            println!("  {} --> {}[\"{}\"]", key(p), key(target), label(target));
                        }
                    }
                }
            }
            View::Sequence => {
                println!("sequenceDiagram");
                if self.flows.is_empty() {
                    for e in &self.log {
                        if let Some(id) = e["detail"]["task"].as_str()
                            && self
                                .tasks
                                .get(id)
                                .is_some_and(|t| t.nodes.iter().any(|n| included(n)))
                        {
                            println!(
                                "  Harness->>Task_{}: {} {}",
                                key(id),
                                id,
                                label(e["action"].as_str().unwrap_or_default())
                            );
                        }
                    }
                } else {
                    let mut seen = Ids::new();
                    for (id, steps) in &self.flows {
                        for step in steps
                            .iter()
                            .filter(|s| included(&s.from) || included(&s.to))
                        {
                            for node in [&step.from, &step.to] {
                                if seen.insert(node.clone()) {
                                    println!("  participant {} as {}", key(node), node);
                                }
                            }
                            println!(
                                "  {}->>{}: {} / {}",
                                key(&step.from),
                                key(&step.to),
                                id,
                                label(&step.text)
                            );
                        }
                    }
                }
            }
            View::State => {
                println!("stateDiagram-v2");
                for (id, t) in &self.tasks {
                    if t.nodes.iter().any(|n| included(n)) {
                        let k = key(id);
                        println!("  state \"{id} · {:?}\" as {k} {{", t.progress);
                        let mut last = "[*]".to_owned();
                        for e in self.log.iter().filter(|e| e["detail"]["task"] == *id) {
                            let action = e["action"].as_str().unwrap_or_default();
                            let state = match action {
                                "task" | "reopen" | "reject" | "return" => "Pending",
                                "start" => "Running",
                                "submit" => "Review",
                                "accept" => "Accepted",
                                "merge" | "recheck" => "Integrated",
                                "handback" if last.ends_with("Running") => "Pending",
                                _ => continue,
                            };
                            println!("    {last} --> {k}_{state}: {action}");
                            last = format!("{k}_{state}");
                        }
                        println!("  }}");
                    }
                }
            }
        }
        Ok(())
    }
}

pub fn drift(old: &source::Index, new: &source::Index) -> Ids {
    old.files
        .keys()
        .chain(new.files.keys())
        .filter(|path| old.files.get(*path) != new.files.get(*path))
        .cloned()
        .collect()
}

pub fn refresh(store: &mut Store, save: bool) -> Result<Value> {
    let index = source::scan(&store.root)?;
    let project = &mut store.state;
    let paths = drift(&project.index, &index);
    let (mut nodes, mut tasks) = project.impact(Ids::new(), &paths, Ids::new());
    project.refresh(index);
    (nodes, tasks) = project.impact(nodes, &paths, tasks);
    let summary = json!({"paths":paths,"nodes":nodes,"tasks":tasks,"issues":project.issues()});
    if save && !paths.is_empty() {
        project.invalidate(&tasks, "source changed outside the integration tree");
        store.commit("scan", summary.clone())?;
    }
    Ok(summary)
}

fn decision<'a>(
    p: &'a mut Project,
    id: &str,
    version: usize,
) -> Result<&'a mut crate::project::Decision> {
    p.decisions
        .get_mut(id)
        .filter(|v| v.len() == version)
        .and_then(|v| v.last_mut())
        .ok_or_else(|| "unknown or superseded decision version".into())
}

pub fn execute_worker(
    command: ProjectCommand,
    root: std::path::PathBuf,
    attempt: &str,
) -> Result<()> {
    use ProjectCommand::*;
    let mut store = Store::open_at(root)?;
    let (id, t) = store
        .state
        .tasks
        .iter()
        .find(|(_, t)| t.active().is_some_and(|a| a.id == attempt))
        .ok_or("attempt is no longer active")?;
    workflow::live(t, attempt)?;
    if !matches!(
        command,
        Handoff { blocked: true, .. } | Updates { .. } | Brief { .. }
    ) {
        store.state.require_inputs(id)?;
    }
    let a = t.active().unwrap();
    match command {
        Route(query) if query.id.as_ref().is_none_or(|task|task==id) => crate::route::show(&store,id,Some(attempt),query),
        Brief { domain: None, .. } => compact(&json!({
            "revision":store.state.revision,"id":id,"goal":t.goal,"owner":t.owner,"attempt":attempt,
            "scope":t.scope,"acceptance":t.acceptance,
            "remaining_ms":a.reserved_ms.saturating_sub(now_ms()?.saturating_sub(a.started)),
            "checkpoint":a.checkpoint,"handoff":a.handoffs.last()
        })),
        Updates { since, limit } => {
            let mut page = store.state.updates(attempt, since, limit)?;
            let now = now_ms()?;
            if workflow::budget_warning(a, now) {
                page["remaining_ms"] = json!(a.reserved_ms.saturating_sub(now.saturating_sub(a.started)));
            }
            compact(&page)
        },
        Context(options) if options.id.as_ref().is_none_or(|task|task==id) && matches!(options.role, Role::Worker) => {
            let limits = options.limits(a.context_limits);
            let task = id.clone();
            crate::knowledge::restore(store, task, limits, None)
        }
        Compacted { event } => {
            let limits = a.context_limits;
            let task = id.clone();
            crate::knowledge::restore(store, task, Some(limits), Some(event))
        }
        Finding(finding) => {
            let task = id.clone();
            crate::knowledge::record(store, task, finding)
        }
        Handoff { text, blocked } => {
            if text.trim().is_empty() {
                return Err("handoff requires evidence or a reason".into());
            }
            let detail = json!({"task":id,"attempt":attempt,"blocked":blocked});
            let id = id.clone();
            let task = store.state.tasks.get_mut(&id).unwrap();
            task.attempts.last_mut().unwrap().handoffs.push(crate::project::Handoff {
                at: now_ms()?, text, blocked,
            });
            store.commit("handoff", detail.clone())?;
            compact(&detail)
        }
        Execution(workflow::Execution::Checkpoint { id: task, attempt: key }) => {
            if task.as_ref().is_some_and(|value| value != id) || key.as_deref().is_some_and(|value| value != attempt) {
                return Err("checkpoint must match this assignment".into());
            }
            let action = workflow::Execution::Checkpoint { id: Some(id.clone()), attempt: Some(attempt.into()) };
            workflow::execute(store, action)
        }
        _ => Err("assigned worktree permits only brief, route, context, updates, finding, handoff and matching checkpoint commands".into()),
    }
}

pub fn execute(command: ProjectCommand, at_revision: Option<u64>) -> Result<()> {
    use ProjectCommand::*;
    if at_revision.is_some() && matches!(command, Init { .. } | Batch { .. }) {
        return Err("--at-revision cannot be used with init or batch".into());
    }
    if let Overview { limit } = command {
        if at_revision.is_some() {
            return Err("overview samples the workspace, not a project revision".into());
        }
        if !(1..=10).contains(&limit) {
            return Err("overview requires --limit between 1 and 10".into());
        }
        let cwd = std::env::current_dir()?;
        let root = crate::project::find_root(&cwd)?;
        let workspace = root.as_deref().unwrap_or(&cwd);
        let mut result = source::overview(workspace, limit)?;
        result["initialized"] = json!(root.is_some());
        result["head"] = json!(delivery::head(workspace)?);
        return compact(&result);
    }
    if let Init { goal, map } = command {
        crate::organization::director()?;
        let graph = map.as_deref().map(crate::mapping::initial).transpose()?;
        let store = Store::init(goal, graph)?;
        return if map.is_some() {
            compact(&store.state.brief(None, 2)?)
        } else {
            print(&store.state.status()?)
        };
    }
    if let Map { file } = command {
        return crate::mapping::apply(&file, at_revision.ok_or("map requires --at-revision REV")?);
    }
    if let Organization(action) = command {
        return crate::organization::execute(action, at_revision);
    }
    if let Batch { file } = command {
        return schedule::batch(&file);
    }
    let mut store = Store::open()?;
    let p = &mut store.state;
    if let Some(expected) = at_revision
        && expected != p.revision
    {
        return Err(format!("project changed since revision {expected} (current revision {}). Refresh and try again", p.revision).into());
    }
    if matches!(command, Experience { .. } | Retire { .. } | Uphold { .. }) {
        crate::selection::manager().map_err(|_| "experience review requires a Lead or Director")?;
    }
    let (event, detail) = match command {
        Init { .. } | Batch { .. } | Organization(_) | Map { .. } | Overview { .. } => {
            unreachable!()
        }
        Tool(action) => return workflow::assets::manage(store, action, at_revision),
        Route(query) => {
            let id = query
                .id
                .clone()
                .ok_or("provide a task ID outside a reserved worktree")?;
            return crate::route::show(&store, &id, None, query);
        }
        Plan { domain, parallel } => {
            return compact(&json!(p.plan(
                domain.as_deref(),
                parallel.map_or(p.concurrency, |n| n.get())
            )?));
        }
        Changes { task, since, limit } => {
            return compact(&p.changes(task.as_deref(), since, limit)?);
        }
        Updates { .. } => return Err("run onp updates in an active ONP worktree".into()),
        Notify {
            id,
            attempt,
            topic,
            text,
        } => {
            workflow::live(p.task(&id)?, &attempt)?;
            if !source::valid_id(&topic) || topic.len() > 64 {
                return Err("expected a topic ID of at most 64 bytes".into());
            }
            if text.trim().is_empty() || text.len() > 1024 {
                return Err("expected nonempty update text of at most 1024 bytes".into());
            }
            let mut receipt = json!({"task":id,"attempt":attempt,"topic":topic});
            let previous = p
                .notifications(&attempt, 0)?
                .find(|event| event["detail"]["topic"] == topic);
            if let Some(event) = previous.filter(|event| event["detail"]["text"] == text) {
                receipt["revision"] = event["revision"].clone();
            } else {
                store.commit(
                    "notify",
                    json!({"task":id,"attempt":attempt,"topic":topic,"text":text}),
                )?;
                receipt["revision"] = json!(store.state.revision);
            }
            return compact(&receipt);
        }
        Summary { since } => return compact(&p.summary(since)?),
        Status => return print(&p.status()?),
        Panel { since } => return compact(&p.panel(since)?),
        Brief { domain, limit } => return compact(&p.brief(domain.as_deref(), limit)?),
        Finding(_) | Compacted { .. } => return Err("requires an active ONP worktree".into()),
        Handoff { .. } => return Err("run onp handoff in an active ONP worktree".into()),
        Ready => return print(&Value::Array(p.queue(true)?)),
        Find { query } => return print(&p.find(&query)),
        Context(options) => {
            let id = options
                .id
                .as_deref()
                .ok_or("provide a task ID outside a reserved worktree")?;
            return compact(&p.context(
                id,
                options.role,
                options.limits(context::Limits::default()).as_ref(),
            )?);
        }
        Graph {
            view,
            domain,
            integration,
        } => {
            if integration {
                let index = match p.integrated_index.take() {
                    Some(index) => index,
                    None => delivery::inspect(
                        &store.root,
                        p.integration.as_deref().ok_or("no integration baseline")?,
                        source::scan,
                    )?,
                };
                p.refresh(index);
            }
            return p.render(view, domain);
        }
        History { id } => {
            return if let Some(id) = id {
                print(
                    &json!({"contract":p.contracts.get(&id),"task":p.tasks.get(&id),"decision":p.decisions.get(&id),"experience":p.experiences.get(&id),"flow":p.flows.get(&id),"appointments":p.appointments.get(&id),
                        "findings":p.experiences.contains_key(&id).then(|| p.experience_findings(&id)),
                        "reviews":p.log.iter().filter(|e| e["action"] == "uphold" && e["detail"]["id"] == id).collect::<Vec<_>>() }),
                )
            } else {
                print(&json!({"goals":p.goals,"events":p.log,"releases":p.releases}))
            };
        }
        Recover => {
            let mut missing = vec![];
            let mut workspaces = vec![];
            for sha in p
                .integration
                .iter()
                .chain(p.stable.iter())
                .chain(p.tasks.values().filter_map(|t| t.candidate.as_ref()))
                .chain(
                    p.tasks
                        .values()
                        .flat_map(|t| t.attempts.iter().filter_map(|a| a.checkpoint.as_ref())),
                )
            {
                if delivery::verify_commit(&store.root, sha).is_err() {
                    missing.push(sha.clone());
                }
            }
            for (id, t) in &p.tasks {
                if let Some(a) = t.active() {
                    workspaces.push(json!({"task":id,"attempt":a.id,"worker":a.worker,"local_workspace":store.root.join(crate::project::WORKTREES).join(&a.id).is_dir(),"checkpoint":a.checkpoint,"handoff":a.handoffs.last(),"action":"confirm external processes have stopped before returning the attempt"}));
                }
            }
            return print(
                &json!({"state":p.status()?,"missing_commits":missing,"workspaces":workspaces,"source":refresh(&mut store,false)?}),
            );
        }
        Scan => return print(&refresh(&mut store, true)?),
        Verify => {
            let info = refresh(&mut store, false)?;
            print(&info)?;
            if !store.state.issues().is_empty() || info["paths"] != json!([]) {
                return Err("source associations require attention".into());
            }
            return Ok(());
        }
        Flow { id, steps } => {
            let mut messages = Vec::new();
            for step in steps {
                let mut parts = step.splitn(3, ' ');
                let from = parts.next().unwrap().to_owned();
                let to = parts.next().ok_or("missing receiver")?.to_owned();
                let text = parts.next().ok_or("missing message")?.to_owned();
                messages.push(crate::project::Message { from, to, text });
            }
            let mut nodes: Ids = messages
                .iter()
                .flat_map(|m| [m.from.clone(), m.to.clone()])
                .collect();
            if let Some(old) = p.flows.insert(id.clone(), messages) {
                nodes.extend(old.into_iter().flat_map(|m| [m.from, m.to]));
            }
            let (nodes, affected) = p.impact(nodes, &Ids::new(), Ids::new());
            p.invalidate(&affected, "business flow revised");
            (
                "flow",
                json!({"id":id,"steps":p.flows[&id],"nodes":nodes,"affected":affected}),
            )
        }
        Uphold {
            id,
            version,
            by,
            evidence,
        } => {
            if by.trim().is_empty() || evidence.trim().is_empty() {
                return Err("review requires a reviewer and evidence".into());
            }
            let e = p
                .experiences
                .get(&id)
                .filter(|v| v.len() == version)
                .and_then(|v| v.last())
                .ok_or("unknown or superseded experience version")?;
            if e.retired.is_some() || e.challenges.is_empty() || p.contracts_changed(e) {
                return Err("requires challenged current advice with unchanged contracts".into());
            }
            let e = p.experiences.get_mut(&id).unwrap().last_mut().unwrap();
            let resolved = std::mem::take(&mut e.challenges);
            (
                "uphold",
                json!({"id":id,"version":version,"by":by,"evidence":evidence,"resolved":resolved}),
            )
        }
        Experience {
            id,
            text,
            version: expected,
            author,
            evidence,
            condition,
            reconsider,
            nodes,
        } => {
            let nodes: Ids = nodes.into_iter().collect();
            if let Some(unknown) = nodes.iter().find(|node| !p.nodes.contains_key(*node)) {
                return Err(format!("unknown node {unknown}").into());
            }
            let contracts = p.contracts_for(&p.context_nodes(&nodes));
            let goal_version = p.goals.len();
            let at = now_ms()?;
            let versions = p.experiences.entry(id.clone()).or_default();
            crate::knowledge::check_version(versions, expected)?;
            versions.push(crate::project::Experience {
                challenges: Vec::new(),
                text,
                condition,
                reconsider,
                evidence,
                author,
                nodes,
                contracts,
                goal_version,
                retired: None,
                at,
            });
            let version = versions.len();
            ("experience", json!({"id":id,"version":version}))
        }
        Retire {
            id,
            version: expected,
            by,
            reason,
        } => {
            let versions = p
                .experiences
                .get_mut(&id)
                .ok_or_else(|| format!("unknown experience {id}"))?;
            crate::knowledge::check_version(versions, expected)?;
            let version = versions.len();
            let current = versions.last_mut().unwrap();
            if current.retired.is_some() {
                return Err("experience already retired".into());
            }
            current.retired = Some(crate::project::Retirement {
                by: by.clone(),
                reason: reason.clone(),
                at: now_ms()?,
            });
            (
                "retire",
                json!({"id":id,"version":version,"by":by,"reason":reason}),
            )
        }
        Decide {
            id,
            text,
            author,
            reason,
            nodes,
        } => {
            let nodes: Ids = nodes.into_iter().collect();
            let mut changed = nodes.clone();
            let versions = p.decisions.entry(id.clone()).or_default();
            if let Some(prior) = versions.last() {
                changed.extend(prior.nodes.iter().cloned());
            }
            versions.push(crate::project::Decision {
                text,
                nodes,
                author,
                reason,
                approved_by: None,
                seen: false,
                at: now_ms()?,
            });
            let version = versions.len();
            let (nodes, affected) = p.impact(changed, &Ids::new(), Ids::new());
            p.invalidate(&affected, "decision revised");
            (
                "decide",
                json!({"id":id,"version":version,"nodes":nodes,"affected":affected}),
            )
        }
        Seen { id, version } => {
            let d = decision(p, &id, version)?;
            d.seen = true;
            ("seen", json!({"id":id,"version":version}))
        }
        SeenBatch { versions } => {
            let mut ids = BTreeSet::new();
            let mut details = Vec::with_capacity(versions.len());
            for pair in &versions {
                let (id, version) = pair.split_once(':').ok_or("expected ID:VERSION")?;
                let version = version
                    .parse::<usize>()
                    .map_err(|_| "expected ID:VERSION")?;
                if !ids.insert(id) {
                    return Err(format!("duplicate decision {id}").into());
                }
                decision(p, id, version)?.seen = true;
                details.push(json!({"id":id,"version":version}));
            }
            store.commit_many("seen", details)?;
            return compact(&json!({"revision":store.state.revision,"seen":versions.len()}));
        }
        Approve { id, version, by } => {
            let d = decision(p, &id, version)?;
            if d.approved_by.is_some() || by.trim().is_empty() {
                return Err("requires pending decision and approver".into());
            }
            d.approved_by = Some(by.clone());
            let nodes = d.nodes.clone();
            let (nodes, affected) = p.impact(nodes, &Ids::new(), Ids::new());
            (
                "approve",
                json!({"id":id,"version":version,"nodes":nodes,"by":by,"affected":affected}),
            )
        }
        Impact { target } => {
            let mut nodes = Ids::new();
            let mut paths = Ids::new();
            let mut tasks = Ids::new();
            if p.nodes.contains_key(&target) {
                nodes.insert(target.clone());
            }
            if p.tasks.contains_key(&target) {
                tasks.insert(target.clone());
            }
            if let Some(c) = p.contracts.get(&target) {
                nodes.extend(c.last().unwrap().nodes.iter().cloned());
            }
            if let Some(v) = p.decisions.get(&target) {
                nodes.extend(v.last().unwrap().nodes.iter().cloned());
            }
            if let Some(versions) = p.experiences.get(&target) {
                nodes.extend(versions.last().unwrap().nodes.iter().cloned());
            }
            if let Some(flow) = p.flows.get(&target) {
                nodes.extend(flow.iter().flat_map(|m| [m.from.clone(), m.to.clone()]));
            }
            paths.extend(
                p.index
                    .files
                    .iter()
                    .filter(|(name, file)| **name == target || file.symbols.contains_key(&target))
                    .map(|(name, _)| name.clone()),
            );
            if paths.is_empty() && nodes.is_empty() && tasks.is_empty() {
                paths.insert(target);
            }
            let (nodes, tasks) = p.impact(nodes, &paths, tasks);
            let imports = p.index.importers(&paths);
            let (possible_nodes, possible_tasks) = p.impact(Ids::new(), &imports, Ids::new());
            let experiences: Vec<_> = p
                .experiences
                .iter()
                .filter_map(|(id, versions)| {
                    let e = versions.last()?;
                    (!e.nodes.is_disjoint(&nodes)).then(|| {
                        json!({
                            "id": id,
                            "version": versions.len(),
                            "status": p.experience_status(e)
                        })
                    })
                })
                .collect();
            return print(
                &json!({"nodes":nodes,"tasks":tasks,"paths":paths,"experiences":experiences,"contacts":p.contacts(&nodes,&tasks),"inferred":{"files":imports,"nodes":possible_nodes.difference(&nodes).collect::<Vec<_>>(),"tasks":possible_tasks.difference(&tasks).collect::<Vec<_>>()}}),
            );
        }
        Goal { text } => {
            if p.goals.last() == Some(&text) {
                return compact(&json!({"version":p.goals.len(),"affected":[]}));
            }
            let affected = p.tasks.keys().cloned().collect();
            p.invalidate(&affected, "goal revised");
            p.goals.push(text);
            ("goal", json!({"version":p.goals.len(),"affected":affected}))
        }
        Node {
            id,
            description,
            domain,
            kind,
            files,
            uses,
        } => {
            p.check_domain_change(&id, &domain)?;
            let marked = p.nodes.get(&id).is_some_and(|n| n.marked);
            let node = crate::project::Node {
                domain,
                description,
                kind,
                files: files.into_iter().collect(),
                uses: uses.into_iter().collect(),
                marked,
            };
            if p.nodes.get(&id) == Some(&node) {
                return compact(&json!({"id":id,"unchanged":true,"affected":[]}));
            }
            let previous = p.nodes.insert(id.clone(), node);
            let (nodes, affected) = p.impact(Ids::from([id.clone()]), &Ids::new(), Ids::new());
            p.invalidate(&affected, "architecture revised");
            (
                "node",
                json!({"id":id,"nodes":nodes,"previous":previous,"affected":affected}),
            )
        }
        Contract { id, text, nodes } => {
            let nodes: Ids = nodes.into_iter().collect();
            let revisions = p.contracts.entry(id.clone()).or_default();
            let mut changed = nodes.clone();
            if let Some(last) = revisions.last() {
                if last.nodes == nodes && last.text == text {
                    return compact(
                        &json!({"id":id,"version":revisions.len(),"unchanged":true,"affected":[]}),
                    );
                }
                changed.extend(last.nodes.iter().cloned());
            }
            revisions.push(Revision {
                text,
                nodes,
                at: now_ms()?,
            });
            let version = revisions.len();
            let (changed, affected) = p.impact(changed, &Ids::new(), Ids::new());
            p.invalidate(&affected, "contract revised");
            (
                "contract",
                json!({"id":id,"version":version,"nodes":changed,"affected":affected}),
            )
        }
        Task(input) => ("task", json!({"task":input.insert(p)?})),
        Depends { id, needs } => {
            p.task(&id)?;
            p.tasks.get_mut(&id).unwrap().needs = needs.into_iter().collect();
            let (_, affected) = p.impact(Ids::new(), &Ids::new(), Ids::from([id.clone()]));
            p.invalidate(&affected, "dependencies revised");
            ("depends", json!({"task":id,"affected":affected}))
        }
        Selection(action) => return crate::selection::execute(store, action),
        Execution(action) => return workflow::execute(store, action),
    };
    if matches!(event, "experience" | "retire" | "uphold") {
        let mut entry = detail.clone();
        p.advice_update(detail["id"].as_str().unwrap(), &mut entry);
        store.commit(event, entry)?;
    } else {
        store.commit(event, detail.clone())?;
    }
    print(&detail)
}
