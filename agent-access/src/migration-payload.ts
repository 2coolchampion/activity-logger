export type MigrationPayloadRef = {
  operation_id?: string;
  migration_first_batch?: number | null;
  migration_last_batch?: number | null;
};

type Range = { session: string; first: number; last: number };
type Window = Range & { index: number };

// Each statement returns up to 16 fragments. Pack short windows together to
// reduce round trips while retaining the previous 256-row bound on batch results.
const windowSize = 16;
const windowsPerBatch = 64;
const fragmentsPerBatch = 256;

export async function* readMigrationBatchGroups<T>(
  db: D1Database, ranges: Range[], projection: 'request_body' | "json_extract(request_body, '$.part') AS part",
) {
  function* windows(): Generator<Window> {
    for (const [index, range] of ranges.entries()) {
      for (let first = range.first; first <= range.last; first += windowSize) {
        yield { index, session: range.session, first, last: Math.min(first + windowSize - 1, range.last) };
      }
    }
  }

  const read = async (group: Window[]) => {
    const results = await db.batch<T>(group.map(({ session, first, last }) =>
      db.prepare(`SELECT batch_number, ${projection} FROM staged_text_batches
        WHERE session_id = ? AND batch_number BETWEEN ? AND ? ORDER BY batch_number`).bind(session, first, last),
    ));
    return group.map((window, index) => {
      const result = results[index];
      if (!result) throw new Error('Migration payload batch is incomplete');
      return { ...window, rows: result.results };
    });
  };

  let group: Window[] = [];
  let fragments = 0;
  for (const window of windows()) {
    const length = window.last - window.first + 1;
    if (group.length === windowsPerBatch || fragments + length > fragmentsPerBatch) {
      yield await read(group);
      group = [];
      fragments = 0;
    }
    group.push(window);
    fragments += length;
  }
  if (group.length) yield await read(group);
}

async function readPartRanges(db: D1Database, ranges: Range[]) {
  const parts: string[][] = ranges.map(() => []);
  type Row = { batch_number: number; part: string | null };
  for await (const group of readMigrationBatchGroups<Row>(db, ranges, "json_extract(request_body, '$.part') AS part")) {
    for (const { index, first, last, rows } of group) {
      if (rows.length !== last - first + 1) throw new Error('Missing migration payload fragment');
      const target = parts[index];
      if (!target) throw new Error('Migration payload range is missing');
      for (const [offset, row] of rows.entries()) {
        if (row.batch_number !== first + offset || row.part === null) throw new Error('Invalid migration payload fragment');
        target.push(row.part);
      }
    }
  }
  return parts;
}

export async function readMigrationParts(db: D1Database, session: string, first: number, last: number) {
  const [parts] = await readPartRanges(db, [{ session, first, last }]);
  if (!parts) throw new Error('Migration payload range is missing');
  return parts;
}

export async function readMigrationPayloads(db: D1Database, rows: MigrationPayloadRef[]) {
  const migrations = rows.flatMap((row, index) =>
    row.operation_id === undefined || row.migration_first_batch == null || row.migration_last_batch == null ? [] : [{
      index, session: row.operation_id.slice(0, 36), first: row.migration_first_batch, last: row.migration_last_batch,
    }],
  );
  const parts = await readPartRanges(db, migrations);
  return new Map(migrations.map((migration, index) => {
    const fragments = parts[index];
    if (!fragments) throw new Error('Migration payload range is missing');
    return [migration.index, JSON.parse(fragments.join(''))];
  }));
}
