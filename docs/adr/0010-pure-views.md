# Compile Views between Sensors and Deployers

Keep Phase 1 View compilation pure so the same graph and Scope yield reproducible output without AI or external calls. Filter, order and resolve whole candidates by priority and live Traits through Resolver Slots. For example, Shadow/Diff Preview can set a runner’s quota to zero in memory and show the fallback instructions without changing or deploying anything. [#86](https://github.com/2coolchampion/activity-logger/issues/86)

Sensors write through shared actions and record `verified_at`, `stale_after` and `source_sensor_id` for stale-while-revalidate reads. Deployers push compiled Views only where live pull is unavailable. General automation at both boundaries belongs to Phase 3.

For skills, map one `#skill` Container to one directory. Its name, description, triggers and version form the YAML frontmatter of `SKILL.md`, and the compiled View supplies the body. Each `has_resource` Edge gives a shared resource its `relative_path`, so live MCP `read_skill` and deployed folders can use the same source. [#89](https://github.com/2coolchampion/activity-logger/issues/89)
