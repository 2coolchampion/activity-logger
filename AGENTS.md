# Agent Guidelines: Activity Logger

## Project Overview

Activity Logger is an Android app for quickly capturing personal observations as raw voice recordings or typed notes.
- **Tech Stack**: Kotlin, Jetpack Compose, Jetpack Glance (Widgets), Room/SQLite, Google Drive API backup.
- **Project Status**: Planning is complete. Implementation follows the approved planning specification.
- **Core Specification**: Read [docs/planning/mvp-planning-spec.md](docs/planning/mvp-planning-spec.md) before implementing features or making architecture decisions.

---

## Database and backup changes

Update the in-app database changelog at `app/src/main/assets/database-changelog.md` in the same change as any change to the database schema, persisted field meanings, migration, or backup format. Add a dated entry with database and backup format versions, changed fields and units, migration and restore behavior, and any limits on comparing old records with new ones. The app displays this file directly under **Note history → Database changelog**.

Test upgrades and restores on fixtures or copies. Preserve existing journals and prior backup generations, and verify that the app can still read them.

---

## Agent Skills & Workflows

This repository includes a suite of specialized engineering and productivity skills stored under `.agents/skills/`.

### Progressive Disclosure (Context Window Protection)
> **CRITICAL RULE FOR AI AGENTS (including OpenAI Codex):**
> Do **NOT** preload all skill files or read multiple `SKILL.md` files at once.
> 1. Use the **Index Table** below (or [.agents/skills/INDEX.md](.agents/skills/INDEX.md)) as a lightweight lookup router.
> 2. Read **only** the specific `.agents/skills/<skill-name>/SKILL.md` when the user's request matches its trigger condition.
> 3. Disclose reference files inside a skill's directory only as directed by that skill's `SKILL.md`.

### Skills Quick Index

| Skill | Trigger / When to Use | Entry Point |
| :--- | :--- | :--- |
| **ask-matt** | Ask which skill or flow fits your current situation; router over skills. | `.agents/skills/ask-matt/SKILL.md` |
| **code-review** | Review code changes against repo standards and originating spec/ticket. | `.agents/skills/code-review/SKILL.md` |
| **codebase-design** | Design deep modules with narrow interfaces and high cohesion. | `.agents/skills/codebase-design/SKILL.md` |
| **diagnosing-bugs** | Structured root-cause diagnosis loop for hard bugs, crashes, or regressions. | `.agents/skills/diagnosing-bugs/SKILL.md` |
| **domain-modeling** | Build or refine domain terminology, maintain `GLOSSARY.md`, or record ADRs. | `.agents/skills/domain-modeling/SKILL.md` |
| **grill-me** | Relentless interview to stress-test and sharpen an architecture, plan, or design. | `.agents/skills/grill-me/SKILL.md` |
| **grill-with-docs** | Relentless grilling interview that creates ADRs and glossary entries as you go. | `.agents/skills/grill-with-docs/SKILL.md` |
| **grilling** | General grilling session to stress-test user ideas, assumptions, or decisions. | `.agents/skills/grilling/SKILL.md` |
| **handoff** | Compact and summarize the current session into a handoff document for another agent. | `.agents/skills/handoff/SKILL.md` |
| **implement** | Implement a feature or refactor from an existing spec, plan, or ticket set. | `.agents/skills/implement/SKILL.md` |
| **implement-spec** | Orchestrate subagents to implement a ticket task-graph on an integration branch. | `.agents/skills/implement-spec/SKILL.md` |
| **improve-codebase-architecture** | Scan codebase for deepening opportunities and produce an HTML report for grilling. | `.agents/skills/improve-codebase-architecture/SKILL.md` |
| **pr** | Draft clear, structured Pull Request descriptions. | `.agents/skills/pr/SKILL.md` |
| **prototype** | Build throwaway proof-of-concept prototypes to explore UI feel or state models. | `.agents/skills/prototype/SKILL.md` |
| **research** | Investigate a technical question against high-trust primary sources and save in Markdown. | `.agents/skills/research/SKILL.md` |
| **retro** | Run a retrospective analysis on a completed development session. | `.agents/skills/retro/SKILL.md` |
| **setup-matt-pocock-skills** | Configure repo issue tracker, triage label vocabulary, and domain doc layout. | `.agents/skills/setup-matt-pocock-skills/SKILL.md` |
| **setup-pre-commit** | Configure pre-commit hooks (lint-staged, code formatting, type checking, tests). | `.agents/skills/setup-pre-commit/SKILL.md` |
| **setup-ts-deep-modules** | Wire dependency-cruiser boundary checks into a TypeScript repo for deep modules. | `.agents/skills/setup-ts-deep-modules/SKILL.md` |
| **tdd** | Build features or fix bugs strictly test-first (red-green-refactor loop). | `.agents/skills/tdd/SKILL.md` |
| **teach** | Teach the user a new programming language, library, or concept within the workspace. | `.agents/skills/teach/SKILL.md` |
| **to-questionnaire** | Turn an unresolved decision into a structured questionnaire for external input. | `.agents/skills/to-questionnaire/SKILL.md` |
| **to-spec** | Synthesize conversational conclusions into a formal spec and publish to issue tracker. | `.agents/skills/to-spec/SKILL.md` |
| **to-tickets** | Break a plan or spec into tracer-bullet tickets declaring blocking relationships. | `.agents/skills/to-tickets/SKILL.md` |
| **triage** | Categorize, prioritize, and verify issues/PRs using canonical triage roles. | `.agents/skills/triage/SKILL.md` |
| **wait-what** | Immediate brake when communication is misaligned; prompts a complete re-pitch. | `.agents/skills/wait-what/SKILL.md` |
| **wayfinder** | Map large-scale initiatives into a dependency network of decision tickets. | `.agents/skills/wayfinder/SKILL.md` |
| **wizard** | Generate interactive shell scripts to guide humans through manual-only steps. | `.agents/skills/wizard/SKILL.md` |
| **writing-for-agents** | Reference rules for authoring agent docs, `AGENTS.md`, and skills with progressive disclosure. | `.agents/skills/writing-for-agents/SKILL.md` |

For the full detailed index, see [.agents/skills/INDEX.md](.agents/skills/INDEX.md).
