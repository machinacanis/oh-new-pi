use crate::project::{LeadLink, Project};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};

#[derive(Serialize)]
pub(super) struct Evidence<'a> {
    summary: Value,
    counts: BTreeMap<&'a str, usize>,
    tasks: Vec<Value>,
    events: Vec<Value>,
    pub(super) milestones: Milestones,
}

#[derive(Default, Serialize)]
pub(super) struct Milestones {
    first_consultation_ms: Option<u64>,
    first_design_ms: Option<u64>,
    first_attempt_ms: Option<u64>,
}

impl Milestones {
    // These are chronological bands, not guesses about the intent of a prompt.
    pub(super) fn phase(&self, offset: u64) -> &'static str {
        if self.first_attempt_ms.is_some_and(|at| at <= offset) {
            "execution"
        } else if self.first_design_ms.is_some_and(|at| at <= offset) {
            "planned"
        } else if self.first_consultation_ms.is_some_and(|at| at <= offset) {
            "planning"
        } else {
            "initialization"
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Operation {
    pub(super) revision: u64,
    pub(super) kind: &'static str,
    pub(super) lead_phase: Option<&'static str>,
    pub(super) failure_class: Option<&'static str>,
}

#[derive(Default, Serialize)]
struct LeadManagement {
    // One dispatch consultation can authorize several attempts, or none.
    consultations: BTreeMap<&'static str, usize>,
    attempts: usize,
    reused_plans: usize,
    adopted: usize,
    pending: usize,
    outcomes: BTreeMap<&'static str, usize>,
}

impl LeadManagement {
    fn attempt(&mut self, link: &LeadLink, domain: usize) -> Value {
        self.attempts += 1;
        self.reused_plans += usize::from(link.dispatch.is_none() && !link.adopted);
        self.adopted += usize::from(link.adopted);
        let outcome = match link.outcome.as_deref() {
            Some("ready") => Some("ready"),
            Some("escalate") => Some("escalate"),
            Some("blocked") => Some("blocked"),
            Some("budget") => Some("budget"),
            Some(_) => Some("unknown"),
            None => None,
        };
        if let Some(status) = outcome {
            *self.outcomes.entry(status).or_default() += 1;
        } else {
            self.pending += 1;
        }
        json!({
            "domain":domain, "since":link.since, "dispatch":link.dispatch, "adopted":link.adopted,
            "handback":link.handback, "outcome":outcome,
        })
    }
}

fn lead_phase(detail: &Value) -> Option<&'static str> {
    if detail["role"] != "lead" {
        return None;
    }
    match detail["phase"].as_str()? {
        "dispatch" => Some("dispatch"),
        "handback" => Some("handback"),
        "blocked" => Some("blocked"),
        "budget" => Some("budget"),
        _ => None,
    }
}

// Match only stable diagnostics emitted by the supervisor and design validators.
// Never export even a fragment of a provider error, label or rejected payload.
fn failure(error: &str) -> &'static str {
    match error {
        "role time limit reached" => "timeout",
        "role modified the inspected commit" => "inspection_modified",
        s if s.starts_with("project changed during consultation") => "project_changed",
        s if s.contains(": missing or mismatched Lead model evidence for ") => "model_mismatch",
        s if s.starts_with("unsafe path or outside authorized scope:") => "scope",
        s if s.starts_with("duplicate entry in design list")
            || s.starts_with("invalid or duplicate design ID ")
            || s.starts_with("unexpected or duplicate nomination for ")
            || s.starts_with("missing Lead nomination for ")
            || s.starts_with("duplicate Lead name ") =>
        {
            "invalid_plan"
        }
        _ => {
            let mut words = error.split_ascii_whitespace();
            match (words.next(), words.next(), words.next()) {
                (
                    Some("invalid"),
                    Some("director" | "architect" | "lead" | "reviewer"),
                    Some("response:"),
                ) => "invalid_response",
                (
                    Some("missing"),
                    Some("director" | "architect" | "lead" | "reviewer"),
                    Some("response:"),
                ) => "missing_response",
                (
                    Some("director" | "architect" | "lead" | "reviewer"),
                    Some("exited"),
                    Some("with"),
                ) => "process_exit",
                _ => "unknown",
            }
        }
    }
}

// The log carries arbitrary user text, task names, executable arguments and errors.
// Project only known categories and typed facts, even for an unfamiliar schema field.
fn action(value: &Value) -> &str {
    match value.as_str() {
        Some(
            name @ ("init" | "scan" | "map" | "design" | "node" | "flow" | "goal" | "contract"
            | "budget" | "decide" | "seen" | "approve" | "appoint" | "dismiss" | "transfer"
            | "acknowledge" | "task" | "depends" | "start" | "bind" | "worker-exit"
            | "role-start" | "role-end" | "notify" | "claim" | "handback" | "pause"
            | "resume" | "interrupted" | "return" | "checkpoint" | "handoff" | "submit"
            | "review" | "reject" | "reopen" | "accept" | "merge" | "recheck" | "release"
            | "check-failed" | "experience" | "retire" | "uphold" | "finding" | "compacted"
            | "choose-model" | "model-note" | "lead-review" | "lead-dispatch"),
        ) => name,
        _ => "other",
    }
}

fn ordinal<'a>(ids: &mut HashMap<&'a str, usize>, value: &'a str) -> usize {
    let next = ids.len() + 1;
    *ids.entry(value).or_insert(next)
}

pub(super) fn summarize(p: &Project, start: u64) -> (Evidence<'_>, HashMap<&str, Operation>) {
    let task_ids: HashMap<_, _> = p
        .tasks
        .keys()
        .enumerate()
        .map(|(i, k)| (k.as_str(), i + 1))
        .collect();
    let mut commits = HashMap::new();
    let mut domains = HashMap::new();
    let mut attempts = HashMap::new();
    let mut managed = HashMap::new();
    let mut counts = BTreeMap::new();
    let mut events = Vec::with_capacity(p.log.len());
    let mut checks = 0;
    let mut check_ms = 0u64;
    let mut failed_checks = 0;
    let mut failed_consultations = 0;
    let mut lead_management = LeadManagement::default();
    let mut milestones = Milestones::default();
    for row in &p.log {
        let name = action(&row["action"]);
        *counts.entry(name).or_default() += 1;
        let rev = row["revision"].as_u64().unwrap_or_default();
        let detail = &row["detail"];
        let d = match name {
            "release" => &detail["evidence"],
            "reject" if detail["review"].is_object() => &detail["review"],
            _ => detail,
        };
        let offset_ms = row["at"].as_u64().and_then(|at| at.checked_sub(start));
        let mut event = json!({"revision":rev, "action":name, "offset_ms":offset_ms});
        let milestone = match name {
            "role-start" => Some(&mut milestones.first_consultation_ms),
            "design" => Some(&mut milestones.first_design_ms),
            "start" => Some(&mut milestones.first_attempt_ms),
            _ => None,
        };
        if let Some(slot) = milestone
            && slot.is_none()
        {
            *slot = offset_ms;
        }
        if let Some(task) = d["task"].as_str().and_then(|id| task_ids.get(id)) {
            event["task"] = json!(task);
        }
        if let Some(attempt) = d["attempt"].as_str() {
            if name == "start" {
                attempts.insert(attempt, rev);
                if d["managed"] == true {
                    managed.insert(
                        attempt,
                        Operation {
                            revision: rev,
                            kind: "execution",
                            lead_phase: None,
                            failure_class: None,
                        },
                    );
                }
            }
            event["operation"] = json!(attempts.get(attempt));
        }
        if let Some(sha) = d["commit"].as_str() {
            event["commit"] = json!(ordinal(&mut commits, sha));
        }
        if let Some(elapsed) = d["elapsed_ms"].as_u64() {
            event["elapsed_ms"] = json!(elapsed);
        }
        match name {
            "lead-dispatch" | "lead-review" => {
                event["lead_operation"] = json!(d["operation"].as_u64());
                let result = if name == "lead-dispatch" {
                    &d["action"]
                } else {
                    &d["outcome"]
                };
                if let Some(outcome @ ("delegate" | "ready" | "blocked" | "budget" | "escalate")) =
                    result.as_str()
                {
                    event["outcome"] = json!(outcome);
                }
            }
            "role-start" | "role-end" => {
                let lead_phase = lead_phase(d);
                if let Some(phase) = lead_phase {
                    if name == "role-start" {
                        *lead_management.consultations.entry(phase).or_default() += 1;
                    }
                    event["lead_phase"] = json!(phase);
                    if let Some(tasks) = d["tasks"].as_array() {
                        event["tasks"] = tasks
                            .iter()
                            .filter_map(|id| task_ids.get(id.as_str()?))
                            .map(|&id| Value::from(id))
                            .collect();
                    }
                }
                if let Some(id) = d["id"].as_str() {
                    if name == "role-start" {
                        managed.insert(
                            id,
                            Operation {
                                revision: rev,
                                kind: "consultation",
                                lead_phase,
                                failure_class: None,
                            },
                        );
                    }
                    event["operation"] = json!(managed.get(id).map(|op| op.revision));
                }
                if let Some(role @ ("director" | "architect" | "lead" | "reviewer")) =
                    d["role"].as_str()
                {
                    event["role"] = json!(role);
                    if role == "lead"
                        && let Some(label) = d["label"].as_str()
                    {
                        event["domain"] = json!(ordinal(&mut domains, label));
                    }
                    if role == "reviewer"
                        && let Some(task) = d["label"].as_str().and_then(|id| task_ids.get(id))
                    {
                        event["task"] = json!(task);
                    }
                }
                if let Some(outcome @ ("completed" | "failed" | "returned")) = d["outcome"].as_str()
                {
                    failed_consultations += usize::from(outcome == "failed");
                    event["outcome"] = json!(outcome);
                    if outcome == "failed" {
                        let class = failure(d["error"].as_str().unwrap_or_default());
                        event["failure_class"] = json!(class);
                        if let Some(op) = d["id"].as_str().and_then(|id| managed.get_mut(id)) {
                            op.failure_class = Some(class);
                        }
                    }
                }
                if let Some(hooks) = d["execution"]["request_hooks"].as_u64() {
                    event["main_hooks"] = json!(hooks);
                    event["main_turns"] = json!(d["execution"]["turns"].as_u64());
                }
            }
            "check-failed" | "accept" | "merge" | "recheck" | "release" => {
                checks += 1;
                failed_checks += usize::from(name == "check-failed");
                check_ms = check_ms.saturating_add(d["elapsed_ms"].as_u64().unwrap_or_default());
                event["passed"] = json!(name != "check-failed");
                event["check"] = json!(action(&d["action"]));
                event["goal_version"] = json!(d["goal_version"].as_u64());
                event["issues"] = json!(d["issues"].as_array().map(Vec::len));
            }
            "review" | "reject" => event["passed"] = json!(name == "review"),
            "submit" => event["user"] = json!(d["user"].as_bool()),
            "worker-exit" => {
                let exit = d["exit"].as_i64();
                event["exit"] = json!(exit);
                if exit.is_some_and(|code| code != 0) {
                    event["failure_class"] = json!("process_exit");
                    if let Some(op) = d["attempt"].as_str().and_then(|id| managed.get_mut(id)) {
                        op.failure_class = Some("process_exit");
                    }
                }
            }
            _ => {}
        }
        events.push(event);
    }
    let mut retries = 0;
    let mut tasks = Vec::with_capacity(p.tasks.len());
    for (id, t) in &p.tasks {
        retries += t.attempts.len().saturating_sub(1);
        let mut history = Vec::with_capacity(t.attempts.len());
        for a in &t.attempts {
            let execution = a.execution.as_ref().map(|e| json!({
                "main_hooks":e.request_hooks,"main_turns":e.turns,
                "restored_checkpoint":e.restored_checkpoint,"previous_handoff":e.previous_handoff,
                "user_submission":e.user_submission,
            }));
            let lead = a
                .lead
                .as_ref()
                .map(|link| lead_management.attempt(link, ordinal(&mut domains, &link.domain)));
            history.push(json!({
                "operation":attempts.get(a.id.as_str()),"direct":a.direct,"goal_version":a.goal_version,
                "lead":lead,
                "offset_ms":a.started.checked_sub(start),"reserved_ms":a.reserved_ms,"settled_ms":a.settled_ms,
                "contracts":a.contracts.len(),"advice":a.advice.len(),"findings":a.findings.len(),
                "compactions":a.compactions,"handoffs":a.handoffs.len(),
                "blocked_handoffs":a.handoffs.iter().filter(|h|h.blocked).count(),"execution":execution,
            }));
        }
        tasks.push(json!({
            "id":task_ids[id.as_str()],"domain":ordinal(&mut domains,&t.owner),
            "needs":t.needs.iter().filter_map(|n|task_ids.get(n.as_str())).collect::<Vec<_>>(),
            "progress":t.progress,"stale":t.stale.is_some(),"claimed":t.claimed,"paused":t.paused.is_some(),
            "candidate":t.candidate.as_deref().map(|sha|ordinal(&mut commits,sha)),"attempts":history,
        }));
    }
    let (spent, reserved, running) = p.budget();
    let summary = json!({
        "schema":p.schema,"goal_versions":p.goals.len(),"nodes":p.nodes.len(),"contracts":p.contracts.len(),
        "decisions":p.decisions.len(),"pending_decisions":p.pending_decisions().len(),
        "appointments":p.appointments.values().map(Vec::len).sum::<usize>(),"experiences":p.experiences.len(),
        "tasks":p.tasks.len(),"integrated":p.tasks.values().filter(|t|t.done()).count(),
        "attempts":attempts.len(),"additional_attempts":retries,"failed_consultations":failed_consultations,
        "lead_management":lead_management,
        "checks":checks,"failed_checks":failed_checks,"check_ms":check_ms,"releases":p.releases.len(),
        "integration":p.integration.as_deref().map(|sha|ordinal(&mut commits,sha)),
        "stable":p.stable.as_deref().map(|sha|ordinal(&mut commits,sha)),
        "concurrency":p.concurrency,"running":running,"budget_ms":p.budget_ms,
        "spent_ms":spent,"reserved_ms":reserved,"consultation_ms":p.consultation_ms,
    });
    (
        Evidence {
            summary,
            counts,
            tasks,
            events,
            milestones,
        },
        managed,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lead_management_requires_explicit_evidence_and_hides_private_advice() {
        let mut consultation = json!({"role":"lead", "label":"private", "tasks":["private"]});
        assert_eq!(lead_phase(&consultation), None);
        consultation["phase"] = json!("private");
        assert_eq!(lead_phase(&consultation), None);
        consultation["phase"] = json!("blocked");
        assert_eq!(lead_phase(&consultation), Some("blocked"));
        consultation["role"] = json!("reviewer");
        assert_eq!(lead_phase(&consultation), None);

        let mut summary = LeadManagement::default();
        let mut link = LeadLink {
            domain: "private".into(),
            since: 4,
            dispatch: None,
            handback: None,
            outcome: None,
            summary: Some("private advice".into()),
            guidance: Some("private guidance".into()),
            adopted: false,
        };
        assert_eq!(
            summary.attempt(&link, 2),
            json!({"domain":2, "since":4, "dispatch":null, "handback":null, "outcome":null, "adopted":false})
        );
        link.dispatch = Some(12);
        link.handback = Some(18);
        link.outcome = Some("private reason".into());
        assert_eq!(
            summary.attempt(&link, 2),
            json!({"domain":2, "since":4, "dispatch":12, "handback":18, "outcome":"unknown", "adopted":false})
        );
        assert_eq!(summary.pending, 1);
        assert_eq!(summary.reused_plans, 1);
        assert_eq!(json!(summary.outcomes), json!({"unknown":1}));
    }
}
