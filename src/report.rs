use crate::Result;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::HashMap;
use std::fmt::{self, Display};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::Path;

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
    verdict: Feedback,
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
    Request,
    Response {
        status: u16,
    },
    Tool,
    Result {
        failed: bool,
    },
    Turn {
        provider: String,
        model: String,
        stop: Stop,
        #[serde(flatten)]
        tokens: Tokens,
    },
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
    fn total(self) -> u64 {
        self.input + self.cache_read + self.cache_write + self.output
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

#[derive(Serialize)]
struct Turn {
    offset_ms: u64,
    actor: usize,
    role: Role,
    depth: u32,
    model: usize,
    stop: Stop,
    tokens: Option<Tokens>,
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
    response_statuses: Vec<u16>,
    tool_calls: usize,
    tool_errors: usize,
    turns: Vec<Turn>,
    unknown_usage_turns: usize,
    known_tokens: Tokens,
    known_total: u64,
    subagent_tokens: u64,
}

#[derive(Default)]
struct Collector {
    actors: HashMap<String, usize>,
    models: HashMap<(String, String), usize>,
    main_starts: HashMap<usize, u64>,
    metrics: Metrics,
}

impl Collector {
    fn record(&mut self, started: u64, event: Event) {
        let next_actor = self.actors.len() + 1;
        let actor = *self.actors.entry(event.actor).or_insert(next_actor);
        let offset_ms = event.at.saturating_sub(started);
        let metrics = &mut self.metrics;
        match event.kind {
            EventKind::Start if event.role == Role::Main => {
                self.main_starts.entry(actor).or_insert(event.at);
            }
            EventKind::End if event.role == Role::Main => {
                if let Some(begin) = self.main_starts.remove(&actor) {
                    metrics.main_active_ms += event.at.saturating_sub(begin);
                }
            }
            EventKind::Route { route } => metrics.decisions.push(Decision { offset_ms, route }),
            EventKind::Request => metrics.request_hooks += 1,
            EventKind::Response { status } => metrics.response_statuses.push(status),
            EventKind::Tool => metrics.tool_calls += 1,
            EventKind::Result { failed } => metrics.tool_errors += usize::from(failed),
            EventKind::Turn {
                provider,
                model,
                stop,
                tokens,
            } => {
                let next_model = self.models.len() + 1;
                let model = *self.models.entry((provider, model)).or_insert(next_model);
                let total = tokens.total();
                if total == 0 {
                    metrics.unknown_usage_turns += 1;
                }
                if event.role == Role::Sub {
                    metrics.subagent_tokens += total;
                }
                metrics.known_tokens.accumulate(tokens);
                metrics.turns.push(Turn {
                    offset_ms,
                    actor,
                    role: event.role,
                    depth: event.depth,
                    model,
                    stop,
                    tokens: (total > 0).then_some(tokens),
                });
            }
            EventKind::Session | EventKind::Shutdown | EventKind::Start | EventKind::End => {}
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
