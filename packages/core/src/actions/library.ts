import { WorkspaceKind, GoalLinkProps, GoalMemberProps, workspaceDtos } from '../workspace/contracts.ts';
import { z } from 'zod';
import {
  ActionForbiddenError,
  defineAction,
  type ActionAuthContext,
  type ActionContext,
  type ReplayMeta,
} from './contract.ts';
import { operation_id, timestamp } from './entities.ts';
import type { Scope } from '../scopes.ts';

const id = z.uuid();
const revision = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000]+$/);
const networkUrl = z.url().regex(/^https:\/\/|^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]+)?\//);
const readUrl = z.union([networkUrl, z.string().regex(/^\/[^/\\]/)]);
const model = z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/);
export const MAX_IMAGE_UPLOAD_BYTES = 20_000_000;
export const MAX_AUDIO_UPLOAD_BYTES = 33_554_432;

export function validUploadSize(mime: string, size: number) {
  const limit = mime.startsWith('audio/') ? MAX_AUDIO_UPLOAD_BYTES : MAX_IMAGE_UPLOAD_BYTES;
  return Number.isSafeInteger(size) && size > 0 && size <= limit;
}

const mime = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/jxl', 'audio/mp4', 'audio/x-m4a']);
const source = {
  source_id: label,
  source_version: label,
  captured_at: timestamp,
  base_revision: z.int().nonnegative().default(0),
};
const target = { entity_id: id, base_revision: revision };
const turn = z.strictObject({
  id: label,
  role: label,
  text: z.string().min(1).max(32768),
  at: timestamp.optional(),
});
const kinds = z.enum(['text', 'conversation', 'turn', 'idea', 'image', 'voice']);
const state = z.enum(['pending', 'ready', 'failed']);
export const visualMeta = z.strictObject({
  palette: z.array(label).min(1).max(16),
  style: label,
  composition: label,
});
export const candyPolicy = z.strictObject({
  prompt: z.string().min(1).max(2048),
  budget_micros: z.int().nonnegative(),
  max_cost_micros: revision,
  max_latency_ms: revision,
  min_quality: z.number().min(0).max(1),
});
const candy = z.strictObject({
  catalog: label.optional(),
  svg: z.string().max(8192).optional(),
  private_asset: z.boolean(),
  locked: z.boolean(),
  material: label.optional(),
});
const item = z.strictObject({
  entity_id: id,
  revision,
  kind: kinds,
  status: state,
  text: z.string(),
  source_ids: z.array(id),
  source_id: label.optional(),
  source_version: label.optional(),
  captured_at: timestamp.optional(),
  role: label.optional(),
  language: label.optional(),
  visual: visualMeta.optional(),
  candy: candy.optional(),
  verified_at: timestamp.optional(),
  stale_after: timestamp.optional(),
  source_sensor_id: label.optional(),
});
const receipt = z.strictObject({ entity_id: id, revision, status: state, job_id: id.optional() });
const hit = z.strictObject({
  entity_id: id,
  revision,
  kind: kinds,
  snippet: z.string().max(512),
  source_ids: z.array(id),
  score: z.number(),
  similarity: z.number().min(-1).max(1).optional(),
});
const page = { limit: z.int().min(1).max(100).default(30) };
const policyState = z.strictObject({
  entity_id: id,
  revision,
  active_model_id: model,
  previous_model_id: model.nullable(),
  candidate: model.nullable(),
  health: state,
  spent_micros: z.int().nonnegative(),
  audit: z.array(z.strictObject({ event: label, at: timestamp, model })),
});
export interface LibraryStore {
  prepare?(name: string, input: Record<string, unknown>, auth: ActionAuthContext): Promise<unknown>;
  run(name: string, input: Record<string, unknown>, ctx: ActionContext): Promise<unknown>;
  replay(
    name: string,
    receipt: Record<string, unknown>,
    auth: ActionAuthContext,
    meta?: ReplayMeta | null,
  ): Promise<boolean>;
}
type Strict = z.ZodObject<z.core.$ZodShape, z.core.$strict>;
function action<const N extends string, I extends Strict, O extends Strict>(
  name: N,
  description: string,
  inputSchema: I,
  outputSchema: O,
  requiredScopes: readonly Scope[],
  write = false,
) {
  return defineAction({
    name,
    description,
    inputSchema,
    outputSchema,
    requiredScopes,
    sensitivity: 'secret-aware',
    secretScope: 'graph:read-secret',
    idempotency: write || name === 'media_stage' ? 'operation_id' : 'none',
    compoundMutation: write,
    streamReceipt: name === 'media_stage',
    async prepare(input, auth, store) {
      if (name === 'hybrid_search' || name === 'media_finalize')
        return store.library?.prepare?.(name, input, auth);
    },
    annotations: {
      readOnlyHint: !write && name !== 'media_stage',
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async canReplay(receipt, ctx, meta) {
      return (await ctx.store.library?.replay(name, receipt, ctx.auth, meta)) ?? false;
    },
    async handler(input, ctx) {
      if (!ctx.store.library) throw new ActionForbiddenError();
      return (await ctx.store.library.run(name, input, ctx)) as z.input<O>;
    },
  });
}
const read = ['graph:read'] as const;
const write = ['graph:write'] as const;
const both = [...read, ...write] as const;
const workspaceTrait = z.enum(['#verifier-spec', ...WorkspaceKind.options]);
const workspacePage = { after: id.optional(), limit: z.int().min(1).max(25).default(25) };
const cursor = { next: id.nullable(), seq: z.int().nonnegative() };
const diagnostics = z.array(z.strictObject({
  path: z.string(), code: z.string(), message: z.string(), relatedPath: z.string().optional(),
})).max(32);
const workspaceDocument = z.strictObject({
  entity_id: id, trait_name: workspaceTrait, revision,
  data: z.union(Object.values(workspaceDtos)).nullable(),
  schema_version: revision, active_version: revision,
  schema_status: z.enum(['compatible', 'needs_repair']), diagnostics,
  verifier_id: id.nullable(), verifier_revision: revision.nullable(), link_revision: revision.nullable(),
});
const goalEdge = {
  source_id: id, target_id: id, scope: z.string(), sort_order: z.int32(), edge_id: id, revision,
};
const goalMember = z.strictObject({
  ...goalEdge, relation_type: z.literal('goal_member'), props: GoalMemberProps,
  links: z.array(z.strictObject({ ...goalEdge, relation_type: z.literal('goal_link'), props: GoalLinkProps })),
});
export const libraryActionModule = {
  id: 'library',
  actions: [
    action(
      'workspace_list',
      'Page visible workspace documents or Goal members. Repeat the same page with after_edge while next_edge is present.',
      z.strictObject({
        ...workspacePage,
        kind: z.enum([...workspaceTrait.options, 'goal-members']),
        goal_id: id.optional(),
        after_edge: id.optional(),
      }).refine(i => i.kind === 'goal-members' ? !!i.goal_id : !i.after_edge),
      z.strictObject({
        ...cursor, records: z.array(z.union([workspaceDocument, goalMember])), next_edge: id.optional(),
      }),
      read,
    ),
    action(
      'workspace_validate',
      'Check a proposed workspace document against its current visible verifier.',
      z.strictObject({ entity_id: id, trait_name: workspaceTrait, data: z.json() }),
      z.strictObject({ valid: z.boolean(), diagnostics }),
      read,
    ),
    action(
      'workspace_choices',
      'Find visible non-source Entities for a Goal by title.',
      z.strictObject({ ...workspacePage, query: z.string().max(256).regex(/^[^\u0000]*$/) }),
      z.strictObject({
        ...cursor,
        records: z.array(z.strictObject({ entity_id: id, kind: z.enum(['entity', 'text', 'code']), title: z.string().max(240) })),
      }),
      read,
    ),
    action(
      'import_text',
      'Import a versioned text source.',
      z.strictObject({ operation_id, ...source, text: z.string().min(1).max(131072) }),
      receipt,
      write,
      true,
    ),
    action(
      'import_chat',
      'Import ordered conversation turns.',
      z.strictObject({ operation_id, ...source, turns: z.array(turn).min(1).max(128) }),
      receipt,
      write,
      true,
    ),
    action(
      'media_stage',
      'Request a private direct upload.',
      z.strictObject({ operation_id, sha256: digest, size: revision.max(MAX_AUDIO_UPLOAD_BYTES), mime })
        .refine(input => validUploadSize(input.mime, input.size), { path: ['size'] }),
      z.strictObject({
        upload_id: id,
        put_url: networkUrl,
        headers: z.record(z.string(), z.string()),
        expires_at: timestamp,
      }),
      ['media:write'],
    ),
    action(
      'media_finalize',
      'Verify and attach an upload.',
      z.strictObject({ operation_id, ...source, upload_id: id }),
      receipt,
      ['media:write', ...write],
      true,
    ),
    action(
      'media_read',
      'Locate an authenticated media preview.',
      z.strictObject({
        entity_id: id,
        variant: z.enum(['original', 'webp', 'avif', 'candy']).default('original'),
      }),
      z.strictObject({ url: readUrl, mime: z.enum([...mime.options, 'image/svg+xml', 'audio/m4a']) }),
      read,
    ),
    action(
      'source_get',
      'Read a permitted source and its children.',
      z.strictObject({ entity_id: id }),
      z.strictObject({ item, children: z.array(item) }),
      read,
    ),
    action(
      'source_list',
      'Page permitted offline projections.',
      z.strictObject({ ...page, after: id.optional() }),
      z.strictObject({ items: z.array(item), next: id.nullable() }),
      read,
    ),
    action(
      'enrichment_retry',
      'Refresh a source or backfill a projected text revision.',
      z.strictObject({ operation_id, ...target, text_revision: revision.optional() }),
      receipt,
      both,
      true,
    ),
    action(
      'hybrid_search',
      'Search permitted sources and ideas.',
      z.strictObject({
        ...page,
        query: z.string().min(1).max(512),
        facet: label.optional(),
        include_turns: z.boolean().default(false),
      }),
      z.strictObject({ hits: z.array(hit) }),
      read,
    ),
    action(
      'recommend',
      'Find related peripheral entities.',
      z.strictObject({ ...page, entity_id: id }),
      z.strictObject({ hits: z.array(hit) }),
      read,
    ),
    action(
      'candy_set',
      'Lock a manual silhouette or change material.',
      z.strictObject({
        operation_id,
        ...target,
        catalog: label.optional(),
        svg: z.string().max(65536).optional(),
        image_id: id.optional(),
        material: label.optional(),
        unlock: z.boolean().optional(),
      }),
      receipt,
      both,
      true,
    ),
    action(
      'candy_generate',
      'Run Candy for an unlocked source.',
      z.strictObject({ operation_id, ...target }),
      receipt,
      both,
      true,
    ),
    action(
      'candy_configure',
      'Set authorized Candy policy.',
      z.strictObject({ operation_id, base_revision: z.int().nonnegative(), policy: candyPolicy }),
      receipt,
      both,
      true,
    ),
    action(
      'candy_propose',
      'Run one compatible model canary.',
      z.strictObject({
        operation_id,
        base_revision: revision,
        candidate: model,
        adapter: z.literal('genai-v1beta'),
      }),
      receipt,
      both,
      true,
    ),
    action(
      'candy_rollback',
      'Restore previous Candy model.',
      z.strictObject({ operation_id, base_revision: revision }),
      receipt,
      both,
      true,
    ),
    action('candy_status', 'Inspect Candy health and audit.', z.strictObject({}), policyState, read),
  ] as const,
};
export type LibraryItem = z.output<typeof item>;
export type SearchHit = z.output<typeof hit>;

type LibraryDefinition = (typeof libraryActionModule.actions)[number];
export type LibraryRequest = {
  [A in LibraryDefinition as A['name']]: { name: A['name']; input: z.output<A['inputSchema']> };
}[LibraryDefinition['name']];
