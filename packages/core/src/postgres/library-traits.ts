import { runStep } from '../playbook.ts';
import { z } from 'zod';
import { candyPolicy, visualMeta } from '../actions/library.ts';

// The graph owns the policy and state. Typed schemas protect the internal
// writer too, including provider output and subsequent state transitions.
const status = z.enum(['ready', 'failed', 'pending']);
const label = z.string().min(1).max(256);
const nullable = label.nullable();
const schemas: Record<string, z.ZodObject> = {
  '#inbox': z.strictObject({ book: z.uuid() }),
  '#run-step': runStep,
  '#runtime-fact': z.strictObject({
    quota: z.number().nonnegative(),
    run: z.uuid(),
    graph: z.string(),
    verified_at: z.string(),
    stale_after: z.string(),
    source_sensor_id: z.uuid(),
  }),
  '#delivery': z.strictObject({ run: z.uuid(), digest: z.string(), document: z.string().max(65536) }),
  '#source': z.strictObject({ kind: label, status, revision: z.int().positive() }),
  '#visual-meta': visualMeta,
  '#transcript': z.strictObject({ text: z.string().min(1).max(32768), language: label }),
  '#candy': z.strictObject({
    locked: z.boolean(),
    private_asset: z.boolean(),
    material: label.optional(),
    catalog: label.optional(),
    svg: z.string().max(8192).optional(),
  }),
  '#playbook': z.strictObject({
    entity_id: label,
    revision: z.int().positive(),
    sensor: label,
    spent_micros: z.int().nonnegative(),
    active_model_id: label,
    previous_model_id: nullable,
    candidate: nullable,
    blocked: nullable,
    trial: nullable,
    health: status,
  }),
  '#sensor': z.strictObject({ adapter: z.literal('genai-v1beta'), candidate: label.optional() }),
  '#policy': candyPolicy,
  '#health': z.strictObject({ health: status }),
  '#run-log': z.strictObject({ event: label, model: label, at: label }),
};
export function managedSchema(name: string) {
  const schema = schemas[name];
  if (!schema) throw Error('Unknown managed trait');
  return schema;
}
