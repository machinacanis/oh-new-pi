use crate::{
    Result,
    project::{Ids, Project, Task},
    skills::Role,
};
use clap::Args;
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
};

#[derive(Args, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct Limits {
    /// Maximum compact JSON bytes. Required constraints are never truncated.
    #[arg(long, default_value_t = Limits::default().max_bytes)]
    pub max_bytes: usize,
    /// Maximum number of applicable, distinct experience records.
    #[arg(long, default_value_t = Limits::default().advice)]
    pub advice: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_bytes: 16384,
            advice: 3,
        }
    }
}

#[derive(Args)]
pub struct Context {
    pub id: Option<String>,
    /// Select information for this role, without granting any privileges.
    #[arg(long, value_enum, default_value = "worker")]
    pub role: Role,
    /// Override the compact JSON byte budget for this query.
    #[arg(long)]
    max_bytes: Option<usize>,
    /// Override the maximum number of distinct experience records for this query.
    #[arg(long)]
    advice: Option<usize>,
    /// Inspect all task material, including prior handoffs and advice, without limits.
    #[arg(long, conflicts_with_all = ["role", "max_bytes", "advice"])]
    pub full: bool,
}

impl Context {
    pub fn limits(&self, defaults: Limits) -> Option<Limits> {
        (!self.full).then_some(Limits {
            max_bytes: self.max_bytes.unwrap_or(defaults.max_bytes),
            advice: self.advice.unwrap_or(defaults.advice),
        })
    }
}

impl Project {
    pub fn context(&self, id: &str, role: Role, limits: Option<&Limits>) -> Result<Value> {
        let task = self.task(id)?;
        let nodes = self.context_nodes(&task.nodes);
        let constraints = self.matching_contracts(&nodes)
            .map(|(id, version)| json!({"id":id,"version":version,"text":self.contracts[id][version-1].text}))
            .collect::<Vec<_>>();
        let needs = task
            .needs
            .iter()
            .map(|id| (id, &self.tasks[id].candidate))
            .collect::<BTreeMap<_, _>>();
        let mut card = json!({
            "id": id, "project_goal": self.goals.last(), "goal_version": self.goals.len(),
            "goal": task.goal, "scope": task.scope, "acceptance": task.acceptance,
            "contracts": constraints, "needs": needs, "progress": task.progress,
            "integration": self.integration, "candidate": task.candidate,
        });
        // Construct this projection before touching notes, prior attempts or inferred causes.
        if matches!(role, Role::Reviewer) {
            card["decisions"] = Value::Array(
                self.decisions
                    .iter()
                    .filter_map(|(id, versions)| {
                        let d = versions.last()?;
                        (d.approved_by.is_some() && !d.nodes.is_disjoint(&nodes))
                            .then(|| json!({"id":id,"version":versions.len(),"text":d.text}))
                    })
                    .collect(),
            );
            card["blocked"] = json!(!self.blockers(id).is_empty());
            remaining_bytes(&card, limits)?;
            return Ok(card);
        }

        if let Some(review) = task
            .evidence
            .last()
            .filter(|v| v["action"] == "review" && v["passed"] == false)
        {
            card["counterexample"] =
                json!({"commit":review["commit"],"evidence":review["evidence"]});
        }
        let index = self.integrated_index.as_ref().unwrap_or(&self.index);
        let detailed = limits.is_none() || matches!(role, Role::Architect | Role::Lead);
        card["nodes"] = Value::Array(
            nodes
                .iter()
                .map(|id| {
                    let node = &self.nodes[id];
                    if detailed {
                        return json!({"id":id,"node":node,"markers":index.markers.get(id)});
                    }
                    let mut entry = json!({"id":id,"kind":node.kind});
                    if node.description != *id {
                        entry["description"] = json!(node.description);
                    }
                    if !node.files.is_empty() {
                        entry["files"] = json!(node.files);
                    }
                    if let Some(markers) = index.markers.get(id) {
                        entry["markers"] = json!(markers);
                    }
                    entry
                })
                .collect(),
        );
        card["owner"] = json!(task.owner);
        card["decisions"] = json!(self.decisions_for(&nodes));
        let flows = self
            .flows
            .iter()
            .filter(|(_, steps)| {
                steps
                    .iter()
                    .any(|s| nodes.contains(&s.from) || nodes.contains(&s.to))
            })
            .collect::<BTreeMap<_, _>>();
        if !flows.is_empty() || limits.is_none() {
            card["flows"] = json!(flows);
        }
        if let Some(a) = task.active()
            && limits.is_some()
        {
            card["attempt"] = json!({
                "id":a.id,"base":a.base,"contracts":a.contracts,"goal_version":a.goal_version,
                "deadline_ms":a.started.saturating_add(a.reserved_ms),"checkpoint":a.checkpoint,
                "blocked":a.handoffs.last().is_some_and(|h|h.blocked),
            });
        }
        if matches!(role, Role::Architect) {
            let (consumers, tasks) = self.impact(task.nodes.clone(), &Ids::new(), Ids::new());
            card["impact"] = json!({"nodes":consumers,"tasks":tasks});
        }
        if matches!(role, Role::Director | Role::Lead) {
            card["action"] = self.task_action(id, &self.blockers(id), crate::now_ms()?);
            card["critical_seconds"] = json!(self.priorities()?[id]);
        }
        if task.claimed || limits.is_none() {
            card["claimed"] = json!(task.claimed);
        }
        if task.paused.is_some() || limits.is_none() {
            card["paused"] = json!(task.paused);
        }
        if task.stale.is_some() || limits.is_none() {
            card["stale"] = json!(task.stale);
        }
        let previous = task
            .attempts
            .iter()
            .rev()
            .filter(|a| a.settled_ms.is_some())
            .find_map(|a| a.handoffs.last().map(|h| (a, h)));
        let advice = self.advice(task, &nodes, limits.is_none());
        card["experience_count"] = json!(advice.len());
        card["experiences"] = json!([]);
        if previous.is_some() {
            card["previous_handoff"] = Value::Null;
        }
        if limits.is_none() {
            card["return_to"] = json!(task.owner);
            card["attempt"] = json!(task.active());
        }
        let mut remaining = remaining_bytes(&card, limits)?;
        if let Some((a, h)) = previous
            && h.text.len() <= remaining
        {
            let item = json!({"attempt":a.id,"goal_version":a.goal_version,"contracts":a.contracts,"handoff":h});
            let cost = if limits.is_some() {
                json_bytes(&item)? - 4
            } else {
                0
            }; // replaces null
            if cost <= remaining {
                card["previous_handoff"] = item;
                remaining -= cost;
            }
        }
        let items = card["experiences"].as_array_mut().unwrap();
        for (id, version, e) in advice {
            if limits.is_some_and(|l| items.len() >= l.advice) {
                break;
            }
            if e.text.len() + e.evidence.len() + e.condition.len() + e.reconsider.len() > remaining
            {
                continue;
            }
            let item = json!({"id":id,"version":version,"text":e.text,"condition":e.condition,
                "reconsider":e.reconsider,"evidence":e.evidence,"author":e.author,"nodes":e.nodes,"at":e.at});
            let cost = if limits.is_some() {
                json_bytes(&item)? + usize::from(!items.is_empty())
            } else {
                0
            };
            if cost <= remaining {
                items.push(item);
                remaining -= cost;
            }
        }
        Ok(card)
    }

    fn advice<'a>(
        &'a self,
        task: &Task,
        nodes: &Ids,
        full: bool,
    ) -> Vec<(&'a String, usize, &'a crate::project::Experience)> {
        let mut eligible =
            self.experiences
                .iter()
                .filter_map(|(id, versions)| {
                    let e = versions.last()?;
                    (!e.nodes.is_disjoint(nodes) && self.experience_status(e) == "active")
                        .then_some((id, versions.len(), e))
                })
                .collect::<Vec<_>>();
        if !full {
            eligible.sort_by_key(|(_, _, e)| (e.nodes.is_disjoint(&task.nodes), Reverse(e.at)));
            let mut seen = BTreeSet::new();
            eligible.retain(|(_, _, e)| seen.insert((&e.text, &e.condition, &e.reconsider)));
        }
        eligible
    }
}

fn json_bytes(value: &Value) -> Result<usize> {
    #[derive(Default)]
    struct Counter(usize);
    impl std::io::Write for Counter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0 += bytes.len();
            Ok(bytes.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Counter::default();
    serde_json::to_writer(&mut count, value)?;
    Ok(count.0)
}

fn remaining_bytes(card: &Value, limits: Option<&Limits>) -> Result<usize> {
    let Some(limits) = limits else {
        return Ok(usize::MAX);
    };
    let required = json_bytes(card)?;
    limits.max_bytes.checked_sub(required).ok_or_else(|| format!(
        "required context needs {required} bytes, limit is {}. Split the task or increase --max-bytes", limits.max_bytes
    ).into())
}
