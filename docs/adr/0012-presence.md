# Keep live focus outside the durable graph

Route debounced selection and focus updates through a per-tenant `UiPresenceDO` with hibernating WebSockets so cursor movement never wakes Postgres or enters graph history. Separate `ui:context` for `get_ui_context` from `ui:control` for `focus_ui_entities`, letting an agent inspect the workspace without permission to steer it. Report `staleness_ms` and mark snapshots stale after five minutes so an abandoned tab cannot masquerade as current intent. [#90](https://github.com/2coolchampion/activity-logger/issues/90)
