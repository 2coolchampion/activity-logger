# Staged sync scale rehearsal

> **Historical rehearsal.** Milestones 1–3 shipped and Wayfinder #2 is closed. Use the current guides for app behavior, agent access, and deployment. [App guide](../../README.md) · [Agent access guide](../../agent-access/README.md) · [Wayfinder #2](https://github.com/2coolchampion/activity-logger/issues/2)

This rehearsal measured the disposable staging Worker with generated notes for the real-journal rollout gate. The commands below apply to the archived source at `5c64a93`. [Rollout gate](https://github.com/2coolchampion/activity-logger/issues/15) · [Historical scale test](https://github.com/2coolchampion/activity-logger/blob/5c64a9334cf91e566936afc163a3d2a70319498d/agent-access/test/staging-scale.mjs)

```sh
cd agent-access
npm ci
node --test test/staging-scale.mjs
STAGE_SCALE_SIZES=16,256,743,744,1024 node --test test/staging-scale.mjs
```

The default cases generate 16, 256, and 1,024 note identities. Each includes varied current text, Unicode, a cleared saved note, and one deleted identity. The larger cases include one note with three 448 KiB revisions and 2,294,135 bytes of serialized history. Each case checks the verified stage checkpoint, exact active snapshot payloads and retired identities, and ordered catch-up after live edits. The 256-identity case drops an acknowledgement after the Worker commits the upload batch. It retries the same request, verifies its prefix checkpoint, and resumes at the following batch. The feed reads up to 100 changes at a time and checks the final cursor with an empty follow-up page.

## Baseline measurement

The harness reports JSON diagnostics per case. Text, history, and HTTP body sizes use UTF-8 bytes. The HTTP counters count delivered replies and report the dropped acknowledgement separately. Phase times sum loopback request and response body reads, excluding fixture startup. The test entry point counts each D1 batch and each executed standalone statement as one binding call. It also reports the total SQL statements within those calls.

One local replay on Node 24.22.3 and Wrangler 4.169.1 produced the following measurements. Upload time covers successful first-attempt batch responses. All time values are rounded to the nearest millisecond.

| Identities | Active text (bytes) | Staged payload (bytes) | Upload batches | Upload time (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 16 | 20,169 | 54,888 | 17 | 192 |
| 256 | 852,442 | 3,629,092 | 425 | 3,541 |
| 743 | 1,611,566 | 5,291,398 | 912 | 11,735 |
| 744 | 1,612,746 | 5,300,980 | 913 | 10,080 |
| 1,024 | 2,049,009 | 6,260,308 | 1,193 | 12,482 |

The 256-identity case dropped the committed reply for batch 213. That attempt took 56 ms. Its retry and prefix-checkpoint read took 199 ms combined. The fixture then resumed the remaining batches and verified the final checkpoint.

| Identities | Verify (ms / calls) | Activate (ms / calls) | Snapshot (ms / calls) | Snapshot (bytes) | Feed pages | Feed (ms / max calls per page) | Largest feed page (bytes) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 16 | 12 / 3 | 19 / 9 | 16 / 4 | 66,546 | 1 | 10 / 4 | 68,927 |
| 256 | 58 / 4 | 91 / 10 | 144 / 20 | 4,488,140 | 2 | 89 / 10 | 3,731,264 |
| 743 | 150 / 6 | 234 / 12 | 308 / 50 | 6,947,163 | 2 | 109 / 10 | 3,731,264 |
| 744 | 306 / 6 | 178 / 12 | 277 / 51 | 6,951,076 | 2 | 110 / 10 | 3,731,264 |
| 1,024 | 128 / 7 | 227 / 13 | 446 / 68 | 8,364,305 | 2 | 129 / 10 | 3,731,264 |

The 1,024-identity run batched 1,038 SQL statements into 68 D1 calls for the initial snapshot. The snapshot after applying the feed used the same call count and returned 8,383,777 bytes.

A separate rejection case stages a 524,289-byte current note in 65 batches. It can read back the matching private staging checkpoint. Activation returns HTTP 409 and the ordinary snapshot route returns HTTP 404, leaving the staged payload private.

## Snapshot batching results

The same generated corpus made fewer D1 binding calls after [packing short fragment windows into batches](https://github.com/2coolchampion/activity-logger/issues/48). Each batch accepts up to 64 statements and keeps the existing ceiling of 256 fragment rows per batch and 16 per statement. Fragments and the matching snapshot cursor retain their existing wire format.

| Generated identities | Initial snapshot before / after | Snapshot after feed catch-up before / after |
| ---: | ---: | ---: |
| 744 | 51 / 15 | 51 / 15 |
| 1,024 | 68 / 20 | 68 / 20 |

The rehearsal asserts that both snapshots at these sizes use at most 25 calls. The number of D1 calls depends on the number and length of fragment windows, so these results apply to the generated corpus. Local Wrangler completed both baseline runs without enforcing the hosted allowance. Verify hosted enforcement separately.

## Limits to verify before release

Cloudflare documents 50 D1 calls per Worker invocation on Free and 1,000 on Paid. A D1 batch counts as one call for this limit. Other D1 ceilings include 2,000,000 bytes for a single string, blob, or row, 50 MB for a query result, and a 30-second limit on a batch. Workers also have CPU limits and a 128 MB per-isolate memory ceiling. Collect hosted CPU, memory, and response timings separately in a disposable deployment. [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

Select a release budget using note and retired-identity counts, current text and serialized history sizes, fragment-window counts, and the largest expected snapshot and feed response. Rehearse on the intended Worker plan and a disposable Android install. Measure the device's memory while parsing and applying the snapshot, the time to last byte, and reconnect behavior near its five-second read timeout. A per-note text limit alone leaves the whole-journal snapshot and verification cost unconstrained. [Historical Android fixture sync client](https://github.com/2coolchampion/activity-logger/blob/5c64a9334cf91e566936afc163a3d2a70319498d/app/src/main/java/io/github/twocoolchampion/activitylogger/FixtureSyncClient.kt)
