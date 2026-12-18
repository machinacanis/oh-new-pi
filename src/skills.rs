use crate::Result;
use clap::ValueEnum;

#[derive(Clone, Copy, ValueEnum)]
pub enum Role {
    Director,
    Architect,
    Lead,
    Worker,
    Reviewer,
}

impl Role {
    pub fn name(self) -> String {
        self.to_possible_value().unwrap().get_name().to_owned()
    }

    fn skill(self) -> &'static str {
        match self {
            Self::Director => include_str!("../skills/onp-director/SKILL.md"),
            Self::Architect => include_str!("../skills/onp-architect/SKILL.md"),
            Self::Lead => include_str!("../skills/onp-lead/SKILL.md"),
            Self::Worker => include_str!("../skills/onp-worker/SKILL.md"),
            Self::Reviewer => include_str!("../skills/onp-reviewer/SKILL.md"),
        }
    }
}

const CORE: &str = include_str!("../skills/onp-core/SKILL.md");
const GRAPH: &str = include_str!("../skills/onp-graph/SKILL.md");

fn body(skill: &str) -> &str {
    skill
        .split_once("\n---\n")
        .expect("bundled skill front matter")
        .1
        .trim_end()
}

pub fn show(topic: Option<&str>) -> Result<()> {
    match topic {
        None => println!(
            "onp skill <core|director|architect|lead|worker|reviewer|graph>\nRole topics include the shared workflow. Use onp brief for live project state."
        ),
        Some("core") => println!("{}", body(CORE)),
        Some("graph") => println!("{}", body(GRAPH)),
        Some(name) => {
            let role = Role::from_str(name, false)
                .map_err(|_| "unknown skill. Run onp skill to list topics")?;
            println!("{}\n\n{}", body(CORE), body(role.skill()));
        }
    }
    Ok(())
}
