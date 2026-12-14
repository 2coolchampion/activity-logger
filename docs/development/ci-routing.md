# Running PR checks

Keep the PR in draft with the rollout-gate label during setup. A draft or paths-ignored event gives no verification evidence. The changes job checks new suppressions at the PR head against the pinned base before selecting suites. Failure blocks the builds. Manual dispatch selects all product suites without PR policy checks. Android uses the event checkout (normally the merge SHA). Record both the PR head and the Android checkout SHA.

## Routing

Use the repository Actions variable CI_RUNNER. Unset or hosted selects ubuntu-24.04. Only wsl-fallback selects all four fixed labels self-hosted, linux, x64, wsl-fallback. GitHub compares strings case-insensitively. Whitespace is significant. The runs-on expression deliberately rejects invalid values and local fork or bot PRs by failing JSON conversion before assignment. Inspect the error in changes. A held run requires a fresh hosted event with spending approval. Treat failed, skipped, stale, queued or cancelled checks as insufficient evidence. Enforce this in review even on branches without required checks.

Changing a variable does not move queued jobs. Review workflows and all executable inputs at an immutable head. Stop other writers, check every queue and confirm a supervised window before connecting a runner. Labels do not prevent another workflow from targeting the machine. Docker membership gives effective root access inside the distro. Never attach this runner to untrusted work. Disable listener and dedicated services between runs.

## Selection and previews

Web selects browser, Worker selects agent-access and browser, app and recognized Gradle inputs select android and agent-access. Mixed changes take the union. Unrecognized paths, packages, root manifests and workflow edits select everything. The branch-specific app guard runs before the override.

For a preview needing filtered jobs, temporarily set CI_FULL_PR to the exact decimal number on your own PR. Arrange a fresh ready_for_review or synchronize event after checking routing and approval. Clear the override after verification. Require one successful pull_request run for the same PR and current head with completed successful android and agent-access jobs. Dispatch and skipped jobs do not qualify. Both preview jobs remain hosted. Do not trigger publishing as a test.

## Offline verification

Run from the root with Node 22.18+ and Git. The first test uses disposable Git histories. The second evaluates the actual workflow expressions and the preview's jq predicates. It requires jq on PATH and @actions/expressions 0.3.62 in an ancestor node_modules directory. Install test tools in a disposable parent directory outside the repo, leaving lockfiles untouched.

```sh
node --test .github/scripts/ci.test.mjs
node .github/scripts/verify-ci.mjs
actionlint .github/workflows/ci.yml .github/workflows/phone-preview.yml
```

Local expression checks cannot certify GitHub scheduling, merge behavior, service cleanup or billing. Verify those separately at rollout.
