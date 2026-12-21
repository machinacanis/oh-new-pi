use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader},
    process::{Command, Stdio},
};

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
    let mut host = Command::new("node")
        .args(["tests/host.mjs", env!("CARGO_BIN_EXE_onp")])
        .env("HOME", &root)
        .env("PI_CODING_AGENT_DIR", &root)
        .env("XDG_STATE_HOME", &root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut session = String::new();
    BufReader::new(host.stdout.take().unwrap())
        .read_line(&mut session)
        .unwrap();
    let cli = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_onp"))
            .env("ONP_EVENTS", session.trim())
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
    assert_eq!(report["turns"][0]["input_tokens"], 13);
    assert_eq!(report["turns"][0]["preceding_tools"], Value::Null);
    assert_eq!(report["turns"][0]["observed_effort"], Value::Null);
    assert_eq!(report["main_context"]["unknown_inputs"], 1);
    assert_eq!(report["main_context"]["peak_input_tokens"], Value::Null);
    assert_eq!(report["hub_registered"], Value::Null);

    // OMP runs the tool before turn_end. Its output can affect only the next
    // request by the same actor, even if another actor finishes in between.
    let dir = root.join("onp/runs/300-1");
    fs::create_dir(&dir).unwrap();
    fs::write(
        dir.join("run.json"),
        r#"{"version":"0.2.0","mode":"auto","started":300}"#,
    )
    .unwrap();
    let rows = [
        json!({"at":300,"actor":"hub","role":"main","depth":0,"event":"hub","registered":true}),
        json!({"at":301,"actor":"a","role":"main","depth":0,"event":"request","requested_effort":"auto","configured_effort":"auto","observed_effort":"high"}),
        json!({"at":303,"actor":"a","role":"main","depth":0,"event":"response","status":200}),
        json!({"at":305,"actor":"a","role":"main","depth":0,"event":"assistant"}),
        json!({"at":306,"actor":"a","role":"main","depth":0,"event":"result","tool":"read","text_bytes":31,"non_text_blocks":1,"elapsed_ms":1,"failed":false}),
        json!({"at":307,"actor":"a","role":"main","depth":0,"event":"result","tool":"read","text_bytes":7,"non_text_blocks":0,"elapsed_ms":2,"failed":true}),
        json!({"at":308,"actor":"a","role":"main","depth":0,"event":"result","tool":"private-custom-tool","failed":true,"error":"private-stack"}),
        json!({"at":309,"actor":"a","role":"main","depth":0,"event":"result","tool":"bash","nested":true,"text_bytes":99,"failed":false}),
        json!({"at":310,"actor":"b","role":"sub","depth":1,"event":"request"}),
        json!({"at":311,"actor":"b","role":"sub","depth":1,"event":"turn","provider":"private-provider","model":"private-model","stop":"stop","input":50,"output":3,"cacheRead":70,"cacheWrite":4}),
        json!({"at":312,"actor":"a","role":"main","depth":0,"event":"turn","provider":"private-provider","model":"private-model","stop":"toolUse","input":10,"output":2,"cacheRead":30,"cacheWrite":7}),
        json!({"at":313,"actor":"a","role":"main","depth":0,"event":"request","observed_effort":"private-level"}),
        json!({"at":314,"actor":"a","role":"main","depth":0,"event":"turn","provider":"private-provider","model":"private-model","stop":"stop","input":12,"output":5,"cacheRead":8,"cacheWrite":0}),
        json!({"at":315,"actor":"a","role":"main","depth":0,"event":"turn","provider":"private-provider","model":"private-model","stop":"error"}),
        json!({"at":316,"actor":"a","role":"main","depth":0,"event":"turn","provider":"private-provider","model":"private-model","stop":"stop","input":45,"output":5,"cacheRead":0,"cacheWrite":6}),
    ];
    fs::write(
        dir.join("events.jsonl"),
        rows.iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n"),
    )
    .unwrap();
    let export = cli(&["export", "300-1"]);
    assert!(
        export.status.success(),
        "{}",
        String::from_utf8_lossy(&export.stderr)
    );
    assert!(!String::from_utf8_lossy(&export.stdout).contains("private"));
    let report: Value = serde_json::from_slice(&export.stdout).unwrap();
    assert_eq!(report["hub_registered"], true);
    assert_eq!(
        report["main_context"],
        json!({"turns":4, "unknown_inputs":1, "first_input_tokens":47, "last_input_tokens":51, "peak_input_tokens":51})
    );
    let turns = &report["turns"];
    assert_eq!(turns[0]["preceding_tools"], json!({}));
    assert_eq!(turns[1]["preceding_tools"], json!({}));
    assert_eq!(turns[1]["input_delta"], Value::Null);
    assert_eq!(turns[1]["requested_effort"], "auto");
    assert_eq!(turns[1]["configured_effort"], "auto");
    assert_eq!(turns[1]["observed_effort"], "high");
    assert_eq!(turns[1]["request_offset_ms"], 1);
    assert_eq!(turns[1]["headers_ms"], 2);
    assert_eq!(turns[1]["assistant_ms"], 4);
    assert_eq!(turns[2]["input_delta"], -27);
    assert_eq!(turns[2]["observed_effort"], "unknown");
    assert_eq!(
        turns[2]["preceding_tools"],
        json!({
            "read":{"count":2,"errors":1,"text_bytes":38,"non_text_blocks":1,"elapsed_ms":3},
            "other":{"count":1,"errors":1,"text_bytes":null,"non_text_blocks":null,"elapsed_ms":null},
        })
    );
    assert_eq!(turns[3]["input_tokens"], Value::Null);
    assert_eq!(turns[4]["input_delta"], Value::Null);
    assert_eq!(report["unknown_usage_turns"], 1);
    assert!(!cli(&["feedback", "../100-1", "fail"]).status.success());
    assert!(host.wait().unwrap().success());
    fs::remove_dir_all(root).unwrap();
}
