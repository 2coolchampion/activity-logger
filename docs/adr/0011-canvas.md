# Keep spatial layout independent of rendering and storage

Compute temporary center-origin placements in a pure, replaceable `LayoutEngine` in `packages/core/layout`. Return position, depth, size and level of detail to a virtualized GPU-composited DOM/CSS renderer so ProseMirror and interactive controls retain native input behavior. Keep authored freeform boards as nested canvas Entities. [#83](https://github.com/2coolchampion/activity-logger/issues/83) · [#88](https://github.com/2coolchampion/activity-logger/issues/88)

Start with up to two intrinsically sized center items. A local `Ranker` fills the periphery using one-hop proximity, exponential recency decay, local co-open history and pins or signals. Apply hysteresis so minor score changes leave targets in place. Tier 0 `Cmd+K` groups local lexical and facet matches by Trait, with a compact list toggle that preserves focus.

A lazy Component and Mini-App Registry serves nested interactive Containers, focus and recursive Peek overlays. Keep the Peek stack ephemeral so inspection and editing preserve center focus until explicit promotion. Default paste of an Entity creates a live reference at the cursor or active input, or appends to a collapsed target. Shift-paste makes an unlinked copy.

For Candy, separate memorable silhouettes from category materials so changing a Trait can restyle a sticker without regenerating it. Start with catalog icons and four to six pointer-reactive `CandySticker` materials. Manual selections always override later generation.
