use super::{
    Assessment, Collector, Event, EventKind, Feedback, Metrics, Mode, Outcome, Prompts, Run,
    Tokens,
    evidence::{Milestones, Operation},
};
use crate::{
    Result, now_ms,
    project::{self, Store},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    env,
    fs::{self, File},
    io::{BufRead, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
    process::Command,
};

// Only the local index knows which run directory belongs to an operation. A project
// snapshot copied in from elsewhere cannot point the exporter at arbitrary runs.
#[derive(Serialize, Deserialize)]
struct Link {
    operation: Option<String>,
    assignment_bytes: Option<usize>,
    after_init: bool,
}

fn origin(store: &Store) -> Result<u64> {
    store
        .state
        .log
        .first()
        .and_then(|row| row["at"].as_u64())
        .ok_or_else(|| "project has no initial timestamp".into())
}

fn index(store: &Store, runs: &Path) -> Result<PathBuf> {
    let mut key = blake3::Hasher::new();
    key.update(store.root.as_os_str().as_encoded_bytes());
    key.update(&origin(store)?.to_le_bytes());
    Ok(runs
        .with_file_name("projects")
        .join(key.finalize().to_hex().as_str()))
}

fn private_dir(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(path)?;
    Ok(())
}

fn link(store: &Store, dir: &Path, entry: Link) -> Result<()> {
    let runs = crate::runs()?;
    if dir.parent() != Some(runs.as_path()) {
        return Err("unexpected run location".into());
    }
    let root = index(store, &runs)?;
    private_dir(&root)?;
    let name = dir.file_name().ok_or("missing run identifier")?;
    File::create_new(root.join(name))?.write_all(&serde_json::to_vec(&entry)?)?;
    Ok(())
}

pub fn session(dir: &Path, cwd: &Path) -> Result<()> {
    let cwd = cwd.canonicalize()?;
    if let Some(root) = project::find_root(&cwd)? {
        return link(
            &Store::open_at(root)?,
            dir,
            Link {
                operation: None,
                assignment_bytes: None,
                after_init: false,
            },
        );
    }
    // A conversation can create a project later. Never attach its earlier exchanges.
    fs::write(
        dir.join("origin"),
        blake3::hash(cwd.as_os_str().as_encoded_bytes()).as_bytes(),
    )?;
    Ok(())
}

pub fn created(store: &Store) -> Result<()> {
    let Some(events) = env::var_os("ONP_EVENTS") else {
        return Ok(());
    };
    let dir = Path::new(&events).parent().ok_or("missing run directory")?;
    let path = dir.join("origin");
    if path.try_exists()?
        && fs::read(path)?.as_slice()
            == blake3::hash(store.root.as_os_str().as_encoded_bytes()).as_bytes()
    {
        link(
            store,
            dir,
            Link {
                operation: None,
                assignment_bytes: None,
                after_init: true,
            },
        )?;
    }
    Ok(())
}

pub fn managed(store: &Store, events: &Path, operation: &str, command: &Command) {
    // Both managed launchers supply their complete assignment as the last -p argument.
    let entry = Link {
        operation: Some(operation.into()),
        assignment_bytes: command.get_args().last().map(|arg| arg.len()),
        after_init: false,
    };
    if let Err(error) = link(store, events.parent().unwrap(), entry) {
        eprintln!("onp: managed telemetry not linked: {error}");
    }
}

#[derive(Default, Serialize)]
struct Usage {
    turns: usize,
    unknown_usage_turns: usize,
    known_tokens: Tokens,
    known_total: u64,
}

impl Usage {
    fn add(&mut self, tokens: Option<Tokens>) {
        self.turns += 1;
        if let Some(tokens) = tokens {
            self.known_tokens.accumulate(tokens);
            self.known_total += tokens.total();
        } else {
            self.unknown_usage_turns += 1;
        }
    }
}

#[derive(Default, Serialize)]
struct Totals {
    #[serde(flatten)]
    usage: Usage,
    request_hooks: usize,
    tool_calls: usize,
    tool_errors: usize,
    subagent_tokens: u64,
    main_active_ms: u64,
    main_active_union_ms: u64,
    by_role: BTreeMap<&'static str, Usage>,
    by_kind: BTreeMap<&'static str, Usage>,
    by_phase: BTreeMap<&'static str, Usage>,
    by_lead_phase: BTreeMap<&'static str, Usage>,
    by_model: BTreeMap<usize, Usage>,
    routes: BTreeMap<&'static str, usize>,
    injection: Prompts,
    assignment_bytes: usize,
}

#[derive(Default, Serialize)]
struct Coverage {
    expected_managed_operations: usize,
    missing_operations: BTreeSet<u64>,
    invalid_links: usize,
    unavailable_runs: usize,
    incomplete_runs: usize,
    linked_runs: usize,
    unknown_usage_turns: usize,
}

#[derive(Serialize)]
struct Sample {
    id: usize,
    role: &'static str,
    kind: &'static str,
    operation: Option<u64>,
    lead_phase: Option<&'static str>,
    failure_class: Option<&'static str>,
    offset_ms: u64,
    mode: Mode,
    onp_version: Option<String>,
    after_init: bool,
    assignment_bytes: Option<usize>,
    injection: Prompts,
    outcome: Option<Outcome>,
    assessments: Vec<Feedback>,
    gaps: Vec<&'static str>,
    #[serde(flatten)]
    metrics: Metrics,
}

// Bound a live journal read to the length observed on open. Keep valid rows on
// either side of a damaged record, without putting parser messages in feedback.
fn read_rows<T: DeserializeOwned>(path: &Path, mut record: impl FnMut(T)) -> Result<bool> {
    let file = File::open(path)?;
    let len = file.metadata()?.len();
    let mut reader = BufReader::new(file.take(len));
    let mut line = Vec::new();
    let mut complete = true;
    while reader.read_until(b'\n', &mut line)? > 0 {
        match serde_json::from_slice(&line) {
            Ok(row) => record(row),
            Err(_) => complete = false,
        }
        line.clear();
    }
    Ok(complete)
}

#[derive(Default)]
struct Sessions {
    samples: Vec<Sample>,
    models: HashMap<(String, String), usize>,
    intervals: Vec<(u64, u64)>,
    coverage: Coverage,
    totals: Totals,
}

impl Sessions {
    fn collect(
        &mut self,
        dir: &Path,
        entry: Link,
        managed: Option<Operation>,
        start: u64,
        milestones: &Milestones,
    ) -> Result<()> {
        let run: Run = serde_json::from_slice(&fs::read(dir.join("run.json"))?)?;
        let mut gaps = Vec::new();
        let role = match fs::read_to_string(dir.join("role")).as_deref() {
            Ok("director") => "director",
            Ok("architect") => "architect",
            Ok("lead") => "lead",
            Ok("worker") => "worker",
            Ok("reviewer") => "reviewer",
            _ => {
                gaps.push("unknown_role");
                "unknown"
            }
        };
        let operation = managed.map(|op| op.revision);
        let lead_phase = managed.and_then(|op| op.lead_phase);
        let kind = match managed {
            Some(op) => op.kind,
            None if role == "director" => "interactive_director",
            None => "interactive_other",
        };
        let mut outcome: Option<Outcome> = fs::read(dir.join("outcome.json"))
            .ok()
            .and_then(|data| serde_json::from_slice(&data).ok());
        if let Some(outcome) = &mut outcome {
            outcome.elapsed_ms = outcome
                .elapsed_ms
                .saturating_sub(start.saturating_sub(run.started));
        } else {
            gaps.push("open_or_interrupted");
        }
        let mut assessments = Vec::new();
        let feedback = dir.join("feedback.jsonl");
        if feedback.try_exists().unwrap_or(true)
            && !matches!(
                read_rows(&feedback, |a: Assessment| {
                    if !entry.after_init || a.at.is_some_and(|at| at >= start) {
                        assessments.push(a.verdict);
                    }
                }),
                Ok(true)
            )
        {
            gaps.push("feedback_unreadable");
        }
        let from = run.started.max(start);
        let mut collector = Collector {
            models: std::mem::take(&mut self.models),
            ..Default::default()
        };
        let mut seen = false;
        let result = read_rows(&dir.join("events.jsonl"), |event: Event| {
            if event.at < from {
                return;
            }
            seen |= !matches!(event.kind, EventKind::Hub { .. });
            if matches!(event.kind, EventKind::End)
                && event.role == super::Role::Main
                && let Some(actor) = collector.actors.get(&event.actor)
                && let Some(&begin) = collector.main_starts.get(&actor.id)
                && begin < event.at
            {
                self.intervals.push((begin, event.at));
            }
            collector.record(from, event);
        });
        if !matches!(result, Ok(true)) {
            gaps.push("events_unreadable");
        }
        if !seen {
            gaps.push("no_events");
        }
        if entry.after_init {
            gaps.push("starts_at_init");
        }
        self.models = std::mem::take(&mut collector.models);
        let injection = std::mem::take(&mut collector.prompts);
        let mut metrics = collector.finish();
        if metrics.unfinished_loops > 0 {
            gaps.push("unfinished_loops");
        }
        if metrics.unknown_usage_turns > 0 {
            gaps.push("unknown_usage");
        }
        if metrics.request_hooks > metrics.turns.len() {
            gaps.push("hooks_without_turns");
        }
        if !gaps.is_empty() {
            self.coverage.incomplete_runs += 1;
        }
        if seen && let Some(id) = operation {
            self.coverage.missing_operations.remove(&id);
        }
        let totals = &mut self.totals;
        totals.request_hooks += metrics.request_hooks;
        totals.tool_calls += metrics.tool_calls;
        totals.tool_errors += metrics.tool_errors;
        totals.main_active_ms += metrics.main_active_ms;
        totals.subagent_tokens += metrics.subagent_tokens;
        totals.injection.guidance_bytes += injection.guidance_bytes;
        totals.injection.brief_bytes += injection.brief_bytes;
        totals.assignment_bytes += entry.assignment_bytes.unwrap_or_default();
        for decision in &metrics.decisions {
            let route = match decision.route {
                super::Route::Direct => "direct",
                super::Route::Full => "full",
                super::Route::Prune => "prune",
                super::Route::Unreported => "unreported",
            };
            *totals.routes.entry(route).or_default() += 1;
        }
        for turn in &mut metrics.turns {
            totals.usage.add(turn.tokens);
            if let Some(phase) = lead_phase {
                totals
                    .by_lead_phase
                    .entry(phase)
                    .or_default()
                    .add(turn.tokens);
            }
            turn.phase = turn
                .request
                .request_offset_ms
                .map(|at| milestones.phase(from - start + at));
            totals
                .by_phase
                .entry(turn.phase.unwrap_or("unknown"))
                .or_default()
                .add(turn.tokens);
            totals
                .by_kind
                .entry(if turn.role == super::Role::Sub {
                    "subagent"
                } else {
                    kind
                })
                .or_default()
                .add(turn.tokens);
            let group = if turn.role == super::Role::Sub {
                "subagent"
            } else {
                role
            };
            totals.by_role.entry(group).or_default().add(turn.tokens);
            totals
                .by_model
                .entry(turn.model)
                .or_default()
                .add(turn.tokens);
        }
        let mut parts = run.version.split('.');
        let onp_version = ((0..3).all(|_| parts.next().is_some_and(|p| p.parse::<u32>().is_ok()))
            && parts.next().is_none())
        .then_some(run.version);
        self.samples.push(Sample {
            id: self.samples.len() + 1,
            role,
            kind,
            operation,
            lead_phase,
            failure_class: managed.and_then(|op| op.failure_class),
            offset_ms: from - start,
            onp_version,
            mode: run.mode,
            after_init: entry.after_init,
            assignment_bytes: entry.assignment_bytes,
            injection,
            outcome,
            assessments,
            gaps,
            metrics,
        });
        Ok(())
    }

    fn load(
        root: &Path,
        runs: &Path,
        start: u64,
        operations: &HashMap<&str, Operation>,
        milestones: &Milestones,
    ) -> Result<Self> {
        let mut data = Self::default();
        data.coverage.expected_managed_operations = operations.len();
        data.coverage
            .missing_operations
            .extend(operations.values().map(|op| op.revision));
        let mut paths = Vec::new();
        if root.try_exists()? {
            for entry in fs::read_dir(root)? {
                let entry = entry?;
                if entry.file_type()?.is_file() {
                    paths.push(entry.path());
                }
            }
        }
        paths.sort_unstable();
        for path in paths {
            let Some(id) = path
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| crate::valid_id(s))
            else {
                data.coverage.invalid_links += 1;
                continue;
            };
            let Some(link) = fs::read(path.as_path())
                .ok()
                .and_then(|b| serde_json::from_slice::<Link>(&b).ok())
            else {
                data.coverage.invalid_links += 1;
                continue;
            };
            let operation = link
                .operation
                .as_deref()
                .and_then(|op| operations.get(op))
                .copied();
            if link.operation.is_some() && operation.is_none() {
                data.coverage.invalid_links += 1;
                continue;
            }
            if data
                .collect(&runs.join(id), link, operation, start, milestones)
                .is_err()
            {
                data.coverage.unavailable_runs += 1;
            }
        }
        data.intervals.sort_unstable();
        let mut until = 0;
        for (begin, end) in data.intervals.drain(..) {
            data.totals.main_active_union_ms += end.saturating_sub(begin.max(until));
            until = until.max(end);
        }
        data.coverage.linked_runs = data.samples.len();
        data.coverage.unknown_usage_turns = data.totals.usage.unknown_usage_turns;
        Ok(data)
    }
}

#[derive(Serialize)]
struct Bundle<'a> {
    schema: &'static str,
    onp_version: &'static str,
    revision: u64,
    captured_after_ms: u64,
    coverage: Coverage,
    usage: Totals,
    project: super::evidence::Evidence<'a>,
    runs: Vec<Sample>,
}

pub fn save_project(store: Store, runs: &Path) -> Result<PathBuf> {
    let start = origin(&store)?;
    let links = index(&store, runs)?;
    let captured = now_ms()?;
    let state = store.into_state();
    let (project, operations) = super::evidence::summarize(&state, start);
    let data = Sessions::load(&links, runs, start, &operations, &project.milestones)?;
    let bundle = Bundle {
        schema: "onp.feedback.v1",
        onp_version: env!("CARGO_PKG_VERSION"),
        revision: state.revision,
        captured_after_ms: captured.saturating_sub(start),
        coverage: data.coverage,
        usage: data.totals,
        project,
        runs: data.samples,
    };
    let out = runs.with_file_name("reports");
    private_dir(&out)?;
    let mut options = File::options();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut serial = captured;
    let (path, file) = loop {
        let path = out.join(format!("onp-report-{serial}-{}.json", std::process::id()));
        match options.open(&path) {
            Ok(file) => break (path, file),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => serial += 1,
            Err(e) => return Err(e.into()),
        }
    };
    let mut writer = BufWriter::new(file);
    let mut write = || -> Result<()> {
        serde_json::to_writer(&mut writer, &bundle)?;
        writer.write_all(b"\n")?;
        writer.flush()?;
        Ok(())
    };
    if let Err(error) = write() {
        drop(writer);
        let _ = fs::remove_file(&path);
        return Err(error);
    }
    Ok(path)
}
