export type MigrationPayloadRef = {
  operation_id?: string;
  migration_first_batch?: number | null;
  migration_last_batch?: number | null;
};

export async function readMigrationParts(db: D1Database, session: string, first: number, last: number) {
  const parts: string[] = [];
  let previous = first - 1;
  while (previous < last) {
    const { results } = await db.prepare(`SELECT batch_number, json_extract(request_body, '$.part') AS part
      FROM staged_text_batches WHERE session_id = ? AND batch_number > ? AND batch_number <= ?
      ORDER BY batch_number LIMIT 16`)
      .bind(session, previous, last).all<{ batch_number: number; part: string | null }>();
    if (!results.length) throw new Error('Missing migration payload fragment');
    for (const row of results) {
      if (row.batch_number !== ++previous || row.part === null) throw new Error('Invalid migration payload fragment');
      parts.push(row.part);
    }
  }
  return parts;
}

export async function readMigrationPayload(db: D1Database, row: MigrationPayloadRef) {
  if (row.operation_id === undefined || row.migration_first_batch == null || row.migration_last_batch == null) return {};
  const session = row.operation_id.slice(0, 36);
  const parts = await readMigrationParts(db, session, row.migration_first_batch, row.migration_last_batch);
  return { migration: JSON.parse(parts.join('')) };
}
