//! Only this structured, non-shell surface is available to model tool calls.
use crate::{
    Arguments, Cli, Result,
    commands::{self, ProjectCommand::*},
    organization, project, selection, source, workflow,
};
use clap::Parser;
use serde::Deserialize;
use std::{
    fs,
    io::{self, Write},
    path::Path,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    path: String,
    content: String,
    find: Option<String>,
    #[serde(default)]
    remove: bool,
}

// The workspace lease is checked while holding the same project lock as pause,
// claim and submission. Never follow a link or modify a shared inode in place.
fn apply(changes: Vec<Change>) -> Result<()> {
    let (root, attempt) = project::workspace()?.ok_or("file changes need a reserved Worker")?;
    let store = project::Store::open_at(root.clone())?;
    let (id, task) = store
        .state
        .tasks
        .iter()
        .find(|(_, t)| t.active().is_some_and(|a| a.id == attempt))
        .ok_or("attempt is no longer active")?;
    workflow::live(task, &attempt)?;
    store.state.require_inputs(id)?;
    if task.direct
        || std::env::var("ONP_WORKER").as_deref() != Ok(attempt.as_str())
        || std::env::var("ONP_ROLE").as_deref() != Ok("worker")
    {
        return Err("only a bound Worker may edit".into());
    }
    let work = root.join(project::WORKTREES).join(&attempt);
    let mut staged = std::collections::BTreeMap::new();
    for change in changes {
        let path = Path::new(&change.path);
        if !source::safe_scope(&change.path)
            || !task.scope.iter().any(|p| path.starts_with(p))
            || path
                .iter()
                .any(|part| matches!(part.to_str(), Some(".git" | ".omp" | ".onp")))
        {
            return Err(format!("{} outside Worker scope", change.path).into());
        }
        let mut file = work.clone();
        for part in path {
            file.push(part);
            match fs::symlink_metadata(&file) {
                Ok(m) if m.is_symlink() || !(m.is_dir() || m.is_file()) => {
                    return Err("unsafe file type".into());
                }
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
        }
        let data = if change.remove {
            if !file.is_file() || change.find.is_some() || !change.content.is_empty() {
                return Err("remove needs an existing file and empty content".into());
            }
            None
        } else if let Some(needle) = change.find {
            let text = match staged.remove(&file) {
                Some(Some(s)) => s,
                Some(None) => return Err("file already removed".into()),
                None => fs::read_to_string(&file)?,
            };
            if needle.is_empty() || text.matches(&needle).take(2).count() != 1 {
                return Err(format!("{}: find must match exactly once", change.path).into());
            }
            Some(text.replacen(&needle, &change.content, 1))
        } else {
            Some(change.content)
        };
        staged.insert(file, data);
    }
    for (file, content) in staged {
        let Some(content) = content else {
            fs::remove_file(file)?;
            continue;
        };
        let dir = file.parent().unwrap();
        fs::create_dir_all(dir)?;
        let tmp = dir.join(format!(".onp-write-{}", std::process::id()));
        let mut out = fs::File::create_new(&tmp)?;
        let result = (|| -> io::Result<()> {
            out.write_all(content.as_bytes())?;
            if let Ok(metadata) = file.metadata() {
                out.set_permissions(metadata.permissions())?;
            }
            drop(out);
            fs::rename(&tmp, file)
        })();
        if let Err(e) = result {
            let _ = fs::remove_file(tmp);
            return Err(e.into());
        }
    }
    Ok(())
}

pub fn invoke(args: Vec<String>, confirmed: bool, changes: bool) -> Result<()> {
    if std::env::var_os("ONP_REPLY").is_some() {
        return Err("read-only consultation".into());
    }
    let worker = std::env::var_os("ONP_WORKER").is_some();
    if changes && !worker {
        return Err("file changes require a Worker".into());
    }
    if changes && args.is_empty() {
        apply(serde_json::from_reader(io::stdin().lock())?)?;
        return commands::compact(&serde_json::json!({"applied":true}));
    }
    let parsed = Arguments::try_parse_from(std::iter::once("onp".to_owned()).chain(args))?;
    if let Some(Cli::Skill { topic }) = parsed.command {
        return crate::skills::show(topic.as_deref());
    }
    let Some(Cli::Project(action)) = parsed.command else {
        return Err("not a project operation".into());
    };
    if let Some((root, attempt)) = project::workspace()? {
        if !worker
            || !matches!(
                action,
                Brief { .. }
                    | Route(_)
                    | Context(_)
                    | Updates { .. }
                    | Finding(_)
                    | Handoff { .. }
                    | Execution(workflow::Execution::Checkpoint { .. })
            )
        {
            return Err("operation unavailable in an execution workspace".into());
        }
        if changes {
            if !matches!(
                action,
                Finding(_) | Handoff { .. } | Execution(workflow::Execution::Checkpoint { .. })
            ) {
                return Err("file changes require a write, checkpoint, finding or handoff".into());
            }
            apply(serde_json::from_reader(io::stdin().lock())?)?;
        }
        return commands::execute_worker(action, root, &attempt);
    }
    match &action {
        Overview { .. }
        | Status
        | Ready
        | Brief { .. }
        | Graph { .. }
        | Find { .. }
        | Impact { .. }
        | Plan { .. }
        | Changes { .. }
        | Summary { .. }
        | Context(_)
        | Route(_)
        | Tool(workflow::assets::Command::List)
        | History { .. }
        | Recover
        | Organization(organization::Command::Team { .. })
        | Selection(
            selection::Command::WorkerModels { .. } | selection::Command::Observations { .. },
        ) => {}
        // User confirmation is issued by the interactive host, never an argument of the tool.
        Init { map, .. } if confirmed && map.as_deref().is_none_or(|p| p == Path::new("-")) => {
            organization::director()?
        }
        Map { file } if confirmed && file == Path::new("-") => organization::director()?,
        Execution(
            workflow::Execution::Design { .. }
            | workflow::Execution::Dispatch {
                if_revision: Some(_),
                ..
            }
            | workflow::Execution::LeadReview { .. },
        ) if confirmed => organization::director()?,
        _ => {
            return Err(
                "requires a trusted operator action; no model execution or approval".into(),
            );
        }
    }
    commands::execute(action, parsed.at_revision)
}
