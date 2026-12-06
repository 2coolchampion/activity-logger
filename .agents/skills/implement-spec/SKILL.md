---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
metadata:
  author: Matt Pocock
  author_url: https://github.com/mattpocock
  organisation: mattpocock
  source_url: https://github.com/mattpocock/skills/blob/main/skills/engineering/implement-spec/SKILL.md
---


You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work.

The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed.

Start every subagent with a fresh context window.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

**Implementer subagents** should be run in the background where possible for maximum concurrency.

## Steps

1. Read the spec and tickets to understand the task graph.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Create the integration branch. If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets.

4. Assign ready tickets to **implementer subagents** in worktrees based on the integration branch. Batch 2–4 tightly coupled tickets that touch the same hot files into **one implementer subagent** (avoid colliding parallel worktrees editing the same files). Each implementer subagent:
   - confirms its worktree is based on the integration branch before starting, and resets onto it if not;
   - calls the Skill tool with `tdd` (AFK mode) to build the ticket(s);
   - integrates cleanly with the integration branch tip and runs local checks before reporting done.

5. Once an **implementer subagent** completes, merge its branch into the integration branch directly (or use a fast/low-effort subagent if non-trivial conflicts arise; do not spin up a high-reasoning merger subagent per tiny ticket).

6. If this changes the **frontier** of available tickets, kick off the next batch of **implementer subagents** for independent work.

7. Once all tickets are complete on the integration branch, run one focused Spec/Risk `code-review` on the combined integration branch (for high-risk changes). Fix any verified findings before marking ready.

8. Mark the draft PR ready so exact-head CI runs once on the combined branch. Once CI passes, squash-merge the PR (unless labeled `rollout-gate` or `needs-owner-review`).

9. Clean up all **implementer subagent** worktrees.
