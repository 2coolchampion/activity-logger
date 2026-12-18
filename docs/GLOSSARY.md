# Activity Logger Personal OS

Activity Logger organizes information and workflows in one shared graph. The same piece of information can appear in several contexts while keeping its identity.

`Note`, `Journal`, `Stage`, `Grant` and `Entry` retain distinct meanings at the legacy Android/Worker sync boundary and must not be reused for Personal OS graph concepts.

## Language

**Entity**:
A unit of information whose only required feature is a stable identity within one tenant. Its title, content and category are optional.
_Avoid_: Node, note, entry

**Trait**:
A property attached to an Entity whose value follows a versioned definition that can change at runtime. An Entity can combine Traits shared across a category with Traits unique to it.

**Scope**:
The boundary within which a Trait or Edge applies. It can be global within the tenant, specific to a context Entity such as a project, or limited to a client or View.

**Edge**:
A typed, directional relationship from one Entity to another, optionally limited by Scope and qualified by details such as reading order.

**Container**:
An Entity that groups or orders other Entities through Edges. A document, skill or canvas can combine its own content with shared Entities and nest inside another Container.

**Span**:
An Entity promoted from part of a block, anchored to a stable range of text as short as one character or to a single inline non-text item.

**View**:
A projection of Entities and Edges for a particular purpose. The same facts and rules yield the same selection, order and conditional choices, so a hypothetical change can be previewed without changing the facts.

**Memory Icon**:
A small visual reminder of an Entity’s contents. Its silhouette helps you recognize the Entity at a glance. Its pointer-reactive finish can signal a category.

**Peek**:
A floating preview of a linked Entity or Span that keeps the current work in focus. A Peek can open another Peek.

**Mini-App**:
An interactive Container assembled from components available on demand. It can nest other Mini-Apps and accept pasted Entities or direct input.

**Goal**:
An Entity that groups other Entities around a shared purpose. A Goal can include other Goals. Each membership belongs to one Goal’s Scope.

**Workflow**:
A View of a Goal’s members and the directional relationships between them. Labels and conditions describe how the members relate in that Goal.

**Condition**:
A human-readable circumstance attached to a relationship or represented by a reusable Entity.

**Sensor**:
A check or enrichment task that records verified facts as Traits along with their source and freshness. The last result remains available during a refresh.

**Deployer**:
An executor that delivers a compiled View to an external destination, such as a skill directory or repository, when the recipient does not pull it live.
