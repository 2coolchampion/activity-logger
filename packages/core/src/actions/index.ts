import { syncActions } from './sync.ts';
import { entityActionModule } from './entities.ts';
import { schemaActionModule } from './schemas.ts';
import { traitActionModule } from './traits.ts';
import { edgeActionModule } from './edges.ts';
import { graphReadActionModule } from './graph-read.ts';
import { createActionRegistry } from './registry.ts';

export * from './contract.ts';
export * from './registry.ts';
export {
  entityActionModule,
  canReadSecrets,
  type Entity,
  type EntityChanges,
  type EntityActionStore,
} from './entities.ts';
export { schemaActionModule, type SchemaActionStore } from './schemas.ts';
export { traitActionModule, type TraitActionStore } from './traits.ts';
export { edgeActionModule, type EdgeActionStore } from './edges.ts';
export { graphReadActionModule, type GraphReadActionStore } from './graph-read.ts';

export const actionModules = [
  entityActionModule,
  schemaActionModule,
  traitActionModule,
  edgeActionModule,
  graphReadActionModule,
] as const;
const legacyActions = createActionRegistry(actionModules);
export const actionRegistry: typeof legacyActions = new Map([
  ...legacyActions,
  ...syncActions
    .filter((action) => !legacyActions.has(action.name))
    .map((action) => [action.name, { ...action, syncOnly: true }] as const),
]);
export const syncActionRegistry: typeof legacyActions = new Map([
  ...legacyActions,
  ...syncActions.map((action) => [action.name, action] as const),
]);
export type RegisteredAction =
  (typeof actionModules)[number]['actions'][number] | (typeof syncActions)[number];
