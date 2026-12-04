# Live text editing proof

[Experiment issue #10](https://github.com/2coolchampion/activity-logger/issues/10) · [Conflict-safe baseline](https://github.com/2coolchampion/activity-logger/issues/7)

The first synced-text release uses revision conflicts and owner recovery. This experiment asks whether live notifications improve catch-up without changing those semantics, and whether a shared-note CRDT does enough extra to justify its storage and native replay work.

## Experiment plan

Run a disposable loopback Worker with a SQLite-backed Durable Object, fictional notes, and two independent client contexts. Compare accepted-revision notifications with Yjs updates. Exercise overlapping edits, reconnect order, retries, interruption before acknowledgement, room restart, Unicode, edit against deletion, and access expiry. Capture message counts, application payload bytes and local storage footprint separately from hosted metering.

The implementation lives on the [throwaway experiment branch](https://github.com/2coolchampion/activity-logger/tree/spike/10-live-editing-prototype). This record will gain the reproducible evidence, technical limits and recommendation after the scenarios run. A separate verified Android integration and measured Cloudflare deployment would be required before adopting either live variant.
