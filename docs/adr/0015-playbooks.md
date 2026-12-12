# Model Playbooks in the graph and review adapter changes in code

Phase 1 represents Playbooks, Sensors, policies and run histories through composable Traits and typed Edges. Store events, guards and priorities in Edge properties so workflows can specialize without dedicated tables or a fixed execution engine. Defer the general runtime to Phase 3. [#89](https://github.com/2coolchampion/activity-logger/issues/89)

The Phase 2 Candy sticker Playbook tests this boundary with transparent PNG generation using `gemini-nano-banana-3`. Model, prompt and cost or quality policy live in Traits. Switch models automatically only after a one-image canary passes HTTP status, PNG transparency, latency and cost checks. Retain the previous model for rollback and record a `#run-log`. A new SDK or incompatible provider contract requires a reviewed repository PR because changing executable code exceeds the adapter’s agreed capabilities. [#88](https://github.com/2coolchampion/activity-logger/issues/88)
