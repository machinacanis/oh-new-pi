use serde_json::{Value, json};
use std::{fs, process::Command};

#[test]
fn interrupted_session_preserves_partial_usage_and_private_feedback() {
    let root = std::env::temp_dir().join(format!("onp-report-{}", std::process::id()));
    let dir = root.join("onp/runs/100-1");
    fs::create_dir(&root).unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("run.json"),
        r#"{"version":"0.1.0","mode":"auto","started":100}"#,
    )
    .unwrap();
    let events = [
        json!({"at":101,"actor":"private-id","role":"main","depth":0,"event":"start"}),
        json!({"at":102,"actor":"private-id","role":"main","depth":0,"event":"route","route":"full"}),
        json!({"at":105,"actor":"child","role":"sub","depth":1,"event":"turn","provider":"private-provider","model":"private-model","stop":"stop","input":3,"output":7,"cacheRead":6,"cacheWrite":4,"reasoningTokens":5}),
        json!({"at":112,"actor":"private-id","role":"main","depth":0,"event":"end"}),
        json!({"at":190,"actor":"private-id","role":"main","depth":0,"event":"start"}),
        json!({"at":200,"actor":"private-id","role":"main","depth":0,"event":"turn","provider":"private-provider","model":"private-model","stop":"aborted","input":0,"output":0,"cacheRead":0,"cacheWrite":0}),
    ];
    fs::write(
        dir.join("events.jsonl"),
        events
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    let cli = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_onp"))
            .env("XDG_STATE_HOME", &root)
            .args(args)
            .output()
            .unwrap()
    };
    for verdict in ["rework", "pass"] {
        assert!(
            cli(&["feedback", "100-1", verdict, "private-note"])
                .status
                .success()
        );
    }
    let export = cli(&["export", "100-1"]);
    assert!(
        export.status.success(),
        "{}",
        String::from_utf8_lossy(&export.stderr)
    );
    assert!(!String::from_utf8_lossy(&export.stdout).contains("private"));
    let report: Value = serde_json::from_slice(&export.stdout).unwrap();
    assert_eq!(report["assessments"], json!(["rework", "pass"]));
    assert_eq!(report["main_active_ms"], 11);
    assert_eq!(report["unfinished_loops"], 1);
    assert_eq!(report["subagent_tokens"], 20);
    assert_eq!(report["known_total"], 20);
    assert_eq!(report["unknown_usage_turns"], 1);
    assert_eq!(report["turns"][1]["tokens"], Value::Null);
    assert_eq!(report["decisions"][0]["offset_ms"], 2);
    assert!(!cli(&["feedback", "../100-1", "fail"]).status.success());
    fs::remove_dir_all(root).unwrap();
}
