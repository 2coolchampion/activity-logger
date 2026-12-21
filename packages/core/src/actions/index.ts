import { playbookActionModule } from './playbooks.ts';
import { libraryActionModule } from './library.ts';
export * from './library.ts';
export * from './library-provider.ts';
import { presenceActionModule } from './presence.ts';
export * from './presence.ts';
import { viewActionModule } from './views.ts';
import { containerActionModule } from './containers.ts';
import { textActionModule } from './text-streams.ts';
export { legacyEdgeDelete } from './sync.ts';
import { syncActions } from './sync.ts';
import { entityActionModule } from './entities.ts';
import { schemaActionModule } from './schemas.ts';
import { traitActionModule } from './traits.ts';
import { edgeActionModule } from './edges.ts';
import { graphReadActionModule } from './graph-read.ts';
import { createActionRegistry } from './registry.ts';

export * from './contract.ts';
export * from './containers.ts';
export * from './text-streams.ts';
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
  textActionModule,
  containerActionModule,
  viewActionModule,
  presenceActionModule,
  libraryActionModule,
] as const;
export const actionRegistry = createActionRegistry(actionModules);
export const syncActionRegistry: typeof actionRegistry = new Map([
  ...actionRegistry,
  ...syncActions.map((action) => [action.name, action] as const),
]);
export type RegisteredAction =
  | (typeof playbookActionModule.actions)[number]
  | (typeof actionModules)[number]['actions'][number]
  | (typeof syncActions)[number];
export { viewActionModule };
export * from './playbooks.ts';
