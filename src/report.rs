use crate::Result;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::{BTreeMap, HashMap};
use std::fmt::{self, Display};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::Path;

mod bundle;
mod evidence;
pub use bundle::{created, managed, save_project, session};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Auto,
    Observe,
}

impl Display for Mode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Auto => "auto",
            Self::Observe => "observe",
        })
    }
}

#[derive(Deserialize, Serialize)]
pub struct Run {
    pub mode: Mode,
    pub started: u64,
    pub version: String,
}

#[derive(Deserialize, Serialize)]
pub struct Outcome {
    pub exit: i32,
    pub elapsed_ms: u64,
}

#[derive(Clone, Copy, Deserialize, Serialize, clap::ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum Feedback {
    Pass,
    Rework,
    Fail,
}

impl Display for Feedback {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Pass => "pass",
            Self::Rework => "rework",
            Self::Fail => "fail",
        })
    }
}

#[derive(Deserialize)]
struct Assessment {
    at: Option<u64>,
    verdict: Feedback,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Section {
    Guidance,
    Brief,
}

#[derive(Default, Serialize)]
struct Prompts {
    guidance_bytes: u64,
    brief_bytes: u64,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Role {
    Main,
    Sub,
}

#[derive(Deserialize, Serialize, Debug)]
#[serde(rename_all = "lowercase")]
enum Route {
    Direct,
    Prune,
    Full,
    Unreported,
}

#[derive(Deserialize)]
struct Event {
    at: u64,
    actor: String,
    role: Role,
    depth: u32,
    #[serde(flatten)]
    kind: EventKind,
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
enum EventKind {
    Session,
    Shutdown,
    Start,
    End,
    Route {
        route: Route,
    },
    Prompt {
        section: Section,
        bytes: u64,
    },
    Hub {
        registered: bool,
    },
    Request {
        requested_effort: Option<Effort>,
        configured_effort: Option<Effort>,
        observed_effort: Option<Effort>,
    },
    Response {
        status: u16,
    },
    Assistant,
    Tool,
    Result {
        #[serde(default)]
        tool: Category,
        failed: bool,
        #[serde(default)]
        nested: bool,
        text_bytes: Option<u64>,
        non_text_blocks: Option<u64>,
        elapsed_ms: Option<u64>,
    },
    Turn {
        provider: String,
        model: String,
        stop: Stop,
        #[serde(flatten)]
        tokens: Option<Tokens>,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Effort {
    Off,
    Auto,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
    Persistent,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
enum Category {
    Read,
    #[serde(alias = "grep")]
    Search,
    Glob,
    Bash,
    Onp,
    Eval,
    Task,
    Edit,
    Write,
    #[default]
    #[serde(other)]
    Other,
}

#[derive(Default, Serialize)]
struct ToolOutput {
    count: usize,
    errors: usize,
    text_bytes: Option<u64>,
    non_text_blocks: Option<u64>,
    elapsed_ms: Option<u64>,
}

type Outputs = BTreeMap<Category, ToolOutput>;

impl ToolOutput {
    fn add(&mut self, failed: bool, bytes: Option<u64>, blocks: Option<u64>, ms: Option<u64>) {
        // A partial sum would present unmeasured output in older journals as zero.
        let sum = |previous: Option<u64>, value: Option<u64>| {
            if self.count == 0 {
                value
            } else {
                previous?.checked_add(value?)
            }
        };
        self.text_bytes = sum(self.text_bytes, bytes);
        self.non_text_blocks = sum(self.non_text_blocks, blocks);
        self.elapsed_ms = sum(self.elapsed_ms, ms);
        self.count += 1;
        self.errors += usize::from(failed);
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Stop {
    #[serde(rename = "stop")]
    Completed,
    Length,
    ToolUse,
    Aborted,
    Error,
    #[serde(other)]
    Other,
}

#[derive(Default, Deserialize, Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
struct Tokens {
    input: u64,
    cache_read: u64,
    cache_write: u64,
    output: u64,
    reasoning_tokens: Option<u64>,
}

impl Tokens {
    fn input_size(self) -> u64 {
        self.input + self.cache_read + self.cache_write
    }

    fn total(self) -> u64 {
        self.input_size() + self.output
    }

    fn accumulate(&mut self, other: Self) {
        self.input += other.input;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.output += other.output;
        if let Some(n) = other.reasoning_tokens {
            *self.reasoning_tokens.get_or_insert(0) += n;
        }
    }
}

#[derive(Serialize)]
struct Decision {
    offset_ms: u64,
    route: Route,
}

#[derive(Default, Serialize)]
struct Request {
    request_offset_ms: Option<u64>,
    headers_ms: Option<u64>,
    assistant_ms: Option<u64>,
    requested_effort: Option<Effort>,
    configured_effort: Option<Effort>,
    observed_effort: Option<Effort>,
    preceding_tools: Option<Outputs>,
}

#[derive(Default, Serialize)]
struct Context {
    turns: usize,
    unknown_inputs: usize,
    first_input_tokens: Option<u64>,
    last_input_tokens: Option<u64>,
    peak_input_tokens: Option<u64>,
}

impl Context {
    fn add(&mut self, input: Option<u64>) {
        if self.turns == 0 {
            self.first_input_tokens = input;
        }
        self.turns += 1;
        self.unknown_inputs += usize::from(input.is_none());
        self.last_input_tokens = input;
        self.peak_input_tokens = self.peak_input_tokens.max(input);
    }
}

#[derive(Serialize)]
struct Turn {
    offset_ms: u64,
    actor: usize,
    role: Role,
    depth: u32,
    model: usize,
    stop: Stop,
    tokens: Option<Tokens>,
    input_tokens: Option<u64>,
    input_delta: Option<i128>,
    phase: Option<&'static str>,
    #[serde(flatten)]
    request: Request,
}

// Only this projection crosses the export boundary. Local model names, tool names,
// notes, absolute timestamps and session identifiers never enter the projection.
#[derive(Serialize)]
pub struct Report {
    schema: u8,
    version: String,
    mode: Mode,
    outcome: Option<Outcome>,
    assessments: Vec<Feedback>,
    #[serde(flatten)]
    metrics: Metrics,
}

#[derive(Default, Serialize)]
struct Metrics {
    decisions: Vec<Decision>,
    main_active_ms: u64,
    unfinished_loops: usize,
    request_hooks: usize,
    hub_registered: Option<bool>,
    main_context: Context,
    response_statuses: Vec<u16>,
    tool_calls: usize,
    tool_errors: usize,
    tool_outputs: Outputs,
    turns: Vec<Turn>,
    unknown_usage_turns: usize,
    known_tokens: Tokens,
    known_total: u64,
    subagent_tokens: u64,
}

#[derive(Default)]
struct Actor {
    id: usize,
    last_input: Option<u64>,
    request: Request,
    tools: Outputs,
}

#[derive(Default)]
struct Collector {
    actors: HashMap<String, Actor>,
    models: HashMap<(String, String), usize>,
    main_starts: HashMap<usize, u64>,
    prompts: Prompts,
    metrics: Metrics,
}

impl Collector {
    fn record(&mut self, started: u64, event: Event) {
        let metrics = &mut self.metrics;
        if let EventKind::Hub { registered } = event.kind {
            metrics.hub_registered = Some(registered);
            return;
        }
        let id = self.actors.len() + 1;
        let actor = self.actors.entry(event.actor).or_insert_with(|| Actor {
            id,
            ..Default::default()
        });
        let offset_ms = event.at.saturating_sub(started);
        match event.kind {
            EventKind::Start if event.role == Role::Main => {
                self.main_starts.entry(actor.id).or_insert(event.at);
            }
            EventKind::End => {
                actor.request = Request::default();
                if let Some(begin) = self.main_starts.remove(&actor.id) {
                    metrics.main_active_ms += event.at.saturating_sub(begin);
                }
            }
            EventKind::Route { route } => metrics.decisions.push(Decision { offset_ms, route }),
            EventKind::Prompt { section, bytes } => match section {
                Section::Guidance => self.prompts.guidance_bytes += bytes,
                Section::Brief => self.prompts.brief_bytes += bytes,
            },
            EventKind::Request {
                requested_effort,
                configured_effort,
                observed_effort,
            } => {
                metrics.request_hooks += 1;
                // OMP emits tool_result *before* turn_end. Freeze the previous outputs at
                // the next request, not when the assistant's usage eventually arrives.
                actor.request = Request {
                    request_offset_ms: Some(offset_ms),
                    requested_effort,
                    configured_effort,
                    observed_effort,
                    preceding_tools: Some(std::mem::take(&mut actor.tools)),
                    ..Default::default()
                };
            }
            EventKind::Response { status } => {
                metrics.response_statuses.push(status);
                actor.request.headers_ms = actor
                    .request
                    .request_offset_ms
                    .and_then(|at| offset_ms.checked_sub(at));
            }
            EventKind::Assistant => {
                actor.request.assistant_ms = actor
                    .request
                    .request_offset_ms
                    .and_then(|at| offset_ms.checked_sub(at));
            }
            EventKind::Tool => metrics.tool_calls += 1,
            EventKind::Result {
                tool,
                failed,
                nested,
                text_bytes,
                non_text_blocks,
                elapsed_ms,
            } => {
                metrics.tool_errors += usize::from(failed);
                // Nested calls feed their parent, not the next model input directly.
                if !nested {
                    metrics.tool_outputs.entry(tool).or_default().add(
                        failed,
                        text_bytes,
                        non_text_blocks,
                        elapsed_ms,
                    );
                    actor.tools.entry(tool).or_default().add(
                        failed,
                        text_bytes,
                        non_text_blocks,
                        elapsed_ms,
                    );
                }
            }
            EventKind::Turn {
                provider,
                model,
                stop,
                tokens,
            } => {
                let next_model = self.models.len() + 1;
                let model = *self.models.entry((provider, model)).or_insert(next_model);
                let tokens = tokens.filter(|t| t.total() > 0);
                if let Some(usage) = tokens {
                    if event.role == Role::Sub {
                        metrics.subagent_tokens += usage.total();
                    }
                    metrics.known_tokens.accumulate(usage);
                } else {
                    metrics.unknown_usage_turns += 1;
                }
                let input_tokens = tokens.map(Tokens::input_size).filter(|&n| n > 0);
                let input_delta = input_tokens
                    .zip(actor.last_input)
                    .map(|(now, prev)| i128::from(now) - i128::from(prev));
                actor.last_input = input_tokens;
                if event.role == Role::Main && event.depth == 0 {
                    metrics.main_context.add(input_tokens);
                }
                metrics.turns.push(Turn {
                    offset_ms,
                    actor: actor.id,
                    role: event.role,
                    depth: event.depth,
                    model,
                    stop,
                    tokens,
                    input_tokens,
                    input_delta,
                    phase: None,
                    request: std::mem::take(&mut actor.request),
                });
            }
            EventKind::Session | EventKind::Shutdown | EventKind::Start | EventKind::Hub { .. } => {
            }
        }
    }

    fn finish(mut self) -> Metrics {
        self.metrics.known_total = self.metrics.known_tokens.total();
        self.metrics.unfinished_loops = self.main_starts.len();
        self.metrics
    }
}

fn records<T: DeserializeOwned>(path: &Path, mut accept: impl FnMut(T)) -> Result<()> {
    for (i, line) in BufReader::new(File::open(path)?).lines().enumerate() {
        let line = line?;
        accept(
            serde_json::from_str(&line)
                .map_err(|e| format!("{} line {}: {e}", path.display(), i + 1))?,
        );
    }
    Ok(())
}

fn metadata(dir: &Path) -> Result<(Run, Option<Outcome>, Vec<Feedback>)> {
    let run = serde_json::from_slice(&fs::read(dir.join("run.json"))?)?;
    let outcome = dir.join("outcome.json");
    let outcome = if outcome.try_exists()? {
        Some(serde_json::from_slice(&fs::read(outcome)?)?)
    } else {
        None
    };
    let feedback = dir.join("feedback.jsonl");
    let mut assessments = Vec::new();
    if feedback.try_exists()? {
        records(&feedback, |a: Assessment| assessments.push(a.verdict))?;
    }
    Ok((run, outcome, assessments))
}

pub fn load(dir: &Path) -> Result<Report> {
    let (run, outcome, assessments) = metadata(dir)?;
    let mut collector = Collector::default();
    records(&dir.join("events.jsonl"), |event| {
        collector.record(run.started, event)
    })?;
    Ok(Report {
        schema: 1,
        version: run.version,
        mode: run.mode,
        outcome,
        assessments,
        metrics: collector.finish(),
    })
}

fn status(outcome: Option<&Outcome>, assessments: &[Feedback]) -> String {
    let exit = outcome
        .map(|o| format!("exit {} / {} ms", o.exit, o.elapsed_ms))
        .unwrap_or_else(|| "running or interrupted".into());
    let verdict = assessments
        .last()
        .map(ToString::to_string)
        .unwrap_or_else(|| "unrated".into());
    format!("{exit}  {verdict}")
}

pub fn overview(dir: &Path) -> Result<String> {
    let (run, outcome, assessments) = metadata(dir)?;
    Ok(format!(
        "{}  {}",
        run.mode,
        status(outcome.as_ref(), &assessments)
    ))
}

impl Report {
    pub fn print(&self, id: &str) {
        let m = &self.metrics;
        println!(
            "{id}  {}  {}",
            self.mode,
            status(self.outcome.as_ref(), &self.assessments)
        );
        for decision in &m.decisions {
            println!("+{} ms  {:?}", decision.offset_ms, decision.route);
        }
        println!(
            "Main active {} ms ({} unfinished) | {} request hooks | {} turns | {} tools ({} errors)",
            m.main_active_ms,
            m.unfinished_loops,
            m.request_hooks,
            m.turns.len(),
            m.tool_calls,
            m.tool_errors
        );
        println!(
            "Known tokens {} (subagents {}) | {} turns without usage",
            m.known_total, m.subagent_tokens, m.unknown_usage_turns
        );
        if m.known_total > 0 {
            let t = m.known_tokens;
            for (name, value) in [
                ("input", t.input),
                ("cache read", t.cache_read),
                ("cache write", t.cache_write),
                ("output", t.output),
            ] {
                println!(
                    "{name:12} {value:>10}  {:5.1}%",
                    value as f64 * 100.0 / m.known_total as f64
                );
            }
        }
    }
}
