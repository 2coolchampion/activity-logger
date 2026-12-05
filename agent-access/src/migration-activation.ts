import { acceptedWrites } from './migration-accepted-writes';
import type { Checkpoint, StageNote } from './staging-protocol';

export type Activation = Checkpoint & { session_id: string; cursor: string; active: number };

export function selectActivation(db: D1Database, journal: string) {
  return db.prepare(`SELECT session_id, through_batch AS through, through_event AS sequence, manifest, cursor, active
    FROM migration_fixture_activation WHERE journal = ?`).bind(journal);
}

export function activationState(activation: Activation | null, session: string) {
  if (!activation || activation.session_id !== session) return { state: 'staged' };
  return {
    state: activation.active ? 'active' : 'prepared',
    through: activation.through,
    sequence: activation.sequence,
    manifest: activation.manifest,
    cursor: activation.active ? activation.cursor : null,
  };
}

export function sameCheckpoint(a: Checkpoint, b: Checkpoint) {
  return a.through === b.through && a.sequence === b.sequence && a.manifest === b.manifest;
}

export async function sealActivation(
  db: D1Database, journal: string, session: string,
  stage: { checkpoint: Checkpoint; generation: number; notes: StageNote[] },
  releaseAuthorization?: { credentialHash: string; owner: string },
) {
  // Any staged insert, update or deletion since the proof read invalidates its generation.
  // The installation and inactive journal must still exist when a release seal commits.
  const emptyJournal = `NOT EXISTS (SELECT 1 FROM operations WHERE journal = ?1)
    AND NOT EXISTS (SELECT 1 FROM fixture_feed_floor WHERE journal = ?1)
    AND NOT EXISTS (SELECT 1 FROM retired_notes WHERE journal = ?1)
    AND NOT EXISTS (SELECT 1 FROM migration_fixture_finishes WHERE session_id = ?2)
    AND NOT EXISTS (SELECT 1 FROM synced_fixture_journals WHERE journal = ?1 AND active = 1)`;
  const authorized = releaseAuthorization ? `AND EXISTS (
    SELECT 1 FROM release_stage_installations i JOIN synced_fixture_journals j USING (journal)
    WHERE i.journal = ?1 AND i.session_id = ?2 AND i.credential_hash = ?8 AND i.owner = ?9 AND j.active = 0
  )` : '';
  const { through, sequence, manifest } = stage.checkpoint;
  const cursor = crypto.randomUUID();
  await db.batch([
    db.prepare(`INSERT INTO migration_fixture_activation (journal, session_id, through_batch, through_event, manifest, cursor)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6
      WHERE coalesce((SELECT generation FROM staged_text_versions WHERE session_id = ?2), 0) = ?7
        AND ${emptyJournal} ${authorized}
      ON CONFLICT (journal) DO NOTHING`)
      .bind(journal, session, through, sequence, manifest, cursor, stage.generation,
        ...(releaseAuthorization ? [releaseAuthorization.credentialHash, releaseAuthorization.owner] : [])),
    ...stage.notes.map((note) => db.prepare(`INSERT INTO migration_activation_notes
      (session_id, note_id, event_number, first_batch, last_batch, text, created_at_ms, edited_at_ms, capture_zone)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
      WHERE EXISTS (SELECT 1 FROM migration_fixture_activation WHERE session_id = ?1 AND cursor = ?10)`)
      .bind(session, note.id, note.sequence, note.first, note.last, note.text, note.created, note.edited, note.zone, cursor)),
  ]);
}

export async function promoteActivation(db: D1Database, journal: string, session: string) {
  // A second request may have completed promotion, or the owner may have rolled it back,
  // while this request was waiting for the separate NOTES database.
  const prepared = `a.journal = ?1 AND a.session_id = ?2 AND a.active = 0 AND NOT EXISTS (
    SELECT 1 FROM migration_fixture_finishes WHERE session_id = a.session_id
  )`;
  await db.batch([
    db.prepare(acceptedWrites(`SELECT n.* FROM migration_activation_notes n
      JOIN migration_fixture_activation a ON a.session_id = n.session_id
      WHERE ${prepared}`)).bind(journal, session),
    db.prepare(`DELETE FROM migration_activation_notes WHERE session_id IN (
      SELECT a.session_id FROM migration_fixture_activation a WHERE ${prepared}
    )`).bind(journal, session),
    db.prepare(`INSERT INTO fixture_feed_floor (journal, sequence, cursor)
      SELECT a.journal, coalesce((SELECT max(sequence) FROM operations WHERE journal = a.journal), 0), a.cursor
      FROM migration_fixture_activation a WHERE ${prepared}`).bind(journal, session),
    db.prepare(`DELETE FROM fixture_feed WHERE journal = ?1 AND EXISTS (
      SELECT 1 FROM migration_fixture_activation a WHERE ${prepared}
    )`).bind(journal, session),
    db.prepare(`INSERT INTO synced_fixture_journals (journal, active)
      SELECT a.journal, 1 FROM migration_fixture_activation a WHERE ${prepared}
      ON CONFLICT (journal) DO UPDATE SET active = 1`).bind(journal, session),
    db.prepare(`UPDATE migration_fixture_activation AS a SET active = 1 WHERE ${prepared}`).bind(journal, session),
  ]);
}
