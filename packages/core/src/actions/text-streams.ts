import { z } from 'zod';
import {
  defineAction,
  ActionForbiddenError,
  type ActionAuthContext,
  type ActionContext,
} from './contract.ts';
import { operation_id, write } from './entities.ts';
import { read, requireSecret } from './shared.ts';

const entity_id = z.uuid();
const offset = z.int().nonnegative();
const streamer_mode = z.boolean().default(false);
const range = { start_utf16: offset, end_utf16: offset };
const edit = { entity_id, ...range, operation_id, base_revision: offset };
const patch = z.strictObject({ ...edit, text: z.string().max(262144) });
const promote = z.strictObject({
  ...edit,
  label: z.string().max(256).default(''),
  is_secret: z.boolean().default(false),
});
export const projection = z.strictObject({
  entity_id,
  revision: offset,
  plain_text: z.string(),
  redacted: z.boolean(),
  spans: z.array(
    z.strictObject({
      span_id: z.string(),
      ...range,
      start_unicode: offset,
      end_unicode: offset,
      is_secret: z.boolean(),
      label: z.string(),
    }),
  ),
});
const receipt = z.strictObject({
  entity_id,
  revision: z.int().positive(),
  operation_id,
  span_id: z.uuid().optional(),
  span_entity_id: z.uuid().optional(),
  edge_id: z.uuid().optional(),
});
export type TextProjection = z.output<typeof projection>;
export type TextReceipt = z.output<typeof receipt>;
export type TextEdit = z.output<typeof patch> | z.output<typeof promote>;
export interface TextStore {
  selection?(auth: ActionAuthContext, id: string, revision: number, start: number, end: number): Promise<string | undefined>;
  read(auth: ActionAuthContext, id: string, streamer: boolean): Promise<TextProjection>;
  search(auth: ActionAuthContext, query: string, streamer: boolean): Promise<TextProjection[]>;
  edit(auth: ActionAuthContext, input: TextEdit): Promise<TextReceipt>;
}
function streams(ctx: ActionContext) {
  if (!ctx.store.text) throw new ActionForbiddenError();
  return ctx.store.text;
}
const mutation = {
  ...write,
  secretScope: 'graph:read-secret',
  streamReceipt: true,
  outputSchema: receipt,
} as const;
export const textActionModule = {
  id: 'text',
  actions: [
    defineAction({
      ...read,
      name: 'text_read',
      description: 'Read a current text projection with Span offsets.',
      inputSchema: z.strictObject({ entity_id, streamer_mode }),
      outputSchema: projection,
      handler: (input, ctx) => streams(ctx).read(ctx.auth, input.entity_id, input.streamer_mode),
    }),
    defineAction({
      ...read,
      name: 'text_search',
      description: 'Search visible text after redaction.',
      inputSchema: z.strictObject({ query: z.string().min(1).max(512), streamer_mode }),
      outputSchema: z.strictObject({ results: z.array(projection) }),
      async handler(input, ctx) {
        return { results: await streams(ctx).search(ctx.auth, input.query, input.streamer_mode) };
      },
    }),
    defineAction({
      ...mutation,
      name: 'text_patch',
      description: 'Replace a UTF-16 range at the current text revision.',
      inputSchema: patch,
      handler: (input, ctx) => streams(ctx).edit(ctx.auth, input),
    }),
    defineAction({
      ...mutation,
      name: 'text_promote',
      description: 'Promote a nonempty UTF-16 range to a Span Entity.',
      inputSchema: promote,
      handler(input, ctx) {
        requireSecret(ctx.auth, input.is_secret || input.label === '#secret');
        return streams(ctx).edit(ctx.auth, input);
      },
    }),
  ],
} as const;
