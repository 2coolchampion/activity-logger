# Promote shared content lazily and check deletion impact

Keep ordinary prose local to its Container until explicit promotion or an external link gives it canonical identity, down to a single character. Hybrid Containers mix local prose, linked Entities and Resolver Slots. Resolve repeat and transitive links directly to the canonical Entity, allowing cross-links and reporting only recursive Container inclusion via a visited set on the active path. [#86](https://github.com/2coolchampion/activity-logger/issues/86)

Mark transclusions visibly and distinguish editing the shared source from making a local fork. The schema supports scoped overrides while their editing experience awaits real use.

## Deletion Impact Check

Local prose disappears with its Container, but a shared rule might lose its meaning when separated from that prose. Index incoming Edges by tenant, target, relation and source alongside forward lookups. For owned promoted Entities with outside references, show affected Views and require an explicit choice individually or in batches.

- **Keep standalone** preserves references. Detach an anchored Span into its own text stream before removing the parent stream.
- **Invalidate everywhere** tombstones the Entity and flags dependent Views.
- **Inspect references** shows consumers before the owner decides.
