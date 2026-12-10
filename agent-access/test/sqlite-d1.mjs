import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function openSqliteD1() {
  const db = new DatabaseSync(':memory:');
  const totalChanges = db.prepare('SELECT total_changes() AS count');

  function prepare(sql, values = []) {
    function execute() {
      const before = totalChanges.get().count;
      const results = db.prepare(sql).all(...values).map((row) => ({ ...row }));
      // D1 counts changes made by triggers as well as the statement itself.
      return { success: true, results, meta: { changes: totalChanges.get().count - before } };
    }

    return {
      bind: (...bindings) => prepare(sql, bindings),
      async first(column) {
        const [row] = execute().results;
        if (!row) return null;
        if (column === undefined) return row;
        if (!Object.hasOwn(row, column)) throw new Error(`Column not found: ${column}`);
        return row[column];
      },
      all: async () => execute(),
      run: async () => execute(),
      execute,
    };
  }

  return {
    prepare,
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    migrate(directory, { after = 0, through = Infinity } = {}) {
      const applied = [];
      for (const file of readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()) {
        const version = Number(file.split('_')[0]);
        if (version > after && version <= through) {
          db.exec(readFileSync(new URL(file, directory), 'utf8'));
          applied.push(file);
        }
      }
      return applied;
    },
    close: () => db.close(),
  };
}
