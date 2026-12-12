// Only this disposable configuration loads WASM and the nodejs_compat pg driver.
import type { ClientConfig } from 'pg';
import { loroEngine, redactProjection } from '@activity-logger/text-stream';
import { ensureStep0ProjectionSchema, persistAcceptedState, readProjectedStream, rebuildProjectionFromStoredSnapshot, withPostgres } from '@activity-logger/text-stream/postgres';
import { Step0TextStreamDurableObject as StreamObject } from './index';

export { default } from './index';

function config(connectionString: string): ClientConfig {
  return { connectionString, connectionTimeoutMillis: 5000 };
}

export class Step0TextStreamDurableObject extends StreamObject {
  protected readonly engine = loroEngine;
  protected readonly redact = redactProjection;

  protected async projectToPostgres(url: string, streamId: string) {
    await withPostgres(config(url), async db => {
      await ensureStep0ProjectionSchema(db);
      await persistAcceptedState(db, this.engine, streamId, this.revision, this.document);
    });
  }

  protected readPostgres(url: string, streamId: string, full: boolean) {
    return withPostgres(config(url), db => readProjectedStream(db, streamId, { authorizedForSecrets: full }));
  }

  protected rebuildPostgres(url: string, streamId: string) {
    return withPostgres(config(url), db => rebuildProjectionFromStoredSnapshot(db, this.engine, streamId));
  }
}
