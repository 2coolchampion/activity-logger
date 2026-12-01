# Scope work for coding agents

Use this guide to decide how much discovery and handoff a change needs. The goal is a testable change the owner can review on the phone and another agent can continue from GitHub. See the [development handbook](handbook.md) for builds, signing, publishing, and phone review.

## Choose a workflow

| Situation | Approach | Evidence that the session is done |
| --- | --- | --- |
| A clear change that fits one session | Implement it in one branch. Start with a failing test when behavior needs a new check, make the smallest change that passes, and review it against the request. | A tested commit and a phone prerelease link when the owner expects a phone build. |
| An unclear feature that fits one decision session | Use `grill-with-docs` to settle the behavior with the owner. Capture durable decisions in the repository. Use a disposable prototype when a question needs a runnable answer. | Agreed scope and examples of expected behavior, with the prototype finding linked where relevant. |
| A build that spans sessions | Agree on the behavior, write a spec with `to-spec`, then use `to-tickets` to split it into small end-to-end slices with dependencies. Start a fresh session for each ready slice. | Each slice works through a real entry point, has a verification step, and leaves evidence the next agent can use. |
| A large effort with major decisions still open | Use a `wayfinder` decision map. Work one answerable decision at a time. Once the dependencies and behavior are clear, move to the spec and implementation slices. | Linked decisions and the evidence behind them. The map can then feed an implementation spec. |

A small bug with a known reproduction can follow the first route. For a tricky failure, `diagnosing-bugs` starts by making the reported failure repeatable. Use `code-review` to check a change against both the agreed behavior and repository practices. After a release or a difficult investigation, a `retro` can turn a recurring problem into a durable check or a better repository instruction. [Matt Pocock's workflow router](https://github.com/mattpocock/skills/blob/main/docs/engineering/ask-matt.md)

## Write slices the next agent can finish

A slice should prove a narrow behavior across the layers it touches. For example, syncing one note from a disconnected phone and reading it from the cloud is a useful outcome on its own. Include the outcome, the starting commit or spec, dependencies, the relevant scope boundary, expected behavior, and the command or steps that prove it. Record any owner decisions and which phone checks remain.

Keep discovery, the spec, and ticket drafting in one planning session when that still fits. Give implementation its own fresh session and a complete ticket. At a phase boundary, continue if the next phase depends on the conversation and still fits. Start fresh when the spec and ticket carry the needed decisions. Use a portable handoff when switching harnesses, environments, or people. If the planning window is getting crowded, record the decisions before compacting at a phase boundary. [Phase-boundary guide](../../.agents/skills/ask-matt/PHASE-BOUNDARIES.md)

For shared work, keep the spec, dependencies, and verification evidence in GitHub. Use the repository's [skill setup](../../.agents/skills/setup-matt-pocock-skills/SKILL.md) when a formal issue tracker and label vocabulary are needed. Checked-in planning notes work while the scope is still being decided. Keep secrets in the owner's private storage. A next agent should need the repository links, an authorized environment, and any relevant build credentials.

For the current design effort, see [cloud sync and agent access planning](cloud-sync-planning.md).
