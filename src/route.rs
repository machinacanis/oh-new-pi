//! Derive the same work instructions from persistent graph inputs in every session.
use crate::{
    Result,
    commands::compact,
    project::{Ids, Project, Store, WORKTREES},
    source::{self, Index},
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{BufRead, BufReader},
    path::Path,
};

#[derive(clap::Args)]
pub struct Query {
    /// Omit inside the assigned worktree.
    pub id: Option<String>,
    /// Read one bounded, graph-linked excerpt from the assigned worktree.
    #[arg(long)]
    pub path: Option<String>,
    #[arg(long, requires="path", value_parser=clap::value_parser!(usize))]
    pub line: Option<usize>,
    /// Continue the source directory without replaying prior facts.
    #[arg(long, conflicts_with = "path")]
    pub offset: Option<usize>,
    /// Select a definition from the baseline index, without reading source.
    #[arg(long, conflicts_with = "path")]
    pub symbol: Option<String>,
}

impl Project {
    pub(crate) fn baseline(&self) -> &Index {
        self.integrated_index.as_ref().unwrap_or(&self.index)
    }

    pub(crate) fn linked_files(&self, nodes: &Ids) -> Ids {
        let index = self.baseline();
        nodes
            .iter()
            .flat_map(|id| {
                self.nodes[id]
                    .files
                    .iter()
                    .chain(index.markers.get(id).into_iter().flatten().map(|m| &m.path))
            })
            .cloned()
            .collect()
    }

    // Include wiring as well as content: replacing a provider can change the
    // meaning of identical bytes. Cycles terminate in context_nodes.
    pub(crate) fn fingerprint(&self, nodes: &Ids, files: &Ids, content: bool) -> String {
        let index = self.baseline();
        let inputs = files
            .iter()
            .map(|path| {
                (
                    path,
                    if content {
                        index.files.get(path).map(|f| f.digest.as_str())
                    } else {
                        None
                    },
                )
            })
            .collect::<Vec<_>>();
        let links = nodes
            .iter()
            .map(|id| (id, &self.nodes[id]))
            .collect::<Vec<_>>();
        let data = (
            links,
            inputs,
            self.contracts_for(nodes),
            self.decisions_for(nodes),
        );
        blake3::hash(&serde_json::to_vec(&data).unwrap())
            .to_hex()
            .to_string()
    }

    fn knowledge_key(&self, id: &str) -> String {
        let task = &self.tasks[id];
        let nodes = self.context_nodes(&task.nodes);
        let mut files = self.linked_files(&nodes);
        for path in self.baseline().files.keys() {
            if task.scope.iter().any(|s| Path::new(path).starts_with(s)) {
                files.insert(path.clone());
            }
        }
        self.fingerprint(&nodes, &files, true)
    }

    pub(crate) fn remember_delivery(&mut self, id: &str) {
        let a = self.tasks[id].attempts.last().unwrap();
        if a.findings.is_empty() && a.handoffs.is_empty() {
            return;
        }
        let stamp = self.knowledge_key(id);
        self.tasks
            .get_mut(id)
            .unwrap()
            .attempts
            .last_mut()
            .unwrap()
            .knowledge_key = Some(stamp);
    }

    // Reference the original evidence instead of copying it into graph records.
    pub(crate) fn lessons(&self, nodes: &Ids, skip: Option<&str>, limit: usize) -> Vec<Value> {
        let mut rows = Vec::new();
        for (id, t) in &self.tasks {
            if skip == Some(id) || !t.done() || nodes.is_disjoint(&t.nodes) {
                continue;
            }
            let Some(a) = t.attempts.last() else { continue };
            let Some(key) = &a.knowledge_key else {
                continue;
            };
            if a.goal_version != self.goals.len() || *key != self.knowledge_key(id) {
                continue;
            }
            for record in a
                .findings
                .iter()
                .rev()
                .filter(|r| {
                    r.finding.node.as_ref().is_some_and(|n| nodes.contains(n))
                        && r.finding.experience.is_none()
                })
                .take(limit)
            {
                rows.push((record.revision,json!({"task":id,"revision":record.revision,"finding":record.finding,"commit":t.candidate})));
            }
            if a.handoffs.last().is_some_and(|h| !h.blocked) {
                rows.push((
                    t.evidence
                        .last()
                        .and_then(|e| e["revision"].as_u64())
                        .unwrap_or(0),
                    json!({"task":id,"delivered":t.scope,"commit":t.candidate}),
                ));
            }
        }
        rows.sort_by_key(|row| std::cmp::Reverse(row.0));
        rows.into_iter().take(limit).map(|(_, item)| item).collect()
    }

    pub(crate) fn guidance(&self, id: &str, nodes: &Ids) -> Value {
        let mut cue = json!({"query":["route",id]});
        let tools = self.tool_views(nodes, false);
        if !tools.is_empty() {
            cue["tools"] = json!(tools);
        }
        let lessons = self.lessons(nodes, Some(id), 3);
        if !lessons.is_empty() {
            cue["knowledge"] = json!(lessons.iter().map(|v|json!({"task":v["task"],"revision":v["revision"],"kind":v["finding"]["kind"]})).collect::<Vec<_>>());
        }
        cue
    }
}

fn excerpt(store: &Store, attempt: &str, allowed: &Ids, path: &str, line: usize) -> Result<()> {
    if line == 0
        || !source::safe_scope(path)
        || !allowed.contains(path)
        || Path::new(path)
            .iter()
            .any(|p| matches!(p.to_str(), Some(".git" | ".omp" | ".onp")))
    {
        return Err("source outside this assignment's graph or invalid line".into());
    }
    let file = store.root.join(WORKTREES).join(attempt).join(path);
    if file.canonicalize()? != file || !file.is_file() {
        return Err("expected a regular graph file".into());
    }
    let mut reader = BufReader::new(File::open(file)?);
    for _ in 1..line {
        if reader.skip_until(b'\n')? == 0 {
            return Err("line past end of file".into());
        }
    }
    let mut text = String::new();
    let mut next = line;
    use std::io::Read;
    let mut more = false;
    while next - line < 80 {
        let size = text.len();
        if reader
            .by_ref()
            .take((8193 - size) as u64)
            .read_line(&mut text)?
            == 0
        {
            break;
        }
        if text.len() > 8192 {
            if size == 0 {
                return Err(
                    "line exceeds 8192 bytes; request a narrower source representation".into(),
                );
            }
            text.truncate(size);
            more = true;
            break;
        }
        next += 1;
    }
    compact(
        &json!({"path":path,"line":line,"text":text,"next":(more || !reader.fill_buf()?.is_empty()).then_some(next)}),
    )
}

pub fn show(store: &Store, id: &str, attempt: Option<&str>, query: Query) -> Result<()> {
    let p = &store.state;
    let task = p.task(id)?;
    let nodes = p.context_nodes(&task.nodes);
    let index = p.baseline();
    let mut files = p.linked_files(&nodes);
    for path in index.files.keys() {
        if task.scope.iter().any(|s| Path::new(path).starts_with(s)) {
            files.insert(path.clone());
        }
    }
    // Direct imports are navigational evidence, never a grant of write scope.
    let imports: Ids = files
        .iter()
        .filter_map(|f| index.files.get(f))
        .flat_map(|f| f.imports.iter().cloned())
        .collect();
    files.extend(imports);
    if let Some(path) = query.path {
        let a = attempt.ok_or("source excerpts require an active assignment")?;
        if task.scope.iter().any(|s| Path::new(&path).starts_with(s)) {
            files.insert(path.clone());
        }
        return excerpt(store, a, &files, &path, query.line.unwrap_or(1));
    }
    let independent =
        attempt.is_some() && task.active().is_some_and(|a| a.context_limits.independent);
    let action = p.task_action(id, &p.blockers(id), crate::now_ms()?);
    let next = action["next"].as_str().unwrap();
    let rev = p.revision.to_string();
    let command = match next {
        "dispatch" => json!(["dispatch", id, "--if-revision", rev]),
        "lead_review" => json!(["lead-review", id, "--if-revision", rev]),
        "monitor" if attempt.is_some() => json!(["updates", "--since", rev]),
        "recover" => json!(["recover"]),
        _ => json!(["changes", "--since", rev, "--task", id]),
    };
    if let Some(name) = &query.symbol {
        files.retain(|path| {
            index
                .files
                .get(path)
                .is_some_and(|info| info.symbols.contains_key(name))
        });
    }
    let offset = query.offset.unwrap_or(0);
    let sources=files.iter().skip(offset).take(12).map(|file|{
        let entry=match index.files.get(file) {
            None=>json!({"indexed":false}),
            Some(info)=>json!({"symbols":info.symbols.iter().filter(|(name,_)|query.symbol.as_ref().is_none_or(|s|s==*name)).take(12).collect::<BTreeMap<_,_>>(),"total":info.symbols.len(),
                "read":["route","--path",file,"--line","1"]}),
        };
        (file,entry)
    }).collect::<BTreeMap<_,_>>();
    let next_source =
        (offset.saturating_add(sources.len()) < files.len()).then(|| offset + sources.len());
    if offset > 0 || query.symbol.is_some() {
        return compact(
            &json!({"revision":p.revision,"sources":sources,"next_offset":next_source}),
        );
    }
    let links = nodes
        .iter()
        .map(|n| (n, &p.nodes[n].uses))
        .collect::<BTreeMap<_, _>>();
    let constraints = p
        .matching_contracts(&nodes)
        .map(|(k, v)| (k, json!({"version":v,"text":p.contracts[k][v-1].text})))
        .collect::<BTreeMap<_, _>>();
    let mut route = json!({"revision":p.revision,"integration":p.integration,"task":id,"goal":task.goal,"acceptance":task.acceptance,
        "action":action,"command":command,"uses":links,"scope":task.scope,"exclusions":task.exclusions,"needs":task.needs,
        "contracts":constraints,"sources":sources,"next_offset":next_source,"verification":"independent verifier only"});
    if independent {
        route["decisions"] = Value::Array(
            p.decisions_for(&nodes)
                .into_iter()
                .filter(|d| d["decision"]["approved_by"].is_string())
                .map(|d| json!({"id":d["id"],"version":d["version"],"text":d["decision"]["text"]}))
                .collect(),
        );
    } else {
        route["decisions"] = json!(p.decisions_for(&nodes));
    }
    if !independent {
        route["knowledge"] = json!(p.lessons(&nodes, Some(id), 8));
        route["tools"] = json!(p.tool_views(&nodes, true));
    }
    compact(&route)
}
