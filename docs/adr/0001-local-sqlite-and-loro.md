# Keep the graph and text local

kolko v1 runs on one machine without cloud services or authentication. Node.js 22.18+ uses `node:sqlite` for the graph and FTS5 index in `kolko.db` and keeps attachment bytes in `blobs/`, both under `KOLKO_DATA_DIR`.

Each Entity has one Loro CRDT Text Stream through `packages/text-stream`. SQLite stores its snapshot, revision and plain text together so search can index edits without decoding snapshots.

The Git tag `archive/activity-logger-pre-pivot` preserves pre-pivot history.
