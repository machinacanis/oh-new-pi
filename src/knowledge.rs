use crate::{Result, commands::compact, context::Limits, now_ms, project::Store, skills::Role};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub type Exposure = BTreeMap<String, BTreeSet<usize>>;

pub fn check_version(
    versions: &[crate::project::Experience],
    expected: Option<usize>,
) -> Result<()> {
    if expected.is_some_and(|v| v != versions.len()) {
        return Err("unknown or superseded experience version".into());
    }
    if expected.is_none()
        && versions
            .last()
            .is_some_and(|e| !e.challenges.is_empty() && e.retired.is_none())
    {
        return Err("inspect challenges and provide --version before resolving them".into());
    }
    Ok(())
}

pub fn exposed(card: &Value) -> Exposure {
    let mut seen = Exposure::new();
    if let Some(items) = card["experiences"].as_array() {
        for item in items {
            seen.entry(item["id"].as_str().unwrap().into())
                .or_default()
                .insert(item["version"].as_u64().unwrap() as usize);
        }
    }
    seen
}

#[derive(clap::Args, Serialize, Deserialize, PartialEq)]
pub struct Finding {
    pub text: String,
    #[arg(long)]
    pub evidence: String,
    /// Attach a reusable observation to one assigned graph node.
    #[arg(long)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    #[arg(long, default_value = "fact", value_parser = ["fact", "ruled-out", "open", "next", "automate"])]
    pub kind: String,
    #[arg(long, requires = "version")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub experience: Option<String>,
    #[arg(long, requires = "experience")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<usize>,
}

#[derive(Serialize, Deserialize)]
pub struct Record {
    pub revision: u64,
    pub at: u64,
    #[serde(flatten)]
    pub finding: Finding,
}

pub fn record(mut store: Store, task: String, finding: Finding) -> Result<()> {
    if finding.text.trim().is_empty()
        || finding.evidence.trim().is_empty()
        || finding.text.len() + finding.evidence.len() > 2048
    {
        return Err("provide a finding and evidence reference within 2048 bytes".into());
    }
    let p = &mut store.state;
    if finding
        .node
        .as_ref()
        .is_some_and(|n| !p.tasks[&task].nodes.contains(n))
        || (finding.kind == "automate" && finding.node.is_none())
    {
        return Err("choose an assigned node for this finding".into());
    }
    let a = p.tasks.get_mut(&task).unwrap().attempts.last_mut().unwrap();
    if let Some(previous) = a.findings.iter().find(|r| r.finding == finding) {
        return compact(&json!({"revision":previous.revision,"attempt":a.id}));
    }
    let revision = p.revision + 1;
    let receipt = json!({"revision":revision,"attempt":a.id});
    let mut detail = json!({"task":task,"attempt":a.id});
    let mut affected = None;
    if let (Some(id), Some(version)) = (&finding.experience, finding.version) {
        if !a.advice.get(id).is_some_and(|seen| seen.contains(&version)) {
            return Err("experience version was not provided to this attempt".into());
        }
        let versions = p.experiences.get_mut(id).ok_or("unknown experience")?;
        let latest = versions.len();
        let e = versions
            .get_mut(version.checked_sub(1).ok_or("invalid experience version")?)
            .ok_or("unknown experience version")?;
        detail["id"] = json!(id);
        detail["version"] = json!(version);
        if version == latest && e.retired.is_none() {
            if e.challenges.is_empty() {
                affected = Some(id.clone());
            }
            e.challenges.push(revision);
        }
    }
    a.findings.push(Record {
        revision,
        at: now_ms()?,
        finding,
    });
    if let Some(id) = affected {
        p.advice_update(&id, &mut detail);
    }
    store.commit("finding", detail)?;
    compact(&receipt)
}

// Record the versions actually supplied, including optional material fetched after launch.
pub fn restore(
    mut store: Store,
    task: String,
    limits: Option<Limits>,
    event: Option<String>,
) -> Result<()> {
    let p = &mut store.state;
    let card = p.context(&task, Role::Worker, limits.as_ref())?;
    let a = p.tasks.get_mut(&task).unwrap().attempts.last_mut().unwrap();
    let mut changed = false;
    for (id, versions) in exposed(&card) {
        let seen = a.advice.entry(id).or_default();
        for v in versions {
            changed |= seen.insert(v);
        }
    }
    let mut action = "exposure";
    let mut detail = json!({"task":task,"attempt":a.id});
    if let Some(key) = event {
        if key.trim().is_empty() || key.len() > 256 {
            return Err("expected compaction event ID of at most 256 bytes".into());
        }
        let duplicate = p
            .log
            .iter()
            .rev()
            .take_while(|e| e["action"] != "start" || e["detail"]["attempt"] != a.id)
            .any(|e| {
                e["action"] == "compacted"
                    && e["detail"]["attempt"] == a.id
                    && e["detail"]["event"] == key
            });
        if !duplicate {
            a.compactions += 1;
            action = "compacted";
            detail["event"] = json!(key);
            changed = true;
        }
    }
    if changed {
        store.commit(action, detail)?;
    }
    compact(&card)
}

impl crate::project::Project {
    // Keep notification and state change in the same journal entry and atomic commit.
    pub fn advice_update(&self, id: &str, detail: &mut Value) {
        let recipients: Vec<_> = self
            .tasks
            .values()
            .filter_map(|t| t.active())
            .filter(|a| a.advice.contains_key(id))
            .map(|a| &a.id)
            .collect();
        if recipients.is_empty() {
            return;
        }
        let versions = &self.experiences[id];
        let status = self.experience_status(versions.last().unwrap());
        detail["recipients"] = json!(recipients);
        detail["topic"] = json!(format!("experience/{id}"));
        detail["text"] = json!(format!(
            "Experience {id} v{} is {status}. Discard earlier advice and consult onp context before reuse.",
            versions.len()
        ));
    }

    pub fn experience_findings(&self, id: &str) -> Vec<Value> {
        let mut rows = Vec::new();
        for (task, t) in &self.tasks {
            for a in &t.attempts {
                for record in &a.findings {
                    if record.finding.experience.as_deref() == Some(id) {
                        let mut row = json!(record);
                        row["task"] = json!(task);
                        row["attempt"] = json!(a.id);
                        rows.push(row);
                    }
                }
            }
        }
        rows.sort_by_key(|r| r["revision"].as_u64());
        rows
    }
}
