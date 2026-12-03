# Development workflow

Use this guide to plan, build, and review changes in Codex Cloud. GitHub carries the record between sessions. See the [development handbook](handbook.md) for builds, signing, publishing, and phone review.

## Roles

- The **workflow lead** reads GitHub to orient the owner, recommends the next action, proposes delegation for the owner's approval, and verifies the handoff. Get approval before taking over a ticket or dispatching a working agent. Include any proposed independent review in the delegation request.
- The **working agent** owns the approved ticket through handoff. The implementation agent owns setup, coding, debugging, acceptance tests, CI, and delivery of the preview when requested. The planning agent records the owner's decisions and prepares any ready implementation tickets.
- The **owner** makes product decisions, gives feedback on the working experience, and decides when to merge or roll out.

Check task-specific access early, such as a private fixture or the ability to publish a signed APK. Record a required prerequisite as a GitHub blocker on the work it prevents and continue independent work. Ask the owner only for a product decision or an action that requires their access. State what is waiting, what can continue, and the one action needed.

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

Keep discovery, the spec, and ticket drafting in one planning session when that still fits. Give implementation its own fresh session and a complete ticket. At a phase boundary, continue if the next phase depends on the conversation and still fits. Start fresh when the spec and ticket carry the needed decisions. Use a portable handoff when switching sessions, environments, or people. If the planning window is getting crowded, record the decisions before compacting at a phase boundary. [Phase-boundary guide](../../.agents/skills/ask-matt/PHASE-BOUNDARIES.md)

For shared work, keep the spec, dependencies, and verification evidence in GitHub. Use the repository's [skill setup](../../.agents/skills/setup-matt-pocock-skills/SKILL.md) when a formal issue tracker and label vocabulary are needed. Checked-in planning notes work while the scope is still being decided. Keep secrets in the owner's private storage. A next agent should need the repository links, an authorized environment, and any relevant build credentials.

## Prepare the PR for owner review

1. Keep the PR in draft while completing the acceptance tests and resolving check failures. Link the tests that prove the ticket's behavior at the final PR head. For meaningful behavior or risk changes, arrange one fresh-context Codex review of what the diff delivers and what failures the tests would catch. Verify findings before fixing them and recheck the affected paths after fixes.
2. Lead the PR description with what changes for the owner, what passed, what merging affects, and the owner's next decision. Keep commands and detailed logs in the linked evidence. A screenshot or short recording of the verified app flow can help with visible behavior. Use synthetic data for captures.
3. If phone review is requested, publish and verify the signed APK for the exact PR head using the [handbook](handbook.md#publish-a-phone-test-on-github). Give the owner a product question and a short way to try the feature. Explain any acceptance check that genuinely needs their device. Mark the PR ready and send one handoff once the evidence and requested preview are available.

Keep the [issue status](../agents/issue-tracker.md#issue-statuses) current. End the session by saying whether it is complete or blocked, linking the evidence, and naming the next action and who owns it. If a fresh session can start, link its ticket. In the next retro, check whether the owner could identify their action from GitHub and give product feedback without repeating the agent's tests. [PR writing skill](../../.agents/skills/pr/SKILL.md) · [tstack readiness workflow](https://github.com/t3dotgg/tstack/blob/main/skills/full-stop/SKILL.md)

For a visual explanation or a decision that is hard to picture, use the [visual-explanation skill](../../.agents/skills/visual-explanation/SKILL.md).

For the current design effort, see [cloud sync and agent access planning](cloud-sync-planning.md).
