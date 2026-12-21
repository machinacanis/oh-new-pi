use crate::{
    Result, delivery, now_ms,
    source::{self, Index},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    env,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
};

pub type Ids = BTreeSet<String>;
pub const STATE: &str = ".omp/onp/project.json";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, clap::ValueEnum, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Observed,
    Intended,
    Unknown,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
pub struct Node {
    pub domain: String,
    pub description: String,
    pub kind: Kind,
    pub files: Ids,
    pub uses: Ids,
    pub marked: bool,
}

#[derive(Serialize, Deserialize)]
pub struct Revision {
    pub text: String,
    pub nodes: Ids,
    pub at: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Message {
    pub from: String,
    pub to: String,
    pub text: String,
}

#[derive(Serialize, Deserialize)]
pub struct Decision {
    pub text: String,
    pub nodes: Ids,
    pub author: String,
    pub reason: String,
    pub approved_by: Option<String>,
    pub seen: bool,
    pub at: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Experience {
    pub text: String,
    pub condition: String,
    pub reconsider: String,
    pub evidence: String,
    pub author: String,
    pub nodes: Ids,
    pub contracts: BTreeMap<String, usize>,
    pub goal_version: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub challenges: Vec<u64>,
    pub retired: Option<Retirement>,
    pub at: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Retirement {
    pub by: String,
    pub reason: String,
    pub at: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Progress {
    Pending,
    Running,
    Review,
    Accepted,
    Integrated,
}

// Operation IDs are role-start revisions, not the names of native Hub jobs.
#[derive(Serialize, Deserialize)]
pub struct LeadLink {
    pub domain: String,
    pub since: u64,
    pub dispatch: Option<u64>,
    pub handback: Option<u64>,
    pub outcome: Option<String>,
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub adopted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guidance: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct Attempt {
    pub id: String,
    pub worker: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsible: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead: Option<LeadLink>,
    #[serde(default)]
    pub direct: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selection: Option<crate::selection::Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<crate::selection::Execution>,
    pub base: String,
    pub started: u64,
    pub reserved_ms: u64,
    pub settled_ms: Option<u64>,
    #[serde(default)]
    pub context_limits: crate::context::Limits,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tool_inputs: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knowledge_key: Option<String>,
    pub checkpoint: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub advice: crate::knowledge::Exposure,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub findings: Vec<crate::knowledge::Record>,
    #[serde(default)]
    pub compactions: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub handoffs: Vec<Handoff>,
    pub contracts: BTreeMap<String, usize>,
    pub goal_version: usize,
}

#[derive(Serialize, Deserialize)]
pub struct Handoff {
    pub at: u64,
    pub text: String,
    pub blocked: bool,
}

#[derive(Serialize, Deserialize)]
pub struct Task {
    pub owner: String,
    #[serde(default)]
    pub direct: bool,
    #[serde(default)]
    pub exclusions: String,
    pub goal: String,
    pub acceptance: String,
    pub nodes: Ids,
    pub needs: Ids,
    pub scope: Vec<String>,
    pub seconds: u64,
    pub progress: Progress,
    pub attempts: Vec<Attempt>,
    pub claimed: bool,
    pub paused: Option<String>,
    pub stale: Option<String>,
    pub candidate: Option<String>,
    pub evidence: Vec<Value>,
}
impl Task {
    pub fn active(&self) -> Option<&Attempt> {
        self.attempts.last().filter(|a| a.settled_ms.is_none())
    }
    pub fn needs_lead_review(&self) -> bool {
        self.progress == Progress::Review
            && self
                .attempts
                .last()
                .and_then(|a| a.lead.as_ref())
                .is_some_and(|l| l.outcome.as_deref() != Some("ready"))
    }
    pub fn done(&self) -> bool {
        self.progress == Progress::Integrated && self.stale.is_none()
    }
}

#[derive(Serialize, Deserialize)]
pub struct Consultation {
    pub id: String,
    pub role: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<String>,
    pub commit: String,
    pub started: u64,
    pub reserved_ms: u64,
}

#[derive(Serialize, Deserialize)]
pub struct Project {
    pub schema: u32,
    pub revision: u64,
    pub goals: Vec<String>,
    pub nodes: BTreeMap<String, Node>,
    pub contracts: BTreeMap<String, Vec<Revision>>,
    pub flows: BTreeMap<String, Vec<Message>>,
    pub decisions: BTreeMap<String, Vec<Decision>>,
    #[serde(default)]
    pub experiences: BTreeMap<String, Vec<Experience>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tools: BTreeMap<String, crate::workflow::assets::Tool>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tool_results: BTreeMap<String, crate::workflow::assets::Receipt>,
    pub tasks: BTreeMap<String, Task>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub appointments: BTreeMap<String, Vec<crate::organization::Appointment>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub acknowledged: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_choices: BTreeMap<String, crate::selection::Choice>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model_notes: Vec<crate::selection::Note>,
    pub integration: Option<String>,
    pub stable: Option<String>,
    pub releases: Vec<Value>,
    pub log: Vec<Value>,
    pub budget_ms: Option<u64>,
    #[serde(default)]
    pub consultation: Option<Consultation>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parallel_consultations: Vec<Consultation>,
    #[serde(default)]
    pub consultation_ms: u64,
    pub concurrency: usize,
    pub index: Index,
    pub integrated_index: Option<Index>,
}

pub const WORKTREES: &str = ".omp/onp/.runtime/worktrees";

// An isolated checkout has its own .git boundary and may contain an old project snapshot.
pub fn workspace() -> Result<Option<(PathBuf, String)>> {
    let cwd = env::current_dir()?;
    let expected = env::var_os("ONP_WORKER");
    for dir in cwd.ancestors() {
        if let Some(container) = dir.parent()
            && container.ends_with(WORKTREES)
        {
            let key = dir.file_name().ok_or("missing attempt ID")?;
            if expected.as_ref().is_some_and(|id| id != key) {
                return Err("wrong attempt workspace".into());
            }
            let root = container
                .ancestors()
                .nth(Path::new(WORKTREES).components().count())
                .ok_or("missing workspace owner")?;
            if !dir.join(".git").is_file() || !root.join(STATE).is_file() {
                return Err("missing ONP workspace or project".into());
            }
            return Ok(Some((
                root.to_owned(),
                key.to_str().ok_or("invalid attempt ID")?.to_owned(),
            )));
        }
    }
    if expected.is_some() {
        return Err("outside assigned ONP workspace".into());
    }
    Ok(None)
}

pub fn root() -> Result<PathBuf> {
    find_root(&env::current_dir()?)?
        .ok_or_else(|| "no ONP project here. Describe your project goal to the Director".into())
}

pub fn find_root(cwd: &Path) -> Result<Option<PathBuf>> {
    for ancestor in cwd.ancestors() {
        if ancestor.join(STATE).try_exists()? {
            return Ok(Some(ancestor.to_path_buf()));
        }
        if ancestor.join(".git").try_exists()? {
            break;
        }
    }
    Ok(None)
}

pub struct Store {
    pub root: PathBuf,
    pub state: Project,
    _lock: File,
}

impl Store {
    fn lock(root: &Path) -> Result<File> {
        let dir = root.join(".omp/onp/.runtime");
        fs::create_dir_all(&dir)?;
        let lock = File::options()
            .create(true)
            .append(true)
            .open(dir.join("lock"))?;
        lock.lock()?;
        Ok(lock)
    }

    pub fn init(goal: String, graph: Option<crate::mapping::Delta>) -> Result<Self> {
        let root = env::current_dir()?;
        if find_root(&root)?.is_some() {
            return Err("project already initialized. Continue with the current brief".into());
        }
        let mut state = Project {
            schema: 2,
            revision: 0,
            goals: vec![goal],
            nodes: BTreeMap::new(),
            contracts: BTreeMap::new(),
            flows: BTreeMap::new(),
            decisions: BTreeMap::new(),
            experiences: BTreeMap::new(),
            tools: BTreeMap::new(),
            tool_results: BTreeMap::new(),
            tasks: BTreeMap::new(),
            appointments: BTreeMap::new(),
            acknowledged: BTreeMap::new(),
            model_choices: BTreeMap::new(),
            model_notes: Vec::new(),
            integration: delivery::head(&root)?,
            stable: None,
            releases: vec![],
            log: vec![],
            budget_ms: None,
            consultation: None,
            parallel_consultations: Vec::new(),
            consultation_ms: 0,
            concurrency: 1,
            index: Index::default(),
            integrated_index: None,
        };
        state.refresh(source::scan(&root)?);
        let detail = match graph {
            Some(delta) => crate::mapping::stage(&mut state, delta)?.unwrap_or_else(|| json!({})),
            None => json!({}),
        };
        // Reject invalid plans before creating project files or pinning a Git baseline.
        state.validate()?;
        let lock = Self::lock(&root)?;
        if find_root(&root)?.is_some() {
            return Err("project already initialized. Continue with the current brief".into());
        }
        let ignore = root.join(".omp/onp/.gitignore");
        if !ignore.try_exists()? {
            fs::write(ignore, "/.runtime/\n")?;
        }
        if let Some(sha) = &state.integration {
            delivery::pin(&root, &format!("baseline-{}-{sha}", now_ms()?), sha)?;
        }
        let mut store = Self {
            root,
            state,
            _lock: lock,
        };
        store.commit_validated("init", [detail])?;
        if let Err(error) = crate::report::created(&store) {
            eprintln!("onp: initial session telemetry not linked: {error}");
        }
        Ok(store)
    }

    pub fn open() -> Result<Self> {
        Self::open_at(root()?)
    }

    pub fn open_at(root: PathBuf) -> Result<Self> {
        let lock = Self::lock(&root)?;
        let state: Project =
            serde_json::from_reader(std::io::BufReader::new(File::open(root.join(STATE))?))?;
        if !matches!(state.schema, 1 | 2) {
            return Err(format!("unsupported project schema {}", state.schema).into());
        }
        state.validate()?;
        Ok(Self {
            root,
            state,
            _lock: lock,
        })
    }

    pub fn into_state(self) -> Project {
        self.state
    }

    pub fn commit(&mut self, action: &str, detail: Value) -> Result<()> {
        self.commit_many(action, [detail])
    }

    pub fn commit_many(
        &mut self,
        action: &str,
        details: impl IntoIterator<Item = Value>,
    ) -> Result<()> {
        self.state.validate()?;
        self.commit_validated(action, details)
    }

    fn commit_validated(
        &mut self,
        action: &str,
        details: impl IntoIterator<Item = Value>,
    ) -> Result<()> {
        let at = now_ms()?;
        if self.state.schema == 1 {
            let path = self.root.join(STATE);
            let backup = self.root.join(format!(
                ".omp/onp/.runtime/schema-1-r{}.json",
                self.state.revision
            ));
            if !backup.try_exists()? {
                fs::hard_link(&path, &backup)?;
            } else if fs::read(&path)? != fs::read(&backup)? {
                return Err("schema migration backup conflicts with project state".into());
            }
            self.state.schema = 2;
        }
        for mut detail in details {
            self.state.route_change(action, &mut detail);
            self.state.revision += 1;
            self.state.log.push(
                json!({"revision":self.state.revision,"at":at,"action":action,"detail":detail}),
            );
        }
        let tmp = self.root.join(".omp/onp/.runtime/project.tmp");
        let mut writer = std::io::BufWriter::new(File::create(&tmp)?);
        serde_json::to_writer_pretty(&mut writer, &self.state)?;
        writer.flush()?;
        writer.get_ref().sync_all()?;
        fs::rename(tmp, self.root.join(STATE))?;
        #[cfg(unix)]
        File::open(self.root.join(".omp/onp"))?.sync_all()?;
        Ok(())
    }
}

fn require_ids<T>(ids: &Ids, map: &BTreeMap<String, T>, kind: &str) -> Result<()> {
    if let Some(id) = ids.iter().find(|id| !map.contains_key(*id)) {
        return Err(format!("unknown {kind} {id}").into());
    }
    Ok(())
}

impl Project {
    pub fn validate(&self) -> Result<()> {
        if self.goals.is_empty()
            || self.goals.iter().any(|g| g.trim().is_empty())
            || self.concurrency == 0
        {
            return Err("a project needs a goal and at least one slot".into());
        }
        for id in self
            .tasks
            .keys()
            .chain(self.nodes.keys())
            .chain(self.contracts.keys())
            .chain(self.flows.keys())
            .chain(self.decisions.keys())
            .chain(self.experiences.keys())
        {
            if !source::valid_id(id) {
                return Err(format!("invalid ID {id}").into());
            }
        }
        for node in self.nodes.values() {
            require_ids(&node.uses, &self.nodes, "node")?;
            if node.files.iter().any(|p| !source::safe_scope(p)) {
                return Err("invalid node path".into());
            }
        }
        for messages in self.flows.values() {
            for m in messages {
                if !self.nodes.contains_key(&m.from)
                    || !self.nodes.contains_key(&m.to)
                    || m.text.trim().is_empty()
                {
                    return Err(format!("invalid flow step {} -> {}", m.from, m.to).into());
                }
            }
        }
        for versions in self.decisions.values() {
            let d = versions.last().ok_or("empty decision history")?;
            if d.nodes.is_empty()
                || [&d.text, &d.author, &d.reason]
                    .iter()
                    .any(|s| s.trim().is_empty())
            {
                return Err("decision needs content, author, reason and nodes".into());
            }
            require_ids(&d.nodes, &self.nodes, "node")?;
        }
        for revisions in self.contracts.values() {
            let current = revisions.last().ok_or("empty contract")?;
            if current.nodes.is_empty() || current.text.trim().is_empty() {
                return Err("contract requires content and nodes".into());
            }
            require_ids(&current.nodes, &self.nodes, "node")?;
        }
        for versions in self.experiences.values() {
            if versions.is_empty() {
                return Err("empty experience history".into());
            }
            for e in versions {
                if e.nodes.is_empty()
                    || [&e.text, &e.condition, &e.reconsider, &e.evidence, &e.author]
                        .iter()
                        .any(|s| s.trim().is_empty())
                {
                    return Err("experience needs text, condition, reconsideration, evidence, author and nodes".into());
                }
                require_ids(&e.nodes, &self.nodes, "node")?;
                for (id, version) in &e.contracts {
                    if !self
                        .contracts
                        .get(id)
                        .is_some_and(|v| (1..=v.len()).contains(version))
                    {
                        return Err(
                            format!("experience references unknown contract version {id}").into(),
                        );
                    }
                }
                if let Some(r) = &e.retired
                    && (r.by.trim().is_empty() || r.reason.trim().is_empty())
                {
                    return Err("retirement needs an author and reason".into());
                }
            }
        }
        for (id, t) in &self.tasks {
            require_ids(&t.nodes, &self.nodes, "node")?;
            if t.attempts.iter().any(|a| {
                a.tool_inputs
                    .values()
                    .any(|k| !self.tool_results.contains_key(k))
            }) {
                return Err(format!("{id}: missing tool evidence").into());
            }
            if t.active().is_some() != (t.progress == Progress::Running)
                || t.attempts.iter().any(|a| !source::valid_id(&a.id))
            {
                return Err(format!("{id}: inconsistent attempt").into());
            }
            for a in &t.attempts {
                for (name, seen) in &a.advice {
                    if !self.experiences.get(name).is_some_and(|v| {
                        !seen.is_empty()
                            && !seen.contains(&0)
                            && seen.last().is_some_and(|n| *n <= v.len())
                    }) {
                        return Err(format!("{id}: invalid advice history for {name}").into());
                    }
                }
                for record in &a.findings {
                    let f = &record.finding;
                    match (&f.experience, f.version) {
                        (None, None) => {}
                        (Some(name), Some(v))
                            if a.advice.get(name).is_some_and(|seen| seen.contains(&v)) => {}
                        _ => return Err(format!("{id}: finding refers to unseen advice").into()),
                    }
                }
            }
            require_ids(&t.needs, &self.tasks, "task")?;
            if t.nodes.is_empty()
                || t.scope.is_empty()
                || t.scope.iter().any(|s| !source::safe_scope(s))
                || t.seconds == 0
                || t.seconds > u64::MAX / 1000
                || [t.goal.as_str(), &t.owner, &t.acceptance]
                    .iter()
                    .any(|s| s.trim().is_empty())
            {
                return Err(format!("{id} needs a goal, owner, acceptance, nodes, safe paths and a positive estimate").into());
            }
        }
        self.validate_team()?;
        self.priorities()?;
        Ok(())
    }

    pub fn refresh(&mut self, index: Index) {
        for id in index.markers.keys() {
            self.nodes
                .entry(id.clone())
                .or_insert_with(|| Node {
                    domain: id.split('.').next().unwrap().to_owned(),
                    description: id.clone(),
                    kind: Kind::Observed,
                    files: Ids::new(),
                    uses: Ids::new(),
                    marked: true,
                })
                .marked = true;
        }
        self.index = index;
    }

    pub fn files_for(&self, id: &str) -> Ids {
        self.nodes[id]
            .files
            .iter()
            .cloned()
            .chain(
                self.index
                    .markers
                    .get(id)
                    .into_iter()
                    .flatten()
                    .map(|m| m.path.clone()),
            )
            .collect()
    }

    pub fn issues(&self) -> Vec<String> {
        self.index_issues(&self.index)
    }

    pub fn index_issues(&self, index: &Index) -> Vec<String> {
        let mut errors = vec![];
        for (id, locations) in &index.markers {
            if locations.len() > 1 {
                errors.push(format!("{id}: duplicate markers {locations:?}"));
            }
        }
        for (id, node) in &self.nodes {
            if node.marked && !index.markers.contains_key(id) {
                errors.push(format!("{id}: missing marker"));
            }
            for path in &node.files {
                if node.kind == Kind::Observed && !index.files.contains_key(path) {
                    errors.push(format!("{id}: missing file {path}"));
                }
            }
        }
        errors
    }

    pub fn priorities(&self) -> Result<BTreeMap<String, u64>> {
        // Remove leaves first so each predecessor sees the longest downstream path.
        let mut children: BTreeMap<_, usize> =
            self.tasks.keys().map(|id| (id.as_str(), 0)).collect();
        for t in self.tasks.values() {
            for dep in &t.needs {
                *children
                    .get_mut(dep.as_str())
                    .ok_or_else(|| format!("unknown task {dep}"))? += 1;
            }
        }
        let mut leaves: Vec<_> = children
            .iter()
            .filter(|(_, n)| **n == 0)
            .map(|(id, _)| *id)
            .collect();
        let mut remaining = BTreeMap::<String, u64>::new();
        while let Some(id) = leaves.pop() {
            let task = &self.tasks[id];
            let total = remaining
                .get(id)
                .copied()
                .unwrap_or(0)
                .saturating_add(if task.done() { 0 } else { task.seconds });
            remaining.insert(id.to_owned(), total);
            for dep in &task.needs {
                let weight = remaining.entry(dep.clone()).or_default();
                *weight = (*weight).max(total);
                let left = children.get_mut(dep.as_str()).unwrap();
                *left -= 1;
                if *left == 0 {
                    leaves.push(dep);
                }
            }
        }
        if children.values().any(|n| *n != 0) {
            return Err(format!(
                "task dependency cycle involving {:?}",
                children
                    .into_iter()
                    .filter(|(_, n)| *n > 0)
                    .map(|(k, _)| k)
                    .collect::<Vec<_>>()
            )
            .into());
        }
        Ok(remaining)
    }

    pub fn impact(&self, mut nodes: Ids, paths: &Ids, mut tasks: Ids) -> (Ids, Ids) {
        let mut callers: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for (id, node) in &self.nodes {
            if !paths.is_empty() && !self.files_for(id).is_disjoint(paths) {
                nodes.insert(id.clone());
            }
            for used in &node.uses {
                callers.entry(used).or_default().push(id);
            }
        }
        expand(&mut nodes, &callers);
        let mut downstream = BTreeMap::new();
        for (id, t) in &self.tasks {
            if !nodes.is_disjoint(&t.nodes)
                || paths
                    .iter()
                    .any(|p| t.scope.iter().any(|s| Path::new(p).starts_with(s)))
            {
                tasks.insert(id.clone());
            }
            for dep in &t.needs {
                downstream
                    .entry(dep.as_str())
                    .or_insert_with(Vec::new)
                    .push(id.as_str());
            }
        }
        expand(&mut tasks, &downstream);
        (nodes, tasks)
    }

    pub fn invalidate(&mut self, tasks: &Ids, reason: &str) {
        for id in tasks {
            let task = self.tasks.get_mut(id).unwrap();
            if task.progress != Progress::Pending {
                task.stale = Some(reason.into());
            }
        }
    }

    pub(crate) fn matching_contracts<'a>(
        &'a self,
        nodes: &'a Ids,
    ) -> impl Iterator<Item = (&'a String, usize)> {
        self.contracts
            .iter()
            .filter(|(_, versions)| !versions.last().unwrap().nodes.is_disjoint(nodes))
            .map(|(id, versions)| (id, versions.len()))
    }

    pub fn contracts_for(&self, nodes: &Ids) -> BTreeMap<String, usize> {
        self.matching_contracts(nodes)
            .map(|(id, version)| (id.clone(), version))
            .collect()
    }

    pub fn task(&self, id: &str) -> Result<&Task> {
        self.tasks
            .get(id)
            .ok_or_else(|| format!("unknown task {id}").into())
    }

    pub(crate) fn contracts_changed(&self, e: &Experience) -> bool {
        let nodes = self.context_nodes(&e.nodes);
        self.matching_contracts(&nodes)
            .ne(e.contracts.iter().map(|(id, &version)| (id, version)))
    }

    pub fn experience_status(&self, e: &Experience) -> &'static str {
        if e.retired.is_some() {
            "retired"
        } else if !e.challenges.is_empty() || self.contracts_changed(e) {
            "review"
        } else {
            "active"
        }
    }

    pub fn experiences_needing_review(&self, domain: Option<&str>, limit: usize) -> Vec<&String> {
        self.experiences
            .iter()
            .filter_map(|(id, versions)| {
                let e = versions.last()?;
                let in_domain =
                    domain.is_none_or(|d| e.nodes.iter().any(|n| self.nodes[n].domain == d));
                (in_domain && self.experience_status(e) == "review").then_some(id)
            })
            .take(limit)
            .collect()
    }

    pub fn decisions_for(&self, nodes: &Ids) -> Vec<Value> {
        self.decisions
            .iter()
            .filter_map(|(id, versions)| {
                let d = versions.last()?;
                (!d.nodes.is_disjoint(nodes))
                    .then(|| json!({"id":id,"version":versions.len(),"decision":d}))
            })
            .collect()
    }

    pub fn pending_decisions(&self) -> Ids {
        if self.decisions.is_empty() {
            return Ids::new();
        }
        let affected = self
            .decisions
            .values()
            .filter_map(|v| v.last())
            .filter(|d| d.approved_by.is_none())
            .flat_map(|d| d.nodes.iter().cloned())
            .collect();
        self.impact(affected, &Ids::new(), Ids::new()).1
    }

    pub fn context_nodes(&self, roots: &Ids) -> Ids {
        let mut nodes = roots.clone();
        let mut pending: Vec<_> = roots.iter().collect();
        while let Some(id) = pending.pop() {
            for dependency in &self.nodes[id].uses {
                if !nodes.contains(dependency) {
                    nodes.insert(dependency.clone());
                    pending.push(dependency);
                }
            }
        }
        nodes
    }
}

fn expand(set: &mut Ids, adjacency: &BTreeMap<&str, Vec<&str>>) {
    let mut queue: Vec<_> = set.iter().cloned().collect();
    while let Some(id) = queue.pop() {
        for &next in adjacency.get(id.as_str()).into_iter().flatten() {
            if set.insert(next.into()) {
                queue.push(next.into());
            }
        }
    }
}
