# Keep the graph and text local

kolko v1 runs on one machine without requiring cloud services or authentication. Node.js 26 LTS (see [`.node-version`](../../.node-version)) uses `node:sqlite` for the graph and FTS5 index in `kolko.db` and keeps attachment bytes in `blobs/`, both under `KOLKO_DATA_DIR`.

Each Entity owns one [Text Document](../../packages/core/src/text/loro-adapter.ts). The server checks the expected revision when supplied. A text edit writes the Loro snapshot, plain text and revision to `entity_text` and refreshes `entities_fts` in the same transaction. Search matches titles and plain text in the index without decoding snapshots.

The personal workspace and seeded sandbox use separate directories. Optional backups use SQLite's `VACUUM INTO` to capture committed writes in the WAL, then copy attachments alongside the snapshot. Only an explicitly configured rclone remote sends backups off the machine.
