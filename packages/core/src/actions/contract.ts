import type { PresencePort } from './presence.ts';
import type { ContainerActionStore } from './containers.ts';
import type { TextStore } from './text-streams.ts';
import type { ConflictDetails } from '../sync-protocol.ts';
import type { GraphReadActionStore } from './graph-read.ts';
import type { EdgeActionStore } from './edges.ts';
import type { TraitActionStore } from './traits.ts';
import type { SchemaActionStore } from './schemas.ts';
import type { z } from 'zod';
import type { Scope } from '../scopes.ts';
import type { EntityActionStore } from './entities.ts';

export interface ActionAuthContext {
  tenantId: string;
  actorId: string;
  ownerHash: string;
  credentialEpoch: number;
  transport: 'ui' | 'http' | 'cli' | 'mcp';
  connection: { id: string; clientName: string; ownerLabel: string | null; label: string };
  scopes: readonly string[];
  excludedEntityIds: readonly string[];
  expiresAtMs: number | null;
  revokedAtMs: number | null;
}

export class ActionError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.name = new.target.name;
  }
}
export class ActionAuthError extends ActionError {
  constructor() {
    super(401, 'unauthorized', 'Sign in again.');
  }
}
export class ActionValidationError extends ActionError {
  constructor() {
    super(400, 'invalid_input', 'Invalid action input.');
  }
}
// Messages cross both transport boundaries. Only fixed diagnostic codes and
// closed DTO field paths may be included, never values or schema property names.
const workspaceCodes = new Set([
  'INVALID_SHAPE', 'UNSAFE_INPUT', 'INVALID_RULES', 'INVALID_SCHEMA', 'TARGET_MISMATCH',
  'SCHEMA_MISMATCH', 'UNKNOWN_ACTION', 'UNKNOWN_COMPONENT', 'INVALID_STATE', 'DUPLICATE_ACTION',
  'DUPLICATE_ID', 'INVALID_FIXTURE', 'UNSAFE_STEP', 'RESERVED_CHORD', 'INVALID_CHORD', 'OVERLAP',
  'UNSATISFIABLE', 'INVALID_WHEN', 'UNKNOWN_CONTEXT', 'INVALID_TITLE', 'INVALID_EDGE',
  'MISSING_MEMBER', 'GOAL_CYCLE', 'INVALID_SCOPE', 'RECORD_IN_USE', 'DUPLICATE_DOCUMENT',
  'DUPLICATE_LINK', 'INCIDENT_LINK', 'BASE_REVISION_REQUIRED', 'INVALID_VISIBILITY',
]);
const workspacePaths = [
  /^(v|target|contract|schema|profile|title|icon|componentId|why|slug|summary|released|group|flow|order|kind|defaultMode|fixture)$/,
  /^(actions|components|rules)(\[\d{1,3}\])?$/,
  /^bindings(\[\d{1,3}\](\.(id|action|keys(\[\d\])?|when))?)?$/,
  /^states(\[\d{1,2}\](\.(id|meaning))?)?$/,
  /^steps(\[\d{1,2}\](\.(target|action|input|prompt|expect|fill))?)?$/,
];
export class WorkspaceValidationError extends ActionError {
  constructor(code: string, path = '$') {
    const safeCode = workspaceCodes.has(code) ? code : 'INVALID_RECORD';
    const safePath = workspacePaths.some(pattern => pattern.test(path)) ? path : '$';
    super(400, 'invalid_workspace', safeCode + ' at ' + safePath);
  }
}
export class ActionConflictError extends ActionError {
  readonly details?: ConflictDetails;
  constructor(message: string, details?: ConflictDetails) {
    super(409, 'conflict', message);
    this.details = details;
  }
}
export class ActionNotFoundError extends ActionError {
  constructor() {
    super(404, 'not_found', 'Not found.');
  }
}
export class ActionForbiddenError extends ActionError {
  constructor() {
    super(403, 'forbidden', 'Insufficient permission.');
  }
}

export interface ReplayMeta {
  sourceGeneration?: string;
  entityIds?: string[];
  slotKey?: string;
  sawSecret?: boolean;
  workspace?: boolean;
}
export interface Operation {
  compoundMutation?: boolean;
  replayMeta?: ReplayMeta | null;
  actionName: string;
  payloadSha256: string;
  response: Record<string, unknown>;
}
export interface ActionStore
  extends EntityActionStore, SchemaActionStore, TraitActionStore, EdgeActionStore, GraphReadActionStore {
  text?: TextStore;
  presence?: PresencePort;
  library?: import('./library.ts').LibraryStore;
  playbooks?: import('./playbooks.ts').PlaybookStore;
  containers?: ContainerActionStore;
  validateWorkspaceWrite?(
    auth: ActionAuthContext, input: Record<string, unknown>, existing: boolean, deleting?: boolean,
  ): Promise<void>;
  checkWorkspaceReplay?(auth: ActionAuthContext, key: Record<string, unknown>, ids?: string[]): Promise<void>;
  prepareMutation?(auth: ActionAuthContext, input: Record<string, unknown>, strict: boolean): Promise<void>;
  deleteRecord?(
    tenant: string,
    name: string,
    input: Record<string, unknown>,
    auth: ActionAuthContext,
  ): Promise<{ revision: number; meta: ReplayMeta }>;
  transaction<T>(run: (store: ActionStore) => Promise<T>): Promise<T>;
  verifyConnectionPolicy?(auth: ActionAuthContext): Promise<ActionAuthContext>;
  lockOperation(tenantId: string, operationId: string): Promise<Operation | undefined>;
  recordOperation(auth: ActionAuthContext, operationId: string, operation: Operation): Promise<void>;
}

export interface ActionContext {
  prepared?: unknown;
  replayMeta?: ReplayMeta;
  auth: ActionAuthContext;
  store: ActionStore;
}

interface Definition<
  Name extends string,
  Input extends z.ZodObject,
  Output extends z.ZodType<Record<string, unknown>>,
> {
  // Optional external work between authorization and the final transaction.
  // No prepared value is taken from the wire or persisted in a receipt.
  prepare?(input: z.output<Input>, auth: ActionAuthContext, store: ActionStore): Promise<unknown>;
  streamReceipt?: boolean;
  authorizeCaller?(auth: ActionAuthContext): void;
  compoundMutation?: boolean;
  strictRevision?: boolean;
  name: Name;
  description: string;
  inputSchema: Input;
  outputSchema: Output;
  requiredScopes: readonly Scope[];
  secretScope?: 'graph:read-secret';
  sensitivity: 'secret-aware' | 'standard';
  idempotency: 'none' | 'operation_id';
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: false;
  };
  // Recheck resource visibility on a replay, even if the caller still has write access.
  canReplay?(receipt: z.output<Output>, ctx: ActionContext, replayMeta?: ReplayMeta | null): Promise<boolean>;
  handler(input: z.output<Input>, ctx: ActionContext): Promise<z.input<Output>>;
}

export type AnyActionDefinition = Definition<string, z.ZodObject, z.ZodType<Record<string, unknown>>>;

type StrictObject = z.ZodObject<z.core.$ZodShape, z.core.$strict>;
type ActionOutput = StrictObject | z.ZodDiscriminatedUnion<readonly StrictObject[]>;

export function defineAction<
  const Name extends string,
  Input extends StrictObject,
  Output extends ActionOutput,
>(definition: Definition<Name, Input, Output>) {
  return definition;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

export async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
