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
    /// Isolate diagnosis from prior findings, handoffs and suggested explanations.
    #[arg(long)]
    #[serde(default)]
    pub independent: bool,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_bytes: 16384,
            advice: 3,
            independent: false,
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
    /// Read objective inputs without prior findings, handoffs or suggested explanations.
    #[arg(long, conflicts_with = "full")]
    independent: bool,
    /// Inspect all task material, including prior handoffs and advice, without limits.
    #[arg(long, conflicts_with_all = ["role", "max_bytes", "advice"])]
    pub full: bool,
}

impl Context {
    pub fn limits(&self, defaults: Limits) -> Option<Limits> {
        (!self.full || defaults.independent).then_some(Limits {
            max_bytes: self.max_bytes.unwrap_or(defaults.max_bytes),
            advice: self.advice.unwrap_or(defaults.advice),
            independent: defaults.independent || self.independent,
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
        let independent = matches!(role, Role::Reviewer) || limits.is_some_and(|l| l.independent);
        if self.task_lead(task).is_some() || task.direct || !task.exclusions.is_empty() {
            self.add_division(&mut card, id, &nodes, role, independent);
        }
        if independent {
            if !matches!(role, Role::Reviewer) {
                card["independent"] = json!(true);
                if let Some(a) = task.active() {
                    card["attempt"] = json!({"id":a.id,"base":a.base,"deadline_ms":a.started.saturating_add(a.reserved_ms)});
                }
            }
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
        if let Some(link) = task.active().and_then(|a| a.lead.as_ref())
            && let Some(guidance) = &link.guidance
        {
            card["lead_guidance"] = json!(guidance);
        }
        if let Some(a) = task.attempts.iter().rev().find(|a| a.settled_ms.is_some())
            && let Some(link) = &a.lead
            && let Some(summary) = &link.summary
            && link.outcome.as_deref() != Some("ready")
            && a.goal_version == self.goals.len()
            && self
                .matching_contracts(&nodes)
                .eq(a.contracts.iter().map(|(id, &v)| (id, v)))
            && self.task_domain(task) == Some(&link.domain)
            && self
                .task_lead(task)
                .is_some_and(|lead| lead.since == link.since)
        {
            card["previous_lead_advice"] = json!({"attempt":a.id,"summary":summary});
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
            if card.get("return_to").is_none() {
                card["return_to"] = json!(task.owner);
            }
            card["attempt"] = json!(task.active());
        }
        let finding_count = task
            .attempts
            .iter()
            .map(|a| a.findings.len())
            .sum::<usize>();
        if finding_count > 0 {
            card["finding_count"] = json!(finding_count);
            card["findings"] = json!([]);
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
        if let Some(items) = card.get_mut("findings").and_then(Value::as_array_mut) {
            for a in task
                .attempts
                .iter()
                .rev()
                .filter(|a| !a.findings.is_empty())
            {
                let outdated = a.goal_version != self.goals.len()
                    || self
                        .matching_contracts(&nodes)
                        .ne(a.contracts.iter().map(|(id, &v)| (id, v)));
                for record in a.findings.iter().rev() {
                    let f = &record.finding;
                    if f.text.len() + f.evidence.len() > remaining {
                        continue;
                    }
                    let mut item = json!(record);
                    item["attempt"] = json!(a.id);
                    item["goal_version"] = json!(a.goal_version);
                    if outdated {
                        item["outdated"] = json!(true);
                    }
                    if let Some(id) = &f.experience {
                        let versions = &self.experiences[id];
                        item["current_version"] = json!(versions.len());
                        item["current_status"] =
                            json!(self.experience_status(versions.last().unwrap()));
                    }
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

    fn add_division(&self, card: &mut Value, id: &str, nodes: &Ids, role: Role, independent: bool) {
        let task = &self.tasks[id];
        let domain = self.task_domain(task);
        let lead = domain.and_then(|d| self.lead(d));
        // Direct attempts also restore through the restricted worker context endpoint.
        let role = match role {
            Role::Worker if task.direct => Role::Lead,
            other => other,
        };
        if self.goals.len() > 1 {
            card["original_goal"] = json!(self.goals.first());
        }
        card["direct"] = json!(task.direct);
        card["exclusions"] = json!(task.exclusions);
        card["return_to"] = json!(match role {
            Role::Worker if independent => "Lead",
            Role::Worker => lead.map_or(task.owner.as_str(), |l| l.name.as_str()),
            Role::Director => "user",
            _ => "Director",
        });
        let mut division = json!({
            "role":role.name(), "domain":domain, "assigned_nodes":task.nodes,
            "director":"Assign Leads and resolve cross-domain conflicts",
        });
        if independent {
            // Even adjacent goals, names and role guidance can reveal prior attribution.
            card["division"] = division;
            return;
        }
        let boundary = |l: &crate::organization::Appointment| json!({"name":l.name,"remit":l.remit,"exclusions":l.exclusions,"since":l.since});
        division["lead"] = lead.map_or(Value::Null, boundary);
        if matches!(role, Role::Lead)
            && let (Some(d), Some(lead)) = (domain, lead)
        {
            if let Some(revision) = self.guide_review(d) {
                division["guide_review"] = json!(revision);
            } else {
                division["guide"] = json!(lead.guide);
            }
        }
        let (linked, mut domains) = self.linked_nodes(nodes);
        let mut related = serde_json::Map::new();
        for (other, t) in &self.tasks {
            if other == id {
                continue;
            }
            let prerequisite = task.needs.contains(other);
            let consumer = t.needs.contains(id);
            if !prerequisite
                && (t.done()
                    || (!consumer
                        && !t.nodes.iter().any(|n| linked.contains(n.as_str()))
                        && !crate::schedule::overlaps(task, t)))
            {
                continue;
            }
            let peer_domain = self.task_domain(t);
            domains.extend(peer_domain);
            let mut row = json!({
                "domain":peer_domain,"goal":t.goal,"scope":t.scope,"exclusions":t.exclusions,
                "direct":t.direct,"progress":t.progress,
            });
            if peer_domain.is_none_or(|d| d != t.owner) {
                row["owner"] = json!(t.owner);
            }
            if prerequisite {
                row["relation"] = json!("prerequisite");
            } else if consumer {
                row["relation"] = json!("consumer");
            }
            if t.claimed {
                row["executor"] = json!("user");
            } else if let Some(a) = t.active() {
                row["executor"] = json!(a.worker);
                row["attempt"] = json!(a.id);
            }
            related.insert(other.clone(), row);
        }
        let adjacent = domains
            .into_iter()
            .filter(|&d| Some(d) != domain)
            .map(|d| (d.to_owned(), self.lead(d).map_or(Value::Null, boundary)))
            .collect();
        division["adjacent"] = Value::Object(adjacent);
        division["related"] = Value::Object(related);
        card["division"] = division;
    }

    // Start with the task's uses closure and all endpoints of its current contracts.
    // Walk consumers once so sibling tasks sharing a dependency are found even in cycles.
    fn linked_nodes<'a>(&'a self, nodes: &'a Ids) -> (BTreeSet<&'a str>, BTreeSet<&'a str>) {
        let mut linked: BTreeSet<_> = nodes.iter().map(String::as_str).collect();
        for (id, version) in self.matching_contracts(nodes) {
            linked.extend(
                self.contracts[id][version - 1]
                    .nodes
                    .iter()
                    .map(String::as_str),
            );
        }
        let domains = linked
            .iter()
            .map(|&id| self.nodes[id].domain.as_str())
            .collect();
        let mut callers: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for (id, node) in &self.nodes {
            for dep in &node.uses {
                callers.entry(dep).or_default().push(id);
            }
        }
        let mut pending: Vec<_> = linked.iter().copied().collect();
        while let Some(id) = pending.pop() {
            for &caller in callers.get(id).into_iter().flatten() {
                if linked.insert(caller) {
                    pending.push(caller);
                }
            }
        }
        (linked, domains)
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
