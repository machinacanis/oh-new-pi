use super::{consult, management::Call, text};
use crate::{
    ModelRoutes, Result, now_ms,
    organization::{Appointment, Guide},
    project::{Decision, Ids, Kind, Node, Progress, Project, Revision, Store, Task},
    selection::{self, Choice},
    skills::Role,
    source,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

#[derive(clap::Args)]
#[group(id = "DesignOptions")]
pub struct Design {
    /// Authorized file or directory, repeatable. Required when designing a graph.
    #[arg(long = "scope")]
    pub(super) scope: Vec<String>,
    #[arg(long, default_value_t = 4)]
    pub(super) max_domains: usize,
    #[arg(long, default_value_t = 16)]
    pub(super) max_tasks: usize,
    #[arg(long)]
    pub(super) architect_model: Option<String>,
    #[arg(long)]
    pub(super) lead_model: Option<String>,
    #[arg(long)]
    pub(super) director_model: Option<String>,
    /// Fill vacancies in the existing map without calling the Architect.
    #[arg(long, requires = "scope", conflicts_with = "architect_model")]
    pub(super) recruit: bool,
    /// Restrict recruitment or planning to these domains (repeatable).
    #[arg(long, requires = "recruit")]
    domain: Vec<String>,
    /// Recheck even current guides for named domains during onboarding.
    #[arg(long, requires = "domain")]
    pub(super) refresh_guide: bool,
    /// Concurrent read-only onboarding consultations (requires --recruit --max-tasks 0).
    #[arg(long, requires = "recruit")]
    onboard_parallel: Option<std::num::NonZeroUsize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Architecture {
    nodes: Vec<Component>,
    contracts: Vec<Contract>,
    decisions: Vec<Proposal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Component {
    id: String,
    domain: String,
    description: String,
    files: Vec<String>,
    uses: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Contract {
    id: String,
    text: String,
    nodes: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    id: String,
    text: String,
    nodes: Vec<String>,
    reason: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Recruitment {
    leads: Vec<Nominee>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Nominee {
    domain: String,
    name: String,
    remit: String,
    exclusions: String,
    #[serde(default)]
    model: String,
    reason: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    guide: Guide,
    tasks: Vec<Work>,
    decisions: Vec<Proposal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Work {
    id: String,
    goal: String,
    accept: String,
    nodes: Vec<String>,
    scope: Vec<String>,
    seconds: u64,
    needs: Vec<String>,
    exclusions: String,
    choice: Option<Choice>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Coordination {
    dependencies: Vec<Dependency>,
    decisions: Vec<Proposal>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Dependency {
    task: String,
    needs: Vec<String>,
}

fn unique(values: Vec<String>) -> Result<Ids> {
    let mut ids = Ids::new();
    for value in values {
        if !ids.insert(value) {
            return Err("duplicate entry in design list".into());
        }
    }
    Ok(ids)
}

fn fresh(id: &str, exists: bool) -> Result<()> {
    if !source::valid_id(id) || exists {
        return Err(format!("invalid or duplicate design ID {id}").into());
    }
    Ok(())
}

fn paths(paths: &[String], scope: Option<&[String]>) -> Result<()> {
    for path in paths {
        if path.trim().is_empty()
            || path.contains('\0')
            || !source::safe_scope(path)
            || scope.is_some_and(|roots| !roots.iter().any(|s| Path::new(path).starts_with(s)))
        {
            return Err(format!("unsafe path or outside authorized scope: {path}").into());
        }
    }
    Ok(())
}

// Consultations checkpoint their own events. Keep the proposed graph out of Store until all finish.
#[derive(Default, Serialize)]
struct Draft {
    selected: Ids,
    nodes: BTreeMap<String, Node>,
    contracts: BTreeMap<String, Revision>,
    decisions: BTreeMap<String, Decision>,
    tasks: BTreeMap<String, Task>,
    #[serde(skip)]
    appointments: BTreeMap<String, Appointment>,
    #[serde(skip)]
    reviewed: Ids,
    #[serde(skip)]
    choices: BTreeMap<String, Choice>,
}

impl Draft {
    fn check_nodes(&self, p: &Project, ids: &Ids, owner: Option<&str>) -> Result<()> {
        if ids.is_empty() {
            return Err("expected at least one node".into());
        }
        for id in ids {
            let node = self
                .nodes
                .get(id)
                .or_else(|| p.nodes.get(id))
                .ok_or_else(|| format!("unknown node {id}"))?;
            if owner.is_some_and(|domain| domain != node.domain) {
                return Err(format!("node {id} belongs to another domain").into());
            }
        }
        Ok(())
    }

    fn propose(
        &mut self,
        p: &Project,
        rows: Vec<Proposal>,
        role: Role,
        domain: Option<&str>,
    ) -> Result<()> {
        for row in rows {
            fresh(
                &row.id,
                p.decisions.contains_key(&row.id) || self.decisions.contains_key(&row.id),
            )?;
            text(&row.text)?;
            text(&row.reason)?;
            let nodes = unique(row.nodes)?;
            self.check_nodes(p, &nodes, domain)?;
            self.decisions.insert(
                row.id,
                Decision {
                    text: row.text,
                    nodes,
                    reason: row.reason,
                    author: domain.map_or_else(|| role.name(), |d| format!("lead:{d}")),
                    approved_by: None,
                    seen: false,
                    at: now_ms()?,
                },
            );
        }
        Ok(())
    }

    fn architecture(&mut self, p: &Project, plan: Architecture, opts: &Design) -> Result<Ids> {
        let mut domains = Ids::new();
        for row in plan.nodes {
            fresh(&row.id, !self.selected.insert(row.id.clone()))?;
            text(&row.domain)?;
            text(&row.description)?;
            domains.insert(row.domain.clone());
            let uses = unique(row.uses)?;
            if let Some(old) = p.nodes.get(&row.id) {
                if old.domain != row.domain
                    || old.description != row.description
                    || old.files != unique(row.files)?
                    || old.uses != uses
                {
                    return Err(format!("cannot redefine existing node {}", row.id).into());
                }
                continue;
            }
            paths(&row.files, Some(&opts.scope))?;
            self.nodes.insert(
                row.id,
                Node {
                    domain: row.domain,
                    description: row.description,
                    kind: Kind::Intended,
                    files: unique(row.files)?,
                    uses,
                    marked: false,
                },
            );
        }
        if domains.is_empty() || domains.len() > opts.max_domains {
            return Err("select at least one domain within --max-domains".into());
        }
        for node in self.nodes.values().filter(|n| !n.uses.is_empty()) {
            self.check_nodes(p, &node.uses, None)?;
        }
        for row in plan.contracts {
            fresh(
                &row.id,
                p.contracts.contains_key(&row.id) || self.contracts.contains_key(&row.id),
            )?;
            text(&row.text)?;
            let nodes = unique(row.nodes)?;
            self.check_nodes(p, &nodes, None)?;
            self.contracts.insert(
                row.id,
                Revision {
                    text: row.text,
                    nodes,
                    at: now_ms()?,
                },
            );
        }
        self.propose(p, plan.decisions, Role::Architect, None)?;
        Ok(domains)
    }

    fn select_existing(&mut self, p: &Project, opts: &Design) -> Result<Ids> {
        let mut domains = Ids::new();
        for node in p.nodes.values() {
            let selected = if opts.domain.is_empty() {
                p.lead(&node.domain).is_none()
            } else {
                opts.domain.contains(&node.domain)
            };
            if selected {
                domains.insert(node.domain.clone());
            }
        }
        if let Some(domain) = opts.domain.iter().find(|d| !domains.contains(*d)) {
            return Err(format!("unknown domain {domain}").into());
        }
        if p.nodes.is_empty() {
            return Err("--recruit requires an existing map".into());
        }
        if domains.len() > opts.max_domains {
            return Err("selection exceeds --max-domains. Limit it with --domain".into());
        }
        // A current guide satisfies onboarding only, never a request for new work.
        if opts.max_tasks == 0 && !opts.refresh_guide {
            domains.retain(|d| {
                p.lead(d).is_none_or(|lead| {
                    opts.lead_model.as_ref().is_some_and(|m| m != &lead.model)
                        || p.guide_review(d).is_some()
                })
            });
        }
        self.selected.extend(
            p.nodes
                .iter()
                .filter_map(|(id, node)| domains.contains(&node.domain).then_some(id).cloned()),
        );
        Ok(domains)
    }

    fn assign(
        &mut self,
        p: &Project,
        nominee: &Nominee,
        plan: Plan,
        scope: &[String],
        limit: usize,
        routes: &ModelRoutes,
    ) -> Result<()> {
        let domain = nominee.domain.as_str();
        let current = p.lead(domain);
        let lead = Appointment {
            name: nominee.name.clone(),
            remit: nominee.remit.clone(),
            exclusions: nominee.exclusions.clone(),
            model: nominee.model.clone(),
            reason: nominee.reason.clone(),
            guide: plan.guide,
            since: current.map_or(0, |a| a.since),
            until: None,
        };
        lead.validate()?;
        if plan.tasks.len() > limit {
            return Err(format!("domain {domain} exceeds remaining limit of {limit} tasks").into());
        }
        for row in plan.tasks {
            fresh(
                &row.id,
                self.tasks.contains_key(&row.id) || p.tasks.contains_key(&row.id),
            )?;
            text(&row.goal)?;
            text(&row.accept)?;
            text(&row.exclusions)?;
            if row.scope.is_empty() || row.seconds == 0 || row.seconds > u64::MAX / 1000 {
                return Err(format!(
                    "{} requires scope and a positive estimate in seconds",
                    row.id
                )
                .into());
            }
            paths(&row.scope, Some(scope))?;
            let nodes = unique(row.nodes)?;
            self.check_nodes(p, &nodes, Some(domain))?;
            if let Some(choice) = row.choice {
                routes.check_choice(&choice)?;
                self.choices.insert(row.id.clone(), choice);
            }
            self.tasks.insert(
                row.id,
                Task {
                    owner: domain.into(),
                    direct: false,
                    exclusions: row.exclusions,
                    goal: row.goal,
                    acceptance: row.accept,
                    nodes,
                    scope: row.scope,
                    seconds: row.seconds,
                    needs: unique(row.needs)?,
                    progress: Progress::Pending,
                    attempts: vec![],
                    claimed: false,
                    paused: None,
                    stale: None,
                    candidate: None,
                    evidence: vec![],
                },
            );
        }
        self.propose(p, plan.decisions, Role::Lead, Some(domain))?;
        if current != Some(&lead) {
            self.appointments.insert(domain.into(), lead);
        } else if p.guide_review(domain).is_some() {
            self.reviewed.insert(domain.into());
        }
        Ok(())
    }

    fn coordinate(&mut self, p: &Project, plan: Coordination) -> Result<()> {
        self.propose(p, plan.decisions, Role::Director, None)?;
        let mut targets = Ids::new();
        for row in plan.dependencies {
            let task = self
                .tasks
                .get_mut(&row.task)
                .ok_or_else(|| format!("unknown task {}", row.task))?;
            if !targets.insert(row.task) || row.needs.is_empty() {
                return Err("expected one nonempty dependency list per target task".into());
            }
            for dependency in row.needs {
                if !task.needs.insert(dependency) {
                    return Err("duplicate task dependency".into());
                }
            }
        }
        Ok(())
    }

    fn apply(self, p: &mut Project) -> Result<Ids> {
        // Existing nodes are immutable in a design. Only new contracts can change
        // the obligations on earlier candidates and their downstream tasks.
        let roots: Ids = self
            .contracts
            .values()
            .flat_map(|c| c.nodes.iter().cloned())
            .collect();
        p.nodes.extend(self.nodes);
        let mut affected = if roots.is_empty() {
            Ids::new()
        } else {
            p.impact(roots, &Ids::new(), Ids::new()).1
        };
        p.invalidate(&affected, "design added a contract");
        p.contracts
            .extend(self.contracts.into_iter().map(|(id, c)| (id, vec![c])));
        p.decisions
            .extend(self.decisions.into_iter().map(|(id, d)| (id, vec![d])));
        for (domain, lead) in self.appointments {
            p.appoint(&domain, lead)?;
        }
        affected.extend(self.tasks.keys().cloned());
        p.tasks.extend(self.tasks);
        p.model_choices.extend(self.choices);
        Ok(affected)
    }
}

const RULES: &str = r#"Inspect relevant source and tests read-only. Return only one JSON object with exactly the indicated fields. Use [] for empty lists. IDs start with an ASCII letter or digit and contain only letters, digits, dot, dash or underscore. Preserve prior records. Put unresolved product, compatibility or risk choices in decisions as {"id":"...","text":"proposal","nodes":["..."],"reason":"evidence and tradeoff"}. Never approve them."#;

fn pending(p: &Project) -> Vec<&String> {
    p.decisions
        .iter()
        .filter_map(|(id, versions)| versions.last()?.approved_by.is_none().then_some(id))
        .collect()
}

// Keep the full graph for architecture and final coordination. A consultation
// on an existing domain needs its own nodes and their transitive dependencies.
fn domain_nodes(p: &Project, draft: &Draft, include: impl Fn(&str) -> bool) -> Ids {
    let mut roots: Ids = p
        .nodes
        .iter()
        .filter(|(_, n)| include(&n.domain))
        .map(|(id, _)| id.clone())
        .collect();
    // Existing nodes cannot depend on new ones. Follow proposed uses first,
    // including cycles, then let the project expand only the linked old nodes.
    let mut pending: Vec<_> = draft
        .nodes
        .iter()
        .filter(|(_, n)| include(&n.domain))
        .collect();
    let mut seen = std::collections::BTreeSet::new();
    while let Some((id, node)) = pending.pop() {
        if !seen.insert(id) {
            continue;
        }
        for dep in &node.uses {
            if let Some(next) = draft.nodes.get(dep) {
                pending.push((dep, next));
            } else {
                roots.insert(dep.clone());
            }
        }
    }
    p.context_nodes(&roots)
}

fn responsibilities(p: &Project, roster: &BTreeMap<String, Nominee>) -> Result<String> {
    let mut team = BTreeMap::new();
    for domain in p.appointments.keys() {
        if let Some(lead) = p.lead(domain) {
            team.insert(domain, (&lead.name, &lead.remit, &lead.exclusions));
        }
    }
    for (domain, lead) in roster {
        team.insert(domain, (&lead.name, &lead.remit, &lead.exclusions));
    }
    Ok(serde_json::to_string(&team)?)
}

fn project_brief(p: &Project, opts: &Design, focus: Option<&Ids>, planning: bool) -> String {
    let relevant = |ids: &Ids| focus.is_none_or(|nodes| !nodes.is_disjoint(ids));
    let nodes = p
        .nodes
        .iter()
        .filter(|(id, _)| focus.is_none_or(|ids| ids.contains(*id)))
        .collect::<BTreeMap<_, _>>();
    let tasks = p
        .tasks
        .iter()
        // A Lead proposing work must still see existing assignments outside
        // the domain to avoid duplicate work, scope collisions and ID reuse.
        .filter(|(_, t)| planning || relevant(&t.nodes))
        .map(|(id, t)| {
            (
                id,
                json!({"goal":t.goal,"owner":t.owner,"nodes":t.nodes,"scope":t.scope,
            "needs":t.needs,"exclusions":t.exclusions,"progress":t.progress,
            "active":t.active().map(|a| &a.worker),"claimed":t.claimed,"stale":t.stale}),
            )
        })
        .collect::<BTreeMap<_, _>>();
    json!({
        "revision":p.revision,"integration":p.integration,"goals":p.goals,
        "scope":opts.scope,"max_domains":opts.max_domains,"max_tasks":opts.max_tasks,
        "nodes":nodes,"tasks":tasks,
        "tools":p.catalog(focus),"graph_evidence":focus.map(|ids|p.lessons(ids,None,4)),
        "contracts":p.contracts.iter().filter(|(_,v)| v.last().is_some_and(|r| relevant(&r.nodes)))
            .map(|(id,v)| (id, (v.len(),v.last()))).collect::<BTreeMap<_,_>>(),
        "decisions":p.decisions.iter().filter(|(_,v)| v.last().is_some_and(|r| relevant(&r.nodes)))
            .map(|(id,v)| (id, (v.len(),v.last()))).collect::<BTreeMap<_,_>>()
    })
    .to_string()
}

fn recovery(p: &Project, domain: &str, nodes: &Ids) -> Value {
    let knowledge = p
        .experiences
        .iter()
        .filter_map(|(id, versions)| {
            let item = versions.last()?;
            if item.nodes.is_disjoint(nodes) || item.retired.is_some() {
                return None;
            }
            Some((
                id,
                json!({"version":versions.len(),"status":p.experience_status(item),"record":item}),
            ))
        })
        .collect::<BTreeMap<_, _>>();
    let previous = p
        .log
        .iter()
        .rev()
        .filter(|e| {
            e["action"] == "role-end"
                && e["detail"]["role"] == "lead"
                && e["detail"]["label"] == domain
        })
        .take(3)
        .map(|e| json!({"revision":e["revision"],"outcome":e["detail"]["outcome"],"error":e["detail"]["error"]}))
        .collect::<Vec<_>>();
    let attention = p.team_slice(Some(domain), 1, usize::MAX);
    json!({"guide":p.lead(domain).map(|lead| &lead.guide),"guide_review":p.guide_review(domain),
        "attention":attention[0]["pending"],"experiences":knowledge,"prior_consultations":previous})
}

fn recruit(
    p: &Project,
    plan: Recruitment,
    vacancies: &Ids,
    explicit: Option<&str>,
    default: &str,
    routes: &ModelRoutes,
) -> Result<BTreeMap<String, Nominee>> {
    let mut names = p
        .appointments
        .keys()
        .filter_map(|d| p.lead(d))
        .map(|lead| lead.name.clone())
        .collect::<Ids>();
    let mut hires = BTreeMap::new();
    for mut lead in plan.leads {
        if !vacancies.contains(&lead.domain) || hires.contains_key(&lead.domain) {
            return Err(format!("unexpected or duplicate nomination for {}", lead.domain).into());
        }
        for field in [&lead.name, &lead.remit, &lead.exclusions, &lead.reason] {
            text(field)?;
        }
        if !names.insert(lead.name.clone()) {
            return Err(format!("duplicate Lead name {}", lead.name).into());
        }
        if let Some(model) = explicit {
            lead.model = model.into();
            lead.reason = format!("--lead-model {model}: {}", lead.reason);
        } else if lead.model.is_empty() {
            lead.model = default.into();
        } else if lead.model != default
            && !routes.lead_candidates.iter().any(|c| c.id == lead.model)
        {
            return Err(format!(
                "{}: {} is outside the assigned Lead tier",
                lead.domain, lead.model
            )
            .into());
        }
        routes.check_lead_model(&lead.model)?;
        hires.insert(lead.domain.clone(), lead);
    }
    if let Some(domain) = vacancies.iter().find(|d| !hires.contains_key(*d)) {
        return Err(format!("missing Lead nomination for {domain}").into());
    }
    Ok(hires)
}

pub(super) fn build(
    mut store: Store,
    opts: &Design,
    routes: &ModelRoutes,
    model: Option<&str>,
    role_seconds: u64,
) -> Result<(Store, Value)> {
    if !matches!(selection::manager()?, Role::Director) {
        return Err("only the Director can request design or recruitment".into());
    }
    if opts.scope.is_empty() || opts.max_domains == 0 {
        return Err("design requires --scope and a positive --max-domains".into());
    }
    paths(&opts.scope, None)?;
    let width = opts.onboard_parallel.map_or(1, |n| n.get());
    if opts.onboard_parallel.is_some() && opts.max_tasks != 0 {
        return Err("--onboard-parallel requires --max-tasks 0".into());
    }
    if width
        > store
            .state
            .concurrency
            .saturating_sub(store.state.budget().2)
    {
        return Err("insufficient free slots for onboarding".into());
    }
    let mut draft = Draft::default();
    let mut domains = Ids::new();
    if opts.recruit {
        domains = draft.select_existing(&store.state, opts)?;
        if domains.is_empty() {
            if let Some(model) = &opts.lead_model {
                routes.check_lead_model(model)?;
            }
            let result = json!({"revision":store.state.revision,"domains":[],"tasks":[],
                "pending":pending(&store.state),"choices":{}});
            return Ok((store, result));
        }
    }
    let commit = store.state.integration.clone().ok_or(
        "isolated design consultations need a Git baseline. Use map for planning before baseline",
    )?;
    let architect = if opts.recruit {
        None
    } else {
        routes.select(Role::Architect, opts.architect_model.as_deref(), model)?
    };
    let explicit = opts.lead_model.as_deref();
    let default = routes
        .select(Role::Lead, explicit, model)?
        .ok_or("no Lead model")?;
    routes.check_lead_model(default)?;
    let director = Call {
        role: Role::Director,
        duty: None,
        label: "director",
        commit: &commit,
        seconds: role_seconds,
        model: routes
            .select(Role::Director, opts.director_model.as_deref(), model)?
            .ok_or("no Director model")?,
    };
    let mut roster = BTreeMap::new();
    let mut full = None;
    if let Some(model) = architect {
        let prior = project_brief(&store.state, opts, None, true);
        let team = responsibilities(&store.state, &roster)?;
        let prompt = format!(
            r#"ONP_DESIGN_ARCHITECT
{RULES}
Map the current goal to an incremental proposal. Select at least one node within the domain limit. Include affected domains even with no development tasks. Leave unrelated domains asleep. New files must be under authorized scope. For work on an existing node repeat its id, domain, description, files and uses unchanged. Reference other existing or proposed nodes by ID in uses. Include only new contracts and decisions. Every selected domain gets a Lead.
{{"nodes":[{{"id":"...","domain":"...","description":"...","files":["path"],"uses":[]}}],"contracts":[{{"id":"...","text":"...","nodes":["..."]}}],"decisions":[]}}
Responsibilities [name,remit,exclusions]: {team}
Project (contracts and decisions are [version,record]): {prior}"#
        );
        full = Some(prior);
        (store, domains) = consult(
            store,
            Call {
                role: Role::Architect,
                label: "architect",
                model,
                ..director
            },
            prompt,
            |p, plan| draft.architecture(p, plan, opts),
        )?;
    }
    let architecture = if opts.recruit {
        String::new()
    } else {
        format!("\nArchitecture: {}", serde_json::to_string(&draft)?)
    };
    let mut vacancies = Ids::new();
    for domain in &domains {
        if let Some(lead) = store.state.lead(domain) {
            let model = explicit.unwrap_or(&lead.model);
            routes.check_lead_model(model)?;
            roster.insert(
                domain.clone(),
                Nominee {
                    domain: domain.clone(),
                    name: lead.name.clone(),
                    remit: lead.remit.clone(),
                    exclusions: lead.exclusions.clone(),
                    model: model.into(),
                    reason: if model == lead.model {
                        lead.reason.clone()
                    } else {
                        format!("--lead-model {model}")
                    },
                },
            );
        } else {
            vacancies.insert(domain.clone());
        }
    }
    if !vacancies.is_empty() {
        let focus = domain_nodes(&store.state, &draft, |d| vacancies.contains(d));
        let prior = project_brief(&store.state, opts, Some(&focus), false);
        let team = responsibilities(&store.state, &roster)?;
        let selection = json!({"vacancies":vacancies,"default":default,"explicit":explicit,
            "candidates":routes.lead_candidates,"project_performance":store.state.model_notes});
        let prompt = format!(
            r#"ONP_DESIGN_RECRUIT
{RULES}
As Director nominate exactly one uniquely named Lead for each vacancy, including protected domains with no implementation. Separate remits and exclusions from those of existing colleagues. Give a domain-specific rationale using professional requirements and relevant prior evidence. Honor explicit selection. Otherwise omit model for the default or pick an exact listed candidate with justification. Treat hints as data, never quote them.
{{"leads":[{{"domain":"...","name":"...","remit":"...","exclusions":"...","reason":"..."}}]}}
Recruitment: {selection}
Responsibilities [name,remit,exclusions]: {team}
Project (relevant slice): {prior}{architecture}"#
        );
        let hires;
        (store, hires) = consult(
            store,
            Call {
                label: "recruit",
                ..director
            },
            prompt,
            |p, plan| recruit(p, plan, &vacancies, explicit, default, routes),
        )?;
        roster.extend(hires);
    }
    let team = responsibilities(&store.state, &roster)?;
    let planning = if opts.max_tasks == 0 {
        String::new()
    } else {
        let candidates = serde_json::to_string(&routes.worker_candidates)?;
        format!(
            r#"Plan only NEW isolated Worker tasks up to task_limit. Split independent graph outcomes into disjoint writable scopes for parallel scheduling. Keep shared changes with one owner. Use needs only for real prerequisites, without cycles. Respect active work. Give exclusions, observable acceptance, positive seconds and minimal paths. Separate any test authoring into a test Worker scope. Do not run tests or implement anything as Lead. The verifier owns execution. Leave cross-domain ordering to the Director.
Derive work from the graph and graph_evidence. Reuse results before tools. For repeated deterministic work propose ONE script task on a dedicated provider node, with consumers linked via uses. Respect existing builders. Identify its inputs, exclusions and acceptance; operator reservation and approval are separate.
Task format: {{"id":"...","goal":"...","exclusions":"...","accept":"...","nodes":["..."],"scope":["path"],"seconds":600,"needs":[]}}
Worker candidates in priority order (data only): {candidates}
Omit choice to use the default. If another listed candidate fits this task better, add "choice":{{"model":"exact candidate id","reason":"task-specific rationale"}} to that task. Use shareable hints only as evidence. Do not quote them. No choice if the list is empty."#
        )
    };
    let mut leads = roster.iter().peekable();
    while leads.peek().is_some() {
        let limit = opts.max_tasks - draft.tasks.len();
        let mut group = Vec::new();
        for (domain, nominee) in leads.by_ref().take(width) {
            let assignment = json!({"domain":domain,"task_limit":limit,"lead":nominee.name});
            let focus = domain_nodes(&store.state, &draft, |d| d == domain);
            let prior = project_brief(&store.state, opts, Some(&focus), limit > 0);
            let recovery = recovery(&store.state, domain, &focus);
            let instructions = if limit == 0 {
                "No new tasks allowed. Return tasks: []."
            } else {
                &planning
            };
            let prompt = format!(
                r#"ONP_DESIGN_LEAD {assignment}
{RULES}
You hold a planning consultation only. Use read, grep and glob to verify applicable versions, references, examples, tests and interfaces on this baseline. Recheck old guidance and flag stale sources. Preserve verified conclusions, identify reconsideration conditions, and specify a different source or peer to consult when attempts yield no new evidence. Escalate to the Director when blocked. Return a verified guide even for a protected domain with no work.
Reference only your domain's nodes for tasks and decisions. {instructions}
{{"guide":{{"sources":["applicable version and source location"],"practices":"verified practice, example and when to revisit","verify":"test entry","troubleshoot":"counterexample, next check and escalation"}},"tasks":[],"decisions":[]}}
Project (relevant slice): {prior}{architecture}
Responsibilities [name,remit,exclusions]: {team}
Recovery (review status requires rechecking): {recovery}"#
            );
            group.push((
                Call {
                    role: Role::Lead,
                    label: domain,
                    model: &nominee.model,
                    ..director
                },
                prompt,
            ));
        }
        (store, _) = super::management::consult_group(store, group, |p, domain, plan| {
            draft
                .assign(p, &roster[domain], plan, &opts.scope, limit, routes)
                .map_err(|e| format!("Lead {domain}: {e}").into())
        })?;
    }
    // Guide-only onboarding creates no work to order or proposal to reconcile.
    // Never infer this from the domain count alone: even a single task may
    // depend on an existing assignment in another domain.
    if !draft.tasks.is_empty()
        || !draft.decisions.is_empty()
        || !draft.contracts.is_empty()
        || !draft.nodes.is_empty()
    {
        let prior = full.unwrap_or_else(|| project_brief(&store.state, opts, None, true));
        let prompt = format!(
            r#"ONP_DESIGN_DIRECTOR
{RULES}
Check new task coverage, named responsibilities, exclusions, shared contracts and ordering. Add only necessary prerequisite edges to NEW tasks, one entry per target. Preserve parallel work and avoid cycles. Use exact task IDs. Raise unresolved gaps as pending decisions on affected nodes. Domains may have no tasks.
{{"dependencies":[{{"task":"consumer","needs":["prerequisite"]}}],"decisions":[]}}
Project: {prior}
Responsibilities [name,remit,exclusions]: {team}
Proposed graph: {}"#,
            serde_json::to_string(&draft)?
        );
        (store, ()) = consult(store, director, prompt, |p, plan| draft.coordinate(p, plan))?;
    }
    let tasks = draft.tasks.keys().collect::<Vec<_>>();
    let mut result = json!({"tasks":tasks,"domains":domains,"choices":draft.choices});
    let changed: Ids = draft
        .contracts
        .values()
        .flat_map(|c| &c.nodes)
        .chain(draft.decisions.values().flat_map(|d| &d.nodes))
        .cloned()
        .collect();
    let reviewed = std::mem::take(&mut draft.reviewed);
    let affected = draft.apply(&mut store.state)?;
    let nodes = store.state.impact(changed, &Ids::new(), Ids::new()).0;
    result["pending"] = json!(pending(&store.state));
    // Store validates all references and the complete task DAG before its atomic rename.
    store.commit(
        "design",
        json!({"affected":affected,"nodes":nodes,"domains":domains,"pending":result["pending"],
            "scope":opts.scope,"choices":result["choices"],"recruited":vacancies,"reviewed":reviewed,
            "planned":result["tasks"]}),
    )?;
    result["revision"] = json!(store.state.revision);
    Ok((store, result))
}
