import {
  androidHeads,
  type AndroidExport,
  type AndroidOperation,
  type androidVisibility,
} from '@activity-logger/core/postgres';
import type * as legacy from './synced-query-store';

export type JournalSession = {
  source: AndroidExport;
  visibility: Awaited<ReturnType<typeof androidVisibility>>;
  append: (operation: AndroidOperation) => Promise<void>;
  batch: (body: string, session: string) => Promise<void>;
};
export type JournalRun = <T>(fn: (session: JournalSession) => Promise<T>) => Promise<T>;
type Session = JournalSession;
const dataset = 'synced-text';
const hex = (length: number) => crypto.randomUUID().replaceAll('-', '').slice(0, length);

function grants({ control, journal }: AndroidExport, owner: string, now: number) {
  return control.grants.filter(
    (g) =>
      g.owner === owner &&
      g.journal === journal &&
      g.dataset === dataset &&
      g.revoked_at_ms === null &&
      g.expires_at_ms > now,
  );
}
function request(source: AndroidExport, owner: string, id: string, now: number, connection?: string) {
  if (!source.active) return;
  return source.control.requests.find(
    (q) =>
      q.id === id &&
      q.owner === owner &&
      q.journal === source.journal &&
      q.dataset === dataset &&
      q.expires_at_ms > now &&
      (connection === undefined
        ? q.status === 'pending'
        : q.connection === connection &&
          (q.grant_id === null ||
            grants(source, owner, now).some((g) => g.id === q.grant_id && g.connection === connection))),
  );
}
function items({ source, visibility }: Session, id: string) {
  const heads = androidHeads(source);
  const operations = new Map(source.operations.map((o) => [o.sequence, o]));
  return source.control.items.flatMap((i) => {
    if (i.request_id !== id) return [];
    const op = operations.get(i.sequence);
    if (!op?.accepted || !op.result_revision || op.result_text === null) return [];
    const live = visibility.get(op.note_id);
    if (!live || live.hidden) return [];
    // Frozen offsets cannot safely be inferred from a different text image.
    const text = !live.protected
      ? op.result_text
      : heads.get(op.note_id)?.result_text === op.result_text
        ? live.text
        : '[REDACTED]';
    return [
      {
        ...i,
        note_id: op.note_id,
        result_revision: op.result_revision,
        created_at_ms: op.created_at_ms,
        edited_at_ms: op.edited_at_ms,
        capture_zone: op.capture_zone,
        text,
        preview: [...text].slice(0, 100).join(''),
      },
    ];
  });
}

export function newOperation(
  source: AndroidExport,
  note_id: string,
  operation_id: string,
  text: string,
): AndroidOperation {
  return {
    journal: source.journal,
    sequence: (source.operations.at(-1)?.sequence ?? 0) + 1,
    operation_id,
    client: 'migration',
    note_id,
    base_revision: null,
    incoming_text: text,
    accepted: 1,
    result_revision: 1,
    result_text: text,
    cursor: crypto.randomUUID(),
    operation_kind: 'save',
    deleted_revision: null,
    request_note_id: null,
    created_at_ms: null,
    edited_at_ms: null,
    capture_zone: null,
    fixture_occurred_at_ms: null,
    migration_first_batch: null,
    migration_last_batch: null,
    accepted_at_ms: Date.now(),
    created_by_connection: null,
    created_by_client: null,
    created_by_label: null,
    source_created_at_ms: null,
  };
}
function attribution(c: legacy.Connection) {
  return {
    client: 'agent:' + c.id,
    created_by_connection: c.id,
    created_by_client: c.clientName ?? c.label,
    created_by_label: c.ownerLabel ?? null,
  };
}

export function androidSyncedStore(
  run: JournalRun,
  windowMs: number,
  deadline: (now: number) => number,
): legacy.SyncedStore {
  return {
    makeRequest: (_, owner, c, scope, credential) =>
      run(async ({ source }) => {
        const now = Date.now(),
          id = crypto.randomUUID();
        source.control.requests = source.control.requests.filter((q) => q.expires_at_ms > now);
        const retained = new Set(source.control.requests.map((q) => q.id));
        source.control.items = source.control.items.filter((i) => retained.has(i.request_id));
        const grant = source.active && grants(source, owner, now).find((g) => g.connection === c.id);
        const status = grant ? ('approved' as const) : ('pending' as const);
        source.control.requests.push({
          id,
          owner,
          connection: c.id,
          connection_label: c.label,
          journal: source.journal,
          dataset,
          time_field: scope.field,
          from_at_ms: scope.fromMs,
          to_at_ms: scope.toMs,
          time_zone: scope.zone,
          from_display: scope.fromDisplay,
          to_display: scope.toDisplay,
          whole_days: Number(scope.wholeDays),
          status,
          expires_at_ms: now + windowMs,
          materialization_id: null,
          grant_id: grant ? grant.id : null,
          credential_expires_at_ms: credential,
        });
        return { id, status };
      }),
    ownerReview: (_, owner, id) => run(async ({ source }) => request(source, owner, id, Date.now()) ?? null),
    ownerDecision: (_, owner, id, status) =>
      run(async ({ source }) => {
        const q = request(source, owner, id, Date.now());
        if (!q) return false;
        q.status = status;
        q.expires_at_ms = Date.now() + windowMs;
        return true;
      }),
    grantReadAccess: (_, owner, id) =>
      run(async ({ source }) => {
        const now = Date.now(),
          expires = deadline(now);
        const q = request(source, owner, id, now);
        if (
          !q ||
          (q.credential_expires_at_ms ?? 0) < expires ||
          grants(source, owner, now).some((g) => g.connection === q.connection)
        )
          return null;
        q.grant_id = crypto.randomUUID();
        source.control.grants.push({
          id: q.grant_id,
          owner,
          connection: q.connection,
          journal: source.journal,
          dataset,
          label: q.connection_label,
          approved_at_ms: now,
          expires_at_ms: expires,
          revoked_at_ms: null,
        });
        q.status = 'approved';
        q.expires_at_ms = now + windowMs;
        return expires;
      }),
    listGrants: (_, owner) =>
      run(async ({ source }) =>
        grants(source, owner, Date.now())
          .sort((a, b) => b.approved_at_ms - a.approved_at_ms || a.id.localeCompare(b.id))
          .map(({ id, label, approved_at_ms, expires_at_ms }) => ({
            id,
            label,
            approved_at_ms,
            expires_at_ms,
          })),
      ),
    renameGrant: (_, owner, id, label) =>
      run(async ({ source }) => {
        const grant = grants(source, owner, Date.now()).find((g) => g.id === id);
        if (grant) grant.label = label;
        return !!grant;
      }),
    revokeGrant: (_, owner, id) =>
      run(async ({ source }) => {
        const grant = grants(source, owner, Date.now()).find((g) => g.id === id);
        if (grant) grant.revoked_at_ms = Date.now();
        return !!grant;
      }),
    startExecution: (_, owner, c, id, now) =>
      run(async ({ source, visibility }) => {
        const q = request(source, owner, id, now, c.id);
        if (q?.status !== 'approved') return;
        q.status = 'executed';
        q.materialization_id = crypto.randomUUID();
        q.expires_at_ms = now + 900000;
        const selected = [...androidHeads(source).values()]
          .flatMap((op) => {
            const date = q.time_field === 'created_at' ? op.created_at_ms : op.edited_at_ms;
            if (
              date === null ||
              date < q.from_at_ms ||
              date >= q.to_at_ms ||
              visibility.get(op.note_id)?.hidden !== false
            )
              return [];
            return [{ op, date }];
          })
          .sort((a, b) => b.date - a.date || (a.op.note_id < b.op.note_id ? 1 : -1));
        selected.forEach(({ op, date }, i) => {
          source.control.items.push({
            request_id: id,
            position: i + 1,
            sequence: op.sequence,
            ref: hex(12),
            cursor: hex(32),
            date_at_ms: date,
          });
        });
      }),
    pageExecution: (_, owner, c, id, now, cursor, limit) =>
      run(async (session) => {
        const q = request(session.source, owner, id, now, c.id);
        const position =
          cursor === undefined
            ? 0
            : session.source.control.items.find((i) => i.request_id === id && i.cursor === cursor)?.position;
        if (!q || position === undefined) return { request: undefined, items: [] };
        return {
          request: { status: q.status, time_zone: q.time_zone },
          items:
            q.status === 'executed'
              ? items(session, id)
                  .filter((i) => i.position > position)
                  .slice(0, limit + 1)
              : [],
        };
      }),
    readExecution: (_, owner, c, id, now, refs) =>
      run(async (session) => {
        const q = request(session.source, owner, id, now, c.id);
        return new Map(
          q?.status === 'executed'
            ? items(session, id)
                .filter((i) => refs.includes(i.ref))
                .map((i) => [i.ref, i])
            : [],
        );
      }),
    createSyncedNote: (_, c, input) =>
      run<legacy.CreateSyncedNoteOutcome>(async ({ source, append }) => {
        if (!source.active) return { status: 'inactive' };
        let op = source.operations.find((o) => o.operation_id === input.operationId);
        if (!op) {
          op = {
            ...newOperation(source, crypto.randomUUID(), input.operationId, input.text),
            ...attribution(c),
            operation_kind: 'create',
            created_at_ms: input.sourceCreatedAtMs ?? Date.now(),
            source_created_at_ms: input.sourceCreatedAtMs,
            capture_zone: input.captureZone,
          };
          await append(op);
        }
        if (
          op.client !== 'agent:' + c.id ||
          op.operation_kind !== 'create' ||
          op.incoming_text !== input.text ||
          op.capture_zone !== input.captureZone ||
          op.source_created_at_ms !== input.sourceCreatedAtMs
        )
          return { status: 'conflict' };
        const {
          note_id,
          result_revision,
          cursor,
          created_at_ms,
          accepted_at_ms,
          source_created_at_ms,
          capture_zone,
          created_by_connection,
          created_by_client,
          created_by_label,
        } = op;
        if (
          !result_revision ||
          !cursor ||
          created_at_ms === null ||
          accepted_at_ms === null ||
          !capture_zone ||
          !created_by_connection ||
          created_by_client === null
        )
          throw Error('Invalid create receipt');
        return {
          status: 'created',
          note: {
            note_id,
            result_revision,
            cursor,
            created_at_ms,
            accepted_at_ms,
            source_created_at_ms,
            capture_zone,
            created_by_connection,
            created_by_client,
            created_by_label,
          },
        };
      }),
    editSyncedNote: (_, c, input) =>
      run<legacy.EditSyncedNoteOutcome>(async ({ source, visibility, append }) => {
        if (!source.active) return { status: 'inactive' };
        const { noteId: note_id, operationId, baseRevision, text, sourceEditedAtMs } = input;
        let op = source.operations.find((o) => o.operation_id === operationId);
        if (!op) {
          const head = androidHeads(source).get(note_id);
          const live = visibility.get(note_id);
          if (!head?.result_revision || !live || (live.hidden && head.operation_kind !== 'delete'))
            return { status: 'not_found' };
          const deleted = head.operation_kind === 'delete' ? head.result_revision : null;
          const ok = !deleted && !live.protected && head.result_revision === baseRevision;
          op = {
            ...newOperation(source, note_id, operationId, text),
            ...attribution(c),
            operation_kind: 'edit',
            base_revision: baseRevision,
            created_at_ms: head.created_at_ms,
            capture_zone: head.capture_zone,
            edited_at_ms: ok ? (sourceEditedAtMs ?? Date.now()) : null,
            source_created_at_ms: sourceEditedAtMs,
            deleted_revision: deleted,
            accepted: Number(ok),
            result_revision: head.result_revision + Number(ok),
            result_text: ok ? text : head.result_text,
            cursor: ok ? crypto.randomUUID() : null,
          };
          await append(op);
        }
        if (
          op.client !== 'agent:' + c.id ||
          op.operation_kind !== 'edit' ||
          op.note_id !== note_id ||
          op.base_revision !== baseRevision ||
          op.incoming_text !== text ||
          op.source_created_at_ms !== sourceEditedAtMs
        )
          return { status: 'operation_conflict' };
        if (op.deleted_revision) return { status: 'retired', note_id, deleted_revision: op.deleted_revision };
        if (!op.result_revision) return { status: 'not_found' };
        if (!op.accepted) return { status: 'conflict', note_id, current_revision: op.result_revision };
        const {
          result_revision,
          cursor,
          base_revision,
          edited_at_ms,
          accepted_at_ms,
          source_created_at_ms,
          created_by_connection,
          created_by_client,
          created_by_label,
        } = op;
        if (
          !cursor ||
          !base_revision ||
          edited_at_ms === null ||
          accepted_at_ms === null ||
          !created_by_connection ||
          created_by_client === null
        )
          throw Error('Invalid edit receipt');
        return {
          status: 'edited',
          note: {
            note_id,
            result_revision,
            cursor,
            base_revision,
            edited_at_ms,
            accepted_at_ms,
            source_created_at_ms,
            created_by_connection,
            created_by_client,
            created_by_label,
          },
        };
      }),
  };
}
