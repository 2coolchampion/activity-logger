import type { Client } from 'pg';
import type { ActionAuthContext } from '@activity-logger/core';
import { visibility } from '../../packages/core/src/postgres/library-graph.ts';

// Use the same dependency closure as skill compilation, including native
// streams. A protected Span also removes the enclosing card and its consumers.
// No text, attachments, Trait values or selection data leave the database.
const sql = visibility(false, true) + `,
 masked(id) AS (
   (SELECT id FROM denied
    UNION SELECT unnest(ARRAY[m.entity_id,m.span_entity_id]) FROM entity_text_spans m
      WHERE m.tenant_id=$1 AND (m.is_secret OR m.label='#secret' OR m.label_redacted
        OR EXISTS (SELECT FROM denied WHERE id=m.span_entity_id)))
   UNION SELECT d.child FROM dependencies d JOIN masked ON masked.id=d.parent
 )
 SELECT e.entity_id,e.revision FROM entities e
 WHERE e.tenant_id=$1 AND e.entity_id=ANY($3::uuid[])
   AND NOT EXISTS (SELECT FROM masked WHERE id=e.entity_id)
 ORDER BY e.entity_id`;

export function captureProjection(db: Client) {
  return async (auth: ActionAuthContext, ids: string[]) => {
    const { rows: [state] } = await db.query<{ last_seq: string }>(
      'SELECT last_seq FROM tenant_sync_state WHERE tenant_id=$1 FOR SHARE', [auth.tenantId]);
    const { rows } = await db.query<{ entity_id: string; revision: string }>(sql,
      [auth.tenantId, auth.excludedEntityIds, ids]);
    return { seq: state?.last_seq, rows };
  };
}
