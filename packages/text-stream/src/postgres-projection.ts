import { Client, type ClientConfig, type QueryResultRow } from 'pg';
import {
  redactProjection, type ProjectedSpan, type TextStreamDocument, type TextStreamEngine,
} from './contract';

export interface DbQueryable {
  query<T extends QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
}

export async function withPostgres<T>(config: ClientConfig, run: (db: DbQueryable) => Promise<T>) {
  const client = new Client(config);
  try {
    await client.connect();
    return await run(client);
  } finally {
    await client.end();
  }
}

export async function ensureStep0ProjectionSchema(db: DbQueryable) {
  await db.query(`CREATE TABLE IF NOT EXISTS step0_text_streams (
    stream_id text PRIMARY KEY, engine text NOT NULL, revision bigint NOT NULL,
    plain_text text NOT NULL, snapshot_bytes bytea NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS step0_text_spans (
    stream_id text REFERENCES step0_text_streams(stream_id) ON DELETE CASCADE,
    span_id text, sort_order integer NOT NULL, start_utf16 integer NOT NULL, end_utf16 integer NOT NULL,
    start_unicode integer NOT NULL, end_unicode integer NOT NULL, is_secret boolean NOT NULL,
    label text NOT NULL, anchor_json jsonb NOT NULL, PRIMARY KEY (stream_id, span_id)
  )`);
}

export async function persistAcceptedState(
  db: DbQueryable, engine: TextStreamEngine, streamId: string, revision: number, doc: TextStreamDocument,
) {
  const { plainText, spans } = doc.project();
  const markers = spans.map((s, i) => ({
    span_id: s.spanId, sort_order: i, start_utf16: s.startUtf16, end_utf16: s.endUtf16,
    start_unicode: s.startUnicode, end_unicode: s.endUnicode, is_secret: s.isSecret,
    label: s.label, anchor_json: doc.anchor(s.spanId),
  }));
  // One statement keeps the text and its protection markers atomic even
  // when db is a Pool that may route successive queries to different clients.
  const result = await db.query(`WITH accepted AS (
    INSERT INTO step0_text_streams (stream_id, engine, revision, plain_text, snapshot_bytes)
    VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (stream_id) DO UPDATE SET revision=excluded.revision, plain_text=excluded.plain_text,
      snapshot_bytes=excluded.snapshot_bytes, updated_at=now()
    WHERE step0_text_streams.engine=excluded.engine AND step0_text_streams.revision <= excluded.revision
    RETURNING stream_id
  ), markers AS (
    SELECT * FROM jsonb_to_recordset($6::jsonb) AS m(span_id text, sort_order int, start_utf16 int,
      end_utf16 int, start_unicode int, end_unicode int, is_secret boolean, label text, anchor_json jsonb)
  ), removed AS (
    DELETE FROM step0_text_spans s USING accepted a WHERE s.stream_id=a.stream_id
      AND NOT EXISTS (SELECT 1 FROM markers m WHERE m.span_id=s.span_id)
  ), written AS (
    INSERT INTO step0_text_spans (stream_id, span_id, sort_order, start_utf16, end_utf16,
      start_unicode, end_unicode, is_secret, label, anchor_json)
    SELECT a.stream_id, m.* FROM accepted a CROSS JOIN markers m
    ON CONFLICT (stream_id, span_id) DO UPDATE SET sort_order=excluded.sort_order,
      start_utf16=excluded.start_utf16, end_utf16=excluded.end_utf16,
      start_unicode=excluded.start_unicode, end_unicode=excluded.end_unicode,
      is_secret=excluded.is_secret, label=excluded.label, anchor_json=excluded.anchor_json
  ) SELECT stream_id FROM accepted`,
  [streamId, engine.name, revision, plainText, doc.exportSnapshot(), JSON.stringify(markers)]);
  if (!result.rows.length) throw new Error('Stale revision or wrong engine');
}

export async function rebuildProjectionFromStoredSnapshot(db: DbQueryable, engine: TextStreamEngine, streamId: string) {
  const { rows: [row] } = await db.query<{ snapshot_bytes: Uint8Array; revision: string }>(
    'SELECT snapshot_bytes, revision FROM step0_text_streams WHERE stream_id=$1 AND engine=$2',
    [streamId, engine.name]);
  if (!row) throw new Error('Missing stream or wrong engine');
  const doc = engine.create(row.snapshot_bytes);
  try { await persistAcceptedState(db, engine, streamId, Number(row.revision), doc); }
  finally { doc.dispose(); }
}

export async function readProjectedStream(
  db: DbQueryable, streamId: string, { authorizedForSecrets } = { authorizedForSecrets: false },
) {
  const { rows } = await db.query<ProjectedSpan & { plainText: string; revision: string }>(
    `SELECT t.plain_text AS "plainText", t.revision, s.span_id AS "spanId",
      s.start_utf16 AS "startUtf16", s.end_utf16 AS "endUtf16",
      s.start_unicode AS "startUnicode", s.end_unicode AS "endUnicode",
      s.is_secret AS "isSecret", s.label
    FROM step0_text_streams t LEFT JOIN step0_text_spans s USING (stream_id)
    WHERE t.stream_id=$1 ORDER BY s.start_utf16, s.end_utf16, s.span_id COLLATE "C"`, [streamId]);
  if (!rows[0]) return null;
  const { plainText, revision } = rows[0];
  const spans = rows.flatMap(({ spanId, startUtf16, endUtf16, startUnicode, endUnicode, isSecret, label }) =>
    spanId === null ? [] : [{ spanId, startUtf16, endUtf16, startUnicode, endUnicode, isSecret, label }]);
  const projection = { plainText, spans };
  return { revision: Number(revision), ...(authorizedForSecrets === true ? projection : redactProjection(projection)) };
}
