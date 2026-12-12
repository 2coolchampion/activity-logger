import type { Client } from 'pg';
import { ActionConflictError, filterText } from '../index.ts';

export function requireAndroidSize(text: string) {
  if (new TextEncoder().encode(text).length > 512 * 1024)
    throw new ActionConflictError('Android text exceeds the installed client limit.');
}

// A Span Entity can change visibility without a text edit. Check the
// effective markers inside the transaction that changes their policy.
export async function checkAndroidProjectionSize(db: Client, tenant: string, id: string) {
  const {
    rows: [row],
  } = await db.query(
    `SELECT s.plain_text,
    coalesce((SELECT jsonb_agg(to_jsonb(m) || jsonb_build_object('is_secret',
      m.is_secret OR p.is_secret OR p.deleted_at IS NOT NULL))
      FROM entity_text_spans m JOIN entities p ON p.tenant_id=m.tenant_id AND p.entity_id=m.span_entity_id
      WHERE m.tenant_id=s.tenant_id AND m.entity_id=s.entity_id AND m.end_utf16>m.start_utf16),'[]') AS spans
    FROM entity_text_streams s JOIN android_notes n USING(tenant_id,entity_id)
    WHERE s.tenant_id=$1 AND s.entity_id=$2`,
    [tenant, id],
  );
  if (row) requireAndroidSize(filterText(row, true).plain_text);
}
