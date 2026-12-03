# Skills Index & Progressive Disclosure Registry

This directory contains reusable Agent Skills following the open Agent Skills specification.

> **Instruction for AI Agents (including OpenAI Codex):**
> **Do NOT load all skill files into context at once.** Doing so consumes valuable context tokens and causes reasoning degradation.
> Follow **progressive disclosure**:
> 1. Scan this index table below to match the current user intent or task with a skill's trigger.
> 2. Read **only** the single matching skill's `SKILL.md` (e.g. `.agents/skills/<name>/SKILL.md`) when you are actively executing that task.
> 3. Read any secondary reference files in the skill directory only if instructed by `SKILL.md`.

---

## Skills Catalog

| Skill | Trigger / When to Use | Path |
| :--- | :--- | :--- |
| **ask-matt** | Ask which skill or flow fits your current situation; a router over skills in this repo. | [.agents/skills/ask-matt/SKILL.md](ask-matt/SKILL.md) |
| **code-review** | Review changes against repository standards and originating spec/ticket. | [.agents/skills/code-review/SKILL.md](code-review/SKILL.md) |
| **codebase-design** | Design deep modules with narrow interfaces, reduce surface area, and improve testability. | [.agents/skills/codebase-design/SKILL.md](codebase-design/SKILL.md) |
| **diagnosing-bugs** | Structured root-cause diagnosis loop for hard bugs, crashes, and regressions. | [.agents/skills/diagnosing-bugs/SKILL.md](diagnosing-bugs/SKILL.md) |
| **domain-modeling** | Build or refine domain terminology, maintain `GLOSSARY.md`, or record ADRs. | [.agents/skills/domain-modeling/SKILL.md](domain-modeling/SKILL.md) |
| **grill-me** | Relentless interview to stress-test and sharpen an architecture, plan, or design. | [.agents/skills/grill-me/SKILL.md](grill-me/SKILL.md) |
| **grill-with-docs** | Relentless grilling interview that automatically generates ADRs and glossary entries as you go. | [.agents/skills/grill-with-docs/SKILL.md](grill-with-docs/SKILL.md) |
| **grilling** | General grilling session to stress-test user ideas, assumptions, or decisions. | [.agents/skills/grilling/SKILL.md](grilling/SKILL.md) |
| **handoff** | Compact and summarize the current session into a handoff document for another agent. | [.agents/skills/handoff/SKILL.md](handoff/SKILL.md) |
| **implement** | Implement a feature or refactor from an existing spec, plan, or ticket set. | [.agents/skills/implement/SKILL.md](implement/SKILL.md) |
| **implement-spec** | Orchestrate subagents to implement a ticket task-graph on an integration branch. | [.agents/skills/implement-spec/SKILL.md](implement-spec/SKILL.md) |
| **improve-codebase-architecture** | Scan codebase for deepening opportunities and produce an HTML report for grilling. | [.agents/skills/improve-codebase-architecture/SKILL.md](improve-codebase-architecture/SKILL.md) |
| **pr** | Draft clear, structured Pull Request descriptions. | [.agents/skills/pr/SKILL.md](pr/SKILL.md) |
| **prototype** | Build throwaway proof-of-concept prototypes to explore UI feel or state models. | [.agents/skills/prototype/SKILL.md](prototype/SKILL.md) |
| **research** | Investigate a technical question against high-trust primary sources and save findings in Markdown. | [.agents/skills/research/SKILL.md](research/SKILL.md) |
| **retro** | Run a retrospective analysis on a completed development session. | [.agents/skills/retro/SKILL.md](retro/SKILL.md) |
| **setup-matt-pocock-skills** | Configure repo issue tracker, triage label vocabulary, and domain doc layout. | [.agents/skills/setup-matt-pocock-skills/SKILL.md](setup-matt-pocock-skills/SKILL.md) |
| **setup-pre-commit** | Configure pre-commit hooks (lint-staged, code formatting, type checking, tests). | [.agents/skills/setup-pre-commit/SKILL.md](setup-pre-commit/SKILL.md) |
| **setup-ts-deep-modules** | Wire dependency-cruiser boundary checks into a TypeScript repo for deep modules. | [.agents/skills/setup-ts-deep-modules/SKILL.md](setup-ts-deep-modules/SKILL.md) |
| **tdd** | Build features or fix bugs strictly test-first (red-green-refactor loop). | [.agents/skills/tdd/SKILL.md](tdd/SKILL.md) |
| **teach** | Teach the user a new programming language, library, or concept within the workspace. | [.agents/skills/teach/SKILL.md](teach/SKILL.md) |
| **to-questionnaire** | Turn an unresolved decision into a structured questionnaire for external input. | [.agents/skills/to-questionnaire/SKILL.md](to-questionnaire/SKILL.md) |
| **to-spec** | Synthesize conversational conclusions into a formal spec and publish to issue tracker. | [.agents/skills/to-spec/SKILL.md](to-spec/SKILL.md) |
| **to-tickets** | Break a plan or spec into tracer-bullet tickets declaring blocking relationships. | [.agents/skills/to-tickets/SKILL.md](to-tickets/SKILL.md) |
| **triage** | Categorize, prioritize, and verify issues/PRs using canonical triage roles. | [.agents/skills/triage/SKILL.md](triage/SKILL.md) |
| **visual-explanation** | Explain a feature or a decision with a diagram, a step-through, or a requested animation. | [.agents/skills/visual-explanation/SKILL.md](visual-explanation/SKILL.md) |
| **wait-what** | Immediate brake when communication is misaligned; prompts a complete re-pitch. | [.agents/skills/wait-what/SKILL.md](wait-what/SKILL.md) |
| **wayfinder** | Map large-scale initiatives into a dependency network of decision tickets. | [.agents/skills/wayfinder/SKILL.md](wayfinder/SKILL.md) |
| **wizard** | Generate interactive shell scripts to guide humans through manual-only steps. | [.agents/skills/wizard/SKILL.md](wizard/SKILL.md) |
| **writing-for-agents** | Reference rules for authoring agent docs, `AGENTS.md`, and skills with progressive disclosure. | [.agents/skills/writing-for-agents/SKILL.md](writing-for-agents/SKILL.md) |
