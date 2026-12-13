import { loroEngine, utf16ToUnicodeOffset } from '@activity-logger/text-stream';
import type { Client } from 'pg';
import { canReadSecrets, filterText, type ActionAuthContext, type TextSpan } from '../index.ts';
import { projectionPending, ready } from './text-streams.ts';
import type { PostgresActionStore } from './index.ts';

type Marker = TextSpan & { span_entity_id: string; excluded: boolean };
export async function sourceText(db: Client, auth: ActionAuthContext, id: string) {
  const tenant = auth.tenantId;
  const anchor = (
    await db.query<{ entity_id: string; span_id: string }>(
      'SELECT entity_id,span_id FROM entity_text_spans WHERE tenant_id=$1 AND span_entity_id=$2',
      [tenant, id],
    )
  ).rows[0];
  const parent = anchor?.entity_id ?? id;
  const row = (
    await db.query(
      `SELECT s.*,t.snapshot_bytes,t.plain_text,e.is_secret FROM text_projection_state s
 JOIN entities e USING(tenant_id,entity_id) LEFT JOIN entity_text_streams t USING(tenant_id,entity_id)
 WHERE s.tenant_id=$1 AND s.entity_id=$2`,
      [tenant, parent],
    )
  ).rows[0];
  if (!row && !anchor) return;
  ready(row);
  const { rows: markers } = await db.query<Marker>(
    `SELECT m.span_id,m.span_entity_id,m.start_utf16,m.end_utf16,m.label,m.label_redacted,
 m.is_secret OR e.is_secret OR e.deleted_at IS NOT NULL OR m.label='#secret' AS is_secret,
 m.span_entity_id=ANY($3::uuid[]) AS excluded
 FROM entity_text_spans m JOIN entities e ON e.tenant_id=m.tenant_id AND e.entity_id=m.span_entity_id
 WHERE m.tenant_id=$1 AND m.entity_id=$2 ORDER BY m.sort_order`,
    [tenant, parent, auth.excludedEntityIds],
  );
  const snapshot = new Uint8Array(row.snapshot_bytes);
  const doc = loroEngine.create(snapshot);
  try {
    const projection = doc.project();
    if (projection.plainText !== row.plain_text) projectionPending();
    const live = new Map(projection.spans.map((m) => [m.spanId, m]));
    const range = anchor && markers.find((m) => m.span_id === anchor.span_id);
    if (anchor && !range) projectionPending();
    const from = range?.start_utf16 ?? 0,
      to = range?.end_utf16 ?? doc.text.length;
    const plain_text = doc.text.slice(from, to);
    const spans: TextSpan[] = [];
    let excluded = false;
    let copySnapshot = !anchor && live.size === markers.length && canReadSecrets(auth.scopes);
    for (const marker of markers) {
      const m = live.get(marker.span_id);
      if (marker.start_utf16 === marker.end_utf16 && !m) continue;
      if (!m || m.startUtf16 !== marker.start_utf16 || m.endUtf16 !== marker.end_utf16) projectionPending();
      live.delete(marker.span_id);
      const start_utf16 = Math.max(from, m.startUtf16) - from,
        end_utf16 = Math.min(to, m.endUtf16) - from;
      if (start_utf16 >= end_utf16) continue;
      const is_secret = m.isSecret || marker.is_secret || marker.excluded;
      if (marker.excluded) excluded = true;
      if (
        is_secret !== m.isSecret ||
        (marker.label_redacted &&
          !is_secret &&
          !markers.some((r) => r.is_secret && r.start_utf16 < m.endUtf16 && m.startUtf16 < r.end_utf16))
      )
        copySnapshot = false;
      // A range becomes its own document. Clip overlapping privacy markers,
      // without duplicating the enclosing public promotion as another child.
      if (anchor && !is_secret) continue;
      spans.push({
        span_id: m.spanId,
        start_utf16,
        end_utf16,
        is_secret,
        start_unicode: utf16ToUnicodeOffset(plain_text, start_utf16),
        end_unicode: utf16ToUnicodeOffset(plain_text, end_utf16),
        label: m.label,
        label_redacted: marker.label_redacted,
      });
    }
    if (live.size) projectionPending();
    return {
      plain_text,
      spans,
      excluded,
      privateParent: Boolean(row.is_secret),
      snapshot: copySnapshot ? snapshot : undefined,
    };
  } finally {
    doc.dispose();
  }
}

export async function preview(db: Client, auth: ActionAuthContext, id: string) {
  const data = await sourceText(db, auth, id);
  return filterText(data ?? { plain_text: '', spans: [] }, !canReadSecrets(auth.scopes) || !!data?.excluded);
}
export async function materialize(
  store: PostgresActionStore,
  auth: ActionAuthContext,
  id: string,
  operation: string,
  data: NonNullable<Awaited<ReturnType<typeof sourceText>>>,
  protectRange = false,
) {
  const doc = loroEngine.create(data.snapshot);
  try {
    if (!data.snapshot) {
      doc.replace(0, 0, data.plain_text);
      for (const m of data.spans)
        doc.promote({
          spanId: crypto.randomUUID(),
          startUtf16: m.start_utf16,
          endUtf16: m.end_utf16,
          isSecret: m.is_secret,
          label: m.label_redacted && !m.is_secret ? '' : m.label,
        });
    }
    if (
      protectRange &&
      data.plain_text.length &&
      !data.spans.some((m) => m.is_secret && m.start_utf16 === 0 && m.end_utf16 === data.plain_text.length)
    ) {
      doc.promote({
        spanId: crypto.randomUUID(),
        startUtf16: 0,
        endUtf16: data.plain_text.length,
        isSecret: true,
      });
    }
    await store.text.initialize(auth, id, operation, doc);
  } finally {
    doc.dispose();
  }
}
