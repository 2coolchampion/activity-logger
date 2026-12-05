import { createAccessWorker, type AccessEnv } from './access-worker';
import { fixtureJournal, fixturePath } from './fixture-journal';
import fixtureSync from './fixture-sync';

interface Env extends AccessEnv {
  SYNCED_QUERY_FIXTURE?: string;
  MIGRATION_ACTIVATION_FIXTURE?: true;
  SYNC?: D1Database;
  FIXTURE_KEY_A?: string;
  FIXTURE_KEY_B?: string;
}

export default createAccessWorker<Env>(
  ({ SYNCED_QUERY_FIXTURE, SYNC }) => SYNCED_QUERY_FIXTURE === 'true' && SYNC
    ? { db: SYNC, journal: fixtureJournal, mode: 'fixture' }
    : undefined,
  (request, env, { db }) => {
    const { pathname } = new URL(request.url);
    if (pathname === fixturePath || pathname.startsWith(`${fixturePath}/`)) {
      return fixtureSync.fetch(request, { ...env, SYNC: db });
    }
  },
);
