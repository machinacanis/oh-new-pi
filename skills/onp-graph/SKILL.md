---
name: onp-graph
description: Locate code, trace consumers and maintain the project graph.
---
# ONP graph
Use `onp find SYMBOL` for definitions, markers and linked tasks. `onp impact TARGET` follows consumers and downstream tasks for a file, symbol, node, contract, experience, flow, decision or task. Treat `inferred` imports as leads to investigate. Choose one `onp graph` view from `components`, `files`, `sequence`, `tasks`, `state` and `json`. Add `--domain DOMAIN` for a slice or `--integration` for integrated source.

Contracts follow transitive `uses` dependencies. A changed contract set or version removes affected advice from cards. `onp brief --domain DOMAIN --limit N` lists local `experience_review` IDs. `onp history ID` shows evidence. Cards prioritize direct advice and report `experience_count` before limits. Use `onp context TASK --advice 0` for requirements without advice. Split oversize work before dispatch if required constraints exceed the available context.

Within scope, mark a durable source entry with a unique whole-line `// @onp domain.entry` or Python `# @onp domain.entry`. `onp verify` reports drift. `onp scan` persists new associations and invalidates affected work. Check impact before publishing a change.

`onp node ID 'responsibility' --domain DOMAIN --kind observed --file PATH --uses PROVIDER` replaces the node's file and outgoing dependency lists. Repeat flags to keep multiple entries. Use `intended` or `unknown` when evidence is missing. Runtime edges may cycle. `onp flow NAME --step 'sender receiver message'` records ordered messages with repeated steps. Use `onp depends TASK PREDECESSOR...` only for blocking prerequisites. This replaces the complete predecessor list, which must stay acyclic.
