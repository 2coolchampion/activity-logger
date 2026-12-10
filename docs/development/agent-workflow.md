# Development workflow

Use this guide to plan, build, and merge changes across autonomous cloud agents (Antigravity Remote, Codex Cloud, Gemini Web). GitHub carries the durable record between sessions and harnesses. See the [development handbook](handbook.md) for builds, signing, publishing, and milestone phone previews.

## Roles

- The **workflow lead (orchestrator)** reads GitHub, claims and delegates `ready-for-agent` work autonomously (no pre-approval needed for queued implementation tickets), batches tightly coupled tickets that touch overlapping files, arranges targeted review on high-risk milestones, and **squash-merges passing PRs itself** unless a ticket/PR is explicitly labeled `rollout-gate` or `needs-owner-review`. Avoid doing long-running implementation work inside the orchestrator's own context window.
- The **working agent** owns an assigned ticket—or a cohesive batch of 2–4 tightly coupled tickets—through implementation, tests, CI, and PR readiness. The planning agent records the owner's decisions and prepares crisp `ready-for-agent` tickets.
- The **owner** resolves genuinely open product decisions (typically via `grilling` or `wayfinder`), installs completed milestone builds to report feedback or bugs, and signs off on `rollout-gate` issues. For routine implementation/UX choices with clear industry best practices, agents should pick a sensible default, document it in GitHub, and keep moving.

Check task-specific access early, such as build credentials or Cloudflare deploy access. Record a required prerequisite as a GitHub blocker on the work it prevents and continue independent work. Ask the owner only for an unresolved product decision or an action that strictly requires their credentials/device.

## Choose a workflow

| Situation | Approach | Evidence that the session is done |
| --- | --- | --- |
| A clear change or small bug fix | Implement directly on one branch, run local tests + CI, and squash-merge once green. | Passing exact-head CI and merged PR. |
| An unclear single-feature design | Use `grilling` (or `grill-with-docs` if a durable repo note is needed) to settle behavior with the owner, then move straight to implementation. | Agreed scope and examples recorded in GitHub. |
| A cohesive multi-ticket feature | Agree on behavior, write a concise spec with `to-spec` (only when needed), and batch 2–4 tightly coupled slices that touch the same files into **one integration PR** (see `implement-spec`) instead of spawning colliding parallel micro-PRs. | Tested milestone PR merged to `main`, plus a signed `phoneTest` APK only when a user-facing milestone is ready to install. |
| A large, ambiguous multi-week effort | Use a `wayfinder` decision map to resolve major open architectural/product questions before coding. Keep Wayfinder strictly for genuinely big foggy initiatives—never for small or routine tasks. | Linked decisions and clear milestone boundaries feeding implementation tickets. |

For tricky failures, use `diagnosing-bugs` to make the failure repeatable first. After a milestone or recurring friction, a `retro` turns repeated problems into deterministic checks or cleaner instructions. [Matt Pocock's workflow router](https://github.com/mattpocock/skills/blob/main/docs/engineering/ask-matt.md)

## Architecture and scoping guardrails

- **One real stack + feature flags:** Implement features directly in the real Android app and Worker behind a runtime flag or disposable test journal mode, protected by Google Drive backups and automated tests. Do **not** build parallel multi-layer rehearsal stacks (synthetic fixture stack → release rehearsal stack → separate handset rehearsal APK) unless the owner explicitly requests one.
- **Ship v1 before secondary flows:** Deliver the core single-device user flow to the owner's phone before building secondary edge flows (such as multi-device replacement onboarding) unless they are hard prerequisites for data safety.
- **Avoid parallel merge cascades:** Do not launch multiple simultaneous PRs that edit the same hot files (`MainActivity.kt`, `VoiceHistory.kt`, `agent-access/src/index.ts`, `.github/workflows/ci.yml`, `database-changelog.md`). Either batch those slices into one PR/integration branch or serialize them cleanly.

## Batch slices sensibly

Group 2–4 tightly coupled behaviors that touch the same modules into one cohesive PR whenever they fit comfortably in one session/context window. Reserve separate PRs for genuinely independent or high-risk boundaries (e.g., an isolated CI hotfix or a standalone OAuth security boundary).

Keep discovery, spec, and ticket drafting in one planning session when they fit. Continue across phase boundaries if the next phase depends closely on the current context; start fresh when the GitHub issue already carries every decision cleanly. [Phase-boundary guide](../../.agents/skills/ask-matt/PHASE-BOUNDARIES.md)

For shared work, keep decisions, dependencies, and verification evidence in GitHub so any harness can pick up cleanly. Keep secrets in the owner's private storage.

## Model and thinking-effort tiering

Match model cost and reasoning effort to task difficulty so frontier quotas are spent where bugs actually live. Within the Google AI Pro/Ultra pool, **prefer Gemini 4 Neon across all effort tiers (`Low` → `Medium` → `High`/`xHigh`)** instead of stepping down to Gemini 4 Hydrogen, as Neon dominates Hydrogen on both score and effective quota cost across the effort curve:

| Tier | Recommended models | Best used for | Examples |
| --- | --- | --- | --- |
| **High-reasoning / Frontier** | `Gemini 4 Neon High / xHigh`, `Claude Opus 5.5`, `GPT-6.2-SOL High` | Product grilling, architecture, tricky sync/state invariants, root-cause debugging, high-risk Spec/Risk review | `wayfinder`/`grilling`, offline conflict & deletion invariants, D1/SQLite scale cliffs, reviewing risky sync/auth/storage diffs |
| **Medium / Standard** | `Gemini 4 Neon Medium`, `Claude Sonnet 5.5`, `GPT-6.2-SOL Medium` | Well-specified feature/milestone implementation | Implementing a batched 2–4 ticket feature branch from a clear spec, writing unit/Worker tests |
| **Fast / Low-effort** | `Gemini 4 Neon Low`, `Codex Low/Mini` | Mechanical coordination, ops, and formatting | Orchestrator wake-up checks, merge-conflict resolution, CI log triage & `gh run rerun`, GitHub status/label updates, PR descriptions, changelog entries |
| **Deterministic tools** | CI and local tooling | Formatting, lint, type checks, dependency boundaries, and tests | Android uses ktfmt, detekt, Konsist, `lintDebug`, and unit tests. The Worker uses Biome v2, Knip, dependency-cruiser, `wrangler types --check`, `tsc --noEmit`, and local Worker tests. |

## Prepare and merge the PR

<a id="prepare-the-pr-for-owner-review"></a>

1. **Draft while iterating, ready when clean.** Keep the PR in draft while running local checks and iterating. Mark it ready once local checks pass so CI verifies the exact PR head.
2. **Targeted review only:** Skip independent LLM code review for docs, CI fixes, and small isolated patches. For high-risk milestone PRs (sync protocol, persisted storage/migrations, OAuth/permissions), run **one focused fresh-context Spec/Risk review** (skip the Standards-axis LLM smell subagent unless a repo `CODING_STANDARDS.md` exists). Verify findings before fixing them and recheck affected paths.
3. **Autonomous squash-merge:** Once exact-head CI passes (and any targeted Spec/Risk review findings are resolved), squash-merge the PR directly unless the issue or PR carries `rollout-gate` or `needs-owner-review`.
4. **Milestone phone builds only:** Publish and verify a signed `phoneTest` APK using the [handbook](handbook.md#publish-a-phone-test-on-github) **only when a complete user-facing milestone is ready for the owner to install**—not on intermediate implementation slices. Give the owner a concise summary of what changed, what passed, and how to try it on their phone.

Keep the [issue status](../agents/issue-tracker.md#issue-statuses) current. End every session by stating what merged, what remains open or blocked, and the next actionable ticket. [PR writing skill](../../.agents/skills/pr/SKILL.md) · [tstack readiness workflow](https://github.com/t3dotgg/tstack/blob/main/skills/full-stop/SKILL.md)

For a visual explanation or a decision that is hard to picture, use the [visual-explanation skill](../../.agents/skills/visual-explanation/SKILL.md).

For the shipped Cloud Sync behavior and current runbook, see the [app guide](../../README.md#turn-on-cloud-sync-and-agent-access) and [agent access guide](../../agent-access/README.md).
