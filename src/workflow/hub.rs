use super::{Assignment, live};
use crate::{Result, project::Store};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::Command,
    sync::{
        Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

// One control stream per CLI invocation. The owning OMP session publishes its
// private endpoint beside ONP_EVENTS, so bash/eval and slash commands use the
// same registration gate. Child transcripts travel directly to the extension.
#[cfg(unix)]
type Stream = std::os::unix::net::UnixStream;
#[cfg(windows)]
type Stream = fs::File;

struct Bridge {
    path: String,
    writer: Mutex<Stream>,
    replies: Mutex<mpsc::Receiver<String>>,
    gone: AtomicBool,
}
static HUB: OnceLock<Bridge> = OnceLock::new();

pub(super) fn open() -> Result<()> {
    let run = std::path::PathBuf::from(env::var_os("ONP_EVENTS").ok_or("missing OMP session")?);
    let path = fs::read_to_string(run.with_file_name("hub.path"))
        .map_err(|_| "OMP Agent Hub unavailable. Restart the Director session")?;
    #[cfg(unix)]
    let writer = Stream::connect(&path)?;
    #[cfg(windows)]
    let writer = fs::OpenOptions::new().read(true).write(true).open(&path)?;
    let reader = BufReader::new(writer.try_clone()?);
    let (tx, rx) = mpsc::channel();
    HUB.set(Bridge {
        path,
        writer: Mutex::new(writer),
        replies: Mutex::new(rx),
        gone: AtomicBool::new(false),
    })
    .map_err(|_| "duplicate OMP bridge")?;
    std::thread::Builder::new().spawn(move || {
        for line in reader.lines().map_while(std::result::Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
        HUB.get().unwrap().gone.store(true, Ordering::Release);
    })?;
    Ok(())
}

pub(super) fn connected() -> Result<()> {
    if HUB
        .get()
        .is_some_and(|hub| hub.gone.load(Ordering::Acquire))
    {
        return Err("OMP host disconnected or cancelled the consultation. Run onp recover".into());
    }
    Ok(())
}

fn send(frame: &Value) -> Result<()> {
    connected()?;
    let mut out = HUB
        .get()
        .ok_or("missing OMP bridge")?
        .writer
        .lock()
        .unwrap();
    let mut bytes = serde_json::to_vec(frame)?;
    bytes.push(b'\n');
    out.write_all(&bytes)?;
    Ok(())
}

pub(super) fn attach(command: &mut Command, events: &Path, key: &str) -> Result<()> {
    let hub = HUB.get().ok_or("missing OMP bridge")?;
    command
        .env("ONP_HUB", &hub.path)
        .env("ONP_CHANNEL", format!("{}:{key}", std::process::id()));
    crate::append(
        events,
        &json!({"event":"hub","registered":true,"at":crate::now_ms()?,"actor":"hub","role":"main","depth":0}),
    )
}

#[derive(Deserialize, serde::Serialize)]
pub(super) struct Binding {
    attempt: String,
    agent: String,
    job: String,
}

fn register(wave: &[Value]) -> Result<Vec<Binding>> {
    send(&json!({"wave":wave,"pid":std::process::id(),"cwd":env::current_dir()?}))?;
    let reply = HUB
        .get()
        .unwrap()
        .replies
        .lock()
        .unwrap()
        .recv_timeout(Duration::from_secs(30))
        .map_err(|_| "OMP registration incomplete. Run onp recover")?;
    let bindings: Vec<Binding> = serde_json::from_str(&reply)?;
    if bindings.len() != wave.len()
        || bindings
            .iter()
            .zip(wave)
            .any(|(b, row)| row["attempt"] != b.attempt || b.agent.is_empty() || b.job.is_empty())
    {
        return Err("mismatched OMP registration".into());
    }
    connected()?;
    Ok(bindings)
}

pub(super) fn consultations(
    jobs: &[(super::management::Call<'_>, String)],
    ids: &[String],
) -> Result<Vec<Binding>> {
    let wave = jobs.iter().zip(ids).map(|((call, _), id)| json!({
        "attempt":id,"role":call.role.name(),"task":call.label,"model":call.model,"consultation":true,
        "responsible":call.duty.map(|d|d.name),"phase":call.duty.map(|d|d.phase),"tasks":call.duty.map(|d|d.tasks)
    })).collect::<Vec<_>>();
    register(&wave)
}

pub(super) fn workers(jobs: &[Assignment]) -> Result<()> {
    let wave = jobs
        .iter()
        .map(|j| {
            json!({"task":j.id,"attempt":j.key,"model":j.model,
        "role":if j.direct {"lead"} else {"worker"},"responsible":j.responsible,"managed":j.managed})
        })
        .collect::<Vec<_>>();
    // Do not hold the project lock while the host allocates native agent jobs.
    let bindings = register(&wave)?;
    let mut store = Store::open()?;
    for job in jobs {
        live(store.state.task(&job.id)?, &job.key)?;
    }
    connected()?;
    store.commit_many(
        "bind",
        jobs.iter()
            .zip(bindings)
            .map(|(j, b)| json!({"task":j.id,"attempt":j.key,"agent":b.agent,"job":b.job})),
    )
}

pub(super) fn finish(attempt: &str, status: &str) -> Result<()> {
    send(&json!({"finished":attempt,"status":status}))
}
