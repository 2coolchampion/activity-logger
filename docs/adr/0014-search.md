# Layer hybrid search over immediate local results

Keep Phase 1 keystrokes independent of network latency. In Phase 2, debounce server searches and combine Postgres full-text and `pgvector` rankings through reciprocal rank fusion. Target Workers AI `@cf/google/embeddinggemma-2` with `halfvec(512)` subject to Croatian, English and visual recall checks, retaining `@cf/baai/bge-m3` as the text fallback. [#90](https://github.com/2coolchampion/activity-logger/issues/90)

Ingest through idempotent actions with provenance and preserve originals. Keep conversations as ordered turns and asynchronously extract linked atomic Entities so chat filler does not dominate results. Embed compressed image derivatives and Whisper transcripts to bound memory, and extract `#visual-meta` once per image for offline filtering. A browser vector index remains optional in Phase 3. [#83](https://github.com/2coolchampion/activity-logger/issues/83)
