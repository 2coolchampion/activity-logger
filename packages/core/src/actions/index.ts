import { entityActionModule } from './entities.ts';
import { createActionRegistry } from './registry.ts';
export * from './contract.ts';
export * from './entities.ts';
export * from './registry.ts';

export const actionModules = [entityActionModule] as const;
export const actionRegistry = createActionRegistry(actionModules);
export type RegisteredAction = (typeof actionModules)[number]['actions'][number];
