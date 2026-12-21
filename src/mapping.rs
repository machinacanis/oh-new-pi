use crate::{
    Result,
    commands::compact,
    now_ms,
    organization::director,
    project::{Ids, Kind, Node, Project, Revision, Store},
    schedule::TaskInput,
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{self, BufReader},
    path::Path,
};

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T> {
    Ok(if path == Path::new("-") {
        serde_json::from_reader(io::stdin().lock())?
    } else {
        serde_json::from_reader(BufReader::new(File::open(path)?))?
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Component {
    id: String,
    domain: String,
    description: String,
    kind: Option<Kind>,
    files: Ids,
    uses: Ids,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Contract {
    id: String,
    text: String,
    nodes: Ids,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Delta {
    goal: Option<String>,
    nodes: Vec<Component>,
    contracts: Vec<Contract>,
    tasks: Vec<TaskInput>,
}

pub(crate) fn initial(file: &Path) -> Result<Delta> {
    let graph: Delta = read_json(file)?;
    if graph.goal.is_some() || graph.nodes.is_empty() {
        return Err("initial map requires nodes and takes the goal separately".into());
    }
    Ok(graph)
}

pub fn apply(file: &Path, expected: u64) -> Result<()> {
    director()?;
    let delta: Delta = read_json(file)?;
    let mut store = Store::open()?;
    let p = &mut store.state;
    if p.revision != expected {
        return Err("project changed since revision. Refresh before updating the graph".into());
    }
    let Some(mut detail) = stage(p, delta)? else {
        return compact(
            &json!({"revision":p.revision,"affected":[],"created":[],"unchanged":true}),
        );
    };
    store.commit("map", detail.clone())?;
    detail["revision"] = json!(store.state.revision);
    compact(&detail)
}

// The caller commits the entire graph (including the first goal) or discards it.
pub(crate) fn stage(p: &mut Project, delta: Delta) -> Result<Option<Value>> {
    let goal = delta.goal.filter(|s| Some(s) != p.goals.last());
    let mut roots = Ids::new();
    let mut domains = Ids::new();
    let mut seen = Ids::new();
    let mut nodes = Vec::new();
    for row in delta.nodes {
        if !seen.insert(row.id.clone()) || row.description.trim().is_empty() {
            return Err(format!("duplicate node or missing description: {}", row.id).into());
        }
        p.check_domain_change(&row.id, &row.domain)?;
        let old = p.nodes.get(&row.id);
        let node = Node {
            domain: row.domain,
            description: row.description,
            kind: row
                .kind
                .unwrap_or_else(|| old.map_or(Kind::Intended, |n| n.kind)),
            files: row.files,
            uses: row.uses,
            marked: old.is_some_and(|n| n.marked),
        };
        if old != Some(&node) {
            if let Some(old) = old {
                domains.insert(old.domain.clone());
            }
            roots.insert(row.id.clone());
            nodes.push((row.id, node));
        }
    }
    seen.clear();
    let mut contracts = Vec::new();
    for row in delta.contracts {
        if !seen.insert(row.id.clone()) {
            return Err(format!("duplicate contract {}", row.id).into());
        }
        if let Some(old) = p.contracts.get(&row.id).and_then(|v| v.last()) {
            if old.nodes == row.nodes && old.text == row.text {
                continue;
            }
            roots.extend(old.nodes.iter().cloned());
        }
        roots.extend(row.nodes.iter().cloned());
        contracts.push(row);
    }
    // A project-wide goal change needs the full set. A delta with explicit scope
    // invalidates the union of old and new consumers, including removed edges.
    if goal.is_some() && roots.is_empty() {
        roots.extend(p.nodes.keys().cloned());
    }
    let (before, prior) = p.impact(roots.clone(), &Ids::new(), Ids::new());
    let mut previous = std::collections::BTreeMap::new();
    for (id, node) in nodes {
        if let Some(old) = p.nodes.insert(id.clone(), node) {
            previous.insert(id, old);
        }
    }
    let mut versions = std::collections::BTreeMap::new();
    for c in contracts {
        let history = p.contracts.entry(c.id.clone()).or_default();
        history.push(Revision {
            text: c.text,
            nodes: c.nodes,
            at: now_ms()?,
        });
        versions.insert(c.id, history.len());
    }
    let (mut impacted, mut affected) = p.impact(roots.clone(), &Ids::new(), Ids::new());
    impacted.extend(before);
    affected.extend(prior);
    let created = delta
        .tasks
        .into_iter()
        .map(|row| row.insert(p))
        .collect::<Result<Vec<_>>>()?;
    if roots.is_empty()
        && created.is_empty()
        && versions.is_empty()
        && previous.is_empty()
        && goal.is_none()
    {
        return Ok(None);
    }
    if let Some(goal) = goal {
        p.goals.push(goal);
    }
    p.invalidate(&affected, "graph revised");
    Ok(Some(
        json!({"previous":previous,"roots":roots,"nodes":impacted,"domains":domains,"goal_version":p.goals.len(),"contracts":versions,"created":created,"affected":affected}),
    ))
}
