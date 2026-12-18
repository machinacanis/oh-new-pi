use crate::{
    Result,
    commands::compact,
    project::{Progress, Project, Store, Task},
};
use clap::Args;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{self, BufReader},
    num::NonZeroUsize,
    path::Path,
};

#[derive(Args, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TaskInput {
    id: String,
    goal: String,
    #[arg(long)]
    owner: String,
    #[arg(long)]
    accept: String,
    #[arg(long = "node", required = true)]
    nodes: Vec<String>,
    #[arg(long, required = true)]
    scope: Vec<String>,
    #[arg(long)]
    #[serde(default)]
    needs: Vec<String>,
    #[arg(long, default_value_t = default_seconds())]
    #[serde(default = "default_seconds")]
    seconds: u64,
}

fn default_seconds() -> u64 {
    600
}

impl TaskInput {
    pub fn insert(self, p: &mut Project) -> Result<String> {
        if p.tasks.contains_key(&self.id) {
            return Err(format!("task ID already exists: {}", self.id).into());
        }
        p.tasks.insert(
            self.id.clone(),
            Task {
                owner: self.owner,
                goal: self.goal,
                acceptance: self.accept,
                nodes: self.nodes.into_iter().collect(),
                needs: self.needs.into_iter().collect(),
                scope: self.scope,
                seconds: self.seconds,
                progress: Progress::Pending,
                attempts: vec![],
                claimed: false,
                paused: None,
                stale: None,
                candidate: None,
                evidence: vec![],
            },
        );
        Ok(self.id)
    }
}

pub fn batch(path: &Path) -> Result<()> {
    // Read the entire input before taking the project lock, including slow pipes.
    let rows: Vec<TaskInput> = if path == Path::new("-") {
        serde_json::from_reader(io::stdin().lock())?
    } else {
        serde_json::from_reader(BufReader::new(File::open(path)?))?
    };
    if rows.is_empty() {
        return Err("expected a nonempty JSON array of tasks".into());
    }
    let mut store = Store::open()?;
    let ids = rows
        .into_iter()
        .map(|row| row.insert(&mut store.state))
        .collect::<Result<Vec<_>>>()?;
    store.commit_many("task", ids.iter().map(|id| json!({"task":id})))?;
    compact(&json!({"revision": store.state.revision, "tasks":ids}))
}

fn event_page<'a>(
    revision: u64,
    mut events: impl Iterator<Item = &'a Value>,
    limit: NonZeroUsize,
    project: impl Fn(&Value) -> Value,
) -> Result<Value> {
    let rows = events
        .by_ref()
        .take(limit.get())
        .map(project)
        .collect::<Vec<_>>();
    let more = events.next().is_some();
    let next = if more {
        rows.last()
            .and_then(|r| r["revision"].as_u64())
            .ok_or("missing event revision")?
    } else {
        revision
    };
    let mut page = json!({"revision": revision, "next":next, "more":more});
    page["events"] = Value::Array(rows);
    Ok(page)
}

fn affected_tasks(event: &Value) -> Option<&Vec<Value>> {
    let key = if event["action"] == "scan" {
        "tasks"
    } else {
        "affected"
    };
    event["detail"][key].as_array()
}

pub(crate) fn event_summary(event: &Value, include_affected: bool) -> Value {
    let detail = &event["detail"];
    let mut row = json!({"revision": event["revision"], "action": event["action"]});
    for key in [
        "id", "task", "version", "attempt", "commit", "blocked", "topic", "exit", "agent", "job",
    ] {
        if !detail[key].is_null() {
            row[key] = detail[key].clone();
        }
    }
    if include_affected && let Some(affected) = affected_tasks(event) {
        row["affected"] = json!(affected);
    }
    if event["action"] == "check-failed" {
        row["check"] = detail["action"].clone();
    }
    if event["action"] == "release" {
        row["commit"] = detail["evidence"]["commit"].clone();
    }
    row
}

impl Task {
    pub(crate) fn last_check(&self) -> Option<Value> {
        let last = self.evidence.last()?;
        let passed = last["passed"]
            .as_bool()
            .unwrap_or_else(|| last["issues"].as_array().is_some_and(Vec::is_empty));
        Some(json!({"action":last["action"],"commit":last["commit"],"passed":passed}))
    }
}

pub fn overlaps(a: &Task, b: &Task) -> bool {
    a.scope.iter().any(|left| {
        b.scope
            .iter()
            .any(|right| Path::new(left).starts_with(right) || Path::new(right).starts_with(left))
    })
}

#[derive(Serialize)]
pub struct Plan<'a> {
    revision: u64,
    pub selected: Vec<&'a str>,
    reserve_ms: u64,
    deferred: BTreeMap<&'a str, String>,
}

impl Project {
    pub fn plan(&self, domain: Option<&str>, parallel: usize) -> Result<Plan<'_>> {
        let priorities = self.priorities()?;
        let pending = self.pending_decisions();
        let budget @ (used, reserved, running) = self.budget();
        let slots = parallel.min(self.concurrency.saturating_sub(running));
        let available = self
            .budget_ms
            .map(|ms| ms.saturating_sub(used).saturating_sub(reserved));
        let mut candidates: Vec<_> = self
            .tasks
            .iter()
            .filter(|(_, t)| {
                t.progress == Progress::Pending
                    && domain.is_none_or(|d| t.nodes.iter().any(|n| self.nodes[n].domain == d))
            })
            .collect();
        candidates.sort_by_key(|(id, _)| Reverse(priorities[*id]));
        let mut plan = Plan {
            revision: self.revision,
            selected: vec![],
            reserve_ms: 0,
            deferred: BTreeMap::new(),
        };
        for (id, task) in candidates {
            if plan.selected.len() == slots {
                break;
            }
            if !self.blockers_at(id, &pending, budget).is_empty() {
                continue;
            }
            let cost = task.seconds * 1000;
            if available.is_some_and(|ms| ms - plan.reserve_ms < cost) {
                plan.deferred.insert(id, "budget".into());
            } else if let Some(other) = plan
                .selected
                .iter()
                .find(|other| overlaps(task, &self.tasks[**other]))
            {
                plan.deferred.insert(id, format!("scope held by {other}"));
            } else {
                plan.selected.push(id);
                plan.reserve_ms = plan
                    .reserve_ms
                    .checked_add(cost)
                    .ok_or("reservation overflow")?;
            }
        }
        Ok(plan)
    }

    fn events_since(&self, since: u64) -> Result<&[Value]> {
        if since > self.revision {
            return Err(format!("revision {since} is ahead of {}", self.revision).into());
        }
        let offset = self
            .log
            .partition_point(|event| event["revision"].as_u64().is_some_and(|rev| rev <= since));
        Ok(&self.log[offset..])
    }

    pub(crate) fn notifications<'a>(
        &'a self,
        attempt: &'a str,
        since: u64,
    ) -> Result<impl Iterator<Item = &'a Value>> {
        Ok(self
            .events_since(since)?
            .iter()
            .rev()
            .take_while(move |e| e["action"] != "start" || e["detail"]["attempt"] != attempt)
            .filter(move |e| e["action"] == "notify" && e["detail"]["attempt"] == attempt))
    }

    pub fn updates(&self, attempt: &str, since: u64, limit: NonZeroUsize) -> Result<Value> {
        // Resolve superseded topics across the entire delta before cutting a page.
        let mut seen = BTreeSet::new();
        let mut latest = Vec::new();
        for event in self.notifications(attempt, since)? {
            let topic = event["detail"]["topic"]
                .as_str()
                .ok_or("missing update topic")?;
            if seen.insert(topic) {
                latest.push(event);
            }
        }
        event_page(
            self.revision,
            latest.into_iter().rev(),
            limit,
            |event| json!({"revision":event["revision"], "topic":event["detail"]["topic"], "text":event["detail"]["text"]}),
        )
    }

    pub fn changes(&self, task: Option<&str>, since: u64, limit: NonZeroUsize) -> Result<Value> {
        let events = self.events_since(since)?;
        let current = if let Some(id) = task {
            self.task(id)?;
            Some(self.task_action(id, &self.blockers(id), crate::now_ms()?))
        } else {
            None
        };
        let matching = events.iter().filter(|event| {
            task.is_none_or(|id| {
                let detail = &event["detail"];
                detail["task"] == id
                    || affected_tasks(event).is_some_and(|tasks| tasks.iter().any(|t| t == id))
            })
        });
        let mut page = event_page(self.revision, matching, limit, |event| {
            event_summary(event, task.is_none())
        })?;
        if let Some(current) = current {
            page["task"] = json!(task);
            page["current"] = current;
        }
        Ok(page)
    }

    pub fn summary(&self, since: u64) -> Result<Value> {
        let events = self.events_since(since)?;
        let mut counts = BTreeMap::new();
        for event in events {
            let action = event["action"].as_str().ok_or("missing event action")?;
            *counts.entry(action).or_insert(0usize) += 1;
        }
        let mut work = BTreeMap::new();
        let pending = self.pending_decisions();
        let budget @ (spent, reserved, _) = self.budget();
        let now = crate::now_ms()?;
        for (id, task) in &self.tasks {
            let blockers = self.blockers_at(id, &pending, budget);
            let mut row = self.task_action(id, &blockers, now);
            row["progress"] = json!(task.progress);
            if let Some(candidate) = &task.candidate {
                row["candidate"] = json!(candidate);
            }
            if let Some(last) = task.last_check() {
                row["last_check"] = last;
            }
            work.insert(id, row);
        }
        Ok(
            json!({"since":since,"revision":self.revision,"events":counts,"goal_version":self.goals.len(),
            "integration":self.integration,"stable":self.stable,"last_release_check":self.last_release_check(),
            "spent_ms":spent,"reserved_ms":reserved,"tasks":work}),
        )
    }

    pub(crate) fn last_release_check(&self) -> Option<Value> {
        self.log.iter().rev().find_map(|event| {
            let detail = &event["detail"];
            match event["action"].as_str()? {
                "release" => Some(json!({"passed":true, "commit":detail["evidence"]["commit"], "risks":detail["evidence"]["risks"]})),
                "check-failed" if detail["action"] == "release" => Some(json!({"passed":false, "commit":detail["commit"], "issues":detail["issues"]})),
                _ => None,
            }
        })
    }
}
