use crate::{
    ModelRoutes, Result,
    commands::compact,
    mapping::read_json,
    project::{Attempt, Ids, LeadLink, Progress, Project, Store, Task},
    selection,
    skills::Role,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Guide {
    pub sources: Vec<String>,
    pub practices: String,
    pub verify: String,
    pub troubleshoot: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Appointment {
    pub name: String,
    pub remit: String,
    pub exclusions: String,
    pub model: String,
    pub reason: String,
    pub guide: Guide,
    pub since: u64,
    pub until: Option<u64>,
}

impl Appointment {
    pub fn validate(&self) -> Result<()> {
        if self.guide.sources.is_empty()
            || self
                .guide
                .sources
                .iter()
                .chain([
                    &self.name,
                    &self.model,
                    &self.reason,
                    &self.remit,
                    &self.exclusions,
                    &self.guide.practices,
                    &self.guide.verify,
                    &self.guide.troubleshoot,
                ])
                .any(|s| s.trim().is_empty())
        {
            return Err("appointment requires a name, model, reason, remit, exclusions and complete onboarding guide".into());
        }
        Ok(())
    }
}

#[derive(clap::Subcommand)]
pub enum Command {
    /// Look up a domain, active Lead, protected contracts, assignments and incoming changes.
    Team {
        #[arg(long)]
        domain: Option<String>,
        #[arg(long)]
        lead: Option<String>,
    },
    /// Register an independently onboarded Lead using their verified guide (JSON).
    Appoint {
        domain: String,
        name: String,
        #[arg(long)]
        remit: String,
        #[arg(long)]
        exclusions: String,
        #[arg(long)]
        model: String,
        #[arg(long)]
        reason: String,
        #[arg(long)]
        guide: PathBuf,
    },
    /// Close an appointment after work has been handed back.
    Dismiss {
        domain: String,
        name: String,
        #[arg(long)]
        reason: String,
    },
    /// Acknowledge domain updates through a displayed revision for the current appointment.
    Acknowledge {
        domain: String,
        name: String,
        #[arg(long)]
        through: u64,
    },
    /// Reassign unoccupied, pending work to its Lead or to a Worker.
    Transfer {
        task: String,
        #[arg(long, value_enum)]
        to: Executor,
        #[arg(long)]
        reason: String,
        #[arg(long)]
        scope: Vec<String>,
        #[arg(long)]
        exclusions: Option<String>,
    },
}

#[derive(Clone, Copy, clap::ValueEnum)]
pub enum Executor {
    Lead,
    Worker,
}

// When a domain has several assignments, show live Lead work first, then
// actionable handbacks, then waiting. None of these states asserts presence.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
enum Duty {
    Dormant,
    Waiting,
    Review,
    Blocked,
    Budget,
    Escalate,
    Recover,
    Executing,
    Consulting,
}

fn management<'a>(a: &'a Attempt, domain: &str, lead: &Appointment) -> Option<&'a LeadLink> {
    // A newly appointed Lead can adopt a candidate. The original executor's
    // responsibility stays historical; only the review appointment is current.
    a.lead
        .as_ref()
        .filter(|link| link.domain == domain && link.since == lead.since)
}

pub fn director() -> Result<()> {
    if !matches!(selection::manager()?, Role::Director) {
        return Err("only the Director can change project organization".into());
    }
    Ok(())
}

impl Project {
    pub fn lead(&self, domain: &str) -> Option<&Appointment> {
        self.appointments
            .get(domain)?
            .last()
            .filter(|a| a.until.is_none())
    }

    pub fn task_domain(&self, task: &Task) -> Option<&str> {
        let mut domains = task.nodes.iter().map(|n| self.nodes[n].domain.as_str());
        let domain = domains.next()?;
        domains.all(|d| d == domain).then_some(domain)
    }

    pub fn task_lead(&self, task: &Task) -> Option<&Appointment> {
        self.lead(self.task_domain(task)?)
    }

    fn domains(&self) -> BTreeSet<&str> {
        self.nodes
            .values()
            .map(|n| n.domain.as_str())
            .chain(self.appointments.keys().map(String::as_str))
            .collect()
    }

    pub fn validate_team(&self) -> Result<()> {
        let mut names = BTreeSet::new();
        for (domain, history) in &self.appointments {
            let mut previous = Some(0);
            for a in history {
                a.validate()?;
                if previous.is_none_or(|end| end > a.since)
                    || a.since == 0
                    || a.until.is_some_and(|v| v <= a.since)
                {
                    return Err(format!("invalid appointment history for {domain}").into());
                }
                previous = a.until;
            }
            if let Some(active) = self.lead(domain)
                && !names.insert(&active.name)
            {
                return Err(format!("Lead {} holds conflicting appointments", active.name).into());
            }
        }
        for (id, t) in &self.tasks {
            if let Some(a) = t.active()
                && (a.direct != t.direct
                    || (a.direct && a.responsible.is_none())
                    || a.responsible.as_deref() != self.task_lead(t).map(|l| l.name.as_str()))
            {
                return Err(format!("{id}: appointment changed during execution").into());
            }
        }
        Ok(())
    }

    fn require_idle(&self, domain: &str) -> Result<()> {
        if let Some((id, _)) = self.tasks.iter().find(|(_, t)| {
            (t.active().is_some() || t.claimed)
                && t.nodes.iter().any(|id| self.nodes[id].domain == domain)
        }) {
            return Err(format!(
                "{domain}: {id} is active or held by user. Resolve it before handover"
            )
            .into());
        }
        Ok(())
    }

    pub fn check_domain_change(&self, id: &str, domain: &str) -> Result<()> {
        if domain.trim().is_empty() {
            return Err("empty domain".into());
        }
        if let Some(old) = self.nodes.get(id)
            && old.domain != domain
        {
            director()?;
            if self
                .tasks
                .values()
                .any(|t| t.nodes.contains(id) && (t.claimed || t.active().is_some()))
            {
                return Err(
                    format!("{id}: cannot move active or claimed work between domains").into(),
                );
            }
        }
        Ok(())
    }

    pub fn appoint(&mut self, domain: &str, mut lead: Appointment) -> Result<()> {
        lead.validate()?;
        if !self.nodes.values().any(|n| n.domain == domain) {
            return Err(format!("unknown domain {domain}").into());
        }
        self.require_idle(domain)?;
        if self
            .appointments
            .keys()
            .any(|d| d != domain && self.lead(d).is_some_and(|a| a.name == lead.name))
        {
            return Err(format!("Lead {} already appointed elsewhere", lead.name).into());
        }
        lead.since = self.revision + 1;
        lead.until = None;
        let records = self.appointments.entry(domain.to_owned()).or_default();
        if let Some(old) = records.last_mut().filter(|a| a.until.is_none()) {
            old.until = Some(lead.since)
        }
        // The cursor belongs to the domain. A successor inherits only unresolved changes.
        records.push(lead);
        Ok(())
    }

    pub fn contacts(&self, nodes: &Ids, tasks: &Ids) -> Value {
        let domains: BTreeSet<_> = nodes
            .iter()
            .chain(tasks.iter().flat_map(|id| &self.tasks[id].nodes))
            .map(|id| &self.nodes[id].domain)
            .collect();
        Value::Array(
            domains
                .into_iter()
                .map(|d| json!({"domain":d,"lead":self.lead(d).map(|a|&a.name)}))
                .collect(),
        )
    }

    // Persist recipients at the time of the change. Recomputing from today's graph would
    // lose the former owner when a node moves, and misroute a late acknowledgement.
    pub fn route_change(&self, action: &str, detail: &mut Value) {
        if self.appointments.is_empty()
            || !matches!(
                action,
                "node"
                    | "contract"
                    | "map"
                    | "design"
                    | "scan"
                    | "flow"
                    | "decide"
                    | "approve"
                    | "goal"
                    | "depends"
                    | "transfer"
                    | "reject"
                    | "check-failed"
                    | "reopen"
                    | "handoff"
                    | "finding"
                    | "claim"
                    | "handback"
                    | "submit"
                    | "return"
                    | "task"
                    | "pause"
                    | "resume"
                    | "review"
                    | "accept"
                    | "merge"
                    | "recheck"
            )
        {
            return;
        }
        let ids = |key: &str| {
            detail[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
        };
        let mut domains: BTreeSet<&str> = if action == "design" {
            BTreeSet::new()
        } else {
            ids("domains").collect()
        };
        if action == "goal" {
            domains.extend(self.appointments.keys().map(String::as_str));
        }
        if let Some(old) = detail["previous"]["domain"].as_str() {
            domains.insert(old);
        }
        for id in ids("nodes").chain(detail["id"].as_str().filter(|_| action == "node")) {
            if let Some(n) = self.nodes.get(id) {
                domains.insert(&n.domain);
            }
        }
        let mut affected = std::collections::BTreeMap::<&str, Vec<&str>>::new();
        for id in ids("affected")
            .chain(ids("tasks"))
            .chain(ids("created"))
            .chain(detail["task"].as_str())
        {
            if let Some(task) = self.tasks.get(id) {
                for node in &task.nodes {
                    let d = self.nodes[node].domain.as_str();
                    domains.insert(d);
                    let bucket = affected.entry(d).or_default();
                    if bucket.last().copied() != Some(id) {
                        bucket.push(id);
                    }
                }
            }
        }
        if !domains.is_empty() {
            let mut targets = serde_json::Map::new();
            for d in &domains {
                if self.appointments.contains_key(*d)
                    && self.lead(d).is_none_or(|a| a.since <= self.revision)
                {
                    targets.insert(
                        (*d).to_owned(),
                        json!(affected.get(d).map(Vec::as_slice).unwrap_or_default()),
                    );
                }
            }
            if action != "design" {
                detail["domains"] = json!(domains);
            }
            if !targets.is_empty() {
                detail["attention"] = Value::Object(targets);
            }
        }
    }

    pub fn guide_review(&self, domain: &str) -> Option<u64> {
        let lead = self.lead(domain)?;
        self.log
            .iter()
            .rev()
            // An unchanged guide can be reverified without replacing the incumbent.
            // Changes routed by that same design were not all visible during review.
            .take_while(|e| {
                e["revision"].as_u64().is_some_and(|r| r > lead.since)
                    && !(e["action"] == "design"
                        && !e["detail"]["attention"][domain].is_array()
                        && e["detail"]["reviewed"]
                            .as_array()
                            .is_some_and(|rows| rows.iter().any(|d| d == domain)))
            })
            .find(|e| {
                e["detail"]["attention"][domain].is_array()
                    && matches!(
                        e["action"].as_str(),
                        Some(
                            "goal"
                                | "contract"
                                | "node"
                                | "scan"
                                | "flow"
                                | "decide"
                                | "approve"
                                | "map"
                                | "design"
                        )
                    )
            })
            .and_then(|e| e["revision"].as_u64())
    }

    fn attention<'a>(&'a self, domain: &'a str) -> impl Iterator<Item = &'a Value> {
        let through = self.acknowledged.get(domain).copied().unwrap_or_else(|| {
            self.appointments
                .get(domain)
                .and_then(|v| v.first())
                .map_or(self.revision, |a| a.since)
        });
        let index = self
            .log
            .partition_point(|e| e["revision"].as_u64().is_some_and(|r| r <= through));
        self.log[index..]
            .iter()
            .filter(move |e| e["detail"]["attention"][domain].is_array())
    }

    fn attention_row(domain: &str, event: &Value) -> Value {
        let mut row = crate::schedule::event_summary(event, false);
        row["affected"] = event["detail"]["attention"][domain].clone();
        row
    }

    fn duties(&self) -> BTreeMap<&str, Duty> {
        let mut duties = BTreeMap::new();
        if self.appointments.is_empty() && self.consultation.is_none() {
            return duties;
        }
        let now = crate::now_ms().unwrap_or(u64::MAX);
        for domain in self.appointments.keys() {
            if self.lead(domain).is_some() {
                duties.insert(domain.as_str(), Duty::Dormant);
            }
        }
        for (id, t) in &self.tasks {
            if t.progress == Progress::Pending
                && t.paused.is_some()
                && !t.claimed
                && t.stale.is_none()
                && let Some(domain) = self.task_domain(t)
                && let Some(lead) = self.lead(domain)
                && let Some(event) = self.log.iter().rev().find(|e| {
                    e["detail"]["task"] == *id
                        && matches!(
                            e["action"].as_str(),
                            Some("lead-dispatch" | "return" | "start" | "pause" | "resume")
                        )
                })
                && event["action"] == "lead-dispatch"
                && event["detail"]["action"] == "escalate"
                && event["detail"]["since"] == lead.since
            {
                duties
                    .entry(domain)
                    .and_modify(|d| *d = (*d).max(Duty::Escalate));
                continue;
            }
            let Some(a) = t.attempts.last() else { continue };
            if t.claimed || t.stale.is_some() || (!a.direct && a.lead.is_none()) {
                continue;
            }
            let Some(domain) = self.task_domain(t) else {
                continue;
            };
            let Some(lead) = self.lead(domain) else {
                continue;
            };
            let duty = if let Some(active) = t.active() {
                if !active.direct && management(active, domain, lead).is_none() {
                    continue;
                }
                if now.saturating_sub(active.started) >= active.reserved_ms {
                    Duty::Recover
                } else if t.paused.is_some() || active.handoffs.last().is_some_and(|h| h.blocked) {
                    Duty::Blocked
                } else if active.direct {
                    Duty::Executing
                } else {
                    Duty::Waiting
                }
            } else if let Some(link) = management(a, domain, lead) {
                match link.outcome.as_deref() {
                    Some("escalate") if t.paused.is_some() => Duty::Escalate,
                    Some("blocked") if t.paused.is_some() => Duty::Blocked,
                    Some("budget") if t.paused.is_some() => Duty::Budget,
                    _ if t.needs_lead_review() && t.candidate.is_some() => Duty::Review,
                    _ => continue,
                }
            } else {
                continue;
            };
            duties.entry(domain).and_modify(|d| *d = (*d).max(duty));
        }
        for c in self.consultation.iter().chain(&self.parallel_consultations) {
            if c.role == "lead" {
                let duty = if now.saturating_sub(c.started) >= c.reserved_ms {
                    Duty::Recover
                } else {
                    Duty::Consulting
                };
                duties.insert(&c.label, duty);
            }
        }
        duties
    }

    pub fn team_slice(&self, domain: Option<&str>, limit: usize, preview: usize) -> Value {
        let mut rows = Vec::new();
        let duties = self.duties();
        for d in self
            .domains()
            .into_iter()
            .filter(|d| domain.is_none_or(|filter| filter == *d))
            .take(limit)
        {
            let a = self.lead(d);
            let mut events = self.attention(d);
            let pending: Vec<_> = events
                .by_ref()
                .take(preview)
                .map(|e| Self::attention_row(d, e))
                .collect();
            let mut row = json!({"domain":d,"lead":a.map(|a|&a.name),"remit":a.map(|a|&a.remit),"attention":pending.len() + events.count()});
            if let Some(duty) = duties.get(d) {
                row["duty"] = json!(duty);
            }
            if !pending.is_empty() {
                row["pending"] = Value::Array(pending);
            }
            rows.push(row);
        }
        Value::Array(rows)
    }

    pub fn team(&self) -> Value {
        self.team_slice(None, usize::MAX, 0)
    }

    pub fn team_report(&self, domain: Option<&str>, lead: Option<&str>) -> Value {
        let mut rows = Vec::new();
        let duties = self.duties();
        let mut conflicts = Vec::new();
        let mut seen = BTreeSet::new();
        for d in self.domains() {
            let current = self.lead(d);
            if domain.is_some_and(|v| v != d)
                || lead.is_some_and(|v| current.is_none_or(|a| a.name != v))
            {
                continue;
            }
            let nodes: Ids = self
                .nodes
                .iter()
                .filter(|(_, n)| n.domain == d)
                .map(|(id, _)| id.clone())
                .collect();
            let mut tasks = Vec::new();
            for (id, t) in &self.tasks {
                if t.nodes.is_disjoint(&nodes) {
                    continue;
                }
                let a = t.active();
                if (self.task_domain(t).is_none()
                    || (t.owner != d && current.is_none_or(|a| a.name != t.owner)))
                    && seen.insert(id)
                {
                    let domains: BTreeSet<_> =
                        t.nodes.iter().map(|n| &self.nodes[n].domain).collect();
                    conflicts.push(json!({"task":id,"owner":t.owner,"domains":domains}));
                }
                let mut row = json!({"id":id,"owner":t.owner,"progress":t.progress,"direct":t.direct,"scope":t.scope,"attempt":a.map(|a|&a.id),"worker":a.map(|a|&a.worker),"claimed":t.claimed,"stale":t.stale,"exclusions":t.exclusions});
                if let (Some(lead), Some(last)) = (current, t.attempts.last())
                    && let Some(link) = management(last, d, lead)
                {
                    row["management"] = json!({
                        "attempt":last.id,"since":link.since,"dispatch":link.dispatch,
                        "handback":link.handback,"outcome":link.outcome,"summary":link.summary,
                        "adopted":link.adopted,"pending":t.needs_lead_review()
                    });
                }
                tasks.push(row);
            }
            let attention: Vec<_> = self
                .attention(d)
                .map(|e| Self::attention_row(d, e))
                .collect();
            let consultation = self.log.iter().rev().find(|e| {
                e["action"] == "role-end"
                    && e["detail"]["role"] == "lead"
                    && e["detail"]["label"] == d
            });
            let mut row = json!({"domain":d,"lead":current,"nodes":nodes,"contracts":self.contracts_for(&nodes),"tasks":tasks,"attention":attention,"guide_review":self.guide_review(d),"last_consultation":consultation});
            if let Some(duty) = duties.get(d) {
                row["duty"] = json!(duty);
            }
            if let Some(active) = self
                .consultation
                .iter()
                .chain(&self.parallel_consultations)
                .find(|c| c.role == "lead" && c.label == d)
            {
                row["consultation"] = json!(active);
            }
            rows.push(row);
        }
        json!({"revision":self.revision,"domains":rows,"conflicts":conflicts,"schema":self.schema})
    }
}

pub fn execute(command: Command, expected: Option<u64>) -> Result<()> {
    use Command::*;
    // A pipe must not hold the project lock while waiting for its producer.
    let guide = if let Appoint { guide, .. } = &command {
        Some(read_json(guide)?)
    } else {
        None
    };
    let mut store = Store::open()?;
    let p = &mut store.state;
    if expected.is_some_and(|r| r != p.revision) {
        return Err("project changed since revision".into());
    }
    if let Team { domain, lead } = command {
        return compact(&p.team_report(domain.as_deref(), lead.as_deref()));
    }
    director()?;
    let (action, mut detail) = match command {
        Team { .. } => unreachable!(),
        Appoint {
            domain,
            name,
            remit,
            exclusions,
            model,
            reason,
            ..
        } => {
            ModelRoutes::load()?.check_lead_model(&model)?;
            let mut lead = Appointment {
                name,
                remit,
                exclusions,
                model,
                reason,
                guide: guide.unwrap(),
                since: p.revision + 1,
                until: None,
            };
            if let Some(old) = p.lead(&domain) {
                lead.since = old.since;
                if old == &lead && p.guide_review(&domain).is_none() {
                    return compact(
                        &json!({"domain":domain,"lead":old.name,"revision":p.revision}),
                    );
                }
                if expected.is_none() {
                    return Err("replacing a Lead requires --at-revision REV".into());
                }
            }
            let detail = json!({"domain":domain,"lead":lead.name,"source":"registered"});
            p.appoint(&domain, lead)?;
            ("appoint", detail)
        }
        Dismiss {
            domain,
            name,
            reason,
        } => {
            if reason.trim().is_empty() || p.lead(&domain).is_none_or(|a| a.name != name) {
                return Err("dismiss requires the current Lead and a reason".into());
            }
            p.require_idle(&domain)?;
            p.appointments
                .get_mut(&domain)
                .unwrap()
                .last_mut()
                .unwrap()
                .until = Some(p.revision + 1);
            (
                "dismiss",
                json!({"domain":domain,"lead":name,"reason":reason}),
            )
        }
        Acknowledge {
            domain,
            name,
            through,
        } => {
            if through > p.revision
                || p.lead(&domain)
                    .is_none_or(|a| a.name != name || through < a.since)
            {
                return Err(
                    "acknowledgement does not match current appointment and revision".into(),
                );
            }
            if p.acknowledged.get(&domain).is_some_and(|v| *v >= through) {
                return compact(&json!({"revision":p.revision}));
            }
            p.acknowledged.insert(domain.clone(), through);
            (
                "acknowledge",
                json!({"domain":domain,"lead":name,"through":through}),
            )
        }
        Transfer {
            task,
            to,
            reason,
            scope,
            exclusions,
        } => {
            let t = p.task(&task)?;
            if t.progress != Progress::Pending
                || t.claimed
                || t.paused.is_some()
                || reason.trim().is_empty()
            {
                return Err("transfer needs idle pending work and a reason".into());
            }
            if matches!(to, Executor::Lead) && p.task_lead(t).is_none() {
                return Err("transfer requires an appointed Lead".into());
            }
            if scope
                .iter()
                .any(|path| !t.scope.iter().any(|s| Path::new(path).starts_with(s)))
            {
                return Err("cannot expand scope in transfer".into());
            }
            let mut detail = json!({"task":task,"reason":reason,"previous_scope":t.scope,"previous_direct":t.direct});
            let t = p.tasks.get_mut(&task).unwrap();
            if !scope.is_empty() {
                t.scope = scope;
            }
            if let Some(s) = exclusions {
                t.exclusions = s;
            }
            t.direct = matches!(to, Executor::Lead);
            detail["direct"] = json!(t.direct);
            detail["scope"] = json!(t.scope);
            p.model_choices.remove(&task);
            ("transfer", detail)
        }
    };
    detail["revision"] = json!(p.revision + 1);
    store.commit(action, detail.clone())?;
    compact(&detail)
}
