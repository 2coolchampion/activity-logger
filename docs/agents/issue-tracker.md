# Issue tracker

Activity Logger tracks issues and specs in [2coolchampion/activity-logger](https://github.com/2coolchampion/activity-logger/issues). From a checkout, use `gh repo view --json nameWithOwner` to verify the target before publishing. Pass `--repo 2coolchampion/activity-logger` when needed to select the correct repository.

## Working with issues

- Read with `gh issue view <number> --comments`. List with `gh issue list` and the appropriate state or label filters.
- Publish a spec or ticket with `gh issue create --title "<title>" --body-file <file>`. Comment with `gh issue comment <number> --body-file <file>`. Manage labels with `gh issue edit`.
- Use native GitHub sub-issues to link tickets to their parent. Add one with `gh issue edit <parent> --add-sub-issue <child>` when supported by the installed CLI, or POST to `repos/<owner>/<repo>/issues/<parent>/sub_issues` with integer `sub_issue_id` set to the child's database ID.
- Use native GitHub issue dependencies for blockers. Add one with `gh issue edit <child> --add-blocked-by <blocker>` when supported, or POST to `repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by` with integer `issue_id` set to the blocker's database ID. Get a database ID with `gh api repos/<owner>/<repo>/issues/<number> --jq .id`.
- An issue can start when each blocker is closed. List blockers with `gh api repos/<owner>/<repo>/issues/<number>/dependencies/blocked_by` and check for open results.
- PRs as a request surface: no.

## Wayfinder

The [cloud sync Wayfinder](https://github.com/2coolchampion/activity-logger/issues/2) is a GitHub issue labelled `wayfinder:map`. Its decision tickets are sub-issues labelled `wayfinder:<type>`. Start with an open, unassigned child with no open blockers, then claim it with `gh issue edit <number> --add-assignee @me` before work. After the owner agrees, post the resolution, close the decision, and add its title, link, and one-line summary to the map’s **Decisions so far**.
