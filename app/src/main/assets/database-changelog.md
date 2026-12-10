## 2026-12-07 · Database v5 · Agent note editing, conflict recovery, and labeled edit replay · Drive backups v1 and v2

Database v5 adds nullable per-change author provenance columns to `note_changes`: `author_label` (owner-assigned connection or device label when known), `author_client` (verified authenticated client or harness name), and `author_connection` (verified OAuth connection ID). Existing v1–v4 journals upgrade in place via `ALTER TABLE note_changes ADD COLUMN`, leaving all prior local typing rows with `NULL` author provenance and preserving every note, recording, and edit history row.

When cloud sync pulls an accepted agent edit for an existing note from `/v1/journal-staging/sessions/<session>/changes?after=<cursor>`, Android preserves the note's original creation provenance (`created_by_*`) and all detailed local typing rows in `note_changes`, updates `text_logs.text`, `updated_at`, and `synced_revision`, and appends one labeled `note_changes` action carrying the agent's author provenance without echoing the edit back into `migration_stage_events`. Local edits after a pulled revision carry their known `baseRevision` on `live-batches` so concurrent offline Android edits and agent edits are detected and both versions stay recoverable via `migration_stage_conflicts` and `migration_stage_pulled_conflicts`.

Current Drive v2 backups restore note text, formatting, audio, and the full sequence of recorded text edits for replay. The archive omits agent or phone creation provenance and per-change author attribution. They remain part of the local journal and cloud sync metadata, so those fields are empty on restored notes and edits. Drive v1 backups remain restorable. They restore notes and recordings with a save-time baseline for note history.

## 2026-12-07 · Database v4 · Agent note creation provenance and pull sync · Drive backups v1 and v2

Database v4 adds nullable creation-provenance and cloud-revision columns to `text_logs`: `created_by_label` (owner-assigned connection or device label when known), `created_by_client` (verified authenticated client or harness name), `created_by_connection` (verified OAuth connection ID), `accepted_at_ms` (server acceptance time in Unix milliseconds, kept distinct from local note creation time `started_at`), and `synced_revision` (integer count of accepted cloud writes for that note). Existing v3 journals upgrade in place via `ALTER TABLE text_logs ADD COLUMN`, leaving all phone-created notes with `NULL` provenance values and preserving every note, recording, and edit history row.

When cloud sync is active, Android pulls accepted remote changes from `/v1/journal-staging/sessions/<session>/changes?after=<cursor>`, inserts new agent-created notes with an initial `note_changes` entry without echoing them back into `migration_stage_events`, and advances the stored opaque feed cursor in the same SQLite transaction.

Drive v2 restores note text, formatting, audio, and edit history for replay. Creation provenance, server acceptance time, and cloud revision remain local and cloud sync metadata. Both Drive formats omit these fields, so restoring either v1 or v2 leaves them empty.

Worker migration 0011 adds the matching nullable provenance columns (`created_by_connection`, `created_by_client`, `created_by_label`, `source_created_at_ms`) to `operations` in `RELEASE_SYNC` D1 alongside existing `accepted_at_ms` without altering prior rows.

## 2026-12-05 · Database v3 · Release sync and return to local use · Drive backups v1 and v2

In the normal-journal rehearsal the existing SQLite outbox keeps the exact pending live fragment until the Worker acknowledges it. Rejected saves retain their text for recovery. A cancellation or return-to-local request survives restart. Android reconciles the recorded receipt, verifies its local journal, and switches off cloud writes in the same SQLite transaction. Batch and event numbers count progress, and cloud revisions count accepted writes for a note. The accepted cursor is opaque. Saved notes, recordings, and Drive backups continue to use their existing storage and timestamp units.

Release Worker migration 0010 retains the journal, session, and hashed owner and installation credential for a cancelled stage receipt. The unsealed stage fragments and active installation record are removed so the owner can start a fresh setup. Return to local use preserves existing cloud history and fences access at the last committed batch and accepted feed cursor.

## 2026-12-05 · Database v3 · Verified release activation rehearsal · Drive backups v1 and v2

The normal-journal rehearsal uses the existing SQLite activation row for explicit owner consent to a verified private stage. The row records the batch and event positions and manifest, then stores the Worker’s opaque activation cursor after an accepted reply or status reconciliation. Later saves remain in the SQLite outbox awaiting sync. Batch and event positions count progress and have no timestamp meaning. Regular journal storage and Drive v1 and v2 backup and restore behavior are unchanged.

The release rehearsal records the exact accepted snapshot, retired note identities and matching cursor in the existing journal tables. Worker NOTES migration 0002 gives existing journals a `suspended` value of 0 for open selected-copy publication and reads. Confirmed activation sets it to 1, and it remains 1 after returning to local use. Stored copies remain available for owner cleanup.

## 2026-12-05 · Database v3 · Private first-phone staging rehearsal · Drive backups v1 and v2

The normal-journal rehearsal uses the existing SQLite migration-stage outbox tables to save a private session, batch position, immutable pending payload, and subsequent note and deletion events. The default configuration uses the regular journal path. Note and recording metadata retain their previous storage and units. Drive v1 and v2 preserve their existing read, backup and restore behavior. Batch and event positions count progress and have no timestamp meaning.

The release rehearsal Worker migration 0009 adds owner-approved installation and request records. Pending approval expiry is in Unix milliseconds. Credentials and approvals are represented by hashes. Only the configured inactive release journal can receive private stage fragments.

## 2026-12-04 · Database v3 · Disposable replacement enrollment · Drive backups v1 and v2

The replacement fixture stores its enrollment and accepted text in a private SQLite cache. After the owner confirms the journal, Android verifies the snapshot and applies changes from its opaque checkpoint before committing the cache. Restart reopens the verified cache and continues from its committed cursor. Note timestamps retain their Unix millisecond meaning and capture zone. Older activated journals may lack a recorded cloud acceptance time. Revision numbers count accepted writes for a note, and the checkpoint has no timestamp or local sequence meaning. The outbox persists local text saves and UTF-16 fragment offsets until sync acknowledges them. Trash stays local until permanent deletion, and a cloud deletion can retain the trashed text for recovery. If a newer cloud revision prevents permanent deletion, the app remembers that revision until the owner dismisses the notice. The original journal and Drive backup formats v1 and v2 keep their existing storage.

The old fixture phone records the accepted cloud revision when a stale local write conflicts. It keeps the original edit in recovery and continues through its queue. Existing deletion receipts keep their stored revision and rollback verification. Conflict revisions count accepted cloud writes, independently of local timestamps and migration batch numbers.

## 2026-12-05 · Database v3 · Disposable sync Worker migration 0008 · Drive backups v1 and v2

The disposable Worker records the owner's device removal on the original or replacement enrollment in Unix milliseconds. Existing enrollments start with no removal time. Removal times record access decisions and carry no journal-edit or revision meaning. Retained enrollment and stream identities keep accepted history and old approval outcomes available to the fixture. The original Android fixture records confirmed device removal in its existing SQLite sync state and keeps its notes, unsent work, and recovery text. Existing journals and Drive backup formats v1 and v2 keep their storage.

## 2026-12-04 · Database v3 · Enrolled fixture Drive recovery · Drive backups v1 and v2

An enrolled fixture stores a verified Drive generation in its own local database and recordings directory. Timestamps remain milliseconds and retain their original capture time zone. The ordinary empty-journal restore still validates downloaded files and checks eligibility again before it commits.

The accepted cloud journal determines which IDs are active or retired. Backup-only IDs remain unverified. Older text and audio stay in the local recovery copy, with the original v1 save-time baseline or v2 history and formatting.

The joined fixture records the accepted cloud cursor, note revisions, and retired identities in the same SQLite commit as the verified live cache. The cursor is an opaque Worker reference and revisions count accepted changes. Local saves enter the fixture outbox separately from this accepted baseline. The prior SQLite copy stays in its own directory. Ordinary journals and Drive v1/v2 retain their existing formats.

## 2026-12-04 · Database v3 · Disposable sync Worker migration 0005 · Drive backups v1 and v2

The disposable Android staging journal records the owner-confirmed batch and event numbers and the SHA-256 manifest in SQLite before asking the Worker to activate. A pending confirmation survives restart. The accepted feed cursor is an opaque Worker checkpoint for the verified snapshot. It carries no timestamp or local event number. An edit saved after the checkpoint stays in the same local outbox and can be acknowledged by the active fixture only after reconciliation. If a cloud ID is already retired, the outbox records the deletion revision and preserves the local edit for recovery. A revision counts accepted writes to that fixture ID.

The staging fixture puts its private batches and accepted journal tables in one D1 database. Migration 0005 preserves private batch records and their progress and adds the sealed intent and accepted note representation. Accepted revisions reference the exact immutable batch fragments so long histories stay readable. An accepted note retains its stored creation and update times in Unix milliseconds, capture zone, current formatting, and ordered history. A legacy save time remains distinct from an edit time. The separate legacy selected-copy database closes publication and agent reads before promotion, and the stored copies remain available for owner cleanup. The ordinary Android journal remains at database v3 and Drive backup and restore continue to use formats v1 and v2.

## 2026-12-04 · Database v3 · Disposable sync Worker migration 0006 · Drive backups v1 and v2

The disposable Android staging journal preserves a pause or an owner-confirmed cancellation or rollback request in SQLite across restarts. The journal continues saving while a request is pending. After confirming cancellation, Android clears only its private staging queue. After rollback, Android records the last committed fixture batch number, the last local event number, the accepted feed cursor, and a SHA-256 local checkpoint. It verifies the saved text and edit histories against the local operation history and keeps outstanding work and recovery text. The recorded numbers and cursor identify fixture progress and carry no timestamp.

The disposable staging Worker records cancellation and rollback outcomes by private stage identity. A committed cancellation removes that stage’s batches while preserving other stages. Rollback closes access to the accepted fixture journal and retains its immutable fragments and operation outcomes for reconciliation. Existing SQLite and D1 fixture storage upgrade in place. The ordinary Android journal remains at database v3 and Drive backup and restore continue to use formats v1 and v2.

## 2026-12-04 · Database v3 · Synthetic sync database v3 · Drive backups v1 and v2

The Android synthetic sync checkpoint records the last sync version the fixture Worker rejected. The version is a protocol number, independent of note revisions and timestamps. The synthetic v1 and v2 databases upgrade in place, keeping accepted notes, pending writes, recovery entries, and the feed checkpoint. A compatible response clears the saved rejection. The synthetic database stays outside Drive backup and restore, and ordinary journal storage still uses v3 with Drive backup formats v1 and v2.

## 2026-12-04 · Database v3 · Disposable staging protocol v1 · Drive backups v1 and v2

The staged-upload fixture keeps one app-private journal and its private staging session across Android restarts. Its SQLite outbox records saved text and later edits and deletions in the same transactions as the local journal changes. Event and batch numbers count work within a stage. Payload offsets count UTF-16 code units. Saved note timestamps keep their existing Unix millisecond meaning and capture time zone. Verification compares the exact saved text, metadata, ordered history, and staged deletions at a named checkpoint. The ordinary journal database remains v3, and Drive backups and restore use formats v1 and v2.

## 2026-12-04 · Database v3 · Disposable sync Worker migration 0004 · Drive backups v1 and v2

The disposable query fixture stores a 30-day text grant for one authenticated connection. Approval, expiry, and revocation use Unix milliseconds. A query started with a grant retains that grant ID and stops serving the result after expiry or revocation. Existing queries keep their one-run approvals. The fixture cutover suspends legacy selected-copy publication and agent reads while preserving the stored copies for owner cleanup. Grant times record access decisions and cannot be compared to journal edit times. Android journal storage and Drive restore continue to use database v3 and backup formats v1 and v2.

## 2026-12-03 · Database v3 · Synthetic sync database v2 · Drive backups v1 and v2

Synthetic sync records retired note IDs and their deletion revisions in its private database. A deletion revision counts as one accepted write to that note. These revisions are sequence numbers and cannot be compared to journal timestamps. When a pending edit reaches a deleted outcome, the saved text moves to the existing recovery storage in the same transaction. The synthetic v1 database upgrades in place and preserves its cache, queued requests, prior conflicts, and feed checkpoint for the first fixture origin. Other origins use separate synthetic SQLite files. Switching origins keeps each fixture's accepted state and recovery text with that origin. A full fixture refresh replaces the accepted cache and saves a matching checkpoint while keeping pending requests and recovery entries. The fixture Worker adds a compactable feed with a retention checkpoint and keeps retired IDs and operation outcomes. Ordinary journal database v3 and Drive restore continue to support backup generations v1 and v2.

## 2026-12-03 · Database v3 · Disposable sync Worker migration 0003 · Drive backups v1 and v2

The disposable query fixture records creation and last recorded content-edit times in Unix milliseconds and keeps the capture time zone on accepted revisions. The optional synthetic operation time is stored in Unix milliseconds for intent retries. Existing fixture revisions keep unknown timestamps empty. An activation manifest controls visibility, and approved queries keep an ordered list of revision references until they expire. Approved queries stop returning a deleted note, including through references issued before deletion. Fixture expiration times are also Unix milliseconds. Activity Logger's Android SQLite formats and Drive restore continue to use database v3 and backup formats v1 and v2. The fixture timestamps and reference rows are separate from phone journal history and Drive backups.

## 2026-12-03 · Database v3 · Drive backups v1 and v2

The local migration preview reads saved text and its edit history from one SQLite checkpoint in a disposable fixture journal. It keeps stable note IDs, cleared saved notes, current formatting and UTF-16 ranges, ordered edit groups, millisecond timestamps, legacy save-time meaning, and the capture time zone. Drafts, Trash, and recordings stay in the fixture journal outside the text preview. A fresh preview reads a new checkpoint. Discarding drops the in-memory preview.

The journal schema and Drive formats are unchanged. Fixture storage uses the same validated restore as Google Drive. Format v1 provides a plain-text baseline at the recorded legacy save time. Earlier edits and formatting are unavailable in v1. Format v2 preserves recorded text edits and current formatting. Both versions can restore playable audio. Neither format records cloud migration state.

## 2026-12-02 · Database v3 · Synthetic sync database v1 · Drive backups v1 and v2

The opt-in synthetic sync preview creates a separate SQLite database on first use. Stable note and operation IDs, accepted revisions, pending text and its original request, conflict versions, and a change-feed checkpoint live there. Revisions count accepted writes to that fixture note. The checkpoint is an opaque service value. Neither field is a timestamp or comparable to journal edit times. The preview creates an empty fixture on upgrade and keeps its files outside Drive backup and restore. The ordinary journal stays on database v3 and still restores backup generations v1 and v2.

## 2026-12-01 · Database v3 · Drive backups v1 and v2

Activity Logger 0.6.0 can copy the saved text of selected notes to the shared-notes service. The copy keeps the local ID with a `phone-` prefix, the capture time zone, and millisecond creation and edit timestamps. Older notes with only a recorded save timestamp keep that value as a legacy save time. Journal backup and restore use the local data, and sharing a restored note requires selecting it again.

## 2026-11-24 · Database v3 · Drive backups v1 and v2

Activity Logger 0.5.2 checks the local journal before downloading a Drive backup and rechecks before activating it. Restore stages one copy of the audio, verifies that Android can open an audio track, and reads note edits from staged files. Existing journals and Drive generations use the same formats. Fields, units, and history semantics follow the entries below.

## 2026-11-23 · Database v3 · Drive backup v2

Text history starts when this version is installed on a device. The date above identifies the schema change. A phone can upgrade or restore an older note on a later date.

Each note keeps its original ID, creation time and capture time zone. Existing notes begin with a baseline containing their full saved text and its recorded save time. A baseline means “this text was available.” Earlier composing times, pauses and deletions are unknown.

New edits record the phone’s time when its editor reports a text change. A keyboard may deliver several letters at once, for example when pasting or accepting a suggestion. Formatting is stored with the current note. Reading, closing and formatting a note leave its content-edit time alone.

## Understanding a writing burst

The default pause is three seconds. Consecutive changes of the same kind within the interval form a burst. Reaching the interval starts a new burst on the next change. Inserting, deleting or replacing text begins a separate burst when the kind changes. A burst ends at its last text change, including when the phone is locked or the app is closed during the pause.

In the database, note_changes stores one row per recorded change. Within a note, sequence gives replay order. group_id is the sequence of the first change in the burst. at_ms is the input time in Unix milliseconds. kind identifies a baseline, insertion, deletion or replacement. offset is a zero-based UTF-16 position in the preceding text. Apply the change by replacing removed at that position with inserted. A baseline starts the replay from an empty string. gap_ms records the configured pause interval at that edit. It is empty for a baseline. In text_logs, legacy_updated_at marks an updated_at value inherited from the older save behavior. The latest formatting is stored in format_json. Each entry in its JSON array is [style, start, end], with a zero-based UTF-16 start and exclusive end. The style codes are h1, h2, b, i, u and s. An empty formatting string represents plain text.

To compare candidate intervals, use individual changes in sequence order. Exclude baselines, subtract adjacent input times within each note and count how many typing bursts each interval would produce. Keep insertions, deletions and replacements distinct. Device clock adjustments can affect elapsed times.

## Reading a Drive backup

Open a generation manifest in the backup folder and check format_version. In v2, each text entry’s payload references its current UTF-8 text file and is null for a cleared note. formatting references its current style file when present. Follow edit_chunks in order. Each reference names a Drive object by drive_id and includes byte_count and sha256 for verification. The same object can appear in more than one backup generation.

Each edit chunk contains up to 512 changes and 8 MiB, with one JSON object per line. Read sequence, group_id, at_ms, kind, offset_utf16, removed, inserted and gap_ms. The offset counts UTF-16 code units. The recorded interval is in milliseconds. A legacy baseline has kind “baseline” and a null interval. For the end time of a burst use at_ms on its last sequence. Reading a single generation provides the history of its included notes through that snapshot.

## 2026-11-18 · Database v2 · Drive backup v1

Text notes first appeared in database v2. A note stored its current plain text, creation time, capture time zone and most recent save time. Reopening a note and pressing Done could refresh that save time even when the wording stayed the same. Each Drive backup generation preserved the text available when it was backed up.

Restoring a v1 generation in the newer app creates a baseline from its saved text. The original Drive generation remains available for future restores. Two older generations can show different wording, but the time spent writing between them is unknown.

## 2026-11-18 · Database v1

The initial database stored voice recordings and their capture metadata. Text-note records began with database v2.
