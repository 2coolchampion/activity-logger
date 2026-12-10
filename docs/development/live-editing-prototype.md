# Live text editing proof

> **Historical experiment.** Activity Logger shipped whole-note revision checks and conflict recovery. The prototype is archived at `archive/live-editing-prototype` (`c46d2ad`). [Current app guide](../../README.md)

[Experiment issue #10](https://github.com/2coolchampion/activity-logger/issues/10) · [Conflict-safe baseline](https://github.com/2coolchampion/activity-logger/issues/7)

Keep conflict-safe text sync for the first release. If faster catch-up becomes useful, try revision notifications as hints to pull the existing ordered feed. Defer shared-note CRDT adoption. In the two-client trial, both CRDT replicas converged when one person changed **10 minutes** to **15 minutes** and the other changed it to **20 minutes**. They converged on **25 minutes**, which neither person entered. The revision variant kept the first accepted version and preserved the other version for recovery.

## Reproduce the experiment

The annotated tag `archive/live-editing-prototype` points to `c46d2adfb5820e8d1f950bfb03c0ae162f997cc2`. The evidence run used Node.js 24.22.3, Chromium 156.0.8078.79, Wrangler 4.169.1 and Yjs 13.6.33, from the `d44bce01675cb95e601c945f9f7d491d6bd4870e` base. [Pinned source and browser instructions](https://github.com/2coolchampion/activity-logger/tree/c46d2adfb5820e8d1f950bfb03c0ae162f997cc2/agent-access/live-editing-prototype)

```sh
git fetch origin tag archive/live-editing-prototype
git worktree add --detach /tmp/activity-logger-live-proof refs/tags/archive/live-editing-prototype
cd /tmp/activity-logger-live-proof/agent-access/live-editing-prototype
npm ci
npm run exercise
```

The exercise starts a loopback Worker with a SQLite-backed Durable Object and two separate persistent Chromium profiles. The browser sends saved operations over HTTP. The revision room broadcasts a revision number and receivers fetch the latest snapshot. The Yjs room broadcasts encoded updates and pulls a snapshot after a revision gap. The exercise creates and removes temporary local storage, and the proof uses synthetic text throughout.

| Scenario | Revision notifications | Yjs shared note |
| --- | --- | --- |
| Overlap, with each client first to reconnect | First accepted edit stayed current. The losing profile kept both versions across reopen and a newer accepted edit. | Both profiles converged on text containing both inserts. One profile's formatted text, including a bold span beside an emoji, matched independent replays of the update bytes in both orders. |
| Two replacement intents for the same number | Kept **15 minutes** current and **20 minutes** recoverable. | Produced **25 minutes** in both profiles in the recorded run. |
| Retry and process restart | A drop before commit left revision zero. After a later commit with its reply dropped, the persistent profile and Worker process reopened and replay returned the exact original receipt at revision one. Both variants rejected reuse of that operation ID with changed text. | Same operation-level behavior. Replaying a duplicate Yjs update under a fresh operation ID also left the accepted revision unchanged. |
| Edit and delete in both orders | An accepted deletion kept the original ID retired and preserved a stale edit. When the edit won first, the stale deletion required reissue against the current revision. | Same behavior enforced by the room's revision and retirement rules for whole-note deletion. |
| Expired access | The existing socket closed with code 1008. Read, write and new socket requests from that profile were denied. | Same behavior under the same fixture access rules. |

## Local usage

The measured room ran four sequential accepted edits with both profiles connected. Values count actual application traffic and SQLite cursors inside this local run. HTTP and WebSocket bytes are application payloads. Storage allocation includes SQLite pages. The recorded Yjs byte sizes can vary with its generated client IDs.

| Counter for four saved edits | Revision notifications | Yjs updates |
| --- | ---: | ---: |
| Durable Object HTTP requests | 18 | 10 |
| WebSocket upgrades | 2 | 2 |
| WebSocket messages sent / received | 8 / 0 | 8 / 0 |
| HTTP request / response payload bytes | 617 / 2,101 | 789 / 2,163 |
| WebSocket payload bytes sent | 312 | 656 |
| SQLite rows read / written by measured cursors | 22 / 12 | 14 / 12 |
| Allocated SQLite bytes | 28,672 | 28,672 |
| Current CRDT state bytes, decoded | 0 | 157 |
| Operation receipt bytes, including recorded request | 1,243 | 1,415 |

The revision browser fetched a snapshot on notifications, including its own, in addition to fetching after its write acknowledgement. Coalescing hints or using the existing incremental feed can reduce those reads. The Yjs trial sends the binary update as Base64 and retains the submitted text on the HTTP write so the owner can recover a stale edit. These choices make the measurements specific to the two prototypes.

Cloudflare's Free plan currently includes 100,000 Durable Object requests, 13,000 GB-seconds and 100,000 SQLite rows written per day. Its request quota counts connection upgrades and applies a 20:1 ratio to incoming WebSocket messages. This trial sent edits over HTTP and used sockets only for delivery. Hosted quota use, instance duration, hibernation behavior and cold-start timing remain unmeasured. A private hosted run with quota observations is the next infrastructure proof if revision notifications move forward. The experiment ran entirely on loopback. [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [WebSocket hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

## Native and replay boundary

- Yjs updates offer convergence and duplicate handling, and `Y.Text` supports range formatting. The Yrs implementation aims for Yjs wire compatibility. Its listed Kotlin binding, `ykt`, had zero releases on GitHub at review time, and `yswift` describes its coverage as work in progress. Test the chosen versions with the same binary and formatting fixtures before relying on native portability. [Yjs updates](https://docs.yjs.dev/api/document-updates) · [Y.Text](https://docs.yjs.dev/api/shared-types/y.text) · [Yrs](https://github.com/y-crdt/y-crdt) · [Kotlin binding](https://github.com/y-crdt/ykt) · [Swift binding](https://github.com/y-crdt/yswift)
- Automerge publishes an Android AAR and a Kotlin artifact, alongside a separately versioned Swift package. The Swift text model documents Unicode scalar values. Activity Logger's note changes and style ranges use UTF-16 offsets. Prove an Android-to-Swift exchange with identical text, style spans and stable identities, including emoji and combining characters, if Automerge is considered. Automerge was evaluated from upstream documentation and release artifacts. [Android and Kotlin release](https://github.com/automerge/automerge-java/releases/tag/v0.0.9) · [Swift releases](https://github.com/automerge/automerge-swift/releases) · [Swift text model](https://automerge.org/automerge-swift/documentation/automerge/modelingdata/)
- The app records ordered reversible text mutations, timestamps, replay groups and formatting ranges. The room receipts retained the sending profile and client and server timestamps, and the browser checked one converged format span. Before adopting a live-editing protocol, verify on Android that edits survive app and device restarts, preserve formatting and detailed replay, and retain agent attribution from authenticated application identities. [Android note change](https://github.com/2coolchampion/activity-logger/blob/d44bce01675cb95e601c945f9f7d491d6bd4870e/app/src/main/java/io/github/twocoolchampion/activitylogger/NoteChange.kt) · [Native formatting](https://github.com/2coolchampion/activity-logger/blob/d44bce01675cb95e601c945f9f7d491d6bd4870e/app/src/main/java/io/github/twocoolchampion/activitylogger/NoteFormatting.kt) · [Agent provenance decision](https://github.com/2coolchampion/activity-logger/issues/5#issuecomment-7314711456)
