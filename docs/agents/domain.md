# Domain docs

Activity Logger has one domain context across Android, the Worker and the planned web PWA. Read the [glossary](../GLOSSARY.md) first and use its vocabulary in specs, tickets and tests. Add terms when agreed and flag proposals that conflict with [recorded decisions](../adr/).

## Personal OS decisions

[Wayfinder #83](https://github.com/2coolchampion/activity-logger/issues/83) describes the target architecture. For shipped behavior, see the [app guide](../../README.md) and [agent access guide](../../agent-access/README.md). The [live-editing experiment](../development/live-editing-prototype.md) still informs Android whole-note conflict recovery. ADR 0017 records the Step 0 gate result for ADR 0006.

### Clients, storage and sync

- [0001 · Build the web PWA in the existing repository](../adr/0001-web-first.md)
- [0002 · Give Entities identity and compose their meaning at runtime](../adr/0002-entity-graph.md)
- [0003 · Use Neon Postgres in Frankfurt through Hyperdrive](../adr/0003-neon.md)
- [0004 · Preserve Android journal sync through a graph adapter](../adr/0004-android-bridge.md)
- [0005 · Sync structured changes through a tenant sequence log](../adr/0005-graph-sync.md)
- [0006 · Isolate collaborative prose in one stream per text-bearing Entity](../adr/0006-text-streams.md)
- [0017 · Use Loro for collaborative prose and inline Span anchors](../adr/0017-text-stream-engine.md)

### Actions, privacy and composition

- [0007 · Share one action contract across clients and MCP](../adr/0007-actions.md)
- [0008 · Redact secrets before returning or rendering content](../adr/0008-secret-redaction.md)
- [0009 · Promote shared content lazily and check deletion impact](../adr/0009-hybrid-containers.md)
- [0010 · Compile Views between Sensors and Deployers](../adr/0010-pure-views.md)

### Spatial workspace

- [0018 · Share navigation and commands across Spatial Canvas and Workflows](../adr/0018-workspace-interactions.md)

- [0011 · Keep spatial layout independent of rendering and storage](../adr/0011-canvas.md)
- [0012 · Keep live focus outside the durable graph](../adr/0012-presence.md)

### Phase boundaries and verification

- [0013 · Keep media in private R2 and render Candy as images](../adr/0013-media.md)
- [0014 · Layer hybrid search over immediate local results](../adr/0014-search.md)
- [0015 · Model Playbooks in the graph and review adapter changes in code](../adr/0015-playbooks.md)
- [0016 · Verify critical transitions with pure TypeScript models](../adr/0016-verification.md)
