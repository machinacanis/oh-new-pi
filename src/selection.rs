use crate::{
    ModelRoutes, Result, commands, now_ms,
    project::{Ids, Progress, Project, Store},
    skills::Role,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    io::BufReader,
    path::{Path, PathBuf},
};

#[derive(clap::Subcommand)]
pub enum Command {
    /// Preview task executors' models and shareable Worker hints without reserving work.
    WorkerModels {
        #[arg(conflicts_with = "all")]
        tasks: Vec<String>,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        model: Option<String>,
    },
    /// Select a candidate in the assigned Worker tier for a pending task.
    ChooseModel {
        task: String,
        #[arg(required_unless_present = "reset", requires = "reason")]
        model: Option<String>,
        #[arg(long, requires = "model")]
        reason: Option<String>,
        #[arg(long, conflicts_with = "model")]
        reset: bool,
    },
    /// Show actual turns, context and review evidence by task and attempt.
    Observations { task: Option<String> },
    /// Append a project-local model note based on a checked attempt.
    ModelNote {
        task: String,
        attempt: String,
        text: String,
        #[arg(long)]
        condition: String,
        #[arg(long)]
        counterexample: Option<String>,
    },
}

#[derive(Deserialize, Serialize)]
pub struct Candidate {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    hint: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    model: String,
    reason: String,
}

#[derive(Deserialize, Serialize)]
pub struct Selection {
    pub model: String,
    source: String,
    reason: String,
}

#[derive(Deserialize, Serialize)]
pub struct Note {
    model: String,
    task: String,
    attempt: String,
    commit: String,
    condition: String,
    text: String,
    counterexample: Option<String>,
    at: u64,
}

#[derive(Default, Deserialize, Serialize)]
pub struct Execution {
    models: Ids,
    pub request_hooks: usize,
    pub turns: usize,
    pub restored_checkpoint: bool,
    pub previous_handoff: bool,
    pub user_submission: bool,
}

impl Execution {
    pub fn started(restored_checkpoint: bool, previous_handoff: &Value) -> Self {
        Self {
            restored_checkpoint,
            previous_handoff: !previous_handoff.is_null(),
            ..Self::default()
        }
    }
    // Read only the main actor's OMP events. A launch argument alone is not model evidence.
    pub fn observe(&mut self, events: &Path, expected: Option<(&str, &str)>) -> bool {
        #[derive(Deserialize)]
        struct Event {
            role: String,
            event: String,
            provider: Option<String>,
            model: Option<String>,
            requested_effort: Option<String>,
            configured_effort: Option<String>,
            observed_effort: Option<String>,
        }
        let mut verified = true;
        let mut matched_request = false;
        let mut read = || -> Result<()> {
            let file = BufReader::new(fs::File::open(events)?);
            for row in serde_json::Deserializer::from_reader(file).into_iter::<Event>() {
                let event = row?;
                if event.role != "main" {
                    continue;
                }
                match event.event.as_str() {
                    "request" => {
                        self.request_hooks += 1;
                        if let Some((_, effort)) = expected {
                            // Auto is a selector, not a fixed per-request reasoning depth.
                            matched_request = event.requested_effort.as_deref() == Some(effort)
                                && if effort == "auto" {
                                    event.configured_effort.as_deref() == Some("auto")
                                } else {
                                    event.observed_effort.as_deref() == Some(effort)
                                };
                            verified &= matched_request;
                        }
                    }
                    "turn" => {
                        self.turns += 1;
                        if let (Some(provider), Some(model)) = (event.provider, event.model) {
                            let mut id = format!("{provider}/{model}");
                            if let Some((raw, effort)) = expected {
                                verified &= matched_request;
                                matched_request = false;
                                if id == raw {
                                    id.push(':');
                                    id.push_str(effort);
                                } else if id.rsplit_once(':') != Some((raw, effort)) {
                                    verified = false;
                                }
                            }
                            self.models.insert(id);
                        } else if expected.is_some() {
                            verified = false;
                        }
                    }
                    _ => {}
                }
            }
            Ok(())
        };
        if let Err(error) = read() {
            self.models.clear();
            eprintln!("onp: incomplete execution telemetry: {error}");
        }
        if let Some((model, effort)) = expected
            && (!verified || self.models.is_empty())
        {
            self.models.clear();
            eprintln!(
                "onp: missing or mismatched model and thinking evidence for {model}:{effort}"
            );
            return false;
        }
        true
    }
}

#[test]
fn managed_effort_needs_matching_main_request_and_turn_evidence() {
    let dir = env::temp_dir().join(format!("onp-effort-{}", std::process::id()));
    fs::create_dir(&dir).unwrap();
    let path = dir.join("events.jsonl");
    let observe = |requested: &str, configured: &str, observed: &str, model: &str| {
        let events = [
            json!({"role":"main","event":"request","requested_effort":requested,"configured_effort":configured,"observed_effort":observed}),
            json!({"role":"sub","event":"request","observed_effort":"low"}),
            json!({"role":"main","event":"turn","provider":"lab","model":model}),
        ];
        fs::write(&path, events.map(|row| row.to_string()).join("\n")).unwrap();
        let mut execution = Execution::default();
        let verified = execution.observe(&path, Some(("lab/local:7b", requested)));
        (verified, execution.models)
    };
    let (verified, models) = observe("auto", "auto", "high", "local:7b");
    assert!(verified);
    assert_eq!(models.first().unwrap(), "lab/local:7b:auto");
    for (verified, models) in [
        observe("auto", "high", "high", "local:7b"),
        observe("high", "high", "low", "local:7b"),
        observe("low", "low", "low", "fallback"),
    ] {
        assert!(!verified && models.is_empty());
    }
    fs::remove_dir_all(dir).unwrap();
}

// The host role is recorded at launch. Changing a child process's environment cannot elevate it.
pub fn manager() -> Result<Role> {
    let path = PathBuf::from(env::var_os("ONP_EVENTS").ok_or("missing OMP session")?)
        .with_file_name("role");
    let host = fs::read_to_string(path)?;
    let role = env::var("ONP_ROLE").ok();
    match (host.as_str(), role.as_deref()) {
        ("director", None | Some("director")) => Ok(Role::Director),
        ("director" | "lead", Some("lead")) | ("lead", None) => Ok(Role::Lead),
        _ => Err("this action requires a Lead or Director".into()),
    }
}

fn check_text(text: &str) -> Result<()> {
    if text.trim().is_empty() || text.len() > 1024 {
        return Err("expected nonempty text of at most 1024 bytes".into());
    }
    Ok(())
}

impl ModelRoutes {
    fn candidate(&self, id: &str) -> bool {
        self.supports(id) && self.worker_candidates.iter().any(|c| c.id == id)
    }

    pub fn check_choice(&self, choice: &Choice) -> Result<()> {
        check_text(&choice.reason)?;
        if !self.candidate(&choice.model) {
            return Err(format!(
                "{} is unavailable or outside the assigned Worker tier. Check /onp model",
                choice.model
            )
            .into());
        }
        Ok(())
    }

    pub fn worker_policy<'a>(&'a self, explicit: Option<&'a str>) -> Result<Policy<'a>> {
        Ok(Policy {
            routes: self,
            explicit,
            role: manager()?,
        })
    }
}

pub struct Policy<'a> {
    routes: &'a ModelRoutes,
    explicit: Option<&'a str>,
    role: Role,
}

impl Policy<'_> {
    pub fn resolve<'a>(&'a self, p: &'a Project, task: &str) -> Result<Resolved<'a>> {
        let t = p.task(task)?;
        // A direct assignment has its own appointment, independent of Worker availability.
        if t.direct {
            if !matches!(self.role, Role::Director) {
                return Err(
                    "direct execution requires authorization by the Director session".into(),
                );
            }
            let lead = p
                .task_lead(t)
                .ok_or("direct execution requires an appointed Lead")?;
            if self.explicit.is_some_and(|id| id != lead.model) {
                return Err(
                    "--model must match the appointed Lead model for direct execution".into(),
                );
            }
            self.routes.check_lead_model(&lead.model)?;
            return Ok(Resolved {
                executor: &lead.name,
                model: &lead.model,
                source: "appointment",
                reason: &lead.reason,
            });
        }
        let managed = self.routes.routes.contains_key("worker");
        let default = self
            .routes
            .select(Role::Worker, self.explicit, None)?
            .ok_or("no Worker model")?;
        if default.trim().is_empty() || (managed && !self.routes.supports(default)) {
            return Err("no available model for worker. Check /onp model".into());
        }
        if managed
            && (self.explicit.is_none() || matches!(self.role, Role::Lead))
            && !self.routes.candidate(default)
        {
            return Err("model unavailable or outside the assigned Worker tier".into());
        }
        let (model, source, reason) = if self.explicit.is_some() {
            (default, "explicit", "--model")
        } else if let Some(choice) = p.model_choices.get(task) {
            self.routes.check_choice(choice)?;
            (choice.model.as_str(), "lead", choice.reason.as_str())
        } else if managed {
            (default, "default", "first available Worker tier candidate")
        } else {
            (default, "inherited", "current OMP session")
        };
        Ok(Resolved {
            executor: model,
            model,
            source,
            reason,
        })
    }
}

#[derive(Serialize)]
pub struct Resolved<'a> {
    #[serde(skip)]
    pub executor: &'a str,
    pub model: &'a str,
    source: &'static str,
    reason: &'a str,
}

impl From<Resolved<'_>> for Selection {
    fn from(resolved: Resolved<'_>) -> Self {
        Self {
            model: resolved.model.into(),
            source: resolved.source.into(),
            reason: resolved.reason.into(),
        }
    }
}

fn observations(p: &Project, task: Option<&str>) -> Result<Value> {
    if let Some(id) = task {
        p.task(id)?;
    }
    let mut samples = Vec::new();
    for (id, t) in &p.tasks {
        if task.is_some_and(|target| target != id) {
            continue;
        }
        let mut prior = None;
        for (i, a) in t.attempts.iter().enumerate() {
            let checks = t
                .evidence
                .iter()
                .filter(|e| e["attempt"] == a.id)
                .collect::<Vec<_>>();
            samples.push(json!({
                "task":id,"owner":t.owner,"nodes":t.nodes,"goal":t.goal,"acceptance":t.acceptance,
                "attempt":a.id,"previous_attempt":prior,"another_attempt":i + 1 < t.attempts.len(),
                "worker":a.worker,"direct":a.direct,"responsible":a.responsible,
                "selection":a.selection,"execution":a.execution,"settled_ms":a.settled_ms,
                "context":{"goal_version":a.goal_version,"contracts":a.contracts,
                    "advice":a.advice,"compactions":a.compactions,"findings":a.findings.len()},
                "checks":checks
            }));
            prior = Some(&a.id);
        }
    }
    let notes = p
        .model_notes
        .iter()
        .filter(|n| task.is_none_or(|id| id == n.task))
        .collect::<Vec<_>>();
    Ok(json!({"revision":p.revision,"samples":samples,"notes":notes}))
}

pub fn execute(mut store: Store, command: Command) -> Result<()> {
    if !matches!(command, Command::WorkerModels { .. }) {
        manager()?;
    }
    let p = &mut store.state;
    let (event, detail) = match command {
        Command::WorkerModels { tasks, all, model } => {
            let routes = ModelRoutes::load()?;
            let policy = routes.worker_policy(model.as_deref())?;
            let mut choices = BTreeMap::new();
            for id in &tasks {
                choices.insert(id, policy.resolve(p, id)?);
            }
            if all {
                for (id, task) in &p.tasks {
                    if task.progress == Progress::Pending {
                        choices.insert(id, policy.resolve(p, id)?);
                    }
                }
            }
            let notes = p
                .model_notes
                .iter()
                .filter(|n| routes.candidate(&n.model))
                .collect::<Vec<_>>();
            return commands::compact(&json!({"revision":p.revision,"choices":choices,
                "candidates":routes.worker_candidates,"notes":notes}));
        }
        Command::Observations { task } => {
            return commands::compact(&observations(p, task.as_deref())?);
        }
        Command::ChooseModel {
            task,
            model,
            reason,
            ..
        } => {
            let t = p.task(&task)?;
            if t.direct {
                return Err(
                    "a direct task uses the appointed Lead model. Transfer it to a Worker first"
                        .into(),
                );
            }
            if t.progress != Progress::Pending || t.claimed {
                return Err("model selection requires a pending, unclaimed task".into());
            }
            if let (Some(model), Some(reason)) = (model, reason) {
                let choice = Choice { model, reason };
                ModelRoutes::load()?.check_choice(&choice)?;
                p.model_choices.insert(task.clone(), choice);
            } else if p.model_choices.remove(&task).is_none() {
                return Err("task has no Worker choice to reset".into());
            }
            (
                "choose-model",
                json!({"task":task,"choice":p.model_choices.get(&task)}),
            )
        }
        Command::ModelNote {
            task,
            attempt,
            text,
            condition,
            counterexample,
        } => {
            check_text(&text)?;
            check_text(&condition)?;
            if let Some(value) = &counterexample {
                check_text(value)?;
            }
            let t = p.task(&task)?;
            let execution = t
                .attempts
                .iter()
                .find(|a| a.id == attempt && a.settled_ms.is_some())
                .and_then(|a| a.execution.as_ref())
                .filter(|e| e.models.len() == 1 && !e.user_submission)
                .ok_or("expected a settled attempt with one observed execution model")?;
            let commit = t
                .evidence
                .iter()
                .rev()
                .find(|e| {
                    e["attempt"] == attempt
                        && matches!(e["action"].as_str(), Some("review" | "accept" | "reject"))
                })
                .and_then(|e| e["commit"].as_str())
                .ok_or("attempt has no review or acceptance evidence")?;
            let note = Note {
                model: execution.models.first().unwrap().clone(),
                task,
                attempt,
                commit: commit.into(),
                condition,
                text,
                counterexample,
                at: now_ms()?,
            };
            let detail = json!({"task":note.task,"attempt":note.attempt,"model":note.model,"commit":note.commit});
            p.model_notes.push(note);
            ("model-note", detail)
        }
    };
    store.commit(event, detail.clone())?;
    commands::compact(&detail)
}
